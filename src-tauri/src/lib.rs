pub mod core;
pub mod importer;
pub mod model;
pub mod mysql;
pub mod pg;
pub mod sqlutil;
pub mod store;
pub mod tunnel;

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
            eprintln!("TableScope startup failed: reason={e}");
            std::process::exit(1);
        }
    };
    tauri::Builder::default()
        .setup(|app| {
            // The default macOS menu binds Cmd+W to "Close Window"; tabs own that shortcut here.
            use tauri::menu::{MenuBuilder, SubmenuBuilder};
            let app_menu = SubmenuBuilder::new(app, "TableScope")
                .about(None)
                .separator()
                .hide()
                .hide_others()
                .show_all()
                .separator()
                .quit()
                .build()?;
            let edit = SubmenuBuilder::new(app, "Edit")
                .undo()
                .redo()
                .separator()
                .cut()
                .copy()
                .paste()
                .select_all()
                .build()?;
            let window = SubmenuBuilder::new(app, "Window").minimize().maximize().fullscreen().build()?;
            let menu = MenuBuilder::new(app).items(&[&app_menu, &edit, &window]).build()?;
            app.set_menu(menu)?;
            Ok(())
        })
        .manage(app)
        .invoke_handler(tauri::generate_handler![rpc])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
