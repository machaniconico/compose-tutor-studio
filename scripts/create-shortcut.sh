#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ICON_SRC="$REPO_ROOT/apps/desktop/src-tauri/icons/icon.ico"
VBS_PATH="$REPO_ROOT/scripts/launch-studio.vbs"
SHORTCUT_NAME="Compose Tutor Studio.lnk"
SHORTCUT_PATH="$REPO_ROOT/$SHORTCUT_NAME"

if [ ! -f "$ICON_SRC" ]; then
  echo "Icon not found: $ICON_SRC" >&2
  exit 1
fi

if [ ! -f "$VBS_PATH" ]; then
  echo "Launcher script not found: $VBS_PATH" >&2
  exit 1
fi

WIN_REPO_ROOT="$(wslpath -w "$REPO_ROOT")"
WIN_VBS_PATH="$(wslpath -w "$VBS_PATH")"
WIN_SHORTCUT_PATH="$(wslpath -w "$SHORTCUT_PATH")"
WIN_ICON_SRC="$(wslpath -w "$ICON_SRC")"

# Cache icon under %LOCALAPPDATA% so Windows Explorer always renders it reliably
# even before WSL2 UNC paths are mounted.
WIN_LOCALAPPDATA="$(powershell.exe -NoProfile -NonInteractive -InputFormat None -Command '[Environment]::GetFolderPath("LocalApplicationData")' < /dev/null | tr -d '\r\n')"
ICON_CACHE_DIR_WIN="${WIN_LOCALAPPDATA}\\compose-tutor-studio"
ICON_CACHE_WIN="${ICON_CACHE_DIR_WIN}\\icon.ico"
ICON_CACHE_WSL="$(wslpath -u "$ICON_CACHE_WIN")"

mkdir -p "$(dirname "$ICON_CACHE_WSL")"
cp -f "$ICON_SRC" "$ICON_CACHE_WSL"

WSLENV="CTS_SHORTCUT_PATH:CTS_VBS_PATH:CTS_WORK_DIR:CTS_ICON_PATH" \
CTS_SHORTCUT_PATH="$WIN_SHORTCUT_PATH" \
CTS_VBS_PATH="$WIN_VBS_PATH" \
CTS_WORK_DIR="$WIN_REPO_ROOT" \
CTS_ICON_PATH="$ICON_CACHE_WIN" \
powershell.exe -NoProfile -NonInteractive -InputFormat None -Command '
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($env:CTS_SHORTCUT_PATH)
$sc.TargetPath = "$env:SystemRoot\System32\wscript.exe"
$sc.Arguments = "`"$env:CTS_VBS_PATH`""
$sc.WorkingDirectory = $env:CTS_WORK_DIR
$sc.IconLocation = "$env:CTS_ICON_PATH,0"
$sc.Description = "Launch Compose Tutor Studio"
$sc.WindowStyle = 1
$sc.Save()
' < /dev/null

echo "Created shortcut: $SHORTCUT_PATH"
echo "Cached icon: $ICON_CACHE_WIN (from $WIN_ICON_SRC)"
