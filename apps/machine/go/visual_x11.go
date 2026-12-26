package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"image"
	"image/jpeg"
	"io"
	"net"
	"sync"
	"unicode"
)

var xOrder = binary.LittleEndian

type virtualDesktop struct {
	mu            sync.Mutex
	conn          net.Conn
	done          chan struct{}
	root          uint32
	xtest         byte
	keys          map[uint32]xKey
	spare         []byte
	stopProcesses func()
}

func (v *virtualDesktop) stop() {
	if v.stopProcesses != nil {
		v.stopProcesses()
	}
}

type xKey struct {
	code  byte
	shift bool
}

// Only this small, fixed X11 subset is used on the owned connection. No X
// request, display address, window ID or keycode is accepted from the wire.
func (v *virtualDesktop) send(b []byte) error {
	xOrder.PutUint16(b[2:], uint16(len(b)/4))
	_, err := v.conn.Write(b)
	return err
}

func (v *virtualDesktop) exchange(b []byte) ([]byte, error) {
	if err := v.send(b); err != nil {
		return nil, err
	}
	var head [32]byte
	for {
		if _, err := io.ReadFull(v.conn, head[:]); err != nil {
			return nil, err
		}
		switch head[0] {
		case 0:
			return nil, visualUnavailable // X error
		case 1:
			n := xOrder.Uint32(head[4:])
			if n > viewWidth*viewHeight {
				return nil, visualUnavailable
			}
			response := make([]byte, 32+4*int(n))
			copy(response, head[:])
			_, err := io.ReadFull(v.conn, response[32:])
			return response, err
		case 34: // MappingNotify
		default:
			return nil, visualUnavailable
		}
	}
}

func (v *virtualDesktop) capture(ctx context.Context) ([]byte, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if ctx.Err() != nil || v.conn.SetDeadline(visualDeadline(ctx)) != nil {
		return nil, visualUnavailable
	}
	req := make([]byte, 20)
	req[0], req[1] = 73, 2 // GetImage, ZPixmap
	xOrder.PutUint32(req[4:], v.root)
	xOrder.PutUint16(req[12:], viewWidth)
	xOrder.PutUint16(req[14:], viewHeight)
	xOrder.PutUint32(req[16:], 0xffffffff)
	reply, err := v.exchange(req)
	if err != nil || len(reply) != 32+viewWidth*viewHeight*4 || reply[1] != 24 {
		return nil, visualUnavailable
	}
	pixels := reply[32:]
	for i := 0; i < len(pixels); i += 4 {
		pixels[i], pixels[i+2], pixels[i+3] = pixels[i+2], pixels[i], 255
	}
	img := image.RGBA{Pix: pixels, Stride: viewWidth * 4, Rect: image.Rect(0, 0, viewWidth, viewHeight)}
	var out bytes.Buffer
	err = jpeg.Encode(&out, &img, &jpeg.Options{Quality: 75})
	return out.Bytes(), err
}

func (v *virtualDesktop) keyboard(first, last byte) error {
	if first < 8 || last < first {
		return visualUnavailable
	}
	count := int(last) - int(first) + 1
	data, err := v.exchange([]byte{101, 0, 0, 0, first, byte(count), 0, 0}) // GetKeyboardMapping
	if err != nil || data[1] < 2 || len(data) != 32+count*int(data[1])*4 {
		return visualUnavailable
	}
	v.keys = make(map[uint32]xKey)
	for i := 0; i < count; i++ {
		row := data[32+i*int(data[1])*4:][:int(data[1])*4]
		code := first + byte(i)
		if bytes.Count(row, []byte{0}) == len(row) {
			v.spare = append(v.spare, code)
			continue
		}
		for col := 0; col < 2; col++ {
			sym := xOrder.Uint32(row[4*col:])
			if sym != 0 && v.keys[sym].code == 0 {
				v.keys[sym] = xKey{code, col == 1}
			}
		}
	}
	return nil
}

func (v *virtualDesktop) event(kind, detail byte, x, y int) error {
	b := make([]byte, 36)
	b[0], b[1], b[4], b[5] = v.xtest, 2, kind, detail // XTestFakeInput
	if kind == 6 {
		xOrder.PutUint32(b[12:], v.root)
		xOrder.PutUint16(b[24:], uint16(x))
		xOrder.PutUint16(b[26:], uint16(y))
	}
	return v.send(b)
}

func (v *virtualDesktop) press(kind, code byte) error {
	if code == 0 || v.event(kind, code, 0, 0) != nil {
		return visualUnavailable
	}
	return v.event(kind+1, code, 0, 0)
}

func (v *virtualDesktop) typeKey(key xKey) error {
	if !key.shift {
		return v.press(2, key.code)
	}
	shift := v.keys[0xffe1].code
	if shift == 0 || v.event(2, shift, 0, 0) != nil {
		return visualUnavailable
	}
	err := v.press(2, key.code)
	if v.event(3, shift, 0, 0) != nil {
		return visualUnavailable
	}
	return err
}

func (v *virtualDesktop) typeText(ctx context.Context, text string) error {
	// Map non-layout characters to Unicode keysyms on unused keys of this
	// private Xvfb only. Never use the system clipboard or interpret shortcuts.
	for i, r := range []rune(text) {
		if ctx.Err() != nil || unicode.IsControl(r) {
			return badRequest
		}
		sym := uint32(r)
		if sym > 255 {
			sym |= 0x01000000
		}
		key := v.keys[sym]
		if key.code == 0 {
			if len(v.spare) == 0 {
				return visualUnavailable
			}
			key.code = v.spare[i%len(v.spare)]
			mapping := []byte{100, 1, 0, 0, key.code, 1, 0, 0, 0, 0, 0, 0}
			xOrder.PutUint32(mapping[8:], sym)
			if v.send(mapping) != nil {
				return visualUnavailable
			}
		}
		if err := v.typeKey(key); err != nil {
			return err
		}
	}
	return nil
}

func (v *virtualDesktop) input(ctx context.Context, in viewInput) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	if ctx.Err() != nil || v.conn.SetDeadline(visualDeadline(ctx)) != nil {
		return visualUnavailable
	}
	var err error
	switch in.Type {
	case "click":
		if v.event(6, 0, int(in.X*(viewWidth-1)), int(in.Y*(viewHeight-1))) != nil {
			return visualUnavailable
		}
		err = v.press(4, 1)
	case "scroll":
		button, delta := byte(5), in.Delta
		if delta < 0 {
			button, delta = 4, -delta
		}
		for ; delta > 0 && err == nil; delta -= 100 {
			err = v.press(4, button)
		}
	case "key":
		err = v.typeKey(v.keys[viewKeys[in.Key].symbol])
	case "text":
		err = v.typeText(ctx, in.Text)
	default:
		return badRequest
	}
	if err != nil {
		return err
	}
	// GetInputFocus is a barrier: release waits for all prior XTEST requests.
	_, err = v.exchange([]byte{43, 0, 0, 0})
	return err
}
