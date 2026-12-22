import {
  CoreErrorType,
  createCoreError,
  traceContextToLogContext,
  type ToolExecutionSpanWriter,
  type TraceContext,
  type TurnId,
} from "@zcode/contracts";
import { createErrorResult } from "./errors.js";
import { emitToolCallError } from "./events.js";
import type { ToolExecutorDeps } from "./types.js";
import type { ExecutableToolCall } from "../types.js";
export async function rejectUnregisteredTool(
  toolCall: ExecutableToolCall,
  emptyToolName: boolean,
  deps: ToolExecutorDeps,
  traceContext: TraceContext,
  turnId: TurnId | undefined,
  telemetry: ToolExecutionSpanWriter | undefined,
  model: ToolExecutorDeps["model"],
  pluginId: string | undefined,
) {
  const result = createErrorResult(
    toolCall,
    createCoreError(
      CoreErrorType.ToolNotFound,
      emptyToolName
        ? "Model returned an invalid tool call: tool name is empty."
        : `Tool not found: ${toolCall.name}`,
      {
        context: { toolCallId: toolCall.id, toolName: toolCall.name },
        recoverable: false,
      },
    ),
  );
  // 空名在 admission 阶段停止会让模型永远收不到配对结果。复用
  // registry-miss 生命周期，provider 内容严格保留模型返回的原始名称（含空白名称）。
  // 修复原因：非空的未知工具名只发 `Tool not found: X` 时没有 tool_use_error 包装。
  // MCP 工具附上所属 server 的状态（仍在连接时指向 WaitForMcpServers），模型据此决定等待还是放弃；
  // 其他后缀（Grep/Glob、未注册的内置工具、大小写）见 docs/model-tool-call-validation.md「未知工具的后缀」。
  const reason = deps.describeUnavailableTool?.(toolCall.name, model) ?? "";
  result.modelContent = `<tool_use_error>Error: No such tool available: ${toolCall.name}${reason}</tool_use_error>`;
  // registry miss 发生在 handler/ToolCallStarted 之前；旧代码只把失败
  // 返回给 provider，没有发布 ToolCallError，V4 tool row 因而永久停在 inputStreaming。
  await emitToolCallError(
    deps,
    toolCall.id,
    traceContext,
    turnId,
    result.error,
    undefined,
    pluginId,
  );
  deps.logger?.warn("Tool call rejected because the tool is not registered", {
    ...traceContextToLogContext(traceContext),
    event: "tool.call.not_found",
    module: "core.tool.executor",
    status: "failed",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
  });
  telemetry?.finishFailed("lookup", "configuration", result.error);
  return result;
}
