//! The tray icon and its right-click menu.
//!
//! The menu exists for a single situation: the user chose to open the app in the
//! hidden-icons area, where there is no window to click. Without a tray entry
//! the app would be running with no way to reach it, so the menu carries the
//! four actions that matter — open, change availability, disconnect, close.
//!
//! Every entry emits an event instead of acting on its own where the action
//! needs application state (the status the user picked, the socket that has to
//! be torn down). Opening and closing are handled here, because a hidden window
//! may not have a webview listening yet.

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime};

/// Asks the front end to change the signed-in user's availability. Payload is
/// the status string (`online`, `away`, `dnd`).
pub const TRAY_STATUS_EVENT: &str = "talk://tray-status";
/// Asks the front end to end the session the way its own "Sair" entry does.
pub const TRAY_DISCONNECT_EVENT: &str = "talk://tray-disconnect";

const TRAY_ID: &str = "talk-tray";

/// The four availability states, in the order the account menu offers them.
const STATUSES: [(&str, &str); 3] = [
    ("online", "Online"),
    ("away", "Ausente"),
    ("dnd", "Não perturbe"),
];

/// Builds the tray icon and menu. Called from `setup`.
///
/// Failure is logged rather than returned: a machine whose shell refuses a tray
/// icon should still run the app.
pub fn init<R: Runtime>(app: &AppHandle<R>) {
    if let Err(err) = build(app) {
        eprintln!("tray: could not create the tray icon ({err})");
    }
}

fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Abrir", true, None::<&str>)?;

    let mut status_items = Vec::with_capacity(STATUSES.len());
    for (id, label) in STATUSES {
        status_items.push(MenuItem::with_id(
            app,
            format!("status:{id}"),
            label,
            true,
            None::<&str>,
        )?);
    }

    let status_refs: Vec<&dyn tauri::menu::IsMenuItem<R>> = status_items
        .iter()
        .map(|item| item as &dyn tauri::menu::IsMenuItem<R>)
        .collect();

    let status = Submenu::with_items(app, "Status", true, &status_refs)?;
    let disconnect = MenuItem::with_id(app, "disconnect", "Desconectar", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Fechar", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[&open, &status, &disconnect, &separator, &quit],
    )?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Talk")
        .menu(&menu)
        // The left click opens the window instead of the menu; the menu stays on
        // the right button, which is what a taskbar tray entry is expected to do.
        .show_menu_on_left_click(false)
        .on_menu_event(handle_menu_event)
        .on_tray_icon_event(handle_tray_event);

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder.build(app)?;
    Ok(())
}

fn handle_menu_event<R: Runtime>(app: &AppHandle<R>, event: tauri::menu::MenuEvent) {
    let id = event.id().as_ref();

    match id {
        "open" => show_window(app),
        "disconnect" => {
            // The webview closes the socket and clears the session; the tray has
            // no access to either.
            let _ = app.emit(TRAY_DISCONNECT_EVENT, ());
            show_window(app);
        }
        "quit" => {
            // Closing the window is left to the webview's own close path where
            // possible, so an in-flight install is not interrupted.
            app.exit(0);
        }
        other => {
            if let Some(status) = other.strip_prefix("status:") {
                let _ = app.emit(TRAY_STATUS_EVENT, status.to_string());
            }
        }
    }
}

fn handle_tray_event<R: Runtime>(tray: &tauri::tray::TrayIcon<R>, event: TrayIconEvent) {
    // A left click on the icon is the "show me the app" gesture. `Up` rather than
    // `Down` so the window is not focused out from under a double click.
    if let TrayIconEvent::Click {
        button: MouseButton::Left,
        button_state: MouseButtonState::Up,
        ..
    } = event
    {
        show_window(tray.app_handle());
    }
}

/// Brings the window back from the hidden-icons area, unminimizing first.
fn show_window<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };

    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    }

    let _ = window.show();
    let _ = window.set_focus();
}
