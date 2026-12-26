package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Emulate only the capture endpoints. Requests still go through the real
// session, device lock, CDP/X11 clients and outbound view WebSockets.
func fixturePage(t *testing.T) *browserPage {
	t.Helper()
	requests, in, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	out, replies, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	pipe := newChromePipe(in, out)
	frame := base64.StdEncoding.EncodeToString(testFrame(t))
	go func() {
		defer close(pipe.done)
		defer requests.Close()
		defer replies.Close()
		defer out.Close()
		reader := bufio.NewReader(requests)
		for {
			msg, err := reader.ReadBytes(0)
			if err != nil {
				return
			}
			var cmd struct {
				ID                uint64
				Method, SessionID string
			}
			if json.Unmarshal(msg[:len(msg)-1], &cmd) != nil || cmd.Method != "Page.captureScreenshot" || cmd.SessionID != "fixture" {
				t.Error("unexpected CDP command")
				return
			}
			if _, err := fmt.Fprintf(replies, "{\"id\":%d,\"sessionId\":\"fixture\",\"result\":{\"data\":%q}}\x00", cmd.ID, frame); err != nil {
				return
			}
		}
	}()
	return &browserPage{pipe: pipe, session: "fixture"}
}

func fixtureDesktop(t *testing.T) *virtualDesktop {
	t.Helper()
	conn, server := net.Pipe()
	v := &virtualDesktop{conn: conn, done: make(chan struct{}), stopProcesses: func() { conn.Close() }}
	go func() {
		defer close(v.done)
		defer server.Close()
		var request [20]byte
		reply := make([]byte, 32+viewWidth*viewHeight*4)
		reply[0], reply[1] = 1, 24
		xOrder.PutUint32(reply[4:], viewWidth*viewHeight)
		for {
			if _, err := io.ReadFull(server, request[:]); err != nil {
				return
			}
			if request[0] != 73 {
				t.Error("expected X11 GetImage")
				return
			}
			if _, err := server.Write(reply); err != nil {
				return
			}
		}
	}()
	return v
}

func TestMachineSessionP1Protocol(t *testing.T) {
	f := protocolFixture(t, "protocol_p1.json")
	if len(f.Requests) != 5 || len(f.Responses) != len(f.Requests) {
		t.Fatal("incomplete P1 fixture")
	}
	// Check the sample before substituting this test host's values.
	for _, field := range []string{"hostname", "workspace", "nodeVersion"} {
		if value, ok := f.Hello[field].(string); !ok || value == "" {
			t.Fatalf("P1 hello is missing %s", field)
		}
	}
	setMaintenanceDir(t)
	root := workspace(t)
	d := &visualDevice{dir: t.TempDir(), chrome: "mock", xvfb: "mock", dbus: "mock", app: "mock"}
	defer d.close()
	page, desktop := fixturePage(t), fixtureDesktop(t)
	d.pages[0], d.desktop = page, desktop
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	type peer struct {
		viewID string
		conn   *websocket.Conn
	}
	peers := make(chan peer, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != wsPath || r.Header.Get("Authorization") != "Bearer "+sampleToken {
			t.Error("unexpected handshake")
			w.WriteHeader(http.StatusForbidden)
			return
		}
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		select {
		case peers <- peer{r.URL.Query().Get("viewId"), conn}:
		case <-ctx.Done():
			conn.CloseNow()
		}
	}))
	defer srv.Close()
	accept := func(viewID string) *websocket.Conn {
		t.Helper()
		select {
		case p := <-peers:
			t.Cleanup(func() { p.conn.CloseNow() })
			if p.viewID != viewID {
				t.Fatalf("got view %q, want %q", p.viewID, viewID)
			}
			return p.conn
		case <-ctx.Done():
			t.Fatal("missing connection", viewID)
			return nil
		}
	}
	read := func(conn *websocket.Conn, want websocket.MessageType) []byte {
		t.Helper()
		typ, b, err := conn.Read(ctx)
		if err != nil || typ != want {
			t.Fatal("unexpected frame", typ, err)
		}
		return b
	}
	c := credentials{Origin: srv.URL, NodeID: "test", Token: sampleToken, WSPath: wsPath}
	f.Hello["hostname"], f.Hello["workspace"], f.Hello["nodeVersion"] = hostname(), root.Name(), version
	var control *websocket.Conn
	var done chan struct{}
	connect := func() {
		t.Helper()
		done = make(chan struct{})
		go func() {
			defer close(done)
			session(ctx, c, root, d, pingInterval)
		}()
		control = accept("")
		var hello object
		if json.Unmarshal(read(control, websocket.MessageText), &hello) != nil || !reflect.DeepEqual(hello, f.Hello) {
			t.Fatalf("hello: got %v, want %v", hello, f.Hello)
		}
		if string(read(control, websocket.MessageText)) != "ping" || control.Write(ctx, websocket.MessageText, []byte("pong")) != nil {
			t.Fatal("expected text ping/pong")
		}
	}
	defer func() { cancel(); <-done }()
	connect()
	for i, frame := range f.Requests {
		var req request
		if err := json.Unmarshal(frame, &req); err != nil {
			t.Fatal(err)
		}
		if req.Method == "view.release" {
			control.CloseNow()
			<-done
			if d.view != nil || !d.busy() || d.pages[0] != page || page.pipe.stopped() || d.desktop != desktop {
				t.Fatal("disconnect should stop only the stream and keep takeover")
			}
			if _, err := os.Stat(filepath.Join(d.dir, "control.lock")); err != nil {
				t.Fatal("disconnect lost takeover", err)
			}
			connect()
		}
		if err := control.Write(ctx, websocket.MessageText, frame); err != nil {
			t.Fatal(err)
		}
		var got object
		if json.Unmarshal(read(control, websocket.MessageText), &got) != nil || got["ok"] != true || !reflect.DeepEqual(got, f.Responses[i]) {
			t.Fatalf("%s: got %v, want %v", req.Method, got, f.Responses[i])
		}
		if req.Method == "browser.view" || req.Method == "desktop.open" {
			var params struct{ ViewID string }
			if json.Unmarshal(req.Params, &params) != nil || params.ViewID == "" || !validFrame(read(accept(params.ViewID), websocket.MessageBinary)) {
				t.Fatal("missing JPEG", req.Method)
			}
		}
	}
	if updatesEnabled() || d.busy() {
		t.Fatal("expected explicit release and disabled updates")
	}
}
