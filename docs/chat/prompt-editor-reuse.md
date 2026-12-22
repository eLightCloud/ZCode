# Prompt Editor 复用说明

> **当前状态**：`ChatPromptEditor` 只由 V4 主 composer 使用。用户消息编辑不再使用行内编辑器，改为复用底部主 composer 的编辑态，见 [Composer 编辑态](../ui/composer-edit-mode.md)。

`ChatPromptEditor` 是聊天输入框的轻量共享编辑器，负责承载 `LexicalChatInput`、提交/取消按钮、可选快捷入口和 workspace file drop。

主 `packages/ui/src/v4/ConversationComposer.tsx` 保留 session 级能力，例如 toolbar、prompt enhance、附件选择和停止生成；`ChatPromptEditor` 只处理通用编辑能力。编辑最后一条消息与编辑排队消息时，主 composer 进入编辑态：顶部显示编辑状态条与「取消」，历史消息的「同时重置文件」复选框也放在状态条中；原消息位置只显示「正在下方编辑」占位。

workspace file tree 拖拽追加 mention 的逻辑集中在 `workspaceFileComposer`，保证编辑态与普通输入的 `@file` mention 语义一致。

## 提交等待期间的键盘行为

发送快捷键在提交不可用时仍是发送动作：消费按键，不重复提交，也不退化为换行。连续两次
Enter 不得因第二次插入换行而改变草稿版本，导致成功发送的原文留在输入框。
用户主动选择的换行（默认 Shift+Enter、改绑后的换行、手机远控 Enter）和普通编辑继续可用；
发送失败保留草稿，成功清理仍由 ConversationComposer 拥有，迟到成功不能清掉用户的新编辑。
Ctrl/Meta+Enter 的反向投递和自定义发送键使用相同门禁，不改变 IME 选词与 mention 面板行为。

```mermaid
sequenceDiagram
    participant K as Lexical 键盘
    participant C as Composer 草稿 owner
    participant S as 既有发送路径
    K->>C: 第一次发送键
    C->>S: 冻结草稿版本并发送
    K->>K: 等待期间重复发送键：消费，不改正文
    S-->>C: 接纳成功
    C->>K: 版本未变化时清空；有新编辑时保留
```
