// 同一语义的唯一数据定义；原公开入口继续转出，内部依赖不反向指向聚合入口。
export const READ_FILE_STATE_METADATA_SCHEMA_VERSION = 1;

// `CreateWorkflow` / `AmendWorkflow` / `FillWorkflowHole`：内联草稿（或 fill 文件）的字节就是模型那次
// 调用的 `script` 入参，与 Write 同理记作完整视图（handlers/workflow-draft-read-state.ts）。
export type PersistedReadFileStateTool =
  | "Read"
  | "Write"
  | "Edit"
  | "CreateWorkflow"
  | "AmendWorkflow"
  | "FillWorkflowHole";

export interface PersistedReadFileStateMetadata {
  schemaVersion: typeof READ_FILE_STATE_METADATA_SCHEMA_VERSION;
  tool: PersistedReadFileStateTool;
  path: string;
  /**
   * live 记录正文的 sha256，快照不存正文本身。
   * 修复原因：原来存正文全文，Edit 每次都存一份修改后的整份文件，长会话打开时全部 part 被读出
   * 解析，JS 堆被撑满。恢复后正文只用于判断"内容是否相同"，哈希就够了
   * （17-read-file-state-resume.md「快照不存正文」）。
   */
  contentSha256: string;
  offset?: number;
  limit?: number;
  isPartialView: boolean;
  readAtMs: number;
  revisionId: string;
  mtimeMs: number;
  sizeBytes: number;
  /**
   * 执行器在工具记录快照时取的序号（与写 live 状态在同一个同步步骤里），即 live 的写入顺序；
   * 只在同一 assistant 内比较。旧记录没有这个字段。
   */
  snapshotIndex?: number;
}

/** 冷恢复或 rewind 读到的快照：新快照只有 contentSha256；升级前的旧快照只有正文 content，不迁移，照旧按正文比较。 */
export type RestorableReadFileStateMetadata = Omit<
  PersistedReadFileStateMetadata,
  "contentSha256"
> &
  ({ content: string; contentSha256?: undefined } | { content?: undefined; contentSha256: string });
