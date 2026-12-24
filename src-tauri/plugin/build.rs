fn main() {
    // No list of commands: the permissions are written by hand, in `permissions/default.toml`.
    tauri_plugin::Builder::new(&[]).build()
}
