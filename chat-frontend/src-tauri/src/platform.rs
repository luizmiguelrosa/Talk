//! Windows-only asks the webview cannot answer itself.
//!
//! Three signals live here, all of them OS-level on purpose:
//!
//! - **Idle time.** `GetLastInputInfo` reports the last keyboard or mouse input
//!   *anywhere on the machine*, not just in this window. The webview's own
//!   `keydown`/`mousemove` listeners only fire while the app has focus, which is
//!   why the previous detector reported a user as away while they were working
//!   in another application.
//! - **Session lock.** `WTSRegisterSessionNotification` makes the session post
//!   `WM_WTSSESSION_CHANGE` to a window, which is the only reliable lock signal:
//!   a locked screen also reports the document as hidden, but so does a window
//!   that is merely minimized, and those two must not read the same.
//! - **Resize edges.** `WM_ENTERSIZEMOVE`/`WM_EXITSIZEMOVE` bracket a window
//!   drag, so the UI can drop its expensive styles for exactly the duration of
//!   the drag instead of guessing from resize events.
//!
//! Everything is funnelled through one window subclass, because subclasses are
//! per-window and the app has exactly one.

#[cfg(windows)]
use std::sync::OnceLock;

use tauri::{AppHandle, Emitter, Manager};

/// Emitted when a window drag begins, so the UI can enter its cheap resize mode.
pub const RESIZE_START_EVENT: &str = "talk://resize-start";
/// Emitted when a window drag ends, so the UI can restore its normal styles.
pub const RESIZE_END_EVENT: &str = "talk://resize-end";
/// Emitted with `true` when the session locks and `false` when it unlocks.
pub const SESSION_LOCK_EVENT: &str = "talk://session-lock";

/// The subclass id. Any non-zero value works as long as it is unique per window.
#[cfg(windows)]
const SUBCLASS_ID: usize = 0x7A_1C;

/// The subclass callback is a bare `extern "system"` function with no closure to
/// capture, so the handle it emits through is kept here. It is written once, in
/// `init`, before any window message can reach the callback.
#[cfg(windows)]
static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

/// How long the user has gone without touching the keyboard or mouse, in
/// seconds, measured across the whole computer.
///
/// Returns `None` when the platform has no answer — off Windows, or when the
/// call fails — so the caller can keep its own fallback instead of reading a
/// fabricated `0`.
#[tauri::command]
pub fn get_idle_seconds() -> Option<u64> {
    platform::idle_seconds()
}

/// Registers the session watcher and installs the window subclass.
///
/// Called from `setup`, once the window exists. A failure is logged and not
/// fatal: the app still works without the OS signals, it simply falls back to
/// the in-window activity clock.
pub fn init(app: &AppHandle) {
    #[cfg(windows)]
    {
        let _ = APP_HANDLE.set(app.clone());

        let Some(window) = app.get_webview_window("main") else {
            eprintln!("shell: the main window is missing, OS signals are unavailable");
            return;
        };

        let hwnd = match window.hwnd() {
            Ok(hwnd) => hwnd,
            Err(err) => {
                eprintln!("shell: could not read the window handle ({err})");
                return;
            }
        };

        install_subclass(hwnd.0 as isize);
    }

    #[cfg(not(windows))]
    {
        let _ = app;
    }
}

#[cfg(windows)]
fn install_subclass(hwnd_raw: isize) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::RemoteDesktop::{
        WTSRegisterSessionNotification, NOTIFY_FOR_THIS_SESSION,
    };
    use windows::Win32::UI::Shell::{SetWindowSubclass, SUBCLASSPROC};

    let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);

    // SAFETY: `hwnd` came from the live main window, the callback matches the
    // signature `SUBCLASSPROC` declares, and both live as long as the process.
    unsafe {
        let subclass: SUBCLASSPROC = Some(window_subclass);
        if !SetWindowSubclass(hwnd, subclass, SUBCLASS_ID, 0).as_bool() {
            eprintln!("shell: could not install the window subclass");
        }

        if let Err(err) = WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION) {
            eprintln!("shell: could not watch the session for lock events ({err})");
        }
    }
}

#[cfg(windows)]
unsafe extern "system" fn window_subclass(
    hwnd: windows::Win32::Foundation::HWND,
    umsg: u32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
    _uid_subclass: usize,
    _ref_data: usize,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::UI::Shell::DefSubclassProc;
    // The WTS_SESSION_* codes arrive in `wParam` and are declared alongside the
    // message that carries them, not in the RemoteDesktop module that registers
    // the notification.
    use windows::Win32::UI::WindowsAndMessaging::{
        WM_ENTERSIZEMOVE, WM_EXITSIZEMOVE, WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK,
        WTS_SESSION_UNLOCK,
    };

    match umsg {
        WM_ENTERSIZEMOVE => emit(RESIZE_START_EVENT, ()),
        WM_EXITSIZEMOVE => emit(RESIZE_END_EVENT, ()),
        WM_WTSSESSION_CHANGE => match wparam.0 as u32 {
            WTS_SESSION_LOCK => emit(SESSION_LOCK_EVENT, true),
            WTS_SESSION_UNLOCK => emit(SESSION_LOCK_EVENT, false),
            _ => {}
        },
        _ => {}
    }

    // SAFETY: forwarding every message to the previous procedure is what a
    // subclass must do, and these are the arguments this callback received.
    unsafe { DefSubclassProc(hwnd, umsg, wparam, lparam) }
}

#[cfg(windows)]
fn emit<T: serde::Serialize + Clone>(event: &str, payload: T) {
    let Some(app) = APP_HANDLE.get() else {
        return;
    };

    if let Err(err) = app.emit(event, payload) {
        eprintln!("shell: could not emit {event} ({err})");
    }
}

#[cfg(windows)]
mod platform {
    use windows::Win32::System::SystemInformation::GetTickCount64;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};

    pub fn idle_seconds() -> Option<u64> {
        let mut info = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };

        // SAFETY: `info` is a live local with `cbSize` set to its own size, which
        // is the contract `GetLastInputInfo` documents.
        let ok = unsafe { GetLastInputInfo(&mut info) };
        if !ok.as_bool() {
            return None;
        }

        // `dwTime` is the low 32 bits of the same tick clock, and both wrap
        // together every ~49 days, so the subtraction stays correct across the
        // boundary as long as it happens in 32-bit space.
        let now = (unsafe { GetTickCount64() }) as u32;
        let idle_ms = now.wrapping_sub(info.dwTime);

        Some(u64::from(idle_ms) / 1000)
    }
}

#[cfg(not(windows))]
mod platform {
    pub fn idle_seconds() -> Option<u64> {
        None
    }
}
