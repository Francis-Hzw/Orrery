mod boot;
mod harness;
mod process_tree;
mod settings;
mod startup;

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

/// Saves what changed and brings the sidecar back with it.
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
    let view = settings::write(
        &state.0,
        workspace.as_deref(),
        &env_set.unwrap_or_default(),
        &env_clear.unwrap_or_default(),
    )?;
    supervisor.restart();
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
    supervisor.restart();
    Ok(())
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
            set_settings,
            restart_harness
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
    let mut window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
        .title("Orrery")
        .inner_size(1280.0, 840.0)
        .min_inner_size(900.0, 600.0);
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
    window.build().map_err(|error| {
        format!("无法创建主窗口。请尝试修复 WebView2 Runtime。详细原因：{error}")
    })?;
    if smoke {
        let ready = serde_json::json!({"version": env!("CARGO_PKG_VERSION"), "url": url, "windowCreated": true, "webview2": runtime});
        std::fs::write(data.join("smoke-ready.json"), ready.to_string())
            .map_err(|error| error.to_string())?;
        let data = data.to_path_buf();
        let handle = app.handle().clone();
        std::thread::spawn(move || {
            let started = std::time::Instant::now();
            while !data.join("smoke-stop").is_file() {
                if started.elapsed() > std::time::Duration::from_secs(60) {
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
