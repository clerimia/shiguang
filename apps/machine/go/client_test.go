package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestHeartbeatStopsHalfOpenConnection(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	count := make(chan int, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.CloseNow()
		if _, _, err := conn.Read(ctx); err != nil {
			t.Error(err)
			return
		} // hello
		n := 0
		for {
			_, b, err := conn.Read(ctx)
			if err != nil {
				count <- n
				return
			}
			if string(b) != "ping" {
				t.Error("unexpected idle traffic")
			}
			n++
		}
	}))
	defer srv.Close()
	session(ctx, credentials{Origin: srv.URL, WSPath: "/api/machine/ws", Token: sampleToken}, workspace(t), &visualDevice{}, 25*time.Millisecond)
	select {
	case n := <-count:
		if n < 2 || ctx.Err() != nil {
			t.Fatalf("expected missed text pongs, got %d pings", n)
		}
	case <-ctx.Done():
		t.Fatal("did not close stale socket")
	}
}

func TestPairRunReconnect(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	sockets := make(chan *websocket.Conn, 1)
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/machine/pair", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(pairResponse)) })
	mux.HandleFunc("GET /api/machine/ws", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.RawQuery != "" || r.Header.Get("Authorization") != "Bearer "+sampleToken {
			t.Error("invalid upgrade credentials")
			w.WriteHeader(http.StatusForbidden)
			return
		}
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		select {
		case sockets <- conn:
		case <-ctx.Done():
			conn.CloseNow()
		}
	})
	srv := httptest.NewTLSServer(mux)
	defer srv.Close()
	// Trust just this local test certificate for both HTTPS pairing and WSS.
	transport := directClient.Transport
	directClient.Transport = srv.Client().Transport
	defer func() { directClient.Transport = transport }()
	dir := t.TempDir()
	state, work := filepath.Join(dir, "state"), filepath.Join(dir, "workspace")
	if err := cli(ctx, []string{"pair", "--state-dir", state, "--origin", srv.URL}, strings.NewReader(sampleCode)); err != nil {
		t.Fatal(err)
	}
	run := []string{"run", "--state-dir", state, "--workspace", work}
	done := make(chan error, 1)
	go func() { done <- cli(ctx, run, nil) }()
	f := protocol(t)
	f.Hello["hostname"], _ = os.Hostname()
	f.Hello["workspace"] = work
	f.Hello["nodeVersion"] = version
	read := func(conn *websocket.Conn) []byte {
		t.Helper()
		typ, b, err := conn.Read(ctx)
		if typ != websocket.MessageText || err != nil {
			t.Fatal("expected text", err)
		}
		return b
	}
	write := func(conn *websocket.Conn, b []byte) {
		t.Helper()
		if err := conn.Write(ctx, websocket.MessageText, b); err != nil {
			t.Fatal(err)
		}
	}
	connect := func() *websocket.Conn {
		t.Helper()
		select {
		case <-ctx.Done():
			t.Fatal("timed out waiting for daemon")
		case err := <-done:
			t.Fatalf("daemon stopped: %v", err)
		case conn := <-sockets:
			t.Cleanup(func() { conn.CloseNow() })
			var hello map[string]any
			if json.Unmarshal(read(conn), &hello) != nil || !reflect.DeepEqual(hello, f.Hello) {
				t.Fatalf("hello: %v", hello)
			}
			if string(read(conn)) != "ping" {
				t.Fatal("expected text ping")
			}
			write(conn, []byte("pong"))
			return conn
		}
		return nil
	}
	conn := connect()
	for i, req := range f.Requests {
		write(conn, req)
		var resp object
		want := f.Responses[i]
		if json.Unmarshal(read(conn), &resp) != nil || resp["type"] != "rpc_response" || resp["id"] != want["id"] || resp["method"] != want["method"] || resp["ok"] != want["ok"] {
			t.Fatalf("RPC %d: %v", i, resp)
		}
	}
	write(conn, []byte(`{"type":"rpc_request","method":"exec","id":"slow","params":{"command":"printf x >> counter; sleep 3; touch stale"}}`))
	// Observe a live command before disconnecting the server's old epoch.
	for {
		write(conn, []byte(`{"type":"rpc_request","method":"stat","id":"probe","params":{"path":"counter"}}`))
		var probe struct {
			ID     string
			Result struct{ Exists bool }
		}
		if json.Unmarshal(read(conn), &probe) != nil || probe.ID != "probe" {
			t.Fatal("concurrent probe failed")
		}
		if probe.Result.Exists {
			break
		}
		time.Sleep(time.Millisecond * 5)
	}
	conn.CloseNow()
	conn = connect()
	write(conn, []byte(`{"type":"rpc_request","method":"read","id":"check","params":{"path":"counter"}}`))
	var check struct {
		ID     string
		Result struct{ Content string }
	}
	if json.Unmarshal(read(conn), &check) != nil || check.ID != "check" || check.Result.Content != "x" {
		t.Fatal("stale response or replay after disconnect")
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown blocked")
	}
	if _, err := os.Stat(filepath.Join(work, "stale")); !os.IsNotExist(err) {
		t.Error("disconnected command ran to completion")
	}
}
