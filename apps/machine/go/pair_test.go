package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

const sampleCode = "pairing-code-1234567890123456"
const sampleToken = "machine-credential-1234567890"
const pairResponse = `{"node_id":"node_a","token":"` + sampleToken + `","ws_path":"/api/machine/ws"}`

func TestServiceCommands(t *testing.T) {
	for _, action := range []string{"status", "start", "stop", "restart"} {
		ctx, cancel := context.WithCancel(t.Context())
		cancel() // Never run a real system command.
		if err := cli(ctx, []string{action, "--user"}, nil); !errors.Is(err, context.Canceled) {
			t.Errorf("%s: %v", action, err)
		}
		if err := cli(ctx, []string{action, "another.service"}, nil); err == nil || errors.Is(err, context.Canceled) {
			t.Error("unexpected service argument accepted")
		}
	}
}

func TestPairBoundariesAndDoctor(t *testing.T) {
	dir := t.TempDir()
	state := filepath.Join(dir, "state")
	pair := func(origin string) error {
		return cli(t.Context(), []string{"pair", "--origin", origin, "--state-dir", state, "--replace"}, strings.NewReader(sampleCode))
	}
	for _, origin := range []string{"http://public.invalid", "https://user:pw@localhost", "https://localhost/api", "https://localhost?query", "https://localhost#fragment", "https://localhost:99999"} {
		if err := pair(origin); err == nil || !strings.Contains(err.Error(), "HTTPS origin") {
			t.Errorf("origin not rejected before pairing: %s", origin)
		}
	}
	var followed atomic.Bool
	sink := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { followed.Store(true) }))
	defer sink.Close()
	var attempt atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch attempt.Add(1) {
		case 1:
			w.Write([]byte(pairResponse))
		case 2:
			http.Redirect(w, r, sink.URL, http.StatusTemporaryRedirect)
		case 3:
			w.Write([]byte(strings.Replace(pairResponse, "/api/machine/ws", sink.URL, 1)))
		default:
			http.Error(w, sampleCode+sampleToken, http.StatusUnauthorized)
		}
	}))
	defer server.Close()
	if err := pair(server.URL); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		if err := pair(server.URL); err == nil || strings.Contains(err.Error(), sampleCode) || strings.Contains(err.Error(), sampleToken) {
			t.Fatal("unsafe replacement or leaked server error")
		}
	}
	if followed.Load() {
		t.Fatal("forwarded credential to a redirect")
	}
	work := filepath.Join(dir, "work")
	if err := os.Mkdir(work, 0700); err != nil {
		t.Fatal(err)
	}
	doctor := func(path string) error {
		return cli(t.Context(), []string{"doctor", "--state-dir", state, "--workspace", path}, nil)
	}
	if err := doctor(work); err != nil {
		t.Fatalf("replacement lost credentials: %v", err)
	}
	if err := os.Symlink(dir, filepath.Join(dir, "alias")); err != nil {
		t.Fatal(err)
	}
	if doctor(dir) == nil || doctor(filepath.Join(dir, "alias")) == nil || doctor(state) == nil {
		t.Fatal("workspace must not contain credentials")
	}
	if err := os.Rename(state+"/credentials.json", state+"/saved"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("saved", state+"/credentials.json"); err != nil {
		t.Fatal(err)
	}
	if doctor(work) == nil || pair(server.URL) == nil {
		t.Fatal("trusted credential symlink")
	}
}

func TestPairPrivateIdempotentAndExplicitReplacement(t *testing.T) {
	var count atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		count.Add(1)
		var body map[string]string
		host, _ := os.Hostname()
		if r.Method != "POST" || r.RequestURI != "/api/machine/pair" || json.NewDecoder(r.Body).Decode(&body) != nil || body["pairing_code"] != sampleCode || body["hostname"] != host || len(body) != 2 {
			t.Error("bad pairing request")
		}
		w.Write([]byte(pairResponse))
	}))
	defer server.Close()
	dir := filepath.Join(t.TempDir(), "state")
	pair := func(origin string, extra ...string) error {
		return cli(t.Context(), append([]string{"pair", "--state-dir", dir, "--origin", origin}, extra...), strings.NewReader(sampleCode+"\n"))
	}
	if err := pair(server.URL + "/"); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "credentials.json")
	for path, mode := range map[string]os.FileMode{dir: 0700, file: 0600} {
		if st, err := os.Lstat(path); err != nil || st.Mode().Perm() != mode {
			t.Fatalf("expected %s to have permissions %o", path, mode)
		}
	}
	data, err := os.ReadFile(file)
	var record map[string]string
	if err != nil || json.Unmarshal(data, &record) != nil || record["node_id"] != "node_a" || record["token"] != sampleToken || record["origin"] != server.URL || record["ws_path"] != "/api/machine/ws" || len(record) != 4 {
		t.Fatal("invalid credentials")
	}
	if pair(server.URL) != nil || pair("https://other.invalid") == nil || count.Load() != 1 {
		t.Fatal("reinstall must not redeem another code")
	}
	if err := pair(server.URL, "--replace"); err != nil || count.Load() != 2 {
		t.Fatal("explicit replacement failed", err)
	}
	if err := os.Chmod(file, 0644); err != nil {
		t.Fatal(err)
	}
	if pair(server.URL) == nil {
		t.Fatal("trusted a world-readable token")
	}
}
