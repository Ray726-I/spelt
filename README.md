# Spelt

[View the interactive presentation](https://ray726-i.github.io/spelt/) · [Download a release](https://github.com/Ray726-I/spelt/releases)

A small cross-platform Markdown reader and editor built with Rust and Tauri. It uses the system webview on each platform: WebKitGTK on Linux, WKWebView on macOS, and WebView2 on Windows. The Markdown parser, syntax highlighter, and file operations are Rust. The UI is plain HTML/CSS with JavaScript; the editing engine is prebuilt into `ui/vendor/editor/`, so no frontend build step is required to run or build Spelt.

> **Note:** Spelt was formerly named **Folio**. Internal CSS classes, `localStorage` keys, and historical design docs under `docs/superpowers/` retain the `folio` prefix for compatibility.

Native build configurations, CI checks, and release bundles target Linux, Windows, and macOS; Windows and macOS still need hands-on validation, including Finder/Explorer “Open With” behaviour.

| Edit mode (Dark) | Read mode with Mermaid & KaTeX (Light) |
| --- | --- |
| ![Spelt in Edit mode](docs/screenshots/editor.png) | ![Spelt in Read mode](docs/screenshots/reader.png) |

## Run

```sh
cargo run --release
cargo run --release -- /path/to/document.md
```

After building, run `./target/release/spelt [FILE]` directly on Linux/macOS, or the generated executable on Windows. `./run.sh [FILE]` is a Linux helper that rebuilds the release binary when needed and then launches it. The UI, reading, and code fonts (Inter, Source Serif 4, and JetBrains Mono) are bundled with the app; reading and editing work offline. Web links require a connection. Remote images are blocked by default and require a connection only when enabled from the command window.

For native prerequisites, follow Tauri's [Linux](https://v2.tauri.app/start/prerequisites/#linux), [macOS](https://v2.tauri.app/start/prerequisites/#macos), or [Windows](https://v2.tauri.app/start/prerequisites/#windows) instructions. Linux builds need GTK 3, WebKitGTK 4.1, libsoup 3, OpenSSL, and librsvg. On Arch/Omarchy, install `webkit2gtk-4.1` from the distribution repositories. No Node runtime is needed to run or build Spelt with Cargo.

## Controls

| Action | Shortcut |
| --- | --- |
| Command window (commands, themes, files) | Ctrl+Shift+P (Command+Shift+P on macOS) |
| Quick open (fuzzy search folder files and open tabs) | Ctrl+P |
| Search headings in the focused pane | Ctrl+P, then type @ |
| Back or forward after a section jump | Alt+Left / Alt+Right |
| Go to a line in Source | Ctrl+G |
| All documents (search open tabs) | Ctrl+Shift+A (Command+Shift+A on macOS) |
| Open file / Open folder | Ctrl+O / Ctrl+Shift+O |
| Show or hide the file tree | Ctrl+B |
| New document / reopen closed tab | Ctrl+N or Ctrl+T / Ctrl+Shift+T |
| Next / previous tab (wraps in both directions) | Ctrl+Tab / Ctrl+Shift+Tab |
| Toggle reading companion / switch pane | Ctrl+\ / F6 |
| Read / Edit / Source | Ctrl+1 / Ctrl+2 / Ctrl+3, or choose from the mode menu |
| Protect a document in every mode | **Open as read-only** in the mode dropdown |
| Settings | Ctrl+, (Command+, on macOS) |
| Exact source snapshot | Settings → **Appearance** → **Inspect Markdown…** |
| Navigate table cells | Tab / Shift+Tab |
| Line break in a table cell; new row at the last cell's end | Enter |
| Leave a table forward / backward | Ctrl+Enter / Ctrl+Shift+Enter |
| Undo / Redo | Ctrl+Z / Ctrl+Shift+Z or Ctrl+Y |
| Save / Save as | Ctrl+S / Ctrl+Shift+S |
| Zoom the whole app in / out | Ctrl+= / Ctrl+- |
| Reset app zoom | Ctrl+0 |
| Increase / decrease document text size | Ctrl+Shift+= / Ctrl+Shift+- |
| Reset document text size | Ctrl+Shift+0 |
| Find / Find and replace (current document) | Ctrl+F / Ctrl+H |
| Search folder contents (document Find without a folder) | Ctrl+Shift+F |
| Load or block remote images | Command window |
| Switch serif / sans reading text | Command window |
| Focus mode | View → Toggle focus mode; Escape exits |
| Fullscreen | F11 |
| Close file / Quit | Ctrl+W / Ctrl+Q |

On macOS, use Command in place of Ctrl for most shortcuts. Tab switching uses Control+Tab and Control+Shift+Tab. Command+H hides the app, Command+W closes the window, and Command+Q quits. Use the Edit and File menus for Replace and Close File. The command window supports fuzzy search for commands, shortcuts, open documents and themes, plus arrow keys, Enter, and Escape. Select **Change theme…** to search themes in its Appearance submenu. The palette also exposes the File, Edit, View, Go, and Help actions, so it can serve as a keyboard-first replacement for the menu bar. Search for **Inspect app state** to open the live state-machine snapshot when diagnosing a UI issue. There are System, Adwaita Light, Adwaita Dark, Nord, Catppuccin Mocha, Rosé Pine, and Solarized Light themes. Theme, remote-image, reading-font, and text-size preferences persist locally. Recent files store paths, not document contents; they can be cleared from the command window. **Load remote images** / **Block remote images** toggles whether documents may contact image hosts; blocked images appear as a local placeholder. **Use serif reading text** / **Use sans-serif reading text** switches the document face without touching the interface.

**Go → Go to last edit** returns to the latest edit in an open tab. In Source, click the line and column in the status bar to jump. Select text to see its word count. Hover or focus a code block to copy its contents without visual line wraps.

**File → Check local links** checks Markdown links and images in the active buffer. It checks heading fragments in the current file and saved Markdown targets under its folder. It skips remote URLs and reports unsupported paths separately. Select a result to open the corresponding line in Source. One pass covers up to 1,000 links, 200 findings and 32 linked Markdown files totalling up to 4 MiB.

**Settings → Workspace → Local versions** is off by default. With it on, successful saves keep plain-text snapshots in the app’s local data directory, keyed by file path. Choose 5, 10 or 20 versions per path. Retention is applied on save, with a 2 MiB per-version limit and a shared limit of 50 MiB or 500 snapshots. Renaming a document starts a separate history. **File → Local versions** compares a snapshot with the open document and restores it as an unsaved copy. Turning recording off keeps existing snapshots. Clear them per file or in Workspace settings. Recovery drafts are separate.

The outline supports collapsible sections and keyboard navigation: use Left/Right to collapse, expand, or move between parents and children, and Up/Down to move through headings. Long titles stay on one line by default. Enable **Settings → Appearance → Wrap outline titles** to show up to two lines. The magnifying glass in the Outline header opens heading search. As you read, the outline keeps the current section away from its edges.

Click an image or diagram to inspect it, or focus it and press Enter or Space. Linked images still follow their links. Use **Fit** or the zoom controls in the viewer. Click the empty space around the artwork or press Escape to close it.

Hover over a block or tab to its upper-right controls. **Use full width** widens just that block within its pane. Select it again to restore the reading column. For display math, **Enlarge formula in place** increases the formula size by 50%. Tables, display equations, Mermaid diagrams and code examples also have an **Expand** button that opens the viewer.

In Edit mode, drag the six-dot handle at the left or top edge of a Markdown table to move a row or column. The line marks the insertion point. Release to move or press Escape to cancel. The same handles work in the expanded table, where Undo and Redo apply to the moves made while it is open.

Use **Wrap lines** on a code block or escaped HTML example to switch between soft wrapping and horizontal scrolling. This affects only that block. Changing the code wrap preference resets all blocks to the new default. Right-click a rendered HTML block and choose **Edit Markdown** to edit the original source.

### Choose a file picker

Spelt uses its built-in file/folder picker by default. In the command window,
choose **Use system file picker** to use your operating system's dialogs, or
**Use Spelt file picker** to switch back. This choice persists locally.
With the system picker selected, Open opens a Markdown file; use **Open folder…**
in the command window for a folder. Save and Save as always use the system dialog.
Cancelling a picker leaves the current document untouched. After selecting a
destination, any unsaved changes still require Save, Discard, or Cancel.

## Spelt Lab

Open **View → Spelt Lab**, choose **Spelt Lab** from the document’s three-dot menu, or search for Spelt Lab in the command window to browse optional extras. Retro Terminal applies a monospaced terminal-inspired theme with a phosphor palette and subtle scanlines; choose another theme in document preferences or the command window to switch back. Reading Guide marks the current paragraph in Read mode and provides previous and next controls. Use the Up and Down arrow keys while the document or guide controls are focused to move between paragraphs. Its setting persists locally. The two extras are bundled and work offline. Enable or disable each in Spelt Lab; disabling Retro Terminal removes it from theme choices and restores the previous theme if it was active. Disabling Reading Guide removes its controls and stops its listeners and observers. These bundled extras share Spelt’s application context; they are not sandboxed third-party plugins.

## Omarchy

On Linux, Spelt adds a theme named **Omarchy** when it finds a valid current palette. When selected, it reads the active palette's background, foreground, accent, selection, and syntax colors. It checks for changes every ten seconds and reapplies them while the app is open. Other selected themes are left alone. If the palette disappears, Omarchy selection falls back to the system appearance until a palette returns. Omarchy palette detection is not available on Windows or macOS.

Detection respects XDG_STATE_HOME and XDG_CONFIG_HOME, checking:

- `$XDG_STATE_HOME/omarchy/current/theme/colors.toml` (default `~/.local/state/omarchy/current/theme/colors.toml`)
- The older `$XDG_CONFIG_HOME/omarchy/current/theme/colors.toml` location (default `~/.config/omarchy/current/theme/colors.toml`)

Only the app's own preferences are written. Desktop theme files are read without modifying them.

## Markdown and files

The preview supports CommonMark, GFM tables, task lists, strikethrough, footnotes (including inline `^[notes]`), GitHub-style note/tip/important/warning/caution callouts, fenced code with syntax highlighting, heading navigation, definition lists, superscript/subscript, `==highlights==`, `++insertions++`, underlines, Obsidian-style `[[wikilinks|labels]]`, emoji `:shortcodes:`, and hidden YAML front matter. Math is rendered locally with KaTeX: inline `$x^2$`, display `$$x^2$$`, and ` ```math ` blocks. Fenced ```` ```mermaid ```` blocks are rendered locally in the preview as diagrams (flowcharts, sequence, class, state, entity-relationship, gantt, pie, timeline, git graph, mindmap, and more). Markdown HTML is sanitized before display; a safe subset only. Remote images in Markdown or raw HTML are blocked by default and replaced with a local placeholder so opening a document cannot silently contact a tracking host. When enabled, images are requested with `referrerpolicy="no-referrer"`. Relative Markdown links within the document's folder or its descendants open files after any unsaved-change prompt; links resolving outside that boundary are rejected. Web links open in the default browser; `data:` links are removed.

In **Settings → Appearance**, the leftmost **Content width** setting, **Auto**, sizes the text column to the font. The other values set the maximum width of the text itself in pixels. Tables with five or more columns can use spare space on either side. Full width lets tables, code and diagrams span the pane while keeping prose centered and bounded.

Reading text uses Inter by default, with Source Serif 4 available in document preferences, while the interface uses Inter and code uses JetBrains Mono; all three are bundled in `ui/fonts/` and fall back to system fonts. A command-window toggle switches the document between serif and sans. The outline tracks the section you are reading and supports arrow-key navigation.

LaTeX and Mermaid use vendored files in `ui/vendor/` — no CDN or rendering service is used — and load on demand. Mermaid runs in a separate offline renderer with restricted native permissions; its SVG output is sanitized before display. Diagrams are re-rendered when the theme changes so their colors match Spelt (including the live Omarchy palette). Mermaid diagrams that require external images are unsupported, even when remote document images are enabled; a source fallback explains the failure. Invalid Mermaid sources also show their source with an error note. KaTeX uses `throwOnError: false` and restrictive trust settings, and Mermaid uses its strict security level.

Markdown images in the document's directory or its descendants are loaded locally, using relative or absolute paths (including PNG, JPEG, GIF, WebP, and SVG). Images outside that directory are not embedded automatically. Local images are limited to 10 MB each. Pasting a screenshot or dropping an image file into a document saves it beside the Markdown file as `image.png` (or the next free `image-2.png`, `image-3.png`, and so on) and inserts a Markdown image link. Dropping an image while reading opens Edit for the insertion; unsaved documents, read-only documents, and images over 10 MB are rejected with a message. Documents must be UTF-8 and are currently limited to 20 MB. Uniform CRLF endings and a UTF-8 BOM are preserved on save. Existing files keep their permissions; newly created files follow the process umask rather than being forced to owner-only.

Preview work is bounded independently of file size: 200,000 lines and AST nodes,
128 levels of blockquote nesting, 256 levels of list nesting, 64 MiB of generated HTML, 200 image occurrences,
and 32 MiB of embedded image data URLs, counting repeated references. Local image
reads are bounded and cached per render. If preview limits are exceeded, Spelt
shows a diagnostic instead of truncating the document. Source provides the full
Markdown, with Find, Replace and undo available in writable files. Spelt also
opens documents with more than 5,000 top-level blocks in Source by default.
Choose **Open formatted view** to opt in when the file meets the rich editing
limits. Structural checks are conservative
for unusual indentation. Mermaid has a separate 256 KiB source and 8 MiB SVG limit.
Folder and built-in picker listings may be incomplete when enumeration limits
are reached; a notice identifies limited results rather than implying all
matching files were found. These limits do not control the OS-native picker.

Saves write a temporary sibling file and rename it atomically. Content fingerprints detect external changes before saving; the app can compare the two versions, save a separate copy, reload, or overwrite. It also shows a disk-change banner while the document is open. Spelt keeps documents in reorderable tabs. Tabs shrink before overflowing; chevrons scroll the strip and All documents searches open tabs. Middle-click closes a tab. Right-click or Shift+F10 opens tab actions, including Open beside; dragging a tab into the right half of the document opens a reading companion. When both panes show the same document, **Sync scroll** makes the reading companion follow the main pane; different documents scroll independently. Opening a folder shows a collapsible file tree; unreadable entries are skipped and reported, and very large trees are capped at 5,000 entries and 12 levels. Click a folder to expand it, select a Markdown file to open it, and use the close button or Ctrl+B to hide or show the tree without closing the document. Drag the tree's edge to resize it.

If Spelt finds unsaved drafts at startup, choose **Review** in the reminder. Dismissing the reminder keeps the drafts available under **File → Recover documents…**. A newer revision can trigger another reminder.

The application menu bar contains **File, Edit, View, Go, Help**. The document row below it shows tabs, mode, preferences, save state and additional document actions. The full path is available in the tab tooltip and through Copy document path. Use the mode button to choose **Read**, **Edit**, or **Source**, or change the document’s edit protection. Documents open in **Edit** without automatically placing a text caret; click the document to begin editing. The opening mode is independent of the previous document’s mode or read-only toggle. Uncheck **Open documents in Edit mode** in **Settings → Workspace** to open in **Read** instead. **Edit** enables the existing formatted Markdown editor; **Source** edits the exact raw Markdown in the same buffer and undo history. New blank documents start in **Edit** with the empty outline collapsed; headings restore the outline when that dock is enabled. Selecting prose in Edit shows Bold, Italic, Link and Inline code actions. Right-click a code block and choose **Copy code** to copy its contents. In Read mode, the status bar estimates remaining time from scroll position. On wider windows, click the current section in the status bar to search headings. Switching modes preserves unsaved changes and does not rewrite the file. Untouched rich-editor blocks keep their original source text, while edited blocks serialize canonically.

**Open as read-only** protects the document independently of its presentation. Filesystem permissions appear separately and prevent entering **Edit**; **Source** remains inspectable, and Save as can create a writable copy. Selection, copying, heading navigation, exact source snapshots and explicitly loading images remain available. Documents above the rich-editor complexity threshold open with the complete Markdown in Source, with editing available when permissions allow.

**Settings → Appearance** controls the theme, typography, content width, and Markdown rendering. These preferences apply across documents. **Settings → Workspace** controls autosave, session restore, default editing mode, and the file picker. Each section can be reset independently. The three-dot menu provides path copying, reveal, rename, duplicate, PDF printing, HTML export and close. PDF export uses the operating system print dialog's PDF destination. HTML export uses Spelt's sanitized native renderer and produces a self-contained file: the selected theme and bundled fonts are embedded, local images become data URLs, remote images stay blocked, and math and Mermaid render as they do in the preview. A failed render leaves readable source text, and the export needs no scripts or network access to view.

The dock provides Search, Outline and Files. In Files, select **Quick open** to find a file by name, including files in collapsed folders. Long filenames keep their endings visible. Hover over a name for its full path. With a folder open, Search occupies its own sidebar in place of Files or Outline and searches both files on disk and unsaved edits in open tabs within the folder. Results are grouped by file, show matching lines and line numbers, and open the selected match in the document. Document Find offers case-sensitive, whole-word and regular-expression matching. Folder search supports path filters in the search field, for example `report in:docs/* -in:archive/*`. Use quotes around paths with spaces, as in `in:"my notes/*"`; repeat filters or separate patterns with commas. Filters apply before the matching-line and file-read budgets. Ctrl+F always searches only the current document; Ctrl+Shift+F opens folder search, falling back to document Find when no folder is open. Folder content search is bounded to 100 matching lines, 2 MiB per file and 16 MiB read per query, and reports limited results. The command window retains theme selection, remote-image controls, picker choice, reading fonts, text zoom and other existing commands. Remote images never load on hover or focus. Obsidian plugins, PlantUML, and diagram languages besides Mermaid are not implemented.

## Optional Linux desktop installation

```sh
cargo build --release
./scripts/install-local.sh
```

The script installs under your user directory and registers Spelt as an available Markdown application. It does not change the default app automatically. You can select Spelt using the file manager's **Open With** menu, launch it from your app menu, or run `~/.local/bin/spelt [FILE]`.

## Download a release

Releases are published on [GitHub Releases](https://github.com/Ray726-I/spelt/releases) for Linux, Windows, and macOS:

- **Linux:** Download the AppImage for automatic in-app updates (when stored in a user-writable directory), or the `.deb` package for system installs. Both packages use the system's GTK and WebKitGTK runtime, so install `webkit2gtk-4.1` (Arch/Omarchy) or the matching WebKitGTK 4.1 runtime (Debian/Ubuntu) before launching Spelt.
- **Windows:** Download the `-setup.exe` installer for automatic in-app updates, or the `.msi` installer.
- **macOS:** Download the universal `.dmg` (Apple Silicon and Intel) and drag Spelt into Applications for automatic in-app updates.

When an update is available, Spelt shows an update bar at the top of the window. Use **Update & restart** to download and install it in place, click **×** to dismiss it for the current session (it reappears the next time you open Spelt), or turn off **Show update notifications** in **Settings → Workspace** to hide update notices permanently.

To publish a new release, update the version in `Cargo.toml` and `tauri.conf.json`, commit the change, then push a matching tag:

```bash
git tag v0.1.0
git push origin v0.1.0
```

GitHub Actions builds the bundles and attaches them to the release automatically.

## Development checks

```sh
cargo fmt --check
cargo test
cargo clippy --all-targets -- -D warnings
```

The Rust tests cover external-edit conflicts, metadata-based change detection, atomic save behavior, CRLF/BOM/permission preservation, new-file umask handling, image paste/import naming, format and size bounds, HTML sanitization (including mixed-case `data-sourcepos` spoofing), remote-image privacy, syntax-highlighted Markdown, math and Mermaid source markers, wikilinks, emoji, extension elements, document anchor identifiers, edit-block source mapping, task toggling, tolerant folder scanning, local image boundaries, and theme validation. An optional UI smoke test checks keyboard controls, the command window, conditional/live Omarchy themes, theme isolation, remote-image toggling, reading-font toggling, the unified editor controls, outline navigation, unsaved-change prompts, structured save conflicts, close protection, find, on-demand vendored KaTeX/Mermaid loading, the collapsible file tree, and direct editing. Separate real-editor checks cover rich tables, tasks, math, links, images, Lock, exact source snapshots, shared undo and the complexity fallback. It mocks the native IPC layer; native filesystem and rendering behavior are covered separately by the Rust tests.

```sh
npm ci
npx playwright install chromium
npm run test:ui
```

`test:ui` includes picker-choice and preview-limit recovery regressions. Run
`npm run test:picker` or `npm run test:limits` for those checks individually.
`npm run test:renderer` checks the offline renderer and main-page bridge with
intercepted network requests and mocked transport where needed. `npm run
test:state` exercises the explicit state-machine contracts and rejected-event
paths. These browser checks do not substitute for real Tauri IPC validation.
For reproducible release-build parser scaling measurements:

```sh
cargo build --release --example editor-fixture
node scripts/benchmark-render.cjs
```

For real-webview, CSP, and cross-platform checks that the mocked UI tests cannot cover, follow [docs/manual-verification.md](docs/manual-verification.md).

## Project structure

- `src/document.rs`: file reading, fingerprints, atomic saves, umask-aware permissions.
- `src/markdown.rs`: parsing (Comrak), syntax highlighting, sanitization, remote-image policy, edit mapping.
- `src/theme.rs`: XDG-aware Omarchy palette detection.
- `src/main.rs`: desktop lifecycle, window/navigation policy, native dialogs, commands, file launching.
- `ui/core.js`: shared DOM, IPC, path, and preference helpers.
- `ui/state.js`: dependency-free state-machine runtime, snapshots and inspector.
- `ui/machines.js`: explicit surface, mode, find, companion, preview, menu, modal and save machines.
- `ui/theme.js`: theme definitions, contrast/palette derivation, Mermaid colours.
- `ui/preview.js`: preview rendering, lazy KaTeX/Mermaid loading, diagram lifecycle.
- `ui/editor.js`: editor shell, document lifecycle, outline and dialogs.
- `ui/editor/`: source model, rich editor, exact source editing and shared history; bundled into `ui/vendor/editor/` by `npm run build:editor`.
- `ui/app.js`: documents, folders, command window, event wiring.
- `ui/fonts/`: bundled Inter, Source Serif 4, and JetBrains Mono variable fonts.
- `ui/vendor/`: vendored preview dependencies; licenses are listed in `THIRD_PARTY_NOTICES.md`.
- `tests/` and `docs/manual-verification.md`: automated and manual verification.
- `docs/ENGINEERING-NOTES.md`: architecture, native rendering and performance guardrails, known limitations.
- `docs/STATE-MACHINES.md`: state-machine inventory, invariants, inspection and migration path.
- `docs/ROADMAP.md`: known future work.
- `docs/performance-results.md`: current performance measurements and raw report links.


For real-parser editor regression checks:

```sh
npm ci
npm run build:editor
cargo build --example editor-fixture
npm run test:editor
```

The editor bundle is generated from `ui/editor/` and pinned dependencies. Run `npm run build:editor` after changing those sources; `npm run check:editor-bundle` verifies the committed bundle is current.

On Linux, verify the actual Tauri/WebKit keyboard and save path in an isolated
Xvfb/D-Bus session (requires `xvfb-run`, `dbus-run-session`, libX11 and libXtst):

```sh
cargo build --locked
npm run test:native-editor
```

This uses OS-dispatched XTest input and disposable files, not mocked IPC or
JavaScript input events. It does not establish physical-keyboard or IME coverage.

The GitHub Actions workflow runs Rust formatting, tests, Clippy, and UI checks on Linux, Windows, and macOS, and builds native bundles on each platform. Node.js is needed only for these UI checks and bundle verification.

## License

Spelt is licensed under [MIT](LICENSE). Bundled preview libraries and fonts retain their own licenses; see [third-party notices](THIRD_PARTY_NOTICES.md).


For native Linux palette startup checks (system Python with PyGObject and GTK 3 /
WebKit2 4.1 typelibs, plus Xvfb and D-Bus):

```sh
npm run test:native-palette
```

This loads the real UI in isolated WebKit views at 100% and 120% zoom and checks
that first-layout timing cannot freeze transparent/invalid theme samples into
gray document text. Reading text uses full foreground contrast in light and dark
appearances; accent colors retain their saturation without text shadows or glow.
