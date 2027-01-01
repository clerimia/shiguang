#!/usr/bin/env bash
set -euo pipefail

cd apps/machine/go
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
export GOOS=linux
go mod verify
go vet ./...
go test -race ./...
for arch in amd64 arm64; do
  CGO_ENABLED=0 GOARCH="$arch" go build -trimpath -o "$out/shiguang-machine-linux-$arch" .
  test -s "$out/shiguang-machine-linux-$arch"
done
