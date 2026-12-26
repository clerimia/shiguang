package main

import (
	"encoding/json"
	"os"
	"reflect"
	"syscall"
	"testing"
	"time"
)

type fixture struct {
	Hello     map[string]any
	Requests  []json.RawMessage
	Responses []map[string]any
}

func protocol(t *testing.T) fixture {
	return protocolFixture(t, "protocol.json")
}

func protocolFixture(t *testing.T, name string) fixture {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	var f fixture
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	return f
}

func workspace(t *testing.T) *os.Root {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	r, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	return r
}

func rpc(t *testing.T, r *os.Root, frame string) map[string]any {
	t.Helper()
	var req request
	if err := json.Unmarshal([]byte(frame), &req); err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(dispatch(t.Context(), r, req))
	if err != nil {
		t.Fatal(err)
	}
	var resp map[string]any
	if err := json.Unmarshal(b, &resp); err != nil {
		t.Fatal(err)
	}
	return resp
}

func TestWorkspaceConfinementAndLimits(t *testing.T) {
	root := workspace(t)
	outside := t.TempDir()
	if err := os.WriteFile(outside+"/file", []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, root.Name()+"/link"); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(outside+"/file", root.Name()+"/hard"); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(root.Name()+"/pipe", 0600); err != nil {
		t.Fatal(err)
	}
	call := func(method, params string) object {
		return rpc(t, root, `{"type":"rpc_request","id":"r","method":"`+method+`","params":`+params+`}`)
	}
	for _, test := range []struct{ method, params, code string }{
		{"read", `{"path":"link/file"}`, "PATH_OUTSIDE_WORKSPACE"},
		{"stat", `{"path":"link/file"}`, "PATH_OUTSIDE_WORKSPACE"},
		{"exec", `{"command":"pwd","cwd":"link"}`, "PATH_OUTSIDE_WORKSPACE"},
		{"list", `{"path":"link"}`, "PATH_OUTSIDE_WORKSPACE"},
		{"read_artifact_bytes", `{"path":"hard"}`, "PATH_OUTSIDE_WORKSPACE"},
		{"read", `{"path":"pipe"}`, "PATH_OUTSIDE_WORKSPACE"},
		{"write", `{"path":"link/file","content":"bad"}`, "PATH_OUTSIDE_WORKSPACE"},
		{"write", `{"path":"hard","append":true,"content":"bad"}`, "PATH_OUTSIDE_WORKSPACE"},
		{"read", `{"path":"/etc/passwd"}`, "PATH_OUTSIDE_WORKSPACE"},
		{"read", `{"path":"missing"}`, "NOT_FOUND"},
		{"read", `{"path":"."}`, "IS_DIRECTORY"},
		{"read", `{"path":"missing","maxBytes":1048577}`, "BAD_REQUEST"},
		{"exec", `{"command":"pwd","timeoutMs":120001}`, "BAD_REQUEST"},
		{"exec", `{"command":"pwd","timeoutMs":null}`, "BAD_REQUEST"},
		{"exec", `{"command":"pwd","maxOutputBytes":262145}`, "BAD_REQUEST"},
		{"list", `{"recursive":true,"maxEntries":2001}`, "BAD_REQUEST"},
		{"write", `{"path":"missing","content":null}`, "BAD_REQUEST"},
		{"write", `{"path":"missing","encoding":"base64","content":"@"}`, "BAD_REQUEST"},
		{"write", `{"path":"d/file","content":"test","createDirs":false}`, "NOT_FOUND"},
	} {
		got := call(test.method, test.params)
		if got["ok"] != false || got["error"].(object)["code"] != test.code {
			t.Errorf("%s %s: %v", test.method, test.params, got)
		}
	}
	if data, err := os.ReadFile(outside + "/file"); err != nil || string(data) != "private" {
		t.Fatal("modified external file")
	}
	call("write", `{"path":"d/a","content":"z"}`)
	call("write", `{"path":"d/a","content":"Yg==","encoding":"base64","append":true}`)
	if got := call("read", `{"path":"d/a","encoding":"base64"}`); got["result"].(object)["content"] != "emI=" {
		t.Fatalf("append/read: %v", got)
	}
	if got := call("read_artifact_bytes", `{"path":"d/a","maxBytes":1}`); got["error"].(object)["code"] != "TOO_LARGE" {
		t.Fatal(got)
	}
	if got := call("list", `{"recursive":true,"maxEntries":1}`); got["result"].(object)["truncated"] != true {
		t.Fatal(got)
	}
	if got := call("stat", `{"path":"missing"}`); got["result"].(object)["exists"] != false {
		t.Fatal(got)
	}
}

func TestExecProtocol(t *testing.T) {
	f := protocol(t)
	root := workspace(t)
	if err := root.Mkdir("d", 0700); err != nil {
		t.Fatal(err)
	}
	got := rpc(t, root, string(f.Requests[5]))
	if got["ok"] != true {
		t.Fatalf("exec: %v", got)
	}
	result := got["result"].(object)
	if result["durationMs"].(float64) < 0 {
		t.Fatal("negative elapsed time")
	}
	result["durationMs"] = float64(1)
	if !reflect.DeepEqual(got, f.Responses[5]) {
		t.Fatalf("unexpected exec result: %v", got)
	}
	t.Setenv("MACHINE_TOKEN", sampleToken)
	t.Setenv("INHERITED", "no")
	frame := `{"type":"rpc_request","id":"exec","method":"exec","params":{"command":"printf '%s' \"$MACHINE_TOKEN$INHERITED$SECRET$OK$HOME\"; head -c 4096 /dev/zero >&2; exit 7","env":{"SECRET":"hidden","OK":"yes","HOME":"/"},"cwd":"d","maxOutputBytes":1024}}`
	result = rpc(t, root, frame)["result"].(object)
	if result["exitCode"] != float64(7) || result["stdout"] != "yes"+root.Name()+"/d" || len(result["stderr"].(string)) != 1024 || result["truncated"] != true {
		t.Fatalf("unexpected capped exec: %v", result)
	}
	frame = `{"type":"rpc_request","id":"exec","method":"exec","params":{"command":"(trap '' TERM; sleep 0.4; touch survived) & wait","timeoutMs":100}}`
	result = rpc(t, root, frame)["result"].(object)
	if result["timedOut"] != true || result["exitCode"] != nil || result["signal"] != "SIGKILL" {
		t.Fatalf("unexpected timeout: %v", result)
	}
	time.Sleep(450 * time.Millisecond)
	if _, err := root.Stat("survived"); !os.IsNotExist(err) {
		t.Fatal("a descendant survived the timeout")
	}
}

func TestFileProtocol(t *testing.T) {
	f := protocol(t)
	root := workspace(t)
	for i, frame := range f.Requests {
		want := f.Responses[i]
		if want["method"] == "exec" {
			continue
		}
		got := rpc(t, root, string(frame))
		if got["ok"] == true {
			result := got["result"].(map[string]any)
			switch got["method"] {
			case "stat":
				st, _ := root.Stat(".")
				if result["sizeBytes"] != float64(st.Size()) {
					t.Fatal("incorrect directory size")
				}
				result["sizeBytes"] = float64(4096)
			case "list":
				result = result["entries"].([]any)[0].(map[string]any)
			}
			if stamp, ok := result["modifiedAt"]; ok {
				if _, err := time.Parse(time.RFC3339Nano, stamp.(string)); err != nil {
					t.Fatal(err)
				}
				result["modifiedAt"] = "2026-01-01T00:00:00Z"
			}
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("%s: got %#v, want %#v", frame, got, want)
		}
	}
}
