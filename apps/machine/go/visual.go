package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/coder/websocket"
)

const (
	viewWidth  = 1280
	viewHeight = 720
	maxFrame   = 4 << 20
	maxInput   = 4 << 10
)

var (
	visualUnavailable = rpcError{"EXEC_FAILED", "visual session unavailable"}
	visualDenied      = rpcError{"PERMISSION_DENIED", "visual capability disabled"}
	visualLocked      = rpcError{"PERMISSION_DENIED", "user controls this device; explicit view.release required"}
	localVisual       visualDevice
	visualInit        sync.Once
)

type visualSurface interface {
	capture(context.Context) ([]byte, error)
	input(context.Context, viewInput) error
}

type visualDevice struct {
	// Serialize the device lock with all automation, not just the viewed page.
	mu                           sync.Mutex
	dir, chrome, xvfb, dbus, app string
	pages                        [2]*browserPage
	desktop                      *virtualDesktop
	view                         *visualStream
	held                         bool
}

func visualCapabilities() []string {
	visualInit.Do(func() {
		dir := os.Getenv("SHIGUANG_VISUAL_DIR")
		if os.Geteuid() == 0 || !filepath.IsAbs(dir) || (os.Getenv("SHIGUANG_BROWSER") != "1" && os.Getenv("SHIGUANG_DESKTOP") != "1") {
			return
		}
		if actual, err := realDir(dir); err != nil || actual != dir {
			return
		}
		root, err := openState(dir)
		if err != nil {
			return
		}
		defer root.Close()
		probe, err := os.CreateTemp(dir, ".probe-")
		if err != nil {
			return
		}
		probe.Close()
		if os.Remove(probe.Name()) != nil {
			return
		}
		localVisual.dir = dir
		_, err = root.Lstat("control.lock")
		localVisual.held = !errors.Is(err, os.ErrNotExist)
		if os.Getenv("SHIGUANG_BROWSER") == "1" {
			localVisual.chrome = visualProgram("chromium", "chromium-browser", "google-chrome")
		}
		if os.Getenv("SHIGUANG_DESKTOP") == "1" {
			localVisual.xvfb = visualProgram("Xvfb")
			localVisual.dbus = visualProgram("dbus-run-session")
			localVisual.app = visualProgram("xfce4-session")
		}
	})
	return localVisual.capabilities()
}

func visualProgram(names ...string) string {
	for _, name := range names {
		if path, err := exec.LookPath("/usr/bin/" + name); err == nil {
			return path
		}
	}
	return ""
}

func (d *visualDevice) capabilities() []string {
	var result []string
	if d.chrome != "" {
		result = append(result, "browser", "browser.view")
	}
	if d.xvfb != "" && d.dbus != "" && d.app != "" {
		result = append(result, "desktop.open")
	}
	if len(result) > 0 {
		result = append(result, "view.release")
	}
	return result
}

func visualBusy() bool {
	visualCapabilities()
	return localVisual.busy()
}

func (d *visualDevice) busy() bool {
	if !d.mu.TryLock() {
		return true
	}
	defer d.mu.Unlock()
	if d.held {
		return true
	}
	if d.view == nil {
		return false
	}
	select {
	case <-d.view.done:
		return false
	default:
		return true
	}
}

func closeVisual() {
	localVisual.mu.Lock()
	defer localVisual.mu.Unlock()
	localVisual.stopView()
}

func (d *visualDevice) stopView() {
	if d.view != nil {
		d.view.cancel()
		<-d.view.done
		d.view = nil
	}
}

// Keep takeover across socket epochs and service restarts. No view identifier,
// input, image, device token or profile data is stored in the marker.
func (d *visualDevice) hold() error {
	if d.held {
		return nil
	}
	if err := os.Mkdir(filepath.Join(d.dir, "control.lock"), 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return visualUnavailable
	}
	d.held = true
	return nil
}

func visualRPC(ctx context.Context, c credentials, req request) (object, error) {
	visualCapabilities()
	return localVisual.rpc(ctx, c, req)
}

func (d *visualDevice) rpc(ctx context.Context, c credentials, req request) (object, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if !slices.Contains(d.capabilities(), req.Method) {
		return nil, visualDenied
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	switch req.Method {
	case "view.release":
		if !visualFields(req.Params, &struct{}{}) {
			return nil, badRequest
		}
		d.stopView()
		if err := os.Remove(filepath.Join(d.dir, "control.lock")); err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, visualUnavailable
		}
		d.held = false
		return object{"released": true}, nil
	case "browser":
		return d.browser(ctx, req.Params)
	case "browser.view", "desktop.open":
		var p struct {
			ViewID  string
			SpaceID int
			Mode    string
		}
		if !visualFields(req.Params, &p, "viewId", "spaceId", "mode") || !nodePattern.MatchString(p.ViewID) || (p.Mode != "observe" && p.Mode != "control") || p.SpaceID < 1 || p.SpaceID > 2 || !c.valid() {
			return nil, badRequest
		}
		var target visualSurface
		var err error
		if req.Method == "browser.view" {
			target, err = d.page(ctx, p.SpaceID)
		} else {
			if p.SpaceID != 1 {
				return nil, badRequest
			}
			target, err = d.display(ctx)
		}
		if err != nil {
			return nil, visualUnavailable
		}
		return d.openView(ctx, c, p.ViewID, p.Mode == "control", target)
	}
	return nil, badRequest
}

// encoding/json normally accepts null, duplicate keys and case-insensitive
// aliases. None are part of the view protocol.
func visualFields(raw []byte, dst any, allowed ...string) bool {
	if !utf8.Valid(raw) || !json.Valid(raw) {
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	if opening, _ := dec.Token(); opening != json.Delim('{') {
		return false
	}
	var seen []string
	for dec.More() {
		key, _ := dec.Token()
		name, ok := key.(string)
		if !ok || !slices.Contains(allowed, name) || slices.Contains(seen, name) {
			return false
		}
		seen = append(seen, name)
		var value json.RawMessage
		if dec.Decode(&value) != nil || string(value) == "null" {
			return false
		}
	}
	return json.Unmarshal(raw, dst) == nil
}

func visualLength(s string) int { return len(utf16.Encode([]rune(s))) }

type viewInput struct {
	Type, Key, Text string
	X, Y            float64
	Delta           int
}

// CDP virtual key code and X11 keysym. Never accept a key sequence or modifiers.
var viewKeys = map[string]struct {
	code   int
	symbol uint32
}{
	"Backspace": {8, 0xff08}, "Tab": {9, 0xff09}, "Enter": {13, 0xff0d}, "Escape": {27, 0xff1b}, "Delete": {46, 0xffff},
	"ArrowUp": {38, 0xff52}, "ArrowDown": {40, 0xff54}, "ArrowLeft": {37, 0xff51}, "ArrowRight": {39, 0xff53},
}

func parseViewInput(raw []byte) (viewInput, bool) {
	var v viewInput
	var fields map[string]json.RawMessage
	if len(raw) > maxInput || json.Unmarshal(raw, &fields) != nil || !visualFields(raw, &v, "type", "key", "text", "x", "y", "delta") {
		return v, false
	}
	switch v.Type {
	case "click":
		return v, len(fields) == 3 && fields["x"] != nil && fields["y"] != nil && v.X >= 0 && v.X <= 1 && v.Y >= 0 && v.Y <= 1
	case "key":
		_, ok := viewKeys[v.Key]
		return v, len(fields) == 2 && ok
	case "text":
		return v, len(fields) == 2 && v.Text != "" && visualLength(v.Text) <= 512
	case "scroll":
		return v, len(fields) == 2 && fields["delta"] != nil && v.Delta >= -1000 && v.Delta <= 1000
	}
	return v, false
}

type visualStream struct {
	target visualSurface
	cancel context.CancelFunc
	done   chan struct{}
}

func (d *visualDevice) openView(ctx context.Context, c credentials, id string, control bool, target visualSurface) (object, error) {
	d.stopView()
	first, err := target.capture(ctx)
	if err != nil || !validFrame(first) {
		return nil, visualUnavailable
	}
	endpoint := "ws" + strings.TrimPrefix(c.Origin, "http") + wsPath + "?viewId=" + url.QueryEscape(id)
	conn, _, err := websocket.Dial(ctx, endpoint, &websocket.DialOptions{HTTPClient: directClient, HTTPHeader: http.Header{"Authorization": {"Bearer " + c.Token}}})
	if err != nil {
		return nil, visualUnavailable
	}
	if ctx.Err() != nil || (control && d.hold() != nil) {
		conn.CloseNow()
		return nil, visualUnavailable
	}
	// Independent of the short-lived RPC. closeVisual owns the epoch boundary.
	streamCtx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	stream := &visualStream{target: target, cancel: cancel, done: make(chan struct{})}
	d.view = stream
	go stream.serve(streamCtx, conn, target, control, first)
	return object{"opened": true}, nil
}

func validFrame(b []byte) bool {
	return len(b) >= 4 && len(b) <= maxFrame && b[0] == 0xff && b[1] == 0xd8 && b[len(b)-2] == 0xff && b[len(b)-1] == 0xd9
}

func (s *visualStream) serve(ctx context.Context, conn *websocket.Conn, target visualSurface, control bool, frame []byte) {
	defer close(s.done)
	conn.SetReadLimit(maxInput)
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		defer s.cancel()
		for {
			typ, raw, err := conn.Read(ctx)
			if err != nil || !control || typ != websocket.MessageText {
				return
			}
			v, ok := parseViewInput(raw)
			if !ok || ctx.Err() != nil || target.input(ctx, v) != nil {
				return
			}
		}
	}()
	defer func() { s.cancel(); conn.CloseNow(); <-readDone }()
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		writeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		err := conn.Write(writeCtx, websocket.MessageBinary, frame)
		cancel()
		if err != nil {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			frame, err = target.capture(ctx)
			if err != nil || !validFrame(frame) {
				return
			}
		}
	}
}
