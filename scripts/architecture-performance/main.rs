#![allow(dead_code)]
mod blocking;
mod lorehash;
mod pptx;
mod scope;
mod transfer;
mod xlsx;
mod xlsx_write;

use std::sync::atomic::{AtomicBool, Ordering};

// The harness runs one measured operation at a time. Keep sampling through
// its completion even if the first 100 ticks all land before it returns.
static COMPLETE: AtomicBool = AtomicBool::new(false);

#[tauri::command]
fn stop_pulse() {
    COMPLETE.store(true, Ordering::SeqCst);
}

#[tauri::command]
fn root() -> String {
    std::env::current_dir()
        .unwrap()
        .join("data")
        .to_string_lossy()
        .into_owned()
}

#[tauri::command]
fn version() -> String {
    tauri::webview_version().unwrap()
}

// Isolate transport cost without cloning the request or building a workbook.
#[tauri::command]
fn raw_body(request: tauri::ipc::Request<'_>) -> bool {
    matches!(request.body(), tauri::ipc::InvokeBody::Raw(_))
}

#[tauri::command]
fn write_deck(data: String) -> Result<(), String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| e.to_string())?;
    std::fs::write("data/deck.pptx", bytes).map_err(|e| e.to_string())
}

#[tauri::command]
fn finish(app: tauri::AppHandle, report: String) {
    std::fs::write("result.json", report).unwrap();
    app.exit(0);
}

// Schedule a pulse on the native event loop, not just on the renderer.
#[tauri::command]
async fn pulse(
    app: tauri::AppHandle,
    count: usize,
    ready: tauri::ipc::Channel<()>,
) -> Result<Vec<f64>, String> {
    blocking::blocking(move || {
        COMPLETE.store(false, Ordering::SeqCst);
        ready.send(()).map_err(|e| e.to_string())?;
        let mut times = Vec::new();
        let mut last = std::time::Instant::now();
        while times.len() < count || !COMPLETE.load(Ordering::SeqCst) {
            if times.len() >= 6000 {
                return Err("heartbeat timeout".into());
            }
            std::thread::sleep(std::time::Duration::from_millis(16));
            let (tx, rx) = std::sync::mpsc::channel();
            app.run_on_main_thread(move || {
                let _ = tx.send(std::time::Instant::now());
            })
            .map_err(|e| e.to_string())?;
            let now = rx.recv().map_err(|e| e.to_string())?;
            times.push(now.duration_since(last).as_secs_f64() * 1000.);
            last = now;
        }
        Ok(times)
    })
    .await
}

fn main() {
    let scope = scope::FsScope::new();
    scope.allow(std::path::Path::new(&root()));
    tauri::Builder::default()
        .manage(scope)
        .invoke_handler(tauri::generate_handler![
            root,
            version,
            raw_body,
            finish,
            pulse,
            stop_pulse,
            write_deck,
            lorehash::lore_tree_hashes,
            lorehash::lore_entry_hash,
            transfer::zip_dir_to_path,
            transfer::unzip_from_path,
            xlsx::xlsx_to_markdown,
            xlsx_write::xlsx_write_workbook,
            pptx::pptx_to_markdown,
            pptx::pptx_read_slides
        ])
        .setup(|app| {
            tauri::WebviewWindowBuilder::new(app, "probe", tauri::WebviewUrl::default())
                .data_directory(std::env::current_dir()?.join("profile"))
                .inner_size(960., 640.)
                .title("Architecture Probe")
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("probe failed");
}
