// Package childproc launches desktop background processes with stdio intact.
package childproc

import (
	"context"
	"os/exec"
)

func Command(name string, args ...string) *exec.Cmd { return background(exec.Command(name, args...)) }
func CommandContext(ctx context.Context, name string, args ...string) *exec.Cmd {
	return background(exec.CommandContext(ctx, name, args...))
}
