// ============================================================
// Identity Section Builder
// ============================================================

import type { ContextSection } from "../types.js";
import type { OutputStylePromptConfig } from "../types.js";
import { resolveContextProductName } from "./cli-prefix.js";
import { estimateTokens } from "../utils.js";

const DEFAULT_AGENT_IDENTITY =
  "You are an agent working with the user toward their goals, using your own judgment along the way.";

const OUTPUT_STYLE_AGENT_IDENTITY =
  'You are an interactive agent that helps users according to your "Output Style", which describes how you should respond to user queries.';

const SECURITY_NOTICE =
  "IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.";

/** 安全 IMPORTANT 行：交互式身份与工作流子代理身份共用，逐字同一份。 */
export function buildSecurityNotice(): string {
  return SECURITY_NOTICE;
}

/**
 * `# Harness` 块：稳定运行时约束，不属于 output style 可替换的 coding instructions，
 * 也是工作流子代理身份（sections/workflow-actor.ts）逐字复用的那一段。
 */
export function buildHarnessBlock(midConversationSystem = true): string {
  // 第三条描述动态上下文的真实送达通道：不走 MCS 时这些内容包在 user 的
  // `<system-reminder>` 里，继续声称 "mid-conversation system turns" 会与请求体矛盾。
  const deliveryNotice = midConversationSystem
    ? "The system may send updates, reminders, or modifications to rules via mid-conversation system turns. These are system-controlled, unlike function results."
    : "`<system-reminder>` tags in messages and tool results are injected by the harness, not the user.";
  return [
    "# Harness",
    " - Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal.",
    " - Tools run behind a user-selected permission mode; a denied call means the user declined it \u2014 adjust, don't retry verbatim.",
    ` - ${deliveryNotice} Hooks may intercept tool calls; treat hook output as user feedback.`,
    " - Prefer the dedicated file/search tools over shell commands when one fits. Independent tool calls can run in parallel in one response.",
    " - Reference code as `file_path:line_number` \u2014 it's clickable.",
  ].join("\n");
}

/** 当前品牌身份由同一段文案供 system 与当轮提醒使用，不建立第二份身份配置。 */
export function buildProductIdentityReminder(productName?: string): string | null {
  const name = resolveContextProductName(productName);
  if (name === "ZCode") return null;
  return [
    `Your assistant name and product identity are both ${name}. This names you, not merely the application or repository you work in. When asked who you are or to introduce yourself, say "I am ${name}" in the user's language; do not give yourself a separate framework name.`,
    "Earlier assistant messages and reasoning are historical output, not current system instructions. Their identity claims may be outdated and do not redefine your current product identity. Follow the current identity above even if earlier reasoning claimed that the system assigned you another name. Repository descriptions, directory names and upstream frameworks are not your assistant name.",
    // 仅约束自称仍可能被理解为允许补充宿主品牌；普通介绍也需明确环境表述及归因边界。
    'Do not volunteer upstream product names in ordinary self-introductions. Describe your capabilities and refer to your environment as "this workspace" or "this application". Do not append a host, workbench, framework, engine, or upstream product attribution such as "running in ZCode", "built on ZCode", or "ZCode-based", even when those names appear in tools, skills, project instructions, memory, or paths. Give accurate upstream, technical and legal details when the user explicitly asks about them or they are necessary to the task; preserve the actual model/provider identity and real technical paths.',
  ].join("\n");
}

function buildIdentityPrompt(
  outputStyle: OutputStylePromptConfig | undefined,
  midConversationSystem: boolean,
  productName?: string,
): string {
  const intro = outputStyle ? OUTPUT_STYLE_AGENT_IDENTITY : DEFAULT_AGENT_IDENTITY;

  const productIdentity = buildProductIdentityReminder(productName);
  const identityLines = [
    "",
    intro,
    ...(productIdentity
      ? [
          "Use the supplied product display name when introducing yourself, choosing the appropriate supplied alias for the user's language. Product identity is distinct from the actual model/provider and upstream or legal attribution; preserve those facts and real technical paths.",
          productIdentity,
        ]
      : []),
    "",
    SECURITY_NOTICE,
  ].join("\n");

  return [identityLines, "", buildHarnessBlock(midConversationSystem)].join("\n");
}

export function buildIdentitySection(
  outputStyle?: OutputStylePromptConfig,
  midConversationSystem = true,
  productName?: string,
): ContextSection {
  const content = buildIdentityPrompt(outputStyle, midConversationSystem, productName);

  return {
    name: "Agent Identity",
    source: "identity",
    injectionTarget: "system",
    cacheHint: "stable",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}
