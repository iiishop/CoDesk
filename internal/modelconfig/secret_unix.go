//go:build !windows

package modelconfig

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
)

func openKey(root string, create bool) ([]byte, error) {
	path := filepath.Join(root, "model-secrets")
	if create {
		if err := os.Mkdir(path, 0700); err != nil && !errors.Is(err, os.ErrExist) {
			return nil, err
		}
	}
	dir, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !dir.IsDir() || dir.Mode().Perm()&0077 != 0 {
		return nil, errors.New("model secret directory permissions are too broad")
	}
	name := filepath.Join(path, "key")
	info, err := os.Lstat(name)
	if errors.Is(err, os.ErrNotExist) && create {
		key := make([]byte, 32)
		if _, err = rand.Read(key); err != nil {
			return nil, err
		}
		tmp, err := os.CreateTemp(path, "new-key-*")
		if err != nil {
			return nil, err
		}
		defer clear(key)
		_, writeErr := tmp.Write(key)
		err = errors.Join(writeErr, tmp.Sync(), tmp.Close())
		if err == nil {
			// Link publishes a fully written key and never overwrites an existing one.
			if linkErr := os.Link(tmp.Name(), name); !errors.Is(linkErr, os.ErrExist) {
				err = linkErr
			}
		}
		if err = errors.Join(err, os.Remove(tmp.Name())); err != nil {
			return nil, err
		}
		d, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		if err = errors.Join(d.Sync(), d.Close()); err != nil {
			return nil, err
		}
		info, err = os.Lstat(name)
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() != 32 {
		return nil, errors.New("invalid model secret key file")
	}
	return os.ReadFile(name)
}

func secretAEAD(root string, create bool) (cipher.AEAD, error) {
	key, err := openKey(root, create)
	if err != nil {
		return nil, err
	}
	defer clear(key)
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCMWithRandomNonce(block)
}

func seal(root string, data, aad []byte) ([]byte, error) {
	aead, err := secretAEAD(root, true)
	if err != nil {
		return nil, err
	}
	return aead.Seal(nil, nil, data, aad), nil
}

func unseal(root string, data, aad []byte) ([]byte, error) {
	aead, err := secretAEAD(root, false)
	if err != nil {
		return nil, err
	}
	return aead.Open(nil, nil, data, aad)
}
