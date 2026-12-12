//go:build windows

package modelconfig

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

func protect(data, aad []byte, decrypt bool) ([]byte, error) {
	in := windows.DataBlob{Size: uint32(len(data)), Data: unsafe.SliceData(data)}
	entropy := windows.DataBlob{Size: uint32(len(aad)), Data: unsafe.SliceData(aad)}
	var out windows.DataBlob
	var err error
	if decrypt {
		err = windows.CryptUnprotectData(&in, nil, &entropy, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out)
	} else {
		err = windows.CryptProtectData(&in, nil, &entropy, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out)
	}
	if err != nil {
		return nil, err
	}
	defer windows.LocalFree(windows.Handle(uintptr(unsafe.Pointer(out.Data))))
	bytes := unsafe.Slice(out.Data, out.Size)
	defer clear(bytes)
	return append([]byte(nil), bytes...), nil
}

func seal(_ string, data, aad []byte) ([]byte, error)   { return protect(data, aad, false) }
func unseal(_ string, data, aad []byte) ([]byte, error) { return protect(data, aad, true) }
