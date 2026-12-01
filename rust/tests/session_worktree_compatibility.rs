use std::time::Duration;

#[tokio::test]
async fn request_id_worktree_keeps_exact_git_commit_and_recovers_through_daemon_restart() {
    let script =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/session-worktree-interop.mjs");
    let output = tokio::time::timeout(
        Duration::from_secs(60),
        tokio::process::Command::new("node")
            .arg(script)
            .arg(env!("CARGO_BIN_EXE_pultd-rust"))
            .kill_on_drop(true)
            .output(),
    )
    .await
    .expect("worktree integration watchdog")
    .expect("worktree integration test launch");
    assert!(
        output.status.success(),
        "stdout={}\nstderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("recovers after restart"));
}
