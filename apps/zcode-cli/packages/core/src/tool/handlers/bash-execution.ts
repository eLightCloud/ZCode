import { analyzeCmdCommand } from "./guarded/cmd.js";
import { analyzeBashCommand, directAdbWord } from "./bash-command-parser.js";
import {
  BashInputSchema,
  CoreErrorType,
  createCoreError,
  traceContextToLogContext,
  type BashInput,
  type BashOutput,
  type BackgroundExecutionStartResult,
  type CommandExecutionSpanWriter,
  type ExecutionResult,
  type ExecutionRequest,
  type ExecutionRunOptions,
  type TraceContext,
} from "@zcode/contracts";
import {
  shouldInjectEmbeddedSearchBashPrelude,
  supportsEmbeddedSearchShellSelection,
} from "../../embedded-search/shell.js";
import type { ToolEntry, ToolExecutionContext } from "../types.js";
import { resolveToolWorkingDirectory } from "../path-policy.js";
import { decideBashCwdPolicy } from "./bash-cwd-policy.js";
import { analysisContainsDirectoryChange } from "./bash-git-runtime-safety.js";
import {
  createBashBackgroundPerformanceTelemetry,
  createEmptyBashPerformanceTelemetry,
  toBashOutput,
  type BashProgressTiming,
} from "./bash-output.js";
import { attachToolExecutionTelemetry } from "./tool-perf.js";
import { applyBashReadFileStateEffects } from "./bash-read-file-state.js";
import { isBashAutoBackgroundEligible } from "./bash-background-policy.js";
import { supportsBashBackgroundLifecycle } from "./bash-background-lifecycle.js";
import { resolveBashTimeoutMs, type BashTimeoutPolicy } from "../bash-timeout-policy.js";
import {
  emitProgressEvent,
  finishBashCommandTelemetry,
  startBashCommandTelemetry,
  commandCategory,
  commandShellKind,
} from "./bash-execution-telemetry.js";
import { GUARDED_DEFAULT_DIALECT } from "./bash-permissions.js";
// ============================================================
// Bash Tool Handler
// ============================================================

export {
  commandCategory,
  commandShellKind,
  emitProgressEvent,
  finishBashCommandTelemetry,
  startBashCommandTelemetry,
} from "./bash-execution-telemetry.js";

export const MAX_INLINE_OUTPUT_BYTES = 30_000;

export const MAX_RUNTIME_PERSISTED_OUTPUT_BYTES = 5 * 1024 * 1024 * 1024;

export async function executeBashHandler(
  input: unknown,
  context: ToolExecutionContext,
  timeoutPolicy: BashTimeoutPolicy,
): Promise<BashOutput> {
  const parsed = BashInputSchema.parse(input) as BashInput;
  const executionPort = context.executionPort;

  if (!executionPort) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "ExecutionPort is not configured for Bash tool",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: "Bash",
        },
        recoverable: false,
      },
    );
  }

  if (parsed.command.trim().length === 0) {
    const commandTelemetry = startBashCommandTelemetry(parsed, context);
    commandTelemetry?.finishCompleted();
    return emptyBashOutput(parsed);
  }

  const request = createExecutionRequest(parsed, context, timeoutPolicy);
  if (request.command.mode === "shell") {
    request.command.command = await prepareAdbCommand(parsed.command, context, request.cwd!);
  }
  const progressTiming: BashProgressTiming = {};
  const commandTelemetry = startBashCommandTelemetry(parsed, context);
  const processLog: BashProcessLogState = {
    runInBackground: parsed.run_in_background === true,
    startedLogged: false,
  };
  const runOptions = createExecutionRunOptions(
    context,
    progressTiming,
    commandTelemetry,
    processLog,
  );
  // 闲时后台归属由 Runtime 生命周期保留，Bash 复用普通显式/超时后台路径。
  const eligibleForAutoBackground = isBashAutoBackgroundEligible(parsed);
  const backgroundLifecyclePort = supportsBashBackgroundLifecycle(executionPort)
    ? executionPort
    : undefined;

  if (parsed.run_in_background && !backgroundLifecyclePort) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "ExecutionPort does not support the Bash background lifecycle",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: "Bash",
        },
        recoverable: false,
      },
    );
  }

  const runCommand = async () =>
    parsed.run_in_background && backgroundLifecyclePort
      ? backgroundLifecyclePort.runBashWithBackgroundLifecycle(
          request,
          { mode: "explicit" },
          runOptions,
        )
      : eligibleForAutoBackground && backgroundLifecyclePort
        ? backgroundLifecyclePort.runBashWithBackgroundLifecycle(
            request,
            { mode: "auto_on_timeout" },
            runOptions,
          )
        : {
            kind: "foreground" as const,
            result: await executionPort.run(request, runOptions),
          };
  const runResult = commandTelemetry
    ? await commandTelemetry.run(async () => {
        const observed = await runCommand();
        if (observed.kind === "backgrounded") {
          commandTelemetry.finishBackgrounded();
        } else {
          finishBashCommandTelemetry(commandTelemetry, observed.result);
        }
        return observed;
      })
    : await runCommand();

  if (runResult.kind === "backgrounded") {
    // explicit 模式下适配器在 started 事件里就提交后台，之后的事件（含这次 started）都不再转发；
    // 启动日志在这里用 task.pid 补写。auto_on_timeout 已在前台阶段收到 started，不会重复写。
    logBashProcessStarted(context, processLog, runResult.task.pid);
    // auto_on_timeout 只在超时计时器到点时转后台，所以这里记录的就是触发转后台的超时。
    const timedOutAfterMs =
      !parsed.run_in_background && eligibleForAutoBackground ? request.timeoutMs : undefined;
    return toBackgroundedBashOutput(runResult.task, parsed, context, {
      timedOutAfterMs,
      sessionCwd: request.cwd,
    });
  }

  const result = runResult.result;
  logBashProcessExited(context, result);
  const cwdDecision = decideBashCwdPolicy({
    status: result.status,
    exitCode: result.exitCode,
    resolvedCwd: result.resolvedCwd,
    workspaceRoot: context.workspaceRoot,
    runtimeScope: context.runtimeScope,
  });
  if (cwdDecision.nextWorkingDirectory) {
    // 主线程 Bash 成功后会保留项目内 cwd；
    // 离开项目边界时 reset 回原始工作区，并把 reset 文案放进 Bash stderr。
    await context.setWorkingDirectory?.(cwdDecision.nextWorkingDirectory);
  }
  const output = await toBashOutput(result, parsed, context, {
    progressTiming,
    stderrSuffix: cwdDecision.stderrSuffix,
    timeoutMs: request.timeoutMs,
  });
  await applyBashReadFileStateEffects({
    command: parsed.command,
    context,
    output,
    result,
  });
  return output;
}

export function emptyBashOutput(input: BashInput): BashOutput {
  return attachToolExecutionTelemetry(
    {
      stdout: "",
      stderr: "",
      interrupted: false,
      isImage: false,
      noOutputExpected: false,
      status: "completed",
      dangerouslyDisableSandbox: input.dangerouslyDisableSandbox,
    },
    createEmptyBashPerformanceTelemetry(input),
  );
}

export function toBackgroundedBashOutput(
  task: BackgroundExecutionStartResult,
  input: BashInput,
  context: ToolExecutionContext,
  { timedOutAfterMs, sessionCwd }: { timedOutAfterMs?: number; sessionCwd?: string },
): BashOutput {
  // 后台命令结束时不写回会话 cwd；命令会改目录时记下这次执行的 cwd，模型文案据此说明它不变。
  const changesDirectory =
    sessionCwd !== undefined &&
    analysisContainsDirectoryChange(analyzeBashCommand(input.command).commands);
  return attachToolExecutionTelemetry(
    {
      stdout: "",
      stderr: "",
      interrupted: false,
      status: "backgrounded",
      backgroundTaskId: task.taskId,
      ...(timedOutAfterMs !== undefined && timedOutAfterMs > 0 ? { timedOutAfterMs } : {}),
      ...(changesDirectory ? { backgroundSessionCwd: sessionCwd } : {}),
      ...(context.syncSubagent ? { backgroundInSyncSubagent: true } : {}),
      rawOutputPath: task.outputPath,
      persistedOutputPath: task.outputPath,
      stdoutPersistedOutputPath: task.stdoutPersistedOutputPath,
      stderrPersistedOutputPath: task.stderrPersistedOutputPath,
      dangerouslyDisableSandbox: input.dangerouslyDisableSandbox,
    },
    createBashBackgroundPerformanceTelemetry(input),
  );
}

export function createExecutionRunOptions(
  context: ToolExecutionContext,
  progressTiming?: BashProgressTiming,
  telemetry?: CommandExecutionSpanWriter,
  processLog?: BashProcessLogState,
): ExecutionRunOptions {
  return {
    signal: context.abortSignal,
    onEvent: async (event) => {
      if (event.type === "started") {
        if (processLog) logBashProcessStarted(context, processLog, event.pid);
        return;
      }
      if (event.type !== "progress") return;
      if (
        progressTiming &&
        progressTiming.firstOutputMs === undefined &&
        event.stdoutBytes + event.stderrBytes > 0
      ) {
        progressTiming.firstOutputMs = Math.max(0, Math.round(event.elapsedMs));
        telemetry?.markFirstOutput();
      }
      await emitProgressEvent(event, context);
    },
  };
}

export function createExecutionRequest(
  input: BashInput,
  context: ToolExecutionContext,
  timeoutPolicy: BashTimeoutPolicy,
): ExecutionRequest {
  const shellSelection = context.bashShellSelection;
  const bashPrelude =
    shouldInjectEmbeddedSearchBashPrelude() &&
    context.embeddedSearch?.enabled === true &&
    context.embeddedSearch.backend &&
    supportsEmbeddedSearchShellSelection(shellSelection)
      ? {
          kind: "embedded-search" as const,
          backend: context.embeddedSearch.backend,
          ...(context.embeddedSearch.findAndGrepEnabled === false
            ? { findAndGrepEnabled: false }
            : {}),
        }
      : undefined;
  return {
    command: {
      mode: "shell",
      command: input.command,
      shellProfile: "posix-bash",
      ...(shellSelection ? { shellOverride: shellSelection } : {}),
    },
    cwd: resolveToolWorkingDirectory(undefined, {
      operation: "execute",
      workingDirectory: context.workingDirectory,
      workspaceRoot: context.workspaceRoot,
    }),
    ...(bashPrelude ? { bashPrelude } : {}),
    // 会话上下文变量与 hooks 的插件环境一致（configured-runner-input.ts createPluginEnvOverlay）。
    // 自定义命令的 `!` 块改为转交模型经 Bash 执行后，原来由命令解析阶段执行器提供的这组变量
    // 只能在这里提供；插件脚本在自身进程里读取会话 ID 区分会话，缺了它会跨会话生效。
    env: { set: createBashSessionEnv(context) },
    captureCwdAfterSuccess: input.run_in_background ? undefined : true,
    timeoutMs: resolveBashTimeoutMs(input.timeout, timeoutPolicy),
    outputLimit: {
      maxInlineBytes: MAX_INLINE_OUTPUT_BYTES,
      maxBufferBytes: MAX_INLINE_OUTPUT_BYTES,
      maxPersistedBytes: MAX_RUNTIME_PERSISTED_OUTPUT_BYTES,
      persistOutput: input.run_in_background ? "always" : "on_truncate",
    },
    sandbox: {
      enabled: !input.dangerouslyDisableSandbox,
      dangerouslyDisableSandbox: input.dangerouslyDisableSandbox,
    },
    trace: {
      traceId: context.traceId,
      spanId: context.spanId,
      parentSpanId: context.parentSpanId,
      sessionId: context.sessionId,
      turnId: context.turnId,
      attributes: {
        toolCallId: context.toolCallId,
        toolName: "Bash",
      },
    } as unknown as TraceContext,
  };
}

export function createBashTimeoutBudgetResolver(
  timeoutPolicy: BashTimeoutPolicy,
): NonNullable<ToolEntry["resolveTimeoutBudgetMs"]> {
  return (input) => {
    const parsed = BashInputSchema.safeParse(input);
    // 旧 watchdog 直接读取 raw timeout，导致 0 被压成 1ms，且字符串数字绕过
    // Bash policy。这里和 handler 共用 timeout || default / max 解析后再加 cleanup grace。
    return resolveBashTimeoutMs(parsed.success ? parsed.data.timeout : undefined, timeoutPolicy);
  };
}

interface BashProcessLogState {
  runInBackground: boolean;
  /** started 事件和转后台补写两条入口共用，保证每次调用只写一条启动日志。 */
  startedLogged: boolean;
}

function logBashProcessStarted(
  context: ToolExecutionContext,
  state: BashProcessLogState,
  pid: number | undefined,
): void {
  if (state.startedLogged) return;
  state.startedLogged = true;
  context.logger?.info("Bash process started", {
    ...(context.traceContext ? traceContextToLogContext(context.traceContext) : {}),
    event: "tool.bash.process.started",
    module: "core.tool.bash",
    pid,
    runInBackground: state.runInBackground,
    toolCallId: context.toolCallId,
  });
}

function logBashProcessExited(context: ToolExecutionContext, result: ExecutionResult): void {
  context.logger?.info("Bash process exited", {
    ...(context.traceContext ? traceContextToLogContext(context.traceContext) : {}),
    cancelled: result.cancelled,
    durationMs: result.durationMs,
    event: "tool.bash.process.exited",
    exitCode: result.exitCode,
    module: "core.tool.bash",
    pid: result.pid,
    signal: result.signal,
    executionStatus: result.status,
    timedOut: result.timedOut,
    toolCallId: context.toolCallId,
  });
}

function createBashSessionEnv(context: ToolExecutionContext): Record<string, string> {
  // 工作区根目录是会话创建时的工作目录，不随 `cd` 变化。
  return {
    CLAUDE_CODE_SESSION_ID: context.sessionId,
    CLAUDE_PROJECT_DIR: context.workspaceRoot,
    CLAUDE_SESSION_ID: context.sessionId,
    ZCODE_PROJECT_DIR: context.workspaceRoot,
    ZCODE_SESSION_ID: context.sessionId,
  };
}

async function prepareAdbCommand(
  command: string,
  context: ToolExecutionContext,
  cwd: string,
): Promise<string> {
  const dialect = context.bashShellSelection?.dialect ?? GUARDED_DEFAULT_DIALECT;
  // legacy-shell 只在 POSIX 找不到 bash/zsh 时回落 /bin/sh，Windows 不再产出，只按 POSIX 语法识别。
  // 曾额外用 CMD 解析器分析同一命令：CMD 不认 POSIX 单引号和 heredoc，会把文本里的 adb 当命令改写。
  const cmd = dialect === "cmd";
  const windows = cmd || dialect === "git-bash";
  const invocations = cmd
    ? analyzeCmdCommand(command).commands
    : analyzeBashCommand(command).commands.map((invocation) => invocation.words);
  const replacements = new Map<number, { end: number; text: string }>();
  for (const words of invocations) {
    const word = directAdbWord(words, windows, cmd, command);
    if (!word || replacements.has(word.start)) continue;
    const resolve = context.executionPort?.resolveAdbExecutable;
    if (!resolve)
      throw createCoreError(
        CoreErrorType.ConfigurationError,
        "Execution adapter cannot resolve adb safely",
      );
    const result = await resolve.call(context.executionPort, {
      file: word.value,
      cwd,
      workspaceRoot: context.workspaceRoot,
    });
    if (result.status !== "resolved")
      throw createCoreError(
        result.status === "workspace"
          ? CoreErrorType.PermissionDenied
          : CoreErrorType.ConfigurationError,
        result.status === "workspace"
          ? "Workspace-controlled adb execution is blocked. Use an installed SDK outside the workspace."
          : "adb was not found outside the workspace. Configure Android SDK/PATH or use an installed SDK absolute path.",
        {
          context: {
            reason: result.status === "workspace" ? "workspace-adb-blocked" : "adb-not-found",
          },
          recoverable: true,
        },
      );
    // 原禁令按名称误伤合法 SDK；校验后固定到真实绝对路径，避免 Shell 再查找时执行项目里的 adb。
    if (cmd && /[%!"\r\n]/.test(result.path)) {
      throw createCoreError(
        CoreErrorType.ConfigurationError,
        "adb path cannot be safely quoted for CMD",
      );
    }
    const path = dialect === "git-bash" ? result.path.replaceAll("\\", "/") : result.path;
    const text = cmd ? `"${path}"` : `'${path.replaceAll("'", "'\\''")}'`;
    replacements.set(word.start, { end: word.end, text });
  }
  for (const [start, item] of [...replacements].sort(([a], [b]) => b - a)) {
    command = command.slice(0, start) + item.text + command.slice(item.end);
  }
  return command;
}
