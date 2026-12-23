pub mod core;
pub mod importer;
pub mod model;
pub mod mysql;
pub mod pg;
pub mod sqlutil;
pub mod store;

use std::sync::Arc;

#[tauri::command]
async fn rpc(
    state: tauri::State<'_, Arc<core::App>>,
    cmd: String,
    args: serde_json::Value,
) -> Result<serde_json::Value, model::AppError> {
    state.dispatch(&cmd, args).await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = match core::App::new() {
        Ok(app) => Arc::new(app),
        Err(e) => {
            eprintln!("LiteGrip startup failed: reason={e}");
            std::process::exit(1);
        }
    };
    tauri::Builder::default()
        .manage(app)
        .invoke_handler(tauri::generate_handler![rpc])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
