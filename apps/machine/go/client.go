package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"
)

const (
	pingInterval    = 30 * time.Second
	protocolVersion = 2
)

func realDir(dir string) (string, error) {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(abs)
}

func run(ctx context.Context, stateDir, workspace string, doctor bool) error {
	state, err := openState(stateDir)
	if err != nil {
		return err
	}
	defer state.Close()
	c, err := readCredentials(state)
	if err != nil {
		return fmt.Errorf("load credentials.json: %w", err)
	}
	statePath, err := realDir(stateDir)
	if err != nil {
		return err
	}
	if !doctor {
		if err = os.MkdirAll(workspace, 0700); err != nil {
			return err
		}
	}
	path, err := realDir(workspace)
	if err != nil {
		return err
	}
	if path == "/" || path == statePath || strings.HasPrefix(statePath, path+"/") || len(path) > 1024 {
		return errors.New("workspace must be a separate directory outside of which credentials are stored")
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return err
	}
	defer root.Close()
	if doctor {
		fmt.Printf("version=%s node=%s origin=%s workspace=%s (local checks only)\n", version, c.NodeID, c.Origin, path)
		return nil
	}
	device := newVisualDevice()
	defer device.close()
	delay := time.Second
	for ctx.Err() == nil {
		start := time.Now()
		reason := session(ctx, c, root, device, pingInterval)
		if ctx.Err() != nil {
			break
		}
		if time.Since(start) >= 2*pingInterval {
			delay = time.Second
		}
		wait := delay + rand.N(delay/4)
		log.Printf("%s; retrying in %s", reason, wait.Round(time.Millisecond))
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(wait):
		}
		delay = min(delay*2, time.Minute)
	}
	return nil
}

func send(ctx context.Context, conn *websocket.Conn, data []byte) error {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	return conn.Write(ctx, websocket.MessageText, data)
}

// A session owns exactly one epoch. No request, result or queue is reused
// across sockets. Wait for cancellation and child cleanup before redialing.
func session(parent context.Context, c credentials, root *os.Root, device *visualDevice, interval time.Duration) string {
	dialCtx, endDial := context.WithTimeout(parent, 15*time.Second)
	conn, resp, err := websocket.Dial(dialCtx, "ws"+strings.TrimPrefix(c.Origin, "http")+c.WSPath, &websocket.DialOptions{
		HTTPClient: directClient, HTTPHeader: http.Header{"Authorization": {"Bearer " + c.Token}},
	})
	endDial()
	if err != nil {
		if resp != nil {
			return fmt.Sprintf("upgrade failed (HTTP %d)", resp.StatusCode)
		}
		return "connection failed"
	}
	ctx, cancel := context.WithCancel(parent)
	var workers sync.WaitGroup
	defer func() { cancel(); conn.CloseNow(); workers.Wait(); device.disconnect() }()
	conn.SetReadLimit(16 << 20)
	features := append([]string{}, capabilities...)
	features = append(features, device.capabilities()...)
	machine := &machineSession{root: root, credentials: c, maintenance: maintenanceAvailable(), device: device}
	introduction := object{"type": "hello", "protocolVersion": protocolVersion, "hostname": hostname(), "platform": "linux", "nodeVersion": version, "workspace": root.Name()}
	if machine.maintenance {
		features = append(features, "maintenance")
		introduction["autoUpdate"] = updatesEnabled()
	}
	introduction["capabilities"] = features
	hello, _ := json.Marshal(introduction)
	if send(ctx, conn, hello) != nil || send(ctx, conn, []byte("ping")) != nil {
		return "handshake failed"
	}
	log.Print("connected; sent v2 hello")
	pong := make(chan struct{}, 1)
	workers.Go(func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		missed := 0
		for {
			select {
			case <-ctx.Done():
				return
			case <-pong:
				missed = 0
			case <-ticker.C:
				missed++
				if missed > 2 || send(ctx, conn, []byte("ping")) != nil {
					cancel()
					return
				}
			}
		}
	})
	if machine.maintenance {
		workers.Go(func() { machine.watchUpdates(ctx) })
	}
	slots := make(chan struct{}, 4)
	for {
		typ, b, err := conn.Read(ctx)
		if err != nil {
			return "disconnected"
		}
		if typ != websocket.MessageText {
			return "unexpected binary frame"
		}
		switch string(b) {
		case "pong":
			select {
			case pong <- struct{}{}:
			default:
			}
			continue
		case "ping":
			if send(ctx, conn, []byte("pong")) != nil {
				return "pong failed"
			}
			continue
		}
		var req request
		if json.Unmarshal(b, &req) != nil || req.Type != "rpc_request" || req.ID == "" || utf8.RuneCountInString(req.ID) > 128 {
			return "invalid RPC frame"
		}
		select {
		case slots <- struct{}{}:
			workers.Go(func() {
				defer func() { <-slots }()
				result := machine.handle(ctx, req, features)
				if ctx.Err() != nil {
					return
				}
				data, err := json.Marshal(result)
				if err != nil || send(ctx, conn, data) != nil {
					cancel()
				}
			})
		default:
			data, _ := json.Marshal(object{"type": "rpc_response", "id": req.ID, "ok": false, "error": rpcError{"INTERNAL_ERROR", "machine busy"}})
			if send(ctx, conn, data) != nil {
				return "cannot send RPC error"
			}
		}
	}
}
