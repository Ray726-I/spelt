#!/usr/bin/env bash
set -euo pipefail
spelt_project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cargo build --locked --manifest-path "$spelt_project_dir/Cargo.toml"
exec "$spelt_project_dir/target/debug/spelt" "$@"
