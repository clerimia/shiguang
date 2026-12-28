package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"testing"
)

// testdata/compatibility.json is also evaluated by packages/shared with Zod.
type compatibilityFixture struct {
	Protocol struct{ Minimum, Maximum int }
	Client   struct{ Minimum, Recommended string }
	Versions []struct{ NodeVersion, Status string }
	Releases []struct {
		Name, Current, Offered string
		Update                 bool
	}
}

func compatibility(t *testing.T) compatibilityFixture {
	t.Helper()
	b, err := os.ReadFile("testdata/compatibility.json")
	if err != nil {
		t.Fatal(err)
	}
	var f compatibilityFixture
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	return f
}

func TestHelloStaysWithinSharedProtocolRange(t *testing.T) {
	f := compatibility(t)
	if protocolVersion < f.Protocol.Minimum || protocolVersion > f.Protocol.Maximum {
		t.Fatalf("hello protocol %d outside shared range %d..%d", protocolVersion, f.Protocol.Minimum, f.Protocol.Maximum)
	}
	if p, ok := protocol(t).Hello["protocolVersion"].(float64); !ok || int(p) != protocolVersion {
		t.Fatal("protocol.json hello must match the version this client sends")
	}
}

// The server classifies a client by the same canonical vX.Y.Z ordering this
// client uses to accept updates. Both must agree on every shared sample.
func TestClientVersionOrderingMatchesSharedPolicy(t *testing.T) {
	f := compatibility(t)
	minimum, okMin := releaseNumber(f.Client.Minimum)
	recommended, okRec := releaseNumber(f.Client.Recommended)
	if !okMin || !okRec {
		t.Fatal("shared policy versions must be canonical")
	}
	for _, row := range f.Versions {
		t.Run(row.NodeVersion, func(t *testing.T) {
			status := "unknown"
			if v, ok := releaseNumber(row.NodeVersion); ok {
				switch {
				case slices.Compare(v, minimum) < 0:
					status = "unsupported"
				case slices.Compare(v, recommended) < 0:
					status = "update_recommended"
				default:
					status = "current"
				}
			}
			if status != row.Status {
				t.Fatalf("got %s, want %s", status, row.Status)
			}
		})
	}
}

// An upgraded client must not follow a rolled-back instance to an older release.
func TestUpdateDecisionsMatchSharedReleases(t *testing.T) {
	old := version
	t.Cleanup(func() { version = old })
	const prefix = "https://mirror.invalid/releases/machine-"
	for _, row := range compatibility(t).Releases {
		t.Run(row.Name, func(t *testing.T) {
			version = row.Current
			s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				fmt.Fprintf(w, `{"version":%q,"baseUrl":%q}`, row.Offered, prefix+row.Offered)
			}))
			defer s.Close()
			if got := nextRelease(t.Context(), s.URL, prefix) != ""; got != row.Update {
				t.Fatalf("update %s -> %s: got %v, want %v", row.Current, row.Offered, got, row.Update)
			}
		})
	}
}

// A newer server may call methods or send parameters this client predates.
// It answers each request without dropping the connection or guessing.
func TestOlderClientAnswersNewerServerSafely(t *testing.T) {
	m := machineSession{root: workspace(t), device: &visualDevice{}}
	unknown := m.handle(t.Context(), request{Type: "rpc_request", ID: "future", Method: "future.method", Params: []byte(`{}`)}, capabilities)
	if unknown["ok"] != false || unknown["error"] != badRequest {
		t.Fatalf("unknown method: %v", unknown)
	}
	stat := m.handle(t.Context(), request{Type: "rpc_request", ID: "stat", Method: "stat", Params: []byte(`{"path":".","futureOption":true}`)}, capabilities)
	if stat["ok"] != true || stat["method"] != "stat" {
		t.Fatalf("additive parameter: %v", stat)
	}
}
