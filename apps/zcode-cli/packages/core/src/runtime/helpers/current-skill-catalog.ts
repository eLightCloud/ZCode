import type { SkillLoadOutcome } from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../internal.js";

/**
 * 本会话可用 skill 的唯一事实：端口有实时目录时读它的当前快照（只读内存，不做 IO），
 * 否则用 context 初始化时的发现结果（workflow child、测试注入的端口）。
 * context 初始化时的结果另外只决定 system prompt 里的 skill 引导语，会话开始后不变。
 */
export function currentSkillCatalog(runtime: AgentRuntimeInternal): SkillLoadOutcome | undefined {
  return runtime.skillPort?.currentCatalog?.() ?? runtime.skillLoadOutcome;
}
