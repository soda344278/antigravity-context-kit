#!/usr/bin/env bash
set -euo pipefail

source_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
install_dir="${1:-$HOME/.gemini/config/plugins/antigravity-context-kit}"

mkdir -p -- "$install_dir"
install_dir="$(cd -- "$install_dir" && pwd -P)"

if [[ "$source_dir" != "$install_dir" ]]; then
  entries=(
    assets scripts sidecars skills src
    plugin.json hooks.json mcp_config.json pricing-catalog.json
    LICENSE README.md install.ps1 install.sh
  )
  for entry in "${entries[@]}"; do
    cp -R -- "$source_dir/$entry" "$install_dir/"
  done
fi

printf 'Installed Antigravity Context Kit at %s\n' "$install_dir"
