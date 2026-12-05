# Windows 发布与验收

更新日期：2026-12-05，版本 0.1.0，目标 Windows x64。

## 构建

需要已安装的 Node.js 24、项目锁定依赖、Rust/MSVC 和 Windows 打包工具。首次 Tauri 构建可能下载 WiX/NSIS；已有缓存时不会由发布脚本主动下载依赖。

在仓库根目录运行：

```powershell
pnpm package
```

Corepack 无法联网但依赖已经安装时，也可直接运行 `node scripts/package-windows.mjs`。该入口依次检查版本和 Runtime 配置，执行类型检查、重建 Harness/前端、暂存 sidecar、构建 MSI/NSIS、生成 ZIP，再检查三个包并写入发布清单。

应用图标源图为 `apps/desktop/src-tauri/icons/icon.svg`。发布入口会先调用 `scripts/generate-icons.mjs`，生成含 16–256px 九档尺寸的 Windows ICO、1024px PNG 和浏览器 favicon；也可运行 `node scripts/generate-icons.mjs` 单独生成。桌面快捷方式使用主程序嵌入的图标，开始菜单和安装器使用同一 ICO。

输出目录：`apps/desktop/src-tauri/target/release/bundle/`。

| 文件 | 用途 |
| --- | --- |
| `msi/Orrery_0.1.0_x64_en-US.msi` | MSI 安装包 |
| `nsis/Orrery_0.1.0_x64-setup.exe` | NSIS 安装包 |
| `Orrery_0.1.0_windows_x64_portable_no-webview2.zip` | 完整解压后启动的便携包 |
| `release-manifest.json` | 版本、构建时间、源码提交、工作树状态、大小和 SHA256 |
| `smoke-results.json` | 单独运行启动验收后生成，绑定实际包的 SHA256 |

所有包均不包含 WebView2 Runtime，也不会下载或安装 Runtime。系统需要预先安装它。旧版本文件不会被脚本自动删除；交付时以清单中的三个文件为准。

## 自动校验范围

- ZIP：检查主程序和根目录 `harness/` 的非空文件、EXE 头、Harness JavaScript 语法；用 Windows Expand-Archive 真正解压，逐文件对比 SHA256。
- MSI：读取 Windows Installer 的 File/Binary 表，检查必需文件并拒绝 Runtime 安装器。
- NSIS：校验同次编译的 installer.nsi 中 Runtime 安装模式和安装器路径为空，并包含 Harness 资源。
- 回归测试：覆盖便携资源放错目录、Windows banner 引号丢失和混入 Runtime 安装器。

## 从实际发布包启动验收

需要系统 WebView2 Runtime 和 7-Zip。默认查找 `%ProgramFiles%\7-Zip\7z.exe`，自定义安装位置时设置：

```powershell
$env:ORRERY_7ZIP = 'D:\tools\7-Zip\7z.exe'
pnpm package:verify
```

也可直接运行 `node scripts/smoke-packages.mjs`。脚本使用全新的 `bundle/.smoke-*/` 目录提取三个实际包；MSI 的内部 File ID 会按 File/Component/Directory 表还原为安装布局。不会运行安装器，也不会改动现有安装注册记录、设置或会话。每次启动均使用独立应用数据和 WebView 数据目录，不加载已保存的模型凭据，不调用模型。

验收包括：三种包均创建窗口且触发页面加载完成、收到 Harness 握手、健康接口的版本/状态正确、日志不泄露握手 token、正常退出返回 0、sidecar 退出且监听端口可重新绑定。额外验证强制结束便携主进程后的清理，以及缺失 Harness 时记录中文错误并返回 1。提取后的两项 sidecar 资源必须在三个包中完全一致；Tauri 会按安装包类型标记桌面 EXE，因此不要求三个 EXE 的哈希相同。

原生程序的 `--smoke-test <绝对数据目录>` 仅用于显式验收：写入不含 token 的就绪报告、使用独立 WebView 数据、收到 stop 文件后退出；60 秒未收到停止信号时自动以失败状态退出。普通双击启动不启用此模式。诊断目录会保留以便排查，确认其中程序已退出后可手动清理。

页面加载完成不等同于逐项界面操作验收。以上也不验证安装注册、快捷方式、升级、卸载或跨机器兼容性。

## 启动错误与后续人工验收

普通启动失败会使用原生中文消息框，显示原因、修复建议、启动日志和 Harness 日志位置。默认日志目录为 `%APPDATA%\app.orrery.desktop\logs`。默认启动日志无法写入时回退到 `%TEMP%\Orrery-startup-<PID>.log`；两个位置均失败时，提示会明确说明日志写入失败。

缺少 Runtime 的提示通过原生检测结果的回归覆盖，没有卸载本机 Runtime 来测试。发布前仍需在干净 Windows 虚拟机验证：无 Runtime 时出现可理解的提示；安装 Runtime 后三个包正常启动；MSI/NSIS 首装、覆盖升级、快捷方式、卸载和会话保留符合预期。签名和 SmartScreen 行为也应在分发前单独验证。

## 本地验证记录

2026-12-05（高密度桌面工作台）：重新生成不含 WebView2 Runtime 的 0.1.0 MSI、NSIS 和便携 ZIP，覆盖同名旧包。包含紧凑三栏、统一命令工具栏/右键菜单/命令面板/快捷键、纵向设置分类、可见焦点与模态键盘导航、按工作区和 DPI 计算初始窗口尺寸。类型检查、前后端构建、ZIP 解压逐文件哈希、MSI/NSIS 内容校验通过；本轮代码验证为后端 826 项、脚本 11 项、Rust 21 项通过，另有 1 项子进程 fixture 按设计忽略。三个实际包的页面加载、Harness 握手、健康检查、正常退出和端口释放通过，便携版强制退出清理及缺失 Harness 错误路径通过。沙箱中工具缓存隔离和 Windows Installer 服务访问曾导致打包失败，使用正常系统环境的已缓存工具后完成，未跳过 MSI 校验。使用独立数据目录，未读取现有会话凭据或调用真实模型，未覆盖现有安装；完整交互、混合 DPI 跨屏和安装升级卸载仍待专项验收。

2026-12-05（可收起侧栏）：纳入默认展开、可独立收起及窄条展开的左右侧栏，重新生成不含 WebView2 Runtime 的 0.1.0 MSI、NSIS 和便携 ZIP，覆盖同名旧包。发布入口的类型检查、前后端构建、ZIP 解压哈希与 MSI/NSIS 内容校验通过；两份 CSS 严格解析通过。三个实际包的页面加载、Harness 握手、健康检查、正常退出和端口释放通过，便携版强制退出清理及缺失 Harness 错误路径通过。采用独立测试数据，没有读取现有会话与凭据、调用真实服务或覆盖现有安装。侧栏逐项交互及安装、升级、卸载仍待人工验收。

2026-12-05：重新生成不含 WebView2 Runtime 的 0.1.0 MSI、NSIS 和便携 ZIP，覆盖同名旧包。包含界面动效、可配置联网搜索，以及改动审阅与撤销、连接诊断与代理、网页正文读取、DPAPI 凭据保护、数据备份恢复与会话导出、任务调用与 token 预留限额。后端 826 项、Rust 20 项、脚本 5 项测试通过，Rust 另有 1 个子进程 fixture 按设计忽略；发布入口的类型检查、前后端构建、ZIP 解压哈希、MSI/NSIS 内容校验通过。三个实际包的页面加载、Harness 握手、健康检查、正常退出和端口释放通过，便携版强制退出清理及缺失 Harness 错误路径通过。测试使用独立数据目录，没有加载现有会话或凭据、调用真实服务或覆盖现有安装；逐项界面操作及安装、升级、卸载仍待人工验收。

2026-12-04（上下文管理优化后重新打包）：清理旧发布产物，重新生成不含 WebView2 Runtime 的 0.1.0 MSI、NSIS 和便携 ZIP，纳入界面重构、自定义标题栏、新图标及上下文管理优化。类型检查、前后端构建、ZIP 解压逐文件哈希对比、MSI File/Binary 表及 NSIS 编译输入校验通过。三个实际包的页面加载、Harness 握手、健康检查、正常退出与端口释放通过；便携包强制退出清理、缺少 Harness 的错误提示通过。Rust 测试 15 项通过、1 个子进程 fixture 按设计忽略；此前完成的后端 729 项与脚本 5 项回归通过。当前发布清单和启动验收结果分别保存在输出目录的 `release-manifest.json`、`smoke-results.json`，包含实际包的 SHA256。没有覆盖现有安装，也未调用真实模型。

2026-12-04：更新轨道与星核图标，ICO 的九档尺寸及透明通道检查通过；从实际 MSI、NSIS、ZIP 中提取主程序，内嵌九档图标均与源 ICO 逐项 SHA256 一致。三个包的页面加载、握手、健康检查和正常退出通过；便携包强制退出清理、缺少资源的错误提示通过。

2026-12-03：脚本回归 5 项通过；Rust 回归 15 项通过、1 个子进程 fixture 按设计忽略；Harness 回归 699 项通过。0.0.0 候选包的三种载荷启动、强制退出清理与缺失资源检查均通过。最终 0.1.0 包以其 `smoke-results.json` 为准。

部分文件重命名、Git 初始化和 taskkill 测试在 Codex 隔离环境中会被权限限制拦截；本次完整 JS 回归在系统环境复测通过。没有执行远程 CI、真实模型调用或覆盖现有安装。
