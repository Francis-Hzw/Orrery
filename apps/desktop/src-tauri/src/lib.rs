mod boot;
mod harness;
mod process_tree;
mod settings;

use std::collections::BTreeMap;
use std::fs::OpenOptions;
use std::io::Write;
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
    let app = tauri::Builder::default()
        // The folder picker is the only native dialog this app has, and it is
        // here because "point the agent at a project" is not a question anyone
        // should answer by typing an absolute path from memory.
        .plugin(tauri_plugin_dialog::init())
        // The window is created here rather than in the config, and only after
        // the sidecar has reported its port. A window that opens first renders
        // against an endpoint that does not exist yet, and the user watches it
        // fail to connect for a second before the app is ready.
        .setup(|app| {
            let app_data = app
                .path()
                .app_data_dir()
                .map_err(|error| format!("no application data directory: {error}"))?;

            std::fs::create_dir_all(&app_data)
                .map_err(|error| format!("{}: {error}", app_data.display()))?;

            process_tree::contain_desktop().map_err(|error| {
                report(
                    &app_data,
                    &format!("cannot contain desktop processes: {error}"),
                )
            })?;

            let resources = match app
                .path()
                .resolve("harness", BaseDirectory::Resource)
                .map_err(|error| format!("cannot locate the bundled harness: {error}"))
            {
                Ok(resolved) => resolved,
                Err(reason) => return Err(report(&app_data, &reason).into()),
            };

            let (supervisor, info) = match Supervisor::launch(
                &app.handle().clone(),
                resources,
                app_data.clone(),
                harness::log_path(&app_data),
            ) {
                Ok(booted) => booted,
                Err(reason) => return Err(report(&app_data, &reason).into()),
            };

            app.manage(AppData(app_data));
            app.manage(Mutex::new(info));
            app.manage(supervisor);

            WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
                .title("Orrery")
                .inner_size(1280.0, 840.0)
                .min_inner_size(900.0, 600.0)
                .build()?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            boot_info,
            get_settings,
            set_settings,
            restart_harness
        ])
        .build(tauri::generate_context!())
        .expect("Orrery failed to start");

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

/// A startup failure in a `windows_subsystem = "windows"` build is silent: there
/// is no console to put a message in. It goes into the same log the sidecar
/// writes, and the message names that file.
fn report(app_data: &Path, reason: &str) -> String {
    let path = app_data.join("logs").join("startup.log");

    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "{reason}");
    }

    format!("{reason} (also written to {})", path.display())
}
