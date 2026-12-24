use tauri::ipc::Invoke;

fn clamp_window_dimensions(width: f64, height: f64) -> (f64, f64) {
    let w = if width.is_finite() {
        width.clamp(360.0, 1100.0)
    } else {
        544.0
    };
    let h = if height.is_finite() {
        height.clamp(72.0, 960.0)
    } else {
        420.0
    };
    (w.ceil(), h.ceil())
}

#[tauri::command]
fn window_start_dragging(window: tauri::Window) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_minimize(window: tauri::Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_close(window: tauri::Window) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_toggle_always_on_top(window: tauri::Window) -> Result<bool, String> {
    let current = window.is_always_on_top().map_err(|e| e.to_string())?;
    let next = !current;
    window.set_always_on_top(next).map_err(|e| e.to_string())?;
    Ok(next)
}

#[tauri::command]
fn window_resize_to_content(window: tauri::Window, width: f64, height: f64) -> Result<(), String> {
    let (w, h) = clamp_window_dimensions(width, height);
    window
        .set_size(tauri::Size::Logical(tauri::LogicalSize::new(w, h)))
        .map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // First: it changes the environment, which must happen before any thread starts.
    let player = tauri_plugin_mplay3r::init_standalone();
    let window_commands: fn(Invoke) -> bool = tauri::generate_handler![
        window_start_dragging,
        window_minimize,
        window_close,
        window_toggle_always_on_top,
        window_resize_to_content
    ];

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(player)
        .invoke_handler(move |invoke| {
            if invoke.message.command().starts_with("window_") {
                window_commands(invoke)
            } else {
                tauri_plugin_mplay3r::run_command(invoke)
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running mPlay3r desktop application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_frameless_window_dimensions_safely() {
        assert_eq!(clamp_window_dimensions(543.2, 412.6), (544.0, 413.0));
        assert_eq!(clamp_window_dimensions(100.0, 10.0), (360.0, 72.0));
        assert_eq!(clamp_window_dimensions(5000.0, 5000.0), (1100.0, 960.0));
        assert_eq!(clamp_window_dimensions(f64::NAN, f64::INFINITY), (544.0, 420.0));
    }
}
