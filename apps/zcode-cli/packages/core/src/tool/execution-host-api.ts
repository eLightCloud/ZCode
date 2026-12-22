/** Existing native host capabilities; only named operations are public. */
export {
  createToolResultDisplay,
  MAX_NODE_REPL_DISPLAY_IMAGE_BASE64_BYTES,
  createMcpToolDisplay,
} from "./executor/result-display.js";

// Keep replay and compaction on the same read, failure and display semantics as tool execution.
export { READ_FILE_UNCHANGED_STUB } from "./handlers/read-text.js";
export {
  formatReadTextToolResult,
  readFileForCompactRestore,
  type PostCompactFileRead,
} from "./handlers/read.js";
export { canReadBackgroundOutputFile } from "./executor/background-task-output.js";
export {
  createErrorResult,
  createPermissionErrorResult,
  isToolOutputError,
} from "./executor/errors.js";
export { sanitizeMcpDiagnostic } from "./search/description.js";
