use crate::{
    Generation, Paths, Pin, absent, open_regular, private_temp, rename_new, sync_dir, tree,
};
use age::{Decryptor, Encryptor, pq};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, BufReader, Read, Seek, Write},
    iter,
    os::unix::fs::PermissionsExt,
    path::Path,
};

const FORMAT: &str = "t3-boat-vault/1";
const MAX_HEADER: usize = 32 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Header {
    format: String,
    generation: u64,
    parent_sha256: Option<String>,
    data_root: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    generation: u64,
    parent_sha256: Option<String>,
    sha256: String,
    bytes: u64,
}

struct Checked {
    receipt: Receipt,
    plaintext: [u8; 32],
    tree: tree::Restore,
}

pub fn publish(paths: &Paths, generation: Generation, parent: Option<String>) -> Result<Receipt> {
    let number = generation.generation.get();
    ensure!(
        (number == 1) == parent.is_none(),
        "only generation 1 omits the parent pin"
    );
    let limit = ceiling(&generation);
    let key = crate::read_key(paths)?;
    if let Some(parent) = &parent {
        inspect_published(paths, number - 1, &key, limit, Some(parent), None)
            .context("verify parent generation")?;
    }

    let header = Header {
        format: FORMAT.into(),
        generation: number,
        parent_sha256: parent.clone(),
        data_root: paths
            .data_root
            .to_str()
            .context("non-UTF-8 data root")?
            .into(),
    };
    let temp = private_temp(&paths.vault_dir, ".snapshot-")?;
    {
        let recipient = key.to_public();
        let writer = Capped {
            output: temp.as_file(),
            remaining: limit,
        };
        let mut encrypted =
            Encryptor::with_recipients(iter::once(&recipient as &dyn age::Recipient))?
                .wrap_output(writer)?;
        let json = serde_json::to_vec(&header)?;
        ensure!(json.len() <= MAX_HEADER, "snapshot header is too large");
        encrypted.write_all(&(json.len() as u32).to_be_bytes())?;
        encrypted.write_all(&json)?;
        tree::capture(&paths.data_root, &mut encrypted)?;
        encrypted.finish()?;
    }
    temp.as_file()
        .set_permissions(fs::Permissions::from_mode(0o400))?;
    temp.as_file().sync_all().context("sync ciphertext")?;

    let mut file = open_regular(temp.path(), 0o400)?;
    let checked = inspect(paths, number, &key, &mut file, limit, None, None)
        .context("verify staged ciphertext readback")?;
    ensure!(
        checked.receipt.parent_sha256 == parent,
        "staged parent mismatch"
    );

    let receipt = match rename_new(temp.path(), &paths.artifact(number)) {
        Ok(()) => checked.receipt,
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
            let existing = inspect_published(paths, number, &key, limit, None, None)
                .context("verify existing generation")?;
            ensure!(
                existing.plaintext == checked.plaintext,
                "generation fork: the published parent or tree differs"
            );
            existing.receipt
        }
        Err(err) => return Err(err).context("publish generation"),
    };
    sync_dir(&paths.vault_dir)?;
    Ok(receipt)
}

pub fn verify(paths: &Paths, pin: Pin) -> Result<Receipt> {
    let key = crate::read_key(paths)?;
    Ok(inspect_pin(paths, &key, pin, None)?.receipt)
}

pub fn restore(paths: &Paths, pin: Pin) -> Result<Receipt> {
    absent(&paths.data_root)?;
    let parent = crate::parent(&paths.data_root);
    let key = crate::read_key(paths)?;
    let temp = tempfile::Builder::new()
        .prefix(".restore-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(parent)?;
    let candidate = temp.path().join("tree");
    let checked = inspect_pin(paths, &key, pin, Some(&candidate))?;
    checked.tree.finish(&candidate)?;
    sync_dir(temp.path())?;
    rename_new(&candidate, &paths.data_root).context("publish restored tree")?;
    sync_dir(parent)?;
    Ok(checked.receipt)
}

fn ceiling(generation: &Generation) -> u64 {
    generation.max_bytes.map_or(u64::MAX, |value| value.get())
}

fn inspect_pin(
    paths: &Paths,
    key: &pq::Identity,
    pin: Pin,
    stage: Option<&Path>,
) -> Result<Checked> {
    let checked = inspect_published(
        paths,
        pin.generation.generation.get(),
        key,
        ceiling(&pin.generation),
        Some(&pin.sha256),
        stage,
    )?;
    if let Some(expected) = pin.expect_environment {
        let archived = checked.tree.environment_id.as_deref();
        ensure!(
            archived.map(|id| id.strip_suffix(b"\n").unwrap_or(id)) == Some(expected.as_bytes()),
            "archived T3 environment ID missing or mismatched"
        );
    }
    Ok(checked)
}

fn inspect_published(
    paths: &Paths,
    generation: u64,
    key: &pq::Identity,
    limit: u64,
    pin: Option<&str>,
    stage: Option<&Path>,
) -> Result<Checked> {
    let mut file = open_regular(&paths.artifact(generation), 0o400)
        .with_context(|| format!("open generation {generation}"))?;
    inspect(paths, generation, key, &mut file, limit, pin, stage)
}

fn inspect(
    paths: &Paths,
    generation: u64,
    key: &pq::Identity,
    file: &mut File,
    limit: u64,
    pin: Option<&str>,
    stage: Option<&Path>,
) -> Result<Checked> {
    let size = file.metadata()?.len();
    ensure!(size <= limit, "ciphertext exceeds --max-bytes");
    let mut hash = Sha256::new();
    let bytes = io::copy(&mut file.take(size), &mut hash)?;
    let sha256 = format!("{:x}", hash.finalize());
    ensure!(bytes == size, "ciphertext changed during read");
    ensure!(pin.is_none_or(|pin| pin == sha256), "SHA-256 pin mismatch");

    file.rewind()?;
    let mut cipher = Hashed {
        input: file.take(size),
        hash: Sha256::new(),
    };
    let reader = BufReader::new(&mut cipher);
    let raw = Decryptor::new_buffered(reader)
        .context("read age envelope")?
        .decrypt(iter::once(key as &dyn age::Identity))
        .context("decrypt age envelope")?;
    let mut plain = Hashed {
        input: raw,
        hash: Sha256::new(),
    };
    let mut length = [0; 4];
    plain.read_exact(&mut length)?;
    let length = u32::from_be_bytes(length) as usize;
    ensure!(length <= MAX_HEADER, "invalid snapshot header size");
    let mut json = vec![0; length];
    plain.read_exact(&mut json)?;
    let header: Header = serde_json::from_slice(&json).context("invalid snapshot header")?;
    ensure!(
        header.format == FORMAT && header.generation == generation,
        "snapshot format or generation mismatch"
    );
    ensure!(
        (generation == 1 && header.parent_sha256.is_none())
            || (generation > 1
                && header
                    .parent_sha256
                    .as_deref()
                    .is_some_and(|pin| crate::digest(pin).is_ok())),
        "invalid snapshot parent"
    );
    ensure!(
        Path::new(&header.data_root) == paths.data_root,
        "snapshot data path mismatch"
    );
    let tree = tree::read(&mut plain, &paths.data_root, stage)?;
    let plaintext = plain.hash.finalize().into();
    drop(plain.input);
    let remaining = cipher.input.limit();
    ensure!(
        remaining == 0
            && format!("{:x}", cipher.hash.finalize()) == sha256
            && file.metadata()?.len() == size,
        "ciphertext changed during readback"
    );
    Ok(Checked {
        receipt: Receipt {
            generation,
            parent_sha256: header.parent_sha256,
            sha256,
            bytes,
        },
        plaintext,
        tree,
    })
}

struct Capped<W> {
    output: W,
    remaining: u64,
}

impl<W: Write> Write for Capped<W> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if data.len() as u64 > self.remaining {
            return Err(io::Error::other("ciphertext exceeds --max-bytes"));
        }
        let bytes = self.output.write(data)?;
        self.remaining -= bytes as u64;
        Ok(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.output.flush()
    }
}

struct Hashed<R> {
    input: R,
    hash: Sha256,
}

impl<R: Read> Read for Hashed<R> {
    fn read(&mut self, data: &mut [u8]) -> io::Result<usize> {
        let bytes = self.input.read(data)?;
        self.hash.update(&data[..bytes]);
        Ok(bytes)
    }
}
