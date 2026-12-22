import { Console } from "node:console";
import type { SourceServerRunningTask } from "@zcode/shared";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createServiceLogger } from "@zcode/services/node";
import { CRASH_BACKOFF_MS } from "../contracts.js";
import { coreMessageSchema } from "../contracts.js";
import { SERVER_CLI_PROTOCOL_VERSION } from "../contracts.js";
import type { ControlRequest } from "../contracts.js";
import type { LifecycleState } from "../contracts.js";
import type { ReleaseManifest } from "../contracts.js";
import type { ServerStatus } from "../contracts.js";
import { createControlServer } from "../ipc/controlServer.js";
import type { ControlHandler } from "../ipc/controlServer.js";
import { ControlRequestError } from "../ipc/controlError.js";
import { DataRootLock } from "../runtime/lock.js";
import { resolveServerLayout } from "../runtime/paths.js";
import type { ServerLayout } from "../runtime/paths.js";
import { CORE_HEARTBEAT_INTERVAL_MS, CORE_UNRESPONSIVE_HEARTBEAT_PERIODS } from "../contracts.js";
import type { DataRootLockLoss } from "../runtime/lock.js";
import { ReleaseManager } from "../runtime/releaseManager.js";
import { createStatusPersister } from "../runtime/statusSnapshot.js";
import { recoverSupervisorStartup } from "../runtime/startupRecovery.js";
import { waitForUpdateReady } from "../runtime/updateReadiness.js";
import { createRollbackFailure } from "../runtime/updateErrors.js";
import { updateErrorMessage } from "../runtime/updateErrors.js";
import { CrashBudget } from "./crashBudget.js";
import { requestCoreMaintenance } from "./coreMaintenanceRequest.js";
import { SOURCE_SERVER_UPDATE_RUNNING_TASKS_ERROR_CODE } from "@zcode/shared";
import { CORE_KILL_TIMEOUT_MS } from "../contracts.js";
import { CORE_READY_TIMEOUT_MS } from "../contracts.js";
import { CORE_STOP_GRACE_TIMEOUT_MS } from "../contracts.js";
import type { RuntimeIdentity } from "../contracts.js";

/* oxlint-disable eslint(max-lines) -- Supervisor 集中维护生命周期、Core 代际和更新回滚状态机，启动恢复锁边界修复不应拆散其原子流程。 */

// 生命周期事件按运维排障判据用 info/warn/error（出问题时运维要能在日志里看到）；
// 高频 heartbeat/task-activity 明细走 debug，避免生产日志膨胀。
const log = createServiceLogger("server-supervisor", {
  sink: new Console({ stdout: process.stderr, stderr: process.stderr }),
});

export interface CoreLauncher {
  launch(generation: number, release?: ReleaseManifest | null): ChildProcess;
}

export interface SupervisorOptions {
  layout?: ServerLayout;
  launcher: CoreLauncher;
  version: string;
  /** 当前 Supervisor bundle 所属 immutable release；开发态入口允许缺失。 */
  supervisorReleaseId?: string;
  serviceRegistered?: boolean;
  /** 测试和诊断可缩短 ready 等待；生产默认使用 CORE_READY_TIMEOUT_MS。 */
  coreReadyTimeoutMs?: number;
  /** 测试可缩短 Core 优雅退出和强杀后的终态等待；生产默认使用 contracts 中的停止预算。 */
  coreStopGraceTimeoutMs?: number;
  coreKillTimeoutMs?: number;
  now?: () => number;
  onStopped?: () => void;
  /**
   * 路径上的 data-root lock 已不属于本实例；Core 已停止，调用方按原因结束进程：
   * missing 以非 0 退出，让服务管理器拉起新 owner；taken 以 0 退出，新 owner 已在运行。
   */
  onServerRootLost?: (loss: DataRootLockLoss) => void;
}

type StopMode = "ordinary" | "idle" | "graceful";

type LifecycleOperationKind =
  | "stop"
  | "graceful-stop"
  | "idle-stop"
  | "update"
  | "uninstall"
  | "maintenance";
class IdleStopBlocked extends Error {}

export class Supervisor {
  private readonly layout: ServerLayout;
  private readonly lock: DataRootLock;
  private readonly crashBudget: CrashBudget;
  private readonly releaseManager: ReleaseManager;
  private core: ChildProcess | undefined;
  private writerWaitTimedOutCore: ChildProcess | undefined;
  private control: Awaited<ReturnType<typeof createControlServer>> | undefined;
  private state: LifecycleState = "stopped";
  private generation = 0;
  private host: string | null = null;
  private port: number | null = null;
  private startedAt: number | null = null;
  private runningTaskCount = 0;
  private runningTasks: SourceServerRunningTask[] | undefined;
  private lastExitReason: string | null = null;
  private readonly persistStatusSnapshot: () => Promise<void>;
  private lifecycleOperation:
    | { kind: LifecycleOperationKind; promise: Promise<unknown> }
    | undefined;
  private activeRelease: ReleaseManifest | null = null;
  private coreVersion: string | undefined;
  private coreReleaseId: string | undefined;
  /**
   * 当前 Core 的致命原因摘要：Core 发来的 fatal，或 Supervisor 判定的无响应；随 Core 作用域清空，
   * Core 退出时拼进 lastExitReason。
   */
  private coreFatalMessage: string | undefined;
  /** 当前 ready Core 已连续多少个 heartbeat 周期没有 IPC 消息；随 Core 作用域清空。 */
  private coreSilentPeriods = 0;
  private coreLivenessTimer: NodeJS.Timeout | undefined;
  private serverRootLost = false;

  public constructor(private readonly options: SupervisorOptions) {
    this.layout = options.layout ?? resolveServerLayout();
    this.lock = new DataRootLock(this.layout.lockFile);
    this.crashBudget = new CrashBudget({ now: options.now });
    this.releaseManager = new ReleaseManager(this.layout);
    this.persistStatusSnapshot = createStatusPersister(
      this.layout.statusFile,
      () => this.status(),
      (error) => log.warn("failed to persist status snapshot", error),
      () => this.ownsServerRoot(),
    );
  }

  private async ownsServerRoot(): Promise<boolean> {
    // Bug 原因（ZCT-2112854001415753728）：daemon 运行中 server root 被删除或替换后，本实例的锁、control socket
    // 和 Core 写的 ingress-token 都随旧目录消失，Supervisor 却仍按路径把 ready 与旧端口写进新 root 的 status.json。
    // probe 与 serve --daemon 都把这份快照当成新 root 的 daemon，随后读 token 失败；OS service 的 unit 仍 active，
    // start 不会拉起新实例，每次重连都一样。
    // 修复：写快照前确认路径上的锁仍是自己的；不是就不再写，停掉 Core 后结束进程，由服务管理器或下一次
    // serve --daemon 拉起真正的 owner。
    if (this.serverRootLost) return false;
    const loss = await this.lock.readLoss();
    if (!loss) return true;
    this.serverRootLost = true;
    void this.stepDownAfterServerRootLost(loss);
    return false;
  }

  private async stepDownAfterServerRootLost(loss: DataRootLockLoss): Promise<void> {
    log.error("data-root lock is gone or owned by another instance; stopping this supervisor", {
      serverRoot: this.layout.serverRoot,
      loss,
    });
    // 不走 stopInternal：control.close() 与锁释放按路径清理，路径上的 socket 和锁可能已属于新 owner。
    await this.stopCore("server root lost").catch((error: unknown) => {
      log.error("failed to stop server core after server root was lost", error);
    });
    this.options.onServerRootLost?.(loss);
  }

  public async start(): Promise<ServerStatus> {
    if (this.state === "ready" || this.state === "starting") return this.status();
    await this.releaseManager.ensure();
    await this.lock.acquire();
    try {
      // 启动恢复会回写 current.json 并删除 update-transaction.json，必须先取得
      // data-root 单实例锁；否则存活 Supervisor 的 apply-update 会与第二个启动者竞态，
      // 造成内存继续运行新 release、磁盘 current pointer 却被回滚到旧 release。
      await recoverSupervisorStartup(
        this.releaseManager,
        this.layout.uninstalledFile,
        this.layout.serverRoot,
        async (error) => {
          this.state = "stop-failed";
          this.lastExitReason = `update rollback recovery failed: ${updateErrorMessage(error)}`;
          await this.persistStatusSnapshot();
        },
      );
      // recovery 可能已经恢复 current pointer；必须在恢复后读取，避免启动已回滚的 candidate。
      this.activeRelease = await this.releaseManager.readCurrentForExecution();
      await mkdir(this.layout.runDir, { recursive: true, mode: 0o700 });
      const handler: ControlHandler = (request) => this.handleControl(request);
      this.control = await createControlServer(this.layout.controlEndpoint, handler);
      this.state = "starting";
      log.info("supervisor started", {
        serverRoot: this.layout.serverRoot,
        version: this.options.version,
      });
      this.launchCore();
      await this.persistStatusSnapshot();
      return this.status();
    } catch (error) {
      // 只在 recovery 失败时释放锁是不够的：mkdir、control server、Core 启动或
      // 初始状态落盘失败会留下锁（以及可能已启动的 Core），同一 Supervisor 重试会把
      // 自己识别成另一个实例。启动临界区必须在确认 Core/control 都收口后才释放锁。
      const recoveryFailed = this.state === "stop-failed";
      let coreStopped = this.core === undefined;
      if (this.core) {
        try {
          await this.stopCore("startup-failed");
          coreStopped = true;
        } catch (stopError) {
          log.error("failed to stop Core after supervisor startup failure", stopError);
        }
      }

      let controlClosed = this.control === undefined;
      if (this.control) {
        try {
          await this.control.close();
          this.control = undefined;
          controlClosed = true;
        } catch (closeError) {
          log.error("failed to close control server after supervisor startup failure", closeError);
        }
      }

      if (coreStopped && controlClosed) {
        // 恢复失败本身已经写入 stop-failed；即使没有 Core/control 需要收口，也保留该
        // 状态，让 status 继续暴露待人工处理的事务，同时释放锁允许同实例稍后重试。
        this.state = recoveryFailed ? "stop-failed" : "stopped";
        await this.persistStatusSnapshot().catch((snapshotError) => {
          log.warn(
            "failed to persist stopped state after supervisor startup failure",
            snapshotError,
          );
        });
        await this.lock.release();
      } else {
        this.state = "stop-failed";
        await this.persistStatusSnapshot().catch((snapshotError) => {
          log.warn(
            "failed to persist stop-failed state after supervisor startup failure",
            snapshotError,
          );
        });
      }
      throw error;
    }
  }

  public async stop(reason = "requested"): Promise<ServerStatus> {
    return await this.runLifecycleOperation("stop", () => this.stopInternal(reason));
  }

  private async stopInternal(reason: string, mode: StopMode = "ordinary"): Promise<ServerStatus> {
    if (!this.core) {
      const alreadyStopped = this.state === "stopped";
      this.state = "stopped";
      await this.persistStatusSnapshot();
      await this.control?.close();
      this.control = undefined;
      await this.lock.release();
      if (!alreadyStopped) this.options.onStopped?.();
      return this.status();
    }
    try {
      await this.stopCore(reason, mode);
    } catch (error) {
      if (!(error instanceof IdleStopBlocked)) throw error;
      // 拒绝状态已在同代 Core 的回执处同步恢复；不能在 await 后覆盖已到达的 exit。
      log.info("server.idle_stop", {
        correlationId: randomUUID(),
        outcome: "blocked",
        reasonCode: "native_activity",
      });
      return this.status();
    }
    this.state = "stopped";
    await this.persistStatusSnapshot();
    await this.control?.close();
    this.control = undefined;
    await this.lock.release();
    log.info("supervisor stopped", { reason });
    this.options.onStopped?.();
    return this.status();
  }

  private async stopCore(reason: string, mode: StopMode = "ordinary"): Promise<void> {
    if (!this.core) return;
    this.state = "stopping";
    this.lastExitReason = reason;
    log.info("stopping server core", { reason, pid: this.core.pid });
    const core = this.core;
    try {
      await new Promise<void>((resolve, reject) => {
        // 发出 SIGKILL 后不能最多等两秒便无条件返回：未观察到子进程终态
        // 也会释放 data-root lock，随后可启动第二个 Core。只有 exit/close 能证明进程
        // 已收口；强杀后仍无终态必须失败并保留 Core 引用和锁。
        let killTimer: NodeJS.Timeout | undefined;
        let settled = false;
        const cleanup = (): void => {
          clearTimeout(graceTimer);
          if (killTimer) clearTimeout(killTimer);
          core.off("exit", finish);
          core.off("close", finish);
          core.off("error", handleError);
          core.off("message", idleResult);
        };
        const finish = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };
        const fail = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(
            new Error(
              mode === "graceful"
                ? "Graceful shutdown was not delivered"
                : mode === "idle"
                  ? "Idle stop was not confirmed; instance retained"
                  : `Server Core pid ${core.pid ?? "unknown"} did not terminate after SIGKILL`,
            ),
          );
        };
        const handleError = (error: Error): void => {
          log.warn("server core emitted an error while stopping; awaiting exit or close", error);
        };
        const forceKill = (): void => {
          if (mode === "idle") {
            fail();
            return;
          }
          log.warn("server core did not exit within grace period, sending SIGKILL", {
            pid: core.pid,
          });
          core.kill("SIGKILL");
          if (!settled) {
            killTimer = setTimeout(fail, this.options.coreKillTimeoutMs ?? CORE_KILL_TIMEOUT_MS);
          }
        };
        const graceTimer = setTimeout(() => {
          // 显式优雅停机保留同代 writer，迟到的真实退出仍由此操作收口。
          if (mode === "graceful") return;
          forceKill();
        }, this.options.coreStopGraceTimeoutMs ?? CORE_STOP_GRACE_TIMEOUT_MS);
        core.once("exit", finish);
        core.once("close", finish);
        core.once("error", handleError);
        const idleResult = (message: unknown): void => {
          if (
            mode !== "idle" ||
            typeof message !== "object" ||
            message === null ||
            !("type" in message) ||
            message.type !== "idle-stop-blocked" ||
            settled
          )
            return;
          settled = true;
          // 回执与 exit 在同一事件循环仲裁。先恢复 ready，使紧随其后的 exit
          // 走正常恢复；异步 catch 不得再把 crashed 覆盖成无 Core 的 ready。
          if (this.core === core && this.state === "stopping") {
            this.state = "ready";
            this.lastExitReason = "idle-stop-blocked";
          }
          cleanup();
          reject(new IdleStopBlocked());
        };
        core.on("message", idleResult);
        try {
          core.send({ command: mode === "idle" ? "shutdown-if-idle" : "shutdown" });
        } catch {
          // IPC 已关闭不代表 OS 进程已退出，直接强杀后仍等待 exit/close 终态。
          clearTimeout(graceTimer);
          if (mode === "graceful") fail();
          else forceKill();
        }
      });
    } catch (error) {
      if (this.core === core) {
        if (!(error instanceof IdleStopBlocked)) {
          this.state = "stop-failed";
          this.lastExitReason = error instanceof Error ? error.message : String(error);
        }
        await this.persistStatusSnapshot();
      }
      throw error;
    }
    if (this.core === core) {
      this.core = undefined;
      this.clearCoreScopedStatus();
    }
  }

  private async applyUpdate(force: boolean): Promise<unknown> {
    const pending = await this.releaseManager.readPending();
    if (!pending) throw new Error("No pending release is prepared");
    if (this.runningTaskCount > 0 && !force) {
      throw new ControlRequestError(
        SOURCE_SERVER_UPDATE_RUNNING_TASKS_ERROR_CODE,
        "Running tasks require --force for update",
        false,
      );
    }
    const previous = await this.releaseManager.readCurrent();
    log.info("applying pending release", { version: pending.version, force });
    await this.stopCore("update");
    this.state = "updating";
    await this.persistStatusSnapshot();
    try {
      await this.releaseManager.applyPendingWithTransaction(previous);
      this.activeRelease = pending;
      this.state = "starting";
      this.launchCore();
      await waitForUpdateReady(
        () => this.state,
        this.options.coreReadyTimeoutMs ?? CORE_READY_TIMEOUT_MS,
      );
      await this.releaseManager.completeUpdate();
      log.info("release applied", { version: pending.version });
      return { applied: true, version: pending.version };
    } catch (error) {
      this.enterUpdateRollback();
      // 更新后的 Core 未 ready 时必须先停止仍存活的子进程，再恢复 current 指针。
      // 否则 timeout 路径会覆盖 this.core 引用后遗留新 Core，与回滚后的旧 Core 并存。
      if (this.core) {
        try {
          await this.stopCore("update-rollback");
        } catch (stopError) {
          log.error("failed to stop unhealthy release during rollback", stopError);
          await this.persistStatusSnapshot();
          throw stopError;
        }
      }
      // 恢复 current 指针，避免下一次启动继续使用坏 release。
      log.error("release apply failed, restoring previous current pointer", error);
      try {
        await this.releaseManager.restoreCurrent(previous);
        await this.releaseManager.completeUpdate();
      } catch (rollbackError: unknown) {
        this.state = "stop-failed";
        this.lastExitReason = `rollback pointer restore failed: ${updateErrorMessage(rollbackError)}`;
        await this.persistStatusSnapshot();
        throw createRollbackFailure(error, rollbackError);
      }
      this.activeRelease = previous;
      // 回滚不仅恢复 pointer，还要立即拉起旧 release；否则 daemon 会以 stopped 留在
      // 不可用状态，用户必须手工 restart 才能恢复服务。
      this.state = "stopped";
      if (previous) {
        this.state = "starting";
        this.launchCore();
        try {
          await waitForUpdateReady(
            () => this.state,
            this.options.coreReadyTimeoutMs ?? CORE_READY_TIMEOUT_MS,
          );
        } catch (rollbackError) {
          log.error("previous release rollback failed", rollbackError);
          // 旧 release ready 超时只改状态会让仍存活的 Core、PID 和 lock 与 stopped 脱节；复用 stopCore 等待 exit/close，失败则保持 stop-failed。
          if (this.core) await this.stopCore("update-rollback");
          this.state = "stopped";
        }
      }
      await this.persistStatusSnapshot();
      throw error;
    }
  }

  public status(includeCapabilities = false): ServerStatus {
    return {
      protocolVersion: SERVER_CLI_PROTOCOL_VERSION,
      // 默认响应和快照维持旧严格 reader 的字段集合，能力必须显式协商。
      ...(includeCapabilities
        ? {
            capabilities: {
              idleStop: true as const,
              gracefulStop: true as const,
              dataRootLock: "kernel-sqlite-v1" as const,
              liveStatus: true as const,
              ...(process.platform === "win32" ? {} : { idleMaintenance: true as const }),
            },
          }
        : {}),
      state: this.state,
      pid: this.core?.pid ?? null,
      port: this.port,
      host: this.host,
      // status.version 保持 Core/current release 的兼容语义；Supervisor 自身版本与 release
      // 由独立 runtime-identity control 返回，避免向严格持久化 schema 增加字段击穿旧版回滚。
      version: this.activeRelease?.version ?? this.options.version,
      generation: this.generation,
      startedAt: this.startedAt,
      lastExitReason: this.lastExitReason,
      serviceRegistered: this.options.serviceRegistered ?? false,
      runningTaskCount: this.runningTaskCount,
      crashBudget: this.crashBudget.snapshot(),
      updatedAt: Date.now(),
    };
  }

  private runtimeIdentity(): RuntimeIdentity {
    return {
      supervisorVersion: this.options.version,
      ...(this.options.supervisorReleaseId
        ? { supervisorReleaseId: this.options.supervisorReleaseId }
        : {}),
      ...(this.activeRelease?.version ? { activeReleaseVersion: this.activeRelease.version } : {}),
      ...(this.activeRelease?.releaseId ? { activeReleaseId: this.activeRelease.releaseId } : {}),
      ...(this.coreVersion ? { coreVersion: this.coreVersion } : {}),
      ...(this.coreReleaseId ? { coreReleaseId: this.coreReleaseId } : {}),
    };
  }

  private launchCore(): void {
    const generation = ++this.generation;
    const child = this.options.launcher.launch(generation, this.activeRelease);
    this.core = child;
    this.clearCoreScopedStatus();
    log.info("launching server core", { generation, pid: child.pid });
    child.on("message", (raw: unknown) => this.handleCoreMessage(child, generation, raw));
    let terminalObserved = false;
    let spawnErrorReason: string | undefined;
    const handleTerminal = (reason: string): void => {
      if (terminalObserved) return;
      terminalObserved = true;
      if (this.core !== child || this.state === "stopping" || this.state === "stopped") return;
      // Bug 原因：Core 启动失败时先发 fatal 再退出，旧逻辑用退出码覆盖 fatal，status 只剩
      // "core exited code=1"，CLI 与远端都看不到 Core 为什么起不来（3.16.2 远端超时工单）。
      // fatal 拼在退出码之后保留，并受 status schema 的 500 字符上限约束。
      const exitReason = this.coreFatalMessage
        ? `${reason}: ${this.coreFatalMessage}`.slice(0, 500)
        : reason;
      if (this.state === "stop-failed") {
        // stop 已失败时继续保留锁；迟到的终态只清除已死亡 child，不得计入 crash budget
        // 或启动替代 Core。用户重试 stop 后再释放 control socket 与 data-root lock。
        this.core = undefined;
        this.clearCoreScopedStatus();
        this.lastExitReason = exitReason;
        void this.persistStatusSnapshot();
        return;
      }
      const writerWaitTimedOut = this.writerWaitTimedOutCore === child;
      this.core = undefined;
      this.clearCoreScopedStatus();
      this.state = "crashed";
      this.lastExitReason = writerWaitTimedOut ? "writer-lock-timeout" : exitReason;
      // 已确认的 writer 等待超时是资源阻断，沿原重启入口重试，不污染真实崩溃预算。
      const decision = writerWaitTimedOut
        ? { shouldRestart: true, delayMs: CRASH_BACKOFF_MS[0] }
        : this.crashBudget.recordCrash();
      if (!decision.shouldRestart) {
        this.state = "crash-loop-stopped";
        log.error("server core crash budget exhausted, entering crash-loop-stopped", {
          lastExitReason: this.lastExitReason,
        });
        void this.persistStatusSnapshot();
        return;
      }
      log.warn(
        writerWaitTimedOut
          ? "server core writer wait expired, scheduling retry"
          : "server core crashed, scheduling restart",
        {
          lastExitReason: this.lastExitReason,
          delayMs: decision.delayMs,
        },
      );
      void this.persistStatusSnapshot();
      setTimeout(() => {
        if (this.state !== "crashed") return;
        this.state = "starting";
        this.launchCore();
      }, decision.delayMs).unref();
    };
    // fork 的 execPath 不存在/不可执行时 Node 只发 error + close，不发 exit。
    // error 与 exit 必须共用一次性终态，否则未处理的 error 会杀死 Supervisor，并让更新
    // 已写入的新 current pointer 绕过 catch/rollback。
    child.once("error", (error: Error & { code?: string }) => {
      spawnErrorReason = `core spawn error code=${error.code ?? "unknown"}: ${error.message}`;
      this.lastExitReason = spawnErrorReason;
      log.error("server core process error", error);
      void this.persistStatusSnapshot();
    });
    child.once("exit", (code, signal) => {
      handleTerminal(
        spawnErrorReason ?? `core exited code=${code ?? "null"} signal=${signal ?? "none"}`,
      );
    });
    child.once("close", (code, signal) => {
      handleTerminal(
        spawnErrorReason ?? `core closed code=${code ?? "null"} signal=${signal ?? "none"}`,
      );
    });
  }

  private handleCoreMessage(child: ChildProcess, expectedGeneration: number, raw: unknown): void {
    // 旧 child 的 message listener 会跨 generation 存活，延迟 heartbeat/ready
    // 可覆盖当前 Core 的状态。消息必须同时绑定当前 child；ready 还需匹配启动 generation。
    if (this.core !== child) return;
    // 任意一条来自当前 Core 的 IPC 消息都证明它的事件循环在运行。
    this.coreSilentPeriods = 0;
    const parsed = coreMessageSchema.safeParse(raw);
    if (!parsed.success) {
      return;
    }
    const message = parsed.data;
    if (message.type === "ready") {
      // ready 只对当前 starting 的 Core 有效；stopping/stopped/stop-failed 阶段的迟到消息
      // 不能复活已经收口或进入不确定终态的 Supervisor。
      if (message.generation !== expectedGeneration || this.state !== "starting") return;
      this.state = "ready";
      this.host = message.host;
      this.port = message.port;
      this.generation = message.generation;
      this.startedAt = Date.now();
      if (this.lastExitReason === "writer-lock-busy") this.lastExitReason = null;
      this.coreVersion = message.version;
      this.coreReleaseId = message.releaseId;
      this.watchCoreLiveness(child);
      log.info("server core ready", {
        host: this.host,
        port: this.port,
        generation: this.generation,
      });
    } else if (message.type === "startup-wait") {
      if (this.state !== "starting") return;
      this.lastExitReason = message.reason;
      log.warn("server.core.startup", {
        correlationId: randomUUID(),
        outcome: "blocked",
        reasonCode: message.reason,
        generation: expectedGeneration,
      });
    } else if (message.type === "heartbeat" || message.type === "task-activity") {
      this.runningTaskCount = message.runningTaskCount;
      this.runningTasks = message.runningTasks;
      log.debug("core activity snapshot", {
        type: message.type,
        runningTaskCount: message.runningTaskCount,
      });
    } else if (message.type === "fatal") {
      if (message.reason === "writer-lock-timeout" && this.state === "starting") {
        this.writerWaitTimedOutCore = child;
        log.warn("server.core.writer_wait", {
          reasonCode: message.reason,
          generation: expectedGeneration,
        });
      } else log.error("server core reported fatal error", { message: message.message });
      this.coreFatalMessage = message.message;
      this.lastExitReason = message.message;
    } else if (message.type === "exit") {
      this.lastExitReason = message.reason;
      log.info("server core reported exit", { reason: message.reason });
    }
    void this.persistStatusSnapshot();
  }

  private enterUpdateRollback(): void {
    // 候选 Core 崩溃后 handleTerminal 会将状态置为 crashed 并安排自动重启；
    // 回滚文件操作期间必须先离开 crashed，否则定时器会用坏的 activeRelease 再次拉起 Core。
    if (this.state === "crashed") this.state = "updating";
  }

  private watchCoreLiveness(child: ChildProcess): void {
    // Bug 原因（ZCT-2113570821476302848）：Core 的事件循环被同步工作占满后，进程仍在，但不发 heartbeat、
    // 不响应握手，也执行不了 JS 层的 SIGTERM 处理。Supervisor 只在 Core 退出时才走 crash budget，
    // status 一直报 ready，Desktop 回退的 serve --daemon 也只复用同一端口，设备只能人工 kill -9。
    // 修复：ready 后按 heartbeat 周期计数，连续 N 个周期没有任何 IPC 消息就 SIGKILL，由既有的退出
    // 处理按崩溃重启。只计周期、不比较时钟：Supervisor 自身被挂起时检查不执行，不会把挂起时长算成沉默。
    if (this.coreLivenessTimer) clearInterval(this.coreLivenessTimer);
    const timer = setInterval(() => {
      if (this.core !== child || this.state !== "ready") return;
      this.coreSilentPeriods += 1;
      if (this.coreSilentPeriods < CORE_UNRESPONSIVE_HEARTBEAT_PERIODS) return;
      clearInterval(timer);
      this.coreLivenessTimer = undefined;
      const silentMs = this.coreSilentPeriods * CORE_HEARTBEAT_INTERVAL_MS;
      this.coreFatalMessage = `core unresponsive: no IPC message for ${silentMs}ms`;
      log.warn("server core unresponsive, sending SIGKILL", {
        pid: child.pid,
        generation: this.generation,
        silentMs,
      });
      child.kill("SIGKILL");
    }, CORE_HEARTBEAT_INTERVAL_MS);
    timer.unref();
    this.coreLivenessTimer = timer;
  }

  private clearCoreScopedStatus(): void {
    this.writerWaitTimedOutCore = undefined;
    if (this.coreLivenessTimer) clearInterval(this.coreLivenessTimer);
    this.coreLivenessTimer = undefined;
    this.coreSilentPeriods = 0;
    this.host = null;
    this.port = null;
    this.startedAt = null;
    this.runningTaskCount = 0;
    this.runningTasks = undefined;
    this.coreVersion = undefined;
    this.coreReleaseId = undefined;
    this.coreFatalMessage = undefined;
  }

  private async handleControl(request: ControlRequest): Promise<unknown> {
    switch (request.command) {
      case "ping":
        return { protocolVersion: SERVER_CLI_PROTOCOL_VERSION };
      case "status":
        return this.status(request.includeCapabilities === true);
      case "running-tasks":
        return this.runningTasks ?? null;
      case "runtime-identity":
        return this.runtimeIdentity();
      case "maintenance":
        return await this.runLifecycleOperation("maintenance", async () => {
          // 当前持久维护记录依赖 POSIX 目录 fsync；Windows 未验证前不能报告可用能力。
          if (process.platform === "win32")
            throw new Error("Core maintenance unavailable on this platform");
          const core = this.core;
          if (this.state !== "ready" || !core) throw new Error("Core maintenance unavailable");
          const result = await requestCoreMaintenance(core, request.input).catch((error) => {
            log.warn("server.maintenance", {
              operationId: request.input.operationId,
              action: request.input.action,
              outcome: "blocked",
              reasonCode: "unconfirmed",
            });
            throw error;
          });
          if (this.core !== core || this.state !== "ready")
            throw new Error("Core maintenance generation changed");
          log.info("server.maintenance", {
            operationId: request.input.operationId,
            action: request.input.action,
            outcome: result.state,
            reasonCode: result.reasonCode,
          });
          return result;
        });
      case "graceful-stop":
        this.startAcknowledgedLifecycleOperation("graceful-stop", () =>
          this.stopInternal("graceful control request", "graceful"),
        );
        return { stopping: true };
      case "stop":
      case "stop-if-idle":
        if (
          request.command === "stop-if-idle" &&
          (this.state !== "ready" || this.runningTaskCount > 0)
        ) {
          log.info("server.idle_stop", {
            correlationId: randomUUID(),
            outcome: "blocked",
            reasonCode: "native_activity_unknown_or_busy",
          });
          return { stopping: false, reason: "native_activity_unknown_or_busy" };
        }
        this.startAcknowledgedLifecycleOperation(
          request.command === "stop-if-idle" ? "idle-stop" : "stop",
          () =>
            this.stopInternal(
              request.command === "stop-if-idle" ? "idle" : "control request",
              request.command === "stop-if-idle" ? "idle" : "ordinary",
            ),
        );
        return { stopping: true };
      case "prepare-update":
        return {
          status: this.runningTaskCount ? "blocked" : "ready",
          runningTaskCount: this.runningTaskCount,
        };
      case "apply-update":
        return await this.runLifecycleOperation("update", () =>
          this.applyUpdate(request.force === true),
        );
      case "prepare-uninstall":
        return {
          status: this.runningTaskCount ? "blocked" : "ready",
          runningTaskCount: this.runningTaskCount,
        };
      case "confirm-uninstall":
        if (request.confirmation !== "DELETE")
          throw new Error("Uninstall confirmation must be DELETE");
        // Bug 修复：spec 要求 uninstall 前检查运行任务（R2-CLI-10）。旧实现只有
        // prepare-uninstall 会返回 blocked 却没有任何调用方消费它，confirm-uninstall
        // 直接停 Core 删数据，运行中的任务会被无提示中断。这里在最后防线上强制 guard，
        // 有运行任务时返回结构化错误并保持原状态。
        if (this.runningTaskCount > 0) {
          throw new Error(
            `Cannot uninstall while ${this.runningTaskCount} task(s) are running; stop the server first`,
          );
        }
        log.info("uninstall confirmed, stopping server");
        this.startAcknowledgedLifecycleOperation("uninstall", () => this.stopInternal("uninstall"));
        return { uninstalled: true };
    }
  }

  private runLifecycleOperation<T>(
    kind: LifecycleOperationKind,
    operation: () => Promise<T>,
  ): Promise<T> {
    this.assertLifecycleOperationCanStart(kind);
    const active = this.lifecycleOperation;
    if (active && active.kind === kind) {
      return active.promise as Promise<T>;
    }
    // 普通停止不能复用条件停止结果；无论条件被拒还是超时，都继续其自身语义。
    const previous =
      active?.kind === "idle-stop" && kind === "stop"
        ? active.promise.catch(() => undefined)
        : Promise.resolve();
    const promise = previous.then(operation);
    this.lifecycleOperation = { kind, promise };
    void promise.then(
      () => {
        if (this.lifecycleOperation?.promise === promise) this.lifecycleOperation = undefined;
      },
      () => {
        if (this.lifecycleOperation?.promise === promise) this.lifecycleOperation = undefined;
      },
    );
    return promise;
  }

  private startAcknowledgedLifecycleOperation(
    kind: LifecycleOperationKind,
    operation: () => Promise<unknown>,
  ): void {
    // ack 型请求也必须在回包前检查 gate；后台 Promise 再 reject 会让客户端误以为
    // stop/uninstall 已受理，实际却只在 Supervisor 日志里留下冲突。
    this.assertLifecycleOperationCanStart(kind);
    const started = this.runLifecycleOperation(kind, async () => {
      // control response 必须先写回原 socket；直接关闭 control server 会与 dispatch 互等。
      await new Promise<void>((resolve) => setImmediate(resolve));
      return await operation();
    });
    void started.catch((error: unknown) => {
      log.error(`lifecycle operation ${kind} failed`, error);
    });
  }

  private assertLifecycleOperationCanStart(kind: LifecycleOperationKind): void {
    const active = this.lifecycleOperation;
    if (
      !active ||
      (kind === active.kind &&
        (kind === "stop" || kind === "idle-stop" || kind === "graceful-stop")) ||
      (kind === "stop" && active.kind === "idle-stop")
    )
      return;
    throw new ControlRequestError(
      "operation-in-progress",
      `Lifecycle operation ${active.kind} is already in progress`,
      true,
    );
  }
}
