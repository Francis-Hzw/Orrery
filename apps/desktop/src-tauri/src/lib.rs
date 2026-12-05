mod boot;
mod backup;
mod harness;
mod process_tree;
mod settings;
mod secrets;
mod startup;
mod window_layout;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use boot::BootInfo;
use harness::Supervisor;
use settings::SettingsView;
use tauri::path::BaseDirectory;
use tauri::{Manager, State, WebviewUrl, WebviewWindowBuilder};

/// Where the operator's settings live, so the two commands do not each work out
/// the application data directory again.
#[derive(Clone)]
struct AppData(PathBuf);

/// The endpoint the webview talks to, decided by the sidecar's handshake.
///
/// Read rather than remembered: after a restart the port and the token are both
/// new, and a page that kept the old pair would fail in a way that looks like
/// the harness being broken rather than like it having been replaced.
#[tauri::command]
fn boot_info(state: State<'_, Mutex<BootInfo>>) -> Result<BootInfo, String> {
    state
        .lock()
        .map(|guard| guard.clone())
        .map_err(|_| "the endpoint state is poisoned".to_string())
}

/// What the settings panel shows. Never the key - see `SettingsView`.
#[tauri::command]
fn get_settings(state: State<'_, AppData>) -> Result<SettingsView, String> {
    settings::read_view(&state.0)
}

#[tauri::command]
fn remove_workspace(state: State<'_, AppData>, supervisor: State<'_, Supervisor>, path: String) -> Result<SettingsView, String> {
    if supervisor.is_maintaining() { return Err("数据维护中，请稍后修改工作区列表".into()); }
    settings::remove_workspace(&state.0, &path)
}

/// Workspace-only changes are applied by the webview over the authenticated API.
/// Environment changes still require restarting the sidecar.
///
/// `envSet` / `envClear` are exact so a variable nobody mentioned keeps its
/// value, and the shell never learns what a provider is: it writes names it is
/// handed. The restart is part of the command because a saved-but-not-applied
/// configuration is the state where people conclude the field they changed is
/// broken.
#[tauri::command]
fn set_settings(
    state: State<'_, AppData>,
    supervisor: State<'_, Supervisor>,
    workspace: Option<String>,
    env_set: Option<BTreeMap<String, String>>,
    env_clear: Option<Vec<String>>,
) -> Result<SettingsView, String> {
    if supervisor.is_maintaining() { return Err("数据维护中，请稍后修改设置".into()); }
    let restart = env_set.as_ref().is_some_and(|values| !values.is_empty())
        || env_clear.as_ref().is_some_and(|values| !values.is_empty());
    let view = settings::write(
        &state.0,
        workspace.as_deref(),
        &env_set.unwrap_or_default(),
        &env_clear.unwrap_or_default(),
    )?;
    if restart { supervisor.restart(); }
    Ok(view)
}

/// Restart the sidecar without touching `settings.json`.
///
/// The collaboration team lives in `<data>/team.json`, which the sidecar owns and
/// reads once at start; the webview saves it over HTTP. So a saved team needs a
/// restart and there is no setting to change alongside it - without this command the
/// UI would have to write an unrelated env value just to make the restart happen.
#[tauri::command]
fn restart_harness(supervisor: State<'_, Supervisor>) -> Result<(), String> {
    if supervisor.is_maintaining() { return Err("数据维护中，请稍后重启".into()); }
    supervisor.restart();
    Ok(())
}

#[tauri::command]
async fn create_backup(app: tauri::AppHandle, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = app.state::<AppData>().0.clone();
        app.state::<Supervisor>().with_stopped(move |_| {
            let result = backup::create(&root, Path::new(&path));
            record_data_result(&root, "备份", &result);
            result
        })
    }).await.map_err(|_| "备份任务异常".to_string())?
}
#[tauri::command]
async fn restore_backup(app: tauri::AppHandle, path: String, confirmed: bool) -> Result<(), String> {
    if !confirmed { return Err("请先确认将替换当前应用数据".into()); }
    tauri::async_runtime::spawn_blocking(move || {
        let root = app.state::<AppData>().0.clone();
        app.state::<Supervisor>().with_stopped(move |resources| {
            let result = backup::restore(&root, Path::new(&path), resources);
            record_data_result(&root, "恢复", &result);
            result
        })
    }).await.map_err(|_| "恢复任务异常".to_string())?
}

fn record_data_result(root: &Path, operation: &str, result: &Result<(), String>) {
    let message = match result {
        Ok(()) => format!("{operation}已完成。恢复前数据保留在应用数据目录的 recovery 文件夹（如有）。"),
        Err(reason) => format!("{operation}失败：{reason}"),
    };
    let _ = std::fs::write(root.join("data-operation-result.json"), serde_json::to_vec(&message).unwrap_or_default());
}
#[tauri::command]
fn data_operation_result(state: State<'_, AppData>) -> Result<Option<String>, String> {
    let path = state.0.join("data-operation-result.json");
    if !path.exists() { return Ok(None); }
    let message = serde_json::from_slice(&std::fs::read(path).map_err(|_| "无法读取数据操作结果")?).map_err(|_| "操作结果格式无效")?;
    Ok(Some(message))
}

#[tauri::command]
fn export_markdown(path: String, text: String) -> Result<(), String> {
    use std::io::Write;
    if !path.to_lowercase().ends_with(".md") || text.len() > 16 * 1024 * 1024 { return Err("导出格式或大小不受支持".into()); }
    let target = Path::new(&path);
    let temp = target.with_extension(format!("md.{}.tmp", std::process::id()));
    let result = (|| {
        let mut file = std::fs::File::create(&temp).map_err(|_| "无法创建导出文件")?;
        file.write_all(text.as_bytes()).and_then(|_| file.sync_all()).map_err(|_| "无法写入会话")?;
        std::fs::rename(&temp, target).map_err(|_| "无法保存会话")
    })();
    if result.is_err() { let _ = std::fs::remove_file(temp); }
    result.map_err(String::from)
}

pub fn run() {
    let fallback = std::env::temp_dir().join("Orrery");
    let smoke = match startup::smoke_directory(std::env::args_os()) {
        Ok(directory) => directory,
        Err(reason) => {
            startup::failure(&fallback, &reason, false);
            std::process::exit(1);
        }
    };
    let setup_smoke = smoke.clone();
    let built = tauri::Builder::default()
        // The folder picker is the only native dialog this app has, and it is
        // here because "point the agent at a project" is not a question anyone
        // should answer by typing an absolute path from memory.
        .plugin(tauri_plugin_dialog::init())
        // The window is created here rather than in the config, and only after
        // the sidecar has reported its port. A window that opens first renders
        // against an endpoint that does not exist yet, and the user watches it
        // fail to connect for a second before the app is ready.
        .setup(move |app| {
            let app_data = setup_smoke.clone().map(Ok).unwrap_or_else(|| {
                app.path()
                    .app_data_dir()
                    .map_err(|error| format!("无法定位应用数据目录：{error}"))
            });
            let (data, result) = match app_data {
                Ok(data) => {
                    let result = setup_app(app, &data, setup_smoke.is_some());
                    (data, result)
                }
                Err(reason) => (std::env::temp_dir().join("Orrery"), Err(reason)),
            };
            if let Err(reason) = result {
                if let Some(supervisor) = app.try_state::<Supervisor>() {
                    supervisor.stop();
                }
                startup::failure(&data, &reason, setup_smoke.is_some());
                // Returning a setup error makes Tauri panic during Ready. Handle
                // it here so GUI builds display the reason and run exit cleanup.
                app.handle().exit(1);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            boot_info,
            get_settings,
            remove_workspace,
            set_settings,
            restart_harness,
            create_backup,
            restore_backup,
            data_operation_result,
            export_markdown
        ])
        .build(tauri::generate_context!());

    let app = match built {
        Ok(app) => app,
        Err(error) => {
            startup::failure(
                smoke.as_deref().unwrap_or(&fallback),
                &format!("无法初始化桌面应用：{error}"),
                smoke.is_some(),
            );
            std::process::exit(1);
        }
    };

    app.run(|app_handle, event| {
        if matches!(
            event,
            tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
        ) {
            if let Some(supervisor) = app_handle.try_state::<Supervisor>() {
                supervisor.stop();
            }
        }
    });
}

/// Initialize the runtime and sidecar before exposing the main window.
fn setup_app(app: &mut tauri::App, data: &Path, smoke: bool) -> Result<(), String> {
    startup::writable(data)?;
    let runtime = startup::runtime(tauri::webview_version().map_err(|error| error.to_string()))?;
    process_tree::contain_desktop()
        .map_err(|error| format!("无法建立桌面进程清理机制：{error}"))?;
    let resources = app
        .path()
        .resolve("harness", BaseDirectory::Resource)
        .map_err(|error| format!("无法定位 harness 资源目录：{error}"))?;
    startup::payload(&resources)?;
    let (supervisor, info) = Supervisor::launch(
        app.handle(),
        resources,
        data.to_path_buf(),
        harness::log_path(data),
    )
    .map_err(|error| {
        format!("后台服务启动失败。请检查 sidecar.log 或重新安装应用。详细原因：{error}")
    })?;
    let url = info.url.clone();
    app.manage(AppData(data.to_path_buf()));
    app.manage(Mutex::new(info));
    app.manage(supervisor);
    let monitor = app.cursor_position().ok()
        .and_then(|point| app.monitor_from_point(point.x, point.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let (width, height, min_width, min_height) = monitor.as_ref().map(|monitor| {
        let area = monitor.work_area();
        window_layout::initial_size(area.size.width as f64 / monitor.scale_factor(), area.size.height as f64 / monitor.scale_factor())
    }).unwrap_or((1280.0, 800.0, 720.0, 480.0));
    let mut window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
        .title("Orrery")
        .inner_size(width, height)
        .min_inner_size(min_width, min_height)
        .visible(false);
    #[cfg(windows)]
    {
        // The web header owns dragging and caption buttons on Windows.
        window = window.decorations(false);
    }
    if smoke {
        let loaded = data.join("smoke-page-loaded");
        window = window
            .data_directory(data.join("webview"))
            .on_page_load(move |_, payload| {
                if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                    let _ = std::fs::write(&loaded, "loaded");
                }
            });
    }
    let window = window.build().map_err(|error| {
        format!("无法创建主窗口。请尝试修复 WebView2 Runtime。详细原因：{error}")
    })?;
    if let Some(monitor) = monitor {
        let area = monitor.work_area();
        let scale = monitor.scale_factor();
        // Absolute desktop coordinates must stay physical on mixed-DPI monitors.
        window.set_position(tauri::PhysicalPosition::new(
            area.position.x + ((area.size.width as f64 - width * scale) / 2.0).round() as i32,
            area.position.y + ((area.size.height as f64 - height * scale) / 2.0).round() as i32,
        )).map_err(|error| format!("无法放置主窗口：{error}"))?;
        window.set_size(tauri::LogicalSize::new(width, height))
            .map_err(|error| format!("无法设置主窗口大小：{error}"))?;
    }
    window.show().map_err(|error| format!("无法显示主窗口：{error}"))?;
    if smoke {
        let ready = serde_json::json!({"version": env!("CARGO_PKG_VERSION"), "url": url, "windowCreated": true, "webview2": runtime});
        std::fs::write(data.join("smoke-ready.json"), ready.to_string())
            .map_err(|error| error.to_string())?;
        let data = data.to_path_buf();
        let handle = app.handle().clone();
        std::thread::spawn(move || {
            let started = std::time::Instant::now();
            while !data.join("smoke-stop").is_file() {
                // Allow interactive accessibility checks within isolated smoke data.
                if started.elapsed() > std::time::Duration::from_secs(300) {
                    handle.exit(2);
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            handle.exit(0);
        });
    }
    Ok(())
}
