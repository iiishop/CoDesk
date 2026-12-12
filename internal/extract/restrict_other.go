//go:build (!linux || !amd64) && !darwin && !windows

package extract

func restrict() error { return ErrIsolation }
