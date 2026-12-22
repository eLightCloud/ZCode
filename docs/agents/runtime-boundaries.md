# 进程、工作区与实时链路边界

修改 main/host/services 的进程职责、工作区隔离、session/task、输入队列、stream、snapshot 或远控链路前读取。这里只保留跨模块约束；具体实现以对应当前事实文档和契约为依据。

## 进程归属

- App 通过子进程 stdio 与 Agent 通信，协议为 `@zcode/protocol`。
- Main 只负责窗口/native dialog、进程 fork、广播中转、日志接收，以及远控鉴权/配对/心跳、payload 透传和 host attachment 调度；session/task、stream、queue、snapshot 业务状态保留在业务 owner。
- 每个 BrowserWindow 有且只有一个 window-scoped Local Host，通过 MessagePort 直连 renderer。同一窗口的多个本地 workspace tab 共用该 Host，服务按 workspaceKey 隔离；不要把 workspace service scope 变成独立 Host 进程。
- Local Host 通过 `createLocalServices({ parentPort })` 承载 file/system/terminal/setting/credential/broadcast。Agent 选择统一由 ProcessManager 管理：本地无项目 workspace 共用 chat CLI，项目与远端继续独立；workspaceKey 仍用于业务隔离。活跃归属固定到进程退出，详见[共享 CLI](../shared-task-cli.md)。
- SSH/WSL/Docker/Server 工作区由同一 Local Host 的 `RemoteConnectionRegistry` 创建或复用连接，作为逻辑 tab/session 打开；不创建独立 Desktop Remote Host，broadcast 仍属桌面本地行为。
- 手机 `/remote` 通过 shared-host attachment 连接桌面已有 local host 或 remote workspace session host。为手机另建独立 runtime、local host 或 SSH/WSL/Docker session 属于架构变化，需先沟通、更新架构文档并完成桌面/手机回归。
- 外部 relay 仅承担鉴权、配对、心跳和 `rpc-frame`/app payload 透传，不持有业务状态。

## 并发启动与释放

同一 `workspaceKey` 的模型执行启动由 Service 中同一个在途 Promise 承担，覆盖 Provider
readiness 读取、只读 runtime 复用/启动和模型执行能力提升。并发的 warmup、草稿预热与首次
发送共享该结果；不能把另一个调用成功后移除等待记录误判成 workspace 已释放。
真实 `disposeWorkspace` 仍取消旧等待 identity，旧 continuation 不得复活 runtime；重新打开
同一路径使用新 identity。Provider 未就绪时不启动，后续 ready 事件仍可重试。
ready 事件若与旧 readiness 读取交错，先等待旧尝试收口，再确认 waiting identity 并读取新状态，
不能让新事件复用旧的未就绪结果后消失。

```text
warmup / createSession / sendText → workspace startup Promise → ready → 各自命令
                                            │
                            disposeWorkspace → cancelled → 旧调用失败
```

此状态只控制 runtime 启动，不接管 CLI CommandInbox；桌面 continuous 与手机 replayable
继续使用各自可信 clientMode、原有 owner/lease 和同一个 shared-host runtime。

共享 CLI 的进程启动在物理进程层合并；配置快照、能力初始化与消息归属仍按逻辑工作区准备，
只读订阅与发送共用准备屏障。释放预热草稿仅关闭对应 deferred session，不回收共享进程。
显式进程重建或进程退出对全部绑定工作区发布失效，进程树清理完成后才允许下一次分配。

## 工作区身份

- `workspaceIdentity` 是身份/隔离，`workspacePath` 是真实文件路径。所有身份判断统一使用 `workspaceKey = workspaceIdentity?.trim() || workspacePath`。
- 身份语义包括 tab 去重、session 绑定、缓存/队列/持久化 key、跨进程请求关联、工作区配置目录隔离和远程历史匹配。
- 文件读写、命令 cwd、Git 操作、路径展示和用户路径输入继续用 `workspacePath`。
- 远程工作区必须传递 `workspaceIdentity`；构造/解析复用统一工具，如 `buildRemoteWorkspaceIdentity`，不在业务代码中手写拼接规则。
- 本地继续允许不传 identity，走 path fallback，不新增本地 identity 格式。工作区隔离接口支持可选 identity，保持旧调用兼容。
- 远控链路贯穿 `workspaceIdentity` 和 `remoteSessionId`；bridge、snapshot、queue、owner command、缓存/去重 key 不能只按 path 匹配。

## 输入与实时消息

受信应用通过 client 的 `setApplicationInputPreparation` 注册派发前准备。`required` 阶段必须成功，之后才进入同一注册的 `optional` 观察阶段；两者共用五秒总预算。必需阶段失败或超时保留草稿，可选阶段超时只取消观察，不改变原命令与原生接纳 owner。替换或撤销注册取消旧代的全部等待，即使已经进入可选阶段也不得派发旧账号输入。

准备回调只可报告低敏阶段码（`reportStage`），拒绝用 `ApplicationInputRejected.code/stage/reason` 表达；未知异常内容不进入界面或生产诊断。超时、取消不证明已发出的 Host RPC 未执行，应用必须在每个 await 后核对取消及身份，并清理迟到的准确授权；不得把已取消的挂起 Promise 交给下一次重试。

```text
桌面 desktop-continuous ─ direct continuous 实时链路 ─┐
                                                    ├─ 同一 task owner
手机 web-remote-replayable ─ snapshot + gap 恢复 ──────┘

桌面/手机提交输入 → 可信 attachment 注入 clientMode → owner/lease 路由
                 → CLI/runtime CommandInbox 串行 admission → FIFO 执行
Renderer：未提交草稿 + pending optimistic overlay
```

- 桌面默认 direct continuous；手机远控默认 replayable。桌面不拼接手机的运行态恢复消息，手机不绕过 replayable gap/snapshot 恢复。
- 修改 `getTaskSnapshot`、dynamic task event、stream mirror、runtime snapshot、queued prompt、task command、permission/elicitation、stop generation 或重连恢复时，显式传递/核对 `clientMode`、`deliveryKind`。
- 已提交的 busy/running 输入统一由 CLI/runtime `CommandInbox` 接收，FIFO 以 CLI 串行 admission 顺序为准。Host 的 owner/lease 仅路由，不重新保存第二份 accepted input queue；command 保留可信 attachment 注入的 clientMode。
- owner/lease/owner command 仍负责运行中 task 单 owner、跨 host 路由、阻塞请求响应、stale run 防护。不能仅因 shared-host 主路径存在就删除判断；变更需证明 remote workspace、bot/proxy、跨 host fallback 的依赖均已处理。

修改上述远控/实时行为前，按问题读取以下当前事实文档；历史 plan/spec 仅作背景：

- [远控架构](../web-remote-control/web-remote-control-architecture.md)：attachment、进程职责与远程工作区。
- [实时同步](../web-remote-control/task-realtime-sync.md)：continuous/replayable、snapshot、gap 和重连。
- [输入队列](../web-remote-control-task-command-queue.md)：CommandInbox、admission 与跨端 command 路由。

## 运行时证据

自动化私有 Host 准入可返回 `{ state: "admitted", context, refreshConfiguration: true }`，
仅在本次资源准备要求重装配置时使用。dispatcher 将此一次性选项传给已有会话的 resumeTask；
仅有 automationId、无 Host 或只有附件均不强制刷新。选项不得进入任务定位缓存或规则持久化，
不得从 prompt 推断。新会话按当前配置创建；已有会话继续遵守 resident pool 的独占、空闲和关闭失败屏障。

- RPC 通道使用 [LoggingChannelServer / LoggingChannelClient](../../packages/rpc/src/logging-middleware.ts) 记录频道、命令和耗时；优先利用已有日志定位调用链。
- 独立 Server Core 的低敏 Application Host / RPC 故障诊断保存在 `<serverRoot>/run/core.log`，每份最多 1 MiB，保留 `.1` / `.2` 两份轮转；队列上限 64 KiB，溢出计数可见，退出尝试有界 flush。Core 只接收事件字段白名单，不开放任意 stdout/stderr、参数、结果或异常正文。RPC 失败提升为 warning，普通成功仍为 debug；Host 开始 / 完成 / 失败使用同一关联 ID，包含方法、结果、耗时及准确 UUID 格式的原 commandId / sessionId。详见 [Core 诊断规范](../../specs/server-core-diagnostics.md)。
- Agent session 轨迹在 `~/.zcode/cli/rollout` 或 `~/.zcode/cli/debug`，CLI 日志在 `~/.zcode/cli/log`。
- 界面复现优先使用 agent-browser；失败时可直接 CDP 调试，开发默认端口为 9229，连接前核实实际监听端口。
- 验证分别覆盖受影响的桌面本地和手机远控路径，记录 owner、事件顺序、identity 和 delivery 边界证据；必要环境缺失按根 AGENTS.md 的阻塞规则处理。
