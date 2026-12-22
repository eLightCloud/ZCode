export { observeProviderFetch } from "./provider-business-transport.js";
import { withoutRequestVerificationHeaders, withOpenRouterAttributionHeaders } from "@zcode/shared";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import {
  compileModelOptionMaps,
  type CompiledModelOptionMaps,
  type ModelOptionValues,
} from "@zcode/model-option-map";
import {
  type Logger,
  type ModelId,
  type ModelProviderId,
  type ModelRequestAuth,
  type ProviderEndpointRoutingPort,
  getCurrentModelInvocationContext,
} from "@zcode/contracts";
import { type RegistryProviderConfig, applicationModelAutomationAllowed } from "@zcode/provider";
import { createAnthropicCompatFetch } from "./anthropic-stream-compat.js";
import { createModelRequestSecurityState } from "./request-security-edition/index.js";
import type { ModelRequestSecurityState, ModelRequestSecurityPort } from "./request-security.js";
import { createOpenAIResponsesJsonCompatFetch } from "./openai-responses-json-compat.js";
import { createModelOptionMapFetch, type RawRequestBodyCapture } from "./model-option-map-fetch.js";
import { createProviderEndpointRoutingFetch } from "./provider-endpoint-routing-fetch.js";
import {
  mergeModelRequestHeaders,
  withoutModelAuthHeaders,
  withoutContextOwnedModelHeaders,
} from "./model-request-headers.js";
import {
  createProviderBusinessErrorFetch,
  createProviderProxyFetch,
  type EnvRecord,
  type ProviderFetch,
  type ProviderBusinessErrorFetchOptions,
  observeProviderFetch,
  readProviderBusinessFailureFromBody,
} from "./provider-business-transport.js";
import {
  asRecord,
  ProviderBusinessError,
  type AiSdkProviderKind,
  type ProviderBusinessErrorOptions,
  isProviderBusinessError,
} from "./provider-business-error.js";
export { isProviderCodeShaped } from "./provider-business-error.js";
export {
  createProviderBusinessErrorFetch,
  readProviderBusinessFailureFromBody,
} from "./provider-business-transport.js";

export type {
  EnvRecord,
  ProviderBusinessErrorFetchOptions,
} from "./provider-business-transport.js";

export {
  ProviderBusinessError,
  isProviderBusinessError,
  type ProviderBusinessErrorOptions,
  type AiSdkProviderKind,
} from "./provider-business-error.js";

interface AiSdkProviderConfig {
  group: RegistryProviderConfig["group"];
  access: RegistryProviderConfig["access"];
  kind: AiSdkProviderKind;
  apiKey?: string;
  baseURL: string;
  headers?: Record<string, string>;
  providerOptions?: Record<string, unknown>;
  name?: string;
}

export interface AiSdkModelExecutionConfig {
  /** 执行环境提供的默认来源信息，不属于 Provider 持久化配置。 */
  defaultHeaders?: Readonly<Record<string, string>>;
  endpointRoutingPort?: ProviderEndpointRoutingPort;
  env?: EnvRecord;
  network?: AiSdkNetworkConfig;
}

export interface AiSdkModelExecutionOptions {
  requestSecurityState?: ModelRequestSecurityState;
  logger?: Logger;
  transport?: ProviderFetch;
  /** 在代理和 CA 解析之后旁路观测，不替换产品网络策略。 */
  observeTransport?: (transport: ProviderFetch) => ProviderFetch;
}

export interface AiSdkNetworkConfig {
  caCertFile?: string;
  httpProxy?: string;
  noProxy?: string;
}

export interface AiSdkResolvedModel {
  baseURL?: string;
  headers?: Record<string, string>;
  providerId: ModelProviderId;
  modelId: ModelId;
  model: LanguageModel;
  providerKind: AiSdkProviderKind;
  providerOptions?: Record<string, unknown>;
  rawRequestBodyCapture?: RawRequestBodyCapture;
  requestObservations?: ModelRequestSecurityPort;
  /** 每次 resolveRequest 独立持有，不能跨并发请求或重试共享。 */
  streamTiming?: { firstContentAt?: number };
}

export interface AiSdkBoundModelResolution {
  readonly resolved: AiSdkResolvedModel;
  resolveRequest(input: {
    readonly options: ModelOptionValues;
    readonly requestAuth?: ModelRequestAuth;
  }): AiSdkResolvedModel;
}

type LanguageModelFactory = (modelId: string) => LanguageModel;

const AUTHORIZATION_HEADER_NAME = "Authorization";

export class AiSdkModelExecution {
  private readonly env: EnvRecord;
  private readonly defaultHeaders: Record<string, string>;
  private readonly network: AiSdkNetworkConfig;
  private readonly endpointRoutingPort?: ProviderEndpointRoutingPort;
  private readonly logger?: Logger;
  private readonly baseTransport?: ProviderFetch;
  private readonly observeTransport?: AiSdkModelExecutionOptions["observeTransport"];
  private readonly providerTransports = new Map<string, ProviderFetch>();
  private readonly requestSecurity: ModelRequestSecurityPort;

  constructor(config: AiSdkModelExecutionConfig = {}, options: AiSdkModelExecutionOptions = {}) {
    this.env = config.env ?? process.env;
    this.defaultHeaders = { ...config.defaultHeaders };
    this.network = { ...config.network };
    this.endpointRoutingPort = config.endpointRoutingPort;
    this.logger = options.logger;
    this.baseTransport = options.transport;
    this.observeTransport = options.observeTransport;
    this.requestSecurity = (
      options.requestSecurityState ?? createModelRequestSecurityState()
    ).createExecution({ logger: options.logger });
  }

  /**
   * 固定一个 Model 创建时使用的 Provider 静态事实。
   *
   * 请求期鉴权只覆盖 API Key 与 Header；Registry 后续热更新不会让已经创建的
   * Model 静默切换 Endpoint、协议、Provider Options 或 SDK Factory。
   */
  bindModel(input: {
    readonly providerId: string;
    readonly modelId: string;
    readonly providerConfig: RegistryProviderConfig;
    readonly supportsJsonSchemaOutput: boolean;
    readonly optionSpecs: {
      readonly reasoningLevel: { readonly map: string };
      readonly maxOutputTokens: { readonly map: string };
    };
  }): AiSdkBoundModelResolution {
    const snapshot = this.captureModelSnapshot(input);
    const optionMaps = compileModelOptionMaps(input.optionSpecs);
    return {
      // 这里只构造不执行请求的基础 Model；真正请求必须通过 resolveRequest 绑定完整 options。
      resolved: this.resolveSnapshot(snapshot, undefined, undefined, undefined),
      resolveRequest: ({ options, requestAuth }) =>
        this.resolveSnapshot(snapshot, requestAuth, optionMaps, options),
    };
  }

  private captureModelSnapshot(input: {
    readonly providerId: string;
    readonly modelId: string;
    readonly providerConfig: RegistryProviderConfig;
    readonly supportsJsonSchemaOutput: boolean;
  }): AiSdkModelSnapshot {
    const configuredProvider = toAiSdkProviderConfig(input.providerId, input.providerConfig);
    if (configuredProvider.group === "application-managed") {
      // 托管 Key 不能经 Provider 快照到达 Renderer；仅在原生执行进程内装配私有身份。
      const baseURL = this.env["ZCODE_APPLICATION_MODEL_BASE_URL"];
      const token = this.env["ZCODE_APPLICATION_MODEL_TOKEN"];
      let endpoint: URL;
      try {
        endpoint = new URL(baseURL ?? "");
      } catch {
        throw new Error("application_model_credentials_unavailable");
      }
      if (
        !token ||
        token.length < 32 ||
        !["http:", "https:"].includes(endpoint.protocol) ||
        endpoint.username ||
        endpoint.password ||
        endpoint.search ||
        endpoint.hash
      )
        throw new Error("application_model_credentials_unavailable");
      // 目录可发布公共地址；私有凭据只发给受信启动指定的执行地址。
      configuredProvider.baseURL = endpoint.href.replace(/\/+$/u, "");
      configuredProvider.apiKey = token;
      configuredProvider.headers = withoutModelAuthHeaders(configuredProvider.headers);
    }
    // 重构后模型 SDK 曾只接到用户 Header，漏掉版本和站点归因；在公共绑定边界恢复，
    // 不依赖签名成功，不给各业务重复补头，也不修改 Provider 或已绑定 Model 的配置。
    configuredProvider.headers = mergeModelRequestHeaders(
      withOpenRouterAttributionHeaders(this.defaultHeaders, configuredProvider.baseURL),
      configuredProvider.headers,
    );
    const apiKey = this.resolveApiKey(configuredProvider);
    return {
      providerConfig: {
        ...configuredProvider,
        ...(apiKey ? { apiKey } : {}),
        ...(configuredProvider.headers ? { headers: { ...configuredProvider.headers } } : {}),
        ...(configuredProvider.providerOptions
          ? { providerOptions: { ...configuredProvider.providerOptions } }
          : {}),
      },
      providerId: input.providerId as ModelProviderId,
      modelId: input.modelId as ModelId,
      supportsJsonSchemaOutput: input.supportsJsonSchemaOutput,
    };
  }

  private resolveSnapshot(
    snapshot: AiSdkModelSnapshot,
    requestAuth: ModelRequestAuth | undefined,
    optionMaps: CompiledModelOptionMaps | undefined,
    optionValues: ModelOptionValues | undefined,
  ): AiSdkResolvedModel {
    const providerConfig = applyModelRequestAuth(snapshot.providerConfig, requestAuth);
    // Model 创建时的 Provider 事实必须被冻结在当前 binding 中。若按 providerId 缓存
    // factory，配置更新后创建的新 Model 会错误复用旧 Endpoint / Header / API Key。
    const rawRequestBodyCapture: RawRequestBodyCapture = {};
    const streamTiming: NonNullable<AiSdkResolvedModel["streamTiming"]> = {};
    const factory = this.createFactory(
      snapshot.providerId,
      providerConfig,
      optionMaps,
      optionValues,
      rawRequestBodyCapture,
      streamTiming,
      snapshot.supportsJsonSchemaOutput,
      snapshot.providerConfig.access?.type === "zhipu-account" ? requestAuth?.apiKeyId : undefined,
    );
    return {
      baseURL: providerConfig.baseURL,
      headers: providerConfig.headers,
      providerId: snapshot.providerId,
      modelId: snapshot.modelId,
      model: factory(snapshot.modelId.toString()),
      providerKind: providerConfig.kind,
      providerOptions: withProtocolReplayOptions(providerConfig, optionMaps, optionValues),
      rawRequestBodyCapture,
      requestObservations: this.requestSecurity,
      streamTiming,
    };
  }

  private createFactory(
    providerId: string,
    providerConfig: AiSdkProviderConfig,
    optionMaps: CompiledModelOptionMaps | undefined,
    optionValues: ModelOptionValues | undefined,
    rawRequestBodyCapture: RawRequestBodyCapture,
    streamTiming: NonNullable<AiSdkResolvedModel["streamTiming"]>,
    supportsJsonSchemaOutput: boolean,
    apiKeyId?: string,
  ): LanguageModelFactory {
    const apiKey = this.resolveApiKey(providerConfig);
    // SDK 会合并 factory 默认 header；必须在这里去掉静态来源，才能保证缺失时真正省略。
    const managed = providerConfig.group === "application-managed";
    const headers = withoutContextOwnedModelHeaders(providerConfig.headers);
    const networkTransport = observeProviderFetch(
      managed
        ? (this.baseTransport ?? globalThis.fetch)
        : this.resolveProviderTransport(providerId),
      this.logger,
      providerId,
    );
    // ID 属于当前 attempt，不能放入按 Provider 缓存的 transport，避免切换账号后串用。
    const providerTransport =
      !managed && this.endpointRoutingPort
        ? createProviderEndpointRoutingFetch({
            fetch: networkTransport,
            routingPort: this.endpointRoutingPort,
            apiKeyId,
          })
        : networkTransport;
    const requestTransport = this.requestSecurity.protectTransport({
      providerId,
      providerConfig,
      // 选择器只检查主模型；实际传输还须阻止自动化派生调用借用交互宿主凭据。
      transport: managed
        ? async (input, init) => {
            const context = getCurrentModelInvocationContext();
            if (
              context?.modelRequestPurpose === "automation" &&
              !applicationModelAutomationAllowed(this.env)
            ) {
              this.logger?.warn("Application Automation credentials are unavailable", {
                event: "model.admission",
                outcome: "rejected",
                reason_code: "application_automation_credentials_unavailable",
                providerId,
                traceId: context.traceContext?.traceId,
              });
              throw new ProviderBusinessError({
                providerId,
                providerKind: providerConfig.kind,
                providerCode: "application_automation_credentials_unavailable",
                providerMessage: "application_automation_credentials_unavailable",
                statusCode: 403,
              });
            }
            return providerTransport(input, init);
          }
        : providerTransport,
    });
    const fetch = createProviderBusinessErrorFetch({
      fetch: requestTransport,
      providerId,
      providerKind: providerConfig.kind,
      streamTiming,
    });
    const optionFetch =
      optionMaps && optionValues
        ? createModelOptionMapFetch({
            capture: rawRequestBodyCapture,
            fetch,
            maps: optionMaps,
            values: optionValues,
          })
        : fetch;

    switch (providerConfig.kind) {
      case "openai": {
        const provider = createOpenAI({
          apiKey,
          baseURL: providerConfig.baseURL,
          fetch: createOpenAIResponsesJsonCompatFetch(optionFetch),
          headers,
        });
        return provider.responses as LanguageModelFactory;
      }

      case "anthropic": {
        const provider = createAnthropic({
          apiKey,
          baseURL: normalizeAnthropicBaseURL(providerConfig.baseURL),
          fetch: createAnthropicCompatFetch(optionFetch),
          headers: withAnthropicAuthorizationHeader(apiKey, headers),
        });
        return provider as LanguageModelFactory;
      }

      case "openai-compatible": {
        const provider = createOpenAICompatible<string, string, string, string>({
          name: providerConfig.name ?? providerId,
          baseURL: providerConfig.baseURL,
          apiKey,
          fetch: optionFetch,
          headers,
          // OpenAI Compatible 流式 usage 需要显式请求，Usage 是执行结果的一部分。
          includeUsage: true,
          // 缺少这一装配时 SDK 默认 false，会把已声明支持的 Schema 静默降为 JSON object。
          // 使用 binding 冻结的模型事实，不按供应商或实时 Registry 另查一套能力。
          supportsStructuredOutputs: supportsJsonSchemaOutput,
        });
        return provider as LanguageModelFactory;
      }

      case "google": {
        // 鉴权沿用 SDK 默认的 x-goog-api-key；不加兼容 fetch，复用同一条 option map / 安全 / 路由链。
        const provider = createGoogleGenerativeAI({
          apiKey,
          baseURL: providerConfig.baseURL,
          fetch: optionFetch,
          headers,
        });
        return (
          providerConfig.providerOptions?.apiFormat === GOOGLE_INTERACTIONS_API_FORMAT
            ? (modelId: string) => provider.interactions(modelId)
            : (modelId: string) => provider(modelId)
        ) as LanguageModelFactory;
      }
    }
  }

  private resolveApiKey(providerConfig: AiSdkProviderConfig): string | undefined {
    return providerConfig.apiKey;
  }

  private resolveProviderTransport(providerId: string): ProviderFetch {
    const current = this.providerTransports.get(providerId);
    if (current) {
      return current;
    }
    const networkTransport = createProviderProxyFetch({
      caCertFile: this.network.caCertFile,
      env: this.env,
      fetch: this.baseTransport,
      httpProxy: this.network.httpProxy,
      noProxy: this.network.noProxy,
    });
    // 观测若放在底层 fetch 注入点，配置代理或 CA 时会被网络适配器绕过。
    const observedTransport = this.observeTransport?.(networkTransport) ?? networkTransport;
    this.providerTransports.set(providerId, observedTransport);
    return observedTransport;
  }
}

interface AiSdkModelSnapshot {
  readonly supportsJsonSchemaOutput: boolean;
  readonly providerConfig: AiSdkProviderConfig;
  readonly providerId: ModelProviderId;
  readonly modelId: ModelId;
}

function toAiSdkProviderConfig(
  providerId: string,
  config: RegistryProviderConfig,
): AiSdkProviderConfig {
  const common = {
    group: config.group,
    ...(config.access.type !== "zhipu-account" && config.access.apiKey
      ? { apiKey: config.access.apiKey }
      : {}),
    baseURL: config.api.baseUrl,
    ...(config.api.headers ? { headers: { ...config.api.headers } } : {}),
    providerOptions: { apiFormat: config.api.type },
    access: config.access,
  };
  switch (config.api.type) {
    case "anthropic-messages":
      return { kind: "anthropic", ...common };
    case "openai-responses":
      return { kind: "openai", ...common };
    case "openai-chat-completions":
      return { kind: "openai-compatible", name: providerId, ...common };
    case GOOGLE_INTERACTIONS_API_FORMAT:
    case GOOGLE_GENERATIVE_AI_API_FORMAT:
      return { kind: "google", ...common };
  }
  throw new Error(`Unsupported Provider API type: ${String(config.api.type)}`);
}

function applyModelRequestAuth(
  providerConfig: AiSdkProviderConfig,
  requestAuth: ModelRequestAuth | undefined,
): AiSdkProviderConfig {
  if (!requestAuth) return providerConfig;
  const staticHeaders = withoutRequestVerificationHeaders(providerConfig.headers);
  // 账号动态身份头必须先清理静态认证头，避免 SDK 优先使用旧凭据。
  const headers =
    providerConfig.access.type === "zhipu-account"
      ? withoutModelAuthHeaders(staticHeaders)
      : staticHeaders;
  return {
    ...providerConfig,
    ...(requestAuth.apiKey ? { apiKey: requestAuth.apiKey } : {}),
    headers: mergeModelRequestHeaders(headers, requestAuth.headers),
  };
}

function withAnthropicAuthorizationHeader(
  apiKey: string | undefined,
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!apiKey || hasHeader(headers, AUTHORIZATION_HEADER_NAME)) {
    return headers;
  }

  // Anthropic 兼容网关会同时读取 x-api-key 和 Bearer Authorization；显式配置的 Authorization 保持优先。
  return {
    [AUTHORIZATION_HEADER_NAME]: `Bearer ${apiKey}`,
    ...headers,
  };
}

function hasHeader(headers: Record<string, string> | undefined, name: string): boolean {
  if (!headers) {
    return false;
  }
  const normalizedName = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === normalizedName);
}

function normalizeAnthropicBaseURL(baseURL: string | undefined): string | undefined {
  const trimmed = baseURL?.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    const url = new URL(trimmed);
    const pathname = url.pathname.replace(/\/+$/u, "");
    if (pathname.toLowerCase().endsWith("/v1")) {
      url.pathname = pathname;
      return url.href;
    }

    // Anthropic's AI SDK provider appends /messages to baseURL, so explicit
    // gateway roots must include the /v1 API prefix at the adapter boundary.
    url.pathname = `${pathname}/v1`;
    return url.href;
  } catch {
    const withoutTrailingSlash = trimmed.replace(/\/+$/u, "");
    return withoutTrailingSlash.toLowerCase().endsWith("/v1")
      ? withoutTrailingSlash
      : `${withoutTrailingSlash}/v1`;
  }
}

/** Google 两个协议共用 `kind: "google"`，由 providerOptions.apiFormat 区分；见 google-gemini-protocols.md §2。 */
export const GOOGLE_INTERACTIONS_API_FORMAT = "google-interactions";

export const GOOGLE_GENERATIVE_AI_API_FORMAT = "google-generative-ai";

const OPENAI_ENCRYPTED_REASONING_INCLUDE = "reasoning.encrypted_content";

/**
 * Responses 加密推理回传的请求选项，store 和 include 只在这里写，transform 和 SDK 读同一个对象。
 * - 根因：不发 store 时上游按 store=true 处理，不返回加密推理；zcode 没有 previousResponseId，
 *   下一轮只能丢掉 reasoning，所有模型的推理在工具步之间断开。改为无状态，下一轮由 transform
 *   按 itemId 原样带回密文。
 * - include 必须自己发：SDK 只给名单内模型（o1/o3/o4-mini/gpt-5*）自动补，gpt-6 等新模型不在名单里。
 *   但非推理模型带 include 会被上游 400（Encrypted content is not supported with this model）。
 *   推理映射本来就决定本次请求是否要推理，所以用同一份映射和本次档位求值：写了 reasoning 才补 include。
 */
function withProtocolReplayOptions(
  providerConfig: AiSdkProviderConfig,
  optionMaps: CompiledModelOptionMaps | undefined,
  optionValues: ModelOptionValues | undefined,
): Record<string, unknown> | undefined {
  const providerOptions = providerConfig.providerOptions;
  if (providerConfig.providerOptions?.apiFormat === GOOGLE_INTERACTIONS_API_FORMAT) {
    return withGoogleInteractionsStatelessOptions(providerOptions);
  }
  if (providerConfig.kind !== "openai") return providerOptions;
  const optionFragment = optionMaps && optionValues ? optionMaps.apply({}, optionValues) : {};
  return {
    ...providerOptions,
    openai: {
      ...asRecord(providerOptions?.openai),
      store: false,
      ...(asRecord(optionFragment.reasoning)
        ? { include: [OPENAI_ENCRYPTED_REASONING_INCLUDE] }
        : {}),
    },
  };
}

/**
 * Interactions 强制无状态：SDK 默认不传 store，服务端会按 store=true 保存对话（付费 55 天、免费 1 天）；
 * ZCode 自己持有完整历史，签名随 thought 块回放，所以固定 store=false，且从不传 previousInteractionId。
 * 这是协议不变量，不进入模型配置；见 google-gemini-protocols.md §2。
 */
function withGoogleInteractionsStatelessOptions(
  providerOptions: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return {
    ...providerOptions,
    google: { ...asRecord(providerOptions?.google), store: false },
  };
}
