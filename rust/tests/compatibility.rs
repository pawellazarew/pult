use std::time::Duration;

#[tokio::test]
async fn current_typescript_client_and_raw_wire_preserve_foundation_contracts() {
    let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/interop.mjs");
    let mut command = tokio::process::Command::new("node");
    command
        .arg(script)
        .arg(env!("CARGO_BIN_EXE_pultd-rust"))
        .kill_on_drop(true);
    let result = tokio::time::timeout(Duration::from_secs(30), command.output())
        .await
        .unwrap()
        .unwrap();
    assert!(
        result.status.success(),
        "stdout={}\nstderr={}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
    assert!(String::from_utf8_lossy(&result.stdout).contains("interop passed 18"));
}

#[tokio::test]
async fn rust_preview_is_the_daemon_started_by_the_public_cli() {
    let script =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/preview-launcher.mjs");
    let result = tokio::time::timeout(
        Duration::from_secs(65),
        tokio::process::Command::new("node")
            .arg(script)
            .arg(env!("CARGO_BIN_EXE_pultd-rust"))
            .kill_on_drop(true)
            .output(),
    )
    .await
    .expect("Rust preview CLI verification exceeded its deadline")
    .expect("could not run the Rust preview verification");
    assert!(
        result.status.success(),
        "stdout={}\nstderr={}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
}
