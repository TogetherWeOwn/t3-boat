use anyhow::{Context, Result, bail, ensure};
use rustix::fs::{
    AtFlags, CWD, Dir, FileType, Gid, Mode, OFlags, ResolveFlags, Stat, Timespec, Timestamps,
    UTIME_OMIT, Uid, chownat, fchown, fstat, futimens, open, openat2, readlinkat, statat,
    utimensat,
};
use std::{
    collections::HashMap,
    ffi::{OsStr, OsString},
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::{
        ffi::{OsStrExt, OsStringExt},
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt, symlink},
    },
    path::{Component, Path, PathBuf},
};
use tar::{Archive, Builder, EntryType, Header};

const DIR_FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);
const FILE_FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::NONBLOCK)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);
const WITHIN_ROOT: ResolveFlags = ResolveFlags::BENEATH
    .union(ResolveFlags::NO_SYMLINKS)
    .union(ResolveFlags::NO_XDEV);

struct HardLink {
    first: PathBuf,
    total: usize,
    seen: usize,
}

struct Capture<'a, W: Write> {
    archive: Builder<W>,
    root: &'a Path,
    device: u64,
    links: HashMap<u64, HardLink>,
}

pub fn capture<W: Write>(root: &Path, output: W) -> Result<()> {
    let directory = File::from(open(root, DIR_FLAGS, Mode::empty()).context("open data root")?);
    let meta = fstat(&directory)?;
    let mut capture = Capture {
        archive: Builder::new(output),
        root,
        device: meta.st_dev,
        links: HashMap::new(),
    };
    capture.directory(&directory, Path::new("."), meta)?;
    ensure!(
        capture.links.values().all(|link| link.total == link.seen),
        "hard link reaches outside the data root"
    );
    capture.archive.finish()?;
    Ok(())
}

impl<W: Write> Capture<'_, W> {
    fn directory(&mut self, fd: &File, path: &Path, meta: Stat) -> Result<()> {
        self.archive.append_data(
            &mut header(&meta, EntryType::Directory, 0)?,
            path,
            io::empty(),
        )?;
        let mut names = Dir::read_from(fd)?
            .map(|entry| Ok(OsString::from_vec(entry?.file_name().to_bytes().to_vec())))
            .collect::<io::Result<Vec<_>>>()?;
        names.retain(|name| name != "." && name != "..");
        names.sort_unstable();
        for name in names {
            let child = path.join(&name);
            let child = child.strip_prefix(".").unwrap_or(&child);
            self.entry(fd, &name, child)
                .with_context(|| format!("capture {}", child.display()))?;
        }
        check_stat(meta, fstat(fd)?)
    }

    fn entry(&mut self, parent: &File, name: &OsStr, path: &Path) -> Result<()> {
        let stat = statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)?;
        ensure!(stat.st_dev == self.device, "nested filesystem");
        match FileType::from_raw_mode(stat.st_mode) {
            FileType::Directory => {
                let fd = File::from(openat2(
                    parent,
                    name,
                    DIR_FLAGS,
                    Mode::empty(),
                    WITHIN_ROOT,
                )?);
                check_stat(stat, fstat(&fd)?)?;
                self.directory(&fd, path, stat)
            }
            FileType::RegularFile => self.regular(parent, name, path, stat),
            FileType::Symlink => {
                let target = readlinkat(parent, name, Vec::new())?;
                check_stat(stat, statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)?)?;
                check_symlink(
                    self.root,
                    path,
                    Path::new(OsStr::from_bytes(target.to_bytes())),
                )?;
                let mut header = header(&stat, EntryType::Symlink, 0)?;
                if target.to_bytes().len() > header.as_old().linkname.len() {
                    let mut long = Header::new_gnu();
                    long.set_entry_type(EntryType::GNULongLink);
                    long.set_size(target.as_bytes_with_nul().len() as u64);
                    long.set_mode(0o644);
                    self.archive.append_data(
                        &mut long,
                        "././@LongLink",
                        target.as_bytes_with_nul(),
                    )?;
                } else {
                    header.set_link_name_literal(target.to_bytes())?;
                }
                self.archive.append_data(&mut header, path, io::empty())?;
                Ok(())
            }
            _ => bail!("unsupported file type"),
        }
    }

    fn regular(&mut self, parent: &File, name: &OsStr, path: &Path, stat: Stat) -> Result<()> {
        let mut fd = File::from(openat2(
            parent,
            name,
            FILE_FLAGS,
            Mode::empty(),
            WITHIN_ROOT,
        )?);
        check_stat(stat, fstat(&fd)?)?;
        if stat.st_nlink > 1 {
            let total = usize::try_from(stat.st_nlink)?;
            let link = self.links.entry(stat.st_ino).or_insert_with(|| HardLink {
                first: path.into(),
                total,
                seen: 0,
            });
            link.seen += 1;
            if link.seen > 1 {
                self.archive.append_link(
                    &mut header(&stat, EntryType::Link, 0)?,
                    path,
                    &link.first,
                )?;
                return Ok(());
            }
        }
        let size = u64::try_from(stat.st_size)?;
        let mut bytes = (&mut fd).take(size);
        self.archive.append_data(
            &mut header(&stat, EntryType::Regular, size)?,
            path,
            &mut bytes,
        )?;
        ensure!(bytes.limit() == 0, "source file shrank");
        check_stat(stat, fstat(&fd)?)
    }
}

fn check_stat(before: Stat, after: Stat) -> Result<()> {
    ensure!(
        (
            before.st_dev,
            before.st_ino,
            before.st_mode,
            before.st_size,
            before.st_nlink
        ) == (
            after.st_dev,
            after.st_ino,
            after.st_mode,
            after.st_size,
            after.st_nlink
        ) && (
            before.st_ctime,
            before.st_ctime_nsec,
            before.st_mtime,
            before.st_mtime_nsec
        ) == (
            after.st_ctime,
            after.st_ctime_nsec,
            after.st_mtime,
            after.st_mtime_nsec
        ),
        "source changed during capture"
    );
    Ok(())
}

fn header(stat: &Stat, kind: EntryType, size: u64) -> Result<Header> {
    let mut header = Header::new_gnu();
    let mode = stat.st_mode & 0o7777;
    check_mode(mode, kind)?;
    header.set_mode(mode);
    header.set_uid(stat.st_uid.into());
    header.set_gid(stat.st_gid.into());
    header.set_mtime(u64::try_from(stat.st_mtime).unwrap_or_default());
    header.set_size(size);
    header.set_entry_type(kind);
    Ok(header)
}

fn check_mode(mode: u32, kind: EntryType) -> Result<()> {
    let mask = if kind == EntryType::Directory {
        0o3777
    } else {
        0o777
    };
    ensure!(mode & !mask == 0, "unsupported permission bits");
    Ok(())
}

// Leading '..' components are relative to the link's real parent. A '..'
// after another component could escape after Linux expands an intervening link.
fn check_symlink(root: &Path, path: &Path, target: &Path) -> Result<()> {
    let bytes = target.as_os_str().as_bytes();
    ensure!(
        !bytes.is_empty() && !bytes.contains(&0),
        "invalid symlink target"
    );
    let (target, mut depth) = if target.is_absolute() {
        (
            target
                .strip_prefix(root)
                .context("external symlink target")?,
            0,
        )
    } else {
        (target, path.components().count() - 1)
    };
    let mut normal = false;
    for component in target.components() {
        match component {
            Component::CurDir => (),
            Component::ParentDir if !normal && depth > 0 => depth -= 1,
            Component::Normal(_) => normal = true,
            _ => bail!("unsafe symlink target"),
        }
    }
    Ok(())
}

fn entry_path(bytes: &[u8]) -> Result<&Path> {
    ensure!(
        !bytes.contains(&0)
            && (bytes == b"."
                || bytes
                    .split(|&byte| byte == b'/')
                    .all(|part| { !part.is_empty() && part != b"." && part != b".." })),
        "unsafe tar path"
    );
    Ok(Path::new(OsStr::from_bytes(bytes)))
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Attributes {
    uid: u32,
    gid: u32,
    mode: u32,
    mtime: i64,
}

impl Attributes {
    fn read(header: &Header, kind: EntryType) -> Result<Self> {
        let mode = header.mode()?;
        check_mode(mode, kind)?;
        let uid = u32::try_from(header.uid()?)?;
        let gid = u32::try_from(header.gid()?)?;
        ensure!(uid != u32::MAX && gid != u32::MAX, "invalid owner");
        Ok(Self {
            uid,
            gid,
            mode,
            mtime: i64::try_from(header.mtime()?)?,
        })
    }

    fn times(self) -> Timestamps {
        Timestamps {
            last_access: Timespec {
                tv_sec: 0,
                tv_nsec: UTIME_OMIT,
            },
            last_modification: Timespec {
                tv_sec: self.mtime,
                tv_nsec: 0,
            },
        }
    }

    fn owner(self, current: &fs::Metadata) -> (Option<Uid>, Option<Gid>) {
        (
            (current.uid() != self.uid).then(|| Uid::from_raw(self.uid)),
            (current.gid() != self.gid).then(|| Gid::from_raw(self.gid)),
        )
    }

    fn apply(self, file: &File) -> Result<()> {
        let (uid, gid) = self.owner(&file.metadata()?);
        if uid.is_some() || gid.is_some() {
            fchown(file, uid, gid)?;
        }
        file.set_permissions(fs::Permissions::from_mode(self.mode))?;
        futimens(file, &self.times())?;
        file.sync_all()?;
        Ok(())
    }

    fn apply_link(self, path: &Path) -> Result<()> {
        let flags = AtFlags::SYMLINK_NOFOLLOW;
        let (uid, gid) = self.owner(&fs::symlink_metadata(path)?);
        if uid.is_some() || gid.is_some() {
            chownat(CWD, path, uid, gid, flags)?;
        }
        utimensat(CWD, path, &self.times(), flags)?;
        Ok(())
    }
}

pub struct Restore {
    directories: Vec<(PathBuf, Attributes)>,
    pub environment_id: Option<Vec<u8>>,
}

impl Restore {
    pub fn finish(self, stage: &Path) -> Result<()> {
        for (path, attr) in self.directories.into_iter().rev() {
            let fd = File::from(open(stage.join(path), DIR_FLAGS, Mode::empty())?);
            attr.apply(&fd)?;
        }
        Ok(())
    }
}

pub fn read<R: Read>(input: &mut R, root: &Path, stage: Option<&Path>) -> Result<Restore> {
    let mut archive = Archive::new(input);
    let mut seen: HashMap<PathBuf, (EntryType, Attributes)> = HashMap::new();
    let mut restore = Restore {
        directories: Vec::new(),
        environment_id: None,
    };
    for entry in archive.entries()? {
        let mut entry = entry?;
        let bytes = entry.path_bytes().into_owned();
        let path = entry_path(&bytes)?;
        let kind = entry.header().entry_type();
        let attr = Attributes::read(entry.header(), kind)?;
        if path == Path::new(".") {
            ensure!(
                seen.is_empty() && kind == EntryType::Directory,
                "invalid tar root"
            );
        } else {
            let parent = crate::parent(path);
            let parent = if parent.as_os_str().is_empty() {
                Path::new(".")
            } else {
                parent
            };
            ensure!(
                seen.get(parent)
                    .is_some_and(|(kind, _)| *kind == EntryType::Directory),
                "tar parent must be an earlier directory"
            );
        }
        ensure!(
            seen.insert(path.into(), (kind, attr)).is_none(),
            "duplicate tar entry"
        );
        ensure!(
            kind == EntryType::Regular || entry.size() == 0,
            "unexpected tar entry payload"
        );
        let target_path = stage.map(|stage| {
            if path == Path::new(".") {
                stage.to_owned()
            } else {
                stage.join(path)
            }
        });
        match kind {
            EntryType::Directory => {
                if let Some(target) = target_path {
                    DirBuilder::new().mode(0o700).create(target)?;
                    restore.directories.push((path.into(), attr));
                }
            }
            EntryType::Regular => {
                // Use the authenticated entry itself, never a path on the live host.
                // Replay the small prefix so restore preserves the original bytes.
                let mut prefix: &[u8] = &[];
                if path == Path::new(".t3/userdata/environment-id") && entry.size() <= 37 {
                    let id = restore.environment_id.insert(Vec::new());
                    entry.read_to_end(id)?;
                    prefix = id;
                }
                let mut contents = prefix.chain(&mut entry);
                let copied = if let Some(target) = target_path {
                    let mut file = OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .mode(0o600)
                        .open(target)?;
                    let copied = io::copy(&mut contents, &mut file)?;
                    attr.apply(&file)?;
                    copied
                } else {
                    io::copy(&mut contents, &mut io::sink())?
                };
                ensure!(copied == entry.size(), "incomplete tar file");
            }
            EntryType::Symlink => {
                let link = entry.link_name_bytes().context("missing symlink target")?;
                let link = Path::new(OsStr::from_bytes(&link));
                check_symlink(root, path, link)?;
                if let Some(target) = target_path {
                    symlink(link, &target)?;
                    attr.apply_link(&target)?;
                }
            }
            EntryType::Link => {
                let link = entry
                    .link_name_bytes()
                    .context("missing hard link target")?;
                let link = entry_path(&link)?;
                ensure!(
                    seen.get(link) == Some(&(EntryType::Regular, attr)),
                    "invalid hard link target"
                );
                if let Some((stage, target)) = stage.zip(target_path) {
                    fs::hard_link(stage.join(link), target)?;
                }
            }
            _ => bail!("unsupported tar entry type"),
        }
    }
    ensure!(!seen.is_empty(), "missing tar root");
    let input = archive.into_inner();
    let mut end = [0; 512];
    input
        .read_exact(&mut end)
        .context("missing tar end marker")?;
    ensure!(
        end == [0; 512] && input.read(&mut end[..1])? == 0,
        "unexpected bytes after tar"
    );
    Ok(restore)
}
