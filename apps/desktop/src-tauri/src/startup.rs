//! Startup failures must remain visible even before a webview exists.
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

pub fn runtime(result: Result<String, String>) -> Result<String, String> {
    result.map_err(|reason| format!("无法加载 WebView2 Runtime。请安装或修复 Microsoft Edge WebView2 Runtime 后重试。详细原因：{reason}"))
}

pub fn payload(resources: &Path) -> Result<(), String> {
    for name in ["orrery-harness.exe", "server.mjs"] {
        let path = resources.join(name);
        if !path.is_file() {
            return Err(format!(
                "缺少运行文件：{}。请重新安装，或完整解压便携 ZIP 并保留 harness 文件夹。",
                path.display()
            ));
        }
    }
    Ok(())
}

pub fn writable(data: &Path) -> Result<(), String> {
    let path = data.join("logs").join("startup.log");
    append(&path, "starting Orrery").map_err(|error| {
        format!(
            "无法写入应用数据目录 {}。请检查目录权限和磁盘空间。详细原因：{error}",
            data.display()
        )
    })
}

fn append(path: &Path, message: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    let time = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    writeln!(file, "[{time}] {message}")
}

fn record(data: &Path, fallback: &Path, reason: &str) -> String {
    let preferred = data.join("logs").join("startup.log");
    let log = if append(&preferred, reason).is_ok() {
        Some(preferred)
    } else if append(fallback, reason).is_ok() {
        Some(fallback.to_path_buf())
    } else {
        None
    };
    match log {
        Some(path) => format!(
            "Orrery 启动失败\n\n{reason}\n\n启动日志：{}\nHarness 日志：{}",
            path.display(),
            data.join("logs/sidecar.log").display()
        ),
        None => format!(
            "Orrery 启动失败\n\n{reason}\n\n启动日志写入失败，请记录此提示。原日志目录：{}",
            data.join("logs").display()
        ),
    }
}

pub fn failure(data: &Path, reason: &str, smoke: bool) {
    let fallback = std::env::temp_dir().join(format!("Orrery-startup-{}.log", std::process::id()));
    let message = record(data, &fallback, reason);
    if smoke {
        let _ = fs::write(
            data.join("smoke-error.json"),
            serde_json::json!({"error": message}).to_string(),
        );
        eprintln!("{message}");
    } else {
        dialog(&message);
    }
}

#[cfg(windows)]
fn dialog(message: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        MessageBoxW, MB_ICONERROR, MB_OK, MB_SETFOREGROUND,
    };
    let text: Vec<u16> = message.encode_utf16().chain(Some(0)).collect();
    let title: Vec<u16> = "Orrery 启动失败".encode_utf16().chain(Some(0)).collect();
    // SAFETY: both strings are NUL terminated and live until MessageBoxW returns.
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONERROR | MB_SETFOREGROUND,
        );
    }
}

#[cfg(not(windows))]
fn dialog(message: &str) {
    eprintln!("{message}");
}

pub fn smoke_directory(
    args: impl IntoIterator<Item = std::ffi::OsString>,
) -> Result<Option<PathBuf>, String> {
    let mut args = args.into_iter();
    let _ = args.next();
    let mut directory = None;
    while let Some(arg) = args.next() {
        if arg == "--smoke-test" {
            let path = PathBuf::from(args.next().ok_or("--smoke-test 需要绝对数据目录")?);
            if !path.is_absolute() || directory.is_some() {
                return Err("--smoke-test 需要唯一的绝对数据目录".into());
            }
            directory = Some(path);
        }
    }
    Ok(directory)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn missing_runtime_explains_repair() {
        let error = runtime(Err("not found".into())).unwrap_err();
        assert!(error.contains("安装或修复"));
        assert!(error.contains("not found"));
    }
    #[test]
    fn missing_payload_names_the_file() {
        let root = std::env::temp_dir().join(format!("orrery-missing-{}", std::process::id()));
        assert!(payload(&root).unwrap_err().contains("orrery-harness.exe"));
    }
    #[test]
    fn unwritable_data_uses_fallback_and_never_claims_a_failed_write() {
        let root = std::env::temp_dir().join(format!("orrery-startup-test-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let blocked = root.join("file");
        fs::write(&blocked, "blocking parent directory").unwrap();
        let fallback = root.join("fallback.log");
        assert!(writable(&blocked).is_err());
        let message = record(&blocked, &fallback, "test failure");
        assert!(message.contains(&fallback.display().to_string()));
        assert!(fs::read_to_string(&fallback)
            .unwrap()
            .contains("test failure"));
        assert!(
            record(&blocked, &blocked.join("impossible"), "test failure")
                .contains("启动日志写入失败")
        );
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn smoke_mode_requires_an_absolute_directory() {
        assert!(smoke_directory(["app", "--smoke-test", "relative"].map(Into::into)).is_err());
        assert!(smoke_directory(["app", "--smoke-test"].map(Into::into)).is_err());
        assert_eq!(smoke_directory(["app"].map(Into::into)).unwrap(), None);
    }
}
