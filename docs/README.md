# 文档与工作区索引

更新日期：2026-12-05。首次接手从[开发与交接](开发与交接.md)开始；查看整体设计用[项目详细说明](项目详细说明.md)。

## 按工作流查找

| 工作 | 文档 |
| --- | --- |
| 安装、启动、打包、发布验收 | [Windows 发布与验收](Windows发布与验收.md)、[发布说明](../CHANGELOG.md) |
| 环境、代码入口、命令与交接 | [开发与交接](开发与交接.md)、[项目详细说明](项目详细说明.md) |
| 工作区列表、即时切换、运行任务与恢复 | [工作区切换](工作区切换.md) |
| 界面行为、快捷键与语言切换 | [桌面工作台交互](桌面工作台交互.md) |
| 界面实现与实际验收记录 | [UI 界面参考](UI界面参考.md)、[UI 重构验收](UI重构验收.md) |
| 上下文预算、存取与仪表盘口径 | [上下文管理](上下文管理.md) |
| 上下文离线评估数据 | [策略测量](context-policy-measurements.json)、[效果与性能评估](context-evaluation.json) |
| 搜索服务 API 配置 | [联网搜索](联网搜索.md) |
| Skill 与 MCP 扩展管理 | [扩展与 MCP](扩展与MCP.md) |
| 自制插件、主题、面板和功能扩展 | [插件标准 v1](插件标准.md)、[JSON Schema](plugin.schema.json)、[完整示例](../examples/plugins/hello-orrery) |
| 文件工具与检索限制 | [文件检索工具](文件检索工具.md) |
| 审批、安全撤销、凭据与备份恢复 | [任务安全与数据管理](任务安全与数据管理.md) |
| 自动回归与 CI | [自动回归测试](自动回归测试.md) |
| 桌面与后台进程退出 | [桌面进程清理](桌面进程清理.md) |

验收文档中的日期表示当时的验证范围；历史记录不能代替当前版本的验收结果。当前包以发布目录中的清单及其 SHA256 为准。

## 工作区目录

| 位置 | 内容与维护方式 |
| --- | --- |
| `apps/desktop/src/` | React 工作台源码 |
| `apps/desktop/src-tauri/src/` | Rust 桌面外壳、原生设置和进程管理 |
| `apps/desktop/public/`、`src/assets/`、`src-tauri/icons/` | 随应用分发的静态资源、字体许可与图标源文件 |
| `packages/harness/src/` | API、Agent、工具、权限、上下文与存储；测试与源码就近放置 |
| `packages/shared/src/` | 前后端共享契约 |
| `scripts/` | 开发、构建、发布、回归、测量和显式探针 |
| `docs/` | 专题说明、验收记录和离线测量结果 |
| `.github/workflows/` | 持续集成 |
| `UI.html`、`newchat_and_chat.html` | 已跟踪的历史设计参考，保留原位置，不作为运行入口 |
| `.env`、`.orrery/` | 本机凭据和运行数据，已忽略；整理时保留，不读取内容 |
| `node_modules/`、`dist/`、`*.tsbuildinfo` | 已安装依赖及可再生 JS 构建产物 |
| `apps/desktop/src-tauri/harness/` | `pnpm run stage` 生成的 sidecar 暂存资源 |
| `apps/desktop/src-tauri/target/` | Rust 编译缓存、打包工具缓存及隔离测试产物，已忽略 |

`scripts/probe-*` 是显式探针，不是批量运行入口；部分探针会连接真实服务或使用本机配置。常规验证使用根 `package.json` 的 `test`、`test:scripts` 和 `test:desktop`，执行探针前先检查其作用范围。

## 当前发布文件

统一放在 `apps/desktop/src-tauri/target/release/bundle/`，不再复制到仓库根目录：

- `msi/Orrery_0.1.0_x64_en-US.msi`
- `nsis/Orrery_0.1.0_x64-setup.exe`
- `Orrery_0.1.0_windows_x64_portable_no-webview2.zip`
- `release-manifest.json`：产物大小、SHA256 与构建时源码状态。
- `smoke-results.json`：实际包启动验收结果及对应 SHA256。

三个包都不含 WebView2 Runtime。`smoke-results.json` 的 `diagnostics` 指向最近一次隔离验收目录；需要排查当前包时保留该目录。打包和启动验收命令见[Windows 发布与验收](Windows发布与验收.md)。

## 本地整理约定

整理前确认开发和测试进程已退出，逐项确认路径仍在仓库内。旧发布包解压测试副本位于 `apps/desktop/src-tauri/target/release/bundle/.smoke-*`；清理时保留当前 `smoke-results.json` 指向的目录。其他隔离测试目录只在确认用途后清理，不对整个仓库执行批量删除。

2026-12-05 清理了 13 处旧发布包验收副本及已结束的临时测试目录，共 5,240 个文件、约 2.30 GiB，同时移除两个空目录。保留当前安装包、最近一次发布验收、工作区与 UI 验收资料、图标设计资料、依赖、编译缓存及本机数据。清理清单记录在忽略的 `apps/desktop/src-tauri/target/maintenance/cleanup-2026-12-05.json`。后续删除 `target/debug/` 或 Rust 编译缓存会使下一次构建重新编译，按需要单独处理。
