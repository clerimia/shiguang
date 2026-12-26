package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

var (
	envKey    = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]*$`)
	sensitive = regexp.MustCompile(`(?i)KEY|TOKEN|SECRET|PASS(WD|WORD|CODE)|CREDENTIAL|AUTH|COOKIE|PRIVATE|DATABASE_URL|API_|^LD_|^BASH_ENV$|^ENV$`)
)

func commandEnv(home string, extra map[string]string) []string {
	env := []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + home}
	for _, name := range []string{"LANG", "LC_ALL", "TERM", "TZ"} {
		if val, ok := os.LookupEnv(name); ok {
			env = append(env, name+"="+val)
		}
	}
	for key, val := range extra {
		if key != "HOME" && envKey.MatchString(key) && !sensitive.MatchString(key) {
			env = append(env, key+"="+val)
		}
	}
	return env
}

// Keep draining the pipes after the limit so the child cannot block on output.
type limitedOutput struct {
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (o *limitedOutput) Write(p []byte) (int, error) {
	n := min(len(p), o.limit-o.buf.Len())
	o.buf.Write(p[:n])
	if n < len(p) {
		o.truncated = true
	}
	return len(p), nil
}

func execute(ctx context.Context, root *os.Root, raw json.RawMessage) (object, error) {
	var p struct {
		Command, Cwd              string
		TimeoutMs, MaxOutputBytes int
		Env                       map[string]string
	}
	p.TimeoutMs, p.MaxOutputBytes = 30000, 65536
	if json.Unmarshal(raw, &p) != nil || strings.TrimSpace(p.Command) == "" || utf8.RuneCountInString(p.Command) > 16384 || p.TimeoutMs < 100 || p.TimeoutMs > 120000 || p.MaxOutputBytes < 1024 || p.MaxOutputBytes > 262144 {
		return nil, badRequest
	}
	if p.Cwd == "" {
		p.Cwd = "."
	}
	path, err := localPath(root, p.Cwd)
	if err != nil {
		return nil, err
	}
	// Hold the resolved directory until fork/chdir to avoid a symlink swap.
	// This confines the initial cwd only: a shell has the service account's rights.
	cwd, err := root.OpenFile(path, os.O_RDONLY|syscall.O_DIRECTORY, 0)
	if err != nil {
		return nil, err
	}
	defer cwd.Close()
	cmd := exec.Command("/bin/sh", "-c", p.Command)
	cmd.Dir = fmt.Sprintf("/proc/self/fd/%d", cwd.Fd())
	cmd.Env = commandEnv(filepath.Join(root.Name(), path), p.Env)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	stdout, stderr := &limitedOutput{limit: p.MaxOutputBytes}, &limitedOutput{limit: p.MaxOutputBytes}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	// Bound the wait even if a detached child keeps an inherited pipe open.
	cmd.WaitDelay = time.Second
	start := time.Now()
	ctx, cancel := context.WithTimeout(ctx, time.Duration(p.TimeoutMs)*time.Millisecond)
	defer cancel()
	if ctx.Err() != nil || cmd.Start() != nil {
		return nil, rpcError{"EXEC_FAILED", "cannot start command"}
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	timedOut := false
	select {
	case err = <-done:
	case <-ctx.Done():
		timedOut = errors.Is(ctx.Err(), context.DeadlineExceeded)
		syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		err = <-done
	}
	if errors.Is(err, exec.ErrWaitDelay) {
		syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		return nil, rpcError{"EXEC_FAILED", "command left output pipes open"}
	}
	var code, signal any
	status := cmd.ProcessState.Sys().(syscall.WaitStatus)
	if status.Signaled() {
		signal = status.Signal().String()
		if status.Signal() == syscall.SIGKILL {
			signal = "SIGKILL"
		}
	} else {
		code = status.ExitStatus()
	}
	return object{"exitCode": code, "signal": signal, "stdout": stdout.buf.String(), "stderr": stderr.buf.String(), "durationMs": time.Since(start).Milliseconds(), "timedOut": timedOut, "truncated": stdout.truncated || stderr.truncated}, nil
}
