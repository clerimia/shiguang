export interface InstallShConfig {
  bundleUrl: string;
  wsUrl: string;
  sha256: string;
  version: string;
  curlProto: string;
}

export function renderInstallSh(cfg: InstallShConfig, shQuote: (value: string) => string): string {
  return `#!/usr/bin/env bash
set -euo pipefail
umask 077

BUNDLE_URL=${shQuote(cfg.bundleUrl)}
DEFAULT_WS_URL=${shQuote(cfg.wsUrl)}
EXPECTED_SHA256=${shQuote(cfg.sha256)}
BUNDLE_VERSION=${shQuote(cfg.version)}
CURL_PROTO=${shQuote(cfg.curlProto)}

reject_ctrl() {
  local label="$1"
  local value="$2"
  if [[ "$value" == *$'\\n'* || "$value" == *$'\\r'* ]]; then
    echo "Error: $label must not contain newline characters." >&2
    exit 1
  fi
}

validate_ws_url() {
  local url="$1"
  reject_ctrl "ws-url" "$url"
  if [[ "$url" =~ ^wss://([A-Za-z0-9.-]+|\\[[0-9a-fA-F:]+\\])(:[0-9]+)?/api/machine/ws$ ]]; then
    return 0
  fi
  if [[ "$url" =~ ^ws://(localhost|127\\.[0-9.]+|\\[::1\\])(:[0-9]+)?/api/machine/ws$ ]]; then
    return 0
  fi
  echo "Error: Invalid MACHINE_WS_URL. Expected wss://host/api/machine/ws (ws:// only on loopback)." >&2
  exit 1
}

systemd_quote() {
  local value="$1"
  value="\${value//\\\\/\\\\\\\\}"
  value="\${value//\\"/\\\\\\"}"
  value="\${value//%/%%}"
  value="\${value//\\$/\\$\\$}"
  printf '"%s"' "$value"
}

xml_escape() {
  local value="$1"
  value="\${value//&/&amp;}"
  value="\${value//</&lt;}"
  value="\${value//>/&gt;}"
  value="\${value//\\"/&quot;}"
  value="\${value//\\'/&apos;}"
  printf '%s' "$value"
}

compute_sha256() {
  local file="$1"
  local node_bin="$2"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -- "$file" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 -r -- "$file" | awk '{print tolower($1)}'
  else
    "$node_bin" -e 'const fs=require("node:fs"),c=require("node:crypto");process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' -- "$file"
  fi
}

print_usage() {
  cat <<'EOF'
Usage: install.sh [options]

Options:
  --code <code>        One-time pairing code (or set MACHINE_PAIRING_CODE)
  --dir <path>         Install directory
  --workspace <path>   Workspace directory (default: <dir>/workspace)
  --ws-url <url>       Override WebSocket URL
  --no-service         Skip systemd/launchd registration
  --skip-pair          Install and configure without pairing
  --confirm-root       Explicitly permit the legacy service to run as root
  --replace            Explicitly replace an existing Linux pairing
  -h, --help           Show this help
EOF
}

is_under_home_or_root() {
  local target="$1"
  [[ "$target" == /home || "$target" == /home/* || "$target" == /root || "$target" == /root/* ]]
}

reject_existing_service() {
  local message="$1"
  echo "Error: $message" >&2
  exit 1
}

check_existing_service() {
  local unit_file="$1"
  [[ -e "$unit_file" || -L "$unit_file" ]] || return 0
  [[ -f "$unit_file" && ! -L "$unit_file" ]] ||
    reject_existing_service 'Existing shiguang-machine.service has unknown ownership; refusing to overwrite it.'

  local unit_text
  unit_text="$(cat -- "$unit_file" 2>/dev/null)" ||
    reject_existing_service 'Existing shiguang-machine.service has unknown ownership; refusing to overwrite it.'

  if grep -Eq '^[[:space:]]*ExecStart=[^[:space:]]*/shiguang-machine[[:space:]]+run[[:space:]]+--state-dir([[:space:]]|=)' <<< "$unit_text"; then
    reject_existing_service 'Existing shiguang-machine.service belongs to the Go client; refusing to overwrite it.'
  fi

  # Accept only complete, unambiguous directives in their original sections.
  # Units generated before the installer marker have the same description.
  local line section="" marker="" description="" environment="" start=""
  while IFS= read -r line; do
    if [[ "$line" =~ ^[[:space:]]*'[' ]]; then
      section="$line"
    elif [[ "$line" =~ ^[[:space:]]*(X-ShiGuang-Installer|Description|EnvironmentFile|ExecStart)[[:space:]]*= ]]; then
      case "\${BASH_REMATCH[1]}" in
        X-ShiGuang-Installer) marker+="$section$line" ;;
        Description) description+="$section$line" ;;
        EnvironmentFile) environment+="$section$line" ;;
        ExecStart) start+="$section$line" ;;
      esac
    fi
  done <<< "$unit_text"
  if [[ -n "$marker" && "$marker" != '[Unit]X-ShiGuang-Installer=legacy-node' ]] ||
     [[ -z "$marker" && "$description" != '[Unit]Description=ShiGuang Personal Machine Daemon' ]]; then
    reject_existing_service 'Existing shiguang-machine.service has unknown ownership; refusing to overwrite it.'
  fi
  if [[ "$environment" != "[Service]EnvironmentFile=-$env_file" || "$start" != "[Service]ExecStart=$q_node $q_bundle" ]]; then
    reject_existing_service 'Existing shiguang-machine.service belongs to another installation; refusing to overwrite it.'
  fi
}

install_service_unit() {
  local unit_file="$1"
  tmp_unit="$(mktemp "$unit_file.XXXXXX")"
  cat > "$tmp_unit"
  chmod 644 "$tmp_unit"
  # Pairing can take time. Check again and never redirect into an existing path.
  if [[ -e "$unit_file" || -L "$unit_file" ]]; then
    check_existing_service "$unit_file"
    mv -fT -- "$tmp_unit" "$unit_file"
  else
    ln -T -- "$tmp_unit" "$unit_file"
    rm -f -- "$tmp_unit"
  fi
  tmp_unit=""
}

main() {
  local pairing_code="\${MACHINE_PAIRING_CODE:-}"
  local install_dir=""
  local workspace=""
  local ws_url="$DEFAULT_WS_URL"
  local no_service=0
  local skip_pair=0
  local confirm_root=0
  local replace_pair=0

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --code)
        [[ $# -ge 2 ]] || { echo "Error: --code requires a value." >&2; exit 1; }
        pairing_code="$2"
        shift 2
        ;;
      --code=*)
        pairing_code="\${1#--code=}"
        shift
        ;;
      --dir)
        [[ $# -ge 2 ]] || { echo "Error: --dir requires a value." >&2; exit 1; }
        install_dir="$2"
        shift 2
        ;;
      --dir=*)
        install_dir="\${1#--dir=}"
        shift
        ;;
      --workspace)
        [[ $# -ge 2 ]] || { echo "Error: --workspace requires a value." >&2; exit 1; }
        workspace="$2"
        shift 2
        ;;
      --workspace=*)
        workspace="\${1#--workspace=}"
        shift
        ;;
      --ws-url)
        [[ $# -ge 2 ]] || { echo "Error: --ws-url requires a value." >&2; exit 1; }
        ws_url="$2"
        shift 2
        ;;
      --ws-url=*)
        ws_url="\${1#--ws-url=}"
        shift
        ;;
      --replace)
        replace_pair=1
        shift
        ;;
      --confirm-root)
        confirm_root=1
        shift
        ;;
      --no-service)
        no_service=1
        shift
        ;;
      --skip-pair)
        skip_pair=1
        shift
        ;;
      -h|--help)
        print_usage
        exit 0
        ;;
      *)
        echo "Error: Unknown option: $1" >&2
        print_usage >&2
        exit 1
        ;;
    esac
  done

  # Never put the one-time code in a URL or report arbitrary terminal output.
  progress() {
    [[ "\${skip_pair:-1}" == 0 && "\${pairing_code:-}" =~ ^pair_[a-f0-9]{32}$ ]] || return 0
    printf '{"pairing_code":"%s","stage":"%s"}' "$pairing_code" "$1" | \\
      curl -qfs --max-time 5 -H 'Content-Type: application/json' --data-binary @- \\
        -o /dev/null -- "\${BUNDLE_URL%/*}/progress" || :
  }
  trap 'progress failed' EXIT
  progress checking

  # 1. Verify Node.js >= 22
  local node_bin
  node_bin="$(command -v node || true)"
  if [[ -z "$node_bin" ]]; then
    echo "Error: Node.js >= 22 is required but 'node' was not found in PATH." >&2
    exit 1
  fi
  local node_major
  node_major="$("$node_bin" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [[ ! "$node_major" =~ ^[0-9]+$ || "$node_major" -lt 22 ]]; then
    echo "Error: Node.js >= 22 is required (found $("$node_bin" -v 2>/dev/null || echo unknown))." >&2
    exit 1
  fi

  # 2. Check curl
  if ! command -v curl >/dev/null 2>&1; then
    echo "Error: 'curl' is required to download the ShiGuang Machine daemon." >&2
    exit 1
  fi

  # 3. Resolve directories
  local os_name
  os_name="$(uname -s)"
  local uid
  uid="$(id -u)"
  if [[ "$uid" -eq 0 && "$confirm_root" -ne 1 ]]; then
    echo 'Error: Run the legacy installer as a non-root account. Use --confirm-root only to grant full root access.' >&2
    exit 1
  fi

  if [[ -z "$install_dir" ]]; then
    if [[ "$os_name" == "Linux" && "$uid" -eq 0 ]]; then
      install_dir="/opt/shiguang-machine"
    else
      install_dir="\${HOME:?HOME must be set}/.shiguang-machine"
    fi
  fi
  if [[ -z "$workspace" ]]; then
    workspace="$install_dir/workspace"
  fi

  reject_ctrl "install directory" "$install_dir"
  reject_ctrl "workspace" "$workspace"
  validate_ws_url "$ws_url"

  mkdir -p "$install_dir" "$workspace" "$install_dir/logs"
  chmod 700 "$install_dir" "$install_dir/logs"
  chmod 750 "$workspace"

  install_dir="$(cd "$install_dir" && pwd -P)"
  workspace="$(cd "$workspace" && pwd -P)"
  local bundle_path="$install_dir/machine-daemon.mjs"
  local env_file="$install_dir/.env"
  local creds_file="$install_dir/.env.machine-credentials.json"
  local log_dir="$install_dir/logs"
  local q_node q_bundle
  q_node="$(systemd_quote "$node_bin")"
  q_bundle="$(systemd_quote "$bundle_path")"
  if [[ "$os_name" == Linux && "$no_service" -ne 1 ]]; then
    local service_unit=""
    if [[ "$uid" -eq 0 ]]; then
      service_unit="/etc/systemd/system/shiguang-machine.service"
    else
      service_unit="\${HOME:?HOME must be set}/.config/systemd/user/shiguang-machine.service"
    fi
    check_existing_service "$service_unit"
  fi
  if [[ "$os_name" == Linux && -e "$creds_file" && "$replace_pair" -ne 1 ]]; then
    echo 'Existing credentials retained. Use the device menu to re-pair explicitly.' >&2
    exit 1
  fi

  # 4. Download & verify bundle integrity (SHA-256)
  local tmp_bundle=""
  local tmp_env=""
  local tmp_unit=""
  cleanup() {
    if (( $? != 0 )); then progress failed; fi
    if [[ -n "\${tmp_bundle:-}" && -f "\${tmp_bundle:-}" ]]; then rm -f -- "$tmp_bundle"; fi
    if [[ -n "\${tmp_env:-}" && -f "\${tmp_env:-}" ]]; then rm -f -- "$tmp_env"; fi
    if [[ -n "\${tmp_unit:-}" && -f "\${tmp_unit:-}" ]]; then rm -f -- "$tmp_unit"; fi
    unset pairing_code 2>/dev/null || true
  }
  trap cleanup EXIT

  progress downloading
  tmp_bundle="$(mktemp "$install_dir/.machine-daemon.XXXXXX.tmp")"
  echo "[shiguang-machine] Downloading daemon v$BUNDLE_VERSION from $BUNDLE_URL ..."
  curl -fsSL --proto "$CURL_PROTO" --max-redirs 0 --connect-timeout 15 --max-time 60 -o "$tmp_bundle" -- "$BUNDLE_URL"

  progress verifying
  local actual_sha256
  actual_sha256="$(compute_sha256 "$tmp_bundle" "$node_bin")"
  if [[ "$actual_sha256" != "$EXPECTED_SHA256" ]]; then
    echo "Error: SHA-256 verification failed for machine-daemon.mjs." >&2
    echo "  Expected: $EXPECTED_SHA256" >&2
    echo "  Actual:   $actual_sha256" >&2
    exit 1
  fi
  chmod 700 "$tmp_bundle"
  mv -f -- "$tmp_bundle" "$bundle_path"
  tmp_bundle=""
  echo "[shiguang-machine] Verified SHA-256: $actual_sha256"

  # 5. Write .env atomically (no secrets stored here)
  tmp_env="$(mktemp "$install_dir/.env.XXXXXX.tmp")"
  {
    printf 'MACHINE_WS_URL=%s\\n' "$ws_url"
    printf 'MACHINE_WORKSPACE=%s\\n' "$workspace"
    printf 'MACHINE_ENV_FILE=%s\\n' "$env_file"
    printf 'MACHINE_CREDENTIALS_FILE=%s\\n' "$creds_file"
    printf 'MACHINE_HEALTH_HOST=127.0.0.1\\n'
    printf 'MACHINE_HEALTH_PORT=18790\\n'
  } > "$tmp_env"
  chmod 600 "$tmp_env"
  mv -f -- "$tmp_env" "$env_file"
  tmp_env=""

  # 6. Pair device safely via stdin (never pass code in argv or persist it to .env)
  if [[ "$skip_pair" -eq 0 ]]; then
    if [[ -z "$pairing_code" && -r /dev/tty ]]; then
      read -r -s -p "Pairing code: " pairing_code </dev/tty
      printf '\\n' >&2
    fi
    if [[ -z "$pairing_code" ]]; then
      echo "Error: Pairing code is required. Pass --code <code> or set MACHINE_PAIRING_CODE." >&2
      exit 1
    fi
    if ! LC_ALL=C grep -Eq '^[!-~]{24,128}$' <<< "$pairing_code"; then
      echo "Error: Invalid pairing code format." >&2
      exit 1
    fi

    echo "[shiguang-machine] Pairing device ..."
    (
      cd "$install_dir"
      printf '%s\\n' "$pairing_code" | env -u MACHINE_PAIRING_CODE \\
        MACHINE_ENV_FILE="$env_file" \\
        MACHINE_CREDENTIALS_FILE="$creds_file" \\
        MACHINE_WS_URL="$ws_url" \\
        MACHINE_WORKSPACE="$workspace" \\
        "$node_bin" "$bundle_path" pair --replace
    )
    unset pairing_code
  fi

  if [[ "$no_service" -eq 1 ]]; then
    echo "[shiguang-machine] Installed at $bundle_path (service registration skipped)."
    exit 0
  fi

  # 7. Install & start background daemon service
  if [[ "$os_name" == "Linux" && -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1; then
    local q_dir
    q_dir="$(systemd_quote "$install_dir")"

    local protect_home=""
    if ! is_under_home_or_root "$install_dir" && ! is_under_home_or_root "$workspace"; then
      protect_home="ProtectHome=true"
    fi

    if [[ "$uid" -eq 0 ]]; then
      install_service_unit "$service_unit" <<EOF
[Unit]
Description=ShiGuang Personal Machine Daemon
X-ShiGuang-Installer=legacy-node
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$install_dir
EnvironmentFile=-$env_file
ExecStart=$q_node $q_bundle
Restart=on-failure
RestartSec=10
TimeoutStopSec=15
ReadWritePaths=$q_dir
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
$protect_home
StandardOutput=journal
StandardError=journal
SyslogIdentifier=shiguang-machine

[Install]
WantedBy=multi-user.target
EOF
      systemctl daemon-reload
      systemctl enable shiguang-machine >/dev/null
      systemctl restart shiguang-machine
      echo "[shiguang-machine] systemd system service started (shiguang-machine.service)."
      exit 0
    elif systemctl --user show-environment >/dev/null 2>&1; then
      mkdir -p "\${HOME}/.config/systemd/user"
      install_service_unit "$service_unit" <<EOF
[Unit]
Description=ShiGuang Personal Machine Daemon
X-ShiGuang-Installer=legacy-node
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$install_dir
EnvironmentFile=-$env_file
ExecStart=$q_node $q_bundle
Restart=on-failure
RestartSec=10
TimeoutStopSec=15
StandardOutput=journal
StandardError=journal
SyslogIdentifier=shiguang-machine

[Install]
WantedBy=default.target
EOF
      systemctl --user daemon-reload
      systemctl --user enable shiguang-machine >/dev/null
      systemctl --user restart shiguang-machine
      if command -v loginctl >/dev/null 2>&1; then
        loginctl enable-linger "\${USER:-$(id -un)}" >/dev/null 2>&1 || true
      fi
      echo "[shiguang-machine] systemd user service started (shiguang-machine.service)."
      exit 0
    fi
  fi

  if [[ "$os_name" == "Darwin" ]] && command -v launchctl >/dev/null 2>&1; then
    local agents_dir="\${HOME}/Library/LaunchAgents"
    local plist_file="$agents_dir/com.shiguang.machine.plist"
    mkdir -p "$agents_dir"
    cat > "$plist_file" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.shiguang.machine</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "$node_bin")</string>
    <string>$(xml_escape "$bundle_path")</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$(xml_escape "$install_dir")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>MACHINE_ENV_FILE</key>
    <string>$(xml_escape "$env_file")</string>
    <key>MACHINE_CREDENTIALS_FILE</key>
    <string>$(xml_escape "$creds_file")</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$(xml_escape "$log_dir/daemon.log")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "$log_dir/daemon.err.log")</string>
</dict>
</plist>
EOF
    chmod 600 "$plist_file"
    launchctl bootout "gui/$uid" "$plist_file" >/dev/null 2>&1 || launchctl unload "$plist_file" >/dev/null 2>&1 || true
    launchctl bootstrap "gui/$uid" "$plist_file" >/dev/null 2>&1 || launchctl load -w "$plist_file"
    echo "[shiguang-machine] launchd agent started (com.shiguang.machine)."
    exit 0
  fi

  # Fallback: background process without init system
  local pid_file="$install_dir/machine.pid"
  if [[ -f "$pid_file" ]]; then
    local old_pid
    old_pid="$(cat "$pid_file" 2>/dev/null || true)"
    if [[ "$old_pid" =~ ^[0-9]+$ ]] && kill -0 "$old_pid" 2>/dev/null; then
      kill "$old_pid" 2>/dev/null || true
    fi
  fi
  (
    cd "$install_dir"
    MACHINE_ENV_FILE="$env_file" MACHINE_CREDENTIALS_FILE="$creds_file" \\
      nohup "$node_bin" "$bundle_path" >> "$log_dir/daemon.log" 2>&1 </dev/null &
    echo $! > "$pid_file"
  )
  echo "[shiguang-machine] Started in background (pid $(cat "$pid_file")). Logs: $log_dir/daemon.log"
}

main "$@"
`;
}
