package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestSessionMaintenanceGate(t *testing.T) {
	dir := setMaintenanceDir(t)
	m := machineSession{maintenance: true, device: &visualDevice{}}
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

func TestAutomaticUpdateRechecksPreferenceUnderLock(t *testing.T) {
	dir := setMaintenanceDir(t)
	m := machineSession{maintenance: true, device: &visualDevice{}}
	if !updatesEnabled() {
		t.Fatal("expected an enabled probe")
	}
	// The user's disable RPC wins between the remote probe and publication.
	if err := m.maintain("disable_updates"); err != nil {
		t.Fatal(err)
	}
	m.work.RLock()
	err := m.maintainAutomatic()
	m.work.RUnlock()
	if !errors.Is(err, busy) {
		t.Fatal("automatic update must acquire the write lock before rechecking", err)
	}
	if err := m.maintainAutomatic(); err != nil || maintenancePending() {
		t.Fatal("disabled update left a marker", err)
	}
	if err := m.maintain("enable_updates"); err != nil {
		t.Fatal(err)
	}
	m.device.mu.Lock()
	err = m.maintainAutomatic()
	m.device.mu.Unlock()
	if !errors.Is(err, busy) || maintenancePending() {
		t.Fatal("automatic update ignored device activity", err)
	}
	if err := m.maintainAutomatic(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "update")); err != nil {
		t.Fatal("missing automatic update marker", err)
	}
	if !errors.Is(m.maintain("disable_updates"), busy) || !updatesEnabled() {
		t.Fatal("a late disable must not report success after publication")
	}
}
