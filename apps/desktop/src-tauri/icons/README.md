# Orrery 应用图标

`icon.svg` 是可编辑源图：午夜蓝圆角底、紫色轨道与星核。标志不含文字，在小尺寸下保持清晰。

在项目根目录运行 `node scripts/generate-icons.mjs`（或 `pnpm icons`）生成：

- `icon.ico`：16、20、24、32、40、48、64、128、256px，供 Windows 主程序、任务栏与安装器快捷方式使用。
- `icon.png`：1024px 透明背景预览。
- `apps/desktop/public/favicon.svg`：浏览器预览图标。

生成使用本地 Tauri CLI，无需额外安装图像处理依赖。Windows 打包入口会先重新生成图标，再编译和打包。
