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
)

type visualSurface interface {
	capture(context.Context) ([]byte, error)
	input(context.Context, viewInput) error
}

// A single slot lets a queued RPC abandon its wait on cancellation. No
// background waiter can acquire the device after its request has expired.
type visualLock struct {
	once sync.Once
	slot chan struct{}
}

func (l *visualLock) semaphore() chan struct{} {
	l.once.Do(func() { l.slot = make(chan struct{}, 1) })
	return l.slot
}

func (l *visualLock) Lock()   { l.semaphore() <- struct{}{} }
func (l *visualLock) Unlock() { <-l.slot }

type visualDevice struct {
	// Serialize the device lock with all automation, not just the viewed page.
	mu                           visualLock
	dir, chrome, xvfb, dbus, app string
	pages                        [2]*browserPage
	desktop                      *virtualDesktop
	view                         *visualStream
	held                         bool
}

func newVisualDevice() *visualDevice {
	if os.Geteuid() == 0 {
		return &visualDevice{}
	}
	return loadVisualDevice(os.Getenv("SHIGUANG_VISUAL_DIR"), os.Getenv("SHIGUANG_BROWSER") == "1", os.Getenv("SHIGUANG_DESKTOP") == "1")
}

func loadVisualDevice(dir string, browser, desktop bool) *visualDevice {
	d := &visualDevice{}
	if !filepath.IsAbs(dir) {
		return d
	}
	if actual, err := realDir(dir); err != nil || actual != dir {
		return d
	}
	root, err := openState(dir)
	if err != nil {
		return d
	}
	defer root.Close()
	// A previous handoff still needs an explicit release if the optional
	// modules have since been disabled or uninstalled.
	d.dir = dir
	_, err = root.Lstat("control.lock")
	d.held = !errors.Is(err, os.ErrNotExist)
	if !browser && !desktop {
		return d
	}
	probe, err := os.CreateTemp(dir, ".probe-")
	if err != nil {
		return d
	}
	probe.Close()
	if os.Remove(probe.Name()) != nil {
		return d
	}
	if browser {
		d.chrome = visualProgram("chromium", "chromium-browser", "google-chrome")
	}
	if desktop {
		d.xvfb = visualProgram("Xvfb")
		d.dbus = visualProgram("dbus-run-session")
		d.app = visualProgram("xfce4-session")
	}
	return d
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
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.capabilitiesLocked()
}

func (d *visualDevice) capabilitiesLocked() []string {
	var result []string
	if d.chrome != "" {
		result = append(result, "browser", "browser.view")
	}
	if d.xvfb != "" && d.dbus != "" && d.app != "" {
		result = append(result, "desktop.open")
	}
	if d.held || len(result) > 0 {
		result = append(result, "view.release")
	}
	return result
}

func (d *visualDevice) busy() bool {
	select {
	case d.mu.semaphore() <- struct{}{}:
		defer d.mu.Unlock()
	default:
		return true
	}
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

func (d *visualDevice) close() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.stopView()
	for i, page := range d.pages {
		if page != nil {
			page.pipe.close()
			d.pages[i] = nil
		}
	}
	if d.desktop != nil {
		desktop := d.desktop
		desktop.stop()
		<-desktop.done
		d.desktop = nil
	}
}

func (d *visualDevice) disconnect() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.stopView()
}

func (d *visualDevice) stopView() {
	_ = d.stopViewContext(context.Background())
}

func (d *visualDevice) stopViewContext(ctx context.Context) error {
	if d.view != nil {
		d.view.cancel()
		select {
		case <-d.view.done:
			d.view = nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return ctx.Err()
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

func (d *visualDevice) rpc(ctx context.Context, c credentials, req request) (object, error) {
	timeout := 15 * time.Second
	if req.Method == "view.release" {
		timeout = 10 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	select {
	case d.mu.semaphore() <- struct{}{}:
		defer d.mu.Unlock()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if !slices.Contains(d.capabilitiesLocked(), req.Method) {
		return nil, visualDenied
	}
	switch req.Method {
	case "view.release":
		if !visualFields(req.Params, &struct{}{}) {
			return nil, badRequest
		}
		if err := d.stopViewContext(ctx); err != nil {
			return nil, err
		}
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
	if err := d.stopViewContext(ctx); err != nil {
		return nil, err
	}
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
	// Independent of the short-lived RPC. A disconnect stops only this stream.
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
