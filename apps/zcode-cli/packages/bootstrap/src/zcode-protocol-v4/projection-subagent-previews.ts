import { type SubagentProjectionState } from "@zcode/shared/zcode-protocol-v4";

export const SUBAGENT_ENDED_PREVIEW_LIMIT = 100;

export const SUBAGENT_SUMMARY_PREVIEW_CHARS = 4096;

export const SUBAGENT_TITLE_PREVIEW_CHARS = 256;

export const SUBAGENT_TYPE_PREVIEW_CHARS = 128;

export function sameChildIds(before: ReadonlySet<string>, after: ReadonlySet<string>): boolean {
  return before.size === after.size && [...before].every((id) => after.has(id));
}

// 结束结果是展示预览，不是历史目录；旧会话全量长结果曾撑爆 16 MiB 逻辑帧。
// live 和 cold seed 共用容量边界，完整结果仍保存在 child session 中。
export function boundEndedSubagentPreviews(
  items: NonNullable<SubagentProjectionState["ended"]>,
): NonNullable<SubagentProjectionState["ended"]> {
  return items
    .sort(
      (left, right) =>
        (right.endedAt ?? 0) - (left.endedAt ?? 0) ||
        right.childSessionId.localeCompare(left.childSessionId),
    )
    .slice(0, SUBAGENT_ENDED_PREVIEW_LIMIT)
    .map((item) => ({
      ...item,
      title: item.title.slice(0, SUBAGENT_TITLE_PREVIEW_CHARS),
      subagentType: item.subagentType.slice(0, SUBAGENT_TYPE_PREVIEW_CHARS),
      ...(item.summary === undefined
        ? {}
        : { summary: item.summary.slice(0, SUBAGENT_SUMMARY_PREVIEW_CHARS) }),
    }));
}
