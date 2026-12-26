package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func setMaintenanceDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SHIGUANG_MAINTENANCE_DIR", dir)
	return dir
}

func TestMaintenanceRequests(t *testing.T) {
	t.Setenv("SHIGUANG_MAINTENANCE_DIR", "")
	if maintenanceAvailable() || updatesEnabled() || requestMaintenance("update") == nil {
		t.Fatal("standalone binary has no installed maintenance handler")
	}
	dir := setMaintenanceDir(t)
	if !maintenanceAvailable() || !updatesEnabled() || maintenancePending() {
		t.Fatal("expected an idle installation with updates enabled")
	}
	for _, action := range []string{"../update", "stop", "disabled", "uninstall; echo", ""} {
		if requestMaintenance(action) == nil {
			t.Fatalf("unexpected action accepted: %q", action)
		}
	}
	for _, action := range []string{"disable_updates", "disable_updates", "enable_updates", "enable_updates"} {
		if requestMaintenance(action) != nil || updatesEnabled() != (action == "enable_updates") || maintenancePending() {
			t.Fatalf("could not apply %s", action)
		}
	}
	for _, action := range []string{"update", "uninstall"} {
		if requestMaintenance(action) != nil || !maintenancePending() || requestMaintenance("uninstall") == nil {
			t.Fatalf("expected a single pending %s", action)
		}
		path := filepath.Join(dir, action)
		if info, err := os.Lstat(path); err != nil || info.Size() != 0 || info.Mode() != 0600 {
			t.Fatal("expected private, empty marker")
		}
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
	}
}

func TestUpdateProbe(t *testing.T) {
	old := version
	t.Cleanup(func() { version = old })
	version = "v1.9.1"
	const prefix = "https://mirror.invalid/releases/machine-"
	t.Setenv("SHIGUANG_RELEASE_PREFIX", prefix)
	setMaintenanceDir(t)
	for _, test := range []struct {
		version string
		prefix  string
		want    bool
	}{
		{"v1.10.0", prefix, true}, {"v2.0.0", prefix, true}, {"v1.9.2", prefix, true},
		{"v1.9.1", prefix, false}, {"v1.8.99", prefix, false}, {"v1.09.2", prefix, false},
		{"latest", prefix, false}, {"v1.10.0;id", prefix, false}, {"v1.10.0-rc", prefix, false},
		{"v2.0.0", "https://mirror.invalid/releases/../", false}, {"v2.0.0", "https://other.invalid/", false},
	} {
		t.Run(test.version, func(t *testing.T) {
			s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.RequestURI != "/api/machine/release" || r.Header.Get("Authorization") != "" {
					t.Error("unexpected request or credentials")
				}
				fmt.Fprintf(w, `{"version":%q,"baseUrl":%q}`, test.version, test.prefix+test.version+"/")
			}))
			defer s.Close()
			if checkUpdate(t.Context(), s.URL) != test.want {
				t.Fatal("unexpected release decision")
			}
		})
	}
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("unexpected request when disabled or redirected")
	}))
	defer s.Close()
	redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, s.URL, http.StatusFound)
	}))
	defer redirect.Close()
	if checkUpdate(t.Context(), redirect.URL) || requestMaintenance("disable_updates") != nil || checkUpdate(t.Context(), s.URL) {
		t.Fatal("unexpected update")
	}
}
