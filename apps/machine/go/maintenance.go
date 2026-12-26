package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"
)

// Only the installed service receives this private directory. The path unit
// observes two fixed names; no arguments or file contents cross to the helper.
func maintenanceDir() (*os.Root, error) {
	dir := os.Getenv("SHIGUANG_MAINTENANCE_DIR")
	if dir == "" {
		return nil, os.ErrNotExist
	}
	return openState(dir)
}

func maintenanceAvailable() bool {
	dir, err := maintenanceDir()
	if err != nil {
		return false
	}
	dir.Close()
	return true
}

func pending(dir *os.Root) bool {
	for _, name := range []string{"update", "uninstall"} {
		if _, err := dir.Lstat(name); !errors.Is(err, os.ErrNotExist) {
			return true
		}
	}
	return false
}

func maintenancePending() bool {
	dir, err := maintenanceDir()
	if err != nil {
		return false
	}
	defer dir.Close()
	return pending(dir)
}

func updatesEnabled() bool {
	dir, err := maintenanceDir()
	if err != nil {
		return false
	}
	defer dir.Close()
	_, err = dir.Lstat("disabled")
	return errors.Is(err, os.ErrNotExist)
}

func requestMaintenance(action string) error {
	dir, err := maintenanceDir()
	if err != nil {
		return errors.New("maintenance unavailable")
	}
	defer dir.Close()
	if pending(dir) {
		return errors.New("maintenance already pending")
	}
	switch action {
	case "enable_updates":
		if err := dir.Remove("disabled"); !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	case "disable_updates":
		action = "disabled"
	case "update", "uninstall":
	default:
		return badRequest
	}
	f, err := dir.OpenFile(action, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		if action == "disabled" && errors.Is(err, os.ErrExist) {
			return nil
		}
		return err
	}
	return f.Close()
}

// Match the release workflow's canonical vX.Y.Z, not floating tags or
// lexicographic order. A development build cannot opt itself into updates.
func releaseNumber(s string) ([]uint32, bool) {
	n := make([]uint32, 3)
	const format = "v%d.%d.%d"
	_, err := fmt.Sscanf(s, format, &n[0], &n[1], &n[2])
	return n, err == nil && fmt.Sprintf(format, n[0], n[1], n[2]) == s
}

// Both the idle probe and the installed helper check the instance independently.
// Only a version crosses back to Bash; the mirror prefix is fixed at install.
func nextRelease(ctx context.Context, origin, prefix string) string {
	current, ok := releaseNumber(version)
	origin, err := normalizeOrigin(origin)
	if !ok || err != nil || !strings.HasPrefix(prefix, "https://") {
		return ""
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, origin+"/api/machine/release", nil)
	if err != nil {
		return ""
	}
	resp, err := directClient.Do(req)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return ""
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4097))
	var release map[string]string
	if err != nil || len(body) > 4096 || json.Unmarshal(body, &release) != nil || len(release) != 2 {
		return ""
	}
	v := release["version"]
	candidate, ok := releaseNumber(v)
	if !ok || slices.Compare(candidate, current) <= 0 || strings.TrimSuffix(release["baseUrl"], "/") != prefix+v {
		return ""
	}
	return v
}

func checkUpdate(ctx context.Context, origin string) bool {
	return updatesEnabled() && !maintenancePending() && nextRelease(ctx, origin, os.Getenv("SHIGUANG_RELEASE_PREFIX")) != "" && updatesEnabled()
}
