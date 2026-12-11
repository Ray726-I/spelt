# Startup and workspace load implementation plan

**Goal:** Shorten the wait for the active document and reduce work as background tabs appear, without changing when a document can be edited or which tab has focus.

**Architecture:** Keep native open, recovery, and workspace operations in their existing order. Change when static editor assets are requested and how the tab strip displays an appended background document. Keep Markdown validation, editor mounting, and document ownership separate from speculative loading.

**Tech stack:** Tauri, WebKitGTK, classic JavaScript, Playwright.

### 1. Overlap editor assets with native validation

- [x] In an existing browser test, gate `preview_check` on an explicit document open. Verify both editor assets are requested before releasing the gate, while the rich editor is still absent. Exercise denied and failed mounts as well as the happy path.
- [x] In `ui/editor.js`, start loading editor JS and CSS for byte-eligible documents when starting `checkPreview`. Reuse the existing asset promise cache and observe failures immediately. Only mount after the current document and generation still match, the check allows rich mode, and the assets loaded. Over-limit documents keep their Source fallback.
- [x] Run the lazy-asset, preview-limit, dense-document, and mode tests. Check that immediate switching, failure, or slow assets do not disturb focus or expose an unvalidated editor.

### 2. Avoid rebuilding existing tabs during background restore

- [x] Extend `tests/workspace-startup.cjs` to hold a background open. Capture a live tab control before releasing the open, then verify its identity, focus, selected state, and correct label after another tab appears.
- [x] In `ui/workspace.js`, reuse row creation for the existing renderer and its background-append path. Preserve duplicate-name labels, drag handling, keyboard navigation, animations, and the existing full-render fallback. Display each successful tab immediately; do not defer its registration or load files concurrently.
- [x] Exercise restoration, keyboard tab switching, reordering, and closed/missing files. Keep recovery review, native operations, and quit sequencing unchanged.

### 3. Integrate and measure

- [x] Inspect the combined diff, run the UI and workspace regressions, and check the editor bundle.
- [x] Compare native release builds with identical fixtures in a private D-Bus/Xvfb session and fresh XDG profiles. Alternate baseline and candidate order. Measure visible window, first-document frame estimate, and complete restoration separately for tiny, stress, and many-tab cases.
- [x] Treat small or inconsistent differences as inconclusive. If a material regression reproduces, isolate the responsible change before keeping it. Do not trade a faster background-completion metric for a slower active document.

**Verification:** Compared the final release build with `a7c552e` across 48 isolated native launches (four scenarios, six runs per build, alternating order). Median full 50-tab restore: 3,049 → 2,822 ms; active-document frame estimate: 1,152 → 1,136 ms. Frame estimates use two animation frames, not compositor timestamps. Window timing varied; this does not establish a faster native launch.

Review caught a 50 px jump when successive tab-movement animations overlapped. A regression test reproduced the jump before the fix and verified visual continuity afterward. Final UI, workspace, bundle, and release build checks passed.
