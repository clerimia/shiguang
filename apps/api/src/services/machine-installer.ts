import {
  machineReleaseSchema,
  parseMachineRelease,
  type MachineInstallation,
} from "@shiguang/shared";
import type { Env } from "../env";

const MACHINE_RELEASE_PUBLIC_KEY_RE =
  /^-----BEGIN (RSA )?PUBLIC KEY-----\n[A-Za-z0-9+/\n]+={0,2}\n-----END \1PUBLIC KEY-----$/;

export type ResolvedMachineRelease =
  | {
      available: true;
      version: string;
      baseUrl: string;
      publicKey: string;
      installShPath: "/api/machine/install-linux.sh";
    }
  | {
      available: false;
      installShPath: Extract<MachineInstallation["install_sh_path"], "/api/machine/install.sh">;
    };

export function resolveMachineRelease(
  env: Pick<
    Env,
    "MACHINE_RELEASE_VERSION" | "MACHINE_RELEASE_PUBLIC_KEY" | "MACHINE_RELEASE_BASE_URL"
  >,
): ResolvedMachineRelease {
  const version = env.MACHINE_RELEASE_VERSION?.trim();
  const publicKey = env.MACHINE_RELEASE_PUBLIC_KEY?.replaceAll("\\n", "\n").trim();
  if (!version || !publicKey || !MACHINE_RELEASE_PUBLIC_KEY_RE.test(publicKey)) {
    return { available: false, installShPath: "/api/machine/install.sh" };
  }
  const baseUrl =
    env.MACHINE_RELEASE_BASE_URL?.trim() ||
    `https://github.com/clerimia/shiguang/releases/download/machine-${version}`;
  const parsed = machineReleaseSchema.safeParse({ version, baseUrl });
  if (!parsed.success || !parseMachineRelease(parsed.data.version)) {
    return { available: false, installShPath: "/api/machine/install.sh" };
  }
  try {
    installerUrl(parsed.data.baseUrl, false);
  } catch {
    return { available: false, installShPath: "/api/machine/install.sh" };
  }
  return {
    available: true,
    version: parsed.data.version,
    baseUrl: parsed.data.baseUrl,
    publicKey,
    installShPath: "/api/machine/install-linux.sh",
  };
}

function installerUrl(value: string, origin: boolean): string {
  const url = new URL(value);
  const local =
    ["localhost", "[::1]"].includes(url.hostname) || /^127(?:\.\d+){3}$/.test(url.hostname);
  // The URL will be embedded in a single-quoted Bash literal and passed to curl.
  if (
    !(url.protocol === "https:" || (origin && local && url.protocol === "http:")) ||
    !/^https?:\/\/(?:[a-zA-Z0-9._-]+|\[[a-fA-F0-9:]+\])(?::\d+)?(?:\/[a-zA-Z0-9._~+/:%-]*)?$/.test(
      value,
    ) ||
    (origin ? url.pathname !== "/" : /\/latest(?:\/|$)/i.test(url.pathname))
  ) {
    throw new Error("Invalid Machine installer URL");
  }
  return origin ? url.origin : url.href.replace(/\/+$/, "");
}

/** Only instance configuration is interpolated. The one-time code is supplied on the host. */
export function buildLinuxInstaller({
  origin,
  version,
  baseUrl,
  publicKey,
}: {
  origin: string;
  version: string;
  baseUrl: string;
  publicKey: string;
}): string {
  const key = publicKey.trim().replaceAll("\r\n", "\n");
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/.test(version) ||
    /^latest$/i.test(version) ||
    !MACHINE_RELEASE_PUBLIC_KEY_RE.test(key)
  ) {
    throw new Error("Missing or invalid pinned Machine release or public key");
  }

  const release = installerUrl(baseUrl, false);
  // A custom fixed URL still works for local installs. A remote update may
  // only substitute a version in the same directory on the original mirror.
  const path = new URL(release).pathname;
  const prefix =
    path.endsWith(`/${version}`) || path.endsWith(`/machine-${version}`)
      ? release.slice(0, -version.length)
      : "";

  return String.raw`#!/usr/bin/env bash
set +ax
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
unset code
origin='${installerUrl(origin, true)}'
release='${release}'
prefix='${prefix}'
version='${version}'
name=shiguang-machine
service=$name.service
watch=$name-maintenance
browser=no desktop=no
marker=''
mode=dedicated
action=install
code=''
confirm_root=no
replace=no
paired=no
tmp='' bin_stage='' unit_stage='' rollback_stage=''
rollback_had_install=no
rollback=no

fail() { printf '%s\n' "$1" >&2; exit 1; }
progress() {
  [[ -n $code && $paired == no ]] || return 0
  printf '{"pairing_code":"%s","stage":"%s"}' "$code" "$1" |
    curl -qfs --max-time 5 -H 'Content-Type: application/json' --data-binary @- \
      -o /dev/null -- "$origin/api/machine/progress" || :
}
ctl() {
  if [[ $mode == current ]]; then set -- --user "$@"; fi
  systemctl --no-pager --no-ask-password "$@"
}
as_service() {
  if [[ $mode == dedicated ]]; then
    runuser -u "$name" -- env -i PATH="$PATH" HOME="$workspace" "$@" 9<&-
  else
    "$@"
  fi
}
backup_installation() {
  rollback_units=()
  rollback_stage=$(mktemp -d "$tmp/rollback.XXXXXXXXXX")
  : >"$rollback_stage/present"
  local i path label
  for i in "${"${!rollback_paths[@]}"}"; do
    path=${"${rollback_paths[$i]}"}
    label=${"${rollback_labels[$i]}"}
    if [[ -e $path ]]; then
      cp -p -- "$path" "$rollback_stage/$label"
      printf '%s\n' "$label" >>"$rollback_stage/present"
    fi
  done
  rollback_had_install=no
  if [[ -e $bin || -e $unit ]]; then rollback_had_install=yes; fi
}
restore_installation() {
  local i path label
  for i in "${"${!rollback_paths[@]}"}"; do
    path=${"${rollback_paths[$i]}"}
    label=${"${rollback_labels[$i]}"}
    if grep -Fxq "$label" "$rollback_stage/present"; then
      cp -p -- "$rollback_stage/$label" "$path"
    else
      rm -f -- "$path"
    fi
  done
}
cleanup() {
  local result=$?
  set +e
  if [[ $rollback == yes ]]; then
    printf '%s\n' 'Activation failed; restoring the previous release.' >&2
    if [[ $rollback_had_install == yes ]]; then
      ctl stop "$service" || :
    else
      local activated
      for activated in "${"${rollback_units[@]}"}"; do
        ctl stop "$activated" || :
        ctl disable "$activated" || :
      done
    fi
    restore_installation && ctl daemon-reload &&
      { [[ $rollback_had_install != yes ]] || ctl start "$service"; } || {
        printf 'Manual recovery required: %s %s\n' "$bin_stage" "$unit_stage" >&2
        bin_stage='' unit_stage=''
      }
  fi
  if (( result != 0 )); then
    progress failed
    if [[ $paired == yes ]]; then printf '%s\n' 'Credentials retained. Retry with --action repair, without a code.' >&2; fi
  fi
  for dir in "$tmp" "$bin_stage" "$unit_stage"; do
    if [[ -n $dir ]]; then rm -rf -- "$dir"; fi
  done
  if [[ -n $marker ]]; then rm -f -- "$marker"; fi
  exit "$result"
}

# These directories and the service definition must never be writable by the dedicated user.
owned_dir() {
  local path=$1 owner=$2
  [[ ! -L $path && -d $path && $(stat -c %u "$path") == "$owner" && $(stat -c %a "$path") =~ [0145][0145]$ ]] ||
    fail "Unsafe directory: $path"
}
private_dir() {
  if [[ ! -e $1 && ! -L $1 ]]; then install -d -m 0700 -o "$uid" -g "$gid" "$1"; fi
  owned_dir "$1" "$uid"
  chmod 0700 "$1"
}

layout() {
  if [[ $mode == current ]]; then
    (( EUID != 0 )) || fail 'Use a non-root login for --user current.'
    [[ $HOME =~ ^/[A-Za-z0-9._/-]+$ && $(realpath -e "$HOME") == "$HOME" ]] || fail 'Unsafe home directory.'
    owned_dir "$HOME" "$EUID"
    bin_dir=$HOME/.local/bin
    unit_dir=$HOME/.config/systemd/user
    data=$HOME/.local/share/$name
    target=default.target
    account=$(id -un)
  else
    (( EUID == 0 )) || fail 'Run the system installer explicitly as root, or select --user current.'
    bin_dir=/usr/local/bin
    unit_dir=/etc/systemd/system
    data=/var/lib/$name
    target=multi-user.target
    account=$name
    if [[ $mode == root ]]; then account=root; fi
  fi
  bin=$bin_dir/$name
  unit=$unit_dir/$service
  state=$data/state
  workspace=$data/workspace
  credentials=$state/credentials.json
  requests=$data/maintenance
  helper=$data/maintenance.sh
  features=$data/features.env
  ctl show-environment >/dev/null || fail 'A running systemd manager is required.'
  for dir in "$bin_dir" "$unit_dir" "$data"; do
    [[ $(realpath -m "$dir") == "$dir" ]] || fail "Unexpected symlink: $dir"
    if [[ $action == install && ! -e $dir ]]; then
      if [[ $mode != current && $dir != "$data" ]]; then
        install -d -m 0755 "$dir"
      else
        mkdir -p -- "$dir"
      fi
    fi
    owned_dir "$dir" "$EUID"
  done
  exec 9<"$data"
  flock -n 9 || fail 'Another installation is in progress.'
  for file in "$unit" "$bin" "$data/identity" "$unit_dir/$watch.path" "$unit_dir/$watch.service" "$helper" "$features"; do
    [[ ! -L $file && ( ! -e $file || ( -f $file && -O $file && $(stat -c %a "$file") =~ ^[0-7][0145][0145]$ ) ) ]] ||
      fail "Unsafe installation file: $file"
  done
  rollback_paths=("$bin" "$unit" "$helper" "$unit_dir/$watch.path" "$unit_dir/$watch.service" "$features")
  rollback_labels=(bin unit helper path maintain features)
  if [[ -f $data/identity ]]; then
    [[ $(<"$data/identity") == "$mode" ]] || fail 'The existing installation uses a different account.'
  else
    [[ $action == install && ! -e $unit && ! -e $bin && ! -e $state && ! -e $workspace &&
       ! -e $unit_dir/$watch.path && ! -e $unit_dir/$watch.service && ! -e $helper && ! -e $requests ]] ||
      fail 'Refusing to take over an unmanaged installation.'
  fi
}

download() {
  # Do not follow redirects supplied by a mirror. GitHub releases use one
  # redirect to the signed asset CDN; never pass a response URL to a shell.
  local response url=$release/$1
  local -a options=(-qfsSg --proto '=https' --proto-redir '=https' --connect-timeout 15
    --max-time 180 --max-filesize "$2" -w '%{http_code} %{redirect_url}' -o "$tmp/$1")
  response=$(curl "${"${options[@]}"}" -- "$url")
  if [[ $url == https://github.com/* && $response == '302 https://release-assets.githubusercontent.com/'* ]]; then
    response=$(curl "${"${options[@]}"}" -- "${"${response#302 }"}")
  fi
  [[ $response == '200 ' ]] || fail 'Unexpected release redirect or status.'
}
verify_release() {
  local asset modulus expected actual
  case $(uname -m) in
    x86_64|amd64) asset=$name-linux-amd64 ;;
    aarch64|arm64) asset=$name-linux-arm64 ;;
    *) fail 'Unsupported CPU architecture.' ;;
  esac
  tmp=$(mktemp -d /tmp/shiguang-machine.XXXXXXXXXX)
  cat >"$tmp/key" <<'PUBLIC_KEY'
${key}
PUBLIC_KEY
  modulus=$(openssl rsa -pubin -in "$tmp/key" -modulus -noout) || fail 'Invalid RSA public key.'
  progress downloading
  download SHA256SUMS 1048576
  download SHA256SUMS.sig 16384
  download "$asset" 268435456
  progress verifying
  # OpenSSL dgst may ignore bytes following a valid signature.
  [[ $(stat -c %s "$tmp/SHA256SUMS.sig") == $(( (${"${#modulus}"} - 8) / 2 )) ]] &&
    openssl dgst -sha256 -verify "$tmp/key" -signature "$tmp/SHA256SUMS.sig" "$tmp/SHA256SUMS" >/dev/null ||
    fail 'Invalid release signature.'
  # Never feed paths from the manifest to sha256sum -c.
  expected=$(awk -v asset="$asset" '
    { hash=substr($0,1,64); file=substr($0,67) }
    length(hash)!=64 || hash~/[^0-9a-fA-F]/ || substr($0,65,2)!~/^ [ *]$/ ||
      file!~/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/ || seen[file]++ { exit 1 }
    file==asset { print tolower(hash) }
    END { if (seen[asset]!=1) exit 1 }
  ' "$tmp/SHA256SUMS") || fail 'Invalid or ambiguous checksum manifest.'
  actual=$(sha256sum "$tmp/$asset")
  [[ $actual == "$expected  $tmp/$asset" ]] || fail 'Release checksum mismatch.'
  local elf_magic elf_arch expected_arch
  elf_magic=$(od -An -tx1 -N4 -- "$tmp/$asset" | tr -s ' ' | sed 's/^ //; s/ $//')
  if [[ $elf_magic == '7f 45 4c 46' ]]; then
    case $asset in
      *-amd64) expected_arch='02 01 3e 00' ;;
      *-arm64) expected_arch='02 01 b7 00' ;;
    esac
    elf_arch=$(
      printf '%s %s\n' \
        "$(od -An -tx1 -j4 -N2 -- "$tmp/$asset")" \
        "$(od -An -tx1 -j18 -N2 -- "$tmp/$asset")" |
        tr -s '[:space:]' ' ' | sed 's/^ //; s/ $//'
    )
    [[ $elf_arch == "$expected_arch" ]] || fail 'Release binary architecture mismatch.'
  fi
  bin_stage=$(mktemp -d "$bin_dir/.$name.XXXXXXXXXX")
  install -m 0755 "$tmp/$asset" "$bin_stage/new"
  chmod 0711 "$bin_stage"
}

check_account() {
  if [[ $mode == dedicated ]]; then
    [[ $(getent passwd "$name" | cut -d: -f6,7) == "$workspace:$(command -v nologin)" ]] || fail 'Unexpected dedicated account.'
  fi
  uid=$(id -u "$account")
  gid=$(id -g "$account")
  if [[ $mode != root ]]; then (( uid != 0 && gid != 0 )) || fail 'Refusing a root service account.'; fi
}

prepare_account() {
  if [[ ! -f $data/identity ]]; then
    if [[ $mode == dedicated ]] && id -u "$name" >/dev/null 2>&1; then fail 'Refusing to reuse an unmanaged account.'; fi
    printf '%s\n' "$mode" >"$data/identity"
  fi
  if [[ $mode == dedicated ]]; then
    if ! id -u "$name" >/dev/null 2>&1; then
      useradd --system --user-group --no-create-home --home-dir "$workspace" --shell "$(command -v nologin)" "$name"
    fi
    chmod 0711 "$data"
  fi
  check_account
  private_dir "$state"
  private_dir "$workspace"
  private_dir "$requests"
  if [[ $mode != root ]]; then private_dir "$data/visual"; fi
  [[ ! -L $credentials && ( ! -e $credentials || -f $credentials ) ]] || fail 'Unsafe credential path.'
  check_version
}

check_version() {
  local reported
  reported=$(as_service "$bin_stage/new" version) || fail 'Cannot run the verified Machine executable as the service account.'
  [[ $reported == "$version" ]] || fail 'Unexpected Machine version.'
}

write_unit() {
  unit_stage=$(mktemp -d "$unit_dir/.$name.XXXXXXXXXX")
  {
    printf '[Unit]\nDescription=ShiGuang Machine\nAfter=network-online.target\n\n[Service]\nType=exec\n'
    if [[ $mode != current ]]; then printf 'User=%s\nPrivateTmp=true\n' "$account"; fi
    if [[ $mode == dedicated ]]; then
      printf 'ProtectHome=true\nProtectSystem=strict\nReadWritePaths=%s %s %s\n' "$workspace" "$requests" "$data/visual"
    fi
    if [[ $mode != root ]]; then
      printf 'Environment=SHIGUANG_VISUAL_DIR=%s/visual\nEnvironmentFile=-%s\n' "$data" "$features"
    fi
    cat <<UNIT
Environment=SHIGUANG_MAINTENANCE_DIR=$requests
Environment=SHIGUANG_RELEASE_PREFIX=${"${prefix//%/%%}"}
WorkingDirectory=$workspace
ExecStart=$bin run --state-dir $state --workspace $workspace
NoNewPrivileges=true
UMask=0077
Restart=on-failure
RestartSec=5

[Install]
WantedBy=$target
UNIT
  } >"$unit_stage/new"
  chmod 0644 "$unit_stage/new"
}

check_features() {
  if [[ $browser == no && $desktop == no ]]; then return; fi
  [[ $mode != root && $action == install ]] || fail 'Visual features require a non-root service installation.'
  if [[ $browser == yes ]]; then
    [[ -x /usr/bin/chromium || -x /usr/bin/chromium-browser || -x /usr/bin/google-chrome ]] ||
      fail 'Install native Chromium or Google Chrome with your local package manager first.'
  fi
  if [[ $desktop == yes ]]; then
    [[ -x /usr/bin/Xvfb && -x /usr/bin/xfce4-session && -x /usr/bin/dbus-run-session ]] ||
      fail 'Install Xvfb, xfce4-session and dbus-run-session with your local package manager first.'
  fi
}

# Keep the original installer verifier, including its public key, on the host.
# No installer, environment file, command line or script is fetched at runtime.
write_maintenance() {
  {
    printf '%s\n' 'set -euo pipefail' 'umask 077' 'export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C'
    declare -p mode name account origin prefix data state workspace credentials bin bin_dir unit unit_dir service watch requests helper
    declare -f fail progress ctl as_service backup_installation restore_installation cleanup owned_dir check_account download verify_release check_version uninstall maintain
    declare -p rollback_paths rollback_labels
    printf '%s\n' 'code= paired=no tmp= bin_stage= unit_stage= rollback_stage= rollback_had_install=no rollback=no marker=' 'maintain'
  } >"$tmp/helper"
  install -m 0600 "$tmp/helper" "$helper"
  cat >"$unit_stage/path" <<UNIT
[Path]
PathExists=$requests/update
PathExists=$requests/uninstall

[Install]
WantedBy=$target
UNIT
  cat >"$unit_stage/maintain" <<UNIT
[Service]
Type=oneshot
ExecStart=/bin/bash --noprofile --norc $helper
NoNewPrivileges=true
PrivateTmp=true
UMask=0077
UNIT
  install -m 0644 "$unit_stage/path" "$unit_dir/$watch.path"
  install -m 0644 "$unit_stage/maintain" "$unit_dir/$watch.service"
}

uninstall() {
  check_account
  owned_dir "$state" "$uid"
  if [[ -f $unit_dir/$watch.path ]]; then ctl disable --now "$watch.path"; fi
  if [[ -f $unit ]]; then ctl disable --now "$service"; fi
  as_service rm -f -- "$credentials"
  if [[ -d $requests && ! -L $requests ]]; then
    as_service rm -f -- "$requests/update" "$requests/uninstall" "$requests/disabled"
  fi
  rm -f -- "$unit" "$bin" "$helper" "$unit_dir/$watch.path" "$unit_dir/$watch.service"
  ctl daemon-reload
  printf 'Removed local service, binary and credentials. Workspace retained at %s. Unlink the device separately on the device page.\n' "$workspace"
}

maintain() {
  exec 9<"$data"
  flock 9
  check_account
  owned_dir "$requests" "$uid"
  trap cleanup EXIT
  trap 'exit 1' HUP INT TERM
  # Leave the marker present throughout verification and rollback. The daemon
  # rejects new work until cleanup and has time to send the acceptance frame.
  for marker in "$requests/update" "$requests/uninstall"; do
    [[ -e $marker || -L $marker ]] || continue
    [[ ! -L $marker && -f $marker ]] || fail 'Invalid maintenance request.'
    sleep 2
    if [[ $marker == "$requests/uninstall" ]]; then uninstall; return; fi
    version=$(as_service "$bin" next-release "$origin" "$prefix") || fail 'No newer release available.'
    [[ -n $prefix && $version =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail 'Invalid release version.'
    release=$prefix$version
    verify_release
    check_version
    backup_installation
    rollback=yes
    mv -fT "$bin_stage/new" "$bin"
    ctl restart "$service"
    sleep 2
    ctl is-active --quiet "$service" || fail 'Machine service is not running.'
    rollback=no
    return
  done
  marker=''
}

pair() {
  set -- pair --origin "$origin" --state-dir "$state"
  if [[ $replace == yes ]]; then
    set -- "$@" --replace
  elif [[ -f $credentials ]]; then
    if [[ -n $code ]]; then printf '%s\n' 'Existing credentials retained; new code not used. Use --replace to re-pair.' >&2; fi
    code=''
  fi
  printf '%s\n' "$code" | as_service "$bin_stage/new" "$@" || fail 'Machine pairing failed.'
  [[ ! -L $credentials && -f $credentials && $(stat -c %u:%a "$credentials") == "$uid:600" ]] || fail 'Invalid credential permissions.'
  paired=yes
  code=''
}

activate() {
  local change=no
  if ! cmp -s "$bin_stage/new" "$bin" || ! cmp -s "$unit_stage/new" "$unit" ||
      [[ $(stat -c %a "$bin") != 755 || $(stat -c %a "$unit") != 644 ]]; then change=yes; fi
  local flags=()
  if [[ $browser == yes ]] && ! grep -qx 'SHIGUANG_BROWSER=1' "$features" 2>/dev/null; then flags+=(SHIGUANG_BROWSER=1); fi
  if [[ $desktop == yes ]] && ! grep -qx 'SHIGUANG_DESKTOP=1' "$features" 2>/dev/null; then flags+=(SHIGUANG_DESKTOP=1); fi
  if [[ ( $change == yes || ${"${#flags[@]}"} != 0 ) && ( -f $unit || -f $bin ) ]]; then
    case $(ctl show -p ActiveState --value "$service") in
      inactive|failed) ;;
      *) fail 'Wait for idle and use --action stop before changing the running installation.' ;;
    esac
  fi
  backup_installation
  rollback=yes
  pair
  if (( ${"${#flags[@]}"} )); then printf '\n%s\n' "${"${flags[@]}"}" >>"$features"; fi
  write_maintenance
  if [[ $change == yes ]]; then
    mv -fT "$bin_stage/new" "$bin"
    mv -fT "$unit_stage/new" "$unit"
  fi
  ctl daemon-reload
  # Record each attempt before enable, which can leave links behind even on failure.
  rollback_units+=("$watch.path")
  ctl enable --now "$watch.path"
  rollback_units+=("$service")
  ctl enable "$service"
  # Explicit replacement revokes the previous token; only then restart to reload it.
  if [[ $replace == yes ]]; then ctl restart "$service"; else ctl start "$service"; fi
  sleep 2
  ctl is-active --quiet "$service" || fail 'Machine service is not running.'
  rollback=no
  printf '%s\n' 'Service running. Check the device page for connection status.'
  if [[ $mode == current ]] && [[ $(loginctl show-user "$EUID" -p Linger --value) != yes ]]; then
    printf '%s\n' 'Enable lingering with loginctl enable-linger to start the user service at boot.' >&2
  fi
}

main() {
  while (( $# )); do
    case $1 in
      --code) code=$2; shift ;;
      --user) mode=$2; shift ;;
      --confirm-root) confirm_root=yes ;;
      --replace) replace=yes ;;
      --browser) browser=yes ;;
      --desktop) desktop=yes ;;
      --action) action=$2; shift ;;
      *) fail 'Unknown installation option.' ;;
    esac
    shift
  done
  case $mode:$confirm_root in
    dedicated:no|current:no|root:yes) ;;
    *) fail 'Choose dedicated, current, or explicitly --user root --confirm-root.' ;;
  esac
  [[ -z $code || $code =~ ^[A-Za-z0-9_-]{24,128}$ ]] || fail 'Invalid pairing code.'
  if [[ $action != install && ( -n $code || $replace == yes ) ]]; then fail 'Pairing options require install.'; fi
  trap cleanup EXIT
  trap 'exit 1' HUP INT TERM
  progress checking
  [[ $(uname -s) == Linux ]] || fail 'Linux required.'
  check_features
  layout
  case $action in
    start|stop|restart|status) ctl "$action" "$service"; return ;;
    doctor)
      check_account
      as_service "$bin" doctor --state-dir "$state" --workspace "$workspace"
      return ;;
    uninstall) uninstall; return ;;
    install|repair|update) ;;
    *) fail 'Invalid maintenance action.' ;;
  esac
  [[ -f $credentials || -n $code ]] || fail 'Pairing code required.'
  [[ $replace == no || -n $code ]] || fail 'Replacement requires a new code.'
  verify_release
  prepare_account
  write_unit
  activate
}
main "$@" </dev/null
`;
}
