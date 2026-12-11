package main

import (
	"errors"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

func checkWebView() error {
	const subkey = `SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}`
	for _, location := range []struct {
		root registry.Key
		view uint32
	}{{registry.LOCAL_MACHINE, registry.WOW64_32KEY}, {registry.CURRENT_USER, 0}} {
		key, err := registry.OpenKey(location.root, subkey, registry.QUERY_VALUE|location.view)
		if err != nil {
			continue
		}
		value, _, err := key.GetStringValue("pv")
		key.Close()
		if err == nil && value != "" && value != "0.0.0.0" {
			return nil
		}
	}
	const message = "CoDesk needs Microsoft Edge WebView2 Evergreen. Run the WebView2 installer included in the portable folder, then open CoDesk again."
	body, _ := windows.UTF16PtrFromString(message)
	title, _ := windows.UTF16PtrFromString("CoDesk")
	windows.MessageBox(0, body, title, windows.MB_OK|windows.MB_ICONERROR)
	return errors.New(message)
}
