use std::time::Duration;

#[tokio::test]
async fn first_draft_prompt_respects_revision_and_never_replays_unknown_delivery() {
    let script =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/session-compose-interop.mjs");
    let output = tokio::time::timeout(
        Duration::from_secs(60),
        tokio::process::Command::new("node")
            .arg(script)
            .arg(env!("CARGO_BIN_EXE_pultd-rust"))
            .kill_on_drop(true)
            .output(),
    )
    .await
    .expect("compose interoperability watchdog")
    .expect("could not launch Node interoperability script");
    assert!(
        output.status.success(),
        "stdout={}\nstderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}
