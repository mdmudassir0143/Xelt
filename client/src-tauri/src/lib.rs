mod api_health;
mod callback;
mod vpn;

use tokio::sync::Mutex;
use tauri::{
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, PhysicalPosition,
};

use vpn::{ConnectedInfo, PaidSessionRegistration, VpnManager, VpnStateEvent, VpnStatus};

struct AppState {
    vpn: Mutex<VpnManager>,
}

#[tauri::command]
async fn connect_paid(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    registration: PaidSessionRegistration,
    server_ip: Option<String>,
    wallet_address: Option<String>,
) -> Result<ConnectedInfo, String> {
    let _ = app.emit(
        "vpn-state",
        &VpnStateEvent {
            status: VpnStatus::Connecting,
            assigned_ip: None,
            error: None,
        },
    );

    let result = state
        .vpn
        .lock()
        .await
        .connect_paid(app.clone(), registration, server_ip, wallet_address)
        .await;

    match &result {
        Ok(info) => {
            let _ = app.emit(
                "vpn-state",
                &VpnStateEvent {
                    status: VpnStatus::Connected,
                    assigned_ip: Some(info.assigned_ip.clone()),
                    error: None,
                },
            );
        }
        Err(e) => {
            let _ = app.emit(
                "vpn-state",
                &VpnStateEvent {
                    status: VpnStatus::Error,
                    assigned_ip: None,
                    error: Some(e.clone()),
                },
            );
        }
    }

    result
}

#[tauri::command]
async fn disconnect(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let _ = app.emit(
        "vpn-state",
        &VpnStateEvent {
            status: VpnStatus::Disconnecting,
            assigned_ip: None,
            error: None,
        },
    );

    let result = state.vpn.lock().await.disconnect();

    let _ = app.emit(
        "vpn-state",
        &VpnStateEvent {
            status: VpnStatus::Disconnected,
            assigned_ip: None,
            error: result.as_ref().err().cloned(),
        },
    );

    result
}

#[tauri::command]
fn check_sudo() -> bool {
    vpn::check_sudo_available()
}

#[tauri::command]
async fn get_status(state: tauri::State<'_, AppState>) -> Result<VpnStatus, String> {
    Ok(state.vpn.lock().await.status())
}

#[tauri::command]
fn get_pubkey() -> Result<String, String> {
    vpn::get_pubkey_b64()
}

/// Read the persisted Casper payment key (PEM), or None if not created yet.
#[tauri::command]
fn casper_key_read() -> Result<Option<String>, String> {
    vpn::read_casper_key_pem()
}

/// Persist the Casper payment key (PEM) generated in the webview.
#[tauri::command]
fn casper_key_write(pem: String) -> Result<(), String> {
    vpn::write_casper_key_pem(&pem)
}

/// Open a URL in the system browser. Restricted to the Casper testnet explorer and
/// the app's own local pages (the receipt page) so the webview can't be tricked
/// into opening arbitrary external URLs.
#[tauri::command]
#[allow(deprecated)] // shell().open matches open_payment_browser; opener plugin is the newer API.
async fn open_external(app: tauri::AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_shell::ShellExt;
    let allowed = url.starts_with("https://testnet.cspr.live/")
        || url.starts_with("http://localhost:")
        || url.starts_with("http://127.0.0.1:");
    if !allowed {
        return Err("refused: only testnet.cspr.live or local app URLs are allowed".into());
    }
    app.shell().open(&url, None).map_err(|e| e.to_string())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_localhost::Builder::new(1421).build())
        .plugin(tauri_plugin_shell::init())
        .manage(AppState {
            vpn: Mutex::new(VpnManager::new()),
        })
        .setup(move |app| {
            let tray_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))
                .expect("failed to load tray icon");
            let _tray = TrayIconBuilder::new()
                .tooltip("Xelt")
                .icon(tray_icon)
                .icon_as_template(true)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        position,
                        ..
                    } = event
                    {
                        toggle_window(tray.app_handle(), position);
                    }
                })
                .build(app)?;

            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.set_focus();
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            connect_paid,
            disconnect,
            get_status,
            get_pubkey,
            casper_key_read,
            casper_key_write,
            open_external,
            check_sudo,
            api_health::get_x402_api_base,
            api_health::fetch_server_health,
            callback::open_payment_browser,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Xelt");
}

fn toggle_window(app: &tauri::AppHandle, tray_pos: PhysicalPosition<f64>) {
    if let Some(win) = app.get_webview_window("main") {
        if win.is_visible().unwrap_or(false) {
            let _ = win.hide();
        } else {
            position_below_tray(&win, tray_pos);
            let _ = win.show();
            let _ = win.set_focus();
        }
    }
}

fn position_below_tray(win: &tauri::WebviewWindow, tray_pos: PhysicalPosition<f64>) {
    let scale = win
        .current_monitor()
        .ok()
        .flatten()
        .map(|m| m.scale_factor())
        .unwrap_or(1.0);

    let win_size = win.outer_size().unwrap_or(tauri::PhysicalSize {
        width: 300,
        height: 420,
    });

    let margin = (8.0 * scale) as i32;
    let x = (tray_pos.x as i32) - (win_size.width as i32 / 2);
    let y = (tray_pos.y as i32) + margin;

    let _ = win.set_position(tauri::PhysicalPosition { x, y });
}
