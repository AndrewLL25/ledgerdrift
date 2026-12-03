#!/usr/bin/env bash
set -euo pipefail

# Syncs the shared LedgerDrift monitoring radar log from Google Drive into docs/radar-log.md
LOG_FILE_ID="1WXVsfK6ByPIOoi_z6ejjXBXkWem1fGe8"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_FILE="${REPO_ROOT}/docs/radar-log.md"

mkdir -p "${REPO_ROOT}/docs"

if ! command -v gdrive >/dev/null 2>&1; then
  echo "ERROR: gdrive CLI not found on PATH." >&2
  echo "Tip: Connect the Google Drive plugin in Antigravity, or download File ID ${LOG_FILE_ID} manually." >&2
  exit 1
fi

gdrive readonly download "${LOG_FILE_ID}" --out "${OUT_FILE}"
echo "Synced latest radar log to ${OUT_FILE}"
