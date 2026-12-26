package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const credentialsFile = "credentials.json"
const wsPath = "/api/machine/ws"

type credentials struct {
	Origin string `json:"origin"`
	NodeID string `json:"node_id"`
	Token  string `json:"token"`
	WSPath string `json:"ws_path"`
}

var (
	directClient = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	errPrivate   = errors.New("expected private state directory (0700) and credentials.json (0600) owned by this user")
	errInvalid   = errors.New("invalid machine credentials")
	errPair      = errors.New("pairing failed; check the instance and pairing code")
	nodePattern  = regexp.MustCompile(`^[a-zA-Z0-9_.-]{1,128}$`)
	tokenPattern = regexp.MustCompile(`^[!-~]+$`)
	codePattern  = regexp.MustCompile(`^[!-~]{24,128}$`)
)

func normalizeOrigin(raw string) (string, error) {
	u, err := url.Parse(raw)
	invalid := errors.New("expected an HTTPS origin (HTTP only on loopback)")
	if err != nil || u.Hostname() == "" || u.User != nil || strings.ContainsAny(raw, "?#%\\") || u.Path != "" && u.Path != "/" || strings.HasSuffix(u.Host, ":") {
		return "", invalid
	}
	host := strings.ToLower(u.Hostname())
	if u.Scheme != "https" && !(u.Scheme == "http" && (host == "localhost" || net.ParseIP(host).IsLoopback())) {
		return "", invalid
	}
	if strings.Contains(host, ":") {
		if net.ParseIP(host) == nil {
			return "", invalid
		}
		host = "[" + host + "]"
	}
	if u.Port() != "" {
		port, err := strconv.Atoi(u.Port())
		if err != nil || port < 1 || port > 65535 {
			return "", invalid
		}
		if !(u.Scheme == "https" && port == 443 || u.Scheme == "http" && port == 80) {
			host += ":" + strconv.Itoa(port)
		}
	}
	return u.Scheme + "://" + host, nil
}

func hostname() string {
	h, _ := os.Hostname()
	if strings.TrimSpace(h) == "" {
		return "linux"
	}
	return h
}

func (c credentials) valid() bool {
	origin, err := normalizeOrigin(c.Origin)
	return err == nil && c.Origin == origin && nodePattern.MatchString(c.NodeID) && len(c.Token) >= 16 && len(c.Token) <= 1024 && tokenPattern.MatchString(c.Token) && c.WSPath == wsPath
}

func openState(dir string) (*os.Root, error) {
	dir = filepath.Clean(dir)
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0700 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return nil, errPrivate
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, errPrivate
	}
	if actual, err := root.Stat("."); err != nil || !os.SameFile(info, actual) {
		root.Close()
		return nil, errPrivate
	}
	return root, nil
}

func readCredentials(root *os.Root) (credentials, error) {
	var c credentials
	info, err := root.Lstat(credentialsFile)
	if errors.Is(err, os.ErrNotExist) {
		return c, os.ErrNotExist
	}
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) || info.Sys().(*syscall.Stat_t).Nlink != 1 {
		return c, errPrivate
	}
	f, err := root.OpenFile(credentialsFile, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return c, errPrivate
	}
	defer f.Close()
	if actual, err := f.Stat(); err != nil || !os.SameFile(info, actual) {
		return c, errPrivate
	}
	data, err := io.ReadAll(io.LimitReader(f, 8193))
	if err != nil || len(data) > 8192 || json.Unmarshal(data, &c) != nil || !c.valid() {
		return credentials{}, errInvalid
	}
	return c, nil
}

func redeem(ctx context.Context, origin, code string) (credentials, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	var c credentials
	body, _ := json.Marshal(map[string]string{"pairing_code": code, "hostname": hostname()})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, origin+"/api/machine/pair", bytes.NewReader(body))
	if err != nil {
		return c, errPair
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := directClient.Do(req)
	if err != nil {
		return c, errPair
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return c, errPair
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 8193))
	if err != nil || len(data) > 8192 || json.Unmarshal(data, &c) != nil {
		return c, errPair
	}
	c.Origin = origin // The instance cannot redirect future Bearer connections.
	if !c.valid() {
		return credentials{}, errPair
	}
	return c, nil
}

func pair(ctx context.Context, dir, raw string, replace bool, in io.Reader) error {
	origin, err := normalizeOrigin(raw)
	if err != nil {
		return err
	}
	if os.MkdirAll(dir, 0700) != nil {
		return errPrivate
	}
	root, err := openState(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	// Serialize check + redemption, not just publication of the one-use result.
	lock, err := root.Open(".")
	if err != nil {
		return errPrivate
	}
	defer lock.Close()
	if syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		return errors.New("cannot lock state directory for pairing")
	}
	existing, err := readCredentials(root)
	if err == nil && !replace {
		if existing.Origin != origin {
			return errors.New("paired with another instance; explicit --replace required")
		}
		return nil
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) && !(replace && errors.Is(err, errInvalid)) {
		return err
	}
	scanner := bufio.NewScanner(io.LimitReader(in, 256))
	if !scanner.Scan() || !codePattern.MatchString(scanner.Text()) {
		return errors.New("expected a pairing code on stdin")
	}
	// Check writability before consuming the code. Publish only a complete file.
	tmp := ".credentials-" + rand.Text()
	f, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return errPrivate
	}
	defer root.Remove(tmp)
	defer f.Close()
	c, err := redeem(ctx, origin, scanner.Text())
	if err != nil {
		return err
	}
	if json.NewEncoder(f).Encode(c) != nil || f.Sync() != nil || f.Close() != nil || root.Rename(tmp, credentialsFile) != nil || lock.Sync() != nil {
		return errors.New("cannot save machine credentials")
	}
	return nil
}
