# Orrery

Orrery 是面向编码任务的 Windows 桌面智能体运行台。React/Tauri 界面通过本机 HTTP/SSE 连接 Node sidecar；sidecar 负责 LangGraph 执行、工具、权限审批、SQLite 会话记录和模型接入。

## 快速开始

需要 Node.js 24（最低 `22.12`）和根 `package.json` 指定的 pnpm。

```powershell
pnpm install --frozen-lockfile
pnpm dev
```

这会启动 harness 与 Vite 前端；开发端口和环境设置见[开发与交接手册](docs/开发与交接.md)。运行测试和构建不需要模型 API key；需要真实模型时，再按 `.env.example` 配置本机凭据。不要提交 `.env`。

## 文档入口

- [完整文档与工作区目录索引](docs/README.md)：按工作流查找文档，区分源码、发布包、缓存和本地数据。
- [开发与交接手册](docs/开发与交接.md)：环境、常用命令、代码入口、验证顺序和已知边界。
- [项目详细说明](docs/项目详细说明.md)：架构、数据流、权限、Agent、上下文与设计依据。
- [关键流程自动回归](docs/自动回归测试.md)：CI、测试覆盖与离线验证范围。
- [桌面进程清理](docs/桌面进程清理.md)：Windows Job Object、sidecar 生命周期及原生测试。
- [文件检索工具](docs/文件检索工具.md)：`list_directory`、`glob`、`search_text` 的行为和限制。
- [界面参考](docs/UI界面参考.md)：前端文件地图、组件契约与 UI 验收。
- [工作区切换](docs/工作区切换.md)：即时切换、运行任务、目录失效和恢复。
- [上下文策略测量](docs/context-policy-measurements.json)：可复跑脚本生成的离线测量明细；指标是估算值，不是 provider usage。

## 常用检查

```powershell
pnpm typecheck
pnpm test
pnpm build
```

Windows 桌面原生进程测试需要先构建并暂存 sidecar：`pnpm build`、`pnpm stage`、`pnpm test:desktop`。CI 在 Windows runner 上按完整顺序执行，细节见交接手册。

## Windows 发布

当前版本为 **0.1.0**。`pnpm package` 一次生成 MSI、NSIS 和便携 ZIP；三个包均不包含 WebView2 Runtime，也不会下载或安装它。运行前需在系统中安装 WebView2 Runtime。

发布文件位于 `apps/desktop/src-tauri/target/release/bundle/`。便携版需完整解压并保留主程序旁的 `harness/` 文件夹。启动失败会显示中文提示，默认日志目录为 `%APPDATA%\app.orrery.desktop\logs`；该目录不可写时，提示会给出临时日志位置。

安装包校验、独立数据目录启动验收、SHA256 清单与尚需人工验证的范围见[Windows 发布与验收](docs/Windows发布与验收.md)，版本变更见[发布说明](CHANGELOG.md)。
