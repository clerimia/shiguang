export interface MachineInstallerOptions {
  /** Base origin of the ShiGuang Worker (e.g. https://shiguang.example.com or http://127.0.0.1:8787). */
  origin: string;
  /** Lowercase 64-char hex SHA-256 of the UTF-8 bytes of machine-daemon.mjs. */
  sha256: string;
  /** Semantic version of the @shiguang/machine bundle. */
  version: string;
  /** Optional explicit WebSocket URL override (defaults to origin + /api/machine/ws). */
  defaultWsUrl?: string;
}

const WS_PATH = "/api/machine/ws";
const BUNDLE_PATH = "/api/machine/bundle.mjs";
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/;
const SAFE_ORIGIN_PATTERN = /^https?:\/\/[A-Za-z0-9.:[\]-]+$/;
const IPV4_LOOPBACK_PATTERN = /^127(?:\.\d{1,3}){3}$/;

function isLoopbackHost(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  if (!IPV4_LOOPBACK_PATTERN.test(hostname)) return false;
  return hostname.split(".").every((part) => {
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

function validateOrigin(rawOrigin: string): URL {
  const trimmed = rawOrigin.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid installer origin URL.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Installer origin must not include credentials, query, or hash.");
  }
  if (!SAFE_ORIGIN_PATTERN.test(parsed.origin)) {
    throw new Error("Installer origin contains unsupported characters.");
  }
  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp = parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw new Error("Installer origin must use https:// (http:// is allowed only on loopback).");
  }
  return parsed;
}

function validateWsUrl(rawWsUrl: string): string {
  const trimmed = rawWsUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid installer WebSocket URL.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Installer WebSocket URL must not include credentials, query, or hash.");
  }
  if (parsed.pathname !== WS_PATH) {
    throw new Error(`Installer WebSocket URL path must be ${WS_PATH}.`);
  }
  const isWss = parsed.protocol === "wss:";
  const isLoopbackWs = parsed.protocol === "ws:" && isLoopbackHost(parsed.hostname);
  if (!isWss && !isLoopbackWs) {
    throw new Error("Installer WebSocket URL must use wss:// (ws:// is allowed only on loopback).");
  }
  const href = `${parsed.protocol}//${parsed.host}${WS_PATH}`;
  if (!/^wss?:\/\/[A-Za-z0-9.:[\]-]+\/api\/machine\/ws$/.test(href)) {
    throw new Error("Installer WebSocket URL contains unsupported characters.");
  }
  return href;
}

function resolveInstallerConfig(options: MachineInstallerOptions) {
  const originUrl = validateOrigin(options.origin);
  const sha256 = options.sha256.trim().toLowerCase();
  if (!SHA256_PATTERN.test(sha256)) {
    throw new Error("Installer sha256 must be a 64-character lowercase hex string.");
  }
  const version = options.version.trim();
  if (!VERSION_PATTERN.test(version)) {
    throw new Error("Installer version contains unsupported characters.");
  }
  const wsProtocol = originUrl.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = validateWsUrl(options.defaultWsUrl ?? `${wsProtocol}//${originUrl.host}${WS_PATH}`);
  const bundleUrl = `${originUrl.origin}${BUNDLE_PATH}`;
  const curlProto = originUrl.protocol === "https:" ? "=https" : "=http";
  return {
    origin: originUrl.origin,
    bundleUrl,
    wsUrl,
    sha256,
    version,
    curlProto,
  };
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Generates a self-contained, injection-safe POSIX/Bash installer for Linux (systemd)
 * and macOS (launchd). Downloads machine-daemon.mjs from the user's own Worker origin,
 * verifies its SHA-256 hash, pairs safely via stdin, and configures the background service.
 */
export function buildInstallSh(options: MachineInstallerOptions): string {
  const cfg = resolveInstallerConfig(options);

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

/**
 * Generates a self-contained, injection-safe Windows PowerShell 5.1+ installer.
 * Downloads machine-daemon.mjs from the user's own Worker origin, verifies SHA-256 via
 * Get-FileHash, writes .env (UTF-8 no BOM) with strict ACL, pairs safely via stdin,
 * and registers/starts a per-user Scheduled Task.
 */
export function buildInstallPs1(options: MachineInstallerOptions): string {
  const cfg = resolveInstallerConfig(options);

  return `param(
  [string]$Code = '',
  [string]$InstallDir = '',
  [string]$Workspace = '',
  [string]$WsUrl = '',
  [switch]$NoService,
  [switch]$SkipPair
)

$ErrorActionPreference = 'Stop'

$BundleUrl = ${psQuote(cfg.bundleUrl)}
$DefaultWsUrl = ${psQuote(cfg.wsUrl)}
$ExpectedSha256 = ${psQuote(cfg.sha256)}
$BundleVersion = ${psQuote(cfg.version)}

function Assert-NoControlChars {
  param([string]$Label, [string]$Value)
  if ($Value -match '[\\r\\n\\0]') {
    throw "$Label must not contain control or newline characters."
  }
}

function Assert-ValidWsUrl {
  param([string]$Url)
  Assert-NoControlChars -Label 'WsUrl' -Value $Url
  $isWss = $Url -match '^wss://[A-Za-z0-9.:\\[\\]-]+/api/machine/ws$'
  $isLoopbackWs = $Url -match '^ws://(localhost|127\\.[0-9.]+|\\[::1\\])(:[0-9]+)?/api/machine/ws$'
  if (-not ($isWss -or $isLoopbackWs)) {
    throw 'Invalid MACHINE_WS_URL. Expected wss://host/api/machine/ws (ws:// only on loopback).'
  }
}

function Protect-PrivateFile {
  param([string]$FilePath)
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $acl = [IO.File]::GetAccessControl($FilePath)
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($rule in @($acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]))) {
    [void]$acl.RemoveAccessRuleSpecific($rule)
  }
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
  [IO.File]::SetAccessControl($FilePath, $acl)
}

function Format-PsSingleQuote {
  param([string]$Value)
  return "'" + $Value.Replace("'", "''") + "'"
}

& {
  # Ensure TLS 1.2 on Windows PowerShell 5.1
  if ($PSVersionTable.PSVersion.Major -lt 6) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  }

  # 1. Verify Node.js >= 22
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    throw "Node.js >= 22 is required but 'node' was not found in PATH."
  }
  $nodePath = $nodeCmd.Source
  $foundVersion = (& $nodePath -v | Out-String).Trim()
  if ($foundVersion -notmatch '^v?(\\d+)\\.') {
    throw "Node.js >= 22 is required (found $foundVersion)."
  }
  $nodeMajor = [int]$Matches[1]
  if ($nodeMajor -lt 22) {
    throw "Node.js >= 22 is required (found $foundVersion)."
  }

  # 2. Resolve directories & configuration
  if ([string]::IsNullOrWhiteSpace($InstallDir)) {
    $baseDir = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME 'AppData\\Local' }
    $InstallDir = Join-Path $baseDir 'shiguang-machine'
  }
  $InstallDir = [IO.Path]::GetFullPath($InstallDir)
  if ([string]::IsNullOrWhiteSpace($Workspace)) {
    $Workspace = Join-Path $InstallDir 'workspace'
  }
  $Workspace = [IO.Path]::GetFullPath($Workspace)
  if ([string]::IsNullOrWhiteSpace($WsUrl)) {
    $WsUrl = $DefaultWsUrl
  }

  Assert-NoControlChars -Label 'InstallDir' -Value $InstallDir
  Assert-NoControlChars -Label 'Workspace' -Value $Workspace
  Assert-ValidWsUrl -Url $WsUrl

  $logDir = Join-Path $InstallDir 'logs'
  $bundlePath = Join-Path $InstallDir 'machine-daemon.mjs'
  $envFile = Join-Path $InstallDir '.env'
  $credsFile = Join-Path $InstallDir '.env.machine-credentials.json'
  $tmpBundle = Join-Path $InstallDir ('.machine-daemon.' + [Guid]::NewGuid().ToString('N') + '.tmp')
  $utf8NoBom = [Text.UTF8Encoding]::new($false)

  New-Item -ItemType Directory -Path $InstallDir, $Workspace, $logDir -Force | Out-Null

  # 3. Download & verify bundle SHA-256
  try {
    Write-Host "[shiguang-machine] Downloading daemon v$BundleVersion from $BundleUrl ..."
    Invoke-WebRequest -UseBasicParsing -Uri $BundleUrl -OutFile $tmpBundle -MaximumRedirection 0 -TimeoutSec 60
    $actualSha256 = (Get-FileHash -Path $tmpBundle -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualSha256 -ne $ExpectedSha256) {
      throw "SHA-256 verification failed for machine-daemon.mjs. Expected $ExpectedSha256, got $actualSha256."
    }
    Move-Item -Path $tmpBundle -Destination $bundlePath -Force
    Write-Host "[shiguang-machine] Verified SHA-256: $actualSha256"
  } finally {
    if (Test-Path -LiteralPath $tmpBundle) {
      Remove-Item -LiteralPath $tmpBundle -Force -ErrorAction SilentlyContinue
    }
  }

  # 4. Write .env (UTF-8 without BOM, private ACL, no secrets)
  $envLines = @(
    "MACHINE_WS_URL=$WsUrl"
    "MACHINE_WORKSPACE=$Workspace"
    "MACHINE_ENV_FILE=$envFile"
    "MACHINE_CREDENTIALS_FILE=$credsFile"
    "MACHINE_HEALTH_HOST=127.0.0.1"
    "MACHINE_HEALTH_PORT=18790"
  )
  [IO.File]::WriteAllText($envFile, (($envLines -join "\`n") + "\`n"), $utf8NoBom)
  Protect-PrivateFile -FilePath $envFile

  # 5. Pair device safely via stdin (never pass code in argv or save to .env)
  if (-not $SkipPair) {
    $pairingCode = $Code
    if ([string]::IsNullOrWhiteSpace($pairingCode) -and -not [string]::IsNullOrWhiteSpace($env:MACHINE_PAIRING_CODE)) {
      $pairingCode = $env:MACHINE_PAIRING_CODE
    }
    if ([string]::IsNullOrWhiteSpace($pairingCode) -and [Environment]::UserInteractive) {
      $secure = Read-Host -Prompt 'Pairing code' -AsSecureString
      $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
      try {
        $pairingCode = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
      } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
      }
    }
    if ([string]::IsNullOrWhiteSpace($pairingCode)) {
      throw 'Pairing code is required. Pass -Code <code> or set MACHINE_PAIRING_CODE.'
    }
    $pairingCode = $pairingCode.Trim()
    if ($pairingCode -notmatch '^[\\x21-\\x7e]{24,128}$') {
      throw 'Invalid pairing code format.'
    }

    Write-Host '[shiguang-machine] Pairing device ...'
    $savedEnv = @{
      MACHINE_PAIRING_CODE = $env:MACHINE_PAIRING_CODE
      MACHINE_ENV_FILE = $env:MACHINE_ENV_FILE
      MACHINE_CREDENTIALS_FILE = $env:MACHINE_CREDENTIALS_FILE
      MACHINE_WS_URL = $env:MACHINE_WS_URL
      MACHINE_WORKSPACE = $env:MACHINE_WORKSPACE
    }
    Push-Location -LiteralPath $InstallDir
    try {
      Remove-Item Env:MACHINE_PAIRING_CODE -ErrorAction SilentlyContinue
      $env:MACHINE_ENV_FILE = $envFile
      $env:MACHINE_CREDENTIALS_FILE = $credsFile
      $env:MACHINE_WS_URL = $WsUrl
      $env:MACHINE_WORKSPACE = $Workspace
      $pairingCode | & $nodePath $bundlePath pair --replace
      if ($LASTEXITCODE -ne 0) {
        throw "Pairing failed with exit code $LASTEXITCODE."
      }
    } finally {
      $pairingCode = $null
      Pop-Location
      foreach ($k in $savedEnv.Keys) {
        if ($null -eq $savedEnv[$k]) {
          Remove-Item -LiteralPath "Env:$k" -ErrorAction SilentlyContinue
        } else {
          Set-Item -LiteralPath "Env:$k" -Value $savedEnv[$k]
        }
      }
    }
  }

  if ($NoService) {
    Write-Host "[shiguang-machine] Installed at $bundlePath (service registration skipped)."
    return
  }

  # 6. Write secret-free launcher & register/start Scheduled Task
  $launcherPath = Join-Path $InstallDir 'run.ps1'
  $stdoutLog = Join-Path $logDir 'daemon.log'
  $stderrLog = Join-Path $logDir 'daemon.err.log'
  $launcherLines = @(
    '$ErrorActionPreference = ''Stop'''
    ('Set-Location -LiteralPath ' + (Format-PsSingleQuote $InstallDir))
    ('$env:MACHINE_ENV_FILE = ' + (Format-PsSingleQuote $envFile))
    ('$env:MACHINE_CREDENTIALS_FILE = ' + (Format-PsSingleQuote $credsFile))
    ('& ' + (Format-PsSingleQuote $nodePath) + ' ' + (Format-PsSingleQuote $bundlePath) + ' >> ' + (Format-PsSingleQuote $stdoutLog) + ' 2>> ' + (Format-PsSingleQuote $stderrLog))
  )
  [IO.File]::WriteAllText($launcherPath, (($launcherLines -join "\`n") + "\`n"), $utf8NoBom)
  Protect-PrivateFile -FilePath $launcherPath

  $taskName = 'ShiGuangMachine'
  $registered = $false
  try {
    $psExe = Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    $taskArgs = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $launcherPath + '"'
    $action = New-ScheduledTaskAction -Execute $psExe -Argument $taskArgs -WorkingDirectory $InstallDir
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
    $existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($existing) {
      Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
      Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description 'ShiGuang Personal Machine Daemon' | Out-Null
    Start-ScheduledTask -TaskName $taskName
    $registered = $true
    Write-Host "[shiguang-machine] Scheduled Task '$taskName' registered and started."
  } catch {
    Write-Warning "Could not register Scheduled Task ($($_.Exception.Message)). Starting daemon in background instead."
  }

  if (-not $registered) {
    Start-Process -FilePath $nodePath -ArgumentList @('"' + $bundlePath + '"') -WorkingDirectory $InstallDir -WindowStyle Hidden -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog | Out-Null
    Write-Host "[shiguang-machine] Started in background. Logs: $stdoutLog"
  }
}
`;
}
