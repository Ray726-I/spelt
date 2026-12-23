//! Rust-driven in-app updates via `tauri-plugin-updater`.
//!
//! All HTTPS traffic stays in Rust (no webview CSP relaxation), cryptographic
//! Ed25519 signature verification is mandatory, downloads stay in memory until
//! the user approves restart, and installation runs only after Spelt's guarded
//! quit coordinator confirms every open window closed cleanly.

use crate::workspace::MutexExt;
use serde::Serialize;
#[cfg(any(target_os = "linux", target_os = "macos", test))]
use std::path::Path;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Instant,
};
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Update, UpdaterExt};

pub const RELEASE_PAGE_URL: &str = "https://github.com/Ray726-I/spelt/releases";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InstallInfo {
    pub kind: &'static str,
    pub can_self_update: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub available: bool,
    pub current_version: String,
    pub version: Option<String>,
    pub notes: Option<String>,
    pub can_self_update: bool,
    pub install_kind: &'static str,
    pub release_url: &'static str,
    pub downloaded: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadProgress {
    downloaded: u64,
    total: Option<u64>,
}

struct PendingUpdate {
    update: Update,
    bytes: Option<Vec<u8>>,
}

#[derive(Default)]
pub struct UpdaterState {
    pending: Mutex<Option<PendingUpdate>>,
    downloading: AtomicBool,
    install_on_exit: AtomicBool,
}

impl UpdaterState {
    pub fn disarm_install(&self) {
        self.install_on_exit.store(false, Ordering::SeqCst);
    }

    pub fn arm_install(&self) -> Result<(), String> {
        let pending = self.pending.lock_or_recover();
        if pending
            .as_ref()
            .and_then(|entry| entry.bytes.as_ref())
            .is_none()
        {
            return Err("Download the update before restarting.".into());
        }
        self.install_on_exit.store(true, Ordering::SeqCst);
        Ok(())
    }

    /// Runs the verified update install if armed for exit. Returns `true` when
    /// the caller should invoke `app.restart()` instead of `app.exit(0)`.
    pub fn install_if_armed(&self) -> bool {
        if !self.install_on_exit.swap(false, Ordering::SeqCst) {
            return false;
        }
        let Some(PendingUpdate {
            update,
            bytes: Some(bytes),
        }) = self.pending.lock_or_recover().take()
        else {
            return false;
        };
        match update.install(bytes) {
            Ok(()) => true,
            Err(error) => {
                eprintln!("Could not install downloaded Spelt update: {error}");
                false
            }
        }
    }
}

#[cfg(any(target_os = "linux", test))]
fn classify_linux_install(appimage_path: Option<&Path>, exe_path: Option<&Path>) -> InstallInfo {
    if let Some(appimage) = appimage_path {
        let writable = is_writable_target(appimage);
        return InstallInfo {
            kind: "appimage",
            can_self_update: writable,
        };
    }
    if exe_path.is_some_and(|path| path.starts_with("/usr")) {
        return InstallInfo {
            kind: "deb",
            can_self_update: false,
        };
    }
    InstallInfo {
        kind: "local",
        can_self_update: false,
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn is_writable_target(path: &Path) -> bool {
    let target = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty());
    let Some(dir) = target else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let can_write = |candidate: &Path| {
            CString::new(candidate.as_os_str().as_bytes())
                .is_ok_and(|c_path| unsafe { libc::access(c_path.as_ptr(), libc::W_OK) } == 0)
        };
        can_write(dir) && can_write(path)
    }
    #[cfg(not(unix))]
    {
        std::fs::metadata(dir).is_ok_and(|meta| !meta.permissions().readonly())
            && std::fs::metadata(path).is_ok_and(|meta| !meta.permissions().readonly())
    }
}

#[cfg(any(target_os = "macos", test))]
fn classify_macos_install(exe_path: Option<&Path>) -> InstallInfo {
    if let Some(bundle) = exe_path.and_then(|exe| {
        exe.ancestors()
            .find(|ancestor| ancestor.extension().is_some_and(|ext| ext == "app"))
    }) {
        return InstallInfo {
            kind: "macos",
            can_self_update: is_writable_target(bundle),
        };
    }
    InstallInfo {
        kind: "local",
        can_self_update: false,
    }
}

pub fn install_info() -> InstallInfo {
    if cfg!(debug_assertions) {
        return InstallInfo {
            kind: "dev",
            can_self_update: false,
        };
    }
    #[cfg(target_os = "linux")]
    {
        let appimage = std::env::var_os("APPIMAGE").map(std::path::PathBuf::from);
        let exe = std::env::current_exe().ok();
        classify_linux_install(appimage.as_deref(), exe.as_deref())
    }
    #[cfg(target_os = "windows")]
    {
        InstallInfo {
            kind: "windows",
            can_self_update: true,
        }
    }
    #[cfg(target_os = "macos")]
    {
        let exe = std::env::current_exe().ok();
        classify_macos_install(exe.as_deref())
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    {
        InstallInfo {
            kind: "other",
            can_self_update: false,
        }
    }
}

#[tauri::command]
pub async fn check_for_update(
    webview: tauri::Webview,
    app: AppHandle,
    state: tauri::State<'_, Arc<crate::AppState>>,
) -> Result<UpdateCheckResult, String> {
    crate::renderer::ensure_main(webview.label())?;
    let info = install_info();
    let current_version = app.package_info().version.to_string();
    let updater = app
        .updater()
        .map_err(|error| format!("Could not initialize updater: {error}"))?;
    let update = updater
        .check()
        .await
        .map_err(|error| format!("Could not check for updates: {error}"))?;

    let Some(update) = update else {
        *state.updater.pending.lock_or_recover() = None;
        state.updater.disarm_install();
        return Ok(UpdateCheckResult {
            available: false,
            current_version,
            version: None,
            notes: None,
            can_self_update: info.can_self_update,
            install_kind: info.kind,
            release_url: RELEASE_PAGE_URL,
            downloaded: false,
        });
    };

    let version = update.version.clone();
    let notes = update.body.clone();
    let mut pending = state.updater.pending.lock_or_recover();
    let already_downloaded = pending
        .as_ref()
        .is_some_and(|entry| entry.update.version == version && entry.bytes.is_some());
    if !already_downloaded {
        *pending = Some(PendingUpdate {
            update,
            bytes: None,
        });
    }
    Ok(UpdateCheckResult {
        available: true,
        current_version,
        version: Some(version),
        notes,
        can_self_update: info.can_self_update,
        install_kind: info.kind,
        release_url: RELEASE_PAGE_URL,
        downloaded: already_downloaded,
    })
}

#[tauri::command]
pub async fn download_update(
    webview: tauri::Webview,
    app: AppHandle,
    state: tauri::State<'_, Arc<crate::AppState>>,
) -> Result<String, String> {
    crate::renderer::ensure_main(webview.label())?;
    let info = install_info();
    if !info.can_self_update {
        return Err("In-app update is unavailable for this install method. Download the latest build from GitHub Releases.".into());
    }
    if state.updater.downloading.swap(true, Ordering::SeqCst) {
        return Err("An update download is already in progress.".into());
    }
    struct ResetFlag<'a>(&'a AtomicBool);
    impl Drop for ResetFlag<'_> {
        fn drop(&mut self) {
            self.0.store(false, Ordering::SeqCst);
        }
    }
    let _reset = ResetFlag(&state.updater.downloading);

    let update = {
        let mut pending = state.updater.pending.lock_or_recover();
        if let Some(entry) = pending.as_ref() {
            if entry.bytes.is_some() {
                return Ok(entry.update.version.clone());
            }
        }
        pending.take().map(|entry| entry.update)
    };

    let update = match update {
        Some(update) => update,
        None => app
            .updater()
            .map_err(|error| format!("Could not initialize updater: {error}"))?
            .check()
            .await
            .map_err(|error| format!("Could not check for updates: {error}"))?
            .ok_or_else(|| "Spelt is already up to date.".to_string())?,
    };

    let version = update.version.clone();
    let label = webview.label().to_owned();
    let progress_app = app.clone();
    let mut downloaded = 0u64;
    let mut last_emit = Instant::now();
    let bytes = update
        .download(
            move |chunk, total| {
                downloaded = downloaded.saturating_add(chunk as u64);
                if last_emit.elapsed().as_millis() >= 150 || total.is_some_and(|t| downloaded >= t)
                {
                    last_emit = Instant::now();
                    let _ = progress_app.emit_to(
                        &label,
                        "update-download-progress",
                        DownloadProgress { downloaded, total },
                    );
                }
            },
            || {},
        )
        .await
        .map_err(|error| format!("Could not download update: {error}"))?;

    *state.updater.pending.lock_or_recover() = Some(PendingUpdate {
        update,
        bytes: Some(bytes),
    });
    Ok(version)
}

#[tauri::command]
pub fn install_update(
    webview: tauri::Webview,
    app: AppHandle,
    state: tauri::State<'_, Arc<crate::AppState>>,
) -> Result<bool, String> {
    crate::renderer::ensure_main(webview.label())?;
    let info = install_info();
    if !info.can_self_update {
        return Err("In-app update is unavailable for this install method.".into());
    }
    state.updater.arm_install()?;
    let started = crate::begin_guarded_quit(&app);
    if !started {
        state.updater.disarm_install();
    }
    Ok(started)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_linux_install_methods() {
        let dir = tempfile::tempdir().unwrap();
        let appimage = dir.path().join("Spelt.AppImage");
        std::fs::write(&appimage, b"stub").unwrap();
        assert_eq!(
            classify_linux_install(Some(&appimage), None),
            InstallInfo {
                kind: "appimage",
                can_self_update: true,
            }
        );
        assert_eq!(
            classify_linux_install(None, Some(Path::new("/usr/bin/spelt"))),
            InstallInfo {
                kind: "deb",
                can_self_update: false,
            }
        );
        assert_eq!(
            classify_linux_install(None, Some(Path::new("/home/user/.local/bin/spelt"))),
            InstallInfo {
                kind: "local",
                can_self_update: false,
            }
        );
    }

    #[test]
    fn classifies_macos_install_methods() {
        let dir = tempfile::tempdir().unwrap();
        let app_bundle = dir.path().join("Spelt.app");
        let exe_dir = app_bundle.join("Contents").join("MacOS");
        std::fs::create_dir_all(&exe_dir).unwrap();
        let app_exe = exe_dir.join("spelt");
        std::fs::write(&app_exe, b"stub").unwrap();
        assert_eq!(
            classify_macos_install(Some(&app_exe)),
            InstallInfo {
                kind: "macos",
                can_self_update: true,
            }
        );

        let local_exe = dir.path().join("spelt");
        std::fs::write(&local_exe, b"stub").unwrap();
        assert_eq!(
            classify_macos_install(Some(&local_exe)),
            InstallInfo {
                kind: "local",
                can_self_update: false,
            }
        );
    }

    #[test]
    fn updater_state_refuses_arm_without_downloaded_bytes() {
        let state = UpdaterState::default();
        assert!(state.arm_install().is_err());
        assert!(!state.install_if_armed());
        state.disarm_install();
        assert!(!state.install_if_armed());
    }
}
