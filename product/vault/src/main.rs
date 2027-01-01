mod snapshot;
mod tree;

use age::{pq, secrecy::ExposeSecret};
use anyhow::{Context, Result, ensure};
use clap::{Args, Parser, Subcommand};
use rustix::{
    fs::{CWD, RenameFlags, renameat_with},
    process::geteuid,
};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    num::NonZeroU64,
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};
use tempfile::{Builder, NamedTempFile};
use zeroize::Zeroizing;

#[derive(Parser)]
#[command(version, about)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Create an age identity in a new 0600 file.
    Keygen {
        #[command(flatten)]
        paths: Paths,
    },
    /// Publish or retry a full snapshot of a quiesced data root.
    Snapshot {
        #[command(flatten)]
        paths: Paths,
        #[command(flatten)]
        generation: Generation,
        /// Attest that all data-root writers are fenced and drained.
        #[arg(long, required = true)]
        quiesced: bool,
        /// Accepted SHA-256 of generation N-1. Omit for generation 1.
        #[arg(long, value_parser = digest)]
        parent_sha256: Option<String>,
    },
    /// Authenticate and read a pinned generation without installing it.
    Verify {
        #[command(flatten)]
        paths: Paths,
        #[command(flatten)]
        pin: Pin,
    },
    /// Install a pinned generation at its original, absent data path.
    Restore {
        #[command(flatten)]
        paths: Paths,
        #[command(flatten)]
        pin: Pin,
    },
}

#[derive(Args)]
struct Paths {
    /// Absolute path of the data root, or its absent name for restore.
    #[arg(long)]
    data_root: PathBuf,
    /// Existing private directory for encrypted artifacts.
    #[arg(long)]
    vault_dir: PathBuf,
    /// Absolute path of the age identity, outside both roots.
    #[arg(long)]
    key: PathBuf,
}

#[derive(Args)]
struct Generation {
    #[arg(long)]
    generation: NonZeroU64,
    /// Maximum ciphertext bytes per artifact read or written.
    #[arg(long)]
    max_bytes: Option<NonZeroU64>,
}

#[derive(Args)]
struct Pin {
    #[command(flatten)]
    generation: Generation,
    /// Independently accepted ciphertext SHA-256.
    #[arg(long, value_parser = digest)]
    sha256: String,
    /// Require the archived T3 environment ID to match this installation.
    #[arg(long, value_parser = environment_id)]
    expect_environment: Option<String>,
}

fn environment_id(value: &str) -> Result<String, &'static str> {
    if value.len() == 36
        && value != "00000000-0000-0000-0000-000000000000"
        && value.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
    {
        Ok(value.to_owned())
    } else {
        Err("expected a canonical T3 environment ID")
    }
}

fn digest(value: &str) -> Result<String, &'static str> {
    if value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(value.to_ascii_lowercase())
    } else {
        Err("expected 64 hexadecimal digits")
    }
}

impl Paths {
    fn checked(self) -> Result<Self> {
        let data_root = canonical_child(&self.data_root).context("invalid data root")?;
        let vault_dir = canonical_child(&self.vault_dir).context("invalid vault directory")?;
        let key = canonical_child(&self.key).context("invalid key path")?;
        ensure!(
            !vault_dir.starts_with(&data_root)
                && !data_root.starts_with(&vault_dir)
                && !key.starts_with(&data_root)
                && !key.starts_with(&vault_dir),
            "the vault, key and data root must be separate"
        );
        private_dir(&vault_dir).context("invalid vault directory")?;
        private_dir(parent(&key)).context("invalid key directory")?;
        Ok(Self {
            data_root,
            vault_dir,
            key,
        })
    }

    fn artifact(&self, generation: u64) -> PathBuf {
        self.vault_dir.join(format!("{generation}.tar.age"))
    }
}

fn parent(path: &Path) -> &Path {
    path.parent().expect("validated absolute child path")
}

fn canonical_child(path: &Path) -> Result<PathBuf> {
    ensure!(path.is_absolute(), "an absolute path is required");
    let name = path.file_name().context("expected a child path")?;
    ensure!(
        !path.as_os_str().as_encoded_bytes().ends_with(b"/.")
            && !path.as_os_str().as_encoded_bytes().ends_with(b"/"),
        "expected a path ending in a name"
    );
    let path = parent(path).canonicalize()?.join(name);
    ensure!(path.to_str().is_some(), "expected a UTF-8 root path");
    Ok(path)
}

fn private_dir(path: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(path)?;
    ensure!(
        meta.is_dir() && meta.uid() == geteuid().as_raw() && meta.mode() & 0o7777 == 0o700,
        "directory must be owned by the caller with mode 0700"
    );
    Ok(())
}

fn open_regular(path: &Path, mode: u32) -> Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags((rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32)
        .open(path)?;
    let meta = file.metadata()?;
    ensure!(
        meta.is_file()
            && meta.nlink() == 1
            && meta.uid() == geteuid().as_raw()
            && meta.mode() & 0o7777 == mode,
        "expected a caller-owned regular file with one link and mode {mode:04o}"
    );
    Ok(file)
}

fn private_temp(directory: &Path, prefix: &str) -> Result<NamedTempFile> {
    let file = Builder::new().prefix(prefix).tempfile_in(directory)?;
    file.as_file()
        .set_permissions(fs::Permissions::from_mode(0o600))?;
    Ok(file)
}

fn rename_new(from: &Path, to: &Path) -> io::Result<()> {
    renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE).map_err(Into::into)
}

fn sync_dir(path: &Path) -> Result<()> {
    File::open(path)?.sync_all().context("sync directory")
}

fn absent(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => anyhow::bail!("destination already exists"),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err.into()),
    }
}

fn keygen(paths: &Paths) -> Result<()> {
    absent(&paths.key)?;
    let mut temp = private_temp(parent(&paths.key), ".key-")?;
    let key = pq::Identity::generate().to_string();
    writeln!(temp, "{}", key.expose_secret())?;
    temp.as_file().sync_all()?;
    rename_new(temp.path(), &paths.key).context("publish key")?;
    sync_dir(parent(&paths.key))
}

fn read_key(paths: &Paths) -> Result<pq::Identity> {
    let mut bytes = Zeroizing::new(Vec::new());
    open_regular(&paths.key, 0o600)
        .context("open identity")?
        .take(256)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() < 256, "identity file is too large");
    std::str::from_utf8(&bytes)
        .ok()
        .and_then(|text| text.trim().parse().ok())
        .context("invalid age identity")
}

fn run(cli: Cli) -> Result<()> {
    let receipt = match cli.command {
        Command::Keygen { paths } => return keygen(&paths.checked()?),
        Command::Snapshot {
            paths,
            generation,
            quiesced,
            parent_sha256,
        } => {
            ensure!(quiesced, "explicit quiescence is required");
            snapshot::publish(&paths.checked()?, generation, parent_sha256)?
        }
        Command::Verify { paths, pin } => snapshot::verify(&paths.checked()?, pin)?,
        Command::Restore { paths, pin } => snapshot::restore(&paths.checked()?, pin)?,
    };
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &receipt)?;
    writeln!(stdout)?;
    stdout.flush()?;
    Ok(())
}

fn main() -> std::process::ExitCode {
    match run(Cli::parse()) {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("t3-boat-vault: {err:#}");
            std::process::ExitCode::FAILURE
        }
    }
}
