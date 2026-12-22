import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { ZCODE_VERSION } from "@zcode/shared";
import { CORE_STARTUP_TIMEOUT_MS, SERVER_READY_WAIT_TIMEOUT_MS, serverStatusSchema, type ServerStatus } from "../contracts.js";
import { requestControl } from "../ipc/controlClient.js";
import type { resolveServerLayout } from "./paths.js";
import { readPersistedStatus } from "./statusSnapshot.js";

// Bug 原因：Core 启动失败时 Supervisor 已把原因写进 status，CLI 等待失败却只报
// "Timed out waiting for Server ready"，3.16.2 远端超时工单因此查不到 Core 为什么起不来。
// 失败时追加本次启动写过的 state 与 lastExitReason；启动前的旧快照不能冒充本次原因。
function describeStartupStatus(status: ServerStatus | null, minUpdatedAt: number): string {
  if (!status || status.updatedAt <= minUpdatedAt) return "";
  return ` (state=${status.state}${status.lastExitReason ? `, last exit: ${status.lastExitReason}` : ""})`;
}

// 追加的 Core 原因可能含 permission denied、ECONNREFUSED、timeout 等文本；Desktop 按文本猜类别时
// 会因此改换 UI 标题。按原首句的类别显式带码（与追加详情前 Desktop 的判定一致），详情只用于展示。
function startupWaitError(
  message: string,
  code: "remote-connection-timeout" | "remote-connection-unknown",
): Error {
  return Object.assign(new Error(message), { code });
}

export async function waitForPersistedStatus(
  layout: ReturnType<typeof resolveServerLayout>,
  expectedState: "ready" | "stopped",
  minUpdatedAt = 0,
  /** 返回值非空表示等待对象已失败，值为错误首句；状态详情由本函数追加。 */
  readEarlyFailure?: () => string | undefined,
  expectedServiceRegistered?: boolean,
  /** 本次启动没有写过状态时，失败详情改用这些事实（R2 §7.1）；只在失败时调用。 */
  readFailureFacts?: () => Promise<string[]>,
): Promise<ServerStatus> {
  const describeFailureFacts = async (): Promise<string> => {
    const facts = (await readFailureFacts?.().catch(() => [])) ?? [];
    return facts.length > 0 ? ` (${facts.join("; ")})` : "";
  };
  const deadline = Date.now() + SERVER_READY_WAIT_TIMEOUT_MS;
  let lastStatus: ServerStatus | null = null;
  while (Date.now() < deadline) {
    const status = await readPersistedStatus(layout);
    if (
      status?.state === expectedState &&
      status.updatedAt > minUpdatedAt &&
      (expectedServiceRegistered === undefined ||
        status.serviceRegistered === expectedServiceRegistered)
    )
      return status;
    lastStatus = status ?? lastStatus;
    const earlyFailure = readEarlyFailure?.();
    if (earlyFailure) {
      // Supervisor 退出前写下的最终状态可能晚于本轮读取，报告前再读一次。
      const detail =
        describeStartupStatus((await readPersistedStatus(layout)) ?? lastStatus, minUpdatedAt) ||
        (await describeFailureFacts());
      throw startupWaitError(
        `${earlyFailure}${detail || `; check ${layout.statusFile} for details`}`,
        "remote-connection-unknown",
      );
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  const detail = describeStartupStatus(lastStatus, minUpdatedAt) || (await describeFailureFacts());
  throw startupWaitError(
    `Timed out waiting for Server ${expectedState}${detail}`,
    "remote-connection-timeout",
  );
}

// Supervisor 写出第一份状态前失败时的诊断记录（R2 §7.1）。失败的实例不持有锁，不能写 status.json；
// 记录只供发起 serve --daemon 的 CLI 带进错误详情，任何状态判断都不读它，写入失败不改变原错误。
export async function recordSupervisorStartupFailure(
  layout: ReturnType<typeof resolveServerLayout>,
  error: unknown,
): Promise<void> {
  const message = (error instanceof Error ? error.message : String(error)).trim().slice(0, 300);
  const temporary = `${layout.supervisorStartupFailureFile}.${process.pid}.tmp`;
  try {
    await mkdir(layout.runDir, { recursive: true, mode: 0o700 });
    await writeFile(
      temporary,
      `${JSON.stringify({ pid: process.pid, version: ZCODE_VERSION, at: Date.now(), message })}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    await rename(temporary, layout.supervisorStartupFailureFile);
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** 读取 at 不早于 since 的失败记录；本次启动之前留下的记录不能冒充本次原因。 */
export async function readSupervisorStartupFailure(
  layout: ReturnType<typeof resolveServerLayout>,
  since: number,
): Promise<string | undefined> {
  try {
    const record = JSON.parse(await readFile(layout.supervisorStartupFailureFile, "utf8")) as {
      at?: unknown;
      message?: unknown;
    };
    if (typeof record.at !== "number" || record.at < since) return undefined;
    return typeof record.message === "string" && record.message.trim()
      ? record.message.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

// 复用的 Supervisor 已在运行，control 是它的实时状态；status.json 可能是旧 Supervisor 留下的
// ready 快照（端口已失效），不能作为复用时的就绪依据。
export async function waitForControlReady(
  layout: ReturnType<typeof resolveServerLayout>,
): Promise<ServerStatus> {
  const deadline = Date.now() + SERVER_READY_WAIT_TIMEOUT_MS;
  let lastStatus: ServerStatus | null = null;
  while (Date.now() < deadline) {
    const status = await readControlStatus(layout, 500);
    if (status?.state === "ready") return status;
    lastStatus = status ?? lastStatus;
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  // 复用的是正在运行的 Supervisor，control 返回的就是它当前的状态，不需要按启动基线过滤。
  throw startupWaitError(
    `Timed out waiting for Server ready${describeStartupStatus(lastStatus, 0)}`,
    "remote-connection-timeout",
  );
}

export async function waitForSupervisorReady(
  supervisor: {
    status: () => ServerStatus;
  },
  signal?: AbortSignal,
): Promise<ServerStatus | undefined> {
  const deadline = Date.now() + CORE_STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (signal?.aborted) return undefined;
    const status = supervisor.status();
    if (status.state === "stopped") return undefined;
    if (status.state === "ready") return status;
    if (status.state === "crash-loop-stopped")
      throw new Error("Server Core entered crash-loop-stopped");
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for Server Core ready");
}

export async function readControlStatus(
  layout: ReturnType<typeof resolveServerLayout>,
  timeoutMs: number,
): Promise<ServerStatus | null> {
  try {
    const result = await requestControl(layout.controlEndpoint, { command: "status" }, timeoutMs);
    return serverStatusSchema.parse(result);
  } catch {
    return null;
  }
}
