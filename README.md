# Orrery

Orrery 是面向编码任务的 Windows 桌面智能体工作台。它将项目工作区、模型对话、工具执行、权限审批和上下文管理集中在一个紧凑界面中，支持多个工作区即时切换，以及简体中文和英文界面。

当前版本：**0.1.1**。桌面发布目标为 **Windows x64**，提供 MSI、NSIS 和便携 ZIP，均不包含 WebView2 Runtime。

[安装与首次使用](#安装与首次使用) · [源码开发](#源码开发) · [构建与打包](#构建与打包) · [文档索引](#文档索引)

## 主要功能

| 能力 | 说明 |
| --- | --- |
| 编码任务 | 通过模型对话读取与检索项目文件、编辑文件、执行 Shell，并显示工具执行与审批状态。 |
| 工作区管理 | 保存工作区列表，切换后立即生效，无需重启；历史会话和进行中的任务保持原目录归属。 |
| 会话与时间线 | SQLite 持久化会话和执行检查点，支持历史回放、从检查点继续及会话 Markdown 导出。 |
| 上下文与用量 | 预算控制、旧工具结果搬出、索引检索、分段取回和任务记录；仪表盘区分上下文估算与供应商实报用量。 |
| 改动审阅 | 查看文件工具产生的 diff，符合内容与顺序检查时可撤销；不覆盖 Shell、Git 或其他程序产生的改动。 |
| 联网工具 | 可选 Tavily、Brave Search 或 Serper 搜索，使用自行配置的 API Key；支持受控的静态网页正文读取。 |
| 专家协作 | 可配置专家分工、工具能力和复核；多模型讨论能力取决于供应商及相应配置。 |
| 桌面操作 | 可收起双侧栏、专注模式、命令面板、右键菜单与快捷键；支持中文、英文和跟随系统。 |
| 插件扩展 | 本地目录安装、自制主题、独立 HTML 面板、命令、Skill 与 MCP；安装前预览权限，启停即时生效。 |
| 任务与数据管理 | 跨工作区查看和停止任务，配置调用与 token 预留限额，备份与恢复本地应用数据。 |

## 安装与首次使用

### 选择发布包

使用发布包无需单独安装 Node.js 或 Rust，但系统需要预先安装 **Microsoft Edge WebView2 Runtime**。安装包不会替你下载或安装 Runtime。

本地构建产物位于 `apps/desktop/src-tauri/target/release/bundle/`：

| 文件 | 使用方式 |
| --- | --- |
| `msi/Orrery_0.1.1_x64_en-US.msi` | Windows Installer 安装包。 |
| `nsis/Orrery_0.1.1_x64-setup.exe` | NSIS 安装程序。 |
| `Orrery_0.1.1_windows_x64_portable_no-webview2.zip` | 完整解压后运行 `orrery-desktop.exe`。 |

便携版必须保留主程序旁完整的 `harness/` 目录，不能只复制 EXE。发布文件的大小和 SHA256 以同目录的 `release-manifest.json` 为准，实际包启动验收结果见 `smoke-results.json`。

### 配置与开始任务

1. 启动应用，在左侧工作区列表中选择或添加项目文件夹。
2. 打开“工作台设置 → 模型”，选择供应商，填写自己的 API Key，并按所选服务配置模型 ID 和接口地址。自定义服务需要匹配 OpenAI 或 Anthropic 接口协议，并具备工具调用能力。
3. 保存模型配置并等待本地服务重新连接。在输入区描述任务，检查工具调用，对需要确认的操作进行审批。
4. 需要搜索时，在“工作台设置 → 联网搜索”中配置独立的搜索服务 Key 并启用。搜索默认关闭，不配置也能使用其他功能；查询会发送给所选服务，相关调用需要联网审批。
5. 在右侧检查器查看用量、改动、时间线和协作状态。通过工具栏“任务”或 `Ctrl+Shift+J` 查看所有工作区的运行任务。

**切换英文：**“工作台设置 → 外观 → 语言 → English”，对应英文入口为“Workbench settings → Appearance → Language”。语言选择立即生效并在重启后保留，已有草稿与会话正文不自动翻译。工作区选择也即时生效；模型、搜索和运行参数按设置页提示保存并重启服务。

### 常用快捷键

| 操作 | 快捷键 |
| --- | --- |
| 新任务 | `Ctrl+Shift+N` |
| 搜索会话 | `Ctrl+Shift+F` |
| 命令面板 | `Ctrl+Shift+P` |
| 工作台设置 | `Ctrl+,` |
| 聚焦输入框 | `Ctrl+L` |
| 停止当前任务 | `Ctrl+Shift+.` |
| 所有工作区的运行任务 | `Ctrl+Shift+J` |
| 切换左侧导航 / 右侧检查器 | `Ctrl+B` / `Ctrl+Shift+B` |
| 仪表盘 / 改动 / 时间线 / 协作 | `Ctrl+Alt+1` / `Ctrl+Alt+2` / `Ctrl+Alt+3` / `Ctrl+Alt+4` |
| 下一个 / 上一个区域 | `F6` / `Shift+F6` |

完整键盘行为、焦点与窗口约定见[桌面工作台交互](docs/桌面工作台交互.md)。

## 源码开发

### 环境要求

- 推荐 **Node.js 24.14+**。项目声明的最低版本为 `22.12`，原生代理功能需要 `24.14+`。
- 使用根 `package.json` 固定的 **pnpm 12.14.0**，通过锁文件安装依赖。
- 原生桌面调试和打包需要 Windows、Rust/MSVC 工具链及 WebView2 Runtime。
- 发布包启动验收额外需要 7-Zip；首次配置 Rust、WiX 或 NSIS 工具可能需要网络。

### 启动浏览器开发模式

在仓库根目录安装依赖，并在不存在本地配置时创建开发配置：

```powershell
pnpm install --frozen-lockfile
if (-not (Test-Path -LiteralPath .env)) {
    Copy-Item -LiteralPath .env.example -Destination .env
}
```

按照 [.env.example](.env.example) 选择模型供应商，并在本机 `.env` 填写相应 Key。没有 Key 时仍可启动界面和本地服务，但无法执行真实模型任务。

```powershell
pnpm dev
```

该命令同时启动 Harness 和 Vite，默认地址分别为 `http://127.0.0.1:4000` 和 `http://127.0.0.1:1420`。浏览器开发模式的原生设置和文件对话框能力受限；安装版通过桌面设置管理配置。

### 启动原生桌面调试

先结束已运行的 `pnpm dev`，避免占用 Vite 端口，再执行：

```powershell
pnpm build
pnpm run stage
pnpm --filter @orrery/desktop tauri dev
```

`pnpm run stage` 将 Harness bundle 和构建所用的 Node runtime 暂存为桌面资源。Tauri 管理独立的本地服务进程、动态端口与连接令牌。修改 Harness 后需重新构建和暂存，单独刷新前端不会更新已经启动的后台程序。

## 项目结构

```text
apps/desktop/
  src/                 React / CopilotKit 工作台
  src-tauri/           Rust 窗口、原生设置与进程生命周期
packages/
  harness/             LangGraph、Hono API、工具、权限与持久化
  shared/              前后端共享类型、Schema 与协议
scripts/               开发、回归、测量、打包与验收脚本
docs/                  专题设计、交接与验收记录
```

```mermaid
flowchart LR
    UI[React / CopilotKit 工作台] -->|本机 HTTP / SSE| Harness[Node.js / Hono / LangGraph]
    UI -->|Tauri IPC| Native[Rust 桌面外壳]
    Native -->|启动与退出管理| Harness
    Harness --> Store[(SQLite 会话与上下文)]
    Harness --> Gate[权限闸门与工具]
    Gate --> Workspace[项目文件与 Shell]
    Harness --> Services[已配置的模型与联网服务]
```

会话与上下文在本机持久化。执行模型任务时，相关上下文会发送至用户配置的模型服务；获准的搜索和网页读取也会产生网络请求。

## 测试与检查

| 目的 | 命令 |
| --- | --- |
| 全部类型检查 | `pnpm typecheck` |
| JS 自动回归，包含脚本与 Harness 测试 | `pnpm test` |
| 仅运行发布、进程清理、命令、工作区与语言脚本回归 | `pnpm test:scripts` |
| 仅运行中英文回归 | `node --test scripts/i18n.test.mjs` |
| 构建所有工作区包 | `pnpm build` |
| 桌面原生进程测试 | `pnpm run stage` 后执行 `pnpm test:desktop`，需先完成构建 |
| 上下文离线回放 / 效果与性能评估 | `pnpm measure:context` / `pnpm evaluate:context` |
| 差异空白检查 | `git diff --check` |

类型检查、构建和自动回归不要求真实模型 API Key。`scripts/probe-*` 是单独的显式探针，部分会连接真实服务或使用本机配置，不能作为普通测试批量执行。CI 使用 Windows runner，按类型检查、回归、构建、暂存及 Rust 测试的顺序运行，详见[自动回归测试](docs/自动回归测试.md)。

## 构建与打包

在 Windows x64 环境运行：

```powershell
pnpm package
pnpm package:verify
```

`pnpm package` 执行版本与 Runtime 配置检查、类型检查、图标生成、前后端构建、sidecar 暂存、MSI/NSIS/ZIP 打包和内容校验，生成 `release-manifest.json`。该入口不代替自动回归，发布前需运行相应测试。

`pnpm package:verify` 从实际包中提取程序，在独立应用和 WebView 数据目录中验证页面加载、握手、健康接口、退出及端口释放，并补测便携版强制退出清理和缺失资源错误路径，生成 `smoke-results.json`。它不运行安装器，也不验证安装、升级或卸载全流程。

若 7-Zip 不在默认目录，可在当前终端指定其位置：

```powershell
$env:ORRERY_7ZIP = 'D:\tools\7-Zip\7z.exe'
pnpm package:verify
```

已安装依赖但 Corepack 无法联网时，可直接调用 `node scripts/package-windows.mjs` 和 `node scripts/smoke-packages.mjs`。完整前置条件、校验范围与发布记录见[Windows 发布与验收](docs/Windows发布与验收.md)。

## 数据与操作边界

- 桌面配置和日志位于 Windows 应用数据目录，默认日志路径为 `%APPDATA%\app.orrery.desktop\logs`；配置的 `env` 值使用当前 Windows 账户的 DPAPI 加密。开发环境的 `.env` 仍为本机明文文件，不应提交。
- 会话、检查点、上下文索引和任务记录在本机持久化。上下文估算与 token 预留额度不等于供应商实际计费，费用以服务账单为准。
- 文件工具撤销会检查当前内容，避免覆盖后续改动；它不能撤销任意 Shell、Git 或外部程序操作。涉及重要项目时仍应使用版本控制。
- “工作台设置 → 数据”支持应用数据备份、恢复和会话导出。备份不包含项目工作区文件，默认排除凭据；消息、团队提示和改动原文中自行写入的敏感信息不会自动脱敏。

细节见[任务安全与数据管理](docs/任务安全与数据管理.md)。`.env`、`.orrery/`、SQLite 数据、构建缓存和暂存 sidecar 已列入忽略规则。

## 常见问题

| 问题 | 检查方向 |
| --- | --- |
| 安装或解压后打不开 | 确认系统已安装 WebView2 Runtime；便携版应完整解压并保留 `harness/`。查看启动提示和 `startup.log`、`sidecar.log`。日志目录不可写时，提示会给出临时日志位置。 |
| 无法解析主机或请求超时 | 检查已配置接口的域名、DNS、网络和代理；可在“工作台设置 → 运行”按需测试连接，测试可能消耗服务额度。不要把凭据粘贴到日志或公开问题中。 |
| 模型或搜索 Key 已保存但看不到 | Key 按设计不回显，字段留空表示保留原值；模型与搜索服务使用独立凭据。 |
| 工作区失效或无法继续任务 | 选择可访问的有效目录，或使用重新连接并核对工作区。历史会话继续使用原目录，切换选择不会迁移它。 |
| 切换界面语言 | “工作台设置 → 外观 → 语言”，支持跟随系统、简体中文和 English，无需重启。 |

## 文档索引

自制扩展见[插件标准 v1](docs/插件标准.md)、[JSON Schema](docs/plugin.schema.json) 和[完整示例](examples/plugins/hello-orrery)。在源码根目录用 `pnpm plugin:create <新目录> <publisher.name>` 创建，`pnpm plugin:validate <目录>` 校验，再到“工作台设置 → 插件”安装并启用。

| 主题 | 文档 |
| --- | --- |
| 完整文档与工作区目录 | [文档索引](docs/README.md) |
| 开发环境、命令与交接 | [开发与交接手册](docs/开发与交接.md) |
| 架构、数据流、模型接入与设计依据 | [项目详细说明](docs/项目详细说明.md) |
| 布局、快捷键、语言与验收 | [桌面工作台交互](docs/桌面工作台交互.md)、[界面参考](docs/UI界面参考.md)、[UI 重构验收](docs/UI重构验收.md) |
| 工作区即时切换与运行任务 | [工作区切换](docs/工作区切换.md) |
| 上下文预算、检索、摘要与用量口径 | [上下文管理](docs/上下文管理.md) |
| 上下文离线测量 | [策略测量](docs/context-policy-measurements.json)、[效果与性能评估](docs/context-evaluation.json) |
| 搜索服务 API 配置 | [联网搜索](docs/联网搜索.md) |
| Skill 与 MCP 的安装列表、配置和调用 | [扩展与 MCP](docs/扩展与MCP.md) |
| 文件读取与检索边界 | [文件检索工具](docs/文件检索工具.md) |
| 审批、撤销、凭据、备份与任务额度 | [任务安全与数据管理](docs/任务安全与数据管理.md) |
| 自动回归与后台进程退出 | [自动回归测试](docs/自动回归测试.md)、[桌面进程清理](docs/桌面进程清理.md) |
| 打包、发布校验与版本变更 | [Windows 发布与验收](docs/Windows发布与验收.md)、[发布说明](CHANGELOG.md) |
