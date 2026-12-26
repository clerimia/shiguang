package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestSessionMaintenanceGate(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SHIGUANG_MAINTENANCE_DIR", dir)
	m := machineSession{maintenance: true}
	m.work.RLock()
	if !errors.Is(m.maintain("uninstall"), busy) {
		t.Fatal("uninstall during RPC")
	}
	m.work.RUnlock()
	if _, err := os.Stat(filepath.Join(dir, "uninstall")); !os.IsNotExist(err) {
		t.Fatal("busy was not side-effect free")
	}
	features := []string{"maintenance", "exec"}
	call := func(action string) object {
		return m.handle(t.Context(), request{ID: "id", Method: "maintenance", Params: []byte(`{"action":"` + action + `"}`)}, features)
	}
	if call("unexpected")["ok"] != false {
		t.Fatal("accepted unknown operation")
	}
	if call("disable_updates")["ok"] != true || updatesEnabled() {
		t.Fatal("disable")
	}
	if call("enable_updates")["ok"] != true || !updatesEnabled() {
		t.Fatal("enable")
	}
	if call("update")["ok"] != true || !maintenancePending() {
		t.Fatal("missing update request")
	}
	if call("uninstall")["ok"] != false {
		t.Fatal("concurrent maintenance")
	}
	blocked := m.handle(t.Context(), request{ID: "id", Method: "exec", Params: []byte(`{"command":"true"}`)}, features)
	if blocked["ok"] != false || blocked["error"].(rpcError).Code != "EXEC_FAILED" {
		t.Fatal("RPC should be blocked while maintenance is pending")
	}
}
