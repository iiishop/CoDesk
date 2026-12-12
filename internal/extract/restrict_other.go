//go:build !linux || !amd64

package extract

func restrict() error { return ErrIsolation }
