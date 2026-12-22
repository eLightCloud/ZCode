import { applyConversationEvent, hydrateConversationCandidate } from "./materialization/index.js";
// Conversation topic 发布器（传输外壳）。
// CLI 侧权威运行时：内存有界 delta 日志（logEpoch + 保留窗）+ subscribe(base)
// 裁决（resume/snapshot）+ 每订阅者 flush 管线（filter → coalesce → 打帧）。
//
// 职责边界：
// - 本类只做「事件 → 帧」的权威记账，不做网络 IO / 定时器——flush 时机由宿主驱动
//   （host 通道层按 profile.flushWindowMs 调度；测试里手动调用），保持可测的纯推进。
// - 恢复与续流共用一条管线：resume 的初始帧 = 保留窗内 (base.seq, current] 的 delta
//   过该订阅者 profile 过滤再 coalesce，
//   因此「snapshot(W)+续流 ≡ 全量重放」黄金测试可直接覆盖恢复路径。
// - 重订阅 = 替换：同 connectionId 重复 subscribe 即作废旧订阅并清其
//   flush buffer，旧 subscriptionId 不再产帧，客户端按 subId 丢弃旧代际帧。
import { type SessionEvent } from "@zcode/contracts";

import type { ConversationDelta } from "@zcode/shared/zcode-protocol-v4";

import { appendConversationSubscriberBuffer } from "./topic-publisher-support.js";

import type { ConversationTopicPublisherMethodsContext } from "./topic-publisher-context.js";
/** 应用权威事件：投影推进 + 日志记账 + 扇出到各订阅者 flush buffer。 */

export function ingest(this: ConversationTopicPublisherMethodsContext, event: SessionEvent): void {
  const applied = applyConversationEvent(
    this.projection,
    event,
    this.wireSnapshotBytesUpperBound,
    (snapshot) => this.measureWireSnapshotBytes(snapshot),
  );
  this.wireSnapshotBytesUpperBound = applied.bytesUpperBound;
  this.appendDeltas(event.sequenceNumber, applied.deltas);
}

export function appendDeltas(
  this: ConversationTopicPublisherMethodsContext,
  seq: number,
  deltas: ConversationDelta[],
): void {
  this.log.push({ seq, deltas });
  while (this.log.length > this.retention) {
    const evicted = this.log.shift();
    if (evicted) this.floorSeq = evicted.seq;
  }
  if (deltas.length === 0) return;
  for (const subscription of this.subscriptions.values()) {
    if (subscription.resyncRequired) continue;
    const filtered = this.encodeDeltasForSubscription(deltas, subscription);
    const next = appendConversationSubscriberBuffer(
      subscription.buffer,
      filtered,
      this.subscriberBufferLimits(),
    );
    if (next.kind === "overflow") {
      subscription.buffer = [];
      subscription.bufferBytes = 0;
      subscription.resyncRequired = true;
      continue;
    }
    subscription.buffer = next.deltas;
    subscription.bufferBytes = next.encodedBytes;
  }
}

/**
 * 冷恢复快路径：只修改尚未发布的 candidate。协议 wire snapshot 固定只含末尾 60 行，
 * 因此 row 更新只累计仍在 tail 的 delta，再给尚未 materialize 的 actions 按行预留
 * 完整 schema 上界；已滑出 tail 的保守增长在触及 payload limit 时通过精确测量消除。
 * 最终只做一次全行 actions 收敛，整体成本随事件/行数线性增长。
 */

export function tryBatchHydration(
  this: ConversationTopicPublisherMethodsContext,
  events: readonly SessionEvent[],
): boolean {
  const bytes = hydrateConversationCandidate({
    projection: this.projection,
    events,
    initialBytesUpperBound: this.wireSnapshotBytesUpperBound,
    measureWireSnapshot: (snapshot) => this.measureWireSnapshotBytes(snapshot),
  });
  if (bytes === null) return false;
  this.wireSnapshotBytesUpperBound = bytes;
  return true;
}
