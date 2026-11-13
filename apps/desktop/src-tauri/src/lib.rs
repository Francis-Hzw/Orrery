mod boot;

use boot::BootInfo;
use tauri::State;

#[tauri::command]
fn boot_info(state: State<'_, BootInfo>) -> BootInfo {
    state.inner().clone()
}

pub fn run() {
    let boot = BootInfo::resolve().expect("cannot determine the harness sidecar endpoint");

    tauri::Builder::default()
        .manage(boot)
        .invoke_handler(tauri::generate_handler![boot_info])
        .run(tauri::generate_context!())
        .expect("Orrery failed to start");
}
