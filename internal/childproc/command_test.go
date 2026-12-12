package childproc

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"strings"
	"testing"
)

// Linux CI also checks Windows-only sources. Only the updater's GUI
// restart and rollback are meant to inherit normal window behaviour.
func TestBackgroundCommands(t *testing.T) {
	files := token.NewFileSet()
	root := filepath.Join("..", "..")
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if filepath.Dir(path) == root && d.Name() != "internal" || path == filepath.Join(root, "internal", "childproc") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		f, err := parser.ParseFile(files, path, nil, 0)
		if err != nil {
			return err
		}
		name := "exec"
		for _, imp := range f.Imports {
			if imp.Path.Value == `"os/exec"` && imp.Name != nil {
				name = imp.Name.Name
				if name == "." {
					t.Errorf("%s: avoid dot-importing os/exec", path)
				}
			}
		}
		for _, decl := range f.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if ok && path == filepath.Join(root, "internal", "update", "handoff.go") && (fn.Name.Name == "launch" || fn.Name.Name == "launchReady") {
				continue
			}
			ast.Inspect(decl, func(n ast.Node) bool {
				if sel, ok := n.(*ast.SelectorExpr); ok && (sel.Sel.Name == "Command" || sel.Sel.Name == "CommandContext") {
					if id, ok := sel.X.(*ast.Ident); ok && id.Name == name {
						t.Errorf("%s: background command bypasses childproc", files.Position(n.Pos()))
					}
				}
				return true
			})
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
