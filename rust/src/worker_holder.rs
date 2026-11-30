#![forbid(unsafe_code)]
//! Internal process-group owner. This binary is never an RPC command dispatcher.
use anyhow::{Context, Result, ensure};
use nix::sys::signal::{Signal, killpg};
use nix::unistd::{Pid, getppid};
use rustix::process::{WaitId, WaitIdOptions, waitid};
use std::io::{Read, Write};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::task::Poll;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

#[tokio::main(flavor = "current_thread")]
async fn main() {
    pult_core::panic_guard::install();
    // Arguments, spawn failures and provider stderr may contain private data.
    // No arbitrary diagnostics enter the protocol/stderr; failures may emit
    // only a fixed phase/errno hint, never private data or cleanup authority.
    let code = match run().await {
        Ok(code) => code,
        Err(error) => {
            emit_failure_observation(&error);
            125
        }
    };
    std::process::exit(code);
}

fn failure_observation(error: &anyhow::Error) -> String {
    // Compare only our fixed labels. Never expose Display, provider stderr,
    // argv or paths. Most-specific causes precede their cleanup contexts.
    let labels: Vec<_> = error.chain().map(ToString::to_string).collect();
    let phase = [
        ("process snapshot deadline", "snapshot_deadline"),
        ("process snapshot unavailable", "snapshot_spawn"),
        ("process snapshot stdout missing", "snapshot_pipe"),
        ("process snapshot exceeds budget", "snapshot_budget"),
        ("process snapshot failed", "snapshot_exit"),
        ("invalid process snapshot", "snapshot_parse"),
        ("ambiguous process snapshot", "snapshot_parse"),
        ("invalid process pid", "snapshot_parse"),
        ("invalid process group", "snapshot_parse"),
        ("process id overflow", "snapshot_parse"),
        ("duplicate process snapshot pid", "snapshot_parse"),
        ("invalid process status", "snapshot_parse"),
        ("owned zombie leader missing", "zombie_leader_missing"),
        ("group member still executing", "group_member_running"),
        (
            "process group membership changed during proof",
            "zombie_membership_changed",
        ),
        ("leader still executing", "leader_running"),
        ("leader waitability deadline", "waitability_deadline"),
        ("group TERM failed", "group_term"),
        ("group KILL failed", "group_kill"),
        ("leader reap failed", "leader_reap"),
        ("provider output drain unconfirmed", "output_drain"),
        ("provider output forwarding failed", "output_forwarding"),
    ]
    .into_iter()
    .find_map(|(label, phase)| labels.iter().any(|value| value == label).then_some(phase))
    .unwrap_or("other");
    let errno = error
        .downcast_ref::<std::io::Error>()
        .and_then(std::io::Error::raw_os_error)
        .or_else(|| error.downcast_ref::<nix::errno::Errno>().map(|e| *e as i32))
        .map_or_else(|| "none".to_owned(), |value| value.to_string());
    format!("PULT_HOLDER_DIAG phase={phase} errno={errno}\n")
}

fn emit_failure_observation(error: &anyhow::Error) {
    use std::os::fd::AsFd;
    // The forwarder can hold Rust's stderr lock while blocked. Duplicate only
    // fd2; never mutate its shared flags or take any stdio lock for this hint.
    let Ok(descriptor) = std::io::stderr().as_fd().try_clone_to_owned() else {
        return;
    };
    let line = failure_observation(error);
    if line.len() > 128 {
        return;
    }
    let (done, observed) = std::sync::mpsc::sync_channel(1);
    let launched = std::thread::Builder::new()
        .name("pult-failure-observer".into())
        .spawn(move || {
            let mut file = std::fs::File::from(descriptor);
            let _ = file.write_all(line.as_bytes());
            let _ = done.send(());
        });
    if launched.is_ok() {
        // Best effort only: even a full fd2 cannot postpone exit125 forever.
        // No owned provider/process work is delegated to this detached writer.
        let _ = observed.recv_timeout(Duration::from_millis(20));
    }
}

#[cfg(test)]
mod failure_observation_tests {
    use super::failure_observation;

    #[test]
    fn specific_snapshot_cause_precedes_group_context_without_reflection() {
        let error = anyhow::anyhow!("process snapshot deadline").context("group TERM failed");
        assert_eq!(
            failure_observation(&error),
            "PULT_HOLDER_DIAG phase=snapshot_deadline errno=none\n"
        );
        let error = anyhow::Error::new(std::io::Error::from_raw_os_error(13))
            .context("process snapshot unavailable")
            .context("group KILL failed");
        assert_eq!(
            failure_observation(&error),
            "PULT_HOLDER_DIAG phase=snapshot_spawn errno=13\n"
        );
        let error = anyhow::anyhow!("PRIVATE_PROVIDER_ARGUMENT_OR_ERROR");
        assert_eq!(
            failure_observation(&error),
            "PULT_HOLDER_DIAG phase=other errno=none\n"
        );
    }
}

/// Keep the leader unreaped until the last group signal has been sent. Reaping
/// it early could release its PID for an unrelated new process group.
struct Group {
    child: Child,
    id: Pid,
    reaped: bool,
}
impl Group {
    fn exited_without_reaping(&self) -> Result<bool> {
        let id = rustix::process::Pid::from_raw(self.id.as_raw()).context("invalid child pid")?;
        // nix 0.30 exposes waitid only on some platforms, not Apple. rustix has
        // this safe POSIX wrapper on both supported Linux and macOS targets.
        match waitid(
            WaitId::Pid(id),
            WaitIdOptions::EXITED | WaitIdOptions::NOWAIT | WaitIdOptions::NOHANG,
        ) {
            Ok(status) => Ok(status.is_some()),
            Err(rustix::io::Errno::INTR) => Ok(false),
            Err(error) => Err(anyhow::Error::new(error).context("peek status failed")),
        }
    }
    async fn signal(&self, signal: Signal) -> Result<()> {
        self.observed_signal(
            killpg(self.id, signal),
            #[cfg(test)]
            None,
        )
        .await
    }
    async fn observed_signal(
        &self,
        observation: std::result::Result<(), nix::errno::Errno>,
        #[cfg(test)] _after_pending: Option<&(dyn Fn() + Sync)>,
    ) -> Result<()> {
        match observation {
            Ok(()) | Err(nix::errno::Errno::ESRCH) => Ok(()),
            // Darwin returns EPERM even for our own all-zombie group. Do not
            // confuse that with permission denial against executing members.
            #[cfg(target_os = "macos")]
            Err(nix::errno::Errno::EPERM) => {
                confirm_zombie_group(
                    self,
                    #[cfg(test)]
                    _after_pending,
                )
                .await
            }
            Err(error) => Err(error.into()),
        }
    }
    async fn cleanup(&mut self) -> Result<ExitStatus> {
        self.signal(Signal::SIGTERM)
            .await
            .context("group TERM failed")?;
        // Do not try_wait during the grace period: even an exited leader must
        // retain its PID until after SIGKILL finishes addressing its group.
        tokio::time::sleep(Duration::from_millis(200)).await;
        self.signal(Signal::SIGKILL)
            .await
            .context("group KILL failed")?;
        let status = self.child.wait().context("leader reap failed")?;
        self.reaped = true;
        reap_adopted().await?;
        Ok(status)
    }
}
impl Drop for Group {
    fn drop(&mut self) {
        if !self.reaped {
            // All fallible startup/forwarding paths still own this same leader.
            // Never signal a group after wait() has released that ownership.
            let _ = killpg(self.id, Signal::SIGKILL);
            let _ = self.child.wait();
        }
    }
}

#[cfg(target_os = "linux")]
async fn reap_adopted() -> Result<()> {
    use nix::sys::wait::{WaitPidFlag, WaitStatus, waitpid};
    let deadline = Instant::now() + Duration::from_secs(1);
    loop {
        match waitpid(Pid::from_raw(-1), Some(WaitPidFlag::WNOHANG)) {
            Ok(WaitStatus::StillAlive) if Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Ok(WaitStatus::StillAlive) => anyhow::bail!("adopted child cleanup unconfirmed"),
            Err(nix::errno::Errno::ECHILD) => return Ok(()),
            Err(nix::errno::Errno::EINTR) => (),
            Ok(_) => (),
            Err(error) => return Err(error.into()),
        }
    }
}
#[cfg(not(target_os = "linux"))]
async fn reap_adopted() -> Result<()> {
    // On macOS orphaned descendants belong to launchd. A briefly retained
    // zombie cannot execute. Detached setsid descendants are outside this group.
    Ok(())
}

#[cfg(target_os = "macos")]
fn zombie_members(bytes: &[u8], leader: i32) -> Result<std::collections::BTreeSet<u32>> {
    use std::collections::BTreeSet;
    let output = std::str::from_utf8(bytes).context("invalid process snapshot")?;
    let mut pids = BTreeSet::new();
    let mut members = BTreeSet::new();
    for line in output.lines().filter(|line| !line.trim().is_empty()) {
        let fields: Vec<_> = line.split_whitespace().collect();
        ensure!(fields.len() == 3, "ambiguous process snapshot");
        let pid: u32 = fields[0].parse().context("invalid process pid")?;
        let group: u32 = fields[1].parse().context("invalid process group")?;
        ensure!(
            pid <= i32::MAX as u32 && group <= i32::MAX as u32,
            "process id overflow"
        );
        ensure!(pids.insert(pid), "duplicate process snapshot pid");
        let status = fields[2];
        ensure!(
            !status.is_empty() && status.bytes().all(|b| b.is_ascii_graphic()),
            "invalid process status"
        );
        if group == leader as u32 {
            ensure!(
                pid > 0 && status.starts_with('Z'),
                "group member still executing"
            );
            members.insert(pid);
        }
    }
    ensure!(
        members.contains(&(leader as u32)),
        "owned zombie leader missing"
    );
    Ok(members)
}

#[cfg(target_os = "macos")]
async fn process_snapshot(leader: i32, deadline: tokio::time::Instant) -> Result<Vec<u8>> {
    use tokio::io::AsyncReadExt;
    const MAX_SNAPSHOT: u64 = 2 * 1024 * 1024;
    // Darwin ps uses the kernel's process-group query for one -g selector.
    // Include members without a terminal, including the unreaped leader.
    let mut child = tokio::process::Command::new("/bin/ps")
        .args(["-xg", &leader.to_string(), "-o", "pid=,pgid=,stat="])
        .env_clear()
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("process snapshot unavailable")?;
    let result = tokio::time::timeout_at(deadline, async {
        let output = child
            .stdout
            .take()
            .context("process snapshot stdout missing")?;
        let mut bytes = Vec::new();
        output
            .take(MAX_SNAPSHOT + 1)
            .read_to_end(&mut bytes)
            .await?;
        ensure!(
            bytes.len() as u64 <= MAX_SNAPSHOT,
            "process snapshot exceeds budget"
        );
        ensure!(child.wait().await?.success(), "process snapshot failed");
        Ok(bytes)
    })
    .await;
    match result {
        Ok(Ok(bytes)) => Ok(bytes),
        result => {
            // Only this trusted ps child is affected. Never leave a timed-out
            // inspection executable behind or turn inspection failure into ack.
            let _ = child.start_kill();
            let _ = child.wait().await;
            match result {
                Ok(Err(error)) => Err(error),
                Err(_) => anyhow::bail!("process snapshot deadline"),
                Ok(Ok(_)) => unreachable!(),
            }
        }
    }
}

#[cfg(target_os = "macos")]
async fn confirm_zombie_group(
    group: &Group,
    #[cfg(test)] after_pending: Option<&(dyn Fn() + Sync)>,
) -> Result<()> {
    // Darwin can report EPERM before the same unreaped child is waitable.
    // Waitability and BOTH snapshots share the existing one-second budget.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
    loop {
        ensure!(
            tokio::time::Instant::now() < deadline,
            "leader waitability deadline"
        );
        if group.exited_without_reaping()? {
            break;
        }
        #[cfg(test)]
        if let Some(release) = after_pending {
            release();
        }
        tokio::time::sleep_until(
            (tokio::time::Instant::now() + Duration::from_millis(5)).min(deadline),
        )
        .await;
    }
    let leader = group.id.as_raw();
    confirm_zombie_group_with_snapshot(leader, deadline, |until| process_snapshot(leader, until))
        .await
}

#[cfg(target_os = "macos")]
async fn confirm_zombie_group_with_snapshot<F, Fut>(
    leader: i32,
    deadline: tokio::time::Instant,
    mut snapshot: F,
) -> Result<()>
where
    F: FnMut(tokio::time::Instant) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<u8>>>,
{
    // Two identical zombie-only sets exclude a fork crossing a single process
    // enumeration. The unreaped leader retains the PGID throughout both reads.
    let first = zombie_members(&snapshot(deadline).await?, leader)?;
    let second = zombie_members(&snapshot(deadline).await?, leader)?;
    ensure!(
        first == second,
        "process group membership changed during proof"
    );
    Ok(())
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RunEnd {
    Natural,
    Term,
    Interrupt,
    OwnerGone,
    DrainTimeout,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum StopNotice {
    Term,
    Interrupt,
    OwnerGone,
}
fn notice_from_polls(
    owner_alive: bool,
    term: Poll<Option<()>>,
    interrupt: Poll<Option<()>>,
) -> Option<StopNotice> {
    if !owner_alive {
        Some(StopNotice::OwnerGone)
    } else if matches!(term, Poll::Ready(Some(()))) {
        Some(StopNotice::Term)
    } else if matches!(interrupt, Poll::Ready(Some(()))) {
        Some(StopNotice::Interrupt)
    } else {
        // Closed/unknown signal sources cannot manufacture a stop request.
        None
    }
}
async fn pending_stop(
    parent: i32,
    term: &mut tokio::signal::unix::Signal,
    interrupt: &mut tokio::signal::unix::Signal,
) -> Option<StopNotice> {
    std::future::poll_fn(|cx| {
        Poll::Ready(notice_from_polls(
            getppid().as_raw() == parent,
            term.poll_recv(cx),
            interrupt.poll_recv(cx),
        ))
    })
    .await
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum FinishPolicy {
    NativeStatus,
    Cancelled,
}
// Actual run calls this only AFTER known Group.cleanup. An explicit stop
// remains cancellation even if the leader exited before its output drained.
fn finish_policy(
    natural: bool,
    drained: bool,
    readers_ok: bool,
    reason: RunEnd,
    pending: Option<StopNotice>,
) -> Result<FinishPolicy> {
    // A clean natural result remains the real native status, including7,
    // even when the owner requested stop while mandatory cleanup was running.
    if natural && drained && readers_ok {
        return Ok(FinishPolicy::NativeStatus);
    }
    if matches!(reason, RunEnd::Term | RunEnd::Interrupt | RunEnd::OwnerGone) || pending.is_some() {
        return Ok(FinishPolicy::Cancelled);
    }
    if natural {
        ensure!(drained, "provider output drain unconfirmed");
        ensure!(readers_ok, "provider output forwarding failed");
        Ok(FinishPolicy::NativeStatus)
    } else {
        Ok(FinishPolicy::Cancelled)
    }
}

fn joined(worker: JoinHandle<std::io::Result<u64>>) -> Result<()> {
    worker
        .join()
        .map_err(|_| anyhow::anyhow!("forwarding failed"))??;
    Ok(())
}

async fn run() -> Result<i32> {
    let mut args = std::env::args_os().skip(1);
    let parent: i32 = args
        .next()
        .context("missing owner")?
        .to_str()
        .context("invalid owner")?
        .parse()?;
    ensure!(parent > 0, "invalid owner");
    let program = args.next().context("missing provider")?;
    // Install TERM handling before a provider can exist. A TERM before this
    // handler is installed cannot leave a provider behind.
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
    ensure!(
        getppid().as_raw() == parent,
        "owner unavailable before launch"
    );
    #[cfg(target_os = "linux")]
    nix::sys::prctl::set_child_subreaper(true)?;
    let child = Command::new(program)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .spawn()
        .context("provider launch failed")?;
    let mut group = Group {
        id: Pid::from_raw(child.id() as i32),
        child,
        reaped: false,
    };
    ensure!(
        getppid().as_raw() == parent,
        "owner unavailable after launch"
    );
    let mut input = group.child.stdin.take().context("provider stdin missing")?;
    let mut output = group
        .child
        .stdout
        .take()
        .context("provider stdout missing")?;
    let mut errors = group
        .child
        .stderr
        .take()
        .context("provider stderr missing")?;
    let ready = serde_json::json!({"holder_ready":true,"providerPid":group.child.id()});
    writeln!(std::io::stdout().lock(), "{ready}")?;
    std::thread::spawn(move || {
        let mut bytes = [0; 8192];
        let mut stdin = std::io::stdin().lock();
        while let Ok(count) = stdin.read(&mut bytes) {
            if count == 0 || input.write_all(&bytes[..count]).is_err() {
                break;
            }
        }
    });
    let stdout =
        std::thread::spawn(move || std::io::copy(&mut output, &mut std::io::stdout().lock()));
    let stderr =
        std::thread::spawn(move || std::io::copy(&mut errors, &mut std::io::stderr().lock()));
    let mut natural = false;
    let mut drained = false;
    let reason = loop {
        if getppid().as_raw() != parent {
            break RunEnd::OwnerGone;
        }
        if group.exited_without_reaping()? {
            natural = true;
            let deadline = Instant::now() + Duration::from_secs(1);
            let reason = loop {
                if stdout.is_finished() && stderr.is_finished() {
                    drained = true;
                    break RunEnd::Natural;
                }
                if getppid().as_raw() != parent {
                    break RunEnd::OwnerGone;
                }
                if Instant::now() >= deadline {
                    break RunEnd::DrainTimeout;
                }
                tokio::select! {
                    _ = term.recv() => break RunEnd::Term,
                    _ = interrupt.recv() => break RunEnd::Interrupt,
                    _ = tokio::time::sleep(Duration::from_millis(5)) => (),
                }
            };
            break reason;
        }
        // Pipe EOF alone is not an exit observation: a provider may close its
        // streams immediately before exiting with a nonzero code. Only waitid
        // (without reaping), explicit cancellation, or owner death ends this loop.
        tokio::select! {
            _ = term.recv() => break RunEnd::Term,
            _ = interrupt.recv() => break RunEnd::Interrupt,
            _ = tokio::time::sleep(Duration::from_millis(20)) => (),
        }
    };
    let status = group.cleanup().await?;
    // No wait/timer and no signal after reap: sample only already-pending stop
    // notifications (or owner loss) after mandatory group cleanup is known.
    let pending = pending_stop(parent, &mut term, &mut interrupt).await;
    let readers_ok = if drained {
        // Both handles were observed finished; join BOTH even if the first Errs.
        let output = joined(stdout);
        let errors = joined(stderr);
        output.is_ok() && errors.is_ok()
    } else {
        // Never wait for an unfinished forwarder while finalizing cancellation.
        false
    };
    match finish_policy(natural, drained, readers_ok, reason, pending)? {
        FinishPolicy::NativeStatus => {
            Ok(status.code().unwrap_or(128 + status.signal().unwrap_or(0)))
        }
        // A cancelled attempt may leave forwarding threads blocked on a reader.
        // They do not own cleanup; exit terminates them after mandatory group proof.
        FinishPolicy::Cancelled => Ok(0),
    }
}

#[cfg(all(test, target_os = "macos"))]
mod waitability_tests {
    use super::*;
    use std::sync::Mutex;

    fn gated_child() -> (Group, Mutex<Option<std::process::ChildStdin>>) {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "read marker"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
            .unwrap();
        let input = Mutex::new(child.stdin.take());
        (
            Group {
                id: Pid::from_raw(child.id() as i32),
                child,
                reaped: false,
            },
            input,
        )
    }
    fn release(input: &Mutex<Option<std::process::ChildStdin>>) {
        if let Some(mut input) = input.lock().unwrap().take() {
            input.write_all(b"\n").unwrap();
        }
    }
    fn reap(group: &mut Group) {
        let status = group.child.wait().unwrap();
        group.reaped = true;
        assert!(status.success());
    }

    #[tokio::test]
    async fn eperm_before_waitability_waits_for_the_exact_owned_child_and_real_snapshots() {
        let (mut group, input) = gated_child();
        let open = || release(&input);
        // Only the signal result is synthetic. The first NOWAIT observes an
        // actual live owned child; only that observation releases its exit.
        let result = group
            .observed_signal(Err(nix::errno::Errno::EPERM), Some(&open))
            .await;
        release(&input);
        reap(&mut group);
        assert!(result.is_ok(), "EPERM preceded actual child waitability");
    }

    #[tokio::test]
    async fn eperm_cannot_authorize_a_genuinely_live_owned_group() {
        let (mut group, input) = gated_child();
        let result = group
            .observed_signal(Err(nix::errno::Errno::EPERM), None)
            .await;
        let still_live = !group.exited_without_reaping().unwrap();
        release(&input);
        reap(&mut group);
        assert!(result.is_err());
        assert!(still_live);
    }

    #[tokio::test]
    async fn process_snapshot_includes_only_the_requested_group() {
        let (mut group, input) = gated_child();
        let (mut neighbor, other_input) = gated_child();
        let pgid = group.id.as_raw();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
        let snapshot = process_snapshot(pgid, deadline).await;
        release(&input);
        release(&other_input);
        reap(&mut group);
        reap(&mut neighbor);

        let snapshot = String::from_utf8(snapshot.unwrap()).unwrap();
        let mut members = snapshot.lines().map(|line| {
            let mut fields = line.split_whitespace();
            (
                fields.next().unwrap().parse::<i32>().unwrap(),
                fields.next().unwrap().parse::<i32>().unwrap(),
            )
        });
        assert_eq!(members.next(), Some((pgid, pgid)));
        assert_eq!(members.next(), None);
    }

    #[tokio::test]
    async fn second_snapshot_failure_never_authorizes_partial_zombie_proof() {
        let (mut group, input) = gated_child();
        release(&input);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
        while !group.exited_without_reaping().unwrap() {
            assert!(tokio::time::Instant::now() < deadline);
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let mut snapshots = 0;
        let leader = group.id.as_raw();
        let result = confirm_zombie_group_with_snapshot(leader, deadline, |until| {
            snapshots += 1;
            let second = snapshots == 2;
            async move {
                if second {
                    anyhow::bail!("synthetic second snapshot failure");
                }
                process_snapshot(leader, until).await
            }
        })
        .await;
        reap(&mut group);
        assert_eq!(snapshots, 2);
        assert!(result.is_err());
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::zombie_members;

    #[test]
    fn zombie_proof_requires_owned_leader_and_every_member_stopped() {
        let valid = b"1 1 Ss\n42 42 Z\n43 42 Z+\n99 99 R\n";
        assert_eq!(
            zombie_members(valid, 42)
                .unwrap()
                .into_iter()
                .collect::<Vec<_>>(),
            vec![42, 43]
        );
        for invalid in [
            b"42 42 S\n".as_slice(),
            b"42 42 Z\n43 42 R\n",
            b"43 42 Z\n",
            b"42 42 Z\n42 42 Z\n",
            b"42 42 Z extra\n",
            b"42 42\n",
            b"-42 42 Z\n",
            b"4294967295 42 Z\n42 42 Z\n",
            b"42 42 Z\ninvalid row\n",
        ] {
            assert!(zombie_members(invalid, 42).is_err());
        }
    }
}

#[cfg(test)]
mod finish_policy_tests {
    use super::*;

    // These call the PRIVATE decision function used by actual run after group
    // cleanup. They qualify its reason policy, not an OS scheduling reproduction.
    #[test]
    fn term_during_undrained_natural_exit_is_cancellation_after_group_cleanup() {
        assert_eq!(
            finish_policy(true, false, false, RunEnd::Term, None).ok(),
            Some(FinishPolicy::Cancelled)
        );
    }
    #[test]
    fn interrupt_during_undrained_natural_exit_is_cancellation_after_group_cleanup() {
        assert_eq!(
            finish_policy(true, false, false, RunEnd::Interrupt, None).ok(),
            Some(FinishPolicy::Cancelled)
        );
    }
    #[test]
    fn owner_loss_during_undrained_natural_exit_is_cancellation_after_group_cleanup() {
        assert_eq!(
            finish_policy(true, false, false, RunEnd::OwnerGone, None).ok(),
            Some(FinishPolicy::Cancelled)
        );
    }
    #[test]
    fn undrained_natural_timeout_remains_unconfirmed() {
        assert!(finish_policy(true, false, false, RunEnd::DrainTimeout, None).is_err());
    }
    #[test]
    fn drained_natural_exit_keeps_the_actual_native_status_path() {
        assert_eq!(
            finish_policy(true, true, true, RunEnd::Natural, None).ok(),
            Some(FinishPolicy::NativeStatus)
        );
    }
    #[test]
    fn stop_before_natural_observation_keeps_existing_cancellation_path() {
        for reason in [RunEnd::Term, RunEnd::Interrupt, RunEnd::OwnerGone] {
            assert_eq!(
                finish_policy(false, false, false, reason, None).ok(),
                Some(FinishPolicy::Cancelled)
            );
        }
    }
    #[test]
    fn a_finished_natural_forwarding_thread_error_is_not_success() {
        let output =
            std::thread::spawn(|| Err(std::io::Error::other("synthetic forwarding failure")));
        assert!(joined(output).is_err());
    }
}

#[cfg(test)]
mod pending_stop_policy_tests {
    use super::*;

    #[test]
    fn stop_queued_during_cleanup_cancels_an_undrained_natural_observation() {
        for notice in [
            StopNotice::Term,
            StopNotice::Interrupt,
            StopNotice::OwnerGone,
        ] {
            assert_eq!(
                finish_policy(true, false, false, RunEnd::Natural, Some(notice)).ok(),
                Some(FinishPolicy::Cancelled),
            );
        }
    }
    #[test]
    fn stop_queued_during_cleanup_cancels_a_previously_timed_out_drain() {
        assert_eq!(
            finish_policy(
                true,
                false,
                false,
                RunEnd::DrainTimeout,
                Some(StopNotice::Term)
            )
            .ok(),
            Some(FinishPolicy::Cancelled),
        );
    }
    #[test]
    fn stop_queued_during_cleanup_cancels_finished_forwarding_error() {
        assert_eq!(
            finish_policy(true, true, false, RunEnd::Natural, Some(StopNotice::Term)).ok(),
            Some(FinishPolicy::Cancelled),
        );
    }
    #[test]
    fn clean_native_status_path_survives_a_pending_stop() {
        for notice in [
            StopNotice::Term,
            StopNotice::Interrupt,
            StopNotice::OwnerGone,
        ] {
            assert_eq!(
                finish_policy(true, true, true, RunEnd::Natural, Some(notice)).ok(),
                Some(FinishPolicy::NativeStatus),
            );
        }
    }
    #[test]
    fn bad_natural_readers_without_stop_remain_unconfirmed() {
        assert!(finish_policy(true, true, false, RunEnd::Natural, None).is_err());
        assert!(finish_policy(true, false, false, RunEnd::DrainTimeout, None).is_err());
    }
    #[test]
    fn signal_poll_observation_never_invents_a_stop() {
        assert_eq!(notice_from_polls(true, Poll::Pending, Poll::Pending), None);
        assert_eq!(
            notice_from_polls(true, Poll::Ready(None), Poll::Ready(None)),
            None
        );
        assert_eq!(
            notice_from_polls(true, Poll::Ready(Some(())), Poll::Pending),
            Some(StopNotice::Term)
        );
        assert_eq!(
            notice_from_polls(true, Poll::Ready(None), Poll::Ready(Some(()))),
            Some(StopNotice::Interrupt)
        );
        assert_eq!(
            notice_from_polls(false, Poll::Pending, Poll::Pending),
            Some(StopNotice::OwnerGone)
        );
    }
}
