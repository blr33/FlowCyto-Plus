use std::path::Path;

const REQUIRED_ICONS: &[&str] = &[
    "icons/32x32.png",
    "icons/128x128.png",
    "icons/128x128@2x.png",
    "icons/icon.icns",
    "icons/icon.ico",
];

fn main() {
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=capabilities");
    println!("cargo:rerun-if-changed=icons");
    for icon in REQUIRED_ICONS {
        println!("cargo:rerun-if-changed={icon}");
    }

    let icons_ready = REQUIRED_ICONS.iter().all(|rel| Path::new(rel).exists());

    // In release or custom-protocol builds, always run tauri_build::build() so missing
    // bundle assets fail loudly. During early debug/test runs before the branding assets
    // are generated, skip tauri_build::build() cleanly so unit tests remain runnable.
    let force_tauri_build = std::env::var("PROFILE").as_deref() == Ok("release")
        || std::env::var("CARGO_FEATURE_CUSTOM_PROTOCOL").is_ok();

    if icons_ready || force_tauri_build {
        tauri_build::build();
        println!("cargo:rustc-cfg=has_tauri_context");
    } else {
        println!(
            "cargo:warning=FlowCyto bundle icons not yet present in icons/; skipping tauri_build::build() for debug/test build."
        );
    }
}
