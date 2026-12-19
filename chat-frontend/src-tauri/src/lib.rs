// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
mod platform;
mod tray;

use tauri::Manager;

#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

/// Reads the backend address from the process environment.
///
/// The webview cannot see the environment the app was launched from, so the
/// lookup happens here. An unset or blank variable resolves to `None` and the
/// client falls back to the address it persists itself.
#[tauri::command]
fn get_api_url() -> Option<String> {
    std::env::var("TALKING_API_URL")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// Hides the window instead of exiting, and says so, so the front end can decide
/// whether the tray icon is the only remaining way back.
///
/// Closing to the tray is what the "open in the hidden-icons area" startup choice
/// implies: a user who asked for no taskbar button would otherwise lose the app
/// on the first close.
#[tauri::command]
fn hide_to_tray(window: tauri::Window) -> Result<(), String> {
    window.hide().map_err(|err| err.to_string())
}

/// Shows or hides the taskbar button for this window.
///
/// The "open in the hidden-icons area" choice is a window property, not an
/// autostart one: the OS startup entry says *when* the app runs, this says *how*
/// it presents itself while running. `skip_taskbar` is the Win32 equivalent of
/// giving the process no taskbar button, which is what leaves the tray icon as
/// the only way to reach it.
#[tauri::command]
fn set_tray_mode(window: tauri::Window, tray_only: bool) -> Result<(), String> {
    window
        .set_skip_taskbar(tray_only)
        .map_err(|err| err.to_string())
}

/// Registers this executable as a notification sender on Windows.
///
/// A toast is addressed to an AppUserModelID, and Windows silently drops one
/// whose id it does not recognise. The notification plugin only attaches the id
/// when the executable is not sitting in `target/debug` or `target/release`,
/// which is why the installed build shows toasts while a portable exe copied
/// elsewhere does not. Writing the registration key under HKCU gives the process
/// an identity either way, and it is keyed by the same identifier the bundle
/// declares, so the installed build and the portable build share one entry.
///
/// Failure is not fatal: notifications are a convenience, and a machine that
/// refuses the write should still start.
#[cfg(windows)]
fn register_notification_identity(identifier: &str, product_name: &str) {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };

    // The notification platform looks the id up under this key.
    let key_path = HSTRING::from(format!(r"Software\Classes\AppUserModelId\{identifier}"));
    let mut key = HKEY::default();

    // SAFETY: every pointer handed to the registry API points at a live local
    // that outlives the call, and the returned key is closed on both paths below.
    unsafe {
        let created = RegCreateKeyExW(
            HKEY_CURRENT_USER,
            &key_path,
            None,
            PCWSTR::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_WRITE,
            None,
            &mut key,
            None,
        );

        if created.is_err() {
            eprintln!("notifications: could not register the app identity ({created:?})");
            return;
        }

        // `DisplayName` is what the notification header shows when the app has no
        // Start Menu shortcut to take the name from.
        for (name, value) in [("DisplayName", product_name), ("IconUri", "")] {
            let name = HSTRING::from(name);
            let wide: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
            let bytes = std::slice::from_raw_parts(wide.as_ptr() as *const u8, wide.len() * 2);

            let written = RegSetValueExW(key, &name, None, REG_SZ, Some(bytes));
            if written.is_err() {
                eprintln!("notifications: could not write {name:?} ({written:?})");
            }
        }

        let _ = RegCloseKey(key);
    }
}

#[cfg(not(windows))]
fn register_notification_identity(_identifier: &str, _product_name: &str) {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        // The updater and the relaunch it needs once an update is installed.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // `MacosLauncher::LaunchAgent` is the only backend macOS offers; the
        // Windows backend is the Run key and needs no argument.
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .invoke_handler(tauri::generate_handler![
            greet,
            get_api_url,
            hide_to_tray,
            set_tray_mode,
            platform::get_idle_seconds
        ])
        .setup(|app| {
            // The window title and the bundle identifier are the two values the
            // notification platform needs to recognise this app.
            let config = app.config();
            register_notification_identity(
                &config.identifier,
                config.product_name.as_deref().unwrap_or("Talk"),
            );

            let handle = app.handle().clone();

            // The tray has to exist before the window can be hidden, since it is
            // then the only way back.
            tray::init(&handle);

            // The OS signals need the window, so they are installed after it is
            // created. `setup` runs on the main thread with the window live.
            platform::init(&handle);

            // A window closed to the tray would otherwise be gone for good on the
            // next launch, so the app keeps running while the window is hidden
            // and exits through the tray's own "Fechar" entry.
            if let Some(window) = app.get_webview_window("main") {
                let window_handle = handle.clone();
                window.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        // Only when the tray icon is actually there to return
                        // from; otherwise closing must really close.
                        if window_handle.tray_by_id("talk-tray").is_some() {
                            api.prevent_close();
                            let _ = window_handle.get_webview_window("main").map(|w| w.hide());
                        }
                    }
                });
            }

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
