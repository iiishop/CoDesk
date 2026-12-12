package localipc

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"github.com/iiishop/CoDesk/internal/store"
	"github.com/iiishop/CoDesk/internal/workspace"
	"io"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"
)

type connection interface {
	io.ReadWriteCloser
	SetDeadline(time.Time) error
}
type listener interface {
	accept() (connection, error)
	Close() error
}
type discovery struct {
	Workspace, Endpoint, Epoch string
	Protocol, PID              int
}
type frame struct {
	Nonce   string
	Payload []byte
	MAC     []byte
}

func mac(key []byte, parts ...string) []byte {
	b, e := json.Marshal(parts)
	if e != nil {
		panic(e)
	}
	h := hmac.New(sha256.New, key)
	h.Write(b)
	return h.Sum(nil)
}
func pair(root string, create bool) ([]byte, error) {
	path := filepath.Join(root, "cli.pair")
	info, e := os.Lstat(path)
	if create && errors.Is(e, os.ErrNotExist) {
		key := make([]byte, 32)
		if _, e = rand.Read(key); e != nil {
			return nil, e
		}
		f, e := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if e != nil {
			return nil, e
		}
		_, e = f.Write(key)
		return key, errors.Join(e, f.Sync(), f.Close())
	}
	if e != nil || !info.Mode().IsRegular() || info.Size() != 32 || !private(info) {
		return nil, denied
	}
	return os.ReadFile(path)
}
func serve(c connection, key []byte, d discovery, s *workspace.Service, db *store.DB) error {
	if err := c.SetDeadline(time.Now().Add(8 * time.Second)); err != nil {
		return err
	}
	in := json.NewDecoder(io.LimitReader(c, 256<<10))
	out := json.NewEncoder(c)
	var nonce string
	if e := in.Decode(&nonce); e != nil || len(nonce) != 26 {
		return denied
	}
	challenge := rand.Text()
	session := "local:1:" + d.Epoch + ":" + nonce + ":" + challenge
	if e := out.Encode(frame{Nonce: challenge, MAC: mac(key, "server", session)}); e != nil {
		return e
	}
	var req frame
	if e := in.Decode(&req); e != nil || !hmac.Equal(req.MAC, mac(key, "request", session, string(req.Payload))) {
		return denied
	}
	var q Request
	if json.Unmarshal(req.Payload, &q) != nil {
		return invalid
	}
	b, e := json.Marshal(dispatch(s, db, q))
	if e != nil {
		return e
	}
	return out.Encode(frame{Payload: b, MAC: mac(key, "reply", session, string(b))})
}
func proxy(root string, key []byte, q Request) (r Reply, err error) {
	b, e := os.ReadFile(filepath.Join(root, "cli.json"))
	if e != nil {
		return r, e
	}
	var d discovery
	if json.Unmarshal(b, &d) != nil || d.Workspace != "local" || d.Protocol != 1 || d.Endpoint != endpoint(root, d.Epoch) {
		return r, denied
	}
	c, e := dial(d.Endpoint)
	if e != nil {
		return r, e
	}
	defer func() { err = errors.Join(err, c.Close()) }()
	if e = c.SetDeadline(time.Now().Add(8 * time.Second)); e != nil {
		return r, e
	}
	in := json.NewDecoder(io.LimitReader(c, 8<<20))
	out := json.NewEncoder(c)
	nonce := rand.Text()
	if e = out.Encode(nonce); e != nil {
		return r, e
	}
	var hello frame
	if e = in.Decode(&hello); e != nil {
		return r, e
	}
	session := "local:1:" + d.Epoch + ":" + nonce + ":" + hello.Nonce
	if !hmac.Equal(hello.MAC, mac(key, "server", session)) {
		return r, denied
	}
	payload, e := json.Marshal(q)
	if e != nil {
		return r, e
	}
	if e = out.Encode(frame{Payload: payload, MAC: mac(key, "request", session, string(payload))}); e != nil {
		return r, e
	}
	var result frame
	if e = in.Decode(&result); e != nil || !hmac.Equal(result.MAC, mac(key, "reply", session, string(result.Payload))) || json.Unmarshal(result.Payload, &r) != nil || r.ID != q.ID {
		return r, denied
	}
	return r, nil
}

func Start(root string, s *workspace.Service, db *store.DB) (func() error, error) {
	key, e := pair(root, true)
	if e != nil {
		return nil, e
	}
	d := discovery{Workspace: "local", Epoch: rand.Text(), PID: os.Getpid(), Protocol: 1}
	d.Endpoint = endpoint(root, d.Epoch)
	l, e := listen(d.Endpoint)
	if e != nil {
		return nil, e
	}
	path := filepath.Join(root, "cli.json")
	f, e := os.CreateTemp(root, ".cli-")
	if e != nil {
		return nil, errors.Join(e, l.Close())
	}
	e = errors.Join(json.NewEncoder(f).Encode(d), f.Sync(), f.Close())
	if e == nil {
		e = os.Rename(f.Name(), path)
	}
	if e != nil {
		return nil, errors.Join(e, os.Remove(f.Name()), l.Close())
	}
	var wg sync.WaitGroup
	stop := make(chan struct{})
	slots := make(chan struct{}, 16)
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			c, e := l.accept()
			if e != nil {
				select {
				case <-stop:
					return
				default:
					log.Printf("CLI listener: %v", e)
					return
				}
			}
			select {
			case slots <- struct{}{}:
				wg.Add(1)
				go func() {
					defer wg.Done()
					defer func() { <-slots }()
					if err := errors.Join(serve(c, key, d, s, db), c.Close()); err != nil {
						log.Printf("CLI connection: %v", err)
					}
				}()
			default:
				if e := c.Close(); e != nil {
					log.Print(e)
				}
			}
		}
	}()
	return func() error { close(stop); err := l.Close(); wg.Wait(); return errors.Join(err, os.Remove(path)) }, nil
}
