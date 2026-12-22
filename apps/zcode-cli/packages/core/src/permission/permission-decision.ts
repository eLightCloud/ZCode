import type { PermissionRuleset } from "@zcode/contracts";
import { resolvePlanModeTransitionPermission } from "./plan-mode-policy.js";
import { isPreapprovedWorkflowDraftWrite } from "./workflow-draft-path.js";
import type { ToolPermissionRulePolicy } from "../tool/types.js";
import {
  WORKFLOW_DRAFT_PREAPPROVED_RULE_ID,
  toolDeniedMessage,
  type PermissionContext,
  type PermissionToolCapability,
  type PermissionDecisionResult,
} from "./permission-service-contract.js";
import type { PermissionServiceContext } from "./permission-context.js";
// ============================================================
// Permission Service - Permission checking and decision making
// ============================================================

export function checkPermission(
  this: PermissionServiceContext,
  context: PermissionContext,
  toolCapability?: PermissionToolCapability,
  projectRules?: PermissionRuleset | null,
  rulePolicy?: ToolPermissionRulePolicy,
): PermissionDecisionResult {
  const capability = this.resolveCapability(context, toolCapability);
  const planModeTransition = resolvePlanModeTransitionPermission(context);

  if (planModeTransition) {
    return planModeTransition.behavior === "allow"
      ? this.allow(context, capability, planModeTransition.ruleId, planModeTransition.reason)
      : this.deny(context, capability, planModeTransition.ruleId, planModeTransition.reason);
  }

  if (capability.requiresUserInteraction) {
    if (this.config.disallowedTools.has(context.toolName)) {
      return this.deny(
        context,
        capability,
        "rule.disallowedTools",
        toolDeniedMessage(context.toolName),
      );
    }

    return this.ask(
      context,
      capability,
      "tool.userInteraction",
      `Tool ${context.toolName} requires user interaction`,
    );
  }

  // 独立 Plan 优先于 Guarded 的 YOLO 基础策略，审批不能解除 Plan 的执行限制。
  const planEnabled = context.planEnabled ?? context.mode === "plan";
  if (!planEnabled && context.mode === "guarded" && toolCapability?.userApprovalRule) {
    return this.guardedSingleUseAsk(context, capability, toolCapability.userApprovalRule);
  }

  // 保留 staging 的工具级确认，不被 Guarded 普通调用的 YOLO 基础策略跳过。
  if (capability.alwaysAsk) {
    return this.checkAlwaysAsk(context, capability, projectRules, rulePolicy);
  }

  if ((context.mode === "yolo" || context.mode === "guarded") && !planEnabled) {
    return this.allow(context, capability, "mode.yolo", "Yolo mode bypasses permission prompts");
  }

  if (context.mode === "auto") {
    return this.deny(
      context,
      capability,
      "mode.auto.unimplemented",
      "Auto mode is reserved but not implemented yet",
    );
  }

  if (this.config.disallowedTools.has(context.toolName)) {
    return this.deny(
      context,
      capability,
      "rule.disallowedTools",
      toolDeniedMessage(context.toolName),
    );
  }

  if (this.matchesProjectRules(projectRules, "deny", context, capability, rulePolicy)) {
    return this.deny(
      context,
      capability,
      "rule.project.deny",
      `Tool ${context.toolName} is denied by project permission rules`,
    );
  }

  if (this.matchesProjectRules(projectRules, "ask", context, capability, rulePolicy)) {
    return this.ask(
      context,
      capability,
      "rule.project.ask",
      `Tool ${context.toolName} requires approval by project permission rules`,
    );
  }

  // 原会话回复的接收范围由 Host 再次校验；network 副作用不能让这个免审批契约重新弹窗。
  // 放在显式 deny/ask 之后，且同时匹配内置工具名和能力，不能扩大其他网络工具的权限。
  if (
    context.toolName === "ReplyToChannel" &&
    capability.permissionName === "channel.reply" &&
    capability.sideEffectScope === "network" &&
    capability.riskLevel === "medium" &&
    !capability.destructive &&
    !capability.needsApproval
  ) {
    return this.allow(
      context,
      capability,
      "tool.channelReply.preapproved",
      "The originating bot conversation is already authorized",
    );
  }

  if (planEnabled) {
    const planDecision = this.checkPlanMode(context, capability);
    if (planDecision?.decision === "deny") return planDecision;
    // 修复原因：上方 guarded 单次确认带 !planEnabled，开着 Plan 时被整个跳过，下方又补回 guarded
    // 放行；危险命令规则一旦匹配到能通过闸门的工具，guarded + Plan 就会免确认执行。
    // 闸门没拒绝时在这里补做单次确认，Plan 的拒绝仍优先。
    if (context.mode === "guarded" && toolCapability?.userApprovalRule) {
      return this.guardedSingleUseAsk(context, capability, toolCapability.userApprovalRule);
    }
    if (planDecision) return planDecision;
    // 闸门放过后按原模式判定；yolo/guarded 的放行在上方因 planEnabled 被跳过，这里补回。
    if (context.mode === "yolo" || context.mode === "guarded") {
      return this.allow(context, capability, "mode.yolo", "Yolo mode bypasses permission prompts");
    }
  }

  if (this.matchesProjectRules(projectRules, "allow", context, capability, rulePolicy)) {
    return this.allow(
      context,
      capability,
      "rule.project.allow",
      `Tool ${context.toolName} is allowed by project permission rules`,
    );
  }

  if (this.isPreapprovedWebFetchRequest(context)) {
    return this.allow(
      context,
      capability,
      "tool.webfetch.preapproved",
      "WebFetch URL is preapproved",
    );
  }

  // 根因：needsApproval=false 不会越过 build/edit 对 workspace 副作用的通用询问，
  // 导致无人值守的 automation 执行轮停在审批界面。该工具无模型可控 id，只能暂停
  // Host 为本轮注入且用户可恢复的任务；显式 project deny/ask 与 plan 限制已在上方处理。
  if (
    context.toolName === "CronPauseSelf" &&
    capability.permissionName === "automation.pause" &&
    capability.sideEffectScope === "workspace" &&
    capability.riskLevel === "low" &&
    !capability.destructive &&
    !capability.needsApproval
  ) {
    return this.allow(
      context,
      capability,
      "tool.automationPauseSelf.preapproved",
      "The current automation run may pause only its own automation",
    );
  }

  // workflow 草稿免确认：
  // 与 WebFetch 预批同一位次——排在 plan 分支之后，因为 plan 模式必须继续拦下一切写入，
  // 草稿也是写入；也排在项目 deny / ask 之后，项目规则照样压得过它。判定本身见
  // workflow-draft-path.ts（含"为什么这样放行是安全的"）。
  if (
    isPreapprovedWorkflowDraftWrite({
      input: context.input,
      toolName: context.toolName,
      workingDirectory: context.workingDirectory,
    })
  ) {
    return this.allow(
      context,
      capability,
      WORKFLOW_DRAFT_PREAPPROVED_RULE_ID,
      "Workflow draft file is preapproved",
    );
  }

  if (this.config.allowedTools.has(context.toolName)) {
    return this.allow(
      context,
      capability,
      "rule.allowedTools",
      `Tool ${context.toolName} is explicitly allowed`,
    );
  }

  if (capability.permission?.confirmationHandledByTool) {
    return this.allow(
      context,
      capability,
      "tool.explicitConfirmation",
      "Tool collects explicit confirmation before mutations",
    );
  }
  if (context.mode === "edit") {
    return this.checkEditMode(context, capability);
  }

  return this.checkBuildMode(context, capability);
}
