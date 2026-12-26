package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"unicode/utf8"
)

const artifactLimit = 10 << 20

var capabilities = []string{"list", "read", "write", "exec", "stat", "read_artifact_bytes"}

type request struct {
	Type   string          `json:"type"`
	ID     string          `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

type params struct {
	Path       string
	Recursive  bool
	MaxEntries int
	Offset     int64
	MaxBytes   int
	Encoding   string
	Content    *string
	CreateDirs bool
	Append     bool
}

type object = map[string]any

type rpcError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e rpcError) Error() string { return e.Message }

var (
	badRequest = rpcError{"BAD_REQUEST", "invalid RPC parameters"}
	outside    = rpcError{"PATH_OUTSIDE_WORKSPACE", "path outside workspace"}
	tooLarge   = rpcError{"TOO_LARGE", "file exceeds byte limit"}
)

func classify(err error) rpcError {
	var re rpcError
	switch {
	case errors.As(err, &re):
		return re
	case errors.Is(err, os.ErrNotExist):
		return rpcError{"NOT_FOUND", "path not found"}
	case errors.Is(err, os.ErrPermission):
		return rpcError{"PERMISSION_DENIED", "permission denied"}
	case errors.Is(err, syscall.EISDIR):
		return rpcError{"IS_DIRECTORY", "path is a directory"}
	case errors.Is(err, syscall.ENOTDIR), errors.Is(err, syscall.ENAMETOOLONG):
		return badRequest
	case errors.Is(err, syscall.ELOOP), errors.Is(err, syscall.EXDEV):
		return outside
	}
	// os.Root reports an unexported error (not a syscall errno) for escapes.
	var pe *os.PathError
	var errno syscall.Errno
	if errors.As(err, &pe) && !errors.As(err, &errno) {
		return outside
	}
	return rpcError{"INTERNAL_ERROR", "workspace operation failed"}
}

func dispatch(ctx context.Context, root *os.Root, req request) object {
	response := object{"type": "rpc_response", "id": req.ID, "ok": false}
	if !slices.Contains(capabilities, req.Method) {
		response["error"] = badRequest
		return response
	}
	response["method"] = req.Method
	result, err := invoke(ctx, root, req)
	if err != nil {
		response["error"] = classify(err)
	} else {
		response["ok"] = true
		response["result"] = result
	}
	return response
}

func localPath(root *os.Root, path string) (string, error) {
	if path == "" || strings.IndexByte(path, 0) >= 0 || utf8.RuneCountInString(path) > 1024 {
		return "", badRequest
	}
	if filepath.IsAbs(path) {
		rel, err := filepath.Rel(root.Name(), path)
		if err != nil {
			return "", outside
		}
		path = rel
	}
	if !filepath.IsLocal(path) {
		return "", outside
	}
	return filepath.Clean(path), nil
}

func invoke(ctx context.Context, root *os.Root, req request) (object, error) {
	p := params{MaxEntries: 200, MaxBytes: 256 << 10, Encoding: "utf8", CreateDirs: true}
	if req.Method == "read_artifact_bytes" {
		p.MaxBytes = artifactLimit
	}
	if req.Method == "list" {
		p.Path = "."
	}
	if len(req.Params) == 0 || req.Params[0] != '{' {
		return nil, badRequest
	}
	// encoding/json silently accepts null for numeric and boolean fields,
	// which would otherwise turn an invalid limit into a valid default.
	if bytes.Contains(req.Params, []byte("null")) {
		var fields map[string]json.RawMessage
		if json.Unmarshal(req.Params, &fields) != nil {
			return nil, badRequest
		}
		for _, v := range fields {
			if string(v) == "null" {
				return nil, badRequest
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if req.Method == "exec" {
		return execute(ctx, root, req.Params)
	}
	if json.Unmarshal(req.Params, &p) != nil {
		return nil, badRequest
	}
	path, err := localPath(root, p.Path)
	if err != nil {
		return nil, err
	}
	switch req.Method {
	case "stat":
		return stat(root, path)
	case "list":
		return list(root, path, p)
	case "read", "read_artifact_bytes":
		return read(root, path, p, req.Method == "read_artifact_bytes")
	case "write":
		return write(root, path, p)
	default:
		return nil, badRequest
	}
}
