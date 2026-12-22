# Pre-push Hook

仓库现在通过 Husky 接管 Git 的 `pre-push`。

组织推送策略要求每个准确源码和工具链组合先实际执行完整的隔离单元 / 组件套件 `pnpm test:unit`。用户于 2026-10-30 授权验证前置与成功凭证复用，取代每次传输重试都重复全量的旧规则。用户于 2026-10-26 明确授权将真实 IO、数据库、网络、子进程和构建集成从 push 中拆出；原来“完整根测试全部进入 push”的规则由本分层取代。静态检查与单测失败仍阻止 push，工程增量保持独立开发入口，不参与推送或签发凭证。

## 普通 git push 的自动入口

日常只需 `git push`。prepare 自动安装仓库级 SSH 桥，receive-pack 在真实建连前进入同一验证 owner；匹配成功结果直接复用，失败阻断。fetch / pull / SSH -G 透传，不触发验证。安装固定 Node，hook 使用相同运行时；不覆盖已有自定义 SSH 命令，不修改全局配置。SSH 桥保存在 Git common 元数据目录，避免依赖某个 worktree 的路径；读取操作不依赖当前分支含有验证源码。

验证命令的 stdout 和结构化事件在 SSH 模式下全部写入 stderr，SSH stdout 只传输 Git 协议。SSH 进程退出只代表连接过程，最终推送结果由 Git 返回；不能把 receive-pack 的成功退出冒充所有 ref 已更新。

仅自动接合已配置的 SSH 来源。显式 GIT_SSH_COMMAND、HTTPS 或自定义 receive-pack 不经该前置桥，pre-push 继续拒绝无凭证推送；旧显式入口保留诊断 / 兼容用途，不再是日常要求。安装 / doctor 必须核验 SSH 桥与固定 Node 的有效性。prepare 在没有 Git 元数据的源码包中或显式 HUSKY=0 的容器构建中只跳过推送入口安装，不影响后续构建；check-install 与真正推送仍拒绝缺失或禁用的门禁。

## 测试分层合同

| 入口 | 范围 | 自动进入 push |
| --- | --- | --- |
| `pnpm test:unit` / `pnpm test` | 隔离单元、内存组件和只读源码守卫；所有业务 IO 由替身提供 | 新输入签发凭证前 |
| `pnpm test:integration` | 真实临时文件 / SQLite、HTTP / WS、子进程及构建 / 打包 | 否 |
| `pnpm test:all` | 两套根测试及 schema / 工程门禁自身回归，任一失败非零退出 | 否，显式完整回归 |
| `pnpm test:e2e` | 原有桌面 E2E 入口 | 否 |

分类由 `scripts/test-suites.mjs` 唯一拥有，根 Vitest projects 按同一清单构成互不重叠的单元与集成集合。只读源码断言、mock RPC 和 jsdom 组件属于单测；导入 IO 类型、使用替身或文件名包含 integration 不自动成为集成。一个文件包含真实 IO 用例时，整个文件归集成；拆成更小文件后可以分别归属。混合测试按真实调用链分类，不按运行时间或是否偶发失败分类。

新集成测试使用 `*.integration.test.ts` 或 `test/integration/` 约定；存量文件由清单登记。改变分类必须核对实际依赖，并验证完整收集集合守恒及两个套件互斥。`test:suites:check` 在 push 中只枚举文件与 project，不加载测试正文；重复、遗漏或失效分类均阻断。原有需串行的真实进程 / 原生模块测试仍串行运行；进程池策略与测试类别分别表达。工程 gate 的真实 Git / 工具子进程回归保留 `test:architecture` 独立入口，并由 `test:all` 包含；需要执行真实迁移的 `db:schema:check` 同样由 `test:all` 承接，不进入 push。

所有根 Vitest 测试入口继续通过现有 HOME / XDG 隔离 runner，scope 与实际 project 选择写入低敏事件；不得用直接 Vitest 绕开隔离。集成缺少依赖或失败必须非零退出，不能改成 skip；原有平台适用性跳过保持。该分层不新增或修改远端 CI 配置，可由 CI 显式调用 `pnpm test:all`。

- 安装依赖后会执行根脚本 `pnpm prepare`，自动完成 Husky 安装。
- 普通 `git push` 自动在真实 SSH 建连前验证；`pre-push` 只快速核验匹配凭证。
- 根 `pnpm test` 现在只跑单测，不再误把桌面端 `packages/desktop/test/e2e` 当成 Vitest 用例。
- Bugfix：单测脚本里的 E2E exclude glob 必须加引号；否则 shell 会先把 `packages/desktop/test/e2e/**/*.test.ts` 展开成真实文件列表，导致 Vitest 把多余文件当成 filters，同时又被 exclude 排除，最终报 `No test files found` 并阻止 push。
- `verify:pre-push` 依次执行 lint、完整架构静态检查、收集守恒检查、完整隔离单测；任何失败阻止 push。完整架构检查使凭证不依赖某个远端基线。

这样可以在代码推到远端前，先用更快的静态检查拦住明显问题，再把单测问题拦在本地，同时保留 `pnpm test:e2e` 作为桌面端 E2E 的独立入口。

## 验证前置与成功凭证

唯一编排为 `scripts/verified-push.mjs`，唯一仓库策略为 `.push-verification.json`。日常 `git push` 自动进入同一验证 owner；旧 `pnpm push` 仅保留显式诊断与非 SSH 兼容。`--force-verify` 放在 remote 前可强制重新验证。正常 SSH 推送无凭证时由前置桥自动验证；若安装缺失或显式覆盖 SSH 桥，pre-push 仍会立即拒绝无凭证推送，不在连接后启动长测试。单独运行 `pnpm verify:pre-push` 保持显式质量门，不签发凭证。

凭证只保存在当前仓库的 Git 元数据 `verified-push/`，不提交或跨机器共享。指纹包含干净已提交源码树、递归子模块及 gitlink 一致性、平台 / 架构、实际 Node 路径与版本、策略声明的工具版本、依赖安装元数据、相关环境及编排实现。任何输入改变必须重新验证；dirty / 未跟踪源码、缺失或错位子模块、工具不可用都阻断。推送只放行当前 HEAD（允许删除 ref），不支持批量其它分支或注解 tag。远端、分支名、SSH 连接配置不属于与目标无关的质量门输入；服务端拒绝、断网或 SIGPIPE 后，同输入重试复用成功凭证。

验证开始前获取本机目录锁，防止并发签发；全部检查成功且前后输入相同才原子写入凭证。失败、中断或输入变化不签发；强制重验先撤销旧凭证，失败后不得沿用。异常杀进程留下锁时，先确认没有该仓验证进程，再删除 `git rev-parse --git-path verified-push/lock` 指向的锁目录并重试，不自动抢占活跃验证。

hook 复核有效 hooksPath、成功凭证、当前指纹与待推 HEAD；入口禁止 `--no-verify` / `-n`、关闭 Husky 及批量推送选项。hook 是本机工程保护，不能代替远端分支保护。日志 `engineering.git.push` 以关联 ID 区分验证开始 / 失败 / 通过 / 复用、hook 准入与传输结果；指纹和退出码可记录，不输出配置秘密或工具异常正文。

```text
git push → SSH 前置桥 → 指纹 / 成功凭证 → 必要时完整验证
         → 真实 SSH 连接 → pre-push 快速复核 → Git 原生传输结果
```

安装按已准备好的 Node / pnpm 环境记录准确 Node 路径，日常 SSH 入口与 hook 使用该固定 Node；验证子进程沿既有跨平台 runner 固定相同 Node。原生独立仓库不强制安装 mise；重新安装或升级工具时更新登记，实际版本变化使凭证失效。Vantage 外层入口通过既有 mise 固定工具。GUI 应先在终端用受控入口验证，之后同输入的普通推送可以复用；无法取得 Node / pnpm 时明确失败，不能静默跳过。mise、隔离 runner 和测试失败规则继续保留。

## 原生工程检查

`verify:pre-push` 在前置验证中依次检查工作区、远程目标、Lint、文档措辞、完整架构、套件收集和组织隔离单测。任何失败均阻断。工程工具、架构工具、schema 和完整工程套件由 `test:all` 承接。独立运行工程增量检查不签发凭证。

上游 App 业务单测已退役。组织保留对已有接合及工程补丁的独立回归。分类清单与上游工程清单按路径互斥，真实 IO 用例不得进入 unit。

- 工程 Vitest：pnpm test:engineering <文件>，精确清单见 scripts/engineering-test-files.json。
- 工程增量：pnpm test:engineering:affected --base <任务起点>；--dry-run 可预览官方依赖图选中清单。
  独立检查推送范围使用 --scope push；仅选择 engineering 项目，CLI/CUA 仍走独立入口。
  全量选择按既有规则报告跳过，不把跳过当通过；显式全量使用 pnpm test:engineering。
- 工程执行工具回归：pnpm test:engineering-tools。
- 架构及推送工具：pnpm test:architecture；schema：pnpm db:schema:check。
- Node 工程测试：按受影响文件执行 node --test。
- CUA：pnpm --filter @zcode/zcode-cua test；Agent CLI 按 apps/zcode-cli/AGENTS.md 执行。
- 桌面与浏览器验收保留既有入口及生命周期，不由工程检查代替。

工程 Vitest 使用独立进程串行执行真实 IO 测试，避免并发 Git、构建和原生模块互相干扰。
未执行、零收集、平台跳过或环境失败均不代表测试通过。日常只运行受影响工程测试，不默认全量。
