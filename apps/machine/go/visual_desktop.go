package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
)

const xAuth = "MIT-MAGIC-COOKIE-1"

// Xvfb selects and binds a free display itself (-displayfd). The wildcard
// Xauthority record lives ONLY in the newly created private session home.
func createXAuthority(home string, cookie []byte) (string, error) {
	var auth bytes.Buffer
	auth.Write([]byte{0xff, 0xff}) // FamilyWild; display is not allocated yet.
	for _, part := range [][]byte{nil, nil, []byte(xAuth), cookie} {
		binary.Write(&auth, binary.BigEndian, uint16(len(part)))
		auth.Write(part)
	}
	path := filepath.Join(home, ".Xauthority")
	return path, os.WriteFile(path, auth.Bytes(), 0600)
}

func ownedDisplay(ctx context.Context, display string, pid int) (*net.UnixConn, error) {
	// Only a socket owned by the exact Xvfb child can receive even the
	// authentication handshake. Never fall back to TCP, DISPLAY or Wayland.
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "unix", "/tmp/.X11-unix/X"+display)
	if err != nil {
		return nil, err
	}
	unix := conn.(*net.UnixConn)
	raw, err := unix.SyscallConn()
	var peer *syscall.Ucred
	if err == nil {
		err = raw.Control(func(fd uintptr) { peer, _ = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED) })
	}
	if err != nil || peer == nil || int(peer.Pid) != pid || int(peer.Uid) != os.Geteuid() {
		unix.Close()
		return nil, visualUnavailable
	}
	return unix, nil
}

func (d *visualDevice) display(ctx context.Context) (*virtualDesktop, error) {
	if d.desktop != nil {
		select {
		case <-d.desktop.done:
			d.desktop = nil
		default:
			return d.desktop, nil
		}
	}
	home, err := visualHome(d.dir, true)
	if err != nil {
		return nil, err
	}
	var cookie [16]byte
	rand.Read(cookie[:])
	auth, err := createXAuthority(home, cookie[:])
	if err != nil {
		os.RemoveAll(home)
		return nil, err
	}
	read, write, err := os.Pipe()
	if err != nil {
		os.RemoveAll(home)
		return nil, err
	}
	defer read.Close()
	server := visualCommand(home, d.xvfb, "-displayfd", "3", "-screen", "0", "1280x720x24", "-nolisten", "tcp", "-noreset", "-auth", auth)
	server.ExtraFiles = []*os.File{write}
	err = server.Start()
	write.Close()
	if err != nil {
		os.RemoveAll(home)
		return nil, err
	}
	started := false
	defer func() {
		if !started {
			server.Process.Kill()
			server.Wait()
			os.RemoveAll(home)
		}
	}()
	if read.SetReadDeadline(visualDeadline(ctx)) != nil {
		return nil, visualUnavailable
	}
	var number [12]byte
	n, err := read.Read(number[:])
	if err != nil || n < 2 || number[n-1] != '\n' {
		return nil, visualUnavailable
	}
	display := string(number[:n-1])
	if _, err = strconv.ParseUint(display, 10, 16); err != nil {
		return nil, visualUnavailable
	}
	conn, err := ownedDisplay(ctx, display, server.Process.Pid)
	if err != nil {
		return nil, err
	}
	v := &virtualDesktop{conn: conn, done: make(chan struct{})}
	if err = v.connect(ctx, cookie[:]); err != nil {
		conn.Close()
		return nil, err
	}
	session := visualCommand(home, d.dbus, "--", d.app)
	session.Env = append(session.Env, "DISPLAY=:"+display, "XAUTHORITY="+auth, "XDG_SESSION_TYPE=x11", "GDK_BACKEND=x11", "XDG_CURRENT_DESKTOP=XFCE")
	if err = session.Start(); err != nil {
		conn.Close()
		return nil, err
	}
	started = true
	// The desktop persists across view reconnects. When either process exits,
	// tear down its sibling; never reconnect this surface to a reused display.
	var stopOnce sync.Once
	v.stopProcesses = func() {
		stopOnce.Do(func() {
			conn.Close()
			_ = server.Process.Kill()
			_ = session.Process.Kill()
		})
	}
	finished := make(chan struct{}, 2)
	go func() { server.Wait(); finished <- struct{}{} }()
	go func() { session.Wait(); finished <- struct{}{} }()
	go func() {
		<-finished
		v.stopProcesses()
		<-finished
		os.RemoveAll(home)
		close(v.done)
	}()
	d.desktop = v
	return v, nil
}

// Initial X11 setup packets use 4-byte aligned names and cookie data.
func xHandshake(cookie []byte) []byte {
	b := make([]byte, 12)
	b[0] = 'l'
	b[2] = 11
	b[6] = byte(len(xAuth))
	b[8] = byte(len(cookie))
	b = append(b, xAuth...)
	b = append(b, make([]byte, (-len(b))&3)...)
	return append(b, cookie...)
}

func (v *virtualDesktop) connect(ctx context.Context, cookie []byte) error {
	if v.conn.SetDeadline(visualDeadline(ctx)) != nil {
		return visualUnavailable
	}
	if _, err := v.conn.Write(xHandshake(cookie)); err != nil {
		return visualUnavailable
	}
	var prefix [8]byte
	if _, err := io.ReadFull(v.conn, prefix[:]); err != nil || prefix[0] != 1 {
		return visualUnavailable
	}
	setup := make([]byte, int(xOrder.Uint16(prefix[6:]))*4)
	if _, err := io.ReadFull(v.conn, setup); err != nil || len(setup) < 32 || setup[20] != 1 || setup[22] != 0 {
		return visualUnavailable
	}
	formats := 32 + ((int(xOrder.Uint16(setup[16:])) + 3) &^ 3)
	rootOffset := formats + 8*int(setup[21])
	if rootOffset+40 > len(setup) {
		return visualUnavailable
	}
	root := setup[rootOffset:]
	if xOrder.Uint16(root[20:]) != viewWidth || xOrder.Uint16(root[22:]) != viewHeight || root[38] != 24 {
		return visualUnavailable
	}
	v.root = xOrder.Uint32(root)
	for i := formats; i < rootOffset; i += 8 {
		if setup[i] == 24 && setup[i+1] != 32 {
			return visualUnavailable
		}
	}
	query := make([]byte, 16)
	query[0], query[4] = 98, 5 // QueryExtension
	copy(query[8:], "XTEST")
	reply, err := v.exchange(query)
	if err != nil || reply[8] == 0 || reply[9] < 128 {
		return visualUnavailable
	}
	v.xtest = reply[9]
	return v.keyboard(setup[26], setup[27])
}
