import type {
  ModelAnomalyGuardMarker,
  ModelNetworkStatusEvent,
  ModelTransportKind,
  ModelRequestSessionFeature,
  ModelRequestSessionType as ModelRequestSessionTypeValue,
  QueryId,
  ResolvedModelApiCallObservation,
  TraceId,
} from "@zcode/contracts";
import type { ResolvedAiSdkModel } from "./runner-runtime.js";
// 适配器内部的唯一数据形状，调用方不从实现反向取型。
export interface ModelStatusContext {
  traceId: TraceId;
  queryId?: QueryId;
  sessionId?: ModelNetworkStatusEvent["sessionId"];
  turnId?: ModelNetworkStatusEvent["turnId"];
  parentSessionId?: ModelNetworkStatusEvent["parentSessionId"];
  toolCallId?: string;
  spanId?: string;
  parentSpanId?: string;
  querySource?: string;
  requestId: string;
  providerId: ResolvedAiSdkModel["providerId"];
  modelId: ResolvedAiSdkModel["modelId"];
  modelRequestSessionType: ModelRequestSessionTypeValue;
  /** 本会话已用能力标签；重试沿用同一份（与 session type 一样不随 attempt 变化）。 */
  modelRequestSessionFeatures?: readonly ModelRequestSessionFeature[];
  baseURL?: string;
  providerKind?: string;
  transport: ModelTransportKind;
  maxAttempts: number;
  streamRecovery?: ModelNetworkStatusEvent["streamRecovery"];
  /** 模型异常兜底标记；只写入 `x-zcode-anomaly-guard` header，不进状态事件。 */
  anomalyGuardMarkers?: readonly ModelAnomalyGuardMarker[];
  modelCall: ResolvedModelApiCallObservation;
}
