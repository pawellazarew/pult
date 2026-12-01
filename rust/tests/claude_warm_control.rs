//! Opt-in installed-Claude qualification of MCP rotation. This exercises the
//! transport and actual holder with an empty private profile and OS-denied IP
//! networking. Its only user inputs are local /cost commands, never model turns.
#![cfg(target_os = "macos")]

use pult_core::worker_process::{Framing, Launch, Process};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

const SANDBOX: &str = "(version 1) (allow default) (deny network*)";
const WATCHDOG: Duration = Duration::from_secs(8);
const PYTHON: &str = "/usr/bin/python3";

async fn control(process: &mut Process, id: &str, request: Value) -> Value {
    control_after(process, id, request, None).await
}
async fn control_after(
    process: &mut Process,
    id: &str,
    request: Value,
    completed: Option<&str>,
) -> Value {
    tokio::time::timeout(WATCHDOG, async {
        process
            .send(&json!({"type":"control_request","request_id":id,"request":request}))
            .await
            .expect("control write");
        let mut reply = process
            .recv()
            .await
            .expect("control read")
            .expect("control EOF");
        if reply["type"] == "command_lifecycle"
            && reply["state"] == "completed"
            && reply["command_uuid"]
                .as_str()
                .is_some_and(|input| Some(input) == completed)
        {
            reply = process
                .recv()
                .await
                .expect("control read")
                .expect("control EOF");
        }
        assert_eq!(
            reply["type"], "control_response",
            "unexpected provider output"
        );
        let envelope = &reply["response"];
        assert_eq!(envelope["request_id"], id, "unrelated control response");
        assert_eq!(envelope["subtype"], "success", "control was rejected");
        envelope["response"].clone()
    })
    .await
    .expect("control response deadline")
}

fn servers(marker: &Path) -> Value {
    let helper = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/claude_warm_mcp.py");
    json!({"pult":{"command":PYTHON, "args":["-u",helper],
        "env":{"PULT_WARM_FIXTURE_MARKER":marker}}})
}

async fn connected(process: &mut Process, id: &str) {
    let status = control(process, id, json!({"subtype":"mcp_status"})).await;
    let registrations = status["mcpServers"].as_array().expect("MCP registrations");
    assert_eq!(registrations.len(), 1);
    let server = &registrations[0];
    assert_eq!(server["name"], "pult");
    assert_eq!(server["status"], "connected");
    assert_eq!(server["scope"], "dynamic");
}

async fn local_cost(process: &mut Process, input: &str) -> String {
    tokio::time::timeout(WATCHDOG, async {
        let prompt = pult_core::claude_launch::user_turn("/cost", input, None, &[])
            .expect("local Claude command frame");
        process.send(&prompt).await.expect("local command write");
        let mut started = false;
        let mut native = None;
        for _ in 0..128 {
            let frame = process
                .recv()
                .await
                .expect("local command read")
                .expect("local command EOF");
            if frame["type"] == "command_lifecycle" && frame["state"] == "started" {
                assert_eq!(frame["command_uuid"], input);
                started = true;
            }
            if frame["type"] == "system" && frame["subtype"] == "init" {
                native = frame["session_id"].as_str().map(str::to_owned);
            }
            if frame["type"] == "result" {
                assert!(started, "local cost was not acknowledged");
                assert_eq!(frame["user_message_uuids"], json!([input]));
                assert_eq!(
                    frame["num_turns"], 0,
                    "offline slash command opened a model turn"
                );
                assert_eq!(frame["is_error"], false);
                assert!(
                    frame["result"]
                        .as_str()
                        .is_some_and(|text| !text.is_empty())
                );
                assert_eq!(frame["session_id"].as_str(), native.as_deref());
                return native.expect("local command native identity");
            }
        }
        panic!("local command event budget exceeded");
    })
    .await
    .expect("local command deadline")
}

async fn pid_from(marker: &Path) -> i32 {
    tokio::time::timeout(WATCHDOG, async {
        loop {
            let value = std::fs::read_to_string(marker).unwrap_or_default();
            if let Ok(pid) = value.parse::<i32>()
                && pid > 1
            {
                return pid;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("MCP handshake marker deadline")
}
fn gone(pid: i32) -> bool {
    nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None) == Err(nix::errno::Errno::ESRCH)
}
async fn stopped(pid: i32) {
    tokio::time::timeout(WATCHDOG, async {
        while !gone(pid) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("detached MCP helper is still running");
}

#[tokio::test]
#[ignore = "requires PULT_REAL_CLAUDE_BIN pointing to a selected installed CLI and macOS sandbox-exec"]
async fn installed_claude_rotates_two_mcp_scopes_in_one_offline_process() {
    let cli =
        PathBuf::from(std::env::var_os("PULT_REAL_CLAUDE_BIN").expect("set PULT_REAL_CLAUDE_BIN"));
    assert!(cli.is_absolute());
    let scratch = tempfile::tempdir().unwrap();
    let scratch_path = scratch.path().canonicalize().unwrap();
    let first = scratch_path.join("first");
    let second = scratch_path.join("second");
    let sandbox_program = "/usr/bin/sandbox-exec";
    let env = BTreeMap::<OsString, OsString>::from([
        ("HOME".into(), scratch_path.as_os_str().into()),
        ("TMPDIR".into(), scratch_path.as_os_str().into()),
        ("PATH".into(), "/usr/bin:/bin:/opt/homebrew/bin".into()),
        ("LANG".into(), "en_US.UTF-8".into()),
        (
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC".into(),
            "1".into(),
        ),
    ]);
    // Fail before launching Claude if this host did not enforce the same
    // profile on a test TCP connect, even when the addressed port is closed.
    let network = tokio::time::timeout(
        WATCHDOG,
        tokio::process::Command::new(sandbox_program)
            .args([
                "-p",
                SANDBOX,
                PYTHON,
                "-c",
                "import errno,socket,sys\ntry: socket.create_connection(('127.0.0.1',9),0.2)\nexcept OSError as exc: sys.exit(0 if exc.errno in (errno.EPERM,errno.EACCES) else 2)\nelse: sys.exit(3)",
            ])
            .env_clear()
            .envs(&env)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .expect("sandbox verification deadline")
    .expect("sandbox verification launch");
    assert!(
        network.status.success(),
        "IP sandbox refused to enforce the probe policy"
    );

    let mut args = vec![OsString::from("-p"), SANDBOX.into(), cli.into_os_string()];
    args.extend(
        [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--permission-mode",
            "manual",
            "--permission-prompts",
            "host",
            "--permission-prompt-tool",
            "mcp__pult__ask",
            "--setting-sources",
            "",
            "--strict-mcp-config",
            "--mcp-config",
        ]
        .map(OsString::from),
    );
    args.push(r#"{"mcpServers":{}}"#.into());
    let mut process = Process::spawn_with_framing(
        Launch {
            holder: env!("CARGO_BIN_EXE_pult-worker-holder").into(),
            program: sandbox_program.into(),
            args,
            cwd: scratch_path,
            env,
        },
        Framing::claude(),
    )
    .await
    .expect("offline Claude launch");
    let initialized = control(&mut process, "init", json!({"subtype":"initialize"})).await;
    let claude_pid = initialized["pid"].as_i64().expect("native Claude PID") as i32;
    assert!(claude_pid > 1);
    let version = initialized["claude_code_version"]
        .as_str()
        .expect("Claude version");
    let attached = control(
        &mut process,
        "attach-first",
        json!({"subtype":"mcp_set_servers","servers":servers(&first)}),
    )
    .await;
    assert_eq!(attached, json!({"added":["pult"],"removed":[],"errors":{}}));
    let first_pid = pid_from(&first).await;
    connected(&mut process, "first-connected").await;
    assert!(!gone(first_pid));
    let first_input = "1df87950-ea17-4baf-af76-e59f975106c1";
    let native = local_cost(&mut process, first_input).await;

    let detached = control_after(
        &mut process,
        "detach-first",
        json!({"subtype":"mcp_set_servers","servers":{}}),
        Some(first_input),
    )
    .await;
    assert_eq!(detached, json!({"added":[],"removed":["pult"],"errors":{}}));
    let state = control(
        &mut process,
        "first-absent",
        json!({"subtype":"mcp_status"}),
    )
    .await;
    assert_eq!(state["mcpServers"], json!([]));
    stopped(first_pid).await;
    assert!(!gone(claude_pid), "Claude exited during the rotation");

    let replaced = control(
        &mut process,
        "attach-second",
        json!({"subtype":"mcp_set_servers","servers":servers(&second)}),
    )
    .await;
    assert_eq!(replaced, json!({"added":["pult"],"removed":[],"errors":{}}));
    connected(&mut process, "second-connected").await;
    let second_pid = pid_from(&second).await;
    assert_ne!(first_pid, second_pid);
    assert!(!gone(second_pid));
    assert!(
        !gone(claude_pid),
        "Claude exited after attaching the next scope"
    );

    assert_eq!(
        local_cost(&mut process, "23bd478b-cae1-4d69-b930-1a9da049982a").await,
        native
    );

    process.stop().await.expect("confirmed holder cleanup");
    stopped(second_pid).await;
    stopped(claude_pid).await;
    println!("offline exact dynamic MCP rotation confirmed for Claude {version}");
}
