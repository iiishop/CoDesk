// Command check-cleanup rejects discarded errors in persistence and recovery code.
package main

import (
	"fmt"
	"go/ast"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

// Inspect foreign build-tag files too. For calls the host cannot resolve,
// reject discarded final results and unchecked cleanup/write operations.
// No ignore directives are approved. Comments alone cannot exempt a call.
var risky = regexp.MustCompile(`(?i)^(remove|delete|unlink|rename|replace|restore|recoverBackup|cleanup|rollback|commit|close|localFree|release|kill|write|save|persist|sync$|flush|truncate|chmod|chown|mkdir|create|copy|execContext$|exec$|link$|symlink$|extract|finalize)`)

func checkFile(set *token.FileSet, file *ast.File, info *types.Info, w io.Writer) bool {
	failed := false
	report := func(expr ast.Expr, index int, last bool) {
		// A negative index discards every result (bare call, defer, go).
		typ := info.TypeOf(expr)
		if tuple, ok := typ.(*types.Tuple); ok {
			typ = nil
			for i := 0; i < tuple.Len(); i++ {
				if (index < 0 || index == i) && isError(tuple.At(i).Type()) {
					typ = tuple.At(i).Type()
					break
				}
			}
			if typ == nil {
				return
			}
		}
		if typ != nil && typ != types.Typ[types.Invalid] {
			if !isError(typ) {
				return
			}
		} else {
			switch v := ast.Unparen(expr).(type) {
			case *ast.Ident:
				if !strings.EqualFold(v.Name, "err") && !strings.HasSuffix(v.Name, "Err") {
					return
				}
			case *ast.CallExpr:
				name := types.ExprString(v.Fun)
				if sel, ok := v.Fun.(*ast.SelectorExpr); ok {
					name = sel.Sel.Name
				}
				if index >= 0 && !last || index < 0 && !risky.MatchString(name) {
					return
				}
			default:
				return
			}
		}
		fmt.Fprintf(w, "%s: unchecked error from %s\n", set.Position(expr.Pos()), types.ExprString(expr))
		failed = true
	}
	checkAssignment := func(lhs, rhs []ast.Expr) {
		if len(rhs) == 0 {
			return
		}
		for i, l := range lhs {
			if id, ok := ast.Unparen(l).(*ast.Ident); !ok || id.Name != "_" {
				continue
			}
			if len(rhs) == 1 {
				report(rhs[0], i, i == len(lhs)-1)
			} else if i < len(rhs) {
				report(rhs[i], 0, true)
			}
		}
	}
	ast.Inspect(file, func(n ast.Node) bool {
		switch v := n.(type) {
		case *ast.IfStmt:
			if expr := emptyErrorBranch(v); expr != nil {
				report(expr, -1, false)
			}
		case *ast.AssignStmt:
			checkAssignment(v.Lhs, v.Rhs)
		case *ast.ValueSpec:
			var lhs []ast.Expr
			for _, id := range v.Names {
				lhs = append(lhs, id)
			}
			checkAssignment(lhs, v.Values)
		case *ast.ExprStmt:
			report(v.X, -1, false)
		case *ast.GoStmt:
			report(v.Call, -1, false)
		case *ast.DeferStmt:
			report(v.Call, -1, false)
		}
		return true
	})
	return failed
}

// Match direct nil comparisons whose failure branch has no statements.
// Comments alone (including "best effort") do not handle an error.
func emptyErrorBranch(stmt *ast.IfStmt) ast.Expr {
	cond, ok := ast.Unparen(stmt.Cond).(*ast.BinaryExpr)
	if !ok {
		return nil
	}
	branch := stmt.Body
	switch cond.Op {
	case token.NEQ:
	case token.EQL:
		branch, _ = stmt.Else.(*ast.BlockStmt)
	default:
		return nil
	}
	if branch == nil || len(branch.List) != 0 {
		return nil
	}
	left, right := ast.Unparen(cond.X), ast.Unparen(cond.Y)
	if types.ExprString(left) == "nil" {
		left, right = right, left
	}
	if types.ExprString(right) != "nil" {
		return nil
	}
	// Use the original call for diagnostics and the foreign-platform fallback.
	if init, ok := stmt.Init.(*ast.AssignStmt); ok && len(init.Rhs) == 1 {
		last := ast.Unparen(init.Lhs[len(init.Lhs)-1])
		if id, ok := last.(*ast.Ident); ok && id.Name == types.ExprString(left) {
			return init.Rhs[0]
		}
	}
	return left
}

func isError(t types.Type) bool {
	return types.Identical(t, types.Universe.Lookup("error").Type())
}

// Use the module's pinned dependencies and Go build cache, without an
// additional analyzer dependency. Only the host's export data is available.
func moduleImporter(set *token.FileSet, root string) (types.Importer, error) {
	cmd := exec.Command("go", "list", "-deps", "-export", "-f", "{{.ImportPath}}={{.Export}}", "./internal/...")
	cmd.Dir = root
	cmd.Stderr = os.Stderr
	data, err := cmd.Output()
	if err != nil {
		return nil, err
	}
	paths := map[string]string{}
	for line := range strings.Lines(string(data)) {
		name, path, _ := strings.Cut(strings.TrimSpace(line), "=")
		paths[name] = path
	}
	return importer.ForCompiler(set, "gc", func(path string) (io.ReadCloser, error) { return os.Open(paths[path]) }), nil
}

func scan(root string, w io.Writer) error {
	set := token.NewFileSet()
	packages := map[string][]*ast.File{}
	var targets []*ast.File
	err := filepath.WalkDir(filepath.Join(root, "internal"), func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		switch strings.Split(rel, "/")[1] {
		case "canvas", "store", "update", "transfer", "modelconfig", "workspace", "noderuntime", "workitem", "multica", "connector", "events", "desktop":
		default:
			return nil
		}
		file, err := parser.ParseFile(set, path, nil, parser.SkipObjectResolution)
		if err != nil {
			return err
		}
		dir := filepath.Dir(path)
		packages[dir] = append(packages[dir], file)
		if !strings.HasPrefix(rel, "internal/noderuntime/") || rel == "internal/noderuntime/install.go" {
			targets = append(targets, file)
		}
		return nil
	})
	if err != nil {
		return err
	}
	var imports types.Importer
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err == nil {
		imports, err = moduleImporter(set, root)
		if err != nil {
			return err
		}
	}
	info := &types.Info{Types: map[ast.Expr]types.TypeAndValue{}}
	// Foreign files can redeclare host symbols and import platform-only APIs.
	// Keep partial type information; unresolved calls use the AST rule above.
	config := types.Config{Importer: imports, Error: func(error) {}}
	for dir, files := range packages {
		config.Check(dir, set, files, info)
	}
	failed := false
	for _, file := range targets {
		if checkFile(set, file, info, w) {
			failed = true
		}
	}
	if failed {
		return fmt.Errorf("handle cleanup and write errors explicitly")
	}
	return nil
}

func run(root string, w io.Writer) int {
	if err := scan(root, w); err != nil {
		fmt.Fprintln(w, err)
		return 1
	}
	return 0
}

func main() { os.Exit(run(".", os.Stderr)) }
