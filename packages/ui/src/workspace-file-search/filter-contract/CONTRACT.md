# workspace-file-filter

原文件搜索过滤 adapter 负责同步/Worker 计算及销毁；索引与规则仍归原文件服务。保留 packed 格式、原 requestId 拒绝迟到结果、同步后备与 dispose；不写文件或扩大可见范围。

原有 WorkspaceFileSearchSection 是搜索忽略规则的编辑入口。保存仍经原文件服务，编辑内容与已加载文件或默认模板不同时，以及保存进行中，编辑器拒绝桌面更新重启。该检查不读取磁盘、不自动保存、不修改规则。
