import type {
  ToolSearchMode,
  ModelSelection,
  PluginReferenceCatalog,
  ResolvedUserInstructions,
  WorkspaceId,
} from "@zcode/contracts";
import {
  type CollaborationMode,
  type EmbeddedSearchBackend,
  type SessionId,
  type SessionTaskType,
  type ExecutionShellSelection,
  type HooksRuntimeConfig,
  type McpServerConfig,
  type EnvInfo,
  type ProjectContext,
  type UserInstructionsOptions,
  type AutoCompactPolicyConfig,
  type ModelAnomalyGuardConfig,
  type OutputStylePromptConfig,
} from "./deps.js";
import type { AgentProfile } from "../subagent/profile.js";
import type { BashTimeoutPolicy } from "../tool/bash-timeout-policy.js";
import type { PresentationSurface } from "../context/types.js";

export interface AgentRuntimeConfig {
  toolSearch?: { mode?: ToolSearchMode };
  /** shared-host CUA request routing metadata; desktop is the safe default. */
  clientMode?: "desktop-continuous" | "web-remote-replayable";
  deliveryKind?: "desktop-continuous" | "web-remote-replayable";
  remoteSessionId?: string;
  bashTimeoutPolicy?: BashTimeoutPolicy;
  presentationSurface?: PresentationSurface;
  /** Execution Host's output root, independent of the working repository. */
  genUiOutputRoot?: string;
  mode?: CollaborationMode;
  planEnabled?: boolean;
  modelStreaming?: "off" | "on";
  streamingToolExecution?: "off" | "readOnly";
  /** Session 创建时固定；缺省使用共享的模型上下文预算默认策略。 */
  modelContextBudgetStrategy?: "legacy" | "preflight-v1";
  maxTurns?: number;
  permissionTimeoutMs?: number;
  compact?: AutoCompactPolicyConfig;
  targetCompletionVerification?: { enabled?: boolean };
  /** token 预算提醒；创建 runtime 时固定，缺省关闭（loop/meta-user-context.md）。 */
  totalTokensReminder?: { enabled?: boolean };
  midConversationSystem?: {
    mode?: "auto" | "force";
  };
  subagents?: {
    enabled?: boolean;
    /**
     * Agent 工具总在后台运行（模型可见输入没有 run_in_background）。缺省 true；只有 false 回到旧形态：
     * 可选 run_in_background，省略时前台。创建 runtime 时固定（07-subagent.md「ZCode 当前实现」）。
     */
    alwaysBackground?: boolean;
    // foreground subagent 没有任何 child 事件的最大静默时间；默认对齐模型流 idle timeout。
    inactivityTimeoutMs?: number;
    autoBackgroundMs?: number;
    backgroundBashMaxMs?: number;
    /**
     * 本 runtime 是子代理时：父会话是否用前台 Agent 启动它。启动时固定，中途转后台不改；
     * 为 true 时后台 Bash 的文案说明最终回复之后不会再有通知（04-bash.md）。
     */
    startedInForeground?: boolean;
    /** 后台 Agent 无进展多久后第一次提醒父会话；之后每次间隔加倍。默认 15 分钟。 */
    backgroundStallNotifyMs?: number;
    /** 无进展提醒的最大间隔。默认 4 小时。 */
    backgroundStallMaxIntervalMs?: number;
    maxTurns?: number;
    outputRootDir?: string;
    profiles?: readonly AgentProfile[];
    builtInModelSelectionOverrides?: Partial<Record<"general-purpose" | "Explore", ModelSelection>>;
    /** 选了「跟随主模型」的内置 agent：不套用默认模型规则，继承父会话主模型。 */
    builtInModelInheritParent?: readonly ("general-purpose" | "Explore")[];
  };
  toolAllowlist?: readonly string[];
  toolDisallowlist?: readonly string[];
  /**
   * Defaults to main. Explore child runtimes use the explore toolset to opt into
   * 只读探索工具白名单；是否包含 direct Glob/Grep 由 embedded search branch 决定。
   * 主模式下 allowlist 仅做直接交集过滤，explore 子运行时还会补齐默认只读白名单。
   */
  toolset?: "main" | "explore";
  toolConcurrency?: { maxConcurrency?: number };
  runtimeFeatures?: {
    /**
     * 是否注册 node_repl 工具（js）。
     * 由 bootstrap 根据 ZCode 官方插件启停推导，不由普通插件 manifest 自声明。
     */
    nodeRepl?: boolean;
    /**
     * 是否允许 node_repl 注入 agent.browsers。还需要宿主提供 browserControlPort。
     */
    browserUse?: boolean;
    /** 是否把 CUA broker 凭据注入共享 node_repl；不代表注册独立 CUA MCP。 */
    computerUse?: boolean;
    /**
     * 官方 browser-use plugin 的 docs 资产目录。由 bootstrap 从 plugin metadata.rootPath 推导，
     * 不属于 plugin manifest schema。
     */
    browserDocumentationRoot?: string;
  };
  modelAnomalyGuard?: Partial<ModelAnomalyGuardConfig>;
  mcp?: {
    enabled?: boolean;
    servers?: Record<string, McpServerConfig>;
    /**
     * Process-local provenance supplied by bootstrap after resolving bundled
     * official plugins. Never derive this list from serialized MCP config.
     */
    trustedOfficialCuaServerNames?: readonly string[];
  };
  /**
   * Session 冻结的 Plugin 身份 catalog。
   * 由 bootstrap 在 App 创建时从 plugin loader 结果构建；runtime 只读，
   * 用于 turn start 解析 `plugin://` 引用并与 live inventory 取交集。
   */
  pluginReferenceCatalog?: PluginReferenceCatalog;
  hooks?: HooksRuntimeConfig;
  bashShellSelection?: ExecutionShellSelection | undefined;
  embeddedSearchBackend?: EmbeddedSearchBackend;
  /** 根 Session runtime 创建时固定；false 只关闭 Bash 的 bfs/ugrep prelude。 */
  nativeSearchEnhancementsEnabled?: boolean;
  memory?: MemoryRuntimeConfig;
  /** 历史恢复允许未绑定；只有完整选择才能创建本轮执行 Model。 */
  modelSelection?: ModelSelection;
  titleGeneration?: {
    enabled?: boolean;
    modelSelection?: ModelSelection;
    timeoutMs?: number;
  };
  parentSessionId?: SessionId;
  taskType?: SessionTaskType;
  /**
   * 动态工作流灰度门（docs/dynamic-workflow/launch.md「Gray release」）：Host 判定后经
   * ZCode Protocol 下发，runtime 只消费。**缺席即开启**（进程内嵌入方靠这个极性）；
   * 独立 CLI 的 TUI 与 headless 按 --workflow-mode 显式传 true/false（缺省 disabled，DWG-04），
   * workflow_child 继承父配置。
   * false 会关闭十个工作流工具，不改变其他工具的注册策略。
   */
  dynamicWorkflowEnabled?: boolean;
  /**
   * 灰度 mode `onDemand`（docs/dynamic-workflow/launch.md「On demand: activation」）：十个工作流
   * 工具推迟到会话首次 `/workflow`（或 GUI 对本会话 run 的 Resume / 配置 / 直接启动、冷恢复时记录里
   * 已有工作流）才注册。**缺席即立刻注册**，与 dynamicWorkflowEnabled 同极性；只有协议服务端在
   * Host 下发的 mode 为 onDemand 时写 true。激活状态归 runtime（dynamicWorkflowToolsActivated）。
   */
  dynamicWorkflowToolsOnDemand?: boolean;

  // Context Builder config
  /** Optional trusted product display name; does not change technical identity. */
  productName?: string;
  systemPrompt?: string;
  /**
   * 动态工作流子代理的身份输入：在场即让
   * context builder 走「基座 + 工作流子代理契约 + persona 叠加」路径，而不是把 persona 当
   * `systemPrompt` 整段替换。与 `systemPrompt` 互斥（builder 抛错）。
   */
  workflowActor?: { name?: string; persona?: string };
  /**
   * Selects the subagent-specific context builder for child runtimes. The
   * builder still receives env/date/model data through the normal runtime
   * context snapshot, but assembles provider-visible system sections with the
   * subagent prompt shape instead of the main ContextBuilder stack.
   */
  subagentContext?: {
    agentPrompt: string;
    userInstructions?: ResolvedUserInstructions;
  };
  outputStyle?: OutputStylePromptConfig;
  agentName?: string; // Default: "zcode-agent"
  workingDirectory?: string; // Required for context builder
  /** 本次运行的附加目录，仅用于环境 prompt 展示，不参与配置发现或持久化。 */
  additionalDirectories?: readonly string[];
  /**
   * 调用方传入的实际工作区路径表示，用于 session 持久化与本地身份恢复。
   * 文件和命令执行仍只使用规范化后的 workingDirectory。
   */
  workspacePath?: string;
  /** 仅用于持久化隔离；文件与命令执行仍使用 workingDirectory。 */
  workspaceIdentity?: WorkspaceId;
  /**
   * 会话所属 workspace 的 key：MCP 工具调用的 `workspace_key`、官方 MCP 授权头等发往 Host 的
   * 请求都以它为身份。受管 worktree 会话 = 项目，不等于工作目录（docs/git/worktree.md §9.3）；
   * 缺省按 workspaceIdentity || 工作目录。
   */
  workspaceKey?: string;
  /**
   * 派生项目身份（权限 project_id、项目记忆目录）使用的目录。受管 worktree 会话映射回
   * 源仓库中对应路径，与 Hook Trust 继承同一规则（docs/git/worktree.md §6.6.3）；缺省 = 工作区根。
   */
  projectDirectory?: string;
  envInfo?: EnvInfo; // Optional, will be auto-detected if not provided
  /**
   * YYYY-MM-DD，缺省由 adapter 解析。只用于 ContextBuilder 日期段的用量统计；
   * 模型看到的日期公告一律取运行时时钟（固定日期请注入 `now`）。
   */
  currentDate?: string;
  userInstructions?: UserInstructionsOptions; // P1: AGENTS.md
  projectContext?: ProjectContext; // P2: auto-detected if not provided
  skillMetadataBudget?: number;
}

export interface MemoryRuntimeConfig {
  cliStorageRoot?: string;
  enabled?: boolean;
  /** 是否调度成功 Main turn 后的自动 Extraction；缺省按 true 处理。 */
  extractionEnabled?: boolean;
  storageRoot?: string;
  use?: boolean;
  workspaceIdentity?: string;
}
