//! Workspace-scoped mutations. Never overwrite a destination and never
//! traverse a symbolic directory when performing explorer operations.
use serde::Serialize;
use std::{
    fs,
    io::Write,
    path::{Component, Path, PathBuf},
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub path: Option<String>,
    pub old_path: Option<String>,
    pub directory: bool,
}
pub struct Scope {
    root: PathBuf,
    alias: PathBuf,
    #[cfg(any(unix, windows))]
    directory: fs::File,
}
struct Parent {
    path: PathBuf,
    #[cfg(unix)]
    name: std::ffi::OsString,
    #[cfg(windows)]
    _guards: Vec<fs::File>,
    #[cfg(unix)]
    directory: fs::File,
}
fn error(error: impl std::fmt::Display) -> String {
    format!("Could not change the file: {error}")
}
#[cfg(windows)]
fn open_entry(path: &Path, share_mode: u32) -> std::io::Result<fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .access_mode(0)
        .share_mode(share_mode)
        .custom_flags(0x0200_0000 | 0x0020_0000) // BACKUP_SEMANTICS | OPEN_REPARSE_POINT
        .open(path)
}

#[cfg(windows)]
fn redirects(file: &fs::File) -> std::io::Result<bool> {
    use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    const FILE_ATTRIBUTE_TAG_INFO: i32 = 9;
    const NAME_SURROGATE: u32 = 0x2000_0000;
    #[repr(C)]
    struct AttributeTag {
        attributes: u32,
        tag: u32,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandleEx(
            handle: std::os::windows::io::RawHandle,
            class: i32,
            output: *mut AttributeTag,
            size: u32,
        ) -> i32;
    }
    if file.metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 {
        return Ok(false);
    }
    let mut info = AttributeTag {
        attributes: 0,
        tag: 0,
    };
    // SAFETY: the handle stays open and info is writable for the given size.
    if unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FILE_ATTRIBUTE_TAG_INFO,
            &mut info,
            std::mem::size_of::<AttributeTag>() as u32,
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error());
    }
    // Symlinks and junctions redirect path lookup. Cloud Files placeholders
    // are reparse points too, but do not redirect lookup to another path.
    Ok(info.tag & NAME_SURROGATE != 0)
}

#[cfg(windows)]
fn path_redirects(path: &Path) -> std::io::Result<bool> {
    match open_entry(path, 0x1 | 0x2 | 0x4) {
        Ok(file) => redirects(&file),
        Err(failure) if failure.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(failure) => Err(failure),
    }
}

#[cfg(windows)]
fn locked_directory(path: &Path) -> Result<fs::File, String> {
    // Denying delete sharing keeps every opened ancestor stable until the
    // operation returns. OPEN_REPARSE_POINT inspects junctions themselves.
    let file = open_entry(path, 0x1 | 0x2).map_err(error)?;
    if redirects(&file).map_err(error)? || !file.metadata().map_err(error)?.is_dir() {
        return Err("Linked folders cannot be changed through the explorer.".into());
    }
    Ok(file)
}

#[cfg(windows)]
pub fn read_windows_file(path: &Path) -> std::io::Result<fs::File> {
    // Hold the final entry stable between the tag check and opening for data.
    // Opening for data without OPEN_REPARSE_POINT lets Cloud Files hydrate.
    let entry = open_entry(path, 0x1 | 0x2)?;
    if redirects(&entry)? {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "The file was replaced by a link.",
        ));
    }
    fs::File::open(path)
}
impl Scope {
    fn ensure_attached(&self) -> Result<(), String> {
        #[cfg(any(unix, windows))]
        {
            let held = same_file::Handle::from_file(self.directory.try_clone().map_err(error)?)
                .map_err(error)?;
            let current = same_file::Handle::from_path(&self.root).map_err(error)?;
            if held != current {
                return Err(
                    "The workspace folder moved or was replaced. Reopen it before changing files."
                        .into(),
                );
            }
        }
        Ok(())
    }
    pub fn validated_source(&self, path: &Path) -> Result<PathBuf, String> {
        self.ensure_attached()?;
        let source = self.parent(path)?;
        let canonical = source.path.canonicalize().map_err(error)?;
        if !canonical.starts_with(&self.root) {
            return Err("Choose a path inside the open workspace.".into());
        }
        Ok(canonical)
    }
    pub fn new(root: &Path) -> Result<Self, String> {
        #[cfg(not(windows))]
        let expected = fs::symlink_metadata(root).map_err(error)?;
        #[cfg(windows)]
        let linked = path_redirects(root).map_err(error)?;
        #[cfg(not(windows))]
        let linked = expected.file_type().is_symlink();
        if linked {
            return Err("The workspace folder was replaced by a link. Reopen the folder before changing files.".into());
        }
        let canonical = root.canonicalize().map_err(error)?;
        if !canonical.is_dir() {
            return Err("Open a workspace folder first.".into());
        }
        #[cfg(unix)]
        let directory = {
            use std::os::unix::fs::MetadataExt;
            let directory = rustix::fs::open(
                &canonical,
                rustix::fs::OFlags::RDONLY
                    | rustix::fs::OFlags::DIRECTORY
                    | rustix::fs::OFlags::NOFOLLOW
                    | rustix::fs::OFlags::CLOEXEC,
                rustix::fs::Mode::empty(),
            )
            .map(fs::File::from)
            .map_err(error)?;
            let opened = directory.metadata().map_err(error)?;
            if opened.dev() != expected.dev() || opened.ino() != expected.ino() {
                return Err("The workspace folder changed while opening. Try again.".into());
            }
            directory
        };
        Ok(Self {
            #[cfg(unix)]
            directory,
            #[cfg(windows)]
            directory: locked_directory(&canonical)?,
            root: canonical,
            alias: root.to_path_buf(),
        })
    }
    fn parent(&self, path: &Path) -> Result<Parent, String> {
        let relative = path
            .strip_prefix(&self.root)
            .or_else(|_| path.strip_prefix(&self.alias))
            .map_err(|_| "Choose a path inside the open workspace.".to_string())?;
        let parts: Vec<_> = relative.components().collect();
        if parts.is_empty() || parts.iter().any(|p| !matches!(p, Component::Normal(_))) {
            return Err("The workspace root and parent paths cannot be changed.".into());
        }
        let name = parts.last().unwrap().as_os_str().to_os_string();
        let mut parent = self.root.clone();
        #[cfg(windows)]
        let mut guards = vec![self.directory.try_clone().map_err(error)?];
        #[cfg(unix)]
        let mut handle = self.directory.try_clone().map_err(error)?;
        for part in &parts[..parts.len() - 1] {
            parent.push(part.as_os_str());
            #[cfg(unix)]
            {
                handle = rustix::fs::openat(
                    &handle,
                    part.as_os_str(),
                    rustix::fs::OFlags::RDONLY
                        | rustix::fs::OFlags::DIRECTORY
                        | rustix::fs::OFlags::NOFOLLOW
                        | rustix::fs::OFlags::CLOEXEC,
                    rustix::fs::Mode::empty(),
                )
                .map(fs::File::from)
                .map_err(error)?;
            }
            #[cfg(windows)]
            guards.push(locked_directory(&parent)?);
            #[cfg(not(any(unix, windows)))]
            {
                let metadata = fs::symlink_metadata(&parent).map_err(error)?;
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err("Linked folders cannot be changed through the explorer.".into());
                }
            }
        }
        let target = parent.join(&name);
        #[cfg(windows)]
        let linked = path_redirects(&target).map_err(error)?;
        #[cfg(not(windows))]
        let linked =
            fs::symlink_metadata(&target).is_ok_and(|metadata| metadata.file_type().is_symlink());
        if linked {
            return Err("Linked files and folders cannot be changed through the explorer.".into());
        }
        Ok(Parent {
            path: target,
            #[cfg(unix)]
            name,
            #[cfg(windows)]
            _guards: guards,
            #[cfg(unix)]
            directory: handle,
        })
    }
}
impl Parent {
    fn create(&self) -> Result<fs::File, String> {
        #[cfg(unix)]
        {
            rustix::fs::openat(
                &self.directory,
                &self.name,
                rustix::fs::OFlags::WRONLY
                    | rustix::fs::OFlags::CREATE
                    | rustix::fs::OFlags::EXCL
                    | rustix::fs::OFlags::NOFOLLOW
                    | rustix::fs::OFlags::CLOEXEC,
                rustix::fs::Mode::from_raw_mode(0o666),
            )
            .map(fs::File::from)
            .map_err(error)
        }
        #[cfg(not(unix))]
        {
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&self.path)
                .map_err(error)
        }
    }
    fn read(&self) -> Result<fs::File, String> {
        #[cfg(unix)]
        {
            rustix::fs::openat(
                &self.directory,
                &self.name,
                rustix::fs::OFlags::RDONLY
                    | rustix::fs::OFlags::NOFOLLOW
                    | rustix::fs::OFlags::CLOEXEC,
                rustix::fs::Mode::empty(),
            )
            .map(fs::File::from)
            .map_err(error)
        }
        #[cfg(windows)]
        {
            read_windows_file(&self.path).map_err(error)
        }
        #[cfg(not(any(unix, windows)))]
        {
            fs::File::open(&self.path).map_err(error)
        }
    }
    fn mkdir(&self) -> Result<(), String> {
        #[cfg(unix)]
        {
            rustix::fs::mkdirat(
                &self.directory,
                &self.name,
                rustix::fs::Mode::from_raw_mode(0o777),
            )
            .map_err(error)
        }
        #[cfg(not(unix))]
        {
            fs::create_dir(&self.path).map_err(error)
        }
    }
    fn remove_created_file(&self) {
        #[cfg(unix)]
        {
            let _ = rustix::fs::unlinkat(&self.directory, &self.name, rustix::fs::AtFlags::empty());
        }
        #[cfg(not(unix))]
        {
            let _ = fs::remove_file(&self.path);
        }
    }
    fn sync(&self) {
        #[cfg(unix)]
        {
            let _ = self.directory.sync_all();
        }
    }
}
#[cfg(unix)]
fn rename_anchored(from: &Parent, to: &Parent) -> std::io::Result<()> {
    rustix::fs::renameat_with(
        &from.directory,
        &from.name,
        &to.directory,
        &to.name,
        rustix::fs::RenameFlags::NOREPLACE,
    )
    .map_err(std::io::Error::from)
}

#[cfg(unix)]
fn move_no_replace(from: &Parent, to: &Parent) -> Result<(), String> {
    rename_anchored(from, to).map_err(|failure| {
        format!("Could not move without replacing another item (cross-filesystem moves are not supported): {failure}")
    })
}
#[cfg(windows)]
fn move_no_replace(from: &Parent, to: &Parent) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileW(existing: *const u16, destination: *const u16) -> i32;
    }
    let from: Vec<u16> = from.path.as_os_str().encode_wide().chain(Some(0)).collect();
    let to: Vec<u16> = to.path.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: both arguments are valid, NUL-terminated UTF-16 strings retained
    // across the synchronous call. MoveFileW refuses existing destinations.
    if unsafe { MoveFileW(from.as_ptr(), to.as_ptr()) } == 0 {
        Err(error(std::io::Error::last_os_error()))
    } else {
        Ok(())
    }
}
#[cfg(not(any(unix, windows)))]
fn move_no_replace(_: &Parent, _: &Parent) -> Result<(), String> {
    Err("Moving files is unsupported on this platform.".into())
}

fn move_exclusive(from: &Parent, to: &Parent) -> Result<(), String> {
    let failure = match move_no_replace(from, to) {
        Ok(()) => return Ok(()),
        Err(failure) => failure,
    };
    let from_name = from.path.file_name().unwrap_or_default();
    let to_name = to.path.file_name().unwrap_or_default();
    if !same_file::is_same_file(from.path.parent().unwrap(), to.path.parent().unwrap())
        .unwrap_or(false)
        || from_name == to_name
        || from_name.to_string_lossy().to_lowercase() != to_name.to_string_lossy().to_lowercase()
        || !same_file::is_same_file(&from.path, &to.path).unwrap_or(false)
    {
        return Err(failure);
    }
    let entries: Vec<_> = fs::read_dir(from.path.parent().unwrap())
        .map_err(error)?
        .flatten()
        .map(|e| e.file_name())
        .collect();
    // Two actual directory entries (including hard links) are a collision,
    // even if their names differ only by case on a case-sensitive volume.
    if entries.iter().any(|n| n == from_name) && entries.iter().any(|n| n == to_name) {
        return Err(failure);
    }
    let temporary_name = format!(".folio-rename-{}", crate::workspace::fresh_id());
    let temporary = Parent {
        path: from.path.parent().unwrap().join(&temporary_name),
        #[cfg(unix)]
        name: temporary_name.into(),
        #[cfg(unix)]
        directory: from.directory.try_clone().map_err(error)?,
        #[cfg(windows)]
        _guards: from
            ._guards
            .iter()
            .map(fs::File::try_clone)
            .collect::<std::io::Result<Vec<_>>>()
            .map_err(error)?,
    };
    move_no_replace(from, &temporary)?;
    if let Err(failure) = move_no_replace(&temporary, to) {
        if move_no_replace(&temporary, from).is_err() {
            return Err(format!(
                "{failure}. The original is preserved at {}",
                temporary.path.display()
            ));
        }
        return Err(failure);
    }
    Ok(())
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
const TRASH_PATH_ENCODE: &percent_encoding::AsciiSet =
    &percent_encoding::NON_ALPHANUMERIC.remove(b'/');

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn trash_at(
    source: &Parent,
    scope: &Scope,
    restore_location: Option<&Path>,
) -> std::io::Result<()> {
    use std::io::Error;
    let trash_root = &scope.root;
    let files_path = if restore_location.is_some() {
        for name in ["files", "info"] {
            let directory =
                open_trash_child(&scope.directory, name, Some(rustix::fs::Mode::RWXU), false)?;
            check_private_trash(&directory)?;
        }
        trash_root.join("files")
    } else {
        trash_root.to_path_buf()
    };
    let nonce = crate::workspace::fresh_id();
    let original_name = source.name.to_string_lossy();
    let name = if original_name.len() <= 180 {
        format!("{original_name}-{nonce}")
    } else {
        nonce
    };
    let target = scope
        .parent(&files_path.join(&name))
        .map_err(Error::other)?;
    let info = if let Some(restore_location) = restore_location {
        let info = scope
            .parent(&trash_root.join("info").join(format!("{name}.trashinfo")))
            .map_err(Error::other)?;
        let mut file = info.create().map_err(Error::other)?;
        let location = percent_encoding::percent_encode(
            restore_location.as_os_str().as_encoded_bytes(),
            TRASH_PATH_ENCODE,
        );
        let date = chrono::Local::now().format("%Y-%m-%dT%H:%M:%S");
        let text = format!("[Trash Info]\nPath={location}\nDeletionDate={date}\n");
        if let Err(failure) = file
            .write_all(text.as_bytes())
            .and_then(|_| file.sync_all())
        {
            info.remove_created_file();
            return Err(failure);
        }
        info.sync();
        Some(info)
    } else {
        None
    };
    if let Err(failure) = rename_anchored(source, &target) {
        if let Some(info) = info {
            info.remove_created_file();
            info.sync();
        }
        return Err(failure);
    }
    source.sync();
    target.sync();
    Ok(())
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn open_trash_child(
    parent: &fs::File,
    name: &str,
    create_mode: Option<rustix::fs::Mode>,
    search_only: bool,
) -> std::io::Result<fs::File> {
    use rustix::fs::{mkdirat, openat, Mode, OFlags};
    if let Some(mode) = create_mode {
        match mkdirat(parent, name, mode) {
            Ok(()) | Err(rustix::io::Errno::EXIST) => (),
            Err(failure) => return Err(failure.into()),
        }
    }
    let mut flags = OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    if search_only {
        #[cfg(target_os = "linux")]
        flags.insert(OFlags::PATH);
        #[cfg(target_os = "macos")]
        flags.insert(OFlags::from_bits_retain(libc::O_SEARCH as u32));
    }
    openat(parent, name, flags, Mode::empty())
        .map(fs::File::from)
        .map_err(std::io::Error::from)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn trash_uid() -> u32 {
    // SAFETY: geteuid has no arguments and returns this process's effective UID.
    unsafe { libc::geteuid() }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn check_private_trash(directory: &fs::File) -> std::io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    let metadata = directory.metadata()?;
    if metadata.uid() != trash_uid() || metadata.mode() & 0o022 != 0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "The trash directory is not controlled by the current user.",
        ));
    }
    Ok(())
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn trash_home(
    source: &Parent,
    trash_root: &Path,
    restore_location: Option<&Path>,
) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(trash_root)?;
    let scope = Scope::new(trash_root).map_err(std::io::Error::other)?;
    check_private_trash(&scope.directory)?;
    trash_at(source, &scope, restore_location)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn volume_scope(source: &Parent) -> Result<Scope, String> {
    use std::os::unix::fs::MetadataExt;
    let mut path = source
        .path
        .parent()
        .ok_or("The source has no parent directory.")?;
    let mut directory = source.directory.try_clone().map_err(error)?;
    let held =
        same_file::Handle::from_file(directory.try_clone().map_err(error)?).map_err(error)?;
    if held != same_file::Handle::from_path(path).map_err(error)? {
        return Err("The folder moved while selecting a trash directory.".into());
    }
    let device = directory.metadata().map_err(error)?.dev();
    #[cfg(target_os = "linux")]
    let mount = mount_id(&directory);
    while let Some(parent_path) = path.parent() {
        let parent = open_trash_child(&directory, "..", None, true).map_err(error)?;
        if parent.metadata().map_err(error)?.dev() != device {
            break;
        }
        #[cfg(target_os = "linux")]
        if mount.is_some() && mount != mount_id(&parent) {
            break;
        }
        directory = parent;
        path = parent_path;
    }
    Ok(Scope {
        root: path.to_path_buf(),
        alias: path.to_path_buf(),
        directory,
    })
}

#[cfg(target_os = "linux")]
fn mount_id(directory: &fs::File) -> Option<u64> {
    use rustix::fs::{statx, AtFlags, StatxFlags};
    let stat = statx(directory, "", AtFlags::EMPTY_PATH, StatxFlags::MNT_ID).ok()?;
    StatxFlags::from_bits_truncate(stat.stx_mask)
        .contains(StatxFlags::MNT_ID)
        .then_some(stat.stx_mnt_id)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn shared_trash(
    volume: &Scope,
    directory: &str,
    create_mode: Option<rustix::fs::Mode>,
    uid: &str,
) -> std::io::Result<Scope> {
    use std::os::unix::fs::MetadataExt;
    let shared = open_trash_child(&volume.directory, directory, create_mode, true)?;
    if shared.metadata()?.mode() & 0o1000 == 0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "The shared trash directory is missing its sticky bit.",
        ));
    }
    private_trash(&shared, &volume.root.join(directory), uid)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn private_trash(parent: &fs::File, path: &Path, name: &str) -> std::io::Result<Scope> {
    use std::os::unix::fs::MetadataExt;
    let directory = open_trash_child(parent, name, Some(rustix::fs::Mode::RWXU), false)?;
    check_private_trash(&directory)?;
    if directory.metadata()?.mode() & 0o077 != 0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "The volume trash directory is accessible to other users.",
        ));
    }
    let root = path.join(name);
    Ok(Scope {
        alias: root.clone(),
        root,
        directory,
    })
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn trash_volume(source: &Parent, volume: &Scope) -> Result<(), String> {
    let uid = trash_uid().to_string();
    #[cfg(target_os = "linux")]
    let (scope, restore_location) = (
        shared_trash(volume, ".Trash", None, &uid)
            .or_else(|_| private_trash(&volume.directory, &volume.root, &format!(".Trash-{uid}")))
            .map_err(error)?,
        Some(source.path.strip_prefix(&volume.root).map_err(error)?),
    );
    #[cfg(target_os = "macos")]
    let (scope, restore_location) = (
        shared_trash(
            volume,
            ".Trashes",
            Some(rustix::fs::Mode::from_raw_mode(0o1333)),
            &uid,
        )
        .map_err(error)?,
        None,
    );
    trash_at(source, &scope, restore_location).map_err(error)
}

fn trash_scoped(source: &Parent) -> Result<(), String> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        use std::os::unix::fs::MetadataExt;
        #[cfg(target_os = "linux")]
        let (home, location) = (
            std::env::var_os("XDG_DATA_HOME")
                .filter(|value| Path::new(value).is_absolute())
                .map(PathBuf::from)
                .or_else(|| {
                    std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share"))
                })
                .map(|data| data.join("Trash")),
            Some(source.path.as_path()),
        );
        #[cfg(target_os = "macos")]
        let (home, location) = (
            std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".Trash")),
            None,
        );
        let Some(home) = home else {
            return trash_volume(source, &volume_scope(source)?);
        };
        let source_device = source.directory.metadata().map_err(error)?.dev();
        // The home trash can be inaccessible or absent. Check its nearest
        // existing ancestor to choose the volume trash before creating it.
        if home
            .ancestors()
            .find_map(|ancestor| fs::metadata(ancestor).ok())
            .is_some_and(|metadata| metadata.dev() != source_device)
        {
            return trash_volume(source, &volume_scope(source)?);
        }
        match trash_home(source, &home, location) {
            Ok(()) => Ok(()),
            Err(failure) if failure.raw_os_error() == Some(libc::EXDEV) => {
                trash_volume(source, &volume_scope(source)?)
            }
            Err(failure) => Err(error(failure)),
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        trash::delete(&source.path).map_err(error)
    }
}

impl Scope {
    pub fn perform(
        &self,
        action: &str,
        path: &Path,
        destination: Option<&Path>,
        content: Option<&str>,
    ) -> Result<Outcome, String> {
        if content.is_some_and(|value| value.len() as u64 > crate::document::MAX_DOCUMENT_BYTES) {
            return Err("The copy exceeds the document size limit.".into());
        }
        self.ensure_attached()?;
        let scope = self;
        let source = scope.parent(path)?;
        let mut outcome = Outcome {
            path: Some(source.path.to_string_lossy().into()),
            old_path: None,
            directory: false,
        };
        match action {
            "new-file" => {
                source.create()?.sync_all().map_err(error)?;
            }
            "new-folder" => {
                source.mkdir()?;
                outcome.directory = true;
            }
            "duplicate" => {
                let target =
                    scope.parent(destination.ok_or("Choose a destination for the copy.")?)?;
                let mut original = source.read()?;
                let metadata = original.metadata().map_err(error)?;
                if !metadata.is_file() {
                    return Err("Duplicate currently supports files.".into());
                }
                if content.is_none() && metadata.len() > crate::document::MAX_DOCUMENT_BYTES {
                    return Err("The copy exceeds the document size limit.".into());
                }
                let mut copy = target.create()?;
                let copied = (|| -> Result<(), String> {
                    if let Some(content) = content {
                        copy.write_all(content.as_bytes()).map_err(error)?;
                    } else {
                        use std::io::Read;
                        let max = crate::document::MAX_DOCUMENT_BYTES;
                        let written = std::io::copy(
                            &mut std::io::Read::by_ref(&mut original).take(max + 1),
                            &mut copy,
                        )
                        .map_err(error)?;
                        if written > max {
                            return Err("The copy exceeds the document size limit.".into());
                        }
                    }
                    copy.sync_all().map_err(error)
                })();
                if let Err(failure) = copied {
                    drop(copy);
                    target.remove_created_file();
                    return Err(failure);
                }
                target.sync();
                outcome.path = Some(target.path.to_string_lossy().into());
            }
            "move" | "rename" => {
                let target = scope.parent(destination.ok_or("Choose a destination.")?)?;
                let metadata = fs::symlink_metadata(&source.path).map_err(error)?;
                outcome.directory = metadata.is_dir();
                if target.path == source.path {
                    return Ok(outcome);
                }
                if outcome.directory
                    && target.path.ancestors().skip(1).any(|ancestor| {
                        same_file::is_same_file(ancestor, &source.path).unwrap_or(false)
                    })
                {
                    return Err("A folder cannot be moved into itself.".into());
                }
                move_exclusive(&source, &target)?;
                target.sync();
                outcome.old_path = Some(source.path.to_string_lossy().into());
                outcome.path = Some(target.path.to_string_lossy().into());
            }
            "trash" => {
                outcome.directory = fs::symlink_metadata(&source.path).map_err(error)?.is_dir();
                trash_scoped(&source).map_err(|failure| format!("Could not move to the system trash; no permanent deletion was attempted: {failure}"))?;
                outcome.old_path = outcome.path.take();
            }
            _ => return Err("Unknown explorer operation.".into()),
        }
        source.sync();
        Ok(outcome)
    }
}

#[cfg(test)]
fn perform(
    root: &Path,
    action: &str,
    path: &Path,
    destination: Option<&Path>,
    content: Option<&str>,
) -> Result<Outcome, String> {
    Scope::new(root)?.perform(action, path, destination, content)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn create_duplicate_and_move_never_replace_existing_files() {
        let root = tempfile::tempdir().unwrap();
        let a = root.path().join("a.md");
        perform(root.path(), "new-file", &a, None, None).unwrap();
        std::fs::write(&a, "original").unwrap();
        assert!(perform(root.path(), "new-file", &a, None, None).is_err());
        let b = root.path().join("b.md");
        perform(root.path(), "duplicate", &a, Some(&b), None).unwrap();
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "original");
        assert!(perform(root.path(), "move", &a, Some(&b), None).is_err());
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "original");
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "original");
    }
    #[test]
    fn directory_move_preserves_descendants_and_rejects_descendant_destination() {
        let root = tempfile::tempdir().unwrap();
        let a = root.path().join("notes");
        perform(root.path(), "new-folder", &a, None, None).unwrap();
        std::fs::write(a.join("one.md"), "one").unwrap();
        assert!(perform(root.path(), "move", &a, Some(&a.join("child")), None).is_err());
        let case_alias = root.path().join("NOTES");
        if case_alias.is_dir() {
            let result = perform(
                root.path(),
                "move",
                &a,
                Some(&case_alias.join("child")),
                None,
            );
            assert_eq!(
                result.err().as_deref(),
                Some("A folder cannot be moved into itself.")
            );
        }
        let b = root.path().join("renamed");
        perform(root.path(), "move", &a, Some(&b), None).unwrap();
        assert_eq!(std::fs::read_to_string(b.join("one.md")).unwrap(), "one");
        assert!(!a.exists());
    }
    #[test]
    fn case_only_rename_preserves_file_on_insensitive_filesystems() {
        let root = tempfile::tempdir().unwrap();
        let old = root.path().join("Case.md");
        let new = root.path().join("case.md");
        fs::write(&old, "value").unwrap();
        perform(root.path(), "rename", &old, Some(&new), None).unwrap();
        assert_eq!(fs::read_to_string(&new).unwrap(), "value");
        assert!(fs::read_dir(root.path())
            .unwrap()
            .flatten()
            .any(|e| e.file_name() == "case.md"));
    }
    #[test]
    fn duplicate_enforces_document_size_limit_when_copying_from_disk() {
        let root = tempfile::tempdir().unwrap();
        let oversized = root.path().join("huge.md");
        let file = fs::File::create(&oversized).unwrap();
        file.set_len(crate::document::MAX_DOCUMENT_BYTES + 1)
            .unwrap();
        drop(file);
        let destination = root.path().join("copy.md");
        let failure = perform(
            root.path(),
            "duplicate",
            &oversized,
            Some(&destination),
            None,
        )
        .err()
        .unwrap();
        assert!(failure.contains("size limit"), "{failure}");
        assert!(!destination.exists());
    }

    #[test]
    fn paths_outside_the_workspace_and_root_mutation_are_refused() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        assert!(perform(
            root.path(),
            "new-file",
            &outside.path().join("bad.md"),
            None,
            None
        )
        .is_err());
        assert!(perform(
            root.path(),
            "move",
            root.path(),
            Some(&outside.path().join("moved")),
            None
        )
        .is_err());
        assert!(perform(
            root.path(),
            "new-file",
            &root.path().join("../bad.md"),
            None,
            None
        )
        .is_err());
    }
    #[cfg(unix)]
    #[test]
    fn a_replaced_workspace_root_cannot_authorize_outside_mutation() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("workspace");
        fs::create_dir(&root).unwrap();
        let scope = Scope::new(&root).unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("a.md"), "outside").unwrap();
        fs::rename(&root, temp.path().join("moved-root")).unwrap();
        std::os::unix::fs::symlink(outside.path(), &root).unwrap();
        assert!(scope
            .perform("trash", &root.join("a.md"), None, None)
            .is_err());
        assert!(scope
            .perform("new-file", &root.join("new.md"), None, None)
            .is_err());
        assert_eq!(
            fs::read_to_string(outside.path().join("a.md")).unwrap(),
            "outside"
        );
        assert!(!outside.path().join("new.md").exists());
    }
    #[cfg(unix)]
    #[test]
    fn symlink_ancestors_and_symlink_targets_are_refused() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), root.path().join("escape")).unwrap();
        assert!(perform(
            root.path(),
            "new-file",
            &root.path().join("escape/bad.md"),
            None,
            None
        )
        .is_err());
        assert!(perform(
            root.path(),
            "duplicate",
            &root.path().join("escape"),
            Some(&root.path().join("copy.md")),
            None
        )
        .is_err());
        assert!(!outside.path().join("bad.md").exists());
    }

    #[cfg(windows)]
    #[test]
    fn windows_symlinks_cannot_redirect_workspace_operations() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let link = root.path().join("alias");
        if let Err(failure) = std::os::windows::fs::symlink_dir(outside.path(), &link) {
            if failure.raw_os_error() == Some(1314) {
                return; // The Windows runner lacks the symlink privilege.
            }
            panic!("{failure}");
        }
        assert!(path_redirects(&link).unwrap());
        assert!(perform(
            root.path(),
            "new-file",
            &link.join("outside.md"),
            None,
            None
        )
        .is_err());
        assert!(!outside.path().join("outside.md").exists());
    }
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod trash_tests {
    use super::*;
    #[test]
    fn anchored_trash_moves_original_and_records_its_restore_location() {
        let root = tempfile::tempdir().unwrap();
        let trash = tempfile::tempdir().unwrap();
        let dir = root.path().join("notes");
        fs::create_dir(&dir).unwrap();
        let path = dir.join("a.md");
        fs::write(&path, "original").unwrap();
        // The temporary directory may have a symlinked ancestor (e.g. /var on macOS).
        let restore_path = path.canonicalize().unwrap();
        let scope = Scope::new(root.path()).unwrap();
        let source = scope.parent(&path).unwrap();
        let external = tempfile::tempdir().unwrap();
        fs::write(external.path().join("a.md"), "external").unwrap();
        fs::rename(&dir, root.path().join("moved")).unwrap();
        std::os::unix::fs::symlink(external.path(), &dir).unwrap();
        trash_home(&source, trash.path(), Some(&source.path)).unwrap();
        assert_eq!(
            fs::read_to_string(external.path().join("a.md")).unwrap(),
            "external"
        );
        let files: Vec<_> = fs::read_dir(trash.path().join("files"))
            .unwrap()
            .flatten()
            .collect();
        assert_eq!(files.len(), 1);
        assert_eq!(fs::read_to_string(files[0].path()).unwrap(), "original");
        let info = fs::read_dir(trash.path().join("info"))
            .unwrap()
            .flatten()
            .next()
            .unwrap();
        let text = fs::read_to_string(info.path()).unwrap();
        assert!(text.contains("[Trash Info]"));
        assert!(text.contains("DeletionDate="));
        let encoded_path = percent_encoding::percent_encode(
            restore_path.as_os_str().as_encoded_bytes(),
            TRASH_PATH_ENCODE,
        )
        .to_string();
        assert!(
            encoded_path.contains('/') && !encoded_path.contains("%2F"),
            "FreeDesktop trashinfo Path= must preserve '/' separators: {encoded_path}"
        );
        assert!(text.contains(&format!("Path={encoded_path}\n")));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn different_mount_uses_a_volume_relative_restore_location() {
        use std::os::unix::fs::MetadataExt;
        let Ok(root) = tempfile::tempdir_in("/dev/shm") else {
            return;
        };
        let home = tempfile::tempdir().unwrap();
        let scope = Scope::new(root.path()).unwrap();
        let path = root.path().join("note #1.md");
        fs::write(&path, "original").unwrap();
        let source = scope.parent(&path).unwrap();
        let home_directory = fs::File::open(home.path()).unwrap();
        if source.directory.metadata().unwrap().dev() == home_directory.metadata().unwrap().dev()
            && mount_id(&source.directory) == mount_id(&home_directory)
        {
            return;
        }
        let failure = trash_home(&source, home.path(), Some(&source.path)).unwrap_err();
        assert_eq!(failure.raw_os_error(), Some(libc::EXDEV));
        assert!(path.exists());
        assert_eq!(fs::read_dir(home.path().join("info")).unwrap().count(), 0);
        assert_eq!(volume_scope(&source).unwrap().root, Path::new("/dev/shm"));

        // Stage a private volume root so this test never creates trash entries
        // in the real shared mount root.
        trash_volume(&source, &scope).unwrap();
        assert!(!path.exists());
        let trash = root.path().join(format!(".Trash-{}", trash_uid()));
        let file = fs::read_dir(trash.join("files"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap();
        assert_eq!(fs::read_to_string(file.path()).unwrap(), "original");
        let info = fs::read_dir(trash.join("info"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap();
        let info = fs::read_to_string(info.path()).unwrap();
        assert!(info.contains("\nPath=note%20%231%2Emd\n"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn symlink_at_volume_trash_location_preserves_source_and_outside_directory() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let scope = Scope::new(root.path()).unwrap();
        let path = root.path().join("note.md");
        fs::write(&path, "original").unwrap();
        let source = scope.parent(&path).unwrap();
        std::os::unix::fs::symlink(
            outside.path(),
            root.path().join(format!(".Trash-{}", trash_uid())),
        )
        .unwrap();
        assert!(trash_volume(&source, &scope).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "original");
        assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
    }
}
