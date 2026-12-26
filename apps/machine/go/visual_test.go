package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/jpeg"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coder/websocket"
)

func TestVisualCapabilitiesAndHome(t *testing.T) {
	for _, tc := range []struct {
		device *visualDevice
		want   []string
	}{
		{&visualDevice{}, nil},
		{&visualDevice{held: true}, []string{"view.release"}},
		{&visualDevice{xvfb: "x", dbus: "d"}, nil},
		{&visualDevice{chrome: "c"}, []string{"browser", "browser.view", "view.release"}},
		{&visualDevice{xvfb: "x", dbus: "d", app: "a"}, []string{"desktop.open", "view.release"}},
	} {
		if got := tc.device.capabilities(); !slices.Equal(got, tc.want) {
			t.Fatal(got)
		}
	}
	dir := t.TempDir()
	one, err := visualHome(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	oneAgain, err := visualHome(dir, false)
	if err != nil || one != oneAgain {
		t.Fatal("persistent home changed")
	}
	two, err := visualHome(dir, true)
	if err != nil || one == two {
		t.Fatal("temporary home reused persistent home")
	}
	for _, key := range []string{"HOME", "DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "XAUTHORITY", "XDG_RUNTIME_DIR"} {
		t.Setenv(key, "mock-host-value")
	}
	cmd := visualCommand(two, "/not-executed")
	if strings.Contains(strings.Join(cmd.Env, "\n"), "mock-host-value") || !slices.Contains(cmd.Env, "HOME="+two) {
		t.Fatal("inherited host session")
	}
	if err := os.Symlink(two, filepath.Join(one, "profile")); err != nil {
		t.Fatal(err)
	}
	if privateVisualDir(filepath.Join(one, "profile")) == nil {
		t.Fatal("accepted profile symlink")
	}
}

func TestVisualHomeFailureCleanup(t *testing.T) {
	dir := t.TempDir()
	// Force the private directory check to fail after MkdirTemp succeeds,
	// including when the test process is running as root.
	func() {
		old := syscall.Umask(0177)
		defer syscall.Umask(old)
		if _, err := visualHome(dir, true); !errors.Is(err, errPrivate) {
			t.Fatal("expected a non-private temporary home", err)
		}
	}()
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatal("failed session home was retained", entries, err)
	}
	home := filepath.Join(dir, "browser")
	if err := os.Mkdir(home, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(home, "tmp")
	if err := os.WriteFile(file, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := visualHome(dir, false); err == nil {
		t.Fatal("accepted a regular file as a private directory")
	}
	if b, err := os.ReadFile(file); err != nil || string(b) != "keep" {
		t.Fatal("failed setup removed persistent data", err)
	}
}

func TestVisualReleaseWithoutModules(t *testing.T) {
	dir := workspace(t).Name()
	marker := filepath.Join(dir, "control.lock")
	if err := os.Mkdir(marker, 0700); err != nil {
		t.Fatal(err)
	}
	d := loadVisualDevice(dir, false, false)
	if !slices.Equal(d.capabilities(), []string{"view.release"}) || !d.busy() {
		t.Fatal("lost the existing takeover when the modules were disabled")
	}
	if _, err := d.rpc(t.Context(), credentials{}, request{Method: "browser"}); err != visualDenied {
		t.Fatal("unexpected browser capability", err)
	}
	got, err := d.rpc(t.Context(), credentials{}, request{Method: "view.release", Params: []byte("{}")})
	if err != nil || got["released"] != true || d.busy() || len(d.capabilities()) != 0 {
		t.Fatal("could not release the existing takeover", got, err)
	}
	if _, err := os.Lstat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("takeover survived release", err)
	}
}

func TestVisualCloseReapsDeviceResources(t *testing.T) {
	d := &visualDevice{dir: t.TempDir()}
	if err := d.hold(); err != nil {
		t.Fatal(err)
	}
	pages := [2]*browserPage{fixturePage(t), fixturePage(t)}
	desktop := fixtureDesktop(t)
	d.pages, d.desktop = pages, desktop
	done := make(chan struct{})
	d.view = &visualStream{done: done, cancel: func() { close(done) }}
	d.close()
	if d.view != nil || d.pages != [2]*browserPage{} || d.desktop != nil {
		t.Fatal("closed device still references a surface")
	}
	for _, ch := range []chan struct{}{done, pages[0].pipe.done, pages[1].pipe.done, desktop.done} {
		select {
		case <-ch:
		default:
			t.Fatal("shutdown returned before a resource stopped")
		}
	}
	d.close()
	if _, err := os.Stat(filepath.Join(d.dir, "control.lock")); err != nil || !d.busy() {
		t.Fatal("shutdown must not release control", err)
	}
}

func TestVisualConcurrentCapabilities(t *testing.T) {
	d := &visualDevice{dir: t.TempDir(), chrome: "mock"}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for range 100 {
			if !slices.Contains(d.capabilities(), "view.release") {
				t.Error("missing release capability")
				return
			}
		}
	}()
	defer func() { <-done }()
	for range 20 {
		for _, req := range []request{
			{Method: "browser", Params: []byte(`{"action":"handoff"}`)},
			{Method: "view.release", Params: []byte("{}")},
		} {
			if _, err := d.rpc(t.Context(), credentials{}, req); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func TestVisualRPCWaitsWithinDeadline(t *testing.T) {
	for _, tc := range []struct {
		method string
		budget time.Duration
	}{
		{"view.release", 10 * time.Second},
		{"browser", 15 * time.Second},
		{"browser.view", 15 * time.Second},
		{"desktop.open", 15 * time.Second},
	} {
		t.Run(tc.method, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				d := &visualDevice{held: true}
				d.mu.Lock()
				start := time.Now()
				_, err := d.rpc(t.Context(), credentials{}, request{Method: tc.method, Params: []byte("{}")})
				d.mu.Unlock()
				if !errors.Is(err, context.DeadlineExceeded) || time.Since(start) != tc.budget || !d.held {
					t.Fatalf("waited %v, expected %v, got %v", time.Since(start), tc.budget, err)
				}
			})
		})
	}

	synctest.Test(t, func(t *testing.T) {
		d := &visualDevice{chrome: "mock"}
		d.mu.Lock()
		go func() {
			time.Sleep(time.Second)
			d.mu.Unlock()
		}()
		start := time.Now()
		got, err := d.rpc(t.Context(), credentials{}, request{Method: "browser", Params: []byte(`{"action":"list"}`)})
		if err != nil || got["text"] != "agent" || time.Since(start) != time.Second {
			t.Fatal("did not wait for a short-lived operation", got, err)
		}
	})
}

func TestVisualCanceledReleaseKeepsControl(t *testing.T) {
	d := &visualDevice{dir: t.TempDir()}
	if err := d.hold(); err != nil {
		t.Fatal(err)
	}
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		d.mu.Lock()
		result := make(chan error, 1)
		go func() {
			_, err := d.rpc(ctx, credentials{}, request{Method: "view.release", Params: []byte("{}")})
			result <- err
		}()
		synctest.Wait()
		cancel()
		if err := <-result; !errors.Is(err, context.Canceled) {
			t.Fatal("queued request ignored cancellation", err)
		}
		d.mu.Unlock()
		synctest.Wait()
		if !d.busy() {
			t.Fatal("canceled request released control")
		}
	})
	if _, err := os.Stat(filepath.Join(d.dir, "control.lock")); err != nil {
		t.Fatal("canceled request removed the takeover marker", err)
	}
}

func TestVisualReleaseTimeoutKeepsControlUntilInputStops(t *testing.T) {
	d := &visualDevice{dir: t.TempDir()}
	if err := d.hold(); err != nil {
		t.Fatal(err)
	}
	synctest.Test(t, func(t *testing.T) {
		stream, stop := context.WithCancel(t.Context())
		defer stop()
		done := make(chan struct{})
		d.view = &visualStream{cancel: stop, done: done}
		m := machineSession{device: d}
		release := func(ctx context.Context) object {
			return m.handle(ctx, request{Method: "view.release", Params: []byte("{}")}, []string{"view.release"})
		}

		// Waiting for the device and draining input share the caller's shorter deadline.
		d.mu.Lock()
		go func() {
			time.Sleep(time.Second)
			d.mu.Unlock()
		}()
		start := time.Now()
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		defer cancel()
		result := release(ctx)
		rpcErr, ok := result["error"].(rpcError)
		if !ok || rpcErr.Code != "TIMEOUT" || time.Since(start) != 3*time.Second || stream.Err() == nil {
			t.Fatal("release did not stop input within the original deadline", result, time.Since(start))
		}
		if _, err := os.Stat(filepath.Join(d.dir, "control.lock")); err != nil || !d.held || d.view == nil {
			t.Fatal("timed-out release lost control while input was draining", err)
		}
		close(done)
		if !d.busy() || release(t.Context())["ok"] != true || d.busy() || d.view != nil {
			t.Fatal("explicit retry must release control after input stops")
		}
	})
}

func TestVisualStrictInput(t *testing.T) {
	for _, raw := range []string{`{"type":"click","x":0,"y":1}`, `{"type":"text","text":"测试"}`, `{"type":"scroll","delta":-1000}`, `{"type":"scroll","delta":1000}`} {
		if _, ok := parseViewInput([]byte(raw)); !ok {
			t.Error(raw)
		}
	}
	for _, key := range []string{"Backspace", "Tab", "Enter", "Escape", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"} {
		if _, ok := parseViewInput([]byte(`{"type":"key","key":"` + key + `"}`)); !ok {
			t.Error(key)
		}
	}
	for _, raw := range []string{
		`null`, `{}`, `{"type":"click","x":null,"y":1}`, `{"type":"click","x":0}`, `{"type":"click","x":-0.1,"y":2}`,
		`{"type":"key","key":"Ctrl+L"}`, `{"type":"key","key":"Enter","script":"x"}`, `{"Type":"key","key":"Enter"}`,
		`{"type":"key","key":"x","key":"Enter"}`, `{"type":"scroll","delta":1001}`, `{"type":"scroll","delta":1.5}`,
		`{"type":"text","text":""}`, `{"type":"text","text":"` + strings.Repeat("a", 513) + `"}`, `{"type":"key","key":"Tab"}` + strings.Repeat(" ", 4096),
		`{"type":"eval","text":"x"}`, `{"type":"key","key":"ArrowUp"} {}`,
	} {
		if _, ok := parseViewInput([]byte(raw)); ok {
			t.Errorf("accepted %.100s", raw)
		}
	}
}

type fakeSurface struct {
	frame  []byte
	inputs chan viewInput
}

func (f *fakeSurface) capture(context.Context) ([]byte, error) { return f.frame, nil }
func (f *fakeSurface) input(ctx context.Context, v viewInput) error {
	select {
	case f.inputs <- v:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func testFrame(t *testing.T) []byte {
	t.Helper()
	var b bytes.Buffer
	if err := jpeg.Encode(&b, image.NewRGBA(image.Rect(0, 0, 2, 2)), nil); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func TestVisualViewLifecycle(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	peers := make(chan *websocket.Conn, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != wsPath || r.URL.RawQuery != "viewId=view_test" || r.Header.Get("Authorization") != "Bearer "+sampleToken {
			t.Error("wrong view handshake")
			w.WriteHeader(403)
			return
		}
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		select {
		case peers <- ws:
		case <-ctx.Done():
			ws.CloseNow()
		}
	}))
	defer srv.Close()
	c := credentials{Origin: srv.URL, NodeID: "test", Token: sampleToken, WSPath: wsPath}
	d := &visualDevice{dir: t.TempDir(), chrome: "mock"}
	defer d.stopView()
	f := &fakeSurface{frame: testFrame(t), inputs: make(chan viewInput, 2)}
	open := func(control bool) *websocket.Conn {
		t.Helper()
		result, err := d.openView(ctx, c, "view_test", control, f)
		if err != nil || len(result) != 1 || result["opened"] != true || !d.busy() {
			t.Fatalf("open: %v %v", result, err)
		}
		select {
		case peer := <-peers:
			t.Cleanup(func() { peer.CloseNow() })
			typ, data, err := peer.Read(ctx)
			if err != nil || typ != websocket.MessageBinary || !bytes.Equal(data, f.frame) {
				t.Fatal("wrong frame", err)
			}
			return peer
		case <-ctx.Done():
			t.Fatal("view not connected")
		}
		return nil
	}
	ended := func() {
		t.Helper()
		select {
		case <-d.view.done:
		case <-ctx.Done():
			t.Fatal("view leaked")
		}
	}
	write := func(peer *websocket.Conn, typ websocket.MessageType) {
		t.Helper()
		if err := peer.Write(ctx, typ, []byte(`{"type":"key","key":"Enter"}`)); err != nil {
			t.Fatal(err)
		}
	}
	peer := open(false)
	write(peer, websocket.MessageText)
	ended()
	if len(f.inputs) != 0 || d.busy() {
		t.Fatal("observe accepted input or remained busy")
	}
	peer = open(true)
	write(peer, websocket.MessageText)
	select {
	case v := <-f.inputs:
		if v.Key != "Enter" {
			t.Fatal(v)
		}
	case <-ctx.Done():
		t.Fatal("input not received")
	}
	peer.CloseNow()
	ended()
	d.stopView()
	if !d.busy() || !d.held {
		t.Fatal("socket closure released control")
	}
	if _, err := os.Stat(filepath.Join(d.dir, "control.lock")); err != nil {
		t.Fatal("no local takeover marker")
	}
	for _, action := range []string{"snapshot", "click", "open", "close", "resume", "navigate"} {
		_, err := d.rpc(ctx, c, request{Method: "browser", Params: json.RawMessage(`{"action":"` + action + `","userControl":true,"spaceId":2}`)})
		if err != visualLocked {
			t.Fatal("bypassed takeover with", action, err)
		}
	}
	peer = open(true)
	write(peer, websocket.MessageBinary)
	ended()
	if len(f.inputs) != 0 {
		t.Fatal("binary input accepted")
	}
	open(true)
	old := d.view
	open(false)
	select {
	case <-old.done:
	default:
		t.Fatal("old view still alive")
	}
	if !d.held {
		t.Fatal("observe released control")
	}
	if _, err := d.rpc(ctx, c, request{Method: "view.release", Params: json.RawMessage(`{"userControl":true}`)}); err != badRequest || !d.held {
		t.Fatal("malformed release")
	}
	active := d.view
	result, err := d.rpc(ctx, c, request{Method: "view.release", Params: json.RawMessage(`{}`)})
	if err != nil || result["released"] != true || d.busy() || d.held {
		t.Fatal("release failed")
	}
	select {
	case <-active.done:
	default:
		t.Fatal("released with active input loop")
	}
	if _, err := os.Stat(filepath.Join(d.dir, "control.lock")); !os.IsNotExist(err) {
		t.Fatal("takeover marker not cleared")
	}
}

func TestVisualInvalidRPC(t *testing.T) {
	d := &visualDevice{dir: t.TempDir(), chrome: "mock"}
	c := credentials{Origin: "https://example.invalid", NodeID: "test", Token: sampleToken, WSPath: wsPath}
	for _, raw := range []string{`{"action":"navigate","url":"file:///tmp/fixture"}`, `{"action":"open","url":"javascript:alert(1)"}`, `{"action":"navigate","url":"data:text/plain,x"}`, `{"action":"open","spaceId":3}`, `{"action":"eval"}`, `{"action":"list","method":"Runtime.evaluate"}`, `{"action":"resume","userControl":true}`} {
		if _, err := d.rpc(t.Context(), c, request{Method: "browser", Params: json.RawMessage(raw)}); err == nil {
			t.Fatal(raw)
		}
	}
	for _, raw := range []string{`{"viewId":"view_test","spaceId":2}`, `{"viewId":"view_test&extra=1","mode":"control","spaceId":1}`, `{"viewId":"view_test","mode":"observe","spaceId":1,"url":"ws://example.invalid"}`} {
		if _, err := d.rpc(t.Context(), c, request{Method: "browser.view", Params: json.RawMessage(raw)}); err != badRequest {
			t.Fatal(raw)
		}
	}
	if _, err := d.rpc(t.Context(), c, request{Method: "desktop.open", Params: json.RawMessage(`{}`)}); err != visualDenied {
		t.Fatal(err)
	}
	if _, err := d.rpc(t.Context(), c, request{Method: "browser", Params: json.RawMessage(`{"action":"handoff"}`)}); err != nil || !d.busy() {
		t.Fatal("handoff did not retain lock")
	}
}
