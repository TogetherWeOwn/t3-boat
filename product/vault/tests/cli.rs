use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    ffi::{OsStr, OsString},
    fs::{self, File},
    os::unix::{
        ffi::OsStringExt,
        fs::{MetadataExt, PermissionsExt, symlink},
        net::UnixListener,
        process::ExitStatusExt,
    },
    path::{Path, PathBuf},
    process::{Command, Output},
};

const BIN: &str = env!("CARGO_BIN_EXE_t3-boat-vault");

struct Case {
    temp: tempfile::TempDir,
    root: PathBuf,
    vault: PathBuf,
    key: PathBuf,
}

impl Case {
    fn new() -> Self {
        let temp = tempfile::Builder::new()
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir_in("/tmp")
            .unwrap();
        let root = temp.path().join("data");
        let vault = temp.path().join("archive");
        let keys = temp.path().join("keys");
        fs::create_dir(&root).unwrap();
        private_dir(&vault);
        private_dir(&keys);
        let case = Self {
            temp,
            root,
            vault,
            key: keys.join("identity"),
        };
        success(case.call("keygen", &[]));
        case
    }

    fn args(&self, command: &str) -> Vec<OsString> {
        [
            OsStr::new(command),
            OsStr::new("--data-root"),
            self.root.as_os_str(),
            OsStr::new("--vault-dir"),
            self.vault.as_os_str(),
            OsStr::new("--key"),
            self.key.as_os_str(),
        ]
        .into_iter()
        .map(OsStr::to_owned)
        .collect()
    }

    fn call(&self, command: &str, extra: &[&str]) -> Output {
        Command::new(BIN)
            .args(self.args(command))
            .args(extra)
            .output()
            .unwrap()
    }

    fn snapshot(&self, generation: &str, parent: Option<&str>) -> Output {
        let mut args = vec!["--quiesced", "--generation", generation];
        if let Some(parent) = parent {
            args.extend(["--parent-sha256", parent]);
        }
        self.call("snapshot", &args)
    }

    fn pinned(&self, command: &str, generation: &str, sha: &str) -> Output {
        self.call(command, &["--generation", generation, "--sha256", sha])
    }

    fn artifact(&self, generation: u64) -> PathBuf {
        self.vault.join(format!("{generation}.tar.age"))
    }

    fn park_root(&self, name: &str) {
        fs::rename(&self.root, self.temp.path().join(name)).unwrap();
    }
}

fn private_dir(path: &Path) {
    fs::create_dir(path).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

fn success(output: Output) -> Vec<u8> {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.stderr.is_empty(), "unexpected error output");
    output.stdout
}

fn fail(output: Output, expected: &str) {
    assert!(!output.status.success());
    assert!(output.stdout.is_empty(), "failure emitted a receipt");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains(expected),
        "expected {expected:?} in {stderr:?}"
    );
}

fn receipt(output: Output) -> Value {
    serde_json::from_slice(&success(output)).unwrap()
}

fn pin(receipt: &Value) -> &str {
    receipt["sha256"].as_str().unwrap()
}

fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[test]
fn environment_pin_checks_archived_bytes_before_acceptance_and_installation() {
    let expected = "d1f6cf34-7197-465a-9331-8d9673806cb5";
    let other = "11111111-2222-3333-4444-555555555555";
    for (fixture, matches) in [
        ("absent", false),
        ("symlink", false),
        ("directory", false),
        ("oversized", false),
        ("invalid", false),
        ("empty", false),
        (other, false),
        (expected, true),
        ("newline", true),
    ] {
        let case = Case::new();
        let id = case.root.join(".t3/userdata/environment-id");
        fs::create_dir_all(id.parent().unwrap()).unwrap();
        match fixture {
            "absent" => (),
            "symlink" => {
                fs::write(id.with_file_name("linked"), expected).unwrap();
                symlink("linked", &id).unwrap();
            }
            "directory" => fs::create_dir(&id).unwrap(),
            "oversized" => fs::write(&id, format!("{expected}\n\n")).unwrap(),
            "invalid" => fs::write(&id, format!("{expected} ")).unwrap(),
            "empty" => fs::write(&id, "").unwrap(),
            "newline" => fs::write(&id, format!("{expected}\n")).unwrap(),
            text => fs::write(&id, text).unwrap(),
        }
        let captured = receipt(case.snapshot("1", None));
        let args = [
            "--generation",
            "1",
            "--sha256",
            pin(&captured),
            "--expect-environment",
            expected,
        ];
        case.park_root("source");
        if matches {
            assert_eq!(receipt(case.call("verify", &args)), captured);
            assert_eq!(receipt(case.call("restore", &args)), captured);
            assert_eq!(
                fs::read(id).unwrap(),
                fs::read(case.temp.path().join("source/.t3/userdata/environment-id")).unwrap()
            );
        } else {
            for command in ["verify", "restore"] {
                fail(case.call(command, &args), "archived T3 environment ID");
                assert!(!case.root.exists());
            }
        }
    }
}

fn interrupt_during_write(case: &Case, command: &str, extra: &[&str]) {
    let script = concat!(
        "import os, resource, signal, sys\n",
        "resource.setrlimit(resource.RLIMIT_CORE, (0, 0))\n",
        "resource.setrlimit(resource.RLIMIT_FSIZE, (4096, 4096))\n",
        "signal.signal(signal.SIGXFSZ, signal.SIG_DFL)\n",
        "os.execv(sys.argv[1], sys.argv[1:])\n",
    );
    let output = Command::new("python3")
        .current_dir(case.temp.path())
        .args(["-I", "-S", "-c", script, BIN])
        .args(case.args(command))
        .args(extra)
        .output()
        .unwrap();
    assert_eq!(
        output.status.signal(),
        Some(rustix::process::Signal::XFSZ.as_raw()),
        "expected Linux SIGXFSZ, received {}: {}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.stdout.is_empty());
}

fn git(path: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .arg("-C")
        .arg(path)
        .args(args)
        .output()
        .unwrap();
    String::from_utf8(success(output)).unwrap()
}

fn sql(path: &Path, query: &str) -> String {
    let output = Command::new("sqlite3")
        .args(["-batch", "-init", "/dev/null"])
        .arg(path)
        .arg(query)
        .output()
        .unwrap();
    String::from_utf8(success(output)).unwrap()
}

#[test]
fn full_generations_restore_sqlite_wal_and_git_at_the_stable_path() {
    let mut case = Case::new();
    fs::set_permissions(&case.root, fs::Permissions::from_mode(0o750)).unwrap();
    let t3 = case.root.join(".t3");
    let attachments = t3.join("attachments");
    fs::create_dir_all(&attachments).unwrap();
    fs::write(t3.join("environment-id"), "synthetic-t3-id").unwrap();
    let attachment = attachments.join("upload.txt");
    fs::write(&attachment, "synthetic upload").unwrap();

    let repos = case.root.join("projects");
    let repo = repos.join("repo");
    let worktree = repos.join("draft-branch");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    fs::write(repo.join(".gitignore"), "*.draft\n").unwrap();
    fs::write(repo.join("tracked.txt"), "committed\n").unwrap();
    git(&repo, &["add", "."]);
    git(
        &repo,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-qm",
            "synthetic base",
        ],
    );
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-qb",
            "draft-branch",
            worktree.to_str().unwrap(),
        ],
    );
    fs::write(worktree.join("tracked.txt"), "edited\n").unwrap();
    fs::write(worktree.join("draft.draft"), "private synthetic draft").unwrap();
    fs::write(worktree.join("untracked.txt"), "untracked").unwrap();
    let executable = worktree.join("runner");
    fs::write(&executable, "#!/bin/sh\nexit 0\n").unwrap();
    fs::set_permissions(&executable, fs::Permissions::from_mode(0o751)).unwrap();

    let db = t3.join("db.sqlite");
    assert_eq!(
        sql(
            &db,
            "PRAGMA journal_mode=WAL; CREATE TABLE items(value TEXT); INSERT INTO items VALUES('base');"
        ),
        "wal\n"
    );
    let base_db = fs::read(&db).unwrap();
    let base = receipt(case.snapshot("1", None));
    assert_eq!(base["generation"], 1);
    assert!(base["parentSha256"].is_null());
    let encrypted = fs::read(case.artifact(1)).unwrap();
    assert_eq!(base["bytes"], encrypted.len());
    assert_eq!(pin(&base), sha(&encrypted));
    assert!(
        !encrypted
            .windows(b"synthetic-t3-id".len())
            .any(|bytes| bytes == b"synthetic-t3-id")
    );
    assert_eq!(receipt(case.snapshot("1", None)), base);

    // Abruptly close a disposable writer, leaving a committed row in the WAL.
    let script = concat!(
        "import os, sqlite3, sys\n",
        "db = sqlite3.connect(sys.argv[1])\n",
        "db.execute('PRAGMA wal_autocheckpoint=0')\n",
        "db.execute(\"INSERT INTO items VALUES('wal')\")\n",
        "db.commit()\n",
        "os._exit(0)\n",
    );
    success(
        Command::new("python3")
            .args(["-I", "-S", "-c", script])
            .arg(&db)
            .output()
            .unwrap(),
    );
    assert_eq!(fs::read(&db).unwrap(), base_db);
    let wal = t3.join("db.sqlite-wal");
    let wal_before = fs::read(&wal).unwrap();
    assert!(!wal_before.is_empty());
    fs::write(&attachment, "second synthetic upload").unwrap();
    let head = receipt(case.snapshot("2", Some(pin(&base))));
    assert_eq!(head["generation"], 2);
    assert_eq!(head["parentSha256"], pin(&base));
    assert_ne!(pin(&base), pin(&head));
    assert_eq!(receipt(case.snapshot("2", Some(pin(&base)))), head);

    // Transfer only the newest full ciphertext into an independent directory.
    let transferred = case.temp.path().join("transferred");
    private_dir(&transferred);
    fs::copy(case.artifact(2), transferred.join("2.tar.age")).unwrap();
    case.park_root("old-data");
    let original_vault = std::mem::replace(&mut case.vault, transferred);
    assert_eq!(receipt(case.pinned("verify", "2", pin(&head))), head);
    assert!(!case.root.exists());
    assert_eq!(receipt(case.pinned("restore", "2", pin(&head))), head);
    assert_eq!(fs::read(&wal).unwrap(), wal_before);
    assert_eq!(fs::read(&db).unwrap(), base_db);
    assert_eq!(
        sql(
            &db,
            "PRAGMA integrity_check; SELECT value FROM items ORDER BY rowid; PRAGMA wal_checkpoint(TRUNCATE);"
        ),
        "ok\nbase\nwal\n0|0|0\n"
    );
    assert_ne!(fs::read(&db).unwrap(), base_db);
    assert_eq!(
        sql(&db, "SELECT value FROM items ORDER BY rowid;"),
        "base\nwal\n"
    );
    assert_eq!(
        fs::read_to_string(t3.join("environment-id")).unwrap(),
        "synthetic-t3-id"
    );
    assert_eq!(
        fs::read_to_string(&attachment).unwrap(),
        "second synthetic upload"
    );
    assert_eq!(fs::metadata(&case.root).unwrap().mode() & 0o777, 0o750);
    assert_eq!(fs::metadata(&executable).unwrap().mode() & 0o777, 0o751);

    assert_eq!(
        git(&worktree, &["branch", "--show-current"]),
        "draft-branch\n"
    );
    assert_eq!(
        git(&repo, &["rev-parse", "HEAD"]),
        git(&worktree, &["rev-parse", "HEAD"])
    );
    let status = git(&worktree, &["status", "--short", "--ignored"]);
    assert!(status.contains(" M tracked.txt\n"));
    assert!(status.contains("?? untracked.txt\n"));
    assert!(status.contains("!! draft.draft\n"));
    assert_eq!(
        fs::read_to_string(worktree.join("draft.draft")).unwrap(),
        "private synthetic draft"
    );
    assert_eq!(
        git(&worktree, &["diff", "--", "tracked.txt"])
            .lines()
            .last(),
        Some("+edited")
    );
    git(&worktree, &["add", "tracked.txt", "untracked.txt"]);
    git(
        &worktree,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-qm",
            "recovered work",
        ],
    );
    assert_ne!(
        git(&repo, &["rev-parse", "HEAD"]),
        git(&worktree, &["rev-parse", "HEAD"])
    );

    case.park_root("restored-head");
    case.vault = original_vault;
    assert_eq!(receipt(case.pinned("restore", "1", pin(&base))), base);
    assert_eq!(
        sql(&db, "PRAGMA integrity_check; SELECT value FROM items;"),
        "ok\nbase\n"
    );
    assert_eq!(fs::read_to_string(attachment).unwrap(), "synthetic upload");
}

#[test]
fn invalid_inputs_and_forks_leave_accepted_generations_usable() {
    let case = Case::new();
    fail(case.call("keygen", &[]), "already exists");
    assert_eq!(fs::metadata(&case.key).unwrap().mode() & 0o777, 0o600);
    let mut args = case.args("keygen");
    *args.last_mut().unwrap() = case.root.join("inside.key").into_os_string();
    fail(
        Command::new(BIN).args(args).output().unwrap(),
        "must be separate",
    );
    assert!(!case.root.join("inside.key").exists());
    fs::set_permissions(&case.key, fs::Permissions::from_mode(0o640)).unwrap();
    fail(case.snapshot("1", None), "mode 0600");
    fs::set_permissions(&case.key, fs::Permissions::from_mode(0o600)).unwrap();
    fail(case.call("snapshot", &["--generation", "1"]), "--quiesced");
    fail(case.snapshot("0", None), "invalid value");
    fail(case.snapshot("2", None), "omits the parent pin");
    fail(
        case.snapshot("1", Some(&"0".repeat(64))),
        "omits the parent pin",
    );
    fail(
        case.snapshot("2", Some(&"0".repeat(64))),
        "open generation 1",
    );
    let base = receipt(case.snapshot("1", None));
    assert_eq!(
        fs::metadata(case.artifact(1)).unwrap().mode() & 0o777,
        0o400
    );
    fail(
        case.snapshot("2", Some(&"0".repeat(64))),
        "SHA-256 pin mismatch",
    );
    fail(case.snapshot("2", Some("xyz")), "64 hexadecimal digits");
    fs::write(case.root.join("new"), "different tree").unwrap();
    fail(case.snapshot("1", None), "generation fork");
    assert_eq!(
        receipt(case.pinned("verify", "1", pin(&base).to_ascii_uppercase().as_str())),
        base
    );
    assert!(!case.artifact(2).exists());
}

#[test]
fn interruption_and_size_limit_leave_no_partial_generation() {
    const FILE_BYTES: usize = 128 * 1024;
    let case = Case::new();
    let base = receipt(case.snapshot("1", None));
    fs::write(case.root.join("payload"), vec![b'x'; FILE_BYTES]).unwrap();
    interrupt_during_write(
        &case,
        "snapshot",
        &[
            "--quiesced",
            "--generation",
            "2",
            "--parent-sha256",
            pin(&base),
        ],
    );
    assert!(!case.artifact(2).exists());
    assert!(fs::read_dir(&case.vault).unwrap().any(|entry| {
        entry
            .unwrap()
            .file_name()
            .as_encoded_bytes()
            .starts_with(b".snapshot-")
    }));
    fail(
        case.call(
            "snapshot",
            &[
                "--quiesced",
                "--generation",
                "2",
                "--parent-sha256",
                pin(&base),
                "--max-bytes",
                "32768",
            ],
        ),
        "--max-bytes",
    );
    assert!(!case.artifact(2).exists());
    let head = receipt(case.snapshot("2", Some(pin(&base))));
    let bytes = head["bytes"].as_u64().unwrap() as usize;
    assert!((FILE_BYTES..FILE_BYTES + 8192).contains(&bytes), "{bytes}");
    assert_eq!(receipt(case.pinned("verify", "1", pin(&base))), base);
    let tight = (bytes - 1).to_string();
    fail(
        case.call(
            "verify",
            &[
                "--generation",
                "2",
                "--sha256",
                pin(&head),
                "--max-bytes",
                &tight,
            ],
        ),
        "--max-bytes",
    );
    let exact = bytes.to_string();
    assert_eq!(
        receipt(case.call(
            "verify",
            &[
                "--generation",
                "2",
                "--sha256",
                pin(&head),
                "--max-bytes",
                &exact
            ]
        )),
        head
    );

    case.park_root("original");
    interrupt_during_write(
        &case,
        "restore",
        &["--generation", "2", "--sha256", pin(&head)],
    );
    assert!(!case.root.exists());
    let stage = fs::read_dir(case.temp.path())
        .unwrap()
        .map(Result::unwrap)
        .find(|entry| {
            entry
                .file_name()
                .as_encoded_bytes()
                .starts_with(b".restore-")
        })
        .unwrap();
    assert_eq!(stage.metadata().unwrap().mode() & 0o777, 0o700);
    assert_eq!(receipt(case.pinned("restore", "2", pin(&head))), head);
    assert_eq!(
        fs::read(case.root.join("payload")).unwrap(),
        vec![b'x'; FILE_BYTES]
    );
}

#[test]
fn restore_rejects_wrong_keys_corruption_moved_and_occupied_paths() {
    let mut case = Case::new();
    fs::write(case.root.join("file"), vec![7; 80 * 1024]).unwrap();
    let good = receipt(case.snapshot("1", None));
    fail(
        case.pinned("restore", "1", pin(&good)),
        "destination already exists",
    );
    case.park_root("original");
    symlink("missing", &case.root).unwrap();
    fail(
        case.pinned("restore", "1", pin(&good)),
        "destination already exists",
    );
    assert_eq!(fs::read_link(&case.root).unwrap(), Path::new("missing"));
    fs::remove_file(&case.root).unwrap();

    let key_path = case.key.with_file_name("other-identity");
    let original_key = std::mem::replace(&mut case.key, key_path);
    success(case.call("keygen", &[]));
    fail(
        case.pinned("restore", "1", pin(&good)),
        "decrypt age envelope",
    );
    assert!(!case.root.exists());
    case.key = original_key;
    let different = case.root.with_file_name("moved");
    let original_path = std::mem::replace(&mut case.root, different);
    fail(
        case.pinned("restore", "1", pin(&good)),
        "snapshot data path mismatch",
    );
    assert!(!case.root.exists());
    case.root = original_path;
    fail(
        case.pinned("restore", "1", &"f".repeat(64)),
        "SHA-256 pin mismatch",
    );

    let artifact = case.artifact(1);
    let good_bytes = fs::read(&artifact).unwrap();
    let mut altered = good_bytes.clone();
    *altered.last_mut().unwrap() ^= 1;
    let mut extra = good_bytes.clone();
    extra.push(0);
    for broken in [&altered[..], &good_bytes[..good_bytes.len() - 1], &extra] {
        fs::remove_file(&artifact).unwrap();
        fs::write(&artifact, broken).unwrap();
        fs::set_permissions(&artifact, fs::Permissions::from_mode(0o400)).unwrap();
        fail(
            case.pinned("restore", "1", pin(&good)),
            "SHA-256 pin mismatch",
        );
        let output = case.pinned("restore", "1", &sha(broken));
        assert!(!output.status.success(), "corrupted ciphertext decrypted");
        assert!(output.stdout.is_empty());
        assert!(!case.root.exists());
        assert!(!fs::read_dir(case.temp.path()).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .as_encoded_bytes()
                .starts_with(b".restore-")
        }));
    }
    fs::remove_file(&artifact).unwrap();
    fs::write(&artifact, good_bytes).unwrap();
    fs::set_permissions(&artifact, fs::Permissions::from_mode(0o400)).unwrap();
    assert_eq!(receipt(case.pinned("restore", "1", pin(&good))), good);
}

#[test]
fn link_handling_preserves_internal_links_and_refuses_escapes() {
    let case = Case::new();
    let public = case.temp.path().join("outside");
    fs::write(&public, "out of tree").unwrap();
    let escape = case.root.join("escape");
    symlink(&public, &escape).unwrap();
    fail(case.snapshot("1", None), "external symlink");
    fs::remove_file(&escape).unwrap();
    symlink("../outside", &escape).unwrap();
    fail(case.snapshot("1", None), "unsafe symlink");
    fs::remove_file(&escape).unwrap();
    symlink(".", case.root.join("alias")).unwrap();
    symlink("alias/../outside", &escape).unwrap();
    fail(case.snapshot("1", None), "unsafe symlink");
    fs::remove_file(&escape).unwrap();
    fs::hard_link(&public, &escape).unwrap();
    fail(case.snapshot("1", None), "hard link reaches outside");
    fs::remove_file(&escape).unwrap();
    let socket = UnixListener::bind(&escape).unwrap();
    fail(case.snapshot("1", None), "unsupported file type");
    drop(socket);
    fs::remove_file(&escape).unwrap();
    assert!(!case.artifact(1).exists());

    let long = "filename".repeat(16);
    let other = case.root.join("other");
    fs::create_dir(&other).unwrap();
    fs::write(case.root.join(&long), "inside").unwrap();
    fs::hard_link(case.root.join(&long), other.join("hard")).unwrap();
    let relative = format!(".././{long}");
    symlink(&relative, other.join("relative")).unwrap();
    symlink(case.root.join(&long), other.join("absolute")).unwrap();
    let raw = OsString::from_vec(b"raw-\xFF".to_vec());
    fs::write(case.root.join(&raw), b"raw name").unwrap();
    let good = receipt(case.snapshot("1", None));
    case.park_root("original");
    assert_eq!(receipt(case.pinned("restore", "1", pin(&good))), good);
    assert_eq!(
        fs::metadata(case.root.join(&long)).unwrap().ino(),
        fs::metadata(other.join("hard")).unwrap().ino()
    );
    assert_eq!(
        fs::read_link(other.join("relative")).unwrap(),
        Path::new(&relative)
    );
    assert_eq!(
        fs::read_link(other.join("absolute")).unwrap(),
        case.root.join(long)
    );
    assert_eq!(fs::read(other.join("relative")).unwrap(), b"inside");
    assert_eq!(fs::read(case.root.join(raw)).unwrap(), b"raw name");
}

#[test]
fn concurrent_retries_publish_once_and_restore_without_replacement() {
    let case = Case::new();
    File::create(case.root.join("payload"))
        .unwrap()
        .set_len(64 * 1024)
        .unwrap();
    std::thread::scope(|scope| {
        let other = scope.spawn(|| receipt(case.snapshot("1", None)));
        let first = receipt(case.snapshot("1", None));
        assert_eq!(other.join().unwrap(), first);
        case.park_root("original");
        let other_case = &case;
        let digest = pin(&first).to_owned();
        let competing = scope.spawn(move || other_case.pinned("restore", "1", &digest));
        let this = case.pinned("restore", "1", pin(&first));
        let competing = competing.join().unwrap();
        assert_ne!(this.status.success(), competing.status.success());
        assert_eq!(
            receipt(if this.status.success() {
                this
            } else {
                competing
            }),
            first
        );
    });
    assert_eq!(
        fs::metadata(case.root.join("payload")).unwrap().len(),
        64 * 1024
    );
}
