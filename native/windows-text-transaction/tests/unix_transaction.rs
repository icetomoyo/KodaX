#![cfg(unix)]

use std::fs::{self, OpenOptions};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant};

use kodax_windows_text_transaction::{CommitOutcome, TrustedRoot};
use sha2::{Digest, Sha256};
use tempfile::tempdir;

fn private_tempdir() -> tempfile::TempDir {
    tempfile::Builder::new()
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap()
}

fn text(path: &std::path::Path) -> String {
    path.to_string_lossy().into_owned()
}

#[test]
#[ignore]
fn cross_process_commit_worker() {
    if std::env::var_os("KODAX_UNIX_TX_WORKER").is_none() {
        return;
    }
    let root = TrustedRoot::open(
        &std::env::var("KODAX_UNIX_TX_ROOT").unwrap(),
        &std::env::var("KODAX_UNIX_TX_STATE").unwrap(),
    )
    .unwrap();
    if let (Some(ready), Some(go)) = (
        std::env::var_os("KODAX_UNIX_TX_READY"),
        std::env::var_os("KODAX_UNIX_TX_GO"),
    ) {
        fs::write(ready, "ready").unwrap();
        let go = std::path::PathBuf::from(go);
        while !go.exists() {
            thread::sleep(Duration::from_millis(5));
        }
        if let Some(entered) = std::env::var_os("KODAX_UNIX_TX_ENTERED") {
            fs::write(entered, "entered").unwrap();
        }
    }
    let outcome = root
        .commit(
            &std::env::var("KODAX_UNIX_TX_TARGET").unwrap(),
            &std::env::var("KODAX_UNIX_TX_REVISION").unwrap(),
            &std::env::var("KODAX_UNIX_TX_CONTENT").unwrap(),
            std::env::var_os("KODAX_UNIX_TX_CREATE_PARENTS").is_some(),
            10_000,
        )
        .unwrap();
    let status = match outcome {
        CommitOutcome::Written(_) => "written",
        CommitOutcome::Stale { .. } => "stale",
        CommitOutcome::CommittedUncertain { .. } => "committed_uncertain",
    };
    fs::write(std::env::var("KODAX_UNIX_TX_RESULT").unwrap(), status).unwrap();
}

#[test]
#[ignore]
fn cross_process_lock_owner_worker() {
    if std::env::var_os("KODAX_UNIX_LOCK_WORKER").is_none() {
        return;
    }
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(std::env::var("KODAX_UNIX_LOCK_PATH").unwrap())
        .unwrap();
    assert_eq!(unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX) }, 0);
    fs::write(std::env::var("KODAX_UNIX_LOCK_READY").unwrap(), "ready").unwrap();
    thread::sleep(Duration::from_secs(60));
}

fn wait_for_file(path: &std::path::Path) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !path.exists() {
        assert!(Instant::now() < deadline, "worker readiness timed out");
        thread::sleep(Duration::from_millis(10));
    }
}

fn spawn_lock_owner(
    state: &std::path::Path,
    slot_id: &str,
) -> (std::process::Child, std::path::PathBuf) {
    let ready = state.join(format!("ready-{slot_id}"));
    let lock_path = state.join("locks-v1").join(format!("{slot_id}.lock"));
    let child = Command::new(std::env::current_exe().unwrap())
        .args([
            "cross_process_lock_owner_worker",
            "--ignored",
            "--exact",
            "--nocapture",
        ])
        .env("KODAX_UNIX_LOCK_WORKER", "1")
        .env("KODAX_UNIX_LOCK_PATH", lock_path)
        .env("KODAX_UNIX_LOCK_READY", &ready)
        .spawn()
        .unwrap();
    wait_for_file(&ready);
    (child, ready)
}

fn coordination_slot(target: &std::path::Path) -> String {
    let metadata = fs::metadata(target.parent().unwrap()).unwrap();
    let mut hash = Sha256::new();
    hash.update(b"kodax-text-coordination-slot-v1\0");
    hash.update(metadata.dev().to_le_bytes());
    hash.update(metadata.ino().to_le_bytes());
    hash.update(target.file_name().unwrap().as_encoded_bytes());
    format!("{:x}", hash.finalize())
}

#[test]
fn two_processes_commit_one_revision_once() {
    let workspace = tempdir().unwrap();
    let state = private_tempdir();
    let target = workspace.path().join("same.md");
    fs::write(&target, "before").unwrap();
    let root = TrustedRoot::open(&text(workspace.path()), &text(state.path())).unwrap();
    let revision = root.snapshot(&text(&target)).unwrap().revision;
    let (mut owner, ready) = spawn_lock_owner(state.path(), &coordination_slot(&target));
    let executable = std::env::current_exe().unwrap();
    let mut children = Vec::new();
    let mut results = Vec::new();
    let mut readiness = Vec::new();
    let mut entered = Vec::new();
    let go = state.path().join("commit-go");
    for index in 0..2 {
        let result = state.path().join(format!("result-{index}"));
        let ready = state.path().join(format!("commit-ready-{index}"));
        let entering = state.path().join(format!("commit-entered-{index}"));
        results.push(result.clone());
        readiness.push(ready.clone());
        entered.push(entering.clone());
        children.push(
            Command::new(&executable)
                .args([
                    "cross_process_commit_worker",
                    "--ignored",
                    "--exact",
                    "--nocapture",
                ])
                .env("KODAX_UNIX_TX_WORKER", "1")
                .env("KODAX_UNIX_TX_ROOT", workspace.path())
                .env("KODAX_UNIX_TX_STATE", state.path())
                .env("KODAX_UNIX_TX_TARGET", &target)
                .env("KODAX_UNIX_TX_REVISION", &revision)
                .env("KODAX_UNIX_TX_CONTENT", format!("after-{index}"))
                .env("KODAX_UNIX_TX_RESULT", result)
                .env("KODAX_UNIX_TX_READY", ready)
                .env("KODAX_UNIX_TX_GO", &go)
                .env("KODAX_UNIX_TX_ENTERED", entering)
                .spawn()
                .unwrap(),
        );
    }
    for ready in &readiness {
        wait_for_file(ready);
    }
    fs::write(&go, "go").unwrap();
    for entering in &entered {
        wait_for_file(entering);
    }
    thread::sleep(Duration::from_millis(200));
    assert!(results.iter().all(|result| !result.exists()));
    assert!(
        children
            .iter_mut()
            .all(|child| child.try_wait().unwrap().is_none())
    );
    owner.kill().unwrap();
    owner.wait().unwrap();
    fs::remove_file(ready).unwrap();
    for mut child in children {
        assert!(child.wait().unwrap().success());
    }
    let mut statuses = results
        .iter()
        .map(|result| fs::read_to_string(result).unwrap())
        .collect::<Vec<_>>();
    statuses.sort();
    assert_eq!(statuses, ["stale", "written"]);
    assert!(matches!(
        fs::read_to_string(target).unwrap().as_str(),
        "after-0" | "after-1"
    ));
}

#[test]
fn two_processes_create_one_missing_revision_once() {
    let workspace = tempdir().unwrap();
    let state = private_tempdir();
    let target = workspace.path().join("missing").join("same.md");
    let root = TrustedRoot::open(&text(workspace.path()), &text(state.path())).unwrap();
    let revision = root.snapshot(&text(&target)).unwrap().revision;
    let executable = std::env::current_exe().unwrap();
    let mut children = Vec::new();
    let mut results = Vec::new();
    let mut readiness = Vec::new();
    let go = state.path().join("missing-commit-go");
    for index in 0..2 {
        let result = state.path().join(format!("missing-result-{index}"));
        let ready = state.path().join(format!("missing-ready-{index}"));
        results.push(result.clone());
        readiness.push(ready.clone());
        children.push(
            Command::new(&executable)
                .args([
                    "cross_process_commit_worker",
                    "--ignored",
                    "--exact",
                    "--nocapture",
                ])
                .env("KODAX_UNIX_TX_WORKER", "1")
                .env("KODAX_UNIX_TX_ROOT", workspace.path())
                .env("KODAX_UNIX_TX_STATE", state.path())
                .env("KODAX_UNIX_TX_TARGET", &target)
                .env("KODAX_UNIX_TX_REVISION", &revision)
                .env("KODAX_UNIX_TX_CONTENT", format!("created-{index}"))
                .env("KODAX_UNIX_TX_RESULT", result)
                .env("KODAX_UNIX_TX_CREATE_PARENTS", "1")
                .env("KODAX_UNIX_TX_READY", ready)
                .env("KODAX_UNIX_TX_GO", &go)
                .spawn()
                .unwrap(),
        );
    }
    for ready in &readiness {
        wait_for_file(ready);
    }
    fs::write(go, "go").unwrap();
    for mut child in children {
        assert!(child.wait().unwrap().success());
    }
    let mut statuses = results
        .iter()
        .map(|result| fs::read_to_string(result).unwrap())
        .collect::<Vec<_>>();
    statuses.sort();
    assert_eq!(statuses, ["stale", "written"]);
}

#[test]
fn different_slots_do_not_wait_and_dead_owner_releases_the_lock() {
    let workspace = tempdir().unwrap();
    let state = private_tempdir();
    let first = workspace.path().join("first.md");
    let second = workspace.path().join("second.md");
    let root = TrustedRoot::open(&text(workspace.path()), &text(state.path())).unwrap();
    let first_snapshot = root.snapshot(&text(&first)).unwrap();
    let second_snapshot = root.snapshot(&text(&second)).unwrap();
    let (mut owner, ready) = spawn_lock_owner(state.path(), &coordination_slot(&first));

    let first_result = state.path().join("first-result");
    let first_ready = state.path().join("first-ready");
    let first_go = state.path().join("first-go");
    let first_entered = state.path().join("first-entered");
    let mut first_worker = Command::new(std::env::current_exe().unwrap())
        .args([
            "cross_process_commit_worker",
            "--ignored",
            "--exact",
            "--nocapture",
        ])
        .env("KODAX_UNIX_TX_WORKER", "1")
        .env("KODAX_UNIX_TX_ROOT", workspace.path())
        .env("KODAX_UNIX_TX_STATE", state.path())
        .env("KODAX_UNIX_TX_TARGET", &first)
        .env("KODAX_UNIX_TX_REVISION", &first_snapshot.revision)
        .env("KODAX_UNIX_TX_CONTENT", "first")
        .env("KODAX_UNIX_TX_RESULT", &first_result)
        .env("KODAX_UNIX_TX_READY", &first_ready)
        .env("KODAX_UNIX_TX_GO", &first_go)
        .env("KODAX_UNIX_TX_ENTERED", &first_entered)
        .spawn()
        .unwrap();
    wait_for_file(&first_ready);
    fs::write(&first_go, "go").unwrap();
    wait_for_file(&first_entered);
    thread::sleep(Duration::from_millis(200));
    assert!(!first_result.exists());
    assert!(first_worker.try_wait().unwrap().is_none());

    assert!(matches!(
        root.commit(
            &text(&second),
            &second_snapshot.revision,
            "second",
            false,
            100
        )
        .unwrap(),
        CommitOutcome::Written(_)
    ));
    owner.kill().unwrap();
    owner.wait().unwrap();
    fs::remove_file(ready).unwrap();
    assert!(first_worker.wait().unwrap().success());
    assert_eq!(fs::read_to_string(first_result).unwrap(), "written");
}

#[cfg(target_os = "linux")]
fn security_attributes(path: &std::path::Path) -> Vec<(Vec<u8>, Vec<u8>)> {
    use std::os::unix::ffi::OsStrExt;
    let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
    let size = unsafe { libc::llistxattr(c_path.as_ptr(), std::ptr::null_mut(), 0) };
    if size <= 0 {
        return Vec::new();
    }
    let mut buffer = vec![0u8; size as usize];
    let observed =
        unsafe { libc::llistxattr(c_path.as_ptr(), buffer.as_mut_ptr().cast(), buffer.len()) };
    assert!(observed >= 0 && observed as usize <= buffer.len());
    buffer.truncate(observed as usize);
    let mut result = Vec::new();
    for name in buffer
        .split(|byte| *byte == 0)
        .filter(|name| !name.is_empty())
    {
        if !name.starts_with(b"security.") {
            continue;
        }
        let c_name = std::ffi::CString::new(name).unwrap();
        let value_size =
            unsafe { libc::lgetxattr(c_path.as_ptr(), c_name.as_ptr(), std::ptr::null_mut(), 0) };
        if value_size < 0 {
            continue;
        }
        let mut value = vec![0u8; value_size as usize];
        let value_observed = unsafe {
            libc::lgetxattr(
                c_path.as_ptr(),
                c_name.as_ptr(),
                value.as_mut_ptr().cast(),
                value.len(),
            )
        };
        if value_observed < 0 {
            continue;
        }
        value.truncate(value_observed as usize);
        result.push((name.to_vec(), value));
    }
    result.sort();
    result
}

#[cfg(target_os = "linux")]
fn has_unwritable_security_attributes(path: &std::path::Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
    security_attributes(path).iter().any(|(name, value)| {
        let c_name = std::ffi::CString::new(name.as_slice()).unwrap();
        let written = unsafe {
            libc::lsetxattr(
                c_path.as_ptr(),
                c_name.as_ptr(),
                value.as_ptr().cast(),
                value.len(),
                0,
            )
        };
        if written == 0 {
            return false;
        }
        matches!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(libc::EPERM | libc::EACCES)
        )
    })
}

#[cfg(target_os = "linux")]
fn user_attribute(path: &std::path::Path, name: &[u8]) -> Option<Vec<u8>> {
    use std::os::unix::ffi::OsStrExt;
    let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
    let c_name = std::ffi::CString::new(name).unwrap();
    let size =
        unsafe { libc::lgetxattr(c_path.as_ptr(), c_name.as_ptr(), std::ptr::null_mut(), 0) };
    if size < 0 {
        return None;
    }
    let mut value = vec![0u8; size as usize];
    let observed = unsafe {
        libc::lgetxattr(
            c_path.as_ptr(),
            c_name.as_ptr(),
            value.as_mut_ptr().cast(),
            value.len(),
        )
    };
    if observed < 0 {
        return None;
    }
    value.truncate(observed as usize);
    Some(value)
}

#[cfg(target_os = "linux")]
fn set_user_attribute(path: &std::path::Path, name: &[u8], value: &[u8]) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
    let c_name = std::ffi::CString::new(name).unwrap();
    let rc = unsafe {
        libc::lsetxattr(
            c_path.as_ptr(),
            c_name.as_ptr(),
            value.as_ptr().cast(),
            value.len(),
            0,
        )
    };
    rc == 0
}

// Regression for the Kylin KySec failure: when the LSM auto-labels every file
// with an unwritable `security.*` attribute, overwriting an existing file must
// still commit. Run with TMPDIR on a KySec-labeled filesystem to exercise it.
#[cfg(target_os = "linux")]
#[test]
fn overwrite_commit_succeeds_when_security_labels_are_unwritable() {
    let workspace = tempdir().unwrap();
    let state = private_tempdir();
    let target = workspace.path().join("labeled.md");
    fs::write(&target, "before").unwrap();
    if !has_unwritable_security_attributes(&target) {
        eprintln!("skipping: filesystem does not apply unwritable security.* labels");
        return;
    }
    let root = TrustedRoot::open(&text(workspace.path()), &text(state.path())).unwrap();
    let snapshot = root.snapshot(&text(&target)).unwrap();
    let outcome = root
        .commit(&text(&target), &snapshot.revision, "after", false, 5_000)
        .unwrap();
    assert!(
        matches!(outcome, CommitOutcome::Written(_)),
        "overwrite must commit despite unwritable LSM labels"
    );
    assert_eq!(fs::read_to_string(&target).unwrap(), "after");
}

// The replacement must carry the SAME security.* attributes as the original:
// matching labels survive the atomic replace; when the LSM would label the
// replacement differently, the commit rewrites the existing inode in place so
// trust (e.g. KySec exectl=trusted on ~/.bashrc) is never lost.
#[cfg(target_os = "linux")]
#[test]
fn overwrite_preserves_existing_security_attributes() {
    let workspace = tempdir().unwrap();
    let state = private_tempdir();
    let target = workspace.path().join("labeled.md");
    fs::write(&target, "before").unwrap();
    let labels_before = security_attributes(&target);
    let root = TrustedRoot::open(&text(workspace.path()), &text(state.path())).unwrap();
    let snapshot = root.snapshot(&text(&target)).unwrap();
    assert!(matches!(
        root.commit(&text(&target), &snapshot.revision, "after", false, 5_000)
            .unwrap(),
        CommitOutcome::Written(_)
    ));
    assert_eq!(fs::read_to_string(&target).unwrap(), "after");
    assert_eq!(
        security_attributes(&target),
        labels_before,
        "replacement must keep the original security.* labels"
    );
}

// The ~/.bashrc scenario: a KySec-trusted script must stay trusted (and
// executable) after an overwrite. Requires root for kysec_set; skips elsewhere.
#[cfg(target_os = "linux")]
#[test]
fn overwrite_keeps_kysec_trusted_scripts_executable() {
    let workspace = tempdir().unwrap();
    let state = private_tempdir();
    let target = workspace.path().join("trusted-script.sh");
    fs::write(&target, "#!/bin/sh\necho before\n").unwrap();
    let marked = Command::new("kysec_set")
        .args(["-n", "exectl", "-v", "trusted"])
        .arg(&target)
        .status()
        .map(|status| status.success())
        .unwrap_or(false);
    if !marked || !ksip_label_is(&target, "trusted") {
        eprintln!("skipping: kysec_set requires root");
        return;
    }
    let root = TrustedRoot::open(&text(workspace.path()), &text(state.path())).unwrap();
    let snapshot = root.snapshot(&text(&target)).unwrap();
    let inode_before = std::fs::metadata(&target).unwrap().ino();
    assert!(matches!(
        root.commit(
            &text(&target),
            &snapshot.revision,
            "#!/bin/sh\necho after\n",
            false,
            5_000,
        )
        .unwrap(),
        CommitOutcome::Written(_)
    ));
    assert!(
        ksip_label_is(&target, "trusted"),
        "trusted label must survive the overwrite"
    );
    assert_ne!(
        std::fs::metadata(&target).unwrap().ino(),
        inode_before,
        "the replace must stay atomic while kysec_set restores the mark"
    );
    let output = Command::new("sh").arg(&target).output().unwrap();
    assert!(
        output.status.success(),
        "trusted script must stay executable"
    );
    assert_eq!(String::from_utf8_lossy(&output.stdout), "after\n");
}

// Only security.* is exempt: user.* attributes must still survive replacement.
#[cfg(target_os = "linux")]
#[test]
fn overwrite_preserves_user_extended_attributes() {
    let workspace = tempdir().unwrap();
    let state = private_tempdir();
    let target = workspace.path().join("attrs.md");
    fs::write(&target, "before").unwrap();
    if !set_user_attribute(&target, b"user.kodax_tx_test", b"kept") {
        eprintln!("skipping: user.* extended attributes unsupported here");
        return;
    }
    let root = TrustedRoot::open(&text(workspace.path()), &text(state.path())).unwrap();
    let snapshot = root.snapshot(&text(&target)).unwrap();
    assert!(matches!(
        root.commit(&text(&target), &snapshot.revision, "after", false, 5_000)
            .unwrap(),
        CommitOutcome::Written(_)
    ));
    assert_eq!(
        user_attribute(&target, b"user.kodax_tx_test").as_deref(),
        Some(&b"kept"[..]),
        "user.* extended attributes must survive replacement"
    );
}

#[cfg(target_os = "linux")]
fn ksip_label_is(path: &std::path::Path, expected: &str) -> bool {
    security_attributes(path).iter().any(|(name, value)| {
        name.as_slice() == b"security.ksip"
            && String::from_utf8_lossy(value).split(':').nth(2) == Some(expected)
    })
}
