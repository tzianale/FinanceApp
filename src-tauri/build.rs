fn main() {
    // The pages may call only the `api` command; see capabilities/main.json.
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&["api"])),
    )
    .expect("failed to run tauri-build");
}
