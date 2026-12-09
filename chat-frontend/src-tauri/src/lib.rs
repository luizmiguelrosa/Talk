// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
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
        .invoke_handler(tauri::generate_handler![greet, get_api_url])
        .setup(|app| {
            // The window title and the bundle identifier are the two values the
            // notification platform needs to recognise this app.
            let config = app.config();
            register_notification_identity(
                &config.identifier,
                config.product_name.as_deref().unwrap_or("Talk"),
            );
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
