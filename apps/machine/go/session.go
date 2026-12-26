package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"sync"
	"time"
)

// The lock covers each operation, not the lifetime of the socket. Maintenance
// never queues behind a command: the operator gets an explicit busy result.
type machineSession struct {
	root        *os.Root
	credentials credentials
	maintenance bool
	work        sync.RWMutex
}

var busy = errors.New("machine busy")

func (m *machineSession) maintain(action string) error {
	if !m.maintenance {
		return badRequest
	}
	if !m.work.TryLock() {
		return busy
	}
	defer m.work.Unlock()
	if maintenancePending() || visualBusy() {
		return busy
	}
	switch action {
	case "update", "uninstall", "disable_updates", "enable_updates":
		return requestMaintenance(action)
	default:
		return badRequest
	}
}

func (m *machineSession) watchUpdates(ctx context.Context) {
	timer := time.NewTimer(3 * time.Minute)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			next := 6 * time.Hour
			if updatesEnabled() && !maintenancePending() && checkUpdate(ctx, m.credentials.Origin) && ctx.Err() == nil {
				// A user may have disabled updates during the network check.
				if updatesEnabled() && m.maintain("update") != nil {
					next = 5 * time.Minute
				}
			}
			timer.Reset(next)
		}
	}
}

func (m *machineSession) handle(ctx context.Context, req request, features []string) object {
	result := object{"type": "rpc_response", "id": req.ID, "ok": false}
	if !slices.Contains(features, req.Method) {
		result["error"] = badRequest
		return result
	}
	result["method"] = req.Method
	if req.Method == "maintenance" {
		var in struct {
			Action string `json:"action"`
		}
		if json.Unmarshal(req.Params, &in) != nil {
			result["error"] = badRequest
			return result
		}
		if err := m.maintain(in.Action); err != nil {
			result["error"] = rpcError{"EXEC_FAILED", "maintenance unavailable or machine busy"}
			return result
		}
		result["ok"] = true
		result["result"] = object{"accepted": true}
		return result
	}
	if !m.work.TryRLock() {
		result["error"] = rpcError{"EXEC_FAILED", "machine busy"}
		return result
	}
	defer m.work.RUnlock()
	if m.maintenance && maintenancePending() && req.Method != "stat" && req.Method != "view.release" {
		result["error"] = rpcError{"EXEC_FAILED", "maintenance in progress"}
		return result
	}
	switch req.Method {
	case "browser", "browser.view", "desktop.open", "view.release":
		value, err := visualRPC(ctx, m.credentials, req)
		if err != nil {
			result["error"] = classify(err)
			return result
		}
		result["ok"] = true
		result["result"] = value
		return result
	default:
		return dispatch(ctx, m.root, req)
	}
}
