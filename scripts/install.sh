#!/usr/bin/env bash
set -euo pipefail

REPO="${CDPBRIDGE_REPO:-csjune/cdpbridge}"
VERSION="${CDPBRIDGE_VERSION:-latest}"
BROWSER="auto"
BIN_DIR="${HOME}/.local/bin"
EXTENSION_DIR=""
EXTENSION_ID=""
INSTALL_MCP=0
MCP_CONFIG=""
INSTALL_EXTENSION=1
INSTALL_SKILL=1
FROM_SOURCE=0

usage() {
  cat <<'EOF'
CdpBridge one-click installer for Linux and macOS

Usage:
  curl -fsSL https://raw.githubusercontent.com/csjune/cdpbridge/main/scripts/install.sh | bash
  curl -fsSL https://raw.githubusercontent.com/csjune/cdpbridge/main/scripts/install.sh | bash -s -- [OPTIONS]

Options:
  --version <vX.Y.Z|latest>  Release version to install (default: latest)
  --repo <owner/name>        GitHub repository (default: csjune/cdpbridge)
  --browser <auto|all|list>  Target Chromium browsers (default: auto)
  --bin-dir <dir>            Directory to install `cdpbridge` binary (default: ~/.local/bin)
  --extension-dir <dir>      Directory to extract the unpacked Chrome extension
  --extension-id <id>        Custom 32-char Chrome extension ID
  --mcp                      Register `cdpbridge` in ~/.gemini/config/mcp_config.json
  --mcp-config <path>        Merge `cdpbridge` into a custom MCP JSON config file
  --no-extension             Skip downloading/extracting the browser extension
  --no-skill                 Skip installing the agent SKILL.md
  --from-source              Build from the local repository via Cargo instead of downloading
  -h, --help                 Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      VERSION="${2:?--version requires a value}"
      shift 2
      ;;
    --repo)
      REPO="${2:?--repo requires a value}"
      shift 2
      ;;
    --browser)
      BROWSER="${2:?--browser requires a value}"
      shift 2
      ;;
    --bin-dir)
      BIN_DIR="${2:?--bin-dir requires a value}"
      shift 2
      ;;
    --extension-dir)
      EXTENSION_DIR="${2:?--extension-dir requires a value}"
      shift 2
      ;;
    --extension-id)
      EXTENSION_ID="${2:?--extension-id requires a value}"
      shift 2
      ;;
    --mcp)
      INSTALL_MCP=1
      shift
      ;;
    --mcp-config)
      MCP_CONFIG="${2:?--mcp-config requires a path}"
      shift 2
      ;;
    --no-extension)
      INSTALL_EXTENSION=0
      shift
      ;;
    --no-skill)
      INSTALL_SKILL=0
      shift
      ;;
    --from-source)
      FROM_SOURCE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

detect_platform() {
  local uname_s uname_m os arch
  uname_s="$(uname -s)"
  uname_m="$(uname -m)"

  case "$uname_s" in
    Linux)  os="linux" ;;
    Darwin) os="macos" ;;
    *)
      echo "error: unsupported OS '$uname_s' (use scripts/install.ps1 on Windows)" >&2
      exit 1
      ;;
  esac

  case "$uname_m" in
    x86_64|amd64)  arch="x86_64" ;;
    aarch64|arm64) arch="arm64" ;;
    *)
      echo "error: unsupported CPU architecture '$uname_m'" >&2
      exit 1
      ;;
  esac

  echo "${os}-${arch}"
}

default_extension_dir() {
  if [[ "$(uname -s)" == "Darwin" ]]; then
    echo "${HOME}/Library/Application Support/CdpBridge/extension"
  else
    echo "${XDG_DATA_HOME:-${HOME}/.local/share}/cdpbridge/extension"
  fi
}

verify_sha256() {
  local sums_file="$1"
  local file_path="$2"
  local file_name expected actual
  file_name="$(basename "$file_path")"
  expected="$(awk -v name="$file_name" '$2 == name || $2 == "*"name { print $1; exit }' "$sums_file")"
  if [[ -z "$expected" ]]; then
    echo "warning: checksum entry not found for ${file_name}; skipping verification" >&2
    return 0
  fi

  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file_path" | awk '{ print $1 }')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$file_path" | awk '{ print $1 }')"
  else
    echo "warning: neither sha256sum nor shasum found; skipping checksum verification" >&2
    return 0
  fi

  if [[ "$actual" != "$expected" ]]; then
    echo "error: SHA256 mismatch for ${file_name}" >&2
    echo "  expected: ${expected}" >&2
    echo "  actual:   ${actual}" >&2
    exit 1
  fi
  echo "Verified SHA256 for ${file_name}"
}

resolve_release_tag() {
  if [[ "$VERSION" != "latest" ]]; then
    if [[ "$VERSION" == v* ]]; then
      echo "$VERSION"
    else
      echo "v${VERSION}"
    fi
    return
  fi

  local api_url="https://api.github.com/repos/${REPO}/releases/latest"
  local tag
  tag="$(curl -fsSL -H "Accept: application/vnd.github+json" "$api_url" \
    | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
    | head -n 1)"
  if [[ -z "$tag" ]]; then
    echo "error: failed to resolve latest release tag from ${api_url}" >&2
    echo "tip: pass --version v0.4.0 or run with --from-source inside a git checkout" >&2
    exit 1
  fi
  echo "$tag"
}

PLATFORM="$(detect_platform)"
if [[ -z "$EXTENSION_DIR" ]]; then
  EXTENSION_DIR="$(default_extension_dir)"
fi

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

BRIDGE_BIN=""
SKILL_PATH=""

if [[ "$FROM_SOURCE" -eq 1 ]]; then
  if [[ ! -f "bridge/Cargo.toml" ]]; then
    echo "error: --from-source must be run from the CdpBridge repository root" >&2
    exit 1
  fi
  echo "Building CdpBridge bridge from source..."
  (cd bridge && cargo build --release --locked)
  BRIDGE_BIN="${PWD}/bridge/target/release/cdpbridge"
  if [[ "$INSTALL_SKILL" -eq 1 && -f "skill/cdpbridge/SKILL.md" ]]; then
    SKILL_PATH="${PWD}/skill/cdpbridge/SKILL.md"
  fi
  if [[ "$INSTALL_EXTENSION" -eq 1 && -d "extension" ]]; then
    EXTENSION_DIR="${PWD}/extension"
    echo "Using local unpacked extension directory: ${EXTENSION_DIR}"
  fi
else
  if ! command -v curl >/dev/null 2>&1; then
    echo "error: curl is required to download CdpBridge releases" >&2
    exit 1
  fi

  TAG="$(resolve_release_tag)"
  BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
  ARCHIVE_NAME="cdpbridge-${TAG}-${PLATFORM}.tar.gz"
  ARCHIVE_PATH="${TMP_DIR}/${ARCHIVE_NAME}"
  SUMS_PATH="${TMP_DIR}/SHA256SUMS.txt"

  echo "Downloading CdpBridge ${TAG} (${PLATFORM}) from ${REPO}..."
  curl -fsSL "${BASE_URL}/${ARCHIVE_NAME}" -o "$ARCHIVE_PATH"
  if curl -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "$SUMS_PATH" 2>/dev/null; then
    verify_sha256 "$SUMS_PATH" "$ARCHIVE_PATH"
  else
    SUMS_PATH=""
  fi

  mkdir -p "${TMP_DIR}/bridge"
  tar -xzf "$ARCHIVE_PATH" -C "${TMP_DIR}/bridge"
  BRIDGE_BIN="${TMP_DIR}/bridge/cdpbridge"
  chmod 0755 "$BRIDGE_BIN"

  if [[ "$INSTALL_SKILL" -eq 1 && -f "${TMP_DIR}/bridge/SKILL.md" ]]; then
    SKILL_PATH="${TMP_DIR}/bridge/SKILL.md"
  fi

  if [[ "$INSTALL_EXTENSION" -eq 1 ]]; then
    EXT_ZIP_NAME="cdpbridge-extension-${TAG}.zip"
    EXT_ZIP_PATH="${TMP_DIR}/${EXT_ZIP_NAME}"
    if curl -fsSL "${BASE_URL}/${EXT_ZIP_NAME}" -o "$EXT_ZIP_PATH" 2>/dev/null; then
      if [[ -n "$SUMS_PATH" ]]; then
        verify_sha256 "$SUMS_PATH" "$EXT_ZIP_PATH"
      fi
      if command -v unzip >/dev/null 2>&1; then
        rm -rf "$EXTENSION_DIR"
        mkdir -p "$EXTENSION_DIR"
        unzip -q "$EXT_ZIP_PATH" -d "$EXTENSION_DIR"
        echo "Extracted Chrome MV3 extension to: ${EXTENSION_DIR}"
      else
        echo "warning: unzip not found; extension archive saved at ${EXT_ZIP_PATH} (install unzip and re-run)" >&2
      fi
    else
      echo "warning: could not download ${EXT_ZIP_NAME}; load extension/ manually from the repository" >&2
    fi
  fi
fi

INSTALL_ARGS=(install --browser "$BROWSER" --bin-dir "$BIN_DIR")
if [[ -n "$EXTENSION_ID" ]]; then
  INSTALL_ARGS+=(--extension-id "$EXTENSION_ID")
fi
if [[ "$INSTALL_MCP" -eq 1 ]]; then
  INSTALL_ARGS+=(--mcp)
fi
if [[ -n "$MCP_CONFIG" ]]; then
  INSTALL_ARGS+=(--mcp-config "$MCP_CONFIG")
fi
if [[ -n "$SKILL_PATH" ]]; then
  INSTALL_ARGS+=(--skill "$SKILL_PATH")
fi

"$BRIDGE_BIN" "${INSTALL_ARGS[@]}"

INSTALLED_BIN="${BIN_DIR}/cdpbridge"
echo ""
"$INSTALLED_BIN" status --bin-dir "$BIN_DIR" || true

echo ""
echo "=== Next Steps ==="
if [[ ":$PATH:" != *":${BIN_DIR}:"* ]]; then
  echo "1. Add ${BIN_DIR} to your PATH:"
  echo "     export PATH=\"${BIN_DIR}:\$PATH\""
fi
if [[ "$INSTALL_EXTENSION" -eq 1 ]]; then
  echo "2. Load the CdpBridge extension in your Chromium browser:"
  echo "     - Open chrome://extensions"
  echo "     - Enable 'Developer mode'"
  echo "     - Click 'Load unpacked' and select: ${EXTENSION_DIR}"
fi
echo "3. Add CdpBridge to your MCP client (Claude Code, Codex, Cursor, Antigravity, etc.):"
echo "     {\"mcpServers\": {\"cdpbridge\": {\"command\": \"${INSTALLED_BIN}\", \"args\": [\"mcp\"]}}}"
