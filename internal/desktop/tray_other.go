//go:build !windows

package desktop

import "errors"

func TrayHelper() error { return errors.New("tray helper requires Windows") }
