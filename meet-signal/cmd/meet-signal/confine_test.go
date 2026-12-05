package main

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// Test 5b (FIPS-01 D3(a)). The WithoutEnforcement exceptions stay in the five
// places the rulings name, and each holds one statement. The test parses every
// .go file under meet-signal/ (build tags ignored, so tagged test files count).
//
// It reads source only. It never names the function as a selector expression
// itself, so it does not count as a fifth site.

const (
	fipsImport     = "crypto/fips140"
	gorillaModule  = "github.com/gorilla/websocket"
	gorillaVersion = "v1.5.3"
	gorillaSumHash = "h1:saDtZ6Pbx/0u+bgYQ3q96pZgCzfhKXGPqt7kZ72aNNg="
)

// The five sites, as slash paths from meet-signal/. Two non-test calls and the
// three test files that hold one each. The second non-test call is the
// /bridge proxy's one outbound dial to JVB colibri-ws (Slice 7 kit, open
// decision D1, option (a), owner ruling 2026-11-23): ws:// only, on the
// private network. Shipped since Slice 8 (pooled receive slots).
var wrapSites = []string{
	"cmd/meet-signal/dial_helper_test.go",
	"internal/signal/bridge_dial_fifty.go",
	"internal/signal/bridge_fifty_test.go",
	"internal/signal/dial_helper_test.go",
	"internal/signal/ws.go",
}

// nonTestSites are the wrap sites outside test files.
var nonTestSites = map[string]bool{
	"internal/signal/bridge_dial_fifty.go": true,
	"internal/signal/ws.go":                true,
}

// dialHelperFiles are the only files that may name websocket.Dialer or
// websocket.DefaultDialer: the two test dial helpers and the bridge dial.
var dialHelperFiles = map[string]bool{
	"cmd/meet-signal/dial_helper_test.go":  true,
	"internal/signal/bridge_dial_fifty.go": true,
	"internal/signal/dial_helper_test.go":  true,
}

const modRoot = "../.."

type wrapCall struct {
	file string
	line int
}

func parseTree(t *testing.T) (map[string]*ast.File, *token.FileSet) {
	t.Helper()
	fset := token.NewFileSet()
	files := map[string]*ast.File{}
	err := filepath.WalkDir(modRoot, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(path, ".go") {
			return nil
		}
		f, perr := parser.ParseFile(fset, path, nil, parser.SkipObjectResolution)
		if perr != nil {
			t.Fatalf("parse %s: %v", path, perr)
		}
		rel, _ := filepath.Rel(modRoot, path)
		files[filepath.ToSlash(rel)] = f
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(files) < 20 {
		t.Fatalf("parsed only %d files under meet-signal/; the walk is wrong", len(files))
	}
	return files, fset
}

// fipsName returns the local name crypto/fips140 is imported as in f, or ""
// when it is not imported. A dot import is returned as "." so the caller can
// fail on it.
func fipsName(f *ast.File) string {
	for _, imp := range f.Imports {
		if strings.Trim(imp.Path.Value, `"`) != fipsImport {
			continue
		}
		if imp.Name != nil {
			return imp.Name.Name
		}
		return "fips140"
	}
	return ""
}

// wrapShape reports whether call is WithoutEnforcement(func() { x = ...Upgrade/Dial(...) }).
func wrapShape(call *ast.CallExpr) bool {
	if len(call.Args) != 1 {
		return false
	}
	fl, ok := call.Args[0].(*ast.FuncLit)
	if !ok || len(fl.Body.List) != 1 {
		return false
	}
	as, ok := fl.Body.List[0].(*ast.AssignStmt)
	if !ok || len(as.Rhs) != 1 {
		return false
	}
	inner, ok := as.Rhs[0].(*ast.CallExpr)
	if !ok {
		return false
	}
	sel, ok := inner.Fun.(*ast.SelectorExpr)
	return ok && (sel.Sel.Name == "Upgrade" || sel.Sel.Name == "Dial")
}

func TestWithoutEnforcementIsConfinedToFiveSites(t *testing.T) {
	files, fset := parseTree(t)
	var calls []wrapCall
	for path, f := range files {
		name := fipsName(f)
		if name == "." {
			t.Errorf("%s dot-imports %s", path, fipsImport)
			continue
		}
		if name == "" || name == "_" {
			continue
		}
		called := map[*ast.SelectorExpr]bool{}
		ast.Inspect(f, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || sel.Sel.Name != "WithoutEnforcement" {
				return true
			}
			if x, ok := sel.X.(*ast.Ident); !ok || x.Name != name {
				return true
			}
			called[sel] = true
			line := fset.Position(call.Pos()).Line
			calls = append(calls, wrapCall{path, line})
			if !wrapShape(call) {
				t.Errorf("%s:%d: the wrap must hold one assignment from Upgrade( or Dial(, nothing else (D3(a) condition (a))", path, line)
			}
			return true
		})
		// A reference that is not a call (f := fips140.WithoutEnforcement)
		// would be a site this count cannot see.
		ast.Inspect(f, func(n ast.Node) bool {
			sel, ok := n.(*ast.SelectorExpr)
			if !ok || sel.Sel.Name != "WithoutEnforcement" || called[sel] {
				return true
			}
			if x, ok := sel.X.(*ast.Ident); ok && x.Name == name {
				t.Errorf("%s: WithoutEnforcement is referenced but not called", path)
			}
			return true
		})
	}

	var got []string
	nonTest := 0
	for _, c := range calls {
		got = append(got, c.file)
		if !strings.HasSuffix(c.file, "_test.go") {
			nonTest++
			if !nonTestSites[c.file] {
				t.Errorf("%s:%d: a non-test call belongs only in %v", c.file, c.line, nonTestSites)
			}
		}
	}
	sort.Strings(got)
	if len(calls) != 5 {
		t.Errorf("WithoutEnforcement is called %d times, want exactly 5: %v", len(calls), got)
	}
	if nonTest != 2 {
		t.Errorf("%d non-test calls, want exactly 2", nonTest)
	}
	if strings.Join(got, ",") != strings.Join(wrapSites, ",") {
		t.Errorf("wrap sites = %v, want %v", got, wrapSites)
	}
}

// Second catcher for M4b: no file but the dial helpers names
// websocket.Dialer or websocket.DefaultDialer, so no test dials around its
// package's helper. This does not replace the fips140=only run.
func TestNoDialerOutsideTheDialHelpers(t *testing.T) {
	files, fset := parseTree(t)
	for path, f := range files {
		if dialHelperFiles[path] {
			continue
		}
		for _, use := range dialerUses(fset, f) {
			t.Errorf("%s outside the dial helpers", use)
		}
	}
}

// dialerUses lists f's references to gorilla's Dialer or DefaultDialer
// (Q2-O1-CONFINE-1). The package is found by its ImportSpec.Path, not by the
// name "websocket", so an aliased import is caught too. A dot import of the
// package is reported on its own: its names could be used unqualified.
func dialerUses(fset *token.FileSet, f *ast.File) []string {
	var uses []string
	names := map[string]bool{}
	for _, imp := range f.Imports {
		if strings.Trim(imp.Path.Value, `"`) != gorillaModule {
			continue
		}
		switch {
		case imp.Name == nil:
			names["websocket"] = true
		case imp.Name.Name == ".":
			uses = append(uses, fmt.Sprintf("%s: dot import of %s", fset.Position(imp.Pos()), gorillaModule))
		case imp.Name.Name != "_":
			names[imp.Name.Name] = true
		}
	}
	if len(names) == 0 {
		return uses
	}
	ast.Inspect(f, func(n ast.Node) bool {
		sel, ok := n.(*ast.SelectorExpr)
		if !ok || (sel.Sel.Name != "DefaultDialer" && sel.Sel.Name != "Dialer") {
			return true
		}
		if x, ok := sel.X.(*ast.Ident); ok && names[x.Name] {
			uses = append(uses, fmt.Sprintf("%s: %s.%s", fset.Position(sel.Pos()), x.Name, sel.Sel.Name))
		}
		return true
	})
	return uses
}

// The catcher itself: an aliased or dot import is still caught, and a local
// value named websocket that is not the package is not.
func TestDialerUsesFollowsTheImportPath(t *testing.T) {
	for src, want := range map[string]int{
		`package p; import "github.com/gorilla/websocket"; var d = websocket.DefaultDialer`:             1,
		`package p; import ws "github.com/gorilla/websocket"; var d = ws.Dialer{}`:                      1,
		`package p; import gw "github.com/gorilla/websocket"; var d, e = gw.Dialer{}, gw.DefaultDialer`: 2,
		`package p; import . "github.com/gorilla/websocket"; var d = Dialer{}`:                          1,
		`package p; import _ "github.com/gorilla/websocket"`:                                            0,
		`package p; type w struct{ Dialer int }; var websocket w; var d = websocket.Dialer`:             0,
		`package p; import websocket "example.com/other"; var d = websocket.Dialer{}`:                   0,
	} {
		fset := token.NewFileSet()
		f, err := parser.ParseFile(fset, "x.go", src, parser.SkipObjectResolution)
		if err != nil {
			t.Fatal(err)
		}
		if got := dialerUses(fset, f); len(got) != want {
			t.Errorf("%s: %d uses %v, want %d", src, len(got), got, want)
		}
	}
}

// Pin arm (D3(a) condition (c)): the unpoliced code is gorilla's Dial and
// Upgrade, so the version stays v1.5.3 with its go.sum line, and nothing
// redirects the module.
func TestGorillaWebsocketIsPinned(t *testing.T) {
	mod, err := os.ReadFile(filepath.Join(modRoot, "go.mod"))
	if err != nil {
		t.Fatal(err)
	}
	required := false
	inReplace := false
	for _, raw := range strings.Split(string(mod), "\n") {
		line := strings.TrimSpace(raw)
		if i := strings.Index(line, "//"); i >= 0 {
			line = strings.TrimSpace(line[:i])
		}
		if line == "" {
			continue
		}
		if inReplace && line == ")" {
			inReplace = false
			continue
		}
		isReplace := inReplace
		if strings.HasPrefix(line, "replace") {
			rest := strings.TrimSpace(strings.TrimPrefix(line, "replace"))
			if rest == "(" {
				inReplace = true
				continue
			}
			isReplace = true
			line = rest
		}
		if isReplace && strings.Contains(line, gorillaModule) {
			t.Errorf("go.mod has a replace directive naming %s: %q", gorillaModule, raw)
		}
		fields := strings.Fields(strings.TrimPrefix(line, "require"))
		if !isReplace && len(fields) >= 2 && fields[0] == gorillaModule {
			if fields[1] != gorillaVersion {
				t.Errorf("go.mod requires %s %s, want %s", gorillaModule, fields[1], gorillaVersion)
			} else {
				required = true
			}
		}
	}
	if !required {
		t.Errorf("go.mod does not require %s %s", gorillaModule, gorillaVersion)
	}

	sum, err := os.ReadFile(filepath.Join(modRoot, "go.sum"))
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, raw := range strings.Split(string(sum), "\n") {
		f := strings.Fields(raw)
		if len(f) == 3 && f[0] == gorillaModule && f[1] == gorillaVersion && f[2] == gorillaSumHash {
			found = true
		}
	}
	if !found {
		t.Errorf("go.sum has no line %q", gorillaModule+" "+gorillaVersion+" "+gorillaSumHash)
	}

	if _, err := os.Stat(filepath.Join(modRoot, "vendor", "github.com", "gorilla", "websocket")); err == nil {
		t.Errorf("a vendor tree carries %s", gorillaModule)
	}
	for _, p := range []string{filepath.Join(modRoot, "go.work"), filepath.Join(modRoot, "..", "go.work")} {
		if _, err := os.Stat(p); err == nil {
			t.Errorf("%s exists: a workspace can redirect %s", filepath.ToSlash(p), gorillaModule)
		}
	}
}
