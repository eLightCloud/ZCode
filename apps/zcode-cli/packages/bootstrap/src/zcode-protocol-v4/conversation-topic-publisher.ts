import { isWireConversationRow } from "@zcode/shared/zcode-protocol-v4";
import type { ConversationTopicPublisherMethodsContext } from "./topic-publisher-context.js";
import type { ConversationTopicPublisherApi } from "./topic-publisher-api.js";
import type * as implementation2 from "./topic-publisher-events.js";
import type * as implementation4 from "./topic-publisher-flush.js";
import { installConversationTopicPublisherMethods } from "./topic-publisher-methods.js";
import type * as implementation5 from "./topic-publisher-resync.js";
import type * as implementation0 from "./topic-publisher-snapshot.js";
import type * as implementation3 from "./topic-publisher-subscribe.js";
import type { SessionEvent } from "@zcode/contracts";
import { PROTOCOL_V4_LIMITS } from "@zcode/shared/zcode-protocol-v4";
import { ProductProjection } from "./product-projection.js";
import { ProjectionPayloadTooLargeError } from "./topic-publisher-support.js";
import { nonNegativeHardBound } from "./topic-publisher-support.js";
import type { ConversationTopicPublisherOptions } from "./topic-publisher-support.js";

import type { Subscription } from "./topic-publisher-support.js";
import type { ConversationDelta } from "@zcode/shared/zcode-protocol-v4";
import { statePatchSchema } from "@zcode/shared/zcode-protocol-v4";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";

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

export {
  PROJECTION_TERMINAL_RESERVE_BYTES,
  ProjectionPayloadTooLargeError,
  appendConversationSubscriberBuffer,
  coldHydrationJsonByteLength,
  conversationSubscriberBufferByteLimit,
} from "./topic-publisher-support.js";

export type {
  ConversationResyncRequest,
  ConversationSubscribeParams,
  ConversationSubscribeResult,
  ConversationSubscriberBufferLimits,
  ConversationSubscriberBufferResult,
  ConversationTopicPublisherOptions,
} from "./topic-publisher-support.js";

export class ConversationTopicPublisher {
  declare setPendingCommands: ConversationTopicPublisherMethodsContext["setPendingCommands"];

  declare appendDeltas: ConversationTopicPublisherApi["appendDeltas"];
  // 类型声明无实例字段；实现由下方唯一安装器登记在同一 owner 原型。
  declare getSnapshot: ConversationTopicPublisherApi["getSnapshot"];
  declare getWireSnapshotLogicalBytes: ConversationTopicPublisherApi["getWireSnapshotLogicalBytes"];
  declare resolveStableForkCandidate: ConversationTopicPublisherApi["resolveStableForkCandidate"];
  declare seedConfig: ConversationTopicPublisherApi["seedConfig"];
  declare seedSharedContextImport: ConversationTopicPublisherApi["seedSharedContextImport"];
  declare seedUsage: ConversationTopicPublisherApi["seedUsage"];
  declare seedSubagents: ConversationTopicPublisherApi["seedSubagents"];
  declare measureInputAdmissionProjectionBytes: ConversationTopicPublisherApi["measureInputAdmissionProjectionBytes"];
  declare getRowsRange: ConversationTopicPublisherApi["getRowsRange"];
  declare getPlans: ConversationTopicPublisherApi["getPlans"];
  declare getMessageIdForRow: ConversationTopicPublisherApi["getMessageIdForRow"];
  declare resolveRowActionTarget: ConversationTopicPublisherApi["resolveRowActionTarget"];
  declare getMessageIdsForTurnRow: ConversationTopicPublisherApi["getMessageIdsForTurnRow"];
  declare isLatestAssistantSegmentRow: ConversationTopicPublisherApi["isLatestAssistantSegmentRow"];
  declare isLatestRetryAssistantRow: ConversationTopicPublisherApi["isLatestRetryAssistantRow"];
  declare isLatestEditableUserRow: ConversationTopicPublisherApi["isLatestEditableUserRow"];
  declare getTurnIdForRow: ConversationTopicPublisherApi["getTurnIdForRow"];
  declare getDroppedContentStreamEventCount: ConversationTopicPublisherApi["getDroppedContentStreamEventCount"];
  declare getTurnRewindAnchor: ConversationTopicPublisherApi["getTurnRewindAnchor"];
  declare ingest: ConversationTopicPublisherApi["ingest"];
  declare subscribe: ConversationTopicPublisherApi["subscribe"];
  declare subscribeReserved: ConversationTopicPublisherApi["subscribeReserved"];
  declare unsubscribe: ConversationTopicPublisherApi["unsubscribe"];
  declare hasSubscription: ConversationTopicPublisherApi["hasSubscription"];
  declare hasSubscribers: ConversationTopicPublisherApi["hasSubscribers"];
  declare connectionIdForSubscription: ConversationTopicPublisherApi["connectionIdForSubscription"];
  declare reserveFlush: ConversationTopicPublisherApi["reserveFlush"];
  declare flush: ConversationTopicPublisherApi["flush"];
  declare resyncReserved: ConversationTopicPublisherApi["resyncReserved"];
  declare resync: ConversationTopicPublisherApi["resync"];

  readonly topic: ConversationTopicPublisherMethodsContext["topic"];
  private projection: ConversationTopicPublisherMethodsContext["projection"];
  private readonly now: ConversationTopicPublisherMethodsContext["now"];
  private readonly retention: ConversationTopicPublisherMethodsContext["retention"];
  private readonly subscriberBufferMaxOps: ConversationTopicPublisherMethodsContext["subscriberBufferMaxOps"];
  private readonly subscriberBufferMaxBytes: ConversationTopicPublisherMethodsContext["subscriberBufferMaxBytes"];
  /** 有界日志：seq 升序；resume 只在 (floorSeq, currentSeq] 内合法。 */
  private readonly log: ConversationTopicPublisherMethodsContext["log"] = [];
  /** 保留窗下界：base.seq < floorSeq 的恢复请求已无法无损续传 → 只能 snapshot。 */
  private floorSeq: ConversationTopicPublisherMethodsContext["floorSeq"] = 0;
  private readonly subscriptions: ConversationTopicPublisherMethodsContext["subscriptions"] =
    new Map<string, Subscription>();
  private readonly subscriptionIdByConnection: ConversationTopicPublisherMethodsContext["subscriptionIdByConnection"] =
    new Map<string, string>();
  private nextSubscriptionSerial: ConversationTopicPublisherMethodsContext["nextSubscriptionSerial"] = 1;
  private nextLogicalFrameSerial: ConversationTopicPublisherMethodsContext["nextLogicalFrameSerial"] = 1;
  /** 当前 snapshot logical frame 的保守上界；流式追加只累计增量，逼近上限才精确序列化。 */
  private wireSnapshotBytesUpperBound: ConversationTopicPublisherMethodsContext["wireSnapshotBytesUpperBound"];

  constructor(
    private readonly sessionId: string,
    private readonly logEpoch: string,
    options: ConversationTopicPublisherOptions = {},
  ) {
    this.topic = `conversation/${sessionId}`;
    this.projection = new ProductProjection(sessionId, logEpoch);
    this.now = options.now ?? Date.now;
    this.retention = options.retention ?? PROTOCOL_V4_LIMITS.eventRetentionPerSession;
    this.subscriberBufferMaxOps = nonNegativeHardBound(
      options.subscriberBufferMaxOps,
      PROTOCOL_V4_LIMITS.subscriberBufferMaxOps,
      "subscriberBufferMaxOps",
    );
    this.subscriberBufferMaxBytes = nonNegativeHardBound(
      options.subscriberBufferMaxBytes,
      PROTOCOL_V4_LIMITS.subscriberBufferMaxBytes,
      "subscriberBufferMaxBytes",
    );
    this.wireSnapshotBytesUpperBound = this.measureWireSnapshotBytes(this.getWireSnapshot());
  }

  /** 测试/闸门共用的 logical TopicFrame 字节口径（不是裸 snapshot 大小）。 */

  /** config 种子注入：直改投影初值，不产 delta / 不进事件日志。语义见 ProductProjection.seedConfig。 */

  /** 分享导入提示是静态只读元数据，不进入 delta/revision；可在 hydration 后幂等补种。 */

  /** usage 种子注入：冷恢复用持久化 token 水位覆盖 transcript 合成的 0 占位。 */

  /** cold hydration 的 store-verified subagent manifest，不产 delta。 */

  /**
   * 下发用快照：rows 只带尾部窗口（snapshotTailWindowRows），
   * totalCount/firstRowId 保留全序口径——客户端以 `window[0].rowId === firstRowId`
   * 判定已到顶，更早历史经 rows/range 游标拉取。投影内部快照保持全量
   * （rows/range 数据源 + findRow/messageId 锚点都依赖它），只在打帧边界截断。
   */
  declare private getWireSnapshot: OmitThisParameter<typeof implementation0.getWireSnapshot>;

  declare private getWireSnapshotForProfile: OmitThisParameter<
    typeof implementation0.getWireSnapshotForProfile
  >;

  /**
   * 一个订阅者的快照帧：profile 决定行可见性，能力位决定 `workflowRuns` 发全量还是旧界。
   *
   * 快照与增量必须同一档：一个收着旧界整键 patch 的客户端，如果快照里突然来了 512 个节点，
   * 它的 `.max(256)` 会让**整帧**解析失败（已知键上的解析错误不会只剥掉一个键）。
   */
  declare private getWireSnapshotForSubscription: OmitThisParameter<
    typeof implementation0.getWireSnapshotForSubscription
  >;

  /**
   * 一批 delta 的**每订阅者**编码：profile 过滤 + 旧消费者的整键折叠。
   *
   * 折叠取的是**当前**投影状态，所以恢复回放上历史增量会折成终态——中间态被跳过，终态一致，
   * 与 coalesce 的既有行为同规（conversation-workflow-run-deltas.ts 的文件头）。
   */
  declare private encodeDeltasForSubscription: OmitThisParameter<
    typeof implementation0.encodeDeltasForSubscription
  >;

  /**
   * 输入 admission 的候选 projection：用完整 QueueItem 表达同一份 intent，覆盖文本与附件引用。
   * QueueItem 元数据不小于立即启动后的 user row，因此通过此闸门的输入不会在后续首次
   * snapshot 才变成不可传输。此方法只读，不写 admission / event log。
   */

  declare private measureWireSnapshotBytes: OmitThisParameter<
    typeof implementation0.measureWireSnapshotBytes
  >;

  /**
   * rows/range（游标制）：取 rowId < beforeRowId 的最后 limit 行
   * （rowId 升序返回）。数据源 = 投影全量行（事件重放/transcript hydration 已灌入），
   * 与订阅流出自同一归约，天然满足「与全量重放前缀逐字节一致」。
   * 只读、无状态、超时重发安全；atLogEpoch 供客户端陈旧读整体丢弃。
   */

  /**
   * 返回当前有效分支里的完整终态计划目录。
   * wire snapshot 只保留 tail window；renderer 扫描可见 rows 会漏掉早期计划，
   * edit/retry 后还可能保留已经被权威 projection 裁掉的旧目录项。
   */

  /** rowId → 权威 messageId（forkAssistant/editUserQuery 桥接翻译）。 */

  /** rowId → 同一 product turn 内所有 transcript messageId。 */

  /** fork 目标必须是所属轮最后一段 assistantText。 */

  /** latestAssistantRetryOnly：retry 目标必须是全时间线最新且有 realUser cause 的 assistantText。 */

  /** latestQueryEditOnly：只有最后一轮 realUser userInput row 可 edit。 */

  /** rowId → product turnId（editUserQuery 无 assistant anchor 时回查 user messageId）。 */

  /** assistant 守恒：被拒收的正文流事件数（>0 = 投影可能缺段）。 */

  /** rowId → 其 turn 的 rewind 锚点 messageId（editUserQuery user 行定位）。 */

  private get currentSeq(): number {
    return this.projection.getSnapshot().seq;
  }

  /** 应用权威事件：投影推进 + 日志记账 + 扇出到各订阅者 flush buffer。 */

  /**
   * 在现有 publisher 内重物化 projection，保留 connection-owned subscriptions。
   *
   * gateway 过去 delete publisher 后新建实例，projection 虽恢复了，旧实例
   * 的 subscription registry / ownership / in-flight reservation 却一起丢失。重物化属于
   * 同一 topic authority 的状态替换，只应让既有订阅 resync，不应换 publisher 身份。
   */
  rehydrate(
    events: readonly SessionEvent[],
    options: { onPayloadTooLarge?: (error: ProjectionPayloadTooLargeError) => void } = {},
  ): void {
    // 重放不能先清空当前 projection/log/subscription delivery，再逐条 replay：
    // 任一普通 reducer 异常都会把 topic 留在半重放状态。候选 publisher 不承接订阅，
    // 完整 replay（含 logical size 校验）成功后才一次 adopt 权威数据面。
    let candidate = new ConversationTopicPublisher(this.sessionId, this.logEpoch, {
      now: this.now,
      retention: this.retention,
      subscriberBufferMaxOps: this.subscriberBufferMaxOps,
      subscriberBufferMaxBytes: this.subscriberBufferMaxBytes,
    });
    const usedBatchHydration = candidate.tryBatchHydration(events);
    if (!usedBatchHydration) {
      // 保守上界超限不代表权威 projection 一定超限；重新从空候选走原逐事件原子
      // admission，保留 16MiB fail-closed 与“拒绝单个 oversize 后继续终态”的旧语义。
      candidate = new ConversationTopicPublisher(this.sessionId, this.logEpoch, {
        now: this.now,
        retention: this.retention,
        subscriberBufferMaxOps: this.subscriberBufferMaxOps,
        subscriberBufferMaxBytes: this.subscriberBufferMaxBytes,
      });
      for (const event of events) {
        try {
          candidate.ingest(event);
        } catch (error) {
          if (!(error instanceof ProjectionPayloadTooLargeError)) throw error;
          if (!options.onPayloadTooLarge) throw error;
          options.onPayloadTooLarge(error);
        }
      }
    }

    const previous = this.projection.getSnapshot();
    // 同进程订阅 hydration 不能抹掉 durable admission 的启动窗口；新 publisher 冷启动仍为空。
    const pendingCommands = previous.pendingCommands.filter((command) => {
      const snapshot = candidate.getSnapshot();
      return (
        !snapshot.queue.items.some((item) => item.sourceCommandId === command.commandId) &&
        !snapshot.rows.window.some(
          (row) => row.kind === "turnHeader" && row.sourceCommandId === command.commandId,
        )
      );
    });
    if (pendingCommands.length) candidate.setPendingCommands(pendingCommands, previous.seq + 1);
    if (previous.runtimeInitialization) {
      // 首帧已对外发布，最终恢复不得让同一 epoch 的 seq/revision 倒退。
      candidate.projection.setRuntimeInitialization(
        previous.runtimeInitialization,
        previous.seq + 1,
        previous.revision + 1,
      );
    }
    this.projection = candidate.projection;
    const current = this.getSnapshot();
    if (
      previous.runtimeInitialization &&
      previous.rows.window.length === current.rows.window.length &&
      previous.rows.window.every(
        (row, index) =>
          row.rowId === current.rows.window[index]?.rowId &&
          row.kind === current.rows.window[index]?.kind,
      )
    ) {
      // 正常初始化只补控制/摘要，不能用尾窗 snapshot 丢掉用户已分页读出的历史与滚动锚点。
      // 真正改变历史结构（如 compact 修复）仍走既有完整 snapshot 边界。
      const deltas: ConversationDelta[] = [
        { op: "state.updated", patch: statePatchSchema.parse(current) },
      ];
      current.rows.window.forEach((row, index) => {
        // rows.window 的**消费端**类型含 unreadable 占位行（封闭规则 13 的逐行降级）。发送端
        // 自产的快照不可能有它，这里只是把类型窄回 wire 行；真出现了也不能往 wire 上发。
        if (!isWireConversationRow(row)) return;
        if (JSON.stringify(row) !== JSON.stringify(previous.rows.window[index]))
          deltas.push({ op: "row.upserted", row });
      });
      this.wireSnapshotBytesUpperBound = this.measureWireSnapshotBytes(this.getWireSnapshot());
      this.appendDeltas(current.seq, deltas);
      return;
    }

    if (usedBatchHydration || previous.runtimeInitialization) {
      // 批量重放会把派生 actions 延迟到最终 materialization；若允许客户端
      // 用逐事件旧快照的中间 base 续这份日志，batch 从未持有的旧 canEdit/canRetry 无法被
      // 定点撤销。rehydrate 本来就要求所有现有订阅 resync，因此在当前 seq 建立 snapshot
      // recovery boundary；此后新事件仍从该水位正常 resume，不改变 replayable 恢复语义。
      this.log.splice(0, this.log.length);
      this.floorSeq = candidate.currentSeq;
    } else {
      // strict fallback 没有延迟 materialization，完整保留原有 retained-log 恢复语义。
      this.log.splice(0, this.log.length, ...candidate.log);
      this.floorSeq = candidate.floorSeq;
    }
    this.wireSnapshotBytesUpperBound = candidate.wireSnapshotBytesUpperBound;
    for (const subscription of this.subscriptions.values()) {
      subscription.buffer = [];
      subscription.bufferBytes = 0;
      subscription.resyncRequired = true;
      subscription.sentSeq = 0;
      // adopt 后旧 projection 上预留的帧不可再 commit；失败 replay 从未触碰该 reservation。
      subscription.inFlight = null;
    }
  }

  /**
   * 冷恢复快路径：只修改尚未发布的 candidate。协议 wire snapshot 固定只含末尾 60 行，
   * 因此 row 更新只累计仍在 tail 的 delta，再给尚未 materialize 的 actions 按行预留
   * 完整 schema 上界；已滑出 tail 的保守增长在触及 payload limit 时通过精确测量消除。
   * 最终只做一次全行 actions 收敛，整体成本随事件/行数线性增长。
   */
  declare private tryBatchHydration: OmitThisParameter<typeof implementation2.tryBatchHydration>;

  /**
   * 订阅裁决：base.logEpoch 匹配且 base.seq 在保留窗内 → resume，
   * 否则 snapshot。同 connectionId 重订阅 = 替换旧订阅并清其 flush buffer。
   */

  /** 生产 gateway 入口：初始帧也必须等 physical batch 全接受才 commit。 */

  /** Resident 回收判定：仍有任一订阅者时该会话不可被去激活。 */

  /**
   * 排空一个订阅者的 flush buffer 打成一帧（宿主按 flushWindowMs 驱动）。
   * 无新内容返回 null；帧区间 (sentSeq, currentSeq] 覆盖中途被过滤掉的 seq，
   * 保证客户端 `frame.fromSeq === store.seq` 的连续性判定不受 profile 过滤影响。
   */

  /** 旧单测便利面；生产 gateway 必须 reserve 后在 emit-all 成功才 commit。 */

  /**
   * 活跃订阅 same-sub 恢复：客户端 base 是唯一恢复起点，不能拿 sentSeq
   * 猜客户端已应用到哪里。新 recovery admission 会作废旧 reservation；迟到 commit
   * 因 inFlight 身份不再匹配而返回 false。
   */

  declare private resyncRollback: OmitThisParameter<typeof implementation5.resyncRollback>;

  declare private subscriberBufferLimits: OmitThisParameter<
    typeof implementation4.subscriberBufferLimits
  >;

  /** 溢出降级（05 §两级背压）：清缓冲、回发 snapshot 帧重对齐。 */

  declare private reserveFrame: OmitThisParameter<typeof implementation4.reserveFrame>;

  declare private subscribeResult: OmitThisParameter<typeof implementation3.subscribeResult>;

  declare private ackFor: OmitThisParameter<typeof implementation4.ackFor>;

  declare private frameShell: OmitThisParameter<typeof implementation4.frameShell>;

  /** 初始化只变化几次，沿既有 snapshot 恢复边界发布，不引入第二份事件流。 */
  setRuntimeInitialization(
    state: NonNullable<ConversationSnapshot["runtimeInitialization"]>,
  ): void {
    this.projection.setRuntimeInitialization(state);
    this.wireSnapshotBytesUpperBound = this.measureWireSnapshotBytes(this.getWireSnapshot());
    this.appendDeltas(this.currentSeq, [
      { op: "state.updated", patch: statePatchSchema.parse(this.getSnapshot()) },
    ]);
  }
}

installConversationTopicPublisherMethods(ConversationTopicPublisher.prototype);
