#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C

dir=''
version=''
public_key_file=''
tmp=''

fail() { printf '%s\n' "$1" >&2; exit 1; }
cleanup() {
  if [[ -n $tmp && -d $tmp ]]; then rm -rf -- "$tmp"; fi
}
trap cleanup EXIT

while (( $# )); do
  case $1 in
    --dir) [[ $# -ge 2 ]] || fail '--dir requires a value.'; dir=$2; shift 2 ;;
    --version) [[ $# -ge 2 ]] || fail '--version requires a value.'; version=$2; shift 2 ;;
    --public-key-file) [[ $# -ge 2 ]] || fail '--public-key-file requires a value.'; public_key_file=$2; shift 2 ;;
    *) fail "Unknown option: $1" ;;
  esac
done

[[ -n $dir && -n $version ]] || fail 'Usage: verify-go-release.sh --dir DIR --version vX.Y.Z [--public-key-file FILE]'
[[ $version =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || fail "Invalid canonical release version: $version"
[[ -d $dir ]] || fail "Release directory not found: $dir"

tmp=$(mktemp -d)
if [[ -z $public_key_file ]]; then
  public_key=${MACHINE_RELEASE_PUBLIC_KEY:-${PUBLIC_KEY:-}}
  [[ -n $public_key ]] || fail 'Missing release public key.'
  public_key=${public_key//\\n/$'\n'}
  public_key_file=$tmp/release.pub
  printf '%s\n' "$public_key" > "$public_key_file"
fi
[[ -f $public_key_file && ! -L $public_key_file ]] || fail "Invalid public key file: $public_key_file"

for required in SHA256SUMS SHA256SUMS.sig shiguang-machine-linux-amd64 shiguang-machine-linux-arm64; do
  [[ -f $dir/$required && ! -L $dir/$required ]] || fail "Missing release artifact: $required"
done

modulus=$(openssl rsa -pubin -in "$public_key_file" -modulus -noout 2>/dev/null | tr -d '\r') || fail 'Invalid RSA public key.'
sig_size=$(wc -c < "$dir/SHA256SUMS.sig" | tr -d '[:space:]')
expected_sig_size=$(( (${#modulus} - 8) / 2 ))
[[ $sig_size == "$expected_sig_size" ]] || fail 'Invalid release signature.'
openssl dgst -sha256 -verify "$public_key_file" -signature "$dir/SHA256SUMS.sig" "$dir/SHA256SUMS" >/dev/null 2>&1 || fail 'Invalid release signature.'

awk '
  { sub(/\r$/, ""); hash=substr($0,1,64); file=substr($0,67) }
  length(hash)!=64 || hash~/[^0-9a-fA-F]/ || substr($0,65,2)!~/^ [ *]$/ ||
    (file!="shiguang-machine-linux-amd64" && file!="shiguang-machine-linux-arm64") || seen[file]++ { exit 1 }
  END { if (seen["shiguang-machine-linux-amd64"]!=1 || seen["shiguang-machine-linux-arm64"]!=1) exit 1 }
' "$dir/SHA256SUMS" || fail 'Invalid or incomplete SHA256SUMS manifest.'

verify_asset() {
  local arch=$1 expected_elf=$2
  local asset="shiguang-machine-linux-$arch"
  local expected actual elf_hdr
  expected=$(awk -v asset="$asset" '{ sub(/\r$/, ""); if (substr($0,67)==asset) print tolower(substr($0,1,64)) }' "$dir/SHA256SUMS")
  actual=$(sha256sum < "$dir/$asset" | awk '{print tolower($1)}')
  [[ -n $expected && $actual == "$expected" ]] || fail "Release checksum mismatch for $asset."
  elf_hdr=$(
    printf '%s %s %s\n' \
      "$(od -An -tx1 -N4 -- "$dir/$asset")" \
      "$(od -An -tx1 -j4 -N2 -- "$dir/$asset")" \
      "$(od -An -tx1 -j18 -N2 -- "$dir/$asset")" |
      tr -s '[:space:]' ' ' | sed 's/^ //; s/ $//'
  )
  [[ $elf_hdr == "7f 45 4c 46 02 01 $expected_elf" ]] || fail "Release binary architecture mismatch for $asset."
  printf '%s' "$actual"
}

amd64_sha=$(verify_asset amd64 '3e 00')
arm64_sha=$(verify_asset arm64 'b7 00')

if [[ $(uname -s) == Linux ]]; then
  host_asset=''
  case $(uname -m) in
    x86_64|amd64) host_asset=shiguang-machine-linux-amd64 ;;
    aarch64|arm64) host_asset=shiguang-machine-linux-arm64 ;;
  esac
  if [[ -n $host_asset ]]; then
    # Only execute binaries whose size > 64 bytes (skipping minimal ELF test headers).
    asset_size=$(wc -c < "$dir/$host_asset" | tr -d '[:space:]')
    if (( asset_size > 1024 )); then
      cp -- "$dir/$host_asset" "$tmp/bin"
      chmod 0700 "$tmp/bin"
      reported=$("$tmp/bin" version) || fail "Failed executing $host_asset version."
      [[ $reported == "$version" ]] || fail "Version mismatch: got $reported, want $version."
    fi
  fi
fi

printf '{"version":"%s","signature_verified":true,"assets":{"shiguang-machine-linux-amd64":{"arch":"amd64","sha256":"%s"},"shiguang-machine-linux-arm64":{"arch":"arm64","sha256":"%s"}}}\n' \
  "$version" "$amd64_sha" "$arm64_sha"
