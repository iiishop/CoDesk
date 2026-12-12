//go:build windows

package modelconfig

import (
	"errors"
	"unsafe"

	"golang.org/x/sys/windows"
)

func protect(data, aad []byte, decrypt bool) (result []byte, err error) {
	in := windows.DataBlob{Size: uint32(len(data)), Data: unsafe.SliceData(data)}
	entropy := windows.DataBlob{Size: uint32(len(aad)), Data: unsafe.SliceData(aad)}
	var out windows.DataBlob

	if decrypt {
		err = windows.CryptUnprotectData(&in, nil, &entropy, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out)
	} else {
		err = windows.CryptProtectData(&in, nil, &entropy, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out)
	}
	if err != nil {
		return nil, err
	}
	defer func() {
		if _, freeErr := windows.LocalFree(windows.Handle(uintptr(unsafe.Pointer(out.Data)))); freeErr != nil {
			clear(result)
			result = nil
			err = errors.Join(err, freeErr)
		}
	}()
	bytes := unsafe.Slice(out.Data, out.Size)
	defer clear(bytes)
	return append([]byte(nil), bytes...), nil
}

func seal(_ string, data, aad []byte) ([]byte, error)   { return protect(data, aad, false) }
func unseal(_ string, data, aad []byte) ([]byte, error) { return protect(data, aad, true) }
