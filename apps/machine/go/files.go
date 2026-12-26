package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io"
	"mime"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
)

func kind(info os.FileInfo) string {
	switch {
	case info.IsDir():
		return "dir"
	case info.Mode().IsRegular():
		return "file"
	case info.Mode()&os.ModeSymlink != 0:
		return "symlink"
	default:
		return "other"
	}
}

func stat(root *os.Root, path string) (object, error) {
	info, err := root.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return object{"path": path, "exists": false, "kind": nil, "mode": nil, "sizeBytes": nil, "modifiedAt": nil}, nil
	}
	if err != nil {
		return nil, err
	}
	if kind(info) == "symlink" {
		if _, err = root.Stat(path); err != nil {
			return nil, outside
		}
	}
	return object{"path": path, "exists": true, "kind": kind(info), "mode": info.Mode().Perm(), "sizeBytes": info.Size(), "modifiedAt": info.ModTime().UTC()}, nil
}

func list(root *os.Root, path string, p params) (object, error) {
	if p.MaxEntries < 1 || p.MaxEntries > 2000 {
		return nil, badRequest
	}
	entries := make([]object, 0)
	dirs := []string{path}
	truncated := false
	for len(dirs) > 0 && !truncated {
		dir := dirs[0]
		dirs = dirs[1:]
		f, err := root.OpenFile(dir, os.O_RDONLY|syscall.O_DIRECTORY, 0)
		if err != nil {
			return nil, err
		}
		names, err := f.Readdirnames(p.MaxEntries - len(entries) + 1)
		f.Close()
		if err != nil && !errors.Is(err, io.EOF) {
			return nil, err
		}
		sort.Strings(names)
		for _, name := range names {
			if len(entries) >= p.MaxEntries {
				truncated = true
				break
			}
			child := filepath.Join(dir, name)
			info, err := root.Lstat(child)
			if err != nil {
				return nil, err
			}
			entries = append(entries, object{"name": name, "path": child, "kind": kind(info), "sizeBytes": info.Size(), "modifiedAt": info.ModTime().UTC()})
			if p.Recursive && info.IsDir() {
				dirs = append(dirs, child)
			}
		}
	}
	sort.Slice(entries, func(i, j int) bool {
		a, b := entries[i], entries[j]
		if (a["kind"] == "dir") != (b["kind"] == "dir") {
			return a["kind"] == "dir"
		}
		return a["path"].(string) < b["path"].(string)
	})
	return object{"path": path, "entries": entries, "truncated": truncated}, nil
}

// Do not read devices, block on FIFOs or expose hard links to files outside the tree.
func regular(info os.FileInfo) error {
	if info.IsDir() {
		return syscall.EISDIR
	}
	if !info.Mode().IsRegular() || info.Sys().(*syscall.Stat_t).Nlink != 1 {
		return outside
	}
	return nil
}

func read(root *os.Root, path string, p params, artifact bool) (object, error) {
	if p.Offset < 0 || p.MaxBytes < 1 || p.MaxBytes > artifactLimit || !artifact && p.MaxBytes > 1<<20 || p.Encoding != "utf8" && p.Encoding != "base64" {
		return nil, badRequest
	}
	f, err := root.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOCTTY, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if err = regular(info); err != nil {
		return nil, err
	}
	if artifact {
		if info.Size() > int64(p.MaxBytes) {
			return nil, tooLarge
		}
		data, err := io.ReadAll(io.LimitReader(f, int64(p.MaxBytes)+1))
		if err != nil {
			return nil, err
		}
		if len(data) > p.MaxBytes {
			return nil, tooLarge
		}
		sum := sha256.Sum256(data)
		media := mime.TypeByExtension(strings.ToLower(filepath.Ext(path)))
		if media == "" {
			media = "application/octet-stream"
		}
		return object{"path": path, "filename": filepath.Base(path), "mimeType": media, "sizeBytes": len(data), "sha256": hex.EncodeToString(sum[:]), "contentBase64": base64.StdEncoding.EncodeToString(data)}, nil
	}
	data, err := io.ReadAll(io.NewSectionReader(f, p.Offset, int64(p.MaxBytes)))
	if err != nil {
		return nil, err
	}
	content := string(data)
	if p.Encoding == "base64" {
		content = base64.StdEncoding.EncodeToString(data)
	}
	return object{"path": path, "content": content, "encoding": p.Encoding, "sizeBytes": info.Size(), "truncated": info.Size()-p.Offset > int64(len(data))}, nil
}

func write(root *os.Root, path string, p params) (object, error) {
	if p.Content == nil || p.Encoding != "utf8" && p.Encoding != "base64" {
		return nil, badRequest
	}
	var data []byte
	if p.Encoding == "base64" {
		decoded, err := base64.StdEncoding.DecodeString(*p.Content)
		if err != nil {
			return nil, badRequest
		}
		data = decoded
	} else {
		data = []byte(*p.Content)
	}
	if len(data) > artifactLimit {
		return nil, tooLarge
	}
	if info, err := root.Lstat(path); err == nil {
		if err = regular(info); err != nil {
			return nil, err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	dir := filepath.Dir(path)
	if p.CreateDirs {
		if err := root.MkdirAll(dir, 0700); err != nil {
			return nil, err
		}
	}
	target := path
	flags := os.O_WRONLY | os.O_CREATE | syscall.O_NOFOLLOW | syscall.O_NONBLOCK | syscall.O_NOCTTY
	if p.Append {
		flags |= os.O_APPEND
	} else {
		target = filepath.Join(dir, ".shiguang-"+rand.Text())
		flags |= os.O_EXCL
	}
	f, err := root.OpenFile(target, flags, 0600)
	if err != nil {
		return nil, err
	}
	if !p.Append {
		defer root.Remove(target)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if err = regular(info); err != nil {
		return nil, err
	}
	n, err := f.Write(data)
	if err != nil {
		return nil, err
	}
	if err = f.Close(); err != nil {
		return nil, err
	}
	if !p.Append {
		if err = root.Rename(target, path); err != nil {
			return nil, err
		}
	}
	return object{"path": path, "bytesWritten": n}, nil
}
