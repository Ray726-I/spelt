#!/usr/bin/env bash
set -euo pipefail
spelt_project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
spelt_binary="$spelt_project_dir/target/release/spelt"
spelt_bin_dir="${XDG_BIN_HOME:-$HOME/.local/bin}"
spelt_data_dir="${XDG_DATA_HOME:-$HOME/.local/share}"
if [[ ! -x "$spelt_binary" ]]; then
  printf '%s\n' 'Build Spelt first: cargo build --release' >&2
  exit 1
fi
install -Dm755 "$spelt_binary" "$spelt_bin_dir/spelt"
install -Dm644 "$spelt_project_dir/assets/icon.svg" "$spelt_data_dir/icons/hicolor/scalable/apps/dev.spelt.desktop.svg"
mkdir -p "$spelt_data_dir/applications"
spelt_exec_path=${spelt_bin_dir//\\/\\\\}
spelt_exec_path=${spelt_exec_path//\"/\\\"}
spelt_exec_path=${spelt_exec_path//\$/\\\$}
spelt_exec_path=${spelt_exec_path//\`/\\\`}
cat > "$spelt_data_dir/applications/spelt.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Spelt
Comment=Read and edit individual Markdown files
GenericName=Markdown Viewer and Editor
Exec="$spelt_exec_path/spelt" %F
Icon=dev.spelt.desktop
Terminal=false
Categories=Utility;TextEditor;
Keywords=Markdown;Markdown Viewer;Markdown Editor;Notes;Text;
MimeType=text/markdown;text/x-markdown;
StartupWMClass=spelt
EOF
if command -v update-desktop-database >/dev/null; then update-desktop-database "$spelt_data_dir/applications"; fi
if command -v gtk-update-icon-cache >/dev/null; then gtk-update-icon-cache -f -t "$spelt_data_dir/icons/hicolor" || true; fi
printf 'Installed Spelt to %s\nChoose it from your file manager’s Open With menu.\n' "$spelt_bin_dir/spelt"
