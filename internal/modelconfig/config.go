package modelconfig

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"net/netip"
	"net/url"
	"strings"

	"github.com/iiishop/CoDesk/internal/pi"
	"github.com/iiishop/CoDesk/internal/store"
)

type Store struct {
	Root string
	DB   *store.DB
}

const configKey = "m1.model"

type Options struct {
	Provider       string `json:"provider"`
	BaseURL        string `json:"baseUrl"`
	Model          string `json:"model"`
	SupportsVision *bool  `json:"supportsVision,omitempty"`
}

type storedConfig struct {
	Options
	Secret []byte `json:"sealedKey"`
}

func normalize(o Options) (Options, error) {
	o.Provider, o.Model = strings.TrimSpace(o.Provider), strings.TrimSpace(o.Model)
	if o.Provider == "openai" && strings.TrimSpace(o.BaseURL) == "" {
		o.BaseURL = "https://api.openai.com/v1"
	}
	if o.Provider != "openai" && o.Provider != "openai-compatible" {
		return Options{}, errors.New("choose OpenAI or OpenAI-compatible")
	}
	o.BaseURL = strings.TrimRight(strings.TrimSpace(o.BaseURL), "/")
	u, err := url.Parse(o.BaseURL)
	if err != nil || u.User != nil || u.Hostname() == "" || u.Opaque != "" || u.RawQuery != "" || u.ForceQuery || strings.Contains(o.BaseURL, "#") || len(o.BaseURL) > 1024 {
		return Options{}, errors.New("enter a base URL without credentials, query or fragment")
	}
	ip, parseErr := netip.ParseAddr(u.Hostname())
	if u.Scheme != "https" && !(u.Scheme == "http" && ((parseErr == nil && ip.IsLoopback()) || strings.EqualFold(u.Hostname(), "localhost"))) {
		return Options{}, errors.New("model URL requires HTTPS or local loopback HTTP")
	}
	if o.Model == "" || len(o.Model) > 256 || strings.ContainsAny(o.Model, "\r\n\x00") {
		return Options{}, errors.New("enter a model ID")
	}
	return o, nil
}

func (s Store) read(ctx context.Context) (storedConfig, error) {
	var out storedConfig
	if s.DB == nil {
		return out, errors.New("model settings are unavailable")
	}
	value, err := s.DB.Get(ctx, configKey)
	if err != nil {
		return out, err
	}
	return decodeConfig(value)
}
func decodeConfig(value string) (storedConfig, error) {
	var out storedConfig
	if value == "" {
		return out, nil
	}
	if err := json.Unmarshal([]byte(value), &out); err != nil {
		return storedConfig{}, errors.New("stored model settings are invalid")
	}
	return out, nil
}

func (s Store) Public(ctx context.Context) (Options, bool, error) {
	c, err := s.read(ctx)
	return c.Options, len(c.Secret) > 0, err
}

func (s Store) Resolve(ctx context.Context, options Options, key string) (pi.ModelConfig, error) {
	old, err := s.read(ctx)
	if err != nil {
		return pi.ModelConfig{}, err
	}
	if options == (Options{}) {
		options = old.Options
	}
	if options == (Options{}) {
		return pi.ModelConfig{}, errors.New("configure a model first")
	}
	options, err = normalize(options)
	if err != nil {
		return pi.ModelConfig{}, err
	}
	if key == "" && len(old.Secret) > 0 {
		if old.BaseURL != options.BaseURL || old.Provider != options.Provider {
			return pi.ModelConfig{}, errors.New("re-enter the API key when changing providers or endpoints")
		}
		aad, err := json.Marshal(old.Options)
		if err != nil {
			return pi.ModelConfig{}, err
		}
		cleartext, err := unseal(s.Root, old.Secret, aad)
		if err != nil {
			return pi.ModelConfig{}, errors.New("saved API key is unavailable; re-enter it")
		}
		key = string(cleartext)
		clear(cleartext)
	}
	key = strings.TrimSpace(key)
	if key == "" || len(key) > 4096 || strings.IndexFunc(key, func(r rune) bool { return r < 33 || r > 126 }) >= 0 {
		return pi.ModelConfig{}, errors.New("enter a valid API key")
	}
	return pi.ModelConfig{BaseURL: options.BaseURL, Model: options.Model, APIKey: key, SupportsVision: options.SupportsVision}, nil
}

func (s Store) Prepare(ctx context.Context, options Options, key string, clearKey bool) (Options, bool, string, error) {
	var err error
	options, err = normalize(options)
	if err != nil {
		return Options{}, false, "", err
	}
	c := storedConfig{Options: options}
	if !clearKey {
		resolved, err := s.Resolve(ctx, options, key)
		if err != nil {
			return Options{}, false, "", err
		}
		aad, err := json.Marshal(options)
		if err != nil {
			return Options{}, false, "", err
		}
		plaintext := []byte(resolved.APIKey)
		c.Secret, err = seal(s.Root, plaintext, aad)
		clear(plaintext)
		if err != nil {
			return Options{}, false, "", errors.New("could not protect the model credential locally")
		}
	}
	payload, err := json.Marshal(c)
	if err != nil {
		return Options{}, false, "", err
	}
	return options, len(c.Secret) > 0, string(payload), nil
}

func (s Store) Commit(ctx context.Context, tx *sql.Tx, payload string) error {
	return store.SetSetting(ctx, tx, configKey, payload)
}

// Target binds a disclosure preview to the stored configuration, including
// rotations that leave the public model and endpoint unchanged.
func (s Store) Target(ctx context.Context) (Options, bool, [32]byte, error) {
	c, err := s.read(ctx)
	return c.Options, len(c.Secret) > 0, sha256.Sum256(c.Secret), err
}

// TargetTx checks authorization against the same snapshot as the canvas edit.
func TargetTx(tx *sql.Tx) (Options, bool, [32]byte, error) {
	var raw string
	if err := tx.QueryRow("SELECT value FROM settings WHERE key=?", configKey).Scan(&raw); err != nil {
		return Options{}, false, [32]byte{}, err
	}
	c, err := decodeConfig(raw)
	return c.Options, len(c.Secret) > 0, sha256.Sum256(c.Secret), err
}
