use std::time::Duration;

#[tokio::test]
async fn folder_preflight_matches_node_and_guards_registration_without_native_dispatch() {
    let script =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/session-folder-interop.mjs");
    let output = tokio::time::timeout(
        Duration::from_secs(30),
        tokio::process::Command::new("node")
            .arg(script)
            .arg(env!("CARGO_BIN_EXE_pultd-rust"))
            .kill_on_drop(true)
            .output(),
    )
    .await
    .expect("folder preflight interoperability watchdog")
    .expect("could not launch Node interoperability script");
    assert!(
        output.status.success(),
        "stdout={}\nstderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}
