mod boot;
mod harness;
mod settings;

use std::fs::OpenOptions;
use std::io::Write;
use std::path::Path;
use std::process::Child;
use std::sync::Mutex;

use boot::BootInfo;
use harness::Sidecar;
use settings::Settings;
use tauri::path::BaseDirectory;
use tauri::{Manager, State, WebviewUrl, WebviewWindowBuilder};

/// The endpoint the webview talks to, decided by the sidecar's handshake.
#[tauri::command]
fn boot_info(state: State<'_, BootInfo>) -> BootInfo {
    state.inner().clone()
}

pub fn run() {
    let app = tauri::Builder::default()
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

            let settings = match Settings::load(&app_data) {
                Ok(loaded) => loaded,
                Err(reason) => return Err(report(&app_data, &reason).into()),
            };

            let resources = app
                .path()
                .resolve("harness", BaseDirectory::Resource)
                .map_err(|error| format!("cannot locate the bundled harness: {error}"))?;

            let Sidecar { info, child } = match harness::start(
                &resources,
                &settings,
                &harness::log_path(&app_data),
            ) {
                Ok(booted) => booted,
                Err(reason) => return Err(report(&app_data, &reason).into()),
            };

            app.manage(info);
            app.manage(Mutex::new(Some(child)));

            WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
                .title("Orrery")
                .inner_size(1280.0, 840.0)
                .min_inner_size(900.0, 600.0)
                .build()?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![boot_info])
        .build(tauri::generate_context!())
        .expect("Orrery failed to start");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::ExitRequested { .. } = event {
            if let Some(state) = app_handle.try_state::<Mutex<Option<Child>>>() {
                if let Ok(mut guard) = state.lock() {
                    if let Some(child) = guard.as_mut() {
                        harness::shutdown(child);
                    }
                }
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
