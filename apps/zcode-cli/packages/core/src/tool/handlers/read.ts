import type {
  ReadFileStateEntry,
  ToolHandler,
  ToolEntry,
  ToolInputValidationResult,
} from "../types.js";
import {
  CoreErrorType,
  READ_MAX_FILE_SIZE_BYTES,
  ReadInputJsonSchema,
  ReadInputSchema,
  ReadOutputJsonSchema,
  ReadOutputSchema,
  createCoreError,
  getReadInputValidationFailure,
  isCoreError,
  isFileSystemPortError,
  type ReadInput,
  type ReadOutput,
  type FileSystemPort,
  type FileSystemStatResult,
  type TraceContext,
} from "@zcode/contracts";
import { isPdfPath, type ReadTextOutput } from "@zcode/contracts";
import {
  READ_PDF_TOOL_TIMEOUT_MS,
  readPdfFile,
  resolveReadInputSchema,
  resolveReadProviderDescription,
  resolveReadTimeoutBudgetMs,
  supportsPdfForExecution,
} from "./read-pdf.js";
import { resolveWorkspacePath } from "../path-policy.js";
import { findLatestReadFileState } from "../read-file-state.js";
import { inferImageMimeFromPath, readImageFile } from "./read-image.js";
import { inferVideoMimeFromPath } from "../../agent/video-input.js";
import { readVideoFile } from "./read-video.js";
import {
  READ_OUTPUT_TOO_MANY_TOKENS_CODE,
  formatReadBatchNotice,
  readTextFileForModel,
} from "./read-text.js";
import { createReadTrace } from "./read-observation.js";
import {
  getReadFileState,
  isCachedReadFresh,
  normalizeCacheOffset,
  recordReadFileStateMetadata,
  updateReadFileState,
  isSameReadView,
  createReadTextFileStateEntry,
} from "./read-file-state.js";
import { createMissingReadFileMessage } from "./read-missing-file.js";
import { READ_PROVIDER_DESCRIPTION, formatReadModelContent } from "./read-presentation.js";
// ============================================================
// Read Tool Handler
// ============================================================

export { addReadLineNumbers } from "./read-text.js";

export const readHandler: ToolHandler = async (input, context) => {
  const parsed = ReadInputSchema.parse(input) as ReadInput;
  // hook 改写后的输入不再经过 validateInput，这里用同一个预检再拒绝一次。
  const invalid = validateReadInput(parsed);
  if (!invalid.result) return invalid;
  const { file_path, offset, limit, pages } = parsed;
  const fileSystemPort = context.fileSystemPort;

  if (!fileSystemPort) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "FileSystemPort is not configured for Read tool",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: "Read",
        },
        recoverable: false,
      },
    );
  }

  const filePath = resolveWorkspacePath({
    inputPath: file_path,
    operation: "read",
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });

  try {
    const imageMime = inferImageMimeFromPath(filePath);
    if (imageMime) {
      return await readImageFile(filePath, imageMime, context);
    }

    const videoMime = inferVideoMimeFromPath(filePath);
    if (videoMime) {
      return await readVideoFile(filePath, videoMime, context);
    }

    if (isPdfPath(filePath) && supportsPdfForExecution(context)) {
      return await readPdfFile({ filePath, pages }, context);
    }

    const trace = createReadTrace(context);
    const stat = await fileSystemPort.stat(
      { path: filePath, trace },
      { signal: context.abortSignal },
    );
    const readFileState = getReadFileState(context);
    const cacheOffset = normalizeCacheOffset(offset);
    const cached = findLatestReadFileState(readFileState, filePath);
    if (cached && isSameReadView(cached, cacheOffset, limit) && isCachedReadFresh(cached, stat)) {
      // 修复原因：这里的快照只是当时最新记录的副本，冷恢复按它重放会恢复出已不在 active history
      // 里的视图（例如那次真实读取已被 compact 摘要）。不写 live 状态，也不记录快照。
      return { type: "file_unchanged", filePath } satisfies ReadOutput;
    }

    let rangeReadRevision: FileSystemStatResult["revision"] | undefined;
    const output = await readTextFileForModel({
      abortSignal: context.abortSignal,
      filePath,
      fileSystemPort,
      limit,
      onRead: (read) => {
        rangeReadRevision = read.revision;
      },
      offset,
      trace,
    });
    updateReadFileState(readFileState, {
      output,
      path: filePath,
      requestedPath: file_path,
      stat,
      rangeReadRevision,
      offset,
      limit,
    });
    recordReadFileStateMetadata(context, {
      output,
      readFileState,
      toolInput: input,
    });
    return output;
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "not_found") {
      const message = await createMissingReadFileMessage(filePath, context);
      throw createCoreError(CoreErrorType.ToolExecutionFailed, message, {
        cause: error,
        context: {
          code: "read_file_not_found",
          filePath,
        },
        recoverable: true,
      });
    }
    if (isFileSystemPortError(error) && error.code === "too_large") {
      throw createCoreError(CoreErrorType.ToolExecutionFailed, error.message, {
        cause: error,
        context: {
          code: "read_file_too_large",
          filePath,
          maxBytes: READ_MAX_FILE_SIZE_BYTES,
        },
        recoverable: true,
      });
    }
    throw error;
  }
};

/**
 * 路径与页码预检在 Hook 和权限之前完成，规则见 01-read.md。
 * 修复原因：二进制和设备文件的检查原来在 ReadInputSchema 的 superRefine 里，由 handler 抛出带
 * `<tool_use_error>` 标签的 error.message，Hook 与权限先跑一遍，UI 显示的错误也带着标签。
 */
function validateReadInput(input: unknown): ToolInputValidationResult {
  const candidate = (input ?? {}) as { file_path?: unknown; pages?: unknown };
  if (typeof candidate.file_path !== "string") return { result: true };
  const failure = getReadInputValidationFailure(
    candidate.file_path,
    typeof candidate.pages === "string" ? candidate.pages : undefined,
  );
  return failure ? { result: false, ...failure } : { result: true };
}

export const readToolEntry: ToolEntry = {
  capability:
    "Read text files and supported images from the file-system adapter without modifying files",
  metadata: {
    name: "Read",
    description: READ_PROVIDER_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 30000,
    maxOutputBytes: READ_MAX_FILE_SIZE_BYTES,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: readHandler,
  validateInput: validateReadInput,
  resolveModelContract: (context) => ({
    description: resolveReadProviderDescription(READ_PROVIDER_DESCRIPTION, context),
    inputSchema: resolveReadInputSchema(context),
  }),
  resolveTimeoutBudgetMs: resolveReadTimeoutBudgetMs,
  formatModelContent: formatReadModelContent,
  formatBatchNotice: formatReadBatchNotice,
  inputSchema: ReadInputJsonSchema,
  outputSchema: ReadOutputJsonSchema,
  runtimeInputSchema: ReadInputSchema,
  runtimeOutputSchema: ReadOutputSchema,
  permission: {
    permission: "read",
    reason: "Read only inspects file content and has no external side effects",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["path"],
    alwaysAllowPatternSources: ["path"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: READ_MAX_FILE_SIZE_BYTES,
    maxModelBytes: READ_MAX_FILE_SIZE_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: READ_MAX_FILE_SIZE_BYTES,
      direction: "head",
    },
  },
  timeout: {
    defaultMs: 30000,
    maxMs: READ_PDF_TOOL_TIMEOUT_MS,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "required",
    userVisibleMessage: "Read was cancelled before file content was returned",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

export { formatReadTextToolResult } from "./read-presentation.js";

/** compaction 补回文件时一次整文件读取的结果。 */
export type PostCompactFileRead =
  | {
      type: "text";
      output: ReadTextOutput;
      /** 这次读取对应的读取状态记录；由调用方在 compaction 持久化成功后写入。 */
      readFileStateEntry: ReadFileStateEntry;
    }
  /** 超过 Read 的文件大小或 token 上限，只能放引用提示。 */
  | { type: "too_large" }
  /** 不补回的路径：Read 预检不通过的二进制、设备文件，以及图片、视频、PDF。 */
  | { type: "skipped" };

/**
 * compaction 补回文件：按 Read 的整文件语义（不带 offset / limit）读取磁盘上的当前内容。
 * 不经过执行器，不写读取状态。权限由调用方判定；其余读取错误原样抛出。
 */
export async function readFileForCompactRestore(input: {
  abortSignal?: AbortSignal;
  filePath: string;
  fileSystemPort: FileSystemPort;
  trace?: TraceContext;
  workingDirectory: string;
  workspaceRoot: string;
}): Promise<PostCompactFileRead> {
  if (getReadInputValidationFailure(input.filePath)) return { type: "skipped" };
  const filePath = resolveWorkspacePath({
    inputPath: input.filePath,
    operation: "read",
    workingDirectory: input.workingDirectory,
    workspaceRoot: input.workspaceRoot,
  });
  if (inferImageMimeFromPath(filePath) || inferVideoMimeFromPath(filePath) || isPdfPath(filePath)) {
    return { type: "skipped" };
  }

  const { abortSignal, fileSystemPort, trace } = input;
  try {
    const stat = await fileSystemPort.stat({ path: filePath, trace }, { signal: abortSignal });
    let rangeReadRevision: FileSystemStatResult["revision"] | undefined;
    const output = await readTextFileForModel({
      abortSignal,
      filePath,
      fileSystemPort,
      onRead: (read) => {
        rangeReadRevision = read.revision;
      },
      trace,
    });
    return {
      type: "text",
      output,
      readFileStateEntry: createReadTextFileStateEntry({
        output,
        path: filePath,
        rangeReadRevision,
        stat,
      }),
    };
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "too_large") return { type: "too_large" };
    if (isCoreError(error) && error.context?.code === READ_OUTPUT_TOO_MANY_TOKENS_CODE) {
      return { type: "too_large" };
    }
    throw error;
  }
}
