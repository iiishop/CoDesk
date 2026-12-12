package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"flag"
	"github.com/iiishop/CoDesk/internal/localipc"
	"github.com/iiishop/CoDesk/internal/skills"
	"io"
	"os"
	"time"
)

func execute(args []string, in io.Reader) localipc.Reply {
	id := rand.Text()
	fs := flag.NewFlagSet("codesk", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	ws := fs.String("workspace", "", "")
	format := fs.String("output", "", "")
	bad := localipc.Fail(id, "INVALID")
	if fs.Parse(args) != nil || *format != "json" || *ws == "" || fs.NArg() == 0 {
		return bad
	}
	if skills.Verify() != nil {
		return localipc.Fail(id, "DENIED")
	}
	q := localipc.Request{V: 1, ID: id, Workspace: *ws, Args: fs.Args()}
	if fs.Arg(0) == "proposal" && fs.Arg(1) != "show" || fs.Arg(0) == "draft" {
		b, e := io.ReadAll(io.LimitReader(in, 65537))
		if e != nil || len(b) > 65536 || !json.Valid(b) {
			return bad
		}
		q.Body = b
	}
	root, e := localipc.Root()
	if e != nil {
		return localipc.Fail(id, "FAILED")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return localipc.Call(ctx, root, q)
}
func main() {
	r := execute(os.Args[1:], os.Stdin)
	if json.NewEncoder(os.Stdout).Encode(r) != nil {
		os.Exit(1)
	}
	os.Exit(r.Exit())
}
