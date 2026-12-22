import {
  SessionEventType,
  traceContextToLogContext,
  type TraceContext,
  type TurnId,
  type BackgroundExecutionSnapshot,
} from "@zcode/contracts";
import type { ExecutableToolCall } from "../types.js";
import { isRecord } from "./utils.js";
import {
  registerRuntimeBackgroundTask,
  removeRuntimeBackgroundTask,
  updateRuntimeBackgroundTask,
} from "./background-task-registry.js";
import {
  isBackgroundTaskLaunch,
  backgroundExecutionLogFields,
} from "./background-task-outcomes.js";
import type { BackgroundTaskSnapshot } from "./workflow-artifact.js";
import type { BackgroundTaskTrackerContext } from "./background-tracker-context.js";
import { isSubagentDispatchToolName } from "../compat.js";
import { isTerminalRuntimeTask } from "../../runtime-task/registry.js";
// ⚠ 两个 artifact：上面那个是脚本的**顶层返回值**（引擎内部的 `RunSettlement.artifact`，进
// `<result>`），下面这个是脚本经 `artifact.*` **发布给用户看的产出**（进 `<artifacts>`）。
// 两者在同一条完成通知里并列出现，所以模块也分开。

export async function trackBackgroundTask(
  this: BackgroundTaskTrackerContext,
  toolCall: ExecutableToolCall,
  output: unknown,
  traceContext: TraceContext,
  turnId: TurnId | undefined,
): Promise<void> {
  if (!isRecord(output)) return;
  if (!isBackgroundTaskLaunch(toolCall, output)) return;
  const taskId =
    typeof output.backgroundTaskId === "string"
      ? output.backgroundTaskId
      : typeof output.agentId === "string"
        ? output.agentId
        : undefined;
  if (!taskId || this.backgroundPollers.has(taskId)) return;

  this.backgroundPollers.add(taskId);
  registerRuntimeBackgroundTask(this.deps, toolCall, taskId, output, turnId);
  // 修复原因：Agent 进入后台（run_in_background 启动、autoBackgroundMs 或立即发送转后台）后 child 很快结束时，
  // runner 已把任务改成终态并写了 BackgroundTaskCompleted，这里才写 BackgroundTaskStarted(running)，
  // 投影按后到的事件把它一直显示成运行中。终态只由 runner 的收尾或停止入口（stopTask）提交，Completed 由
  // 提交方写（收尾和 stopTask 都在写完结果文件之后再写）。这里的检查和发起 Started
  // 写入在同一段同步代码里，读到终态就不再写 Started；之后的追踪与收尾照旧。
  const settledLocalAgent = this.isSettledLocalAgentTask(toolCall, taskId);
  try {
    if (!settledLocalAgent) {
      await this.emitBackgroundTaskEvent(
        SessionEventType.BackgroundTaskStarted,
        this.backgroundTaskPayload(toolCall, taskId, "running", undefined, output),
        traceContext,
        turnId,
      );
    }
  } catch (error) {
    this.backgroundPollers.delete(taskId);
    removeRuntimeBackgroundTask(this.deps, toolCall, taskId);
    throw error;
  }

  const hasSnapshotProvider = this.hasBackgroundTaskSnapshotProvider(toolCall);
  const hasDirectWaiter = this.hasDirectBackgroundTaskWaiter(toolCall);
  this.deps.logger?.info?.("Background task tracking started", {
    ...traceContextToLogContext(traceContext),
    event: "background_task.tracking.started",
    hasDirectWaiter,
    hasSnapshotProvider,
    module: "core.tool.executor",
    startedEventSkipped: settledLocalAgent,
    taskId,
    toolName: toolCall.name,
  });

  if (!hasSnapshotProvider && !hasDirectWaiter) {
    this.deps.logger?.info?.("Background task tracking lost without snapshot source", {
      ...traceContextToLogContext(traceContext),
      event: "background_task.tracking.lost",
      module: "core.tool.executor",
      reason: "missing_snapshot_source",
      taskId,
      toolName: toolCall.name,
    });
    updateRuntimeBackgroundTask(this.deps, toolCall, taskId, "lost");
    this.maybeEnqueueBackgroundTaskNotification(
      toolCall,
      taskId,
      "lost",
      undefined,
      traceContext,
      output,
    );
    await this.emitBackgroundTaskEvent(
      SessionEventType.BackgroundTaskCompleted,
      this.backgroundTaskPayload(toolCall, taskId, "lost", undefined, output),
      traceContext,
      turnId,
    );
    this.backgroundPollers.delete(taskId);
    return;
  }

  // registry 的 terminal 先于事件持久化；owner 必须等待整个 tracker，不能只观察状态。
  const tracking = Promise.withResolvers<void>();
  this.deps.registerResidencyBlockingWork?.(tracking.promise);
  const track = (work: Promise<void>) => {
    this.deps.registerResidencyBlockingWork?.(work);
    return work;
  };
  let lastSnapshotSignature = "";
  let completing = false;
  let polling = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let maxRuntimeTimer: ReturnType<typeof setTimeout> | undefined;

  const stopTracking = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    if (maxRuntimeTimer) clearTimeout(maxRuntimeTimer);
    maxRuntimeTimer = undefined;
    this.backgroundPollers.delete(taskId);
    tracking.resolve();
  };

  if (
    toolCall.name === "Bash" &&
    this.deps.runtimeScope === "subagent" &&
    this.deps.subagentBackgroundBashMaxMs !== undefined &&
    this.deps.executionPort?.cancelBackgroundTask
  ) {
    maxRuntimeTimer = setTimeout(() => {
      this.deps.logger?.warn("Subagent background Bash exceeded max runtime; cancelling", {
        ...traceContextToLogContext(traceContext),
        event: "background_task.subagent_bash.max_runtime_exceeded",
        module: "core.tool.executor",
        taskId,
        toolName: toolCall.name,
      });
      void Promise.resolve(this.deps.executionPort?.cancelBackgroundTask?.(taskId)).catch(
        (error) => {
          this.deps.logger?.warn("Subagent background Bash cancellation failed", {
            ...traceContextToLogContext(traceContext),
            errorMessage: error instanceof Error ? error.message : String(error),
            event: "background_task.subagent_bash.cancel_failed",
            module: "core.tool.executor",
            taskId,
            toolName: toolCall.name,
          });
        },
      );
    }, this.deps.subagentBackgroundBashMaxMs);
  }

  const emitRunningUpdate = async (snapshot: BackgroundTaskSnapshot) => {
    if (stopped) return;
    const signature = this.backgroundSnapshotSignature(snapshot);
    if (signature === lastSnapshotSignature) return;
    lastSnapshotSignature = signature;
    updateRuntimeBackgroundTask(this.deps, toolCall, taskId, "running", snapshot);
    await this.emitBackgroundTaskEvent(
      SessionEventType.BackgroundTaskUpdated,
      this.backgroundTaskPayload(toolCall, taskId, "running", snapshot, output),
      traceContext,
      turnId,
    );
  };

  const emitTerminalSnapshot = async (
    snapshot: BackgroundTaskSnapshot | undefined,
  ): Promise<void> => {
    if (stopped || completing) return;
    completing = true;
    try {
      if (!snapshot) {
        this.deps.logger?.info?.("Background task terminal snapshot missing", {
          ...traceContextToLogContext(traceContext),
          event: "background_task.tracking.lost",
          module: "core.tool.executor",
          reason: "snapshot_missing",
          taskId,
          toolName: toolCall.name,
        });
        updateRuntimeBackgroundTask(this.deps, toolCall, taskId, "lost");
        this.maybeEnqueueBackgroundTaskNotification(
          toolCall,
          taskId,
          "lost",
          undefined,
          traceContext,
          output,
        );
        await this.emitBackgroundTaskEvent(
          SessionEventType.BackgroundTaskCompleted,
          this.backgroundTaskPayload(toolCall, taskId, "lost", undefined, output),
          traceContext,
          turnId,
        );
        stopped = true;
        stopTracking();
        return;
      }

      if (snapshot.status === "running") {
        updateRuntimeBackgroundTask(this.deps, toolCall, taskId, "running", snapshot);
        await emitRunningUpdate(snapshot);
        if (!hasSnapshotProvider) {
          stopped = true;
          stopTracking();
        }
        return;
      }

      if (this.isNotifiedLocalAgentSnapshot(toolCall, snapshot)) {
        this.deps.logger?.debug?.(
          "Background task terminal notification already handled by subagent",
          {
            ...traceContextToLogContext(traceContext),
            event: "background_task.tracking.notification_already_handled",
            module: "core.tool.executor",
            taskId,
            toolName: toolCall.name,
          },
        );
        stopped = true;
        stopTracking();
        return;
      }

      this.deps.logger?.info?.("Background task terminal snapshot observed", {
        ...traceContextToLogContext(traceContext),
        event: "background_task.tracking.terminal",
        module: "core.tool.executor",
        taskId,
        taskStatus: snapshot.status,
        toolName: toolCall.name,
        // 与 Bash 前台 `tool.bash.process.*` 日志同一组字段，便于用 pid 对回系统侧记录。
        toolCallId: toolCall.id,
        ...(toolCall.name === "Bash"
          ? backgroundExecutionLogFields(snapshot as BackgroundExecutionSnapshot)
          : {}),
      });
      updateRuntimeBackgroundTask(this.deps, toolCall, taskId, snapshot.status, snapshot);
      this.maybeEnqueueBackgroundTaskNotification(
        toolCall,
        taskId,
        snapshot.status,
        snapshot,
        traceContext,
      );
      await this.emitBackgroundTaskEvent(
        SessionEventType.BackgroundTaskCompleted,
        this.backgroundTaskPayload(toolCall, taskId, snapshot.status, snapshot, output),
        traceContext,
        turnId,
      );
      stopped = true;
      stopTracking();
    } finally {
      completing = false;
    }
  };

  const poll = async () => {
    if (polling || stopped || !hasSnapshotProvider) return;
    polling = true;
    try {
      const snapshot = await this.getBackgroundTaskSnapshot(toolCall, taskId);
      if (stopped || completing) return;
      if (!snapshot) {
        await emitTerminalSnapshot(undefined);
        return;
      }

      if (snapshot.status === "running") {
        await emitRunningUpdate(snapshot);
        return;
      }

      await emitTerminalSnapshot(snapshot);
    } catch (error) {
      this.deps.logger?.warn("Background task polling failed", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        module: "core.tool.executor",
        taskId,
      });
    } finally {
      polling = false;
    }
  };

  const waitForCompletion = async () => {
    try {
      const snapshot = await this.waitForBackgroundTaskSnapshot(toolCall, taskId);
      await emitTerminalSnapshot(snapshot);
    } catch (error) {
      this.deps.logger?.warn("Background task wait failed", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        module: "core.tool.executor",
        taskId,
      });
      if (!hasSnapshotProvider) {
        stopped = true;
        stopTracking();
      }
    }
  };

  if (hasSnapshotProvider) {
    timer = setInterval(() => {
      void track(poll());
    }, 1_000);
    timer.unref?.();
    await track(poll());
  }

  if (hasDirectWaiter && !stopped) {
    void track(waitForCompletion());
  }
}

/** 本地 Agent 任务已由 subagent runner 收口为终态（BackgroundTaskCompleted 由提交终态的一方写）。 */
export function isSettledLocalAgentTask(
  this: BackgroundTaskTrackerContext,
  toolCall: ExecutableToolCall,
  taskId: string,
): boolean {
  if (!isSubagentDispatchToolName(toolCall.name)) return false;
  const task = this.deps.runtimeTaskRegistry?.get(taskId);
  return task?.type === "local_agent" && isTerminalRuntimeTask(task);
}
