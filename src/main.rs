#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod document;
mod export;
mod file_operations;
mod link_check;
mod markdown;
mod native_menu;
mod native_move;
mod recovery;
mod renderer;
mod theme;
mod updater;
mod versions;
mod workspace;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use document::Document;
#[cfg(target_os = "linux")]
use gtk::{gdk::EventType, prelude::*};
use link_check::check_document_links;
use native_menu::sync_native_menu;
use renderer::{AcceptOutcome, CancelRequest, PickerKind, RenderRequest, RenderResult, Transport};
use serde::Serialize;
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use updater::{check_for_update, download_update, install_update};

use versions::document_versions;
use workspace::MutexExt;

const MARKDOWN_EXTENSIONS: &[&str] = &["md", "markdown", "mdown", "mdtxt"];
const DEFAULT_INSPECTED_LIMIT: usize = 10_000;
const DEFAULT_OUTPUT_LIMIT: usize = 5_000;
const DEFAULT_DEPTH_LIMIT: usize = 12;

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum RendererRecycle {
    #[default]
    Idle,
    Destroying,
    Retry,
}

type FolderScan = (Vec<FolderEntry>, bool, usize);

#[derive(Default)]
struct FolderSearch {
    epoch: Arc<AtomicU64>,
    latest_request: u64,
    scan: Option<(PathBuf, Instant, u64, Arc<FolderScan>)>,
}

impl FolderSearch {
    fn begin(&mut self, request: u64) -> Option<u64> {
        if request <= self.latest_request {
            return None;
        }
        self.latest_request = request;
        Some(self.epoch.fetch_add(1, Ordering::Relaxed) + 1)
    }
}

#[derive(Default)]
struct AppState {
    documents: Mutex<workspace::Registry>,
    recovery: Mutex<Option<recovery::Store>>,
    window_folders:
        Mutex<std::collections::HashMap<String, (PathBuf, Arc<file_operations::Scope>)>>,
    folder_searches: Mutex<std::collections::HashMap<String, FolderSearch>>,
    folder_scan_revision: AtomicU64,
    window_pending: Mutex<std::collections::HashMap<String, Vec<String>>>,
    window_transfers: Mutex<std::collections::HashMap<String, WindowTransfer>>,
    pending: Mutex<Vec<String>>,
    picker_active: Mutex<bool>,
    renderer: Mutex<Transport>,
    render_routes: Mutex<renderer::Routes>,
    renderer_creation: Mutex<()>,
    renderer_recycling: Mutex<RendererRecycle>,
    renderer_handoff: Mutex<()>,
    renderer_reaper_started: AtomicBool,
    quit: Mutex<workspace::QuitCoordinator>,
    updater: updater::UpdaterState,
    /// Recovery records to clear once a close_window really reaches native
    /// destruction. Never persisted before Destroyed.
    window_recovery_cleanup: Mutex<std::collections::HashMap<String, Vec<DiscardDocument>>>,
    pending_recovery_cleanup: AtomicUsize,
    exit_after_recovery_cleanup: AtomicBool,
    /// Labels whose frontend finished `start()` and installed its event
    /// listeners. A quit must not target a newly created webview before this.
    window_ready: Mutex<std::collections::HashSet<String>>,
    /// Set once the main window has been shown, either by the frontend calling
    /// `ready` or by the startup fallback. Test-and-set keeps `ready`
    /// idempotent and the fallback from re-showing a visible window.
    shown: AtomicBool,
    window_shown: Mutex<std::collections::HashSet<String>>,
}

impl AppState {
    fn document_registry(&self) -> std::sync::MutexGuard<'_, workspace::Registry> {
        self.documents.lock().unwrap_or_else(|poisoned| {
            let mut registry = poisoned.into_inner();
            registry.repair_after_panic();
            self.documents.clear_poison();
            eprintln!("Recovered the document registry after a command panic.");
            registry
        })
    }
}

/// A Linux touchpad pinch update forwarded to the expanded viewer.
///
/// WebKitGTK owns trackpad pinch at the widget level and does not expose it to
/// DOM gesture or wheel events. Folio therefore stops the GTK event (which also
/// prevents the whole webview from zooming) and forwards the gesture to the
/// page, where only the expanded viewer acts on it. Coordinates are fractions
/// of the webview so they survive device scale factors and page zoom.
#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct DiagramPinch {
    phase: DiagramPinchPhase,
    scale: f64,
    x_fraction: f64,
    y_fraction: f64,
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum DiagramPinchPhase {
    Start,
    Change,
    End,
    Cancel,
}

#[cfg(target_os = "linux")]
impl DiagramPinch {
    fn new(phase: DiagramPinchPhase, scale: f64, x: f64, y: f64, width: f64, height: f64) -> Self {
        let normalize = |value: f64, extent: f64| {
            if value.is_finite() && extent.is_finite() && extent > 0.0 {
                (value / extent).clamp(0.0, 1.0)
            } else {
                0.5
            }
        };
        Self {
            phase,
            scale: if scale.is_finite() && scale > 0.0 {
                scale
            } else {
                1.0
            },
            x_fraction: normalize(x, width),
            y_fraction: normalize(y, height),
        }
    }
}

/// GDK reports the gesture phase as a raw `gint8`; the gtk-rs binding names its
/// accessor `is_phase`, which returns a bool and is unusable here.
#[cfg(target_os = "linux")]
fn diagram_pinch_phase(raw: i8) -> DiagramPinchPhase {
    match raw {
        0 => DiagramPinchPhase::Start,
        1 => DiagramPinchPhase::Change,
        2 => DiagramPinchPhase::End,
        _ => DiagramPinchPhase::Cancel,
    }
}

#[cfg(target_os = "linux")]
fn diagram_pinch_from_event(event: &gtk::gdk::Event) -> Option<DiagramPinch> {
    let pinch = event.downcast_ref::<gtk::gdk::EventTouchpadPinch>()?;
    let raw = pinch.as_ptr() as *const gtk::gdk::ffi::GdkEventTouchpadPinch;
    // SAFETY: `pinch` is a GDK_TOUCHPAD_PINCH event, so the union payload is
    // GdkEventTouchpadPinch. The event outlives this borrow and we only read.
    let (phase, scale, x, y) = unsafe {
        let value = &*raw;
        (value.phase, value.scale, value.x, value.y)
    };
    let (width, height) = event
        .window()
        .map(|window| (window.width() as f64, window.height() as f64))
        .unwrap_or((0.0, 0.0));
    Some(DiagramPinch::new(
        diagram_pinch_phase(phase),
        scale,
        x,
        y,
        width,
        height,
    ))
}

#[cfg(target_os = "linux")]
fn consumes_touchpad_pinch(event_type: EventType) -> bool {
    event_type == EventType::TouchpadPinch
}

#[cfg(target_os = "linux")]
fn route_touchpad_pinch(
    app: &tauri::AppHandle,
    label: &str,
    event: &gtk::gdk::Event,
) -> gtk::glib::Propagation {
    // Returning Stop keeps WebKitGTK from page-zooming the whole app. The
    // expanded viewer receives the same gesture through `diagram-pinch`.
    if consumes_touchpad_pinch(event.event_type()) {
        if let Some(pinch) = diagram_pinch_from_event(event) {
            let _ = app.emit_to(label, "diagram-pinch", pinch);
        }
        gtk::glib::Propagation::Stop
    } else {
        gtk::glib::Propagation::Proceed
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PendingWindowTransfer {
    token: String,
    document: serde_json::Value,
}
struct WindowTransfer {
    token: String,
    document_id: String,
    source: String,
    session: Option<serde_json::Value>,
    completion: std::sync::mpsc::Sender<()>,
}

#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiscardDocument {
    document_id: String,
}

/// Holds the quit coordinator's creation gate for the whole synchronous window
/// construction. Quit cannot snapshot labels while a new workspace is between
/// creation and registration, and a quit already running rejects creation.
struct WindowCreationGuard {
    state: Arc<AppState>,
}

impl WindowCreationGuard {
    fn begin(state: &Arc<AppState>) -> Result<Self, String> {
        let mut quit = state.quit.lock_or_recover();
        if !quit.begin_window_creation() {
            return Err("Finish quitting before creating another window.".into());
        }
        drop(quit);
        Ok(Self {
            state: state.clone(),
        })
    }
}

impl Drop for WindowCreationGuard {
    fn drop(&mut self) {
        self.state.quit.lock_or_recover().finish_window_creation();
    }
}

fn register_created_window(state: &AppState, label: &str) {
    let _quit = state.quit.lock_or_recover();
    workspace::register_window(label);
}
fn cleanup_workspace(state: &AppState, label: &str) {
    workspace::unregister_window(label);
    state.window_folders.lock_or_recover().remove(label);
    if let Some(search) = state.folder_searches.lock_or_recover().remove(label) {
        search.epoch.fetch_add(1, Ordering::Relaxed);
    }
    state.window_pending.lock_or_recover().remove(label);
    state.window_shown.lock_or_recover().remove(label);
    state.window_ready.lock_or_recover().remove(label);
    let mut transfers = state.window_transfers.lock_or_recover();
    let mut registry = state.document_registry();
    transfers.retain(|destination, transfer| {
        if destination == label || transfer.source == label {
            registry.rollback_transfer(&transfer.document_id);
            false
        } else {
            true
        }
    });
    let ids: Vec<_> = registry
        .sessions
        .keys()
        .filter(|id| registry.owner(id) == label)
        .cloned()
        .collect();
    for id in ids {
        let _ = registry.close(&id);
    }
    registry.window_active.remove(label);
    registry.end_close(label);
}
#[tauri::command]
async fn new_window(
    document_id: Option<String>,
    session: Option<serde_json::Value>,
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<String, String> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        renderer::ensure_main(webview.label())?;
        let label = format!("workspace-{}", workspace::fresh_id());
        // Creation and quit are serialized: quit cannot start while this window is
        // between creation and registration, and this command cannot start once a
        // quit sequence owns the app.
        let _creation = WindowCreationGuard::begin(&state)?;
        let (sender, receiver) = std::sync::mpsc::channel();
        if let Some(id) = &document_id {
            let session = session.ok_or("Capture the document before moving it.")?;
            if session
                .get("documentId")
                .and_then(serde_json::Value::as_str)
                != Some(id.as_str())
            {
                return Err("The transfer snapshot does not match its document.".into());
            }
            if serde_json::to_vec(&session)
                .map_err(|e| e.to_string())?
                .len()
                > 32 * 1024 * 1024
            {
                return Err("This document snapshot is too large to move to another window.".into());
            }
            let token = workspace::fresh_id();
            state
                .document_registry()
                .begin_transfer(webview.label(), &label, id, &token)?;
            state.window_transfers.lock_or_recover().insert(
                label.clone(),
                WindowTransfer {
                    token,
                    document_id: id.clone(),
                    source: webview.label().into(),
                    session: Some(session),
                    completion: sender,
                },
            );
        } else if session.is_some() {
            return Err("A transfer snapshot requires a document ID.".into());
        }
        register_created_window(&state, &label);
        let built =
            tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::App("index.html".into()))
                .title("Spelt")
                .inner_size(1120.0, 800.0)
                .min_inner_size(600.0, 440.0)
                .decorations(true)
                .visible(false)
                .on_navigation(is_app_navigation)
                .build();
        let window = match built {
            Ok(window) => window,
            Err(error) => {
                cleanup_workspace(&state, &label);
                return Err(format!("Could not create a window: {error}"));
            }
        };
        #[cfg(target_os = "linux")]
        {
            let pinch_app = app.clone();
            let pinch_label = label.clone();
            if let Err(error) = window.with_webview(move |webview| {
                webview.inner().connect_event(move |_, event| {
                    route_touchpad_pinch(&pinch_app, &pinch_label, event)
                });
            }) {
                cleanup_workspace(&state, &label);
                let _ = window.destroy();
                return Err(error.to_string());
            }
        }
        if document_id.is_none() {
            let fallback = app.clone();
            let fallback_label = label.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(2));
                if workspace::ensure_window(&fallback_label).is_err() {
                    return;
                }
                let state = fallback.state::<Arc<AppState>>();
                if state
                    .window_shown
                    .lock_or_recover()
                    .insert(fallback_label.clone())
                {
                    if let Some(window) = fallback.get_webview_window(&fallback_label) {
                        let _ = window.show();
                    }
                }
            });
        }
        if let Some(document_id) = &document_id {
            if receiver.recv_timeout(Duration::from_secs(30)).is_err() {
                // Hold the transfer map while deciding rollback, so an acknowledgement
                // and timeout cannot both commit opposite ownership outcomes.
                let mut transfers = state.window_transfers.lock_or_recover();
                if let Some(transfer) = transfers.remove(&label) {
                    state
                        .document_registry()
                        .rollback_transfer(&transfer.document_id);
                    drop(transfers);
                    cleanup_workspace(&state, &label);
                    let _ = window.destroy();
                    return Err(
                        "The new window did not accept the document. Your original tab is still open."
                            .into(),
                    );
                }
                // An acknowledgement committed just before the timeout fired.
                if state.document_registry().owner(document_id) != label {
                    drop(transfers);
                    cleanup_workspace(&state, &label);
                    let _ = window.destroy();
                    return Err(
                        "The window transfer was cancelled. Your original tab is still open.".into(),
                    );
                }
            }
        }
        Ok(label)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command(async)]
fn finish_window_transfer(
    token: String,
    document_id: String,
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<(), String> {
    renderer::ensure_main(webview.label())?;
    let mut transfers = state.window_transfers.lock_or_recover();
    let transfer = transfers
        .get(webview.label())
        .ok_or("No pending window transfer")?;
    if transfer.token != token || transfer.document_id != document_id || transfer.session.is_some()
    {
        return Err("Invalid window transfer acknowledgement".into());
    }
    state
        .document_registry()
        .finish_transfer(webview.label(), &document_id, &token)?;
    let transfer = transfers.remove(webview.label()).unwrap();
    let _ = transfer.completion.send(());
    Ok(())
}

#[derive(Clone, Copy, Debug)]
struct EnumerationLimits {
    inspected: usize,
    output: usize,
    depth: usize,
}

impl Default for EnumerationLimits {
    fn default() -> Self {
        EnumerationLimits {
            inspected: DEFAULT_INSPECTED_LIMIT,
            output: DEFAULT_OUTPUT_LIMIT,
            depth: DEFAULT_DEPTH_LIMIT,
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FolderEntry {
    path: String,
    name: String,
    depth: usize,
    directory: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FolderListing {
    path: String,
    name: String,
    entries: Vec<FolderEntry>,
    truncated: bool,
    skipped: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserListing {
    path: String,
    parent: Option<String>,
    entries: Vec<FolderEntry>,
    truncated: bool,
}

#[tauri::command(async)]
fn browse_directory(
    path: Option<String>,
    webview: tauri::Webview,
    app: tauri::AppHandle,
) -> Result<BrowserListing, String> {
    renderer::ensure_main(webview.label())?;
    let requested = path
        .map(PathBuf::from)
        .or_else(|| app.path().home_dir().ok())
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("/"));
    browse_directory_with_limits(&requested, EnumerationLimits::default())
}

fn browse_directory_with_limits(
    requested: &Path,
    limits: EnumerationLimits,
) -> Result<BrowserListing, String> {
    let path = requested
        .canonicalize()
        .map_err(|error| format!("Could not open folder: {error}"))?;
    if !path.is_dir() {
        return Err("This path is not a folder.".into());
    }
    let mut entries = Vec::new();
    let mut truncated = false;
    let children =
        fs::read_dir(&path).map_err(|error| format!("Could not read folder: {error}"))?;
    for (inspected, child) in children.enumerate() {
        if inspected >= limits.inspected {
            truncated = true;
            break;
        }
        let Ok(child) = child else {
            continue;
        };
        let child_path = child.path();
        let name = child.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let Ok(file_type) = child.file_type() else {
            continue;
        };
        let directory = if file_type.is_symlink() {
            child_path.is_dir()
        } else {
            file_type.is_dir()
        };
        let is_file = if directory {
            false
        } else if file_type.is_symlink() {
            child_path.is_file()
        } else {
            file_type.is_file()
        };
        if directory || (is_file && is_markdown(&child_path)) {
            if entries.len() >= limits.output {
                truncated = true;
                break;
            }
            entries.push(FolderEntry {
                path: child_path.to_string_lossy().into(),
                name,
                depth: 0,
                directory,
            });
        }
    }
    entries.sort_by_cached_key(|entry| (!entry.directory, entry.name.to_lowercase()));
    Ok(BrowserListing {
        path: path.to_string_lossy().into(),
        parent: path
            .parent()
            .filter(|parent| *parent != path)
            .map(|parent| parent.to_string_lossy().into()),
        entries,
        truncated,
    })
}

fn is_markdown(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            MARKDOWN_EXTENSIONS.contains(&extension.to_ascii_lowercase().as_str())
        })
}

fn scan_folder(root: &Path) -> Result<(Vec<FolderEntry>, bool, usize), String> {
    scan_folder_with_limits(root, EnumerationLimits::default())
}

fn scan_folder_with_limits(root: &Path, limits: EnumerationLimits) -> Result<FolderScan, String> {
    scan_folder_while(root, limits, &|| false)
}

fn scan_folder_while(
    root: &Path,
    limits: EnumerationLimits,
    cancelled: &dyn Fn() -> bool,
) -> Result<FolderScan, String> {
    struct ScanContext<'a> {
        root: &'a Path,
        limits: EnumerationLimits,
        cancelled: &'a dyn Fn() -> bool,
    }
    fn visit(
        context: &ScanContext<'_>,
        directory: &Path,
        depth: usize,
        entries: &mut Vec<FolderEntry>,
        truncated: &mut bool,
        skipped: &mut usize,
    ) -> Result<(), String> {
        let limits = context.limits;
        if (context.cancelled)() {
            return Ok(());
        }
        if entries.len() >= limits.output {
            *truncated = true;
            return Ok(());
        }
        let mut children = Vec::new();
        let read_dir = match fs::read_dir(directory) {
            Ok(children) => children,
            Err(error) if depth == 0 => {
                return Err(format!("Could not read folder: {error}"));
            }
            Err(_) => {
                *skipped += 1;
                return Ok(());
            }
        };
        for (inspected, child) in read_dir.enumerate() {
            if (context.cancelled)() {
                return Ok(());
            }
            if inspected >= limits.inspected {
                *truncated = true;
                break;
            }
            match child {
                Ok(child) => children.push(child),
                Err(_) => *skipped += 1,
            }
        }
        children.sort_by_key(|entry| entry.file_name().to_string_lossy().to_lowercase());
        for child in children {
            if (context.cancelled)() {
                return Ok(());
            }
            if entries.len() >= limits.output {
                *truncated = true;
                break;
            }
            let path = child.path();
            let name = child.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            let file_type = match child.file_type() {
                Ok(file_type) => file_type,
                Err(_) => {
                    *skipped += 1;
                    continue;
                }
            };
            if file_type.is_symlink() {
                continue;
            }
            if file_type.is_dir() {
                entries.push(FolderEntry {
                    path: path.to_string_lossy().into(),
                    name,
                    depth,
                    directory: true,
                });
                if depth < limits.depth {
                    visit(context, &path, depth + 1, entries, truncated, skipped)?;
                } else {
                    *truncated = true;
                }
            } else if file_type.is_file() && is_markdown(&path) && path.starts_with(context.root) {
                entries.push(FolderEntry {
                    path: path.to_string_lossy().into(),
                    name,
                    depth,
                    directory: false,
                });
            }
        }
        Ok(())
    }
    let mut entries = Vec::new();
    let mut truncated = false;
    let mut skipped = 0;
    let context = ScanContext {
        root,
        limits,
        cancelled,
    };
    visit(
        &context,
        root,
        0,
        &mut entries,
        &mut truncated,
        &mut skipped,
    )?;
    Ok((entries, truncated, skipped))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Bootstrap {
    paths: Vec<String>,
    window_label: String,
    pending_transfer: Option<PendingWindowTransfer>,
    theme: Option<theme::Theme>,
    platform: &'static str,
    version: String,
    install_kind: &'static str,
    can_self_update: bool,
}

#[tauri::command(async)]
fn bootstrap(
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<Bootstrap, String> {
    renderer::ensure_main(webview.label())?;
    let install = updater::install_info();
    Ok(Bootstrap {
        paths: if webview.label() == "main" {
            std::mem::take(&mut *state.pending.lock_or_recover())
        } else {
            state
                .window_pending
                .lock_or_recover()
                .remove(webview.label())
                .unwrap_or_default()
        },
        window_label: webview.label().into(),
        pending_transfer: state
            .window_transfers
            .lock_or_recover()
            .get_mut(webview.label())
            .and_then(|transfer| {
                transfer
                    .session
                    .take()
                    .map(|document| PendingWindowTransfer {
                        token: transfer.token.clone(),
                        document,
                    })
            }),
        theme: theme::current(),
        platform: std::env::consts::OS,
        version: app.package_info().version.to_string(),
        install_kind: install.kind,
        can_self_update: install.can_self_update,
    })
}

fn foreign_open_error(
    owner: Option<String>,
    window: &str,
    background: bool,
    app: &tauri::AppHandle,
) -> Result<(), String> {
    let Some(owner) = owner.filter(|owner| owner != window) else {
        return Ok(());
    };
    if !background {
        if let Some(target) = app.get_webview_window(&owner) {
            let _ = target.unminimize();
            let _ = target.set_focus();
        }
    }
    Err(if background {
        "This file is open in another window."
    } else {
        "This file is open in another window. Its owning window has been focused."
    }
    .into())
}

#[tauri::command]
async fn open_document(
    path: String,
    reuse_existing: Option<bool>,
    background: Option<bool>,
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<Document, String> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        renderer::ensure_main(webview.label())?;
        if *state.picker_active.lock_or_recover() {
            return Err("Finish choosing a file or folder first.".into());
        }
        let reuse = reuse_existing.unwrap_or(true);
        let background = background.unwrap_or_default();
        if let Ok(canonical) = Path::new(&path).canonicalize() {
            let foreign_owner = {
                let registry = state.document_registry();
                let foreign = registry
                    .owner_for_path(&canonical)
                    .filter(|owner| *owner != webview.label())
                    .map(str::to_owned);
                if foreign.is_none() {
                    registry.check_open_for(webview.label(), &canonical, reuse)?;
                }
                foreign
            };
            foreign_open_error(foreign_owner, webview.label(), background, &app)?;
        }
        let (loaded, data) = document::load(Path::new(&path))?;
        let foreign_owner = {
            let mut registry = state.document_registry();
            let foreign = registry
                .owner_for_path(&loaded.path)
                .filter(|owner| *owner != webview.label())
                .map(str::to_owned);
            if foreign.is_none() {
                let (_, published) =
                    registry.publish_open_for(webview.label(), loaded, data, reuse, !background)?;
                return Ok(published);
            }
            foreign
        };
        foreign_open_error(foreign_owner, webview.label(), background, &app)?;
        unreachable!()
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn open_folder(
    path: String,
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<FolderListing, String> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        renderer::ensure_main(webview.label())?;
        if *state.picker_active.lock_or_recover() {
            return Err("Finish choosing a file or folder first.".into());
        }
        let path = Path::new(&path)
            .canonicalize()
            .map_err(|error| format!("Could not open folder: {error}"))?;
        if !path.is_dir() {
            return Err("Choose a folder to open.".into());
        }
        let scan_revision = state.folder_scan_revision.load(Ordering::Relaxed);
        let scan = Arc::new(scan_folder(&path)?);
        let (entries, truncated, skipped) = scan.as_ref();
        let scope = Arc::new(file_operations::Scope::new(&path)?);
        let mut folders = state.window_folders.lock_or_recover();
        let previous = folders.insert(webview.label().into(), (path.clone(), scope));
        let mut searches = state.folder_searches.lock_or_recover();
        let search = searches.entry(webview.label().into()).or_default();
        if previous.as_ref().map(|(root, _)| root) != Some(&path) {
            search.epoch.fetch_add(1, Ordering::Relaxed);
        }
        search.scan = Some((
            path.clone(),
            Instant::now(),
            scan_revision,
            Arc::clone(&scan),
        ));
        drop(searches);
        drop(folders);
        Ok(FolderListing {
            name: path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into(),
            path: path.to_string_lossy().into(),
            entries: entries.clone(),
            truncated: *truncated,
            skipped: *skipped,
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FileSessionChange {
    document_id: String,
    path: Option<String>,
    name: String,
}
#[derive(Serialize)]
struct FileOperationResult {
    #[serde(flatten)]
    outcome: file_operations::Outcome,
    documents: Vec<FileSessionChange>,
}
#[tauri::command(async)]
fn file_operation(
    action: String,
    path: String,
    destination: Option<String>,
    content: Option<String>,
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<FileOperationResult, String> {
    renderer::ensure_main(webview.label())?;
    let folder = state
        .window_folders
        .lock_or_recover()
        .get(webview.label())
        .map(|(_, scope)| scope.clone())
        .ok_or("Open a workspace folder first.")?;
    let mut registry = state.document_registry();
    if let Ok(target) = workspace::Registry::destination(Path::new(&path)) {
        registry.check_workspace_write(&target)?;
        if action == "duplicate" {
            if let Some(parent) = target.parent() {
                registry.check_workspace_write(parent)?;
            }
        }
    }
    if let Some(target) = destination.as_deref() {
        if let Ok(target) = workspace::Registry::destination(Path::new(target)) {
            registry.check_workspace_write(&target)?;
        }
    }
    if ["move", "rename", "trash"].contains(&action.as_str()) {
        let source = folder.validated_source(Path::new(&path))?;
        for (id, document) in &registry.sessions {
            if document.as_ref().is_some_and(|doc| {
                doc.path.starts_with(&source)
                    || doc
                        .path
                        .ancestors()
                        .any(|ancestor| same_file::is_same_file(ancestor, &source).unwrap_or(false))
            }) {
                registry.id_for(webview.label(), Some(id), true).map_err(|_| "An affected file belongs to another window or is moving. Close or move its tab first.")?;
                registry.ensure_not_writing(id)?;
            }
        }
    }
    let result = perform_workspace_operation(
        &mut registry,
        &folder,
        &action,
        Path::new(&path),
        destination.as_deref().map(Path::new),
        content.as_deref(),
    )?;
    state.folder_scan_revision.fetch_add(1, Ordering::Relaxed);
    Ok(result)
}
fn perform_workspace_operation(
    registry: &mut workspace::Registry,
    folder: &file_operations::Scope,
    action: &str,
    path: &Path,
    destination: Option<&Path>,
    content: Option<&str>,
) -> Result<FileOperationResult, String> {
    let normalized;
    let path = if ["move", "rename", "trash"].contains(&action) {
        normalized = folder.validated_source(path)?;
        normalized.as_path()
    } else {
        path
    };
    let source_directory = path.is_dir();
    let mut affected = Vec::new();
    if ["move", "rename", "trash"].contains(&action) {
        for (id, document) in &registry.sessions {
            let Some(document) = document else {
                continue;
            };
            let ancestor = document.path.ancestors().find(|ancestor| {
                *ancestor == path
                    || (source_directory
                        && same_file::is_same_file(ancestor, path).unwrap_or(false))
            });
            if let Some(ancestor) = ancestor {
                if document::changed_exact(document) {
                    return Err("An affected open file changed on disk. Reload it before moving or trashing it.".into());
                }
                affected.push((
                    id.clone(),
                    document.clone(),
                    document.path.strip_prefix(ancestor).unwrap().to_path_buf(),
                ));
            }
        }
    }
    let outcome = folder.perform(action, path, destination, content)?;
    let mut documents = Vec::new();
    if outcome.old_path.is_some() {
        for (id, mut document, suffix) in affected {
            match &outcome.path {
                Some(path) => {
                    document.path = if suffix.as_os_str().is_empty() {
                        PathBuf::from(path)
                    } else {
                        Path::new(path).join(suffix)
                    };
                    documents.push(FileSessionChange {
                        document_id: id.clone(),
                        path: Some(document.path.to_string_lossy().into()),
                        name: document
                            .path
                            .file_name()
                            .unwrap_or_default()
                            .to_string_lossy()
                            .into(),
                    });
                    registry.sessions.insert(id, Some(document));
                }
                None => {
                    documents.push(FileSessionChange {
                        document_id: id.clone(),
                        path: None,
                        name: document
                            .path
                            .file_name()
                            .unwrap_or_default()
                            .to_string_lossy()
                            .into(),
                    });
                    registry.recovery_origins.insert(
                        id.clone(),
                        (
                            Some(document.path.to_string_lossy().into()),
                            Some(document.fingerprint.clone()),
                        ),
                    );
                    registry
                        .encoding
                        .insert(id.clone(), (document.bom, document.crlf));
                    registry.sessions.insert(id, None);
                }
            }
        }
    }
    Ok(FileOperationResult { outcome, documents })
}

#[tauri::command(async)]
async fn path_is_directory(path: String, webview: tauri::Webview) -> Result<bool, String> {
    renderer::ensure_main(webview.label())?;
    tauri::async_runtime::spawn_blocking(move || Path::new(&path).is_dir())
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn set_task_checked(
    content: String,
    task_index: usize,
    checked: bool,
    webview: tauri::Webview,
) -> Result<String, String> {
    renderer::ensure_main(webview.label())?;
    tauri::async_runtime::spawn_blocking(move || {
        set_task_checked_text(&content, task_index, checked)
    })
    .await
    .map_err(|error| error.to_string())
}

fn set_task_checked_text(content: &str, task_index: usize, checked: bool) -> String {
    markdown::set_task_checked(content, task_index, checked)
}

#[cfg(test)]
mod source_edit_tests {
    use super::*;

    #[test]
    fn poisoned_document_registry_can_be_reused() {
        let state = AppState::default();
        let id = state.documents.lock().unwrap().new_document();
        let result = std::panic::catch_unwind(|| {
            let mut registry = state.documents.lock().unwrap();
            registry.active = Some("stale".into());
            panic!("unexpected command failure");
        });
        assert!(result.is_err());
        assert!(state.document_registry().active.is_none());
        assert!(state.document_registry().get(Some(&id)).is_ok());
        assert!(!state.documents.is_poisoned());
    }
}

#[tauri::command]
fn new_document(
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<NewDocument, String> {
    renderer::ensure_main(webview.label())?;
    Ok(NewDocument {
        document_id: state.document_registry().new_document_for(webview.label()),
        revision: 0,
    })
}

fn recovery_store<'a>(
    state: &'a AppState,
    app: &tauri::AppHandle,
) -> Result<std::sync::MutexGuard<'a, Option<recovery::Store>>, String> {
    let mut store = state.recovery.lock_or_recover();
    if store.is_none() {
        let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
        let current = recovery::Store::new(app_data.join("recovery-v1"));
        if let Some(parent) = app_data.parent() {
            let legacy = parent.join("dev.folio.desktop").join("recovery-v1");
            if let Err(error) = current.migrate_from(&legacy) {
                eprintln!("Could not migrate legacy Folio recovery drafts: {error}");
            }
        }
        *store = Some(current);
    }
    Ok(store)
}

#[tauri::command(async)]
fn activate_document(
    document_id: String,
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<(), String> {
    renderer::ensure_main(webview.label())?;
    let mut registry = state.document_registry();
    registry.activate_for(webview.label(), &document_id)?;
    Ok(())
}
#[tauri::command(async)]
fn close_document(
    document_id: String,
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<(), String> {
    renderer::ensure_main(webview.label())?;
    let mut registry = state.document_registry();
    registry.id_for(webview.label(), Some(&document_id), true)?;
    registry.ensure_not_writing(&document_id)?;
    registry.close(&document_id)
}
#[tauri::command(async)]
async fn recovery_write(
    document_id: String,
    revision: u64,
    content: String,
    name: String,
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<u64, String> {
    renderer::ensure_main(webview.label())?;
    let label = webview.label().to_owned();
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        // Recovery operations serialize through the store. Acquire it before
        // reading the registry so saved/discard cannot pass this snapshot.
        let mut store = recovery_store(&state, &app)?;
        let baseline = {
            let registry = state.document_registry();
            registry.id_for(&label, Some(&document_id), true)?;
            registry.recovery_metadata(&document_id)?
        };
        let record = recovery::Record {
            document_id,
            revision,
            content,
            name,
            original_path: baseline.original_path,
            baseline_fingerprint: baseline.fingerprint,
            bom: baseline.bom,
            crlf: baseline.crlf,
            snapshot_time: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
        };
        store.as_mut().unwrap().write(record)?;
        Ok(revision)
    })
    .await
    .map_err(|error| error.to_string())?
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoverySummary {
    document_id: String,
    revision: u64,
    name: String,
    original_path: Option<String>,
    snapshot_time: u64,
}
#[tauri::command(async)]
async fn recovery_list(
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<Vec<RecoverySummary>, String> {
    renderer::ensure_main(webview.label())?;
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let records = recovery_store(&state, &app)?.as_mut().unwrap().list()?;
        let registry = state.document_registry();
        Ok(records
            .into_iter()
            .filter(|r| !registry.sessions.contains_key(&r.document_id))
            .map(|r| RecoverySummary {
                document_id: r.document_id,
                revision: r.revision,
                name: r.name,
                original_path: r.original_path,
                snapshot_time: r.snapshot_time,
            })
            .collect())
    })
    .await
    .map_err(|error| error.to_string())?
}
#[tauri::command(async)]
async fn recovery_warnings(
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<Vec<recovery::Warning>, String> {
    renderer::ensure_main(webview.label())?;
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        recovery_store(&state, &app)?.as_ref().unwrap().warnings()
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Recovered {
    document_id: String,
    revision: u64,
    path: Option<String>,
    original_path: Option<String>,
    name: String,
    content: String,
    saved: String,
    line_ending: &'static str,
    writable: bool,
    dirty: bool,
}
#[tauri::command(async)]
fn recovery_restore(
    document_id: String,
    preview: Option<bool>,
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<Recovered, String> {
    renderer::ensure_main(webview.label())?;
    let store = recovery_store(&state, &app)?;
    let record = store.as_ref().unwrap().restore(&document_id)?;
    let original = record
        .original_path
        .as_ref()
        .and_then(|path| document::load(Path::new(path)).ok())
        .filter(|(d, _)| Some(&d.fingerprint) == record.baseline_fingerprint.as_ref());
    let mut registry = state.document_registry();
    if registry.sessions.contains_key(&document_id) {
        return Err("This recovery document is already open.".into());
    }
    let original =
        original.filter(|(d, _)| registry.check_destination(&document_id, &d.path).is_ok());
    let (original, path, saved, writable, line_ending) = match original {
        Some((mut original, data)) => {
            original.bom = record.bom;
            original.crlf = record.crlf;
            (
                Some(original),
                Some(data.path),
                data.content,
                data.writable,
                data.line_ending,
            )
        }
        None => (
            None,
            None,
            String::new(),
            true,
            if record.crlf { "CRLF" } else { "LF" },
        ),
    };
    if preview != Some(true) {
        registry
            .encoding
            .insert(document_id.clone(), (record.bom, record.crlf));
        registry.recovery_origins.insert(
            document_id.clone(),
            (
                record.original_path.clone(),
                record.baseline_fingerprint.clone(),
            ),
        );
        registry.sessions.insert(document_id.clone(), original);
        registry
            .owners
            .insert(document_id.clone(), webview.label().into());
        registry.activate_for(webview.label(), &document_id)?;
    }
    Ok(Recovered {
        document_id,
        revision: record.revision,
        path,
        original_path: record.original_path,
        name: record.name,
        content: record.content,
        saved,
        line_ending,
        writable,
        dirty: true,
    })
}
#[tauri::command(async)]
async fn recovery_discard(
    document_id: String,
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<(), String> {
    renderer::ensure_main(webview.label())?;
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let mut store = recovery_store(&state, &app)?;
        if state
            .document_registry()
            .sessions
            .contains_key(&document_id)
        {
            return Err("Close this document before discarding its recovery.".into());
        }
        store.as_mut().unwrap().discard(&document_id)
    })
    .await
    .map_err(|error| error.to_string())?
}
#[tauri::command(async)]
async fn recovery_saved(
    document_id: String,
    revision: u64,
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<(), String> {
    renderer::ensure_main(webview.label())?;
    let label = webview.label().to_owned();
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let mut store = recovery_store(&state, &app)?;
        state
            .document_registry()
            .id_for(&label, Some(&document_id), true)?;
        store.as_mut().unwrap().saved(&document_id, revision)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NewDocument {
    document_id: String,
    revision: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Saved {
    #[serde(skip_serializing_if = "Option::is_none")]
    version_warning: Option<String>,
    document_id: String,
    path: String,
    name: String,
    line_ending: &'static str,
}

#[derive(Serialize)]
struct CommandError {
    code: &'static str,
    message: String,
}

impl From<String> for CommandError {
    fn from(message: String) -> Self {
        CommandError {
            code: "error",
            message,
        }
    }
}

impl From<&str> for CommandError {
    fn from(message: &str) -> Self {
        CommandError {
            code: "error",
            message: message.into(),
        }
    }
}

impl From<document::SaveError> for CommandError {
    fn from(error: document::SaveError) -> Self {
        CommandError {
            code: error.code(),
            message: error.message().into(),
        }
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn save_document(
    version_limit: Option<usize>,
    document_id: Option<String>,
    content: String,
    save_as: bool,
    force: bool,
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<Option<Saved>, CommandError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        renderer::ensure_main(webview.label()).map_err(CommandError::from)?;
        let id = state
            .document_registry()
            .id_for(webview.label(), document_id.as_deref(), true)?;
        let original = state
            .document_registry()
            .get_for(webview.label(), Some(&id))?;
        let current_path = original.as_ref().map(|document| document.path.clone());
        let path = match (save_as, current_path.as_ref()) {
            (false, Some(path)) => path.clone(),
            (_, current_path) => {
                let mut dialog = app
                    .dialog()
                    .file()
                    .add_filter("Markdown", &["md", "markdown"]);
                if let Some(path) = current_path {
                    dialog = dialog
                        .set_directory(path.parent().unwrap_or(Path::new(".")))
                        .set_file_name(path.file_name().unwrap_or_default().to_string_lossy());
                } else {
                    dialog = dialog.set_file_name("Untitled.md");
                }
                match dialog.blocking_save_file() {
                    Some(file) => file.into_path().map_err(|e| e.to_string())?,
                    None => return Ok(None),
                }
            }
        };
        let path = document::save_destination(&path, original.as_ref())?;
        let encoding = {
            let mut registry = state.document_registry();
            registry.id_for(webview.label(), Some(&id), true)?;
            let current = registry.get(Some(&id))?;
            if current.as_ref().map(|d| (&d.path, &d.fingerprint))
                != original.as_ref().map(|d| (&d.path, &d.fingerprint))
            {
                return Err("The document changed while saving. Try again.".into());
            }
            registry.reserve_write(&id, &path, true)?;
            registry.encoding.get(&id).copied()
        };
        let reservation = DocumentWrite {
            state: &state,
            id: &id,
        };
        let limit = version_limit.filter(|n| *n > 0);
        let baseline = limit
            .and_then(|_| current_path.as_ref().filter(|p| **p == path))
            .and_then(|p| versions::baseline(p));
        let saved =
            document::save_to_destination(path, &content, original.as_ref(), force, encoding)
                .map_err(CommandError::from)?;
        if current_path.as_ref() != Some(&saved.path) {
            state.folder_scan_revision.fetch_add(1, Ordering::Relaxed);
        }
        let version_warning = limit.and_then(|limit| {
            let result = baseline
                .as_deref()
                .filter(|old| *old != content)
                .into_iter()
                .chain(std::iter::once(content.as_str()))
                .try_for_each(|text| versions::record(&app, &saved.path, text, limit));
            result.err()
        });
        let payload = Saved {
            version_warning,
            document_id: id.clone(),
            line_ending: saved.line_ending,
            path: saved.path.to_string_lossy().into(),
            name: saved
                .path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into(),
        };
        {
            let mut registry = state.document_registry();
            registry.id_for(webview.label(), Some(&id), true)?;
            registry.sessions.insert(id.clone(), Some(saved));
        }
        drop(reservation);
        Ok(Some(payload))
    })
    .await
    .map_err(|error| CommandError::from(error.to_string()))?
}

/// Release the destination after publishing the new baseline, including
/// error paths that return before the filesystem write completes.
struct DocumentWrite<'a> {
    state: &'a AppState,
    id: &'a str,
}

impl Drop for DocumentWrite<'_> {
    fn drop(&mut self) {
        self.state.document_registry().release_write(self.id);
    }
}

/// Resolve the active document's folder for an image write. An unsaved
/// document has no destination yet, so the UI asks for Save first.
fn image_directory(
    webview: &tauri::Webview,
    state: &AppState,
    document_id: Option<String>,
) -> Result<PathBuf, CommandError> {
    renderer::ensure_main(webview.label()).map_err(CommandError::from)?;
    let id = state
        .document_registry()
        .id_for(webview.label(), document_id.as_deref(), true)?;
    let document = state
        .document_registry()
        .get_for(webview.label(), Some(&id))?;
    let document = document.ok_or("Save the document before adding images.")?;
    document
        .path
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| CommandError::from("The document has no folder."))
}

#[tauri::command(async)]
fn save_pasted_image(
    document_id: Option<String>,
    data: String,
    mime: String,
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<document::SavedImage, CommandError> {
    let directory = image_directory(&webview, state.inner(), document_id)?;
    let extension = document::image_extension_from_mime(&mime)
        .ok_or("Paste a PNG, JPEG, GIF, or WebP image.")?;
    // Bound the encoded payload before decoding it, so an oversized clipboard
    // request cannot allocate first and fail the size check afterwards.
    if data.len() as u64 > (document::MAX_IMAGE_BYTES / 3 + 1) * 4 {
        return Err("The pasted image exceeds Spelt's 10 MB image limit.".into());
    }
    let bytes = STANDARD
        .decode(data.as_bytes())
        .map_err(|_| "The pasted image data could not be decoded.")?;
    document::save_image_bytes(&directory, &bytes, extension).map_err(CommandError::from)
}

#[tauri::command(async)]
fn import_document_image(
    document_id: Option<String>,
    path: String,
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<document::SavedImage, CommandError> {
    let directory = image_directory(&webview, state.inner(), document_id)?;
    document::import_image(&directory, Path::new(&path)).map_err(CommandError::from)
}

#[derive(Serialize)]
struct RenderedMarkdown {
    html: String,
    #[serde(rename = "namespacedIds")]
    namespaced_ids: bool,
}

#[tauri::command]
async fn render_markdown(
    document_id: Option<String>,
    content: String,
    remote_images: bool,
    companion: Option<bool>,
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<RenderedMarkdown, String> {
    renderer::ensure_main(webview.label())?;
    let state = Arc::clone(&state);
    let path = state
        .document_registry()
        .get_for(webview.label(), document_id.as_deref())?
        .map(|d| d.path);
    // Comrak, syntect, ammonia, and base64 encoding are all synchronous; keep
    // them off the async runtime so the renderer stays responsive.
    tauri::async_runtime::spawn_blocking(move || {
        let base = path.as_deref().and_then(Path::parent);
        let namespaced_ids = companion.unwrap_or(false);
        let rendered = if namespaced_ids {
            markdown::render_companion(&content, base, remote_images)
        } else {
            markdown::render_with_blocks_checked(
                &content,
                base,
                remote_images,
                &markdown::DEFAULT_RENDER_LIMITS,
                false,
            )
            .map(|(html, _)| html)
        };
        let html = rendered.unwrap_or_else(|error| markdown::preview_limit_html(&error));
        Ok(RenderedMarkdown {
            html,
            namespaced_ids,
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Serialize)]
struct ResolvedDocumentImage {
    src: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[tauri::command]
async fn resolve_document_image(
    document_id: Option<String>,
    destination: String,
    remote_images: bool,
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<ResolvedDocumentImage, String> {
    renderer::ensure_main(webview.label())?;
    let path = state
        .document_registry()
        .get_for(webview.label(), document_id.as_deref())?
        .map(|document| document.path);
    let resolved = tauri::async_runtime::spawn_blocking(move || {
        markdown::resolve_editor_image_detailed(
            &destination,
            path.as_deref().and_then(Path::parent),
            remote_images,
        )
    })
    .await
    .map_err(|error| error.to_string())?;
    Ok(ResolvedDocumentImage {
        src: resolved.src,
        error: resolved.error,
    })
}

#[derive(Serialize)]
struct HighlightedCode {
    html: String,
}

const MAX_HIGHLIGHT_CODE_BYTES: usize = 1024 * 1024;

/// Highlight one fenced code block directly, without rendering Markdown, so a
/// keystroke inside a fence does not cost a whole document render.
#[tauri::command]
async fn highlight_code(
    code: String,
    language: Option<String>,
    webview: tauri::Webview,
) -> Result<HighlightedCode, String> {
    tauri::async_runtime::spawn_blocking(move || {
        renderer::ensure_main(webview.label())?;
        if code.len() > MAX_HIGHLIGHT_CODE_BYTES {
            return Err(format!(
                "This code block is larger than the {} MiB highlighting limit.",
                MAX_HIGHLIGHT_CODE_BYTES / (1024 * 1024)
            ));
        }
        Ok(HighlightedCode {
            html: markdown::highlight_code(&code, language.as_deref()),
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(serde::Deserialize)]
struct CodeHighlightJob {
    code: String,
    language: Option<String>,
}

#[tauri::command]
async fn highlight_code_batch(
    jobs: Vec<CodeHighlightJob>,
    webview: tauri::Webview,
) -> Result<Vec<HighlightedCode>, String> {
    renderer::ensure_main(webview.label())?;
    if jobs.len() > 16
        || jobs.iter().map(|job| job.code.len()).sum::<usize>() > MAX_HIGHLIGHT_CODE_BYTES
    {
        return Err("The code highlighting batch is too large.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        jobs.into_iter()
            .map(|job| HighlightedCode {
                html: markdown::highlight_code(&job.code, job.language.as_deref()),
            })
            .collect()
    })
    .await
    .map_err(|error| error.to_string())
}

#[derive(Serialize)]
struct PreviewCheck {
    limited: Option<String>,
    blocks: usize,
}

#[tauri::command]
async fn preview_check(content: String, webview: tauri::Webview) -> Result<PreviewCheck, String> {
    tauri::async_runtime::spawn_blocking(move || {
        renderer::ensure_main(webview.label())?;
        Ok(
            match markdown::preview_check(&content, &markdown::DEFAULT_RENDER_LIMITS) {
                Ok(blocks) => PreviewCheck {
                    limited: None,
                    blocks,
                },
                Err(error) => PreviewCheck {
                    limited: Some(error.kind.as_str().to_owned()),
                    blocks: 0,
                },
            },
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Show the main window once the frontend says it is ready. Idempotent: later
/// calls (or the startup fallback) cannot re-show or race the first one.
#[tauri::command]
fn ready(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<(), String> {
    renderer::ensure_main(window.label())?;
    // Listeners are installed before this command is invoked. Marking ready
    // here keeps quit from targeting a webview whose event bridge does not
    // exist yet.
    state
        .window_ready
        .lock_or_recover()
        .insert(window.label().into());
    let first = if window.label() == "main" {
        !state.shown.swap(true, Ordering::SeqCst)
    } else {
        state
            .window_shown
            .lock_or_recover()
            .insert(window.label().into())
    };
    if first {
        window.show().map_err(|error| error.to_string())?;
        // Defer syntect grammar warming and Linux Omarchy theme polling until
        // after the main window is visible so they never compete with cold boot.
        if window.label() == "main" {
            std::thread::spawn(markdown::warm_highlighter);
            #[cfg(target_os = "linux")]
            {
                let handle = window.app_handle().clone();
                std::thread::spawn(move || {
                    let mut previous = theme::current();
                    loop {
                        std::thread::sleep(Duration::from_secs(10));
                        let current = theme::current();
                        if current != previous {
                            for label in workspace::window_labels() {
                                let _ = handle.emit_to(&label, "system-theme", &current);
                            }
                            previous = current;
                        }
                    }
                });
            }
        }
    }
    Ok(())
}

#[tauri::command]
fn set_window_zoom(
    scale: f64,
    webview: tauri::Webview,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    renderer::ensure_main(webview.label())?;
    if !scale.is_finite() || !(0.6..=2.0).contains(&scale) {
        return Err("Unsupported zoom level.".into());
    }
    window.set_zoom(scale).map_err(|error| error.to_string())
}

/// Retained for older frontends and stored `touchpadZoom` preferences. Page
/// pinch is now always suppressed at the GTK layer; only the expanded viewer
/// receives the forwarded gesture, so there is nothing left to toggle.
#[tauri::command]
fn set_touchpad_zoom(enabled: bool, webview: tauri::Webview) -> Result<(), String> {
    renderer::ensure_main(webview.label())?;
    let _ = enabled;
    Ok(())
}

#[tauri::command]
async fn document_changed(
    document_id: Option<String>,
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<bool, String> {
    renderer::ensure_main(webview.label())?;
    let window = webview.label().to_owned();
    let Some((id, baseline)) = state
        .document_registry()
        .change_probe(&window, document_id.as_deref())?
    else {
        return Ok(false);
    };
    let fingerprint = baseline.fingerprint.clone();
    let path = baseline.path.clone();
    let changed = tauri::async_runtime::spawn_blocking(move || document::changed(&baseline))
        .await
        .map_err(|error| error.to_string())?;
    // A save, reload or close can complete while the disk check is running.
    // Only report a change against the baseline that is still live.
    let live = state
        .document_registry()
        .change_probe(&window, document_id.as_deref());
    Ok(changed
        && live.ok().flatten().is_some_and(|(live_id, document)| {
            live_id == id && document.path == path && document.fingerprint == fingerprint
        }))
}

#[tauri::command]
fn set_title(
    name: String,
    dirty: bool,
    webview: tauri::Webview,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    renderer::ensure_main(webview.label())?;
    let title = if name.is_empty() {
        "Spelt".to_string()
    } else {
        format!("{}{} — Spelt", if dirty { "● " } else { "" }, name)
    };
    window.set_title(&title).map_err(|error| error.to_string())
}

#[tauri::command]
fn request_quit(webview: tauri::Webview, app: tauri::AppHandle) -> Result<bool, String> {
    renderer::ensure_main(webview.label())?;
    Ok(begin_guarded_quit(&app))
}

#[tauri::command]
fn quit_window_cancel(
    token: u64,
    webview: tauri::Webview,
    app: tauri::AppHandle,
) -> Result<(), String> {
    renderer::ensure_main(webview.label())?;
    let state = app.state::<Arc<AppState>>();
    state.updater.disarm_install();
    state
        .quit
        .lock_or_recover()
        .cancel_window(token, webview.label());
    Ok(())
}

#[tauri::command]
fn close_window(
    quit_token: Option<u64>,
    discard_recovery: Option<Vec<DiscardDocument>>,
    webview: tauri::Webview,
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<(), String> {
    renderer::ensure_main(webview.label())?;
    if state
        .window_transfers
        .lock_or_recover()
        .values()
        .any(|transfer| transfer.source == webview.label())
    {
        return Err("Wait for the document to finish moving before closing this window.".into());
    }
    // Keep the metadata until Destroyed; clearing recovery before native
    // destruction can erase the only copy of a dirty document.
    let discard_recovery = discard_recovery.filter(|items| !items.is_empty());
    {
        let mut registry = state.document_registry();
        // Lock ownership against transfers for the whole admit/destroy window.
        registry.begin_close(webview.label())?;
        if let Some(items) = &discard_recovery {
            let ids: Vec<String> = items.iter().map(|item| item.document_id.clone()).collect();
            if let Err(error) = registry.validate_owned(webview.label(), &ids) {
                registry.end_close(webview.label());
                return Err(error);
            }
        }
    }
    let admission = {
        let mut quit = state.quit.lock_or_recover();
        if quit.is_current(webview.label()) {
            match quit_token {
                Some(token) if quit.admit_close(token, webview.label()) => Ok(()),
                Some(_) => Err("This quit request is no longer active.".to_string()),
                None => Err("This window is being quit; provide the quit token.".to_string()),
            }
        } else if quit_token.is_some() {
            Err("This quit request is no longer active.".to_string())
        } else {
            Ok(())
        }
    };
    if let Err(error) = admission {
        state.document_registry().end_close(webview.label());
        return Err(error);
    }
    if let Some(items) = discard_recovery {
        state
            .window_recovery_cleanup
            .lock_or_recover()
            .insert(webview.label().into(), items);
    }
    // Keep document ownership usable if the platform rejects destruction.
    state
        .quit
        .lock_or_recover()
        .normal_close_approved(webview.label());
    if let Err(error) = window.destroy() {
        state
            .window_recovery_cleanup
            .lock_or_recover()
            .remove(webview.label());
        state.document_registry().end_close(webview.label());
        state
            .quit
            .lock_or_recover()
            .normal_close_cancelled(webview.label());
        if let Some(token) = quit_token {
            state
                .quit
                .lock_or_recover()
                .close_failed(token, webview.label());
        }
        return Err(error.to_string());
    }
    cancel_window_renders(&app, state.inner(), webview.label());
    cleanup_workspace(&state, webview.label());
    if workspace::window_labels().is_empty() {
        if let Some(renderer) = app.get_webview_window(renderer::RENDERER_LABEL) {
            let _ = renderer.destroy();
        }
    }
    Ok(())
}

#[tauri::command]
fn toggle_fullscreen(webview: tauri::Webview, window: tauri::Window) -> Result<(), String> {
    renderer::ensure_main(webview.label())?;
    window
        .set_fullscreen(!window.is_fullscreen().map_err(|error| error.to_string())?)
        .map_err(|error| error.to_string())
}

#[tauri::command(async)]
fn reveal_path(
    path: String,
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<(), String> {
    renderer::ensure_main(webview.label())?;
    let scope = state
        .window_folders
        .lock_or_recover()
        .get(webview.label())
        .map(|(_, scope)| scope.clone())
        .ok_or("Open a workspace folder first.")?;
    let path = scope.validated_source(Path::new(&path))?;
    app.opener()
        .reveal_item_in_dir(path)
        .map_err(|error| error.to_string())
}

#[tauri::command(async)]
fn reveal_document(
    document_id: Option<String>,
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<(), String> {
    renderer::ensure_main(webview.label())?;
    let path = state
        .document_registry()
        .get_for(webview.label(), document_id.as_deref())?
        .ok_or("Save the document first.")?
        .path;
    app.opener()
        .reveal_item_in_dir(path)
        .map_err(|error| error.to_string())
}

#[tauri::command(async)]
fn rename_document(
    document_id: Option<String>,
    name: String,
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<Saved, String> {
    renderer::ensure_main(webview.label())?;
    if !is_markdown(Path::new(&name)) {
        return Err("Use a Markdown filename (.md, .markdown, .mdown or .mdtxt).".into());
    }
    let mut registry = state.document_registry();
    let id = registry.id_for(webview.label(), document_id.as_deref(), true)?;
    registry.ensure_not_writing(&id)?;
    let original = registry
        .get(Some(&id))?
        .ok_or("Save the document before renaming it.")?;
    registry.check_destination(&id, &original.path.with_file_name(&name))?;
    let renamed = document::rename(&original, &name)?;
    let result = Saved {
        version_warning: None,
        document_id: id.clone(),
        line_ending: renamed.line_ending,
        path: renamed.path.to_string_lossy().into(),
        name,
    };
    registry.sessions.insert(id, Some(renamed));
    state.folder_scan_revision.fetch_add(1, Ordering::Relaxed);
    Ok(result)
}

#[tauri::command(async)]
fn duplicate_document(
    document_id: Option<String>,
    content: String,
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<Option<String>, String> {
    renderer::ensure_main(webview.label())?;
    let (id, original) = {
        let registry = state.document_registry();
        let id = registry.id_for(webview.label(), document_id.as_deref(), true)?;
        let original = registry.get(Some(&id))?;
        (id, original)
    };
    let mut dialog = app
        .dialog()
        .file()
        .add_filter("Markdown", &["md", "markdown"]);
    if let Some(document) = &original {
        let stem = document
            .path
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy();
        dialog = dialog
            .set_directory(document.path.parent().unwrap_or(Path::new(".")))
            .set_file_name(format!("{stem} copy.md"));
    } else {
        dialog = dialog.set_file_name("Untitled copy.md");
    }
    let Some(file) = dialog.blocking_save_file() else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|error| error.to_string())?;
    let path =
        document::save_destination(&path, None).map_err(|error| error.message().to_string())?;
    let (original, encoding) = {
        let mut registry = state.document_registry();
        registry.id_for(webview.label(), Some(&id), true)?;
        let original = registry.get(Some(&id))?;
        if original
            .as_ref()
            .is_some_and(|document| path.canonicalize().ok().as_ref() == Some(&document.path))
        {
            return Err("Choose a different destination for the duplicate.".into());
        }
        registry.reserve_write(&id, &path, false)?;
        (original, registry.encoding.get(&id).copied())
    };
    let _reservation = DocumentWrite {
        state: state.inner(),
        id: &id,
    };
    let saved = document::save_to_destination(path, &content, original.as_ref(), false, encoding)
        .map_err(|error| error.message().to_string())?;
    state.folder_scan_revision.fetch_add(1, Ordering::Relaxed);
    Ok(Some(saved.path.to_string_lossy().into()))
}

#[tauri::command(async)]
fn document_disk_version(
    document_id: String,
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<String, String> {
    renderer::ensure_main(webview.label())?;
    let document = state
        .document_registry()
        .get_for(webview.label(), Some(&document_id))?
        .ok_or("This document has no file on disk.")?;
    document::read_disk_version(&document)
}

/// Return the math/Mermaid jobs for a standalone export without opening a
/// native dialog. The UI renders them with the same local assets the preview
/// uses, then passes typed assets back to `export_html` for validation.
#[tauri::command(async)]
async fn prepare_html_export(
    document_id: Option<String>,
    content: String,
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<export::PreparedExport, String> {
    renderer::ensure_main(webview.label())?;
    let state = Arc::clone(&state);
    let path = state
        .document_registry()
        .get_for(webview.label(), document_id.as_deref())?
        .map(|document| document.path);
    tauri::async_runtime::spawn_blocking(move || {
        export::prepare(
            &content,
            path.as_deref().and_then(Path::parent),
            &markdown::DEFAULT_RENDER_LIMITS,
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Reject an HTML destination that is the open document itself or is already
/// open in another document. Callers hold the registry lock through the final
/// atomic persist so a concurrent open/save/rename cannot race the check.
fn check_export_destination(
    registry: &workspace::Registry,
    id: &str,
    path: &Path,
) -> Result<(), String> {
    let destination = workspace::Registry::destination(path)?;
    if registry
        .get(Some(id))?
        .is_some_and(|document| document.path == destination)
    {
        return Err("Choose an HTML destination separate from the open document.".into());
    }
    registry.check_destination(id, path)
}

#[tauri::command(async)]
async fn export_html(
    document_id: Option<String>,
    content: String,
    assets: Option<Vec<export::ExportAsset>>,
    theme: Option<export::ExportTheme>,
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<Option<String>, String> {
    renderer::ensure_main(webview.label())?;
    let id = state
        .document_registry()
        .id_for(webview.label(), document_id.as_deref(), true)?;
    let original = state
        .document_registry()
        .get_for(webview.label(), Some(&id))?;
    let Some(file) = app
        .dialog()
        .file()
        .add_filter("HTML", &["html"])
        .set_file_name("document.html")
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|error| error.to_string())?;
    let path =
        document::save_destination(&path, None).map_err(|error| error.message().to_string())?;
    check_export_destination(&state.document_registry(), &id, &path)?;
    let base = original
        .as_ref()
        .and_then(|document| document.path.parent())
        .map(Path::to_path_buf);
    let assets = assets.unwrap_or_default();
    let theme = theme.unwrap_or_default();
    // Render through the native sanitizer again; never export author-controlled
    // webview HTML, and validate every rendered asset before inserting it.
    let output = tauri::async_runtime::spawn_blocking(move || {
        export::export_document(
            &content,
            base.as_deref(),
            &markdown::DEFAULT_RENDER_LIMITS,
            assets,
            theme,
        )
    })
    .await
    .map_err(|error| error.to_string())??;
    // Rendering can take long enough for another window to open, save, or
    // rename onto this destination. Revalidate and reserve the destination,
    // then release the registry lock before performing disk I/O so other
    // windows are not stalled.
    {
        let mut registry = state.document_registry();
        registry.id_for(webview.label(), Some(&id), true)?;
        // The image base and destination checks were derived from this path. If
        // the document was saved elsewhere or renamed while rendering, require a
        // fresh export instead of writing a mixed snapshot.
        if registry
            .get(Some(&id))?
            .as_ref()
            .map(|document| document.path.clone())
            != original.as_ref().map(|document| document.path.clone())
        {
            return Err("The document changed while exporting. Try again.".into());
        }
        check_export_destination(&registry, &id, &path)?;
        registry.reserve_write(&id, &path, false)?;
    }
    let _reservation = DocumentWrite {
        state: state.inner(),
        id: &id,
    };
    let export_path = path.clone();
    tauri::async_runtime::spawn_blocking(move || write_exported_html(&export_path, &output))
        .await
        .map_err(|error| error.to_string())??;
    Ok(Some(path.to_string_lossy().into()))
}

fn write_exported_html(path: &Path, output: &str) -> Result<(), String> {
    let parent = path.parent().ok_or("Invalid export path")?;
    let existing = match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() {
                return Err(
                    "Refusing to export through a symbolic link. Choose a regular file.".into(),
                );
            }
            if !metadata.is_file() {
                return Err("Please export to a regular file.".into());
            }
            Some(metadata)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(format!("Could not inspect the export path: {error}")),
    };
    let builder = tempfile::Builder::new();
    #[cfg(unix)]
    let mut builder = builder;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if existing.is_none() {
            builder.permissions(fs::Permissions::from_mode(0o666));
        }
    }
    let mut temp = builder
        .tempfile_in(parent)
        .map_err(|error| format!("Could not create export file: {error}"))?;
    if let Some(metadata) = existing {
        temp.as_file()
            .set_permissions(metadata.permissions())
            .map_err(|error| error.to_string())?;
    }
    {
        use std::io::Write;
        temp.write_all(output.as_bytes())
            .map_err(|error| format!("Could not write export file: {error}"))?;
        temp.as_file()
            .sync_all()
            .map_err(|error| error.to_string())?;
    }
    temp.persist(path)
        .map_err(|error| format!("Could not save exported HTML: {}", error.error))?;
    if let Ok(directory) = fs::File::open(parent) {
        let _ = directory.sync_all();
    }
    Ok(())
}

#[derive(Serialize)]
struct SearchHit {
    path: String,
    name: String,
    snippet: String,
    line: usize,
    offset: usize,
    length: usize,
    fingerprint: String,
}
#[derive(Default, Serialize)]
struct SearchResults {
    results: Vec<SearchHit>,
    truncated: bool,
    cancelled: bool,
}

impl SearchResults {
    fn cancelled() -> Self {
        Self {
            cancelled: true,
            ..Self::default()
        }
    }
}

#[cfg(test)]
fn search_folder_at(path: &Path, query: &str) -> Result<SearchResults, String> {
    search_folder_filtered(path, query, "", "")
}

// Pre-parsed comma-separated, case-insensitive path substrings; * spans any characters.
fn parse_search_patterns(patterns: &str) -> Vec<Vec<String>> {
    patterns
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|pattern| {
            pattern
                .to_lowercase()
                .split('*')
                .map(str::to_owned)
                .collect()
        })
        .collect()
}

fn compiled_path_matches(path_lower: &str, patterns: &[Vec<String>]) -> bool {
    patterns.iter().any(|parts| {
        let mut remaining = path_lower;
        parts.iter().all(|part| {
            if let Some(at) = remaining.find(part.as_str()) {
                remaining = &remaining[at + part.len()..];
                true
            } else {
                false
            }
        })
    })
}

fn contains_ascii_ignore_case(haystack: &[u8], needle_lower: &[u8]) -> bool {
    if needle_lower.is_empty() {
        return true;
    }
    if haystack.len() < needle_lower.len() {
        return false;
    }
    let first_lower = needle_lower[0];
    let first_upper = first_lower.to_ascii_uppercase();
    let end = haystack.len() - needle_lower.len();
    let mut i = 0;
    while i <= end {
        let b = haystack[i];
        if b == first_lower || b == first_upper {
            let mut matched = true;
            for j in 1..needle_lower.len() {
                if haystack[i + j].to_ascii_lowercase() != needle_lower[j] {
                    matched = false;
                    break;
                }
            }
            if matched {
                return true;
            }
        }
        i += 1;
    }
    false
}

#[cfg(test)]
fn search_folder_filtered(
    path: &Path,
    query: &str,
    include: &str,
    exclude: &str,
) -> Result<SearchResults, String> {
    let path = path.canonicalize().map_err(|e| e.to_string())?;
    let scan = scan_folder(&path)?;
    Ok(search_folder_entries(
        &path,
        &scan,
        query,
        include,
        exclude,
        &[],
        &|| false,
    ))
}

fn folder_search_path_key(path: &str) -> std::borrow::Cow<'_, str> {
    #[cfg(windows)]
    {
        std::borrow::Cow::Owned(path.replace('\\', "/").to_lowercase())
    }
    #[cfg(not(windows))]
    {
        std::borrow::Cow::Borrowed(path)
    }
}

fn search_folder_entries(
    path: &Path,
    scan: &FolderScan,
    query: &str,
    include: &str,
    exclude: &str,
    open_paths: &[String],
    cancelled: &dyn Fn() -> bool,
) -> SearchResults {
    use std::{borrow::Cow, io::Read};
    let (entries, truncated, skipped) = scan;
    let query = query.to_lowercase();
    let mut result = SearchResults {
        truncated: *truncated || *skipped > 0,
        ..SearchResults::default()
    };
    if query.is_empty() {
        return result;
    }
    let mut budget = 16 * 1024 * 1024_u64;
    let mut ascii_folded = String::new();
    let include_patterns = parse_search_patterns(include);
    let exclude_patterns = parse_search_patterns(exclude);
    let query_is_ascii = query.is_ascii();
    let open_paths: std::collections::HashSet<_> = open_paths
        .iter()
        .map(|path| folder_search_path_key(path))
        .collect();
    for entry in entries.iter().filter(|entry| !entry.directory) {
        if cancelled() {
            return SearchResults::cancelled();
        }
        if !open_paths.is_empty() && open_paths.contains(&folder_search_path_key(&entry.path)) {
            continue;
        }
        if !include_patterns.is_empty() || !exclude_patterns.is_empty() {
            let relative = Path::new(&entry.path)
                .strip_prefix(path)
                .unwrap_or(Path::new(&entry.path))
                .to_string_lossy()
                .replace('\\', "/")
                .to_lowercase();
            if (!include_patterns.is_empty()
                && !compiled_path_matches(&relative, &include_patterns))
                || compiled_path_matches(&relative, &exclude_patterns)
            {
                continue;
            }
        }
        if result.results.len() >= 100 || budget == 0 {
            result.truncated = true;
            break;
        }
        let candidate = match Path::new(&entry.path).canonicalize() {
            Ok(candidate) if candidate.starts_with(path) => candidate,
            _ => {
                result.truncated = true;
                continue;
            }
        };
        let cap = budget.min(2 * 1024 * 1024);
        let metadata = match fs::metadata(&candidate) {
            Ok(metadata) if metadata.len() <= cap => metadata,
            _ => {
                result.truncated = true;
                continue;
            }
        };
        let mut content = String::with_capacity(metadata.len() as usize);
        let read = fs::File::open(&candidate)
            .and_then(|file| file.take(cap + 1).read_to_string(&mut content));
        budget = budget.saturating_sub(content.len() as u64);
        if read.is_err() || content.len() as u64 > cap {
            result.truncated = true;
            continue;
        }
        // Match the document loader's BOM/CRLF normalization and JavaScript's
        // UTF-16 offsets so clicking a line opens the right source location.
        let without_bom = content.strip_prefix('\u{feff}').unwrap_or(&content);
        let content = if without_bom.contains("\r\n") {
            Cow::Owned(without_bom.replace("\r\n", "\n"))
        } else {
            Cow::Borrowed(without_bom)
        };
        if query_is_ascii
            && content.is_ascii()
            && !contains_ascii_ignore_case(content.as_bytes(), query.as_bytes())
        {
            continue;
        }
        let mut offset = 0;
        let mut fingerprint = None;
        for (index, raw) in content.split_inclusive('\n').enumerate() {
            if index % 128 == 0 && cancelled() {
                return SearchResults::cancelled();
            }
            let line = raw.strip_suffix('\n').unwrap_or(raw);
            let ascii = line.is_ascii();
            let found = if ascii {
                if line.bytes().any(|byte| byte.is_ascii_uppercase()) {
                    ascii_folded.clear();
                    ascii_folded.extend(
                        line.bytes()
                            .map(|byte| char::from(byte.to_ascii_lowercase())),
                    );
                    ascii_folded.find(&query)
                } else {
                    line.find(&query)
                }
            } else {
                line.to_lowercase().find(&query)
            };
            let utf16_length = if ascii {
                line.len()
            } else {
                line.encode_utf16().count()
            };
            if let Some(found) = found {
                if result.results.len() >= 100 {
                    result.truncated = true;
                    break;
                }
                // Lowercase expansion (e.g. İ -> i + combining dot) changes
                // folded lengths. Map back before slicing the original line.
                let mut folded_bytes = 0;
                let original_index = if ascii {
                    found
                } else {
                    line.chars()
                        .position(|character| {
                            folded_bytes +=
                                character.to_lowercase().map(char::len_utf8).sum::<usize>();
                            folded_bytes > found
                        })
                        .unwrap_or(0)
                };
                let start = original_index.saturating_sub(40);
                let snippet = line.chars().skip(start).take(180).collect();
                result.results.push(SearchHit {
                    path: entry.path.clone(),
                    name: entry.name.clone(),
                    snippet,
                    line: index + 1,
                    offset,
                    length: utf16_length,
                    fingerprint: fingerprint
                        .get_or_insert_with(|| document::fingerprint(content.as_bytes()))
                        .clone(),
                });
            }
            offset += utf16_length + usize::from(raw.len() != line.len());
        }
    }
    result
}

#[tauri::command(async)]
async fn search_folder(
    query: String,
    include: Option<String>,
    exclude: Option<String>,
    open_paths: Option<Vec<String>>,
    request_id: u64,
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<SearchResults, String> {
    renderer::ensure_main(webview.label())?;
    if query.len() > 1024 {
        return Err("Use a shorter search query.".into());
    }
    let window = webview.label().to_owned();
    let scan_revision = state.folder_scan_revision.load(Ordering::Relaxed);
    let (counter, epoch, path, cached) = {
        let folders = state.window_folders.lock_or_recover();
        let mut searches = state.folder_searches.lock_or_recover();
        let entry = searches.entry(window.clone()).or_default();
        let Some(epoch) = entry.begin(request_id) else {
            return Ok(SearchResults::cancelled());
        };
        if query.is_empty() {
            return Ok(SearchResults::default());
        }
        let path = folders
            .get(&window)
            .map(|(path, _)| path.clone())
            .ok_or("Open a folder to search files.")?;
        let cached = entry
            .scan
            .as_ref()
            .filter(|(root, time, revision, _)| {
                root == &path
                    && *revision == scan_revision
                    && time.elapsed() < Duration::from_secs(10)
            })
            .map(|(_, _, _, scan)| Arc::clone(scan));
        (Arc::clone(&entry.epoch), epoch, path, cached)
    };
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let cancelled = || counter.load(Ordering::Relaxed) != epoch;
        if cancelled() {
            return Ok(SearchResults::cancelled());
        }
        let scan = match cached {
            Some(scan) => scan,
            None => {
                let scan = Arc::new(scan_folder_while(
                    &path,
                    EnumerationLimits::default(),
                    &cancelled,
                )?);
                if cancelled() {
                    return Ok(SearchResults::cancelled());
                }
                if let Some(entry) = state.folder_searches.lock_or_recover().get_mut(&window) {
                    if !cancelled() {
                        entry.scan = Some((
                            path.clone(),
                            Instant::now(),
                            scan_revision,
                            Arc::clone(&scan),
                        ));
                    }
                }
                scan
            }
        };
        let results = search_folder_entries(
            &path,
            &scan,
            &query,
            include.as_deref().unwrap_or(""),
            exclude.as_deref().unwrap_or(""),
            open_paths.as_deref().unwrap_or_default(),
            &cancelled,
        );
        Ok(if cancelled() {
            SearchResults::cancelled()
        } else {
            results
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

fn validate_external_link(url: &str) -> Result<String, String> {
    if url.chars().any(char::is_control) {
        return Err("Only web and email links can open externally.".into());
    }
    let parsed = tauri::Url::parse(url)
        .map_err(|_| "Only web and email links can open externally.".to_string())?;
    match parsed.scheme() {
        "http" | "https" if parsed.host().is_some() => Ok(parsed.into()),
        "mailto" if !parsed.path().trim().is_empty() => Ok(parsed.into()),
        _ => Err("Only web and email links can open externally.".into()),
    }
}

#[tauri::command]
fn open_link(url: String, webview: tauri::Webview, app: tauri::AppHandle) -> Result<(), String> {
    renderer::ensure_main(webview.label())?;
    let validated = validate_external_link(&url)?;
    app.opener()
        .open_url(validated, None::<&str>)
        .map_err(|e| e.to_string())
}

fn is_executable_attachment(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|value| value.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "app"
            | "appimage"
            | "bat"
            | "cmd"
            | "com"
            | "command"
            | "csh"
            | "desktop"
            | "dll"
            | "dmg"
            | "exe"
            | "hta"
            | "jar"
            | "jnlp"
            | "js"
            | "jse"
            | "ksh"
            | "lnk"
            | "mjs"
            | "msi"
            | "msp"
            | "pkg"
            | "ps1"
            | "run"
            | "scr"
            | "sh"
            | "url"
            | "vb"
            | "vbe"
            | "vbs"
            | "wsf"
            | "wsh"
            | "zsh"
    )
}

#[tauri::command(async)]
fn open_document_attachment(
    document_id: Option<String>,
    link: String,
    reveal: bool,
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<(), String> {
    renderer::ensure_main(webview.label())?;
    let current = state
        .document_registry()
        .get_for(webview.label(), document_id.as_deref())?;
    let base = current
        .as_ref()
        .and_then(|document| document.path.parent())
        .ok_or("Save this document before opening relative links.")?;
    let path = resolve_link_path(base, &link)?;
    if reveal {
        return app
            .opener()
            .reveal_item_in_dir(&path)
            .map_err(|error| error.to_string());
    }
    if is_executable_attachment(&path) {
        return Err(
            "Executable files cannot be opened directly from a document link. Reveal them in the file manager instead."
                .into(),
        );
    }
    app.opener()
        .open_path(path.to_string_lossy().as_ref(), None::<&str>)
        .map_err(|error| error.to_string())
}

#[tauri::command(async)]
fn resolve_document_link(
    document_id: Option<String>,
    link: String,
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<String, String> {
    renderer::ensure_main(webview.label())?;
    let current = state
        .document_registry()
        .get_for(webview.label(), document_id.as_deref())?;
    let base = current
        .as_ref()
        .and_then(|document| document.path.parent())
        .ok_or("Save this document before opening relative links.")?;
    let path = resolve_link_path(base, &link)?;
    Ok(path.to_string_lossy().into())
}

fn has_uri_scheme(link: &str) -> bool {
    let first_segment = link.split(['/', '\\', '?', '#']).next().unwrap_or_default();
    let Some((prefix, _)) = first_segment.split_once(':') else {
        return false;
    };
    let mut bytes = prefix.bytes();
    bytes
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic())
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'-' | b'.'))
}

const LINK_MISSING: &str = "Linked file not found.";
fn resolve_link_path(base: &Path, link: &str) -> Result<PathBuf, String> {
    let base = base.canonicalize().map_err(|e| e.to_string())?;
    resolve_link_path_in_canonical(&base, link)
}

fn resolve_link_path_in_canonical(base: &Path, link: &str) -> Result<PathBuf, String> {
    if has_uri_scheme(link) || Path::new(link).is_absolute() {
        return Err("Unsupported file link.".into());
    }
    let without_fragment = link.split('#').next().unwrap_or("");
    let path_part = without_fragment.split('?').next().unwrap_or("");
    let decoded = percent_encoding::percent_decode_str(path_part)
        .decode_utf8()
        .map_err(|e| e.to_string())?;
    if decoded.is_empty() || Path::new(decoded.as_ref()).is_absolute() {
        return Err("Unsupported file link.".into());
    }
    let path = base.join(decoded.as_ref()).canonicalize().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            LINK_MISSING.to_string()
        } else {
            e.to_string()
        }
    })?;
    if !path.starts_with(base) {
        return Err("This link points outside the document folder.".into());
    }
    if !path.is_file() {
        return Err("This link does not point to a file.".into());
    }
    Ok(path)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PickedTarget {
    path: String,
    kind: PickerKind,
}

struct PickerGuard<'a> {
    active: &'a Mutex<bool>,
}

impl Drop for PickerGuard<'_> {
    fn drop(&mut self) {
        *self.active.lock_or_recover() = false;
    }
}

fn begin_picker(state: &AppState) -> Result<PickerGuard<'_>, String> {
    let mut active = state.picker_active.lock_or_recover();
    if *active {
        return Err("A file picker is already open.".into());
    }
    *active = true;
    Ok(PickerGuard {
        active: &state.picker_active,
    })
}

/// Choose a usable starting directory for the native dialog. A selected file
/// starts in its parent folder; anything missing falls back to the supplied
/// default (home or current directory), and a missing default simply opens the
/// platform's normal default location.
fn resolve_picker_start(start: Option<&str>, fallback: Option<PathBuf>) -> Option<PathBuf> {
    let selected = start.and_then(|value| {
        let path = PathBuf::from(value);
        if path.is_dir() {
            Some(path)
        } else if path.is_file() {
            path.parent().map(Path::to_path_buf)
        } else {
            None
        }
    });
    selected
        .filter(|path| path.is_dir())
        .or_else(|| fallback.filter(|path| path.is_dir()))
}

#[tauri::command]
async fn pick_open_target(
    kind: PickerKind,
    start: Option<String>,
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<Option<PickedTarget>, String> {
    renderer::ensure_main(webview.label())?;
    let _guard = begin_picker(state.inner())?;
    let fallback = app
        .path()
        .home_dir()
        .ok()
        .or_else(|| std::env::current_dir().ok());
    let start = resolve_picker_start(start.as_deref(), fallback);
    let handle = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = handle.dialog().file();
        if let Some(start) = start {
            dialog = dialog.set_directory(start);
        }
        match kind {
            PickerKind::File => dialog
                .add_filter("Markdown", MARKDOWN_EXTENSIONS)
                .blocking_pick_file(),
            PickerKind::Folder => dialog.blocking_pick_folder(),
        }
        .map(|file| file.into_path().map_err(|error| error.to_string()))
        .transpose()
    })
    .await
    .map_err(|error| error.to_string())??;
    Ok(picked.map(|path| PickedTarget {
        path: path.to_string_lossy().into(),
        kind,
    }))
}

fn ensure_renderer_window(app: &tauri::AppHandle, state: &AppState) -> Result<(), String> {
    if *state.renderer_recycling.lock_or_recover() != RendererRecycle::Idle {
        return Err("The diagram renderer is restarting. Try again.".into());
    }
    if app.get_webview_window(renderer::RENDERER_LABEL).is_some() {
        return Ok(());
    }
    let _guard = state.renderer_creation.lock_or_recover();
    if *state.renderer_recycling.lock_or_recover() != RendererRecycle::Idle {
        return Err("The diagram renderer is restarting. Try again.".into());
    }
    if app.get_webview_window(renderer::RENDERER_LABEL).is_some() {
        return Ok(());
    }
    state.renderer.lock_or_recover().reset_ready();
    renderer::build_window(app)
        .map_err(|error| format!("Could not start the diagram renderer: {error}"))?;
    Ok(())
}

/// Serializes the recycling decision with request submission. A request can
/// never observe a non-recycling renderer, pause, and then record pending work
/// after finish_recycle has already decided there was none.
fn begin_renderer_recycle(state: &AppState) -> bool {
    let _handoff = state.renderer_handoff.lock_or_recover();
    let mut recycling = state.renderer_recycling.lock_or_recover();
    if *recycling == RendererRecycle::Destroying {
        return false;
    }
    *recycling = RendererRecycle::Destroying;
    state.renderer.lock_or_recover().reset_ready();
    true
}

fn finish_renderer_recycle_locked(state: &AppState) -> bool {
    let _handoff = state.renderer_handoff.lock_or_recover();
    *state.renderer_recycling.lock_or_recover() = RendererRecycle::Idle;
    !state.renderer.lock_or_recover().is_empty()
}

fn fail_renderer_recycle(state: &AppState) -> Vec<String> {
    let _handoff = state.renderer_handoff.lock_or_recover();
    let survivors = state.renderer.lock_or_recover().take_all_pending();
    *state.renderer_recycling.lock_or_recover() = RendererRecycle::Retry;
    survivors
}

#[cfg(test)]
fn submit_renderer_request(state: &AppState, request: RenderRequest) -> Result<bool, String> {
    let _handoff = state.renderer_handoff.lock_or_recover();
    if *state.renderer_recycling.lock_or_recover() != RendererRecycle::Idle {
        return Err("The diagram renderer is restarting. Try again.".into());
    }
    state
        .renderer
        .lock_or_recover()
        .submit(request)
        .map_err(|error| error.to_string())
}

fn submit_window_renderer_request(
    state: &AppState,
    window: &str,
    mut request: RenderRequest,
) -> Result<(RenderRequest, bool), String> {
    let _handoff = state.renderer_handoff.lock_or_recover();
    if *state.renderer_recycling.lock_or_recover() != RendererRecycle::Idle {
        return Err("The diagram renderer is restarting. Try again.".into());
    }
    let native = state
        .render_routes
        .lock_or_recover()
        .record(window, &request.id)?;
    request.id = native.clone();
    let result = state
        .renderer
        .lock_or_recover()
        .submit(request.clone())
        .map_err(|error| error.to_string());
    match result {
        Ok(dispatch) => Ok((request, dispatch)),
        Err(error) => {
            state.render_routes.lock_or_recover().remove(&native);
            Err(error)
        }
    }
}
fn cancel_window_renders(app: &tauri::AppHandle, state: &AppState, window: &str) {
    let mut recycle = false;
    let ids = {
        let _handoff = state.renderer_handoff.lock_or_recover();
        let ids = state.render_routes.lock_or_recover().take_window(window);
        let mut transport = state.renderer.lock_or_recover();
        for id in &ids {
            recycle |= transport.cancel(id).ok().flatten().unwrap_or(false);
        }
        ids
    };
    for id in ids {
        let _ = app.emit_to(
            renderer::RENDERER_LABEL,
            "mermaid-render-cancel",
            CancelRequest { id },
        );
    }
    if recycle {
        recycle_renderer(app, state);
    }
}

/// A dispatched request observed a missing window. Readiness belongs to the
/// actual create/ready path: a stale no-window observation must not reset a
/// replacement that became ready in the meantime.
fn finish_dispatched_missing_window(
    state: &AppState,
    request_id: &str,
    ensure: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    match ensure() {
        Ok(()) => Ok(()),
        Err(error) => {
            let _ = state.renderer.lock_or_recover().cancel(request_id);
            Err(error)
        }
    }
}

/// Marks the renderer unavailable before calling `destroy()` (which may remove
/// the window asynchronously), then waits for actual destruction before a
/// rebuild. New requests fail explicitly while recycling instead of attaching
/// to a doomed window and waiting forever.
fn recycle_renderer(app: &tauri::AppHandle, state: &AppState) {
    let _creation = state.renderer_creation.lock_or_recover();
    if !begin_renderer_recycle(state) {
        return;
    }
    drop(_creation);
    if let Some(window) = app.get_webview_window(renderer::RENDERER_LABEL) {
        let _ = window.destroy();
    }
    let app = app.clone();
    std::thread::spawn(move || finish_recycle(app));
}

fn finish_recycle(app: tauri::AppHandle) {
    let state = app.state::<Arc<AppState>>();
    let mut destroyed = false;
    for _ in 0..2 {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if app.get_webview_window(renderer::RENDERER_LABEL).is_none() {
                destroyed = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        if destroyed {
            break;
        }
        if let Some(window) = app.get_webview_window(renderer::RENDERER_LABEL) {
            let _ = window.destroy();
        }
    }

    if !destroyed {
        for id in fail_renderer_recycle(state.inner()) {
            emit_render_failure(
                &app,
                &id,
                "timeout",
                "The diagram renderer could not restart.",
            );
        }
        return;
    }

    let has_pending = finish_renderer_recycle_locked(state.inner());
    if !has_pending {
        return;
    }
    if let Err(error) = ensure_renderer_window(&app, state.inner()) {
        let survivors = state.renderer.lock_or_recover().take_all_pending();
        for id in survivors {
            emit_render_failure(
                &app,
                &id,
                "timeout",
                &format!("The diagram renderer could not restart: {error}"),
            );
        }
    }
}

fn emit_render_result(app: &tauri::AppHandle, mut event: renderer::RenderResultEvent) {
    let state = app.state::<Arc<AppState>>();
    let route = state.render_routes.lock_or_recover().remove(&event.id);
    if let Some((owner, client_id)) = route {
        event.id = client_id;
        let _ = app.emit_to(&owner, "mermaid-render-result", event);
    }
}

fn emit_render_failure(app: &tauri::AppHandle, id: &str, code: &str, message: &str) {
    emit_render_result(
        app,
        renderer::RenderResultEvent {
            id: id.into(),
            ok: false,
            svg: None,
            error: Some(renderer::RenderFailure {
                code: code.into(),
                message: message.into(),
            }),
            sanitized: false,
        },
    );
}

fn ensure_renderer_reaper(app: &tauri::AppHandle, state: &AppState) {
    if state.renderer_reaper_started.swap(true, Ordering::SeqCst) {
        return;
    }
    let cleanup = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(5));
        let state = cleanup.state::<Arc<AppState>>();
        let expired = state.renderer.lock_or_recover().prune(Instant::now());
        let had_expired = !expired.is_empty();
        for id in expired {
            emit_render_failure(
                &cleanup,
                &id,
                "timeout",
                "The diagram renderer did not answer in time.",
            );
        }
        if had_expired {
            recycle_renderer(&cleanup, state.inner());
        }
    });
}

#[tauri::command]
async fn mermaid_render_request(
    request: RenderRequest,
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<(), String> {
    renderer::ensure_main(webview.label())?;
    ensure_renderer_reaper(&app, state.inner());
    let expired = state.renderer.lock_or_recover().prune(Instant::now());
    let had_expired = !expired.is_empty();
    for id in expired {
        emit_render_failure(
            &app,
            &id,
            "timeout",
            "The diagram renderer did not answer in time.",
        );
    }
    let retry = *state.renderer_recycling.lock_or_recover() == RendererRecycle::Retry;
    if had_expired || retry {
        recycle_renderer(&app, state.inner());
    }
    let (request, dispatch) =
        submit_window_renderer_request(state.inner(), webview.label(), request)?;
    if dispatch {
        if app.get_webview_window(renderer::RENDERER_LABEL).is_none() {
            if let Err(error) = finish_dispatched_missing_window(state.inner(), &request.id, || {
                ensure_renderer_window(&app, state.inner())
            }) {
                state.render_routes.lock_or_recover().remove(&request.id);
                return Err(error);
            }
        } else if let Err(error) = app.emit_to(
            renderer::RENDERER_LABEL,
            "mermaid-render-request",
            request.clone(),
        ) {
            let _ = state.renderer.lock_or_recover().cancel(&request.id);
            state.render_routes.lock_or_recover().remove(&request.id);
            recycle_renderer(&app, state.inner());
            return Err(error.to_string());
        }
    } else if app.get_webview_window(renderer::RENDERER_LABEL).is_none() {
        if let Err(error) = ensure_renderer_window(&app, state.inner()) {
            let _ = state.renderer.lock_or_recover().cancel(&request.id);
            state.render_routes.lock_or_recover().remove(&request.id);
            return Err(error);
        }
    }
    Ok(())
}

#[tauri::command]
fn mermaid_render_cancel(
    id: String,
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<(), String> {
    renderer::ensure_main(webview.label())?;
    let (id, outcome) = {
        let _handoff = state.renderer_handoff.lock_or_recover();
        let Some(native) = state
            .render_routes
            .lock_or_recover()
            .find(webview.label(), &id)?
        else {
            return Ok(());
        };
        let outcome = state
            .renderer
            .lock_or_recover()
            .cancel(&native)
            .map_err(|error| error.to_string())?;
        state.render_routes.lock_or_recover().remove(&native);
        (native, outcome)
    };
    if let Some(dispatched) = outcome {
        let _ = app.emit_to(
            renderer::RENDERER_LABEL,
            "mermaid-render-cancel",
            CancelRequest { id },
        );
        if dispatched {
            // Mermaid has no cancellation API. Destroy the renderer so a
            // cancelled active render cannot keep the queue hung forever.
            recycle_renderer(&app, state.inner());
        }
    }
    Ok(())
}

#[tauri::command(async)]
fn mermaid_renderer_ready(
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<(), String> {
    renderer::ensure_renderer(webview.label())?;
    let (expired, pending) = {
        let _handoff = state.renderer_handoff.lock_or_recover();
        if *state.renderer_recycling.lock_or_recover() != RendererRecycle::Idle {
            return Ok(());
        }
        let mut transport = state.renderer.lock_or_recover();
        let expired = transport.prune(Instant::now());
        (expired, transport.mark_ready())
    };
    for id in expired {
        emit_render_failure(
            &app,
            &id,
            "timeout",
            "The diagram renderer did not answer in time.",
        );
    }
    let mut first_error = None;
    for request in pending {
        if let Err(error) = app.emit_to(renderer::RENDERER_LABEL, "mermaid-render-request", request)
        {
            first_error.get_or_insert(error);
        }
    }
    match first_error {
        Some(error) => Err(error.to_string()),
        None => Ok(()),
    }
}

#[tauri::command]
async fn mermaid_render_result(
    id: String,
    result: RenderResult,
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<(), String> {
    renderer::ensure_renderer(webview.label())?;
    state
        .renderer
        .lock_or_recover()
        .take_dispatched(&id)
        .map_err(|error| error.to_string())?;
    let outcome =
        tauri::async_runtime::spawn_blocking(move || renderer::validate_dispatched(id, result))
            .await
            .map_err(|error| error.to_string())?;
    match outcome {
        AcceptOutcome::Accepted(event) => emit_render_result(&app, event),
        AcceptOutcome::Rejected { id, failure } => emit_render_result(
            &app,
            renderer::RenderResultEvent {
                id,
                ok: false,
                svg: None,
                error: Some(failure),
                sanitized: false,
            },
        ),
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod folder_tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn unreadable_subdirectories_are_skipped_instead_of_failing_the_folder() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("visible.md"), "# Visible").unwrap();
        let locked = directory.path().join("locked");
        fs::create_dir(&locked).unwrap();
        fs::write(locked.join("hidden.md"), "# Hidden").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();

        let result = scan_folder(directory.path());
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        let (entries, _, skipped) = result.unwrap();

        assert!(entries.iter().any(|entry| entry.name == "visible.md"));
        assert_eq!(skipped, 1);
    }
}

#[cfg(test)]
mod enumeration_tests {
    use super::*;

    #[test]
    fn browser_listing_stops_before_collecting_unbounded_children() {
        let directory = tempfile::tempdir().unwrap();
        for index in 0..20 {
            fs::write(directory.path().join(format!("note-{index}.md")), "# Note").unwrap();
        }
        let listed = browse_directory_with_limits(
            directory.path(),
            EnumerationLimits {
                inspected: 5,
                output: 4,
                depth: 12,
            },
        )
        .unwrap();
        assert!(listed.truncated);
        assert!(listed.entries.len() <= 4);
    }

    #[test]
    fn browser_listing_reports_output_truncation() {
        let directory = tempfile::tempdir().unwrap();
        for index in 0..8 {
            fs::write(directory.path().join(format!("note-{index}.md")), "# Note").unwrap();
        }
        let listed = browse_directory_with_limits(
            directory.path(),
            EnumerationLimits {
                inspected: 10_000,
                output: 2,
                depth: 12,
            },
        )
        .unwrap();
        assert!(listed.truncated);
        assert_eq!(listed.entries.len(), 2);
    }

    #[test]
    fn folder_scan_counts_inspected_entries_before_sorting_and_filters() {
        let directory = tempfile::tempdir().unwrap();
        for index in 0..10 {
            fs::write(
                directory.path().join(format!("{index}.txt")),
                "not markdown",
            )
            .unwrap();
        }
        fs::write(directory.path().join("z.md"), "# Markdown").unwrap();
        let (entries, truncated, _) = scan_folder_with_limits(
            directory.path(),
            EnumerationLimits {
                inspected: 3,
                output: 5_000,
                depth: 12,
            },
        )
        .unwrap();
        assert!(truncated);
        assert!(
            entries.len() < 2,
            "inspection cap must apply before collecting all children"
        );
    }

    #[test]
    fn folder_scan_depth_cap_reports_truncation() {
        let directory = tempfile::tempdir().unwrap();
        let nested = directory.path().join("one").join("two");
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("deep.md"), "# Deep").unwrap();
        let (_, truncated, _) = scan_folder_with_limits(
            directory.path(),
            EnumerationLimits {
                inspected: 10_000,
                output: 5_000,
                depth: 0,
            },
        )
        .unwrap();
        assert!(truncated);
    }
}

#[cfg(test)]
mod picker_tests {
    use super::*;

    #[test]
    fn a_selected_file_starts_the_dialog_in_its_parent_folder() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("note.md");
        fs::write(&file, "# Note").unwrap();
        assert_eq!(
            resolve_picker_start(Some(file.to_str().unwrap()), None),
            Some(directory.path().to_path_buf())
        );
    }

    #[test]
    fn missing_start_falls_back_and_missing_fallback_uses_the_platform_default() {
        let directory = tempfile::tempdir().unwrap();
        let missing = directory.path().join("missing");
        assert_eq!(
            resolve_picker_start(
                Some(missing.to_str().unwrap()),
                Some(directory.path().to_path_buf())
            ),
            Some(directory.path().to_path_buf())
        );
        assert_eq!(resolve_picker_start(None, None), None);
        assert_eq!(
            resolve_picker_start(None, Some(missing)),
            None,
            "a missing fallback must not become a dialog argument"
        );
    }

    #[test]
    fn duplicate_picker_launches_are_refused_until_the_first_finishes() {
        let state = AppState::default();
        let first = begin_picker(&state).unwrap();
        assert!(begin_picker(&state).is_err());
        drop(first);
        assert!(begin_picker(&state).is_ok());
    }
}

#[cfg(test)]
mod renderer_lifecycle_tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    fn request(id: &str) -> RenderRequest {
        RenderRequest {
            id: id.into(),
            source: "flowchart TD\n A-->B".into(),
            theme: renderer::RendererTheme::default(),
        }
    }

    #[test]
    fn failed_renderer_recycle_can_be_retried() {
        let state = AppState::default();
        assert!(submit_renderer_request(&state, request("pending")).is_ok());
        assert!(begin_renderer_recycle(&state));
        assert_eq!(fail_renderer_recycle(&state), ["pending"]);
        assert!(*state.renderer_recycling.lock_or_recover() == RendererRecycle::Retry);
        assert!(submit_renderer_request(&state, request("new")).is_err());
        assert!(begin_renderer_recycle(&state));
        assert!(*state.renderer_recycling.lock_or_recover() == RendererRecycle::Destroying);
        assert!(!finish_renderer_recycle_locked(&state));
        assert!(submit_renderer_request(&state, request("retry")).is_ok());
    }

    #[test]
    fn concurrent_submit_and_recycle_never_orphan_a_request() {
        for _ in 0..200 {
            let state = Arc::new(AppState::default());
            let barrier = Arc::new(Barrier::new(2));

            let submit_state = state.clone();
            let submit_barrier = barrier.clone();
            let submit = std::thread::spawn(move || {
                submit_barrier.wait();
                submit_renderer_request(&submit_state, request("race"))
            });

            let recycle_state = state.clone();
            let recycle_barrier = barrier.clone();
            let recycle = std::thread::spawn(move || {
                recycle_barrier.wait();
                begin_renderer_recycle(&recycle_state)
            });

            let submitted = submit.join().unwrap();
            let began_recycle = recycle.join().unwrap();
            let (recycling, pending) = {
                let _handoff = state.renderer_handoff.lock_or_recover();
                (
                    *state.renderer_recycling.lock_or_recover() == RendererRecycle::Destroying,
                    !state.renderer.lock_or_recover().is_empty(),
                )
            };

            match submitted {
                Ok(_) => {
                    assert!(
                        began_recycle && (recycling || pending),
                        "a successful submit must be pending or covered by an active recycle"
                    );
                }
                Err(message) => {
                    assert_eq!(message, "The diagram renderer is restarting. Try again.");
                    assert!(!pending, "a rejected submit must not leave orphaned work");
                }
            }
        }
    }

    #[test]
    fn stale_no_window_observation_keeps_replacement_ready() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let state = AppState::default();
        state.renderer.lock_or_recover().mark_ready();
        assert_eq!(
            submit_renderer_request(&state, request("stale-missing-window")),
            Ok(true)
        );

        let ensure_called = AtomicBool::new(false);
        finish_dispatched_missing_window(&state, "stale-missing-window", || {
            ensure_called.store(true, Ordering::SeqCst);
            Ok(())
        })
        .unwrap();
        assert!(ensure_called.load(Ordering::SeqCst));

        let outcome = state
            .renderer
            .lock_or_recover()
            .accept(
                "stale-missing-window",
                RenderResult {
                    svg: Some(
                        "<svg xmlns=\"http://www.w3.org/2000/svg\"><path d=\"M0 0\"/></svg>".into(),
                    ),
                    error: None,
                },
            )
            .unwrap();
        assert!(matches!(outcome, AcceptOutcome::Accepted(_)));
    }

    #[test]
    fn immediate_retry_is_serialized_with_recycle_completion() {
        let state = AppState::default();
        assert!(submit_renderer_request(&state, request("before")).is_ok());
        assert!(begin_renderer_recycle(&state));
        assert_eq!(
            submit_renderer_request(&state, request("retry")),
            Err("The diagram renderer is restarting. Try again.".to_string())
        );
        assert!(
            finish_renderer_recycle_locked(&state),
            "survivors must still be pending when recycling finishes"
        );
        assert!(submit_renderer_request(&state, request("after")).is_ok());
        assert!(!state.renderer.lock_or_recover().is_empty());
    }
}

#[cfg(test)]
mod navigation_tests {
    use super::*;

    fn url(value: &str) -> tauri::Url {
        value.parse().unwrap()
    }

    #[test]
    fn only_the_app_origin_is_allowed_as_a_page() {
        assert!(is_app_navigation(&url("tauri://localhost/index.html")));
        assert!(is_app_navigation(&url("ipc://localhost/index.html")));
        assert!(is_app_navigation(&url("http://tauri.localhost/index.html")));
        assert!(is_app_navigation(&url("about:blank")));
        assert!(!is_app_navigation(&url("tauri://evil.test/index.html")));
        assert!(!is_app_navigation(&url("ipc://evil.test/index.html")));
        assert!(!is_app_navigation(&url(
            "http://tauri.localhost:8080/index.html"
        )));
        assert!(!is_app_navigation(&url("http://ipc.localhost/index.html")));
        assert!(!is_app_navigation(&url("about:srcdoc")));
        assert!(!is_app_navigation(&url("https://example.com/")));
        assert!(!is_app_navigation(&url("data:text/html,boom")));
        assert!(!is_app_navigation(&url("file:///tmp/note.md")));
        if cfg!(dev) {
            assert!(is_app_navigation(&url("http://127.0.0.1:1430/index.html")));
            assert!(is_app_navigation(&url("http://localhost:1430/index.html")));
            assert!(!is_app_navigation(&url("http://127.0.0.2:1430/index.html")));
        }
    }
}

#[cfg(test)]
mod link_tests {
    use super::*;

    #[test]
    fn relative_links_cannot_escape_the_document_folder() {
        let directory = tempfile::tempdir().unwrap();
        let notes = directory.path().join("notes");
        fs::create_dir(&notes).unwrap();
        fs::write(notes.join("inside.md"), "inside").unwrap();
        fs::write(directory.path().join("outside.md"), "outside").unwrap();

        assert!(resolve_link_path(&notes, "inside.md#section").is_ok());
        assert!(resolve_link_path(&notes, "inside.md?tab=1#section").is_ok());
        assert!(resolve_link_path(&notes, "../outside.md").is_err());
        assert!(resolve_link_path(&notes, "%2e%2e/outside.md").is_err());
        assert!(resolve_link_path(&notes, "https://example.com/a.md").is_err());
        assert!(resolve_link_path(&notes, "file:///etc/passwd").is_err());
        assert!(resolve_link_path(&notes, "javascript:alert(1)").is_err());
        assert!(resolve_link_path(&notes, "C:/Windows/win.ini").is_err());
        assert!(resolve_link_path(&notes, "%2Fetc%2Fpasswd").is_err());

        #[cfg(unix)]
        {
            let colon_file = notes.join("2026:notes.md");
            fs::write(&colon_file, "colon").unwrap();
            assert_eq!(
                resolve_link_path(&notes, "2026:notes.md?view=1#top").unwrap(),
                colon_file.canonicalize().unwrap()
            );
            let sub = notes.join("sub");
            fs::create_dir(&sub).unwrap();
            let sub_colon = sub.join("10:30.md");
            fs::write(&sub_colon, "sub colon").unwrap();
            assert_eq!(
                resolve_link_path(&notes, "sub/10:30.md").unwrap(),
                sub_colon.canonicalize().unwrap()
            );
        }
    }

    #[test]
    fn external_link_validation_requires_valid_web_or_email_urls() {
        assert!(validate_external_link("https://example.com/path?a=1#b").is_ok());
        assert!(validate_external_link("http://example.com").is_ok());
        assert!(validate_external_link("mailto:user@example.com").is_ok());
        assert!(validate_external_link("https://").is_err());
        assert!(validate_external_link("mailto:").is_err());
        assert!(validate_external_link("file:///etc/passwd").is_err());
        assert!(validate_external_link("javascript:alert(1)").is_err());
        assert!(validate_external_link("https://example.com/\nfoo").is_err());
    }

    #[test]
    fn executable_attachment_filter_blocks_scripts_and_launchers_but_allows_documents() {
        for blocked in [
            "run.sh",
            "script.SH",
            "app.desktop",
            "tool.AppImage",
            "setup.exe",
            "batch.bat",
            "script.ps1",
        ] {
            assert!(
                is_executable_attachment(Path::new(blocked)),
                "{blocked} should be blocked from direct external launch"
            );
        }
        for allowed in [
            "report.pdf",
            "notes.docx",
            "diagram.png",
            "clip.mp4",
            "data.csv",
        ] {
            assert!(
                !is_executable_attachment(Path::new(allowed)),
                "{allowed} should be allowed for external open"
            );
        }
    }
}

fn paths_from_arguments(arguments: &[String], cwd: &Path) -> Vec<String> {
    arguments
        .iter()
        .skip(1)
        .filter(|argument| !argument.starts_with('-'))
        .map(|argument| {
            let path = PathBuf::from(argument);
            if path.is_absolute() {
                path
            } else {
                cwd.join(path)
            }
            .to_string_lossy()
            .into_owned()
        })
        .collect()
}

fn queue_paths(app: &tauri::AppHandle, paths: Vec<String>) {
    if paths.is_empty() {
        return;
    }
    let state = app.state::<Arc<AppState>>();
    // An OS-open during a quit sequence must not inject work into a window
    // that is being reviewed or closed. Cancel the open; the user can retry.
    if state.quit.lock_or_recover().is_active() {
        return;
    }
    let labels = workspace::window_labels();
    let Some(label) = labels
        .iter()
        .find(|label| label.as_str() == "main")
        .or_else(|| labels.first())
    else {
        return;
    };
    if label == "main" {
        state
            .pending
            .lock_or_recover()
            .extend(paths.iter().cloned());
    } else {
        state
            .window_pending
            .lock_or_recover()
            .entry(label.clone())
            .or_default()
            .extend(paths.iter().cloned());
    }
    let _ = app.emit_to(label, "open-files", paths);
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Only the app's own origin may become a top-level page. External links go
/// through the opener plugin, and middle-click/drag on a preview link must not
/// replace the UI with a remote document.
fn is_loopback_host(url: &tauri::Url) -> bool {
    matches!(
        url.host_str(),
        Some("localhost") | Some("127.0.0.1") | Some("[::1]") | Some("::1")
    )
}

pub(crate) fn is_app_navigation(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" | "ipc" => url.host_str() == Some("localhost"),
        "about" => url.path() == "blank",
        "http" | "https" => {
            // The dev server can bind to 127.0.0.1 (Tauri's default) or localhost.
            // Production pages only ever load from the app's own origin.
            (url.host_str() == Some("tauri.localhost") && url.port().is_none())
                || (cfg!(dev) && is_loopback_host(url))
        }
        _ => false,
    }
}

#[cfg(target_os = "macos")]
fn handle_run_event(app: &tauri::AppHandle, event: tauri::RunEvent) {
    match event {
        tauri::RunEvent::Opened { urls } => {
            let paths = urls
                .iter()
                .filter_map(|url| url.to_file_path().ok())
                .map(|path| path.to_string_lossy().into_owned())
                .collect();
            queue_paths(app, paths);
        }
        tauri::RunEvent::MenuEvent(event) => {
            if native_menu::handle_event(app, event.id().as_ref()) {
                begin_guarded_quit(app);
            }
        }
        tauri::RunEvent::ExitRequested { api, .. } => handle_exit_requested(app, api),
        _ => {}
    }
}

#[cfg(not(target_os = "macos"))]
fn handle_run_event(app: &tauri::AppHandle, event: tauri::RunEvent) {
    match event {
        tauri::RunEvent::MenuEvent(event) => {
            if native_menu::handle_event(app, event.id().as_ref()) {
                begin_guarded_quit(app);
            }
        }
        tauri::RunEvent::ExitRequested { api, .. } => handle_exit_requested(app, api),
        _ => {}
    }
}

/// How long one window may take to review and destroy itself before quit gives
/// up and unlocks it. Timeout cancels; it never treats silence as approval.
const QUIT_WINDOW_TIMEOUT: Duration = Duration::from_secs(60);

fn quit_window_payload(token: u64) -> serde_json::Value {
    serde_json::json!({ "quitToken": token })
}

fn watch_quit_window(app: tauri::AppHandle, token: u64, label: String) {
    std::thread::spawn(move || {
        std::thread::sleep(QUIT_WINDOW_TIMEOUT);
        let step = app
            .state::<Arc<AppState>>()
            .quit
            .lock_or_recover()
            .expire(token, &label);
        if let workspace::QuitStep::Cancel { token, label } = step {
            // Unlock the still-open window. The token is already invalid, so a
            // late close result cannot advance the sequence.
            let _ = app.emit_to(
                &label,
                "quit-sequence-cancelled",
                quit_window_payload(token),
            );
        }
    });
}

fn start_quit_window_review(app: &tauri::AppHandle, token: u64, label: String) {
    let state = app.state::<Arc<AppState>>();
    if app.get_webview_window(&label).is_none() {
        // The window vanished between snapshot and delivery. It is really gone,
        // so withdraw it and continue with the next participant.
        let step = state.quit.lock_or_recover().window_closed(&label);
        apply_quit_step(app, step);
        return;
    }
    if app
        .emit_to(&label, "request-close", quit_window_payload(token))
        .is_err()
    {
        // A live window we cannot address must not be silently skipped.
        state.quit.lock_or_recover().cancel_window(token, &label);
        return;
    }
    watch_quit_window(app.clone(), token, label);
}

fn finish_app_exit(app: &tauri::AppHandle) {
    let state = app.state::<Arc<AppState>>();
    if state.updater.install_if_armed() {
        app.restart();
    }
    app.exit(0);
}

fn exit_after_recovery_cleanup(app: &tauri::AppHandle) {
    let state = app.state::<Arc<AppState>>();
    state
        .exit_after_recovery_cleanup
        .store(true, Ordering::SeqCst);
    if state.pending_recovery_cleanup.load(Ordering::SeqCst) == 0
        && state
            .exit_after_recovery_cleanup
            .swap(false, Ordering::SeqCst)
    {
        finish_app_exit(app);
    }
}

fn retire_closed_recovery(app: &tauri::AppHandle, items: Vec<DiscardDocument>) {
    let state = app.state::<Arc<AppState>>();
    state
        .pending_recovery_cleanup
        .fetch_add(1, Ordering::SeqCst);
    let app = app.clone();
    let worker_app = app.clone();
    let (completed, wait) = std::sync::mpsc::channel();
    tauri::async_runtime::spawn_blocking(move || {
        let state = worker_app.state::<Arc<AppState>>();
        match recovery_store(&state, &worker_app) {
            Ok(mut store) => {
                if let Some(store) = store.as_mut() {
                    for item in items {
                        // Restore uses the same store → registry lock order. A
                        // draft reopened by another window still owns its data.
                        if !state
                            .document_registry()
                            .sessions
                            .contains_key(&item.document_id)
                        {
                            if let Err(error) = store.discard(&item.document_id) {
                                eprintln!(
                                    "Could not retire recovery for {}: {error}",
                                    item.document_id
                                );
                            }
                        }
                    }
                }
            }
            Err(error) => eprintln!("Could not open recovery storage after close: {error}"),
        }
        let _ = completed.send(());
    });
    std::thread::spawn(move || {
        // Retire drafts only after destruction, but an unavailable filesystem
        // must not hold the native event loop or prevent an approved exit.
        let _ = wait.recv_timeout(Duration::from_secs(2));
        let state = app.state::<Arc<AppState>>();
        if state
            .pending_recovery_cleanup
            .fetch_sub(1, Ordering::SeqCst)
            == 1
            && state
                .exit_after_recovery_cleanup
                .swap(false, Ordering::SeqCst)
        {
            finish_app_exit(&app);
        }
    });
}

fn apply_quit_step(app: &tauri::AppHandle, step: workspace::QuitStep) {
    match step {
        workspace::QuitStep::Ignored => {}
        workspace::QuitStep::Next { token, label } => start_quit_window_review(app, token, label),
        workspace::QuitStep::Complete { .. } => exit_after_recovery_cleanup(app),
        workspace::QuitStep::Cancel { token, label } => {
            app.state::<Arc<AppState>>().updater.disarm_install();
            let _ = app.emit_to(
                &label,
                "quit-sequence-cancelled",
                quit_window_payload(token),
            );
        }
    }
}

/// The single entry point for a native-menu Quit (or any other app-level quit).
///
/// It closes one workspace at a time through the ordinary per-window close
/// review. The next window is targeted only after the previous window's native
/// Destroyed event. Cancel/error/timeout stops the sequence: earlier windows
/// stay closed and the remaining ones stay open. No approval is inferred.
pub(crate) fn begin_guarded_quit(app: &tauri::AppHandle) -> bool {
    let state = app.state::<Arc<AppState>>();
    let focused = app
        .webview_windows()
        .into_values()
        .find(|window| window.is_focused().unwrap_or(false))
        .map(|window| window.label().to_string());
    let mut quit = state.quit.lock_or_recover();
    // Snapshot labels under the same lock used by new_window registration.
    let mut labels = workspace::window_labels();
    labels.sort();
    let ready = {
        let ready = state.window_ready.lock_or_recover();
        labels.iter().all(|label| ready.contains(label))
    };
    if !ready {
        return false;
    }
    if let Some(focused) = focused {
        if let Some(index) = labels.iter().position(|label| label == &focused) {
            let label = labels.remove(index);
            labels.insert(0, label);
        }
    }
    let start = quit.begin(labels);
    drop(quit);
    match start {
        workspace::QuitStart::Ignored | workspace::QuitStart::Busy => false,
        workspace::QuitStart::NoWindows => {
            exit_after_recovery_cleanup(app);
            true
        }
        workspace::QuitStart::Review { token, label } => {
            start_quit_window_review(app, token, label);
            true
        }
    }
}

fn handle_exit_requested(app: &tauri::AppHandle, api: tauri::ExitRequestApi) {
    // On macOS, a predefined native Quit can terminate through AppKit without
    // a reliable ExitRequested hook (tao does not implement
    // applicationShouldTerminate). The custom menu Quit item must call
    // `begin_guarded_quit`; this guard covers lifecycle paths that do report an
    // exit request. OS/force termination remains unrecoverable by design and
    // is protected only by the recovery snapshots.
    let labels = workspace::window_labels();
    let state = app.state::<Arc<AppState>>();
    let allowed = state.quit.lock_or_recover().allows_exit(&labels);
    if allowed && state.pending_recovery_cleanup.load(Ordering::SeqCst) == 0 {
        return;
    }
    api.prevent_exit();
    if allowed {
        exit_after_recovery_cleanup(app);
    } else {
        begin_guarded_quit(app);
    }
}

fn main() {
    let arguments: Vec<_> = std::env::args().collect();
    if arguments
        .iter()
        .any(|argument| argument == "--help" || argument == "-h")
    {
        println!("Spelt — a Markdown reader and editor\n\nUsage: spelt [FILE|FOLDER]\n\nOpen a Markdown file or folder directly, or launch without a path to use the picker.\nCtrl+O open · Ctrl+S save · Ctrl+E read/edit · Ctrl+= / Ctrl+- window zoom");
        return;
    }
    if arguments.iter().any(|argument| argument == "--version") {
        println!("Spelt {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    let state = Arc::new(AppState::default());
    *state.pending.lock_or_recover() =
        paths_from_arguments(&arguments, &std::env::current_dir().unwrap_or_default());
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(
            move |app, arguments, cwd| {
                queue_paths(app, paths_from_arguments(&arguments, Path::new(&cwd)));
            },
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(state)
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                // A menu setup error must not abort startup. If installing the
                // replacement menu fails, remove the platform default menu so
                // its unguarded Quit item is not left reachable; the in-window
                // HTML menu remains available and the frontend can retry sync.
                match native_menu::build(app.handle(), &Default::default())
                    .and_then(|menu| app.set_menu(menu).map(|_| ()))
                {
                    Ok(()) => {}
                    Err(error) => {
                        eprintln!("Could not install the native menu: {error}");
                        let _ = app.remove_menu();
                    }
                }
            }
            let _main_window = tauri::WebviewWindowBuilder::new(
                app,
                renderer::MAIN_LABEL,
                tauri::WebviewUrl::App("index.html".into()),
            )
            .title("Spelt")
            .inner_size(1120.0, 800.0)
            .min_inner_size(600.0, 440.0)
            .decorations(true)
            .visible(false)
            .on_navigation(is_app_navigation)
            .build()?;
            #[cfg(target_os = "linux")]
            {
                let pinch_app = app.handle().clone();
                let pinch_label = renderer::MAIN_LABEL.to_string();
                _main_window.with_webview(move |webview| {
                    webview.inner().connect_event(move |_, event| {
                        route_touchpad_pinch(&pinch_app, &pinch_label, event)
                    });
                })?;
            }
            // A frontend that never calls `ready` (a crash during boot, a broken
            // bundle) must not leave the app permanently invisible.
            let fallback = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(2));
                let state = fallback.state::<Arc<AppState>>();
                if !state.shown.swap(true, Ordering::SeqCst) {
                    if let Some(window) = fallback.get_webview_window(renderer::MAIN_LABEL) {
                        let _ = window.show();
                    }
                }
            });
            #[cfg(debug_assertions)]
            if std::env::var_os("FOLIO_NATIVE_PROBE").is_some() {
                println!("FOLIO_NATIVE_PROBE starting");
                renderer::build_window(app.handle())?;
                renderer::spawn_native_probe(app.handle().clone());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == renderer::RENDERER_LABEL {
                if let tauri::WindowEvent::Destroyed = event {
                    let app = window.app_handle().clone();
                    let state = app.state::<Arc<AppState>>();
                    let recycling =
                        *state.renderer_recycling.lock_or_recover() == RendererRecycle::Destroying;
                    let has_pending = !state.renderer.lock_or_recover().is_empty();
                    if !recycling
                        && has_pending
                        && app.get_webview_window(renderer::RENDERER_LABEL).is_none()
                    {
                        std::thread::spawn(move || finish_recycle(app));
                    }
                }
                return;
            }
            if let tauri::WindowEvent::Destroyed = event {
                let app = window.app_handle().clone();
                let state = app.state::<Arc<AppState>>();
                let pending_recovery = state
                    .window_recovery_cleanup
                    .lock_or_recover()
                    .remove(window.label());
                // close_window may already have unregistered this label; the
                // coordinator still needs the real destruction notification.
                if workspace::ensure_window(window.label()).is_ok() {
                    cancel_window_renders(&app, state.inner(), window.label());
                    cleanup_workspace(&state, window.label());
                }
                if let Some(items) = pending_recovery {
                    retire_closed_recovery(&app, items);
                }
                let step = state.quit.lock_or_recover().window_closed(window.label());
                apply_quit_step(&app, step);
                return;
            }
            if workspace::ensure_window(window.label()).is_err() {
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let app = window.app_handle().clone();
                let state = app.state::<Arc<AppState>>();
                // Only the window currently under quit review is owned by the
                // sequence. Other windows may still close normally and then
                // withdraw from the remaining quit queue.
                if state.quit.lock_or_recover().is_current(window.label()) {
                    return;
                }
                // Emit to this exact window; Window::emit would broadcast the
                // close review to every workspace.
                let _ = app.emit_to(window.label(), "request-close", ());
            }
        })
        .invoke_handler(tauri::generate_handler![
            new_window,
            finish_window_transfer,
            activate_document,
            close_document,
            recovery_write,
            recovery_list,
            recovery_warnings,
            recovery_restore,
            recovery_discard,
            recovery_saved,
            toggle_fullscreen,
            reveal_document,
            reveal_path,
            rename_document,
            duplicate_document,
            document_disk_version,
            prepare_html_export,
            export_html,
            search_folder,
            bootstrap,
            open_document,
            open_folder,
            file_operation,
            browse_directory,
            path_is_directory,
            set_task_checked,
            new_document,
            save_document,
            save_pasted_image,
            import_document_image,
            render_markdown,
            resolve_document_image,
            highlight_code,
            highlight_code_batch,
            preview_check,
            ready,
            set_window_zoom,
            set_touchpad_zoom,
            document_changed,
            set_title,
            close_window,
            request_quit,
            quit_window_cancel,
            sync_native_menu,
            open_link,
            resolve_document_link,
            check_document_links,
            document_versions,
            open_document_attachment,
            pick_open_target,
            mermaid_render_request,
            mermaid_render_cancel,
            mermaid_renderer_ready,
            mermaid_render_result,
            check_for_update,
            download_update,
            install_update
        ])
        .build(tauri::generate_context!())
        .expect("Spelt could not start");
    app.run(handle_run_event);
}

#[cfg(test)]
mod document_action_tests {
    use super::*;
    #[test]
    fn discard_metadata_ignores_untrusted_revision_and_unknown_ids_are_validated_elsewhere() {
        let parsed: DiscardDocument = serde_json::from_value(serde_json::json!({
            "documentId": "doc-1",
            "revision": u64::MAX
        }))
        .unwrap();
        assert_eq!(parsed.document_id, "doc-1");
    }
    #[test]
    fn export_destination_rejects_current_and_other_open_documents() {
        let directory = tempfile::tempdir().unwrap();
        let current = directory.path().join("current.md");
        let other = directory.path().join("other.html");
        fs::write(&current, "# Current\n").unwrap();
        fs::write(&other, "<p>Other</p>").unwrap();
        let mut registry = workspace::Registry::default();
        let (id, opened) = registry.open(&current).unwrap();
        assert!(check_export_destination(&registry, &id, Path::new(&opened.path)).is_err());
        assert!(
            check_export_destination(&registry, &id, &directory.path().join("new.html")).is_ok()
        );
        let (_, other_opened) = registry.open(&other).unwrap();
        assert!(check_export_destination(&registry, &id, Path::new(&other_opened.path)).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn write_exported_html_refuses_symlinks_and_directories() {
        let directory = tempfile::tempdir().unwrap();
        let target = directory.path().join("target.html");
        fs::write(&target, "original").unwrap();
        let link = directory.path().join("link.html");
        std::os::unix::fs::symlink(&target, &link).unwrap();

        let err = write_exported_html(&link, "<p>new</p>").unwrap_err();
        assert!(err.contains("symbolic link"), "{err}");
        assert_eq!(fs::read_to_string(&target).unwrap(), "original");

        let sub = directory.path().join("sub");
        fs::create_dir(&sub).unwrap();
        assert!(write_exported_html(&sub, "<p>new</p>").is_err());

        let regular = directory.path().join("out.html");
        write_exported_html(&regular, "<p>ok</p>").unwrap();
        assert_eq!(fs::read_to_string(&regular).unwrap(), "<p>ok</p>");
    }

    #[test]
    fn folder_search_rejects_late_cancellation_and_matches_whitespace() {
        let mut search = FolderSearch::default();
        let active = search.begin(3).unwrap();
        assert_eq!(
            search.begin(2),
            None,
            "late cancellation leaves request 3 active"
        );
        assert_eq!(search.epoch.load(Ordering::Relaxed), active);
        assert_ne!(search.begin(4), Some(active));

        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "one two\nthree  four\n").unwrap();
        let results = search_folder_at(directory.path(), "  ").unwrap();
        assert_eq!(results.results.len(), 1);
        assert_eq!(results.results[0].line, 2);
    }

    #[cfg(unix)]
    #[test]
    fn folder_search_accepts_a_symlinked_root() {
        use std::os::unix::fs::symlink;

        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("folder");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("note.md"), "a needle here").unwrap();
        let alias = directory.path().join("alias");
        symlink(&root, &alias).unwrap();
        let result = search_folder_at(&alias, "needle").unwrap();
        assert_eq!(result.results.len(), 1);
    }

    #[test]
    fn folder_search_filters_before_the_result_budget() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(
            directory.path().join("a-archive.md"),
            "needle\n".repeat(110),
        )
        .unwrap();
        fs::write(directory.path().join("z-guide.md"), "needle here").unwrap();
        let result = search_folder_filtered(directory.path(), "needle", "*guide.md", "").unwrap();
        assert_eq!(result.results.len(), 1);
        assert_eq!(result.results[0].name, "z-guide.md");
        assert!(!result.truncated);
        let result = search_folder_filtered(directory.path(), "needle", "", "archive").unwrap();
        assert_eq!(result.results.len(), 1);
        assert!(!result.truncated);
    }

    #[test]
    fn folder_search_excludes_open_buffers_before_applying_limits() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let open = root.join("a-open.md");
        fs::write(&open, "needle\n".repeat(110)).unwrap();
        fs::write(root.join("z-closed.md"), "needle here").unwrap();
        let scan = scan_folder(&root).unwrap();
        let results = search_folder_entries(
            &root,
            &scan,
            "needle",
            "",
            "",
            &[open.to_string_lossy().into_owned()],
            &|| false,
        );
        assert_eq!(results.results.len(), 1);
        assert_eq!(results.results[0].name, "z-closed.md");
        assert!(!results.truncated);
    }

    #[test]
    fn folder_search_offsets_match_normalized_utf16_and_limit_lines() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(
            directory.path().join("unicode.md"),
            "\u{feff}😀 first\r\nneedle one\r\nneedle two\r\n",
        )
        .unwrap();
        let result = search_folder_at(directory.path(), "needle").unwrap();
        assert_eq!(result.results.len(), 2);
        assert_eq!(result.results[0].line, 2);
        assert_eq!(
            result.results[0].offset,
            "😀 first\n".encode_utf16().count()
        );
        assert_eq!(
            result.results[1].offset,
            "😀 first\nneedle one\n".encode_utf16().count()
        );
        fs::write(directory.path().join("many.md"), "needle\n".repeat(110)).unwrap();
        let limited = search_folder_at(directory.path(), "needle").unwrap();
        assert_eq!(limited.results.len(), 100);
        assert!(limited.truncated);
    }

    #[test]
    fn folder_search_snippets_survive_lowercase_expansion() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(
            directory.path().join("unicode.md"),
            format!("{} needle", "İ".repeat(200)),
        )
        .unwrap();
        let result = search_folder_at(directory.path(), "needle").unwrap();
        assert_eq!(result.results.len(), 1);
        assert!(result.results[0].snippet.contains("needle"));
    }

    #[test]
    fn folder_search_matches_content_lines_and_reports_limits() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("Report.md"), "No matching body").unwrap();
        fs::write(
            directory.path().join("notes.md"),
            "# Heading\nA REPORT inside the document\nreport again",
        )
        .unwrap();
        fs::write(directory.path().join("skip.txt"), "report").unwrap();
        let results = search_folder_at(directory.path(), "report").unwrap();
        assert_eq!(results.results.len(), 2);
        assert!(!results.truncated);
        assert!(
            results.results.iter().all(|hit| hit.name == "notes.md"),
            "filenames alone are not content matches"
        );
        assert_eq!(
            serde_json::to_value(&results.results[1]).unwrap()["line"],
            3
        );
        assert!(results
            .results
            .iter()
            .any(|hit| hit.snippet.contains("REPORT")));
        fs::write(
            directory.path().join("large.md"),
            vec![b'x'; 2 * 1024 * 1024 + 1],
        )
        .unwrap();
        assert!(
            search_folder_at(directory.path(), "report")
                .unwrap()
                .truncated
        );
    }
}

#[cfg(test)]
mod file_operation_tests {
    use super::*;
    #[test]
    fn renamed_open_file_can_save_to_its_new_path() {
        let root = tempfile::tempdir().unwrap();
        let old = root.path().join("a.md");
        let new = root.path().join("b.md");
        fs::write(&old, "original").unwrap();
        let mut registry = workspace::Registry::default();
        let (id, _) = registry.open(&old).unwrap();
        perform_workspace_operation(
            &mut registry,
            &file_operations::Scope::new(root.path()).unwrap(),
            "rename",
            &old,
            Some(&new),
            None,
        )
        .unwrap();
        let moved = registry.get(Some(&id)).unwrap().unwrap();
        assert_eq!(fs::read_to_string(&moved.path).unwrap(), "original");
        let saved = registry.save(&id, &moved.path, "edited", false).unwrap();
        assert_eq!(saved.path, new.canonicalize().unwrap());
        assert!(!old.exists());
    }
    #[test]
    fn moving_directory_updates_all_open_descendants_and_rejects_changed_files() {
        let root = tempfile::tempdir().unwrap();
        let old = root.path().join("notes");
        fs::create_dir(&old).unwrap();
        let file = old.join("a.md");
        fs::write(&file, "original").unwrap();
        let mut registry = workspace::Registry::default();
        let (id, _) = registry.open(&file).unwrap();
        let new = root.path().join("moved");
        fs::write(&file, "external").unwrap();
        assert!(perform_workspace_operation(
            &mut registry,
            &file_operations::Scope::new(root.path()).unwrap(),
            "move",
            &old,
            Some(&new),
            None
        )
        .is_err());
        assert!(old.exists());
        assert!(!new.exists());
        registry.open(&file).unwrap();
        perform_workspace_operation(
            &mut registry,
            &file_operations::Scope::new(root.path()).unwrap(),
            "move",
            &old,
            Some(&new),
            None,
        )
        .unwrap();
        let moved = registry.get(Some(&id)).unwrap().unwrap();
        assert_eq!(fs::read_to_string(moved.path).unwrap(), "external");
    }
}

#[cfg(all(test, target_os = "linux"))]
mod pinch_tests {
    use super::*;

    #[test]
    fn only_touchpad_pinch_is_consumed_so_page_zoom_stays_off() {
        assert!(consumes_touchpad_pinch(EventType::TouchpadPinch));
        assert!(!consumes_touchpad_pinch(EventType::Scroll));
        assert!(!consumes_touchpad_pinch(EventType::TouchpadSwipe));
    }

    #[test]
    fn gdk_phases_map_to_viewer_phases() {
        assert_eq!(diagram_pinch_phase(0), DiagramPinchPhase::Start);
        assert_eq!(diagram_pinch_phase(1), DiagramPinchPhase::Change);
        assert_eq!(diagram_pinch_phase(2), DiagramPinchPhase::End);
        assert_eq!(diagram_pinch_phase(3), DiagramPinchPhase::Cancel);
        assert_eq!(diagram_pinch_phase(99), DiagramPinchPhase::Cancel);
    }

    #[test]
    fn pinch_coordinates_are_normalized_for_the_css_viewport() {
        let pinch = DiagramPinch::new(DiagramPinchPhase::Change, 1.5, 300.0, 240.0, 800.0, 600.0);
        assert_eq!(pinch.x_fraction, 0.375);
        assert!((pinch.y_fraction - 0.4).abs() < f64::EPSILON);
        // Slightly out-of-window coordinates clamp to the edge; invalid
        // measurements fall back to the center.
        let outside = DiagramPinch::new(
            DiagramPinchPhase::Start,
            f64::NAN,
            -50.0,
            900.0,
            800.0,
            600.0,
        );
        assert_eq!(outside.scale, 1.0);
        assert_eq!(outside.x_fraction, 0.0);
        assert_eq!(outside.y_fraction, 1.0);
        let unknown = DiagramPinch::new(DiagramPinchPhase::Cancel, 1.0, 10.0, 10.0, 0.0, 0.0);
        assert_eq!(unknown.x_fraction, 0.5);
        assert_eq!(unknown.y_fraction, 0.5);
    }

    #[test]
    fn pinch_payload_matches_the_frontend_contract() {
        let pinch = DiagramPinch::new(DiagramPinchPhase::Start, 1.0, 100.0, 50.0, 400.0, 200.0);
        assert_eq!(
            serde_json::to_value(pinch).unwrap(),
            serde_json::json!({
                "phase": "start",
                "scale": 1.0,
                "xFraction": 0.25,
                "yFraction": 0.25
            })
        );
    }
}
