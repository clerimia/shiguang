import { describe, expect, it } from "vitest";
import { buildLinuxInstaller, resolveMachineRelease } from "../src/services/machine-installer";

const config = {
  origin: "https://home.example",
  baseUrl: "https://mirror.example/releases/v1/",
  publicKey: "-----BEGIN PUBLIC KEY-----\nQUJD\n-----END PUBLIC KEY-----\n",
  version: "v1",
};

describe("Linux Machine installer", () => {
  it.each([
    { MACHINE_RELEASE_VERSION: "latest", MACHINE_RELEASE_PUBLIC_KEY: config.publicKey },
    { MACHINE_RELEASE_VERSION: "v01.0.0", MACHINE_RELEASE_PUBLIC_KEY: config.publicKey },
    { MACHINE_RELEASE_VERSION: "v1.0.0-rc1", MACHINE_RELEASE_PUBLIC_KEY: config.publicKey },
    {
      MACHINE_RELEASE_VERSION: "v1.0.0",
      MACHINE_RELEASE_PUBLIC_KEY: config.publicKey,
      MACHINE_RELEASE_BASE_URL: "https://mirror.example/releases/latest",
    },
    {
      MACHINE_RELEASE_VERSION: "v1.0.0",
      MACHINE_RELEASE_PUBLIC_KEY: config.publicKey,
      MACHINE_RELEASE_BASE_URL: "http://mirror.example/releases/v1.0.0",
    },
    { MACHINE_RELEASE_VERSION: "v1.0.0", MACHINE_RELEASE_PUBLIC_KEY: "not-a-pem" },
  ])("rejects untrusted or non-canonical release env %j", (env) => {
    expect(resolveMachineRelease(env)).toEqual({
      available: false,
      installShPath: "/api/machine/install.sh",
    });
  });
  it.each([
    { origin: "http://home.example" },
    { origin: "http://localhost.example" },
    { origin: "https://home.example/path" },
    { origin: "https://user@home.example" },
    { origin: "https://home.example/?cmd=x" },
    { baseUrl: "http://mirror.example/v1" },
    { baseUrl: "https://mirror.example/latest" },
    { baseUrl: "https://mirror.example/'$(id)'" },
    { version: "latest" },
    { version: "v1\nexit 0" },
    { publicKey: "" },
    { publicKey: config.publicKey + "PUBLIC_KEY\nexit 0" },
  ])("rejects untrusted configuration %j", (input) => {
    expect(() => buildLinuxInstaller({ ...config, ...input })).toThrow();
  });

  it.each(["http://localhost:8787", "http://127.0.0.1", "http://[::1]:8787"])(
    "allows development at %s without weakening release transport",
    (origin) => {
      const script = buildLinuxInstaller({ ...config, origin });
      expect(script).toContain(`origin='${origin}'`);
      expect(script).toContain("release='https://mirror.example/releases/v1'");
      expect(script).toContain("--proto '=https' --proto-redir '=https'");
      expect(script).not.toMatch(/\bsudo\b|\beval\b/);
    },
  );

  // workerd has no host subprocesses. Run this one under Node from apps/api with:
  // pnpm exec vitest run --root ../.. apps/api/test/machine-installer.test.ts
  it.skipIf(typeof WebSocketPair !== "undefined")(
    "installs only authenticated releases in a private Linux sandbox",
    async () => {
      const { spawnSync } = await import("node:child_process");
      const { generateKeyPairSync } = await import("node:crypto");
      const { publicKey, privateKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      });
      // Never inject a configurable filesystem prefix or fake PATH in the shipped installer.
      const installer = buildLinuxInstaller({
        ...config,
        publicKey,
        version: "v1.0.0",
        baseUrl: `${config.baseUrl.slice(0, -1)}.0.0`,
      })
        .replaceAll("-x /usr/bin/", "-x $box/deps/")
        .replace("/usr/local/bin", "$box/system/bin")
        .replace("/etc/systemd/system", "$box/system/units")
        .replace("/var/lib/", "$box/system/lib/")
        .replace("/tmp/shiguang-machine.", "$box/tmp/shiguang-machine.")
        .replace("(( EUID == 0 ))", "(( mock_root == 1 ))")
        .replace("(( EUID != 0 ))", "(( mock_root == 0 ))")
        .replace('main "$@" </dev/null', 'source "$box/fakes"\nmain "$@" </dev/null');
      expect(installer).not.toMatch(/\/(?:etc\/systemd|usr\/local|var\/lib)\//);
      expect(installer).toContain('source "$box/fakes"\nmain "$@"');
      const input = String.raw`set -euo pipefail
umask 077
box=$(mktemp -d /tmp/sg-installer-test.XXXXXXXXXX)
export box
trap 'rm -rf -- "$box"' EXIT
cd "$box"
mkdir tmp mirror home
export HOME=$box/home mock_root=0 arch=x86_64
cat > key <<'KEY'
${privateKey}
KEY
cat > installer <<'SCRIPT'
${installer}
SCRIPT
bash -n installer
${sandbox}`;
      const windows = process.platform === "win32";
      const run = spawnSync(
        windows ? "wsl.exe" : "bash",
        windows ? ["-d", "ubuntu-noble", "--exec", "bash", "-s"] : ["-s"],
        { input, encoding: "utf8", timeout: 30000 },
      );
      expect(run.error).toBeUndefined();
      expect(run.status, run.stderr + run.stdout).toBe(0);
      expect(run.stdout).toContain("sandbox passed");
    },
    35000,
  );
});

const sandbox = String.raw`
cat > fakes <<'FAKES'
uname() { if [[ $1 == -m ]]; then printf '%s\n' "$arch"; else printf 'Linux\n'; fi; }
sleep() { :; }
loginctl() { printf 'yes\n'; }
systemctl() {
  printf '%s\n' "$*" >> calls
  shift 2
  if [[ $mode == current ]]; then [[ $1 == --user ]] || exit 2; shift; fi
  case $1 in
    show-environment) [[ ! -f no-systemd ]] ;;
    show) if [[ -e active ]]; then printf 'active\n'; else printf 'inactive\n'; fi ;;
    stop|disable) rm -f active ;;
    start|restart) touch active ;;
    is-active) [[ -f active && ! -e unhealthy ]] ;;
    enable|daemon-reload|status) : ;;
    *) exit 3 ;;
  esac
}
curl() {
  printf '%s\n' "$*" >> calls
  if [[ $* == *--data-binary* ]]; then
    [[ $* == *'--data-binary @-'* && $* == *'-- https://home.example/api/machine/progress' ]] || exit 4
    cat >> progress
    return 22 # progress is best effort
  fi
  while [[ $1 != -o ]]; do shift; done
  [[ $4 == https://mirror.example/releases/v[12].0.0/* ]] || exit 5
  if [[ -f redirect ]]; then printf '302 https://attacker.invalid/bad'; return; fi
  local target_name
  target_name=$(basename "$4")
  if [[ ! -f mirror/$target_name ]]; then printf '404 '; return; fi
  cp "mirror/$target_name" "$2"
  printf '200 '
}
id() {
  if [[ $* == '-u shiguang-machine' && ! -f user-created ]]; then return 1; fi
  command id "$1"
}
useradd() { printf '%s\n' "$*" > user-created; }
getent() { printf 'shiguang-machine:x:1:1::%s:%s\n' "$workspace" "$(command -v nologin)"; }
runuser() {
  [[ $1 == -u && $2 == shiguang-machine && $3 == -- ]] || exit 6
  shift 3
  printf '%s\n' "$*" >> switched
  if [[ $* == *'/new '* ]]; then
    [[ $(stat -c %a "$bin_dir") == 755 && $(stat -c %a "$bin_stage") == 711 && $(stat -c %a "$bin_stage/new") == 755 ]] || exit 8
  fi
  "$@"
}
FAKES
cat > cli <<'CLI'
#!/bin/bash
set -eu
printf '%s\n' "$*" >> executed
case $1 in
  version) if [[ -f mismatch ]]; then printf 'v9.0.0\n'; else printf 'v1.0.0\n'; fi ;;
  next-release)
    [[ $2 == https://home.example && $3 == https://mirror.example/releases/ && $# == 3 ]]
    cat next ;;
  doctor) [[ $2 == --state-dir && -f $3/credentials.json && $4 == --workspace && -d $5 ]] ;;
  pair)
    [[ $2 == --origin && $3 == https://home.example && $4 == --state-dir ]]
    read -r code
    if [[ -e $5/credentials.json && $# == 5 ]]; then [[ -z $code ]]; exit; fi
    [[ $# == 5 || $6 == --replace ]]
    [[ $code == pair_123456789012345678901234 ]]
    [[ ! -f reject ]]
    printf 'private\n' > "$5/credentials.json"
    printf 'redeemed\n' >> redemptions ;;
  *) exit 7 ;;
esac
CLI
asset=shiguang-machine-linux-amd64
sign() {
  openssl dgst -sha256 -sign key -out mirror/SHA256SUMS.sig mirror/SHA256SUMS
}
release() {
  cp cli "mirror/$asset"
  (cd mirror && sha256sum "$asset" > SHA256SUMS)
  sign
}
run() {
  bash -s -- "$@" <installer >out 2>&1 || { cat out >&2; return 1; }
}
reject() {
  if bash -s -- "$@" <installer >out 2>&1; then printf 'Unexpected installer success\n' >&2; exit 1; fi
}
maintenance() {
  # Simulate the path unit, with the same fake systemctl/curl as installation.
  bash -c 'source "$box/fakes"; source "$1"' bash "$data/maintenance.sh" >out 2>&1
}
reject_update() {
  touch "$data/maintenance/update"
  if maintenance; then printf 'Unexpected update success\n' >&2; exit 1; fi
  [[ ! -e $data/maintenance/update && -f active ]]
  cmp previous "$bin"
}
trap 'printf "sandbox failed near line %s: %s\n" "$LINENO" "$BASH_COMMAND" >&2; if [[ -f out ]]; then cat out >&2; fi' ERR
code=pair_123456789012345678901234
reject --user root --code "$code"
reject --user dedicated --code "$code"
reject --user root --confirm-root --code "$code"
reject --user current --code 'pair_$(touch injected)000000000000'
reject --user current --action 'start;touch injected'
reject --user current --code "$code" --browser
[[ $(<out) == *'local package manager'* ]]
reject --user current --code "$code" --desktop
[[ $(<out) == *'Xvfb'* ]]
mkdir deps
touch deps/{google-chrome,Xvfb,xfce4-session,dbus-run-session}
chmod +x deps/*
mock_root=1
reject --user root --confirm-root --code "$code" --browser
reject --user current --code "$code"
mock_root=0
touch no-systemd
reject --user current --code "$code"
rm no-systemd
release
printf X >>mirror/SHA256SUMS.sig
reject --user current --code "$code"
release
printf '\n' >>mirror/SHA256SUMS
reject --user current --code "$code"
release
cp mirror/SHA256SUMS original
cat original >> mirror/SHA256SUMS
sign
reject --user current --code "$code"
release
printf '\n' >>"mirror/$asset"
reject --user current --code "$code"
[[ ! -e injected && ! -e executed && ! -e active && -z $(ls -A tmp) ]]
[[ $(<progress) == *'"stage":"failed"'* ]]
release
touch mismatch
reject --user current --code "$code"
[[ $(<executed) == version ]]
rm mismatch
touch reject
reject --user current --code "$code"
[[ ! -f active && ! -f redemptions ]]
rm reject progress
unit=$HOME/.config/systemd/user/shiguang-machine.service
watch=$HOME/.config/systemd/user/shiguang-machine-maintenance
: > calls
touch unhealthy
reject --user current --code "$code"
[[ $(<out) == *'Credentials retained'* ]]
for failed_unit in shiguang-machine.service shiguang-machine-maintenance.path; do
  [[ $(<calls) == *"--user stop $failed_unit"*"--user disable $failed_unit"* ]]
done
[[ ! -e active && ! -e $unit && ! -e $watch.path && ! -e $watch.service ]]
rm unhealthy
run --user current --action repair
run --user current --action doctor
[[ $(<progress) == "{\"pairing_code\":\"$code\",\"stage\":\"checking\"}{\"pairing_code\":\"$code\",\"stage\":\"downloading\"}{\"pairing_code\":\"$code\",\"stage\":\"verifying\"}" ]]
bin=$HOME/.local/bin/shiguang-machine
data=$HOME/.local/share/shiguang-machine
[[ $(<"$unit") == *"ExecStart=$bin run --state-dir $data/state --workspace $data/workspace"* ]]
[[ $(stat -c %a "$data/state") == 700 && $(stat -c %a "$data/state/credentials.json") == 600 && $(stat -c %a "$data/workspace") == 700 ]]
[[ $(stat -c %a "$bin") == 755 && $(stat -c %a "$unit") == 644 ]]
run --user current --code "$code"
run --action repair --user current
[[ $(wc -l < redemptions) == 1 ]]
reject --user current --replace
run --user current --replace --code "$code"
[[ $(wc -l < redemptions) == 2 && $(<calls) == *'--user restart shiguang-machine.service'* ]]
[[ $(cat calls executed out "$unit") != *"$code"* ]]
touch "$data/workspace/keep"
cp "$bin" previous
printf '\n# upgrade\n' >>cli
release
reject --user current --action update
run --user current --action stop
touch unhealthy
reject --user current --action update
cmp previous "$bin"
[[ -f active ]]
rm unhealthy
run --user current --action stop
run --user current --action update
cmp cli "$bin"
cp "$bin" rollback-bin
cp "$unit" rollback-unit
cp "$data/maintenance.sh" rollback-helper
cp "$watch.path" rollback-path
cp "$watch.service" rollback-maintain
printf 'OLD_FEATURE=1\n' > "$data/features.env"
cp "$data/features.env" rollback-features
run --user current --action stop
touch unhealthy
reject --user current --code "$code" --browser
cmp rollback-bin "$bin"
cmp rollback-unit "$unit"
cmp rollback-helper "$data/maintenance.sh"
cmp rollback-path "$watch.path"
cmp rollback-maintain "$watch.service"
cmp rollback-features "$data/features.env"
[[ -f $data/state/credentials.json && -f $data/workspace/keep ]]
[[ $(<out) == *'restoring the previous release'* ]]
rm unhealthy
touch "$data/state/keep"
run --user current --action uninstall
[[ ! -e $unit && ! -e $bin && -e $data/workspace/keep && -f $data/state/keep && ! -e $data/state/credentials.json ]]
[[ $(<out) == *'Unlink the device separately'* ]]
reject --user current --action repair
run --user current --replace --code "$code"
mv "$data/state" oldstate
ln -s "$box/oldstate" "$data/state"
reject --user current --action repair
reject --user current --action uninstall
[[ -f oldstate/credentials.json ]]
mock_root=1
arch=aarch64
asset=shiguang-machine-linux-arm64
release
run --code "$code" --browser --desktop
run --action repair
unit=system/units/shiguang-machine.service
[[ $(<"$unit") == *User=shiguang-machine* && $(<"$unit") == *ProtectSystem=strict* ]]
[[ $(<switched) == *'pair --origin'* && $(<user-created) == *--system* ]]
reject --user root --confirm-root --action repair
data=$box/system/lib/shiguang-machine
bin=$box/system/bin/shiguang-machine
watch=$box/system/units/shiguang-machine-maintenance
[[ $(<"$unit") == *"EnvironmentFile=-$data/features.env"* && $(<"$unit") == *"Environment=SHIGUANG_VISUAL_DIR=$data/visual"* ]]
[[ $(<"$data/features.env") == *SHIGUANG_BROWSER=1*SHIGUANG_DESKTOP=1* && $(stat -c %a "$data/visual") == 700 ]]
[[ $(<"$unit") == *"ReadWritePaths=$data/workspace $data/maintenance $data/visual"* ]]
[[ $(<"$watch.path") == *"PathExists=$data/maintenance/update"*"PathExists=$data/maintenance/uninstall"* ]]
[[ $(<"$watch.service") == *"ExecStart=/bin/bash --noprofile --norc $data/maintenance.sh"* && $(<"$watch.service") == *NoNewPrivileges=true* && $(<"$watch.service") == *PrivateTmp=true* && $(<"$watch.service") == *UMask=0077* && $(<"$watch.service") != *EnvironmentFile* ]]
[[ $(stat -c %a "$data/maintenance.sh") == 600 && $(<"$data/maintenance.sh") != *"$code"* ]]
[[ $(<calls) == *'enable --now shiguang-machine-maintenance.path'* ]]
touch "$data/workspace/keep" "$data/maintenance/disabled"
cp "$bin" previous
printf 'v2.0.0;touch injected\n' >next
reject_update
printf 'v2.0.0\n' >next
ln -s "$data/workspace/keep" "$data/maintenance/update"
if maintenance; then exit 1; fi
[[ ! -L $data/maintenance/update && -f $data/workspace/keep ]]
touch redirect
reject_update
rm redirect
reject_update # correctly signed but not the advertised version
sed -i 's/v1\.0\.0/v2.0.0/g' cli
release
# Missing files during update must leave the running service intact.
for missing in SHA256SUMS SHA256SUMS.sig "$asset"; do
  mv "mirror/$missing" "mirror/$missing.missing"
  reject_update
  mv "mirror/$missing.missing" "mirror/$missing"
done
# Manifest omitting the host architecture binary must fail without replacing service.
(cd mirror && printf '%s  shiguang-machine-linux-amd64\n' "$(sha256sum "$asset" | awk '{print $1}')" > SHA256SUMS)
sign
reject_update
release
# Unsupported architecture or wrong-arch ELF binary must fail without replacing service.
saved_arch=$arch
arch=armv7l
reject_update
arch=$saved_arch
printf '\x7fELF\x02\x01\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x02\x00\x3e\x00' > "mirror/$asset"
truncate -s 64 "mirror/$asset"
(cd mirror && sha256sum "$asset" > SHA256SUMS)
sign
reject_update
[[ $(<out) == *'Release binary architecture mismatch'* ]]
release
mv key original-key
openssl genrsa -out key 2048 2>/dev/null
sign
reject_update # valid signature from a different key
[[ $(<out) == *'Invalid release signature'* ]]
mv original-key key
sign
touch unhealthy
reject_update
[[ $(<out) == *'restoring the previous release'* ]]
rm unhealthy
touch "$data/maintenance/update"
maintenance
cmp cli "$bin"
[[ ! -e injected && ! -e $data/maintenance/update && -e $data/maintenance/disabled && -f active ]]
[[ $(<calls) == *'https://mirror.example/releases/v2.0.0/shiguang-machine-linux-arm64'* ]]
touch "$data/maintenance/uninstall"
maintenance
grep -Fq -- "rm -f -- $data/state/credentials.json" switched
[[ ! -e $data/state/credentials.json ]]
[[ -e $data/workspace/keep && ! -e $unit && ! -e $bin && ! -e $watch.path && ! -e $watch.service && ! -e $data/maintenance.sh ]]
cp previous cli
release
mv system oldsystem
run --user root --confirm-root --code "$code"
[[ $(<"$unit") == *User=root* ]]
[[ -z $(ls -A tmp) ]]
printf 'sandbox passed\n'
`;
