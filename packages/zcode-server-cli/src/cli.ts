import { waitForPersistedStatus, recordSupervisorStartupFailure, readSupervisorStartupFailure, waitForControlReady, waitForSupervisorReady, readControlStatus } from "./runtime/startupReadiness.js";
import { fork } from "node:child_process";
import { access, mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { isPublicZCodeErrorCode, ZCODE_VERSION, type PublicZCodeErrorCode } from "@zcode/shared";
import { prepareServerCredentialFile } from "@zcode/shared/credential-security";
import { SourceServerWorkspaceAliasRepo } from "@zcode/services/node";
import { runtimeMaintenanceParamsSchema, runtimeMaintenanceResultSchema } from "@zcode/shared";
import { CORE_KILL_TIMEOUT_MS, CORE_READY_TIMEOUT_MS, CORE_STOP_GRACE_TIMEOUT_MS, SERVER_CREDENTIAL_FORMAT, SERVER_CREDENTIAL_FORMAT_ENV, controlRequestSchema, createStoppedServerStatus, serverStatusSchema, type ServerStatus } from "./contracts.js";
import { isControlEndpointUnavailable, requestControl } from "./ipc/controlClient.js";
import type { ServiceDescriptor } from "./platform/serviceManager.js";
import { resolveCanonicalServerLayout, resolveServerLayout } from "./runtime/paths.js";
import { validateServerInstallOwnership } from "./runtime/installationOwnership.js";
import { createReleaseAgentWiring, type BundledAgentWiring } from "./runtime/agentWiring.js";
import { writeStableLauncher } from "./runtime/stableLauncher.js";
import {
  runLocalArchiveUpdateCommand,
  runUpdateCommand,
  type UpdateDaemonHandoff,
  type UpdateCliIO,
} from "./runtime/updateCommand.js";
import { DataRootLock } from "./runtime/lock.js";
import { ReleaseManager } from "./runtime/releaseManager.js";
import { createUpdateDaemonHandoff } from "./runtime/updateHandoff.js";
import { UPDATE_CORE_CRASHED_MESSAGE } from "./runtime/updateReadiness.js";
import { uninstallRuntimeAssets, describeLockInspection } from "./runtime/uninstallGuard.js";
import { readPersistedStatus, readPersistedStatusDetailed } from "./runtime/statusSnapshot.js";
import {
  isStoppedServerStatus,
  readStatusForStopWithoutControl,
  stopSupervisorAndWait,
  waitForServerStopped,
} from "./runtime/shutdownWait.js";
export { readPersistedStatus } from "./runtime/statusSnapshot.js";
import { hasLegacyServiceRegistration, unregisterLegacyServiceForRoot } from "./runtime/serviceInstallation.js";
import { ProxyStdioError, runProxyStdio } from "./server-core/proxyStdio.js";

export interface CliIO extends UpdateCliIO {
  stderr?: { write(value: string): void };
  confirm?: (prompt: string) => Promise<string>;
  legacyDelegate?: (argv: readonly string[]) => Promise<number>;
}

export interface ServerCliRuntimeOptions {
  bundledAgentWiring?: BundledAgentWiring | null;
  /** Trusted assembly display metadata; does not change technical product identity. */
  applicationName?: string;
  proxyStdioStreams?: { input: Readable; output: Writable };
  workspaceAliasRepo?: Pick<SourceServerWorkspaceAliasRepo, "retryFailedWorkspace">;
  /** process/service manager 是更新协调器的外部边界；测试可注入受控实现。 */
  updateDaemonHandoff?: UpdateDaemonHandoff;
}

const stdout = (io: CliIO, value: unknown): void =>
  io.stdout?.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`);
const stderr = (io: CliIO, value: unknown): void =>
  io.stderr?.write(`${value instanceof Error ? value.message : String(value)}\n`);

async function acquireLifecycleCommandLock(
  layout: ReturnType<typeof resolveServerLayout>,
  conflictMessage: string,
): Promise<DataRootLock> {
  const lock = new DataRootLock(layout.updateLockFile);
  try {
    await lock.acquire();
    return lock;
  } catch (error) {
    if (error instanceof Error && error.message.includes("already running")) {
      throw new Error(conflictMessage, { cause: error });
    }
    throw error;
  }
}

export function serviceRegistrationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ZCODE_SERVER_SKIP_SERVICE_REGISTRATION !== "1";
}

export function daemonStartupMode(env: NodeJS.ProcessEnv = process.env): "service" | "fallback" {
  return serviceRegistrationEnabled(env) ? "service" : "fallback";
}

export function isRegisteredServiceEntry(args: readonly string[]): boolean {
  return args.includes("--service-entry");
}

export const SERVER_SERVICE_ARGS = ["serve", "--supervisor"] as const;

export function shouldRegisterService(
  daemonRequested: boolean,
  supervisorProcess: boolean,
): boolean {
  return daemonRequested && !supervisorProcess;
}

export async function runServerCli(
  argv: readonly string[],
  io: CliIO = {},
  runtimeOptions: ServerCliRuntimeOptions = {},
): Promise<number> {
  const json = argv.includes("--json");
  try {
    const applicationName = runtimeOptions.applicationName ?? io.applicationName;
    if (
      applicationName !== undefined &&
      (!applicationName.trim() ||
        applicationName.length > 128 ||
        /[\u0000-\u001f\u007f]/.test(applicationName))
    ) {
      throw new Error("application-brand.invalid-display-name");
    }
    io = { ...io, applicationName };
    const parsed = parseServerCliArguments(argv);
    const command = parsed.argv[0];
    if (command === "version" || command === "--version") {
      // Bug 原因：Server --version 过去落入 legacy delegate，实际输出取决于旁边的 Agent
      // zcode.cjs，Desktop probe 无法稳定判断 Server compatibility。
      stdout(io, json ? { product: "zcode-server", version: ZCODE_VERSION } : ZCODE_VERSION);
      return 0;
    }
    const proxyStdioRequested =
      command === "proxy-stdio" || (command === "server" && parsed.argv[1] === "proxy-stdio");
    const migrateRetryRequested = command === "migrate" && parsed.argv[1] === "retry";
    if (!command) {
      return await (io.legacyDelegate?.(parsed.argv) ?? delegateLegacyCli(parsed.argv, io));
    }
    // 同一物理 data-root 的符号链接别名会派生不同 control endpoint 和 OS service
    // identity。生命周期命令统一在 IO 前收敛 root，避免第二个 Supervisor 绕过探测重复注册。
    const layout =
      [
        "serve",
        "status",
        "running-tasks",
        "runtime-identity",
        "stop",
        "graceful-stop",
        "stop-if-idle",
        "restart",
        "update",
        "uninstall",
        "maintenance",
      ].includes(command) ||
      proxyStdioRequested ||
      migrateRetryRequested
        ? await resolveCanonicalServerLayout(parsed.layout.serverRoot)
        : parsed.layout;
    if (["serve", "update"].includes(command) && parsed.argv.includes("--prepare-credentials")) {
      // Desktop 的在线更新先于 ensureDaemon；候选 Core 启动前也必须准备同一持久密钥。
      // 共享库已被同机 Desktop 固定为系统库时改用 Server 自有库（ZCT-2120452663971209216），
      // Core 启动时按同一事实选择凭据文件。
      await prepareServerCredentialFile({
        sharedFilePath: layout.sharedCredentialsFile,
        serverFilePath: layout.serverCredentialsFile,
        // 只有 update 存在由已安装的旧 owner 托管的候选阶段；serve 由当前制品自己执行。
        candidateHostedByPreV2Owner:
          command === "update" && (await candidateHostedByPreV2Owner(layout)),
      });
    }
    if (proxyStdioRequested) {
      try {
        await runProxyStdio({
          layout,
          input: runtimeOptions.proxyStdioStreams?.input ?? process.stdin,
          output: runtimeOptions.proxyStdioStreams?.output ?? process.stdout,
        });
        return 0;
      } catch (error) {
        const code = error instanceof ProxyStdioError ? error.code : "proxy-stdio-failed";
        io.stderr?.write(
          `${JSON.stringify({ ok: false, code, error: error instanceof Error ? error.message : String(error) })}\n`,
        );
        return 1;
      }
    }
    if (migrateRetryRequested) {
      const pathIndex = parsed.argv.indexOf("--path");
      const workspacePath = pathIndex >= 0 ? parsed.argv[pathIndex + 1] : undefined;
      if (!workspacePath) throw new Error("migrate retry requires --path");
      if (!isAbsolute(workspacePath)) throw new Error("migrate retry --path must be absolute");
      const result = await (
        runtimeOptions.workspaceAliasRepo ?? new SourceServerWorkspaceAliasRepo()
      ).retryFailedWorkspace(workspacePath);
      stdout(io, json ? { ok: true, ...result } : `Migration recovered: ${result.canonicalKey}`);
      return 0;
    }
    switch (command) {
      case "serve":
        return await runServe(parsed.argv.slice(1), io, json, layout, runtimeOptions);
      case "stop":
        if (parsed.argv.includes("--if-idle")) return await runControl("stop-if-idle", io, json, {}, layout);
        // Bug 原因：runControl 不接收 argv，`stop --wait` 曾被当成 ack 型 stop 立即返回，
        // 桌面端会在远端仍持锁时报告“已停止”。--wait 必须走统一的停止等待。
        if (parsed.argv.includes("--wait")) return await runStopAndWait(io, layout);
        return await runControl(command, io, json, {}, layout);
      case "restart": {
        // 与 update / uninstall 同一把生命周期命令锁：多台电脑或终端并发时，重启不能停掉正在被更新
        // 或卸载接管的服务。锁被占用时直接失败（不等待、不停止现有服务），沿用 uninstall 的冲突输出。
        const restartLock = await acquireLifecycleCommandLock(
          layout,
          "A ZCode Server update is already running",
        );
        try {
          return await runRestart(io, json, layout, runtimeOptions);
        } finally {
          await restartLock.release();
        }
      }
      case "status":
      case "running-tasks":
      case "runtime-identity":
      case "graceful-stop":
      case "stop-if-idle":
        return await runControl(
          command,
          io,
          json,
          {},
          layout,
          parsed.argv.includes("--live"),
        );
      case "maintenance": {
        const input = runtimeMaintenanceParamsSchema.parse({
          action: parsed.argv[1],
          operationId: parsed.argv[parsed.argv.indexOf("--operation-id") + 1],
        });
        return await runControl("maintenance", io, json, { input }, layout);
      }
      case "update": {
        const updateLock = await acquireLifecycleCommandLock(
          layout,
          `Another ${io.applicationName ?? "ZCode"} Server update is already running`,
        );
        const updateDaemonHandoff =
          runtimeOptions.updateDaemonHandoff ?? createUpdateDaemonHandoff();
        try {
          if (parsed.argv.includes("--from-archive")) {
            return await runLocalArchiveUpdateCommand(
              parsed.argv,
              io,
              json,
              layout,
              () => requestApplyUpdate(layout, parsed.argv.includes("--force")),
              updateDaemonHandoff,
            );
          }
          return await runUpdateCommand(
            parsed.argv,
            io,
            json,
            layout,
            () => requestApplyUpdate(layout, parsed.argv.includes("--force")),
            updateDaemonHandoff,
          );
        } finally {
          await updateLock.release();
        }
      }
      case "uninstall": {
        const uninstallLock = await acquireLifecycleCommandLock(
          layout,
          `A ${io.applicationName ?? "ZCode"} Server update is already running`,
        );
        try {
          return await runUninstall(io, json, layout);
        } finally {
          await uninstallLock.release();
        }
      }
      default:
        return await (io.legacyDelegate?.(parsed.argv) ?? delegateLegacyCli(parsed.argv, io));
    }
  } catch (error: unknown) {
    if (json) {
      const structured =
        error && typeof error === "object"
          ? (error as { code?: unknown; retryable?: unknown })
          : null;
      const publicCode = isPublicZCodeErrorCode(structured?.code) ? structured.code : undefined;
      stdout(io, {
        ok: false,
        ...(publicCode ? { code: publicCode } : {}),
        ...(publicCode && typeof structured?.retryable === "boolean"
          ? { retryable: structured.retryable }
          : {}),
        error: error instanceof Error ? error.message : String(error),
      });
    } else stderr(io, error);
    return 1;
  }
}

function parseServerCliArguments(argv: readonly string[]): {
  argv: readonly string[];
  layout: ReturnType<typeof resolveServerLayout>;
} {
  const rootOptionIndexes = argv.flatMap((value, index) =>
    value === "--server-root" ? [index] : [],
  );
  if (rootOptionIndexes.length > 1) throw new Error("--server-root may only be specified once");
  const rootOptionIndex = rootOptionIndexes[0];
  if (rootOptionIndex === undefined) return { argv, layout: resolveServerLayout() };
  const serverRoot = argv[rootOptionIndex + 1];
  if (!serverRoot) throw new Error("--server-root requires an absolute path");
  if (!isAbsolute(serverRoot)) throw new Error("--server-root must be an absolute path");
  return {
    argv: argv.filter(
      (_value, index) => index !== rootOptionIndex && index !== rootOptionIndex + 1,
    ),
    layout: resolveServerLayout(serverRoot),
  };
}

async function runServe(
  args: readonly string[],
  io: CliIO,
  json: boolean,
  layout: ReturnType<typeof resolveServerLayout>,
  runtimeOptions: ServerCliRuntimeOptions,
): Promise<number> {
  const daemonRequested = args.includes("--daemon");
  const supervisorProcess = args.includes("--supervisor");
  if (shouldRegisterService(daemonRequested, supervisorProcess)) {
    // 失败详情只采用本次启动之后写下的 Supervisor 失败记录（R2 §7.1）。
    const startupStartedAt = Date.now();
    let startupMode = daemonStartupMode();
    const platform =
      process.platform === "darwin" || process.platform === "linux" ? process.platform : "win32";
    if (startupMode === "service") {
      const { isServiceManagerAvailable } = await import("./platform/serviceManager.js");
      if (!(await isServiceManagerAvailable(platform))) {
        // Bug 原因：SSH 过去把 transport 类型等同于“必有 systemd --user/launchd”。
        // 容器、最小系统和无 user bus 的非交互会话因此在安装完成后必然连接失败。
        startupMode = "fallback";
      }
    }
    const legacyIdentityMigration =
      startupMode === "service" && (await hasLegacyServiceRegistration(layout));
    const existing = await readControlStatus(layout, 500);
    if (existing && (existing.state === "ready" || existing.state === "starting")) {
      // Bug 原因：fallback 现在可能是 systemd 装载失败的正常结果。旧逻辑在服务管理器可用时停掉空闲
      // fallback 再注册，重连时只会再次注册失败并重新拉起；有运行任务时还直接报错，连接被阻断。
      // 存活的 daemon 一律复用，只有同 root 的旧 identity service 仍需迁移。
      if (!legacyIdentityMigration) {
        // Bug 原因：复用 starting 的 Supervisor 时曾立即以 exit 0 返回 port:null，Desktop 只认带端口的
        // 成功结果，于是报 "did not report a valid ingress port"，daemon 随后照常 ready。
        const reused = existing.state === "ready" ? existing : await waitForControlReady(layout);
        if (json) stdout(io, reused);
        else
          stdout(io, `${io.applicationName ?? "ZCode"} Server ${reused.state} at ${reused.host ?? ""}:${reused.port ?? ""}`);
        return 0;
      }
      if (existing.runningTaskCount > 0) {
        throw new Error(
          `Cannot replace legacy service daemon while ${existing.runningTaskCount} task(s) are running; stop the server first`,
        );
      }
      // 旧 identity 的 daemon 会持有 data-root lock，直接注册并启动新 identity 只能
      // 拉起一个立即锁冲突的 Supervisor。空闲时先收口旧 daemon，再注册新 identity。
      await stopSupervisorAndWait(layout, "legacy service migration");
    } else if (existing?.state === "stop-failed" && existing.pid === null) {
      // Bug 原因：stop-failed 的 Supervisor 观察到迟到的 Core 终态后仍持有锁和 control socket，
      // 直接启动只会让新 Supervisor 锁冲突，设备在手工 stop 前无法恢复。已无存活 Core 时由
      // 原 owner 按 stop 契约收口；pid 仍存在则不发 stop，继续由锁 fail-closed。
      await stopSupervisorAndWait(layout, "stop-failed restart");
    }
    // 没有复用、也没有被停止的现有 Supervisor（如 crash-loop-stopped）仍在运行并持有锁；
    // 等待失败时带出它在 control 上的实时状态。
    const unreusedSupervisor =
      existing &&
      existing.state !== "ready" &&
      existing.state !== "starting" &&
      !(existing.state === "stop-failed" && existing.pid === null)
        ? existing
        : undefined;
    const baselineUpdatedAt = (await readPersistedStatus(layout))?.updatedAt ?? 0;
    let serviceStarted = false;
    let serviceFallbackReason: string | undefined;
    let childEarlyExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let reapForkedSupervisor: (() => Promise<void>) | undefined;
    let registeredServiceDescriptor: ServiceDescriptor | undefined;
    if (startupMode === "service") {
      const {
        createDaemonServiceDescriptor,
        isServiceLoadFailure,
        registerService,
        serviceDescriptorPath,
      } = await import("./platform/serviceManager.js");
      await writeStableLauncher(layout, platform, {
        command: process.execPath,
        entry: process.argv[1] ?? fileURLToPath(import.meta.url),
      });
      const descriptor = createDaemonServiceDescriptor({ platform, layout });
      await mkdir(layout.serviceDir, { recursive: true, mode: 0o700 });
      const descriptorPath = serviceDescriptorPath(layout, descriptor);
      await writeFile(descriptorPath, descriptor.content, "utf8");
      await unregisterLegacyServiceForRoot(layout);
      try {
        await registerService(descriptor, descriptorPath);
        serviceStarted = true;
        registeredServiceDescriptor = descriptor;
      } catch (error) {
        // Bug 原因：能力探测只证明 user manager 的 bus 能连上。enable 由 manager 用它自己的组列表和
        // 挂载视图读取 unit；manager 启动后才加入的组、manager 的私有 /tmp 都让它读不到 server root，
        // 旧规则把这次失败直接返回，SSH 每次重连都失败，而同一 root 的 detached fallback 能正常运行。
        // 装载阶段失败时本次没有启动任何 unit，改用 fallback 并带回原因；启动阶段失败时 unit 已启用，
        // 未标记阶段的错误（launchd / Task Scheduler）也不能确认现场，仍原样返回。
        if (!isServiceLoadFailure(error)) throw error;
        serviceFallbackReason = (error as Error).message.trim();
        if (!json)
          stderr(io, `Starting ZCode Server in detached fallback mode: ${serviceFallbackReason}`);
      }
    }
    if (!serviceStarted) {
      // Bug 原因：archive bootstrap 协调更新时 import.meta.url 指向临时解压目录；handoff
      // 后该目录会被清理。fallback 必须复用本次目标 release 的真实 argv 入口。
      const supervisorEntry = process.argv[1] ?? fileURLToPath(import.meta.url);
      const child = fork(
        supervisorEntry,
        [...SERVER_SERVICE_ARGS, "--server-root", layout.serverRoot],
        {
          detached: true,
          stdio: "ignore",
          env: {
            ...process.env,
            ZCODE_DATA_BASE_DIR: layout.dataBaseDir,
            ZCODE_SERVER_ROOT: layout.serverRoot,
          },
        },
      );
      child.unref();
      // Supervisor 是独立 daemon，不需要保留 CLI↔Supervisor 的 IPC 通道；关闭该通道
      // 才能让一次性的 `serve --daemon` CLI 在返回 ready 后真正退出。
      child.disconnect();
      // 子 Supervisor 以 detached + stdio ignore 启动，锁冲突等启动失败时静默退出；
      // 记录早退信息让等待循环立即报告真实原因。
      const childExited = new Promise<void>((resolve) => {
        child.once("exit", (code, signal) => {
          childEarlyExit = { code, signal };
          resolve();
        });
      });
      reapForkedSupervisor = async () => {
        // 已 unref 的 child 不再撑住事件循环；不重新 ref 的话，CLI 会在 exit 到达前无输出地退出。
        child.ref();
        child.kill("SIGKILL");
        await childExited;
      };
    }
    // Bug 原因（ZCT-2117253090228297728 / ZCT-2117275161536565248）：本次启动没有写过状态时，错误只有原首句，
    // 而原因都在远端：现有 Supervisor 停在 crash-loop-stopped、新 Supervisor 写状态前就失败（fallback 方式的输出被
    // stdio:ignore 丢弃，OS service 只进 journal）、unit 无法执行或被结束。等待失败时补齐 CLI 已掌握的这些事实。
    const readStartupFailureFacts = async (): Promise<string[]> => {
      const facts: string[] = [];
      if (unreusedSupervisor) {
        facts.push(
          `running supervisor: state=${unreusedSupervisor.state}${unreusedSupervisor.lastExitReason ? `, last exit: ${unreusedSupervisor.lastExitReason}` : ""}`,
        );
      }
      const supervisorFailure = await readSupervisorStartupFailure(layout, startupStartedAt);
      if (supervisorFailure) facts.push(`supervisor: ${supervisorFailure}`);
      if (registeredServiceDescriptor) {
        const { describeServiceState } = await import("./platform/serviceManager.js");
        const serviceState = await describeServiceState(registeredServiceDescriptor);
        if (serviceState) facts.push(`service: ${serviceState}`);
      }
      return facts;
    };
    let started: ServerStatus;
    try {
      started = await waitForPersistedStatus(
        layout,
        "ready",
        baselineUpdatedAt,
        () =>
          childEarlyExit
            ? `ZCode Server daemon exited before ready (code=${childEarlyExit.code ?? "null"} signal=${childEarlyExit.signal ?? "none"})`
            : undefined,
        serviceStarted,
        readStartupFailureFacts,
      );
    } catch (error) {
      // Bug 原因：CLI 放弃等待后，冷启动过慢的 fallback Supervisor 仍会取锁并 ready，调用方拿到的
      // 失败与远端事实相反，update 回滚的 stop 还可能因它尚未监听 control 而够不着、随后争锁。
      // fallback Supervisor 由本 CLI fork，CLI 是唯一 owner：先强杀并等到 exit 再报失败
      // （Core 经 IPC 断连自行收口，残留锁按 stale 由下一任接管）。OS service 由服务管理器持有，不越权停止。
      await reapForkedSupervisor?.();
      throw error;
    }
    // 回退原因只属于本次启动结果，不写入 status.json。
    if (json) stdout(io, serviceFallbackReason ? { ...started, serviceFallbackReason } : started);
    else stdout(io, `${io.applicationName ?? "ZCode"} Server ${started.state} at ${started.host ?? ""}:${started.port ?? ""}`);
    process.stdin.pause();
    process.stdin.destroy();
    return 0;
  }
  const { Supervisor } = await import("./supervisor/supervisor.js");
  const serviceRegistered = supervisorProcess && isRegisteredServiceEntry(args);
  // 写出第一份状态前的失败（读取 current、安装归属、取 data-root 锁）留下诊断记录，供发起 serve --daemon 的 CLI
  // 带进错误详情；前台 serve 直接把错误输出给用户，不需要记录。
  const recordStartupFailure = async (error: unknown): Promise<never> => {
    if (supervisorProcess) await recordSupervisorStartupFailure(layout, error);
    throw error;
  };
  const executingRelease = await new ReleaseManager(layout)
    .readCurrent()
    .catch(recordStartupFailure);
  const executingEntry = process.argv[1] ?? fileURLToPath(import.meta.url);
  const executingReleaseDir = dirname(dirname(resolve(executingEntry)));
  const supervisorReleaseId =
    executingRelease?.releaseId &&
    resolve(executingRelease.releaseDir) === resolve(executingReleaseDir)
      ? executingRelease.releaseId
      : undefined;
  let foregroundStopped: (() => void) | undefined;
  const supervisor = new Supervisor({
    layout,
    launcher: {
      launch: (generation, release) => {
        const runtimeRoot = release?.releaseDir ? join(release.releaseDir, "runtime") : null;
        const corePath = runtimeRoot
          ? join(runtimeRoot, "server-core.js")
          : fileURLToPath(new URL("./server-core.js", import.meta.url));
        const runtimeNode = runtimeRoot
          ? join(runtimeRoot, process.platform === "win32" ? "node.exe" : "node")
          : process.execPath;
        const inheritedEnv = {
          ...process.env,
          ZCODE_DATA_BASE_DIR: layout.dataBaseDir,
          ZCODE_SERVER_ROOT: layout.serverRoot,
        };
        const releaseWiring = runtimeRoot
          ? createReleaseAgentWiring(runtimeRoot, runtimeNode, inheritedEnv)
          : runtimeOptions.bundledAgentWiring;
        return fork(corePath, [String(generation)], {
          execPath: runtimeNode,
          env: {
            ...inheritedEnv,
            [SERVER_CREDENTIAL_FORMAT_ENV]: String(SERVER_CREDENTIAL_FORMAT),
            ...releaseWiring,
            ...(runtimeRoot ? { ZCODE_SERVER_RUNTIME_ROOT: runtimeRoot } : {}),
            ...(release?.releaseId ? { ZCODE_SERVER_RELEASE_ID: release.releaseId } : {}),
          },
          stdio: ["ignore", "ignore", "ignore", "ipc"],
        });
      },
    },
    version: ZCODE_VERSION,
    ...(supervisorReleaseId ? { supervisorReleaseId } : {}),
    serviceRegistered,
    onStopped: () => {
      process.stdin.pause();
      foregroundStopped?.();
      if (supervisorProcess) process.disconnect?.();
    },
    // 失去 server root 后 control server 仍在监听，不能靠 return 结束进程；关闭它又会按路径删掉新 owner 的 socket。
    // 锁文件不存在属于异常退出：OS service 按 Restart=on-failure / KeepAlive 重新拉起真正的 owner。
    // Bug 原因：锁已被其他 owner 接管时也以 1 退出。共享 home 的两台主机都把对方活着的锁判为 stale，
    // 两边的服务管理器轮流重启、互相接管，每轮都停掉 Core。新 owner 已在运行，以 0 退出，服务管理器不再重启。
    onServerRootLost: (loss) => process.exit(loss === "missing" ? 1 : 0),
  });
  // 启动期也必须处理停止信号；等待 start 临界区收口后走同一原生 stop。
  const starting = supervisor.start().catch(recordStartupFailure);
  const readiness = new AbortController();
  let signalStop: Promise<ServerStatus> | undefined;
  const finish = (): void => {
    signalStop ??= starting.then(() => supervisor.stop("signal"));
    void signalStop.catch(() => undefined);
    readiness.abort();
  };
  process.once("SIGINT", finish);
  process.once("SIGTERM", finish);
  let started = false;
  try {
    await starting;
    started = true;
    const status = await waitForSupervisorReady(supervisor, readiness.signal);
    if (!status) {
      await signalStop;
      return 0;
    }
    if (json) stdout(io, status);
    else
      stdout(
        io,
        `${io.applicationName ?? "ZCode"} Server ${status.state} at ${status.host ?? ""}:${status.port ?? ""}`,
      );
    await new Promise<void>((resolve) => {
      foregroundStopped = resolve;
    });
    await signalStop;
  } catch (error) {
    // 抢锁失败的启动者没有生命周期所有权，不能写 stopped 快照覆盖存活 owner。
    if (started) await supervisor.stop("startup-failed").catch(() => undefined);
    throw error;
  } finally {
    process.off("SIGINT", finish);
    process.off("SIGTERM", finish);
  }
  return 0;
}

// apply-update 服务端最坏路径包含旧 Core 停止、新 Core ready 等待、新 Core 回滚停止、
// 旧 Core ready 等待以及旧 Core ready 超时后的再次停止，即三次停止预算加两次 ready 预算，
// 另需为 current/pending 文件操作和 IPC 调度留出余量。客户端超时必须覆盖完整回滚路径，
// 否则 CLI 会在 update 仍在后台执行时误报超时（R2-CLI-08）。
export const APPLY_UPDATE_TIMEOUT_MS =
  3 * (CORE_STOP_GRACE_TIMEOUT_MS + CORE_KILL_TIMEOUT_MS) + 2 * CORE_READY_TIMEOUT_MS + 30_000;

async function requestApplyUpdate(
  layout: ReturnType<typeof resolveServerLayout>,
  force: boolean,
): Promise<unknown> {
  try {
    return await requestControl(
      layout.controlEndpoint,
      { command: "apply-update", ...(force ? { force: true } : {}) },
      APPLY_UPDATE_TIMEOUT_MS,
    );
  } catch (error: unknown) {
    // Bug 原因（ZCT-2125046248573526016）：候选 Core 启动失败时，原因只留在 Supervisor 的
    // lastExitReason 里，update 只返回这一句，桌面端和工单都看不到新 Core 为什么起不来。
    // 在线更新时 Supervisor 是旧版本，改不到，所以由执行 update 的 CLI 读回原因。
    // 只在崩溃路径追加：该字段此时由候选 Core 的终态处理写入，回滚拉起旧 Core 并 ready 不清除它；
    // ready 超时路径下候选 Core 由回滚停止，不更新该字段，读到的可能是更早的原因。
    if (!(error instanceof Error) || error.message !== UPDATE_CORE_CRASHED_MESSAGE) throw error;
    const status = await requestControl(layout.controlEndpoint, { command: "status" })
      .then((value) => value as { state?: unknown; lastExitReason?: unknown } | null)
      .catch(() => null);
    const lastExitReason = status?.lastExitReason;
    if (typeof lastExitReason !== "string" || !lastExitReason.trim()) throw error;
    // Bug 原因（评审）：lastExitReason 只有一个槽位。回滚拉起的旧 Core 也崩溃或 ready 超时时，它被
    // 旧 Core 的原因或 "update-rollback" 覆盖，apply-update 仍返回同一句崩溃原文，原实现照常追加，
    // 把旧 Core 的原因写成候选 Core 起不来的原因。state=ready 表示回滚的旧 Core 已就绪、没有覆盖该
    // 字段；其他状态改用带状态的标签，同时带出 Server 已不在服务这一事实。
    const detail =
      status?.state === "ready"
        ? `last exit: ${lastExitReason.trim()}`
        : `server state after rollback: ${String(status?.state)}, last exit: ${lastExitReason.trim()}`;
    // 详情可能含 permission denied、ECONNREFUSED 等文本，Desktop 按文本猜类别时会改报其他类别。
    // 显式带上追加前 Desktop 按 restart 阶段兜底得到的同一类别，详情只用于展示。
    throw Object.assign(new Error(`${error.message} (${detail})`, { cause: error }), {
      code: "remote-install-failed" satisfies PublicZCodeErrorCode,
    });
  }
}

/**
 * 更新候选 Core 是否将由不认识 v2 凭据的 Supervisor 托管；没有已安装制品（首装）时不存在旧 owner。
 * 只认读到的事实（声明文件可读且没有声明、Supervisor 有应答）：改用自有库不可回退，读不到时不能
 * 当作旧 owner 在托管。
 *
 * Bug 原因（评审）：原实现只看已安装制品的声明。候选阶段只在 Supervisor 在线时存在；离线时 update
 * 直接切换 current 指针，之后启动的是新制品的 Supervisor，它托管的 Core 能读共享库里的 v2。离线
 * 更新因此被多余地移到空的自有库，丢失非 allowlist 凭据。修复：还要求 Supervisor 正在应答 control
 * 请求，与 update 命令自己的在线判定同一标准。不校验应答内容：旧 Supervisor 的 status 字段不必符合
 * 当前 schema，校验失败会被当成离线，在线更新又会失败并回滚。
 */
async function candidateHostedByPreV2Owner(
  layout: ReturnType<typeof resolveServerLayout>,
): Promise<boolean> {
  const releases = new ReleaseManager(layout);
  const installed = await releases.readCurrent();
  if (
    installed === null ||
    (await releases.readCredentialFormatDeclaration(installed)) !== "undeclared"
  ) {
    return false;
  }
  return await requestControl(layout.controlEndpoint, { command: "status" }).then(
    () => true,
    () => false,
  );
}

async function runControl(
  command: string,
  io: CliIO,
  json: boolean,
  extra: Record<string, unknown> = {},
  layout = resolveServerLayout(),
  liveStatus = false,
): Promise<number> {
  const request = controlRequestSchema.parse({
    id: "cli",
    command,
    ...extra,
    ...(command === "status" && liveStatus ? { includeCapabilities: true } : {}),
  });
  let result: unknown;
  try {
    result = await requestControl(
      layout.controlEndpoint,
      request,
      command === "apply-update"
        ? APPLY_UPDATE_TIMEOUT_MS
        : command === "maintenance"
          ? 35_000
          : undefined,
    );
  } catch (error: unknown) {
    if (command === "status" && !liveStatus) {
      const persisted = await readPersistedStatusDetailed(layout);
      result = persisted.status ?? createStoppedServerStatus(ZCODE_VERSION);
    } else if (command === "stop") {
      // 快照缺失表示 daemon 从未写出过状态，按已停止输出。
      result =
        (await readStatusForStopWithoutControl(layout, error)) ??
        createStoppedServerStatus(ZCODE_VERSION);
    } else if (
      (command === "stop-if-idle" || command === "graceful-stop") &&
      isControlEndpointUnavailable(error)
    ) {
      const persisted = await readPersistedStatusDetailed(layout);
      if (persisted.state === "invalid" || persisted.state === "unreadable") {
        throw error;
      }
      if (
        persisted.status &&
        persisted.status.state !== "stopped" &&
        persisted.status.state !== "uninstalled"
      ) {
        throw error;
      }
      if (command === "stop-if-idle" || command === "graceful-stop") {
        // 缺失 socket 不是停止证明；条件停止的离线重试同时核验两份内核互斥。
        await waitForServerStopped(layout);
        const writer = await new DataRootLock(join(layout.runDir, "core.lock")).inspect();
        if (writer.state !== "missing" && writer.state !== "stale") throw error;
      }
      // Supervisor 停止时会先关闭 control socket，再由 CLI 落盘 stopped 状态。
      // 重复 stop 发生在这个窗口后不应因为 socket 不存在而变成失败。
      result = persisted.status ?? createStoppedServerStatus(ZCODE_VERSION);
    } else {
      throw error;
    }
  }
  if (command === "status") {
    const status = serverStatusSchema.parse(result);
    if (liveStatus && status.capabilities?.liveStatus !== true) {
      throw new Error("Supervisor does not support capability-negotiated live status");
    }
    // 也收敛上一候选版留下的带 capabilities 快照，供旧严格 reader 诊断。
    if (!liveStatus) delete status.capabilities;
    result = status;
  }
  if (command === "maintenance") result = runtimeMaintenanceResultSchema.parse(result);
  if (json) stdout(io, result);
  else stdout(io, result ?? "ok");
  return 0;
}

/**
 * `stop --wait`：data-root 锁释放且 status 为比基线新的 stopped 后才输出最终 ServerStatus（R2 §8.1）。
 * daemon 未运行（锁缺失或 stale）时立即成功；stop-failed 与 control 超时以公开错误码失败。
 */
async function runStopAndWait(
  io: CliIO,
  layout: ReturnType<typeof resolveServerLayout>,
): Promise<number> {
  await stopSupervisorAndWait(layout, "stop");
  const persisted = await readPersistedStatusDetailed(layout);
  const status = persisted.status;
  // Supervisor 已死时快照可能仍停在死前的 ready；输出只表达“已停止”这一最终事实。
  stdout(
    io,
    isStoppedServerStatus(status)
      ? status
      : createStoppedServerStatus(ZCODE_VERSION, {
          serviceRegistered: status?.serviceRegistered ?? false,
        }),
  );
  return 0;
}

/**
 * 整棵进程树重启（R2 §8.1），由发起命令的 CLI 协调，不在持锁的 Supervisor 内自举。
 *
 * Bug 原因：旧 `restart` 只经 control 让 Supervisor 在进程内换 Core，Supervisor 与崩溃预算不变；
 * daemon 未运行或 Supervisor 已死但残留 socket 时直接报错，`crash-loop-stopped` 也无法自救。
 * 现在先用统一停止等待收口现有 Supervisor（锁缺失或 stale 即视为未运行，跳过停止；新的
 * `stop-failed` 以公开码失败且不启动新实例），再按 `serve --daemon` 启动并等 ready。本进程由
 * stable launcher 从 current release 执行，启动方式沿用同一环境判定（OS service / detached fallback）。
 */
async function runRestart(
  io: CliIO,
  json: boolean,
  layout: ReturnType<typeof resolveServerLayout>,
  runtimeOptions: ServerCliRuntimeOptions,
): Promise<number> {
  await stopSupervisorAndWait(layout, "restart");
  return await runServe(["--daemon"], io, json, layout, runtimeOptions);
}

async function runUninstall(
  io: CliIO,
  json: boolean,
  layout: ReturnType<typeof resolveServerLayout>,
): Promise<number> {
  const first = await (io.confirm?.(
    `Type DELETE to uninstall ${io.applicationName ?? "ZCode"} Server: `,
  ) ?? Promise.resolve(""));
  if (first !== "DELETE") throw new Error("Uninstall cancelled");
  const second = await (io.confirm?.("Type DELETE again to confirm: ") ?? Promise.resolve(""));
  if (second !== "DELETE") throw new Error("Uninstall cancelled");
  // 不能把同一个 --server-root 同时作为 allowlist 根和删除目标：包含关系
  // 恒成立，任何绝对目录都能被卸载流程递归删除。停止服务前必须先验证安装归属。
  const ownership = await validateServerInstallOwnership(layout);
  try {
    await runControl("confirm-uninstall", io, json, { confirmation: "DELETE" }, layout);
  } catch (error: unknown) {
    const persisted = await readPersistedStatusDetailed(layout);
    if (isStoppedServerStatus(persisted.status))
      return await finishUninstall(io, json, layout, ownership);
    const lockInspection = await new DataRootLock(layout.lockFile).inspect();
    if (lockInspection.state === "active") {
      throw new Error(`Cannot uninstall while Server lock is held by pid ${lockInspection.pid}`, {
        cause: error,
      });
    }
    if (lockInspection.state === "invalid" || lockInspection.state === "unreadable") {
      throw new Error(
        `Cannot verify Server shutdown before uninstall (${describeLockInspection(lockInspection)})`,
        { cause: error },
      );
    }
  }
  await waitForServerStopped(layout);
  return await finishUninstall(io, json, layout, ownership);
}

async function finishUninstall(
  io: CliIO,
  json: boolean,
  layout: ReturnType<typeof resolveServerLayout>,
  ownership: Awaited<ReturnType<typeof validateServerInstallOwnership>>,
): Promise<number> {
  const preservedPaths = await uninstallRuntimeAssets(layout, ownership);
  if (json) stdout(io, { uninstalled: true, preservedPaths });
  else stdout(io, "uninstalled");
  return 0;
}

async function delegateLegacyCli(argv: readonly string[], io: CliIO): Promise<number> {
  const candidate =
    process.env.ZCODE_LEGACY_CLI_ENTRY?.trim() ||
    join(dirname(fileURLToPath(import.meta.url)), "zcode.cjs");
  try {
    await access(candidate);
  } catch {
    stdout(io, argv.length ? `Unknown command: ${argv[0]}` : "ZCode TUI");
    return argv.length ? 1 : 0;
  }
  const child = fork(candidate, [...argv], { stdio: "inherit" });
  return await new Promise<number>((resolve) => child.once("exit", (code) => resolve(code ?? 1)));
}
