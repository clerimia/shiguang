package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"math"
	"net/url"
	"strings"
	"sync"
)

// Each space owns one process and one attached target. All page commands,
// including screenshots, use its immutable flattened CDP session, never the
// active tab or the result of an enumeration of existing browser targets.
type browserPage struct {
	mu            sync.Mutex
	pipe          *chromePipe
	session, name string
	refs          map[string]pageRef
}

type pageRef struct {
	id   int
	role string
}

func (d *visualDevice) page(ctx context.Context, id int) (*browserPage, error) {
	p := d.pages[id-1]
	if p == nil || p.pipe.stopped() {
		var err error
		p, err = startPage(ctx, d.chrome, d.dir, id == 2)
		if err != nil {
			return nil, visualUnavailable
		}
		d.pages[id-1] = p
	}
	return p, nil
}

func pageURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && (u.Scheme == "https" || u.Scheme == "http") && u.User == nil && u.Hostname() != "" && !strings.ContainsAny(raw, "\\\r\n\t")
}

func (d *visualDevice) browser(ctx context.Context, raw []byte) (object, error) {
	var b struct {
		Action, URL, Ref, Owner string
		SpaceID                 int
		Name, Text              *string
		UserControl             bool
	}
	b.SpaceID = 1
	if !visualFields(raw, &b, "action", "spaceId", "name", "url", "ref", "text", "owner", "userControl") || b.SpaceID < 1 || b.SpaceID > 2 || visualLength(b.URL) > 4096 || visualLength(b.Ref) > 256 || visualLength(b.Owner) > 256 || (b.Name != nil && (strings.TrimSpace(*b.Name) == "" || visualLength(*b.Name) > 120)) || (b.Text != nil && visualLength(*b.Text) > 8192) {
		return nil, badRequest
	}
	// The optional owner/userControl metadata is never an authorization source.
	if b.Action == "list" {
		spaces := make([]object, 0, 2)
		ownership := "agent"
		if d.held {
			ownership = "user"
		}
		for i, p := range d.pages {
			if p != nil && !p.pipe.stopped() {
				spaces = append(spaces, object{"id": i + 1, "name": p.name, "ownership": ownership})
			}
		}
		return object{"text": ownership, "spaces": spaces}, nil
	}
	if d.held || b.Action == "resume" {
		return nil, visualLocked
	}
	switch b.Action {
	case "handoff":
		if err := d.hold(); err != nil {
			return nil, err
		}
		return object{"text": "user"}, nil
	case "open", "navigate":
		if (b.URL != "" || b.Action == "navigate") && !pageURL(b.URL) {
			return nil, badRequest
		}
	case "close":
		p := d.pages[b.SpaceID-1]
		if p != nil {
			if d.view != nil && d.view.target == p {
				if err := d.stopViewContext(ctx); err != nil {
					return nil, err
				}
			}
			p.pipe.close()
			d.pages[b.SpaceID-1] = nil
		}
		return object{"text": "closed"}, nil
	case "fill", "click":
		if b.Ref == "" || (b.Action == "fill" && b.Text == nil) || d.pages[b.SpaceID-1] == nil {
			return nil, badRequest
		}
	case "snapshot":
	default:
		return nil, badRequest
	}
	p, err := d.page(ctx, b.SpaceID)
	if err != nil {
		return nil, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	text := "ok"
	switch b.Action {
	case "open", "navigate":
		if b.URL != "" {
			p.refs = nil
			var navigation struct {
				ErrorText  string
				IsDownload bool
			}
			err = p.call(ctx, "Page.navigate", object{"url": b.URL}, &navigation)
			if navigation.ErrorText != "" || navigation.IsDownload {
				err = visualUnavailable
			}
		}
		if b.Action == "open" && b.Name != nil {
			p.name = strings.TrimSpace(*b.Name)
		}
		text = p.name
	case "snapshot":
		text, err = p.snapshot(ctx)
	case "click", "fill":
		ref, ok := p.refs[b.Ref]
		if !ok {
			return nil, badRequest
		}
		p.refs = nil
		if b.Action == "click" {
			err = p.click(ctx, ref.id)
		} else {
			err = p.fill(ctx, ref, *b.Text)
		}
	}
	if err != nil {
		return nil, err
	}
	return object{"text": text}, nil
}

func (p *browserPage) call(ctx context.Context, method string, params object, result any) error {
	if p.session == "" {
		return visualUnavailable
	}
	return p.pipe.call(ctx, p.session, method, params, result)
}

func (p *browserPage) snapshot(ctx context.Context) (string, error) {
	var tree struct {
		Nodes []struct {
			Ignored          bool
			BackendDOMNodeID int
			Role, Name       struct{ Value string }
		}
	}
	p.refs = nil
	if err := p.call(ctx, "Accessibility.getFullAXTree", object{}, &tree); err != nil {
		return "", err
	}
	p.refs = make(map[string]pageRef)
	var text strings.Builder
	prefix := rand.Text()[:8]
	for _, n := range tree.Nodes {
		if n.Ignored || n.BackendDOMNodeID <= 0 || n.Role.Value == "generic" || n.Role.Value == "InlineTextBox" {
			continue
		}
		ref := fmt.Sprintf("%s-%d", prefix, len(p.refs)+1)
		line := fmt.Sprintf("[%s] %s %q\n", ref, n.Role.Value, n.Name.Value)
		if text.Len()+len(line) > 65536 {
			break
		}
		text.WriteString(line)
		p.refs[ref] = pageRef{n.BackendDOMNodeID, n.Role.Value}
	}
	return text.String(), nil
}

func (p *browserPage) click(ctx context.Context, id int) error {
	node := object{"backendNodeId": id}
	var box struct{ Model struct{ Content []float64 } }
	if p.call(ctx, "DOM.scrollIntoViewIfNeeded", node, nil) != nil || p.call(ctx, "DOM.getBoxModel", node, &box) != nil || len(box.Model.Content) != 8 {
		return visualUnavailable
	}
	quad := box.Model.Content
	x, y := (quad[0]+quad[4])/2, (quad[1]+quad[5])/2
	if x < 0 || x >= viewWidth || y < 0 || y >= viewHeight {
		return visualUnavailable
	}
	return p.mouse(ctx, x, y)
}

func (p *browserPage) fill(ctx context.Context, ref pageRef, text string) error {
	if ref.role != "textbox" && ref.role != "searchbox" && ref.role != "combobox" && ref.role != "spinbutton" {
		return badRequest
	}
	if p.call(ctx, "DOM.focus", object{"backendNodeId": ref.id}, nil) != nil || p.call(ctx, "Input.dispatchKeyEvent", object{"type": "rawKeyDown", "key": "a", "code": "KeyA", "modifiers": 2, "windowsVirtualKeyCode": 65, "commands": []string{"selectAll"}}, nil) != nil || p.call(ctx, "Input.dispatchKeyEvent", object{"type": "keyUp", "key": "a", "code": "KeyA", "windowsVirtualKeyCode": 65}, nil) != nil {
		return visualUnavailable
	}
	if text == "" {
		return p.key(ctx, "Backspace")
	}
	return p.call(ctx, "Input.insertText", object{"text": text}, nil)
}

func (p *browserPage) mouse(ctx context.Context, x, y float64) error {
	for _, event := range []string{"mousePressed", "mouseReleased"} {
		if err := p.call(ctx, "Input.dispatchMouseEvent", object{"type": event, "x": x, "y": y, "button": "left", "clickCount": 1}, nil); err != nil {
			return err
		}
	}
	return nil
}

func (p *browserPage) key(ctx context.Context, key string) error {
	k, ok := viewKeys[key]
	if !ok {
		return badRequest
	}
	for _, event := range []string{"keyDown", "keyUp"} {
		params := object{"type": event, "key": key, "code": key, "windowsVirtualKeyCode": k.code}
		if key == "Enter" && event == "keyDown" {
			params["text"] = "\r"
		}
		if err := p.call(ctx, "Input.dispatchKeyEvent", params, nil); err != nil {
			return err
		}
	}
	return nil
}

func (p *browserPage) input(ctx context.Context, v viewInput) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.refs = nil
	switch v.Type {
	case "click":
		return p.mouse(ctx, math.Round(v.X*(viewWidth-1)), math.Round(v.Y*(viewHeight-1)))
	case "text":
		return p.call(ctx, "Input.insertText", object{"text": v.Text}, nil)
	case "key":
		return p.key(ctx, v.Key)
	case "scroll":
		return p.call(ctx, "Input.dispatchMouseEvent", object{"type": "mouseWheel", "x": viewWidth / 2, "y": viewHeight / 2, "deltaX": 0, "deltaY": v.Delta}, nil)
	}
	return badRequest
}

func (p *browserPage) capture(ctx context.Context) ([]byte, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	var shot struct{ Data string }
	if p.call(ctx, "Page.captureScreenshot", object{"format": "jpeg", "quality": 75, "captureBeyondViewport": false}, &shot) != nil || len(shot.Data) > base64.StdEncoding.EncodedLen(maxFrame) {
		return nil, visualUnavailable
	}
	return base64.StdEncoding.DecodeString(shot.Data)
}
