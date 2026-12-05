package main

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The server never reads, keys on or keeps a caller's internet address (Core
// Privacy Tenet; owner, 2026-11-22). Its limits are server-wide or per room,
// never per caller. This fails if any server source starts reading one.
func TestServerNeverReadsACallersAddress(t *testing.T) {
	forbidden := []string{"RemoteAddr", "X-Forwarded-For", "X-Real-Ip", "X-Real-IP", "Forwarded", "net/netip"}
	err := filepath.WalkDir("../..", func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		src, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		for _, word := range forbidden {
			if strings.Contains(string(src), word) {
				t.Errorf("%s mentions %q: the server must not read a caller's address", path, word)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
