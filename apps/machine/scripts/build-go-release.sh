#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
go_dir=$(cd -- "$script_dir/../go" && pwd)
version=''
out_dir=''
tmp=''

fail() { printf '%s\n' "$1" >&2; exit 1; }
cleanup() {
  if [[ -n $tmp && -d $tmp ]]; then rm -rf -- "$tmp"; fi
}
trap cleanup EXIT

while (( $# )); do
  case $1 in
    --version) [[ $# -ge 2 ]] || fail '--version requires a value.'; version=$2; shift 2 ;;
    --out-dir) [[ $# -ge 2 ]] || fail '--out-dir requires a value.'; out_dir=$2; shift 2 ;;
    --go-dir) [[ $# -ge 2 ]] || fail '--go-dir requires a value.'; go_dir=$2; shift 2 ;;
    *) fail "Unknown option: $1" ;;
  esac
done

[[ -n $version && -n $out_dir ]] || fail 'Usage: build-go-release.sh --version vX.Y.Z --out-dir DIR [--go-dir DIR]'
[[ $version =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || fail "Invalid canonical release version: $version"
[[ -d $go_dir ]] || fail "Go source directory not found: $go_dir"

mkdir -p -- "$out_dir"
out_dir=$(cd -- "$out_dir" && pwd)
tmp=$(mktemp -d)

for arch in amd64 arm64; do
  (
    cd -- "$go_dir"
    CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -ldflags "-s -w -X main.version=$version" -o "$out_dir/shiguang-machine-linux-$arch" .
  )
done

(
  cd -- "$out_dir"
  sha256sum -b shiguang-machine-linux-amd64 shiguang-machine-linux-arm64 | sed 's/ \*/  /' | tr -d '\r' > SHA256SUMS
)

signing_key=${MACHINE_SIGNING_KEY:-${SIGNING_KEY:-}}
if [[ -n $signing_key ]]; then
  signing_key=${signing_key//\\n/$'\n'}
  printf '%s\n' "$signing_key" > "$tmp/signing.key"
  chmod 0600 "$tmp/signing.key"
  openssl dgst -sha256 -sign "$tmp/signing.key" -out "$out_dir/SHA256SUMS.sig" "$out_dir/SHA256SUMS"
  rm -f -- "$tmp/signing.key"
fi
unset signing_key MACHINE_SIGNING_KEY SIGNING_KEY || true

public_key=${MACHINE_RELEASE_PUBLIC_KEY:-${PUBLIC_KEY:-}}
if [[ -n $public_key && -f $out_dir/SHA256SUMS.sig ]]; then
  public_key=${public_key//\\n/$'\n'}
  printf '%s\n' "$public_key" > "$tmp/release.pub"
  bash "$script_dir/verify-go-release.sh" --dir "$out_dir" --version "$version" --public-key-file "$tmp/release.pub"
fi
