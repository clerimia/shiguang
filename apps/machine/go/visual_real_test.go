package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// Opt-in integration coverage against this machine's own virtual display or
// Chromium. The default unit suite uses deterministic fakes and needs neither.
// Run with: SHIGUANG_VISUAL_REAL=1 [SHIGUANG_TEST_CHROME=/path/to/chrome] go test -run TestRealVisual
func TestRealVisual(t *testing.T) {
	if os.Getenv("SHIGUANG_VISUAL_REAL") != "1" {
		t.Skip("set SHIGUANG_VISUAL_REAL=1 to use an installed virtual display or browser")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 75*time.Second)
	defer cancel()
	if chrome := os.Getenv("SHIGUANG_TEST_CHROME"); chrome != "" {
		t.Run("browser", func(t *testing.T) {
			dir := t.TempDir()
			if err := os.Chmod(dir, 0700); err != nil {
				t.Fatal(err)
			}
			device := &visualDevice{dir: dir, chrome: chrome}
			page := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				http.ServeContent(w, r, "index.html", time.Time{}, bytes.NewReader([]byte(`<!doctype html>
<title>visual fixture</title>
<label for="name">Name</label><input id="name">
<button id="check" onclick="document.getElementById('output').textContent='Checked '+document.getElementById('name').value">Check</button>
<output id="output">Waiting</output>`)))
			}))
			defer page.Close()
			call := func(raw string, want string) string {
				t.Helper()
				result, err := device.browser(ctx, json.RawMessage(raw))
				if err != nil {
					t.Fatalf("%s: %v", raw, err)
				}
				text := result["text"].(string)
				if want != "" && !strings.Contains(text, want) {
					t.Fatalf("%s: missing %q in %q", raw, want, text)
				}
				return text
			}
			defer func() {
				if device.pages[0] != nil {
					device.pages[0].pipe.close()
				}
			}()
			call(`{"action":"open","url":"`+page.URL+`"}`, "Persistent")
			snapshot := call(`{"action":"snapshot"}`, "Check")
			reference := func(role, name string) string {
				re := regexp.MustCompile(`\[([^\]]+)\] ` + role + ` "` + regexp.QuoteMeta(name) + `"`)
				match := re.FindStringSubmatch(snapshot)
				if match == nil {
					t.Fatalf("no %s %q in %q", role, name, snapshot)
				}
				return match[1]
			}
			input := reference("textbox", "Name")
			call(`{"action":"fill","ref":"`+input+`","text":"visual input"}`, "")
			snapshot = call(`{"action":"snapshot"}`, "Check")
			button := reference("button", "Check")
			call(`{"action":"click","ref":"`+button+`"}`, "")
			call(`{"action":"snapshot"}`, "Checked visual input")
			frame, err := device.page(ctx, 1)
			if err != nil {
				t.Fatal(err)
			}
			shot, err := frame.capture(ctx)
			if err != nil || !validFrame(shot) {
				t.Fatalf("invalid browser frame: %v", err)
			}
			call(`{"action":"close","spaceId":1}`, "closed")
		})
	}
	t.Run("desktop", func(t *testing.T) {
		xvfb := visualProgram("Xvfb")
		dbus := visualProgram("dbus-run-session")
		app := visualProgram("xfce4-session")
		if xvfb == "" || dbus == "" || app == "" {
			t.Skip("Xvfb and XFCE session are not installed")
		}
		dir := t.TempDir()
		if err := os.Chmod(dir, 0700); err != nil {
			t.Fatal(err)
		}
		device := &visualDevice{dir: dir, xvfb: xvfb, dbus: dbus, app: app}
		desktop, err := device.display(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			// Stop only the child processes started for this private display.
			desktop.stop()
			select {
			case <-desktop.done:
			case <-time.After(5 * time.Second):
				t.Error("private desktop did not stop")
			}
		}()
		shot, err := desktop.capture(ctx)
		if err != nil || !validFrame(shot) {
			t.Fatalf("invalid desktop frame: %v", err)
		}
		for _, raw := range []string{
			`{"type":"click","x":0.5,"y":0.5}`,
			`{"type":"scroll","delta":-120}`,
			`{"type":"key","key":"Escape"}`,
			`{"type":"text","text":"拾光 test"}`,
		} {
			input, ok := parseViewInput(json.RawMessage(raw))
			if !ok {
				t.Fatalf("invalid input: %s", raw)
			}
			if err := desktop.input(ctx, input); err != nil {
				t.Fatalf("desktop input %s: %v", raw, err)
			}
		}
		device.mu.Lock()
		holdErr := device.hold()
		device.mu.Unlock()
		if holdErr != nil || !device.busy() {
			t.Fatalf("takeover lock: %v", holdErr)
		}
		if err := os.Remove(filepath.Join(dir, "control.lock")); err != nil {
			t.Fatal(err)
		}
		device.mu.Lock()
		device.held = false
		device.mu.Unlock()
	})
}
