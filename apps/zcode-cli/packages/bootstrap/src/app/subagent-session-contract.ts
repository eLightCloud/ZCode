import { type ToolPart } from "@zcode/contracts";

// 同一语义的唯一数据定义；原公开入口继续转出，内部依赖不反向指向聚合入口。
export interface SubagentCandidate {
  parentMessageIds?: string[];
  agentId?: string;
  childSessionId: string;
  /** 父 tool part 记录的是后台启动（part.metadata.background；旧 part 是 launch ACK 前缀）：它的 completed 只表示「已启动」，不是 child 的终态。 */
  launchAcknowledged: boolean;
  /** 父 tool part 没有本次新增的结构化事实（升级前写下），按原来的方式读 launch ACK 文本。 */
  legacyReceipt: boolean;
  /** 后台启动时定下的输出文件（part.metadata.outputFile；旧 part 取 launch ACK 的 output_file；metadata.json 在同一目录）。 */
  outputFile?: string;
  output: Record<string, unknown> | null;
  part: ToolPart;
  subagentType: string;
  summary?: string;
  startedAt?: number;
  stoppedAt?: number;
  stoppedStatus?: "success" | "failed" | "cancelled";
  title: string;
}

export interface SubagentEventRelation {
  agentId?: string;
  childSessionId?: string;
  description?: string;
  startedAt?: number;
  stoppedAt?: number;
  stoppedStatus?: "success" | "failed" | "cancelled";
  subagentType?: string;
  summary?: string;
}
