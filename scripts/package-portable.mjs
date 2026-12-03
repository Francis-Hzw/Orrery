import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { bundle, checkPayload, native, payload, portableName, release, run, sha256, version } from "./release.mjs"

// --without-webview2 remains accepted for existing callers; all packages now omit it.
if (process.argv.slice(2).some((arg) => arg !== "--without-webview2")) throw new Error("Unsupported portable packaging option")
mkdirSync(bundle, { recursive: true })
const stage = mkdtempSync(join(bundle, ".portable-"))
const archive = join(bundle, portableName)
const temporary = join(stage, "archive.zip")
try {
  mkdirSync(join(stage, "harness"))
  copyFileSync(join(release, "orrery-desktop.exe"), join(stage, "orrery-desktop.exe"))
  for (const name of ["orrery-harness.exe", "server.mjs"]) copyFileSync(join(native, "harness", name), join(stage, "harness", name))
  checkPayload(stage)
  writeFileSync(join(stage, "启动 Orrery.cmd"), [
    "@echo off", "chcp 65001 >nul", "setlocal", 'cd /d "%~dp0"',
    'if not exist "%~dp0orrery-desktop.exe" (',
    "  echo 找不到 Orrery 主程序，请先完整解压 ZIP。", "  pause", "  exit /b 1", ")",
    'start "" "%~dp0orrery-desktop.exe"', "",
  ].join("\r\n"), "utf8")
  writeFileSync(join(stage, "README.txt"), "Orrery " + version + " Windows 便携版\r\n\r\n请完整解压后运行“启动 Orrery.cmd”。\r\n本包不包含 WebView2 Runtime，系统需预先安装该运行时。\r\n请保留主程序旁的 harness 文件夹。\r\n启动失败时会显示中文提示；日志位于 %APPDATA%\\app.orrery.desktop\\logs。\r\n", "utf8")
  run("tar.exe", ["-a", "-c", "-f", temporary, "-C", stage, "orrery-desktop.exe", "harness", "启动 Orrery.cmd", "README.txt"])
  const extracted = join(stage, "extracted")
  mkdirSync(extracted)
  // Use Windows' ZIP reader, not the same writer, to verify compatibility.
  run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Expand-Archive -LiteralPath $env:ORRERY_VERIFY_ARCHIVE -DestinationPath $env:ORRERY_VERIFY_DEST -ErrorAction Stop"], {
    env: { ...process.env, ORRERY_VERIFY_ARCHIVE: temporary, ORRERY_VERIFY_DEST: extracted },
  })
  checkPayload(extracted)
  for (const name of [...payload, "启动 Orrery.cmd", "README.txt"]) {
    if (sha256(join(stage, name)) !== sha256(join(extracted, name))) throw new Error("ZIP round-trip mismatch: " + name)
  }
  renameSync(temporary, archive)
  console.log("Verified portable bundle: " + archive + " (" + (statSync(archive).size / 1024 / 1024).toFixed(2) + " MiB)")
} finally {
  rmSync(stage, { recursive: true, force: true })
}
