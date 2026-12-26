package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
)

func visualCommand(home, program string, args ...string) *exec.Cmd {
	cmd := exec.Command(program, args...)
	cmd.Dir = home
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LANG=C.UTF-8", "HOME=" + home, "XDG_CONFIG_HOME=" + home + "/.config", "XDG_DATA_HOME=" + home + "/.local/share", "XDG_CACHE_HOME=" + home + "/.cache", "XDG_RUNTIME_DIR=" + home + "/run", "TMPDIR=" + home + "/tmp"}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	return cmd
}

func privateVisualDir(path string) error {
	if err := os.Mkdir(path, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	root, err := openState(path)
	if err != nil {
		return err
	}
	return root.Close()
}

func visualHome(dir string, temporary bool) (string, error) {
	home := filepath.Join(dir, "browser")
	if temporary {
		var err error
		home, err = os.MkdirTemp(dir, "session-")
		if err != nil {
			return "", err
		}
	}
	for _, sub := range []string{".", "run", "tmp"} {
		if err := privateVisualDir(filepath.Join(home, sub)); err != nil {
			if temporary {
				_ = os.RemoveAll(home)
			}
			return "", err
		}
	}
	return home, nil
}

// Chromium's --remote-debugging-pipe uses NUL-framed JSON on inherited FDs
// 3 and 4. There is no TCP listener or externally supplied debugging endpoint.
type chromePipe struct {
	in, out *os.File
	scan    *bufio.Scanner
	process *os.Process
	done    chan struct{}
	seq     uint64
}

func newChromePipe(in, out *os.File) *chromePipe {
	s := bufio.NewScanner(out)
	s.Buffer(nil, 12<<20)
	s.Split(func(data []byte, atEOF bool) (int, []byte, error) {
		if i := bytes.IndexByte(data, 0); i >= 0 {
			return i + 1, data[:i], nil
		}
		return 0, nil, nil
	})
	return &chromePipe{in: in, out: out, scan: s, done: make(chan struct{})}
}

func launchChrome(exe, home string, temporary bool) (*chromePipe, error) {
	profile := filepath.Join(home, "profile")
	if err := privateVisualDir(profile); err != nil {
		return nil, err
	}
	read, in, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer read.Close()
	out, write, err := os.Pipe()
	if err != nil {
		in.Close()
		return nil, err
	}
	defer write.Close()
	cmd := visualCommand(home, exe, "--headless", "--remote-debugging-pipe", "--user-data-dir="+profile, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync", "--disable-background-networking", "--disable-session-crashed-bubble", "--disable-dev-shm-usage", "about:blank")
	cmd.ExtraFiles = []*os.File{read, write}
	if err = cmd.Start(); err != nil {
		in.Close()
		out.Close()
		return nil, err
	}
	pipe := newChromePipe(in, out)
	pipe.process = cmd.Process
	go func() {
		defer close(pipe.done)
		cmd.Wait()
		in.Close()
		out.Close()
		if temporary {
			os.RemoveAll(home)
		}
	}()
	return pipe, nil
}

func startPage(ctx context.Context, exe, dir string, temporary bool) (*browserPage, error) {
	home, err := visualHome(dir, temporary)
	if err != nil {
		return nil, err
	}
	pipe, err := launchChrome(exe, home, temporary)
	if err != nil {
		if temporary {
			os.RemoveAll(home)
		}
		return nil, err
	}
	p := &browserPage{pipe: pipe, name: "Persistent"}
	params := object{"url": "about:blank"}
	if temporary {
		p.name = "Temporary"
		var space struct{ BrowserContextID string }
		if pipe.call(ctx, "", "Target.createBrowserContext", object{"disposeOnDetach": true}, &space) != nil || space.BrowserContextID == "" {
			pipe.close()
			return nil, visualUnavailable
		}
		params["browserContextId"] = space.BrowserContextID
	}
	var target struct{ TargetID string }
	var attach struct{ SessionID string }
	if pipe.call(ctx, "", "Target.createTarget", params, &target) != nil || target.TargetID == "" || pipe.call(ctx, "", "Target.attachToTarget", object{"targetId": target.TargetID, "flatten": true}, &attach) != nil || attach.SessionID == "" {
		pipe.close()
		return nil, visualUnavailable
	}
	p.session = attach.SessionID
	if p.call(ctx, "Emulation.setDeviceMetricsOverride", object{"width": viewWidth, "height": viewHeight, "mobile": false, "deviceScaleFactor": 1}, nil) != nil || p.call(ctx, "Page.setDownloadBehavior", object{"behavior": "deny"}, nil) != nil {
		pipe.close()
		return nil, visualUnavailable
	}
	return p, nil
}

func (p *chromePipe) stopped() bool {
	select {
	case <-p.done:
		return true
	default:
		return false
	}
}

func (p *chromePipe) close() {
	if p.stopped() {
		return
	}
	// Give Chromium time to flush the persistent profile before forcing exit.
	p.in.Close()
	select {
	case <-p.done:
	case <-time.After(2 * time.Second):
		p.process.Kill()
		<-p.done
	}
}

func visualDeadline(ctx context.Context) time.Time {
	deadline := time.Now().Add(5 * time.Second)
	if end, ok := ctx.Deadline(); ok && end.Before(deadline) {
		return end
	}
	return deadline
}

// Serialized per page. Only responses for this command and target are consumed;
// events and messages for other targets are never exposed as RPC output.
func (p *chromePipe) call(ctx context.Context, session, method string, params object, result any) error {
	if ctx.Err() != nil || p.stopped() {
		return visualUnavailable
	}
	p.seq++
	msg := object{"id": p.seq, "method": method, "params": params}
	if session != "" {
		msg["sessionId"] = session
	}
	data, err := json.Marshal(msg)
	deadline := visualDeadline(ctx)
	if err != nil || p.in.SetWriteDeadline(deadline) != nil || p.out.SetReadDeadline(deadline) != nil {
		return visualUnavailable
	}
	if _, err = p.in.Write(append(data, 0)); err == nil {
		for p.scan.Scan() {
			var response struct {
				ID            uint64
				SessionID     string
				Result, Error json.RawMessage
			}
			if json.Unmarshal(p.scan.Bytes(), &response) != nil {
				break
			}
			if response.ID != p.seq || response.SessionID != session {
				continue
			}
			if response.Error != nil || response.Result == nil || (result != nil && json.Unmarshal(response.Result, result) != nil) {
				return visualUnavailable
			}
			return nil
		}
	}
	// An interrupted write or read invalidates framing; never retry a command.
	p.close()
	return visualUnavailable
}
