// Package publictext reads one approved HTTPS hop. A redirect is a proposal,
// never permission to resolve or contact the next host.
package publictext

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	_ "embed"
	"errors"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"golang.org/x/net/html"
)

//go:embed net.LICENSE
var License string

var denied = errors.New("public page unavailable")
var label = regexp.MustCompile("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")
var pathOK = regexp.MustCompile("^/[a-zA-Z0-9_./~-]*$")
var private = regexp.MustCompile("(?i)(token|session|secret|password|auth|invite|signature|reset|api[-_]?key|share|login|[a-z0-9_-]{32})")

func Target(raw string) (string, error) {
	if len(raw) > 2048 || strings.ContainsAny(raw, "\\?") || strings.IndexFunc(raw, func(r rune) bool { return r > 126 || r <= 32 }) >= 0 {
		return "", denied
	}
	u, e := url.Parse(raw)
	if e != nil || u.Scheme != "https" || u.User != nil || u.Opaque != "" || u.Host == "" || u.RawPath != "" || u.RawQuery != "" || u.ForceQuery {
		return "", denied
	}
	host := strings.ToLower(u.Hostname())
	if !strings.EqualFold(u.Host, host) && !strings.EqualFold(u.Host, host+":443") || len(host) > 253 {
		return "", denied
	}
	parts := strings.Split(host, ".")
	if len(parts) < 2 {
		return "", denied
	}
	for _, part := range parts {
		if !label.MatchString(part) || strings.HasPrefix(part, "xn--") {
			return "", denied
		}
	}
	last := parts[len(parts)-1]
	if len(last) < 2 || strings.Trim(last, "abcdefghijklmnopqrstuvwxyz") != "" {
		return "", denied
	}
	switch last {
	case "localhost", "local", "internal", "lan", "home", "arpa", "onion", "corp", "intranet", "invalid":
		return "", denied
	}
	if u.Path == "" {
		u.Path = "/"
	}
	if !pathOK.MatchString(u.Path) || private.MatchString(u.Path) || strings.Contains(u.Path+"/", "/../") || strings.Contains(u.Path+"/", "/./") || strings.Contains(u.Path, "//") {
		return "", denied
	}
	return "https://" + host + u.Path, nil
}

var special = func() []netip.Prefix {
	var out []netip.Prefix
	for _, s := range strings.Fields("0.0.0.0/8 100.64.0.0/10 169.254.0.0/16 192.0.0.0/24 192.0.2.0/24 192.31.196.0/24 192.52.193.0/24 192.88.99.0/24 192.175.48.0/24 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 240.0.0.0/4 2001::/23 2001:db8::/32 2002::/16 2620:4f:8000::/48 3fff::/20") {
		out = append(out, netip.MustParsePrefix(s))
	}
	return out
}()

func public(ip netip.Addr) bool {
	if ip.Zone() != "" {
		return false
	}
	ip = ip.Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Is6() && ip.As16()[0]>>5 != 1 {
		return false
	}
	for _, p := range special {
		if p.Contains(ip) {
			return false
		}
	}
	return true
}

type Page struct{ Next, Text string }
type resolver func(context.Context, string, string) ([]netip.Addr, error)
type dialer func(context.Context, string, string) (net.Conn, error)

func Read(ctx context.Context, address string) (Page, error) {
	r := net.Resolver{PreferGo: true, StrictErrors: true}
	d := net.Dialer{Timeout: 3 * time.Second}
	return read(ctx, address, r.LookupNetIP, d.DialContext, nil)
}
func read(ctx context.Context, address string, lookup resolver, dial dialer, roots *x509.CertPool) (out Page, err error) {
	// Deliberately discard transport errors: they may include a private path.
	defer func() {
		if err != nil {
			out = Page{}
			err = denied
		}
	}()
	target, e := Target(address)
	if e != nil || target != address {
		return out, denied
	}
	req, e := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if e != nil {
		return out, denied
	}
	req.Header.Set("Accept-Encoding", "identity")
	req.Header.Set("Accept", "text/plain, text/html")
	host := req.URL.Hostname()
	dns, cancel := context.WithTimeout(ctx, 3*time.Second)
	ips, e := lookup(dns, "ip", host+".")
	cancel()
	if e != nil || len(ips) == 0 {
		return out, denied
	}
	for _, ip := range ips {
		if !public(ip) {
			return out, denied
		}
	}
	pinned := netip.AddrPortFrom(ips[0].Unmap(), 443)
	tr := &http.Transport{DisableCompression: true, DisableKeepAlives: true, MaxResponseHeaderBytes: 32768, TLSHandshakeTimeout: 3 * time.Second, ResponseHeaderTimeout: 5 * time.Second}
	if roots != nil {
		tr.TLSClientConfig = &tls.Config{RootCAs: roots}
	}
	tr.DialContext = func(dc context.Context, network, addr string) (net.Conn, error) {
		if addr != host+":443" || ctx.Err() != nil {
			return nil, denied
		}
		bounded, stop := context.WithTimeout(dc, 3*time.Second)
		defer stop()
		unregister := context.AfterFunc(ctx, stop)
		defer unregister()
		conn, e := dial(bounded, "tcp", pinned.String())
		if e != nil {
			return nil, denied
		}
		peer, ok := conn.RemoteAddr().(*net.TCPAddr)
		if !ok || peer.Port != 443 || peer.Zone != "" || peer.AddrPort().Addr().Unmap() != pinned.Addr() || ctx.Err() != nil {
			return nil, errors.Join(denied, conn.Close())
		}
		return conn, nil
	}
	defer tr.CloseIdleConnections()
	resp, e := tr.RoundTrip(req)
	if e != nil {
		return out, denied
	}
	defer func() { err = errors.Join(err, resp.Body.Close()) }()
	switch resp.StatusCode {
	case 301, 302, 303, 307, 308:
		loc := resp.Header.Values("Location")
		if len(loc) != 1 || loc[0] == "" || strings.ContainsAny(loc[0], "\\?%") {
			return out, denied
		}
		ref, e := url.Parse(loc[0])
		if e != nil {
			return out, denied
		}
		out.Next, e = Target(req.URL.ResolveReference(ref).String())
		return out, e
	case 200:
	default:
		return out, denied
	}
	const limit = 2 << 20
	enc := resp.Header.Values("Content-Encoding")
	if len(enc) > 1 || len(enc) == 1 && !strings.EqualFold(enc[0], "identity") || resp.ContentLength > limit || len(resp.Header.Values("Content-Disposition")) != 0 || len(resp.Header.Values("Content-Type")) != 1 {
		return out, denied
	}
	typ, params, e := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if e != nil || typ != "text/plain" && typ != "text/html" || params["charset"] != "" && !strings.EqualFold(params["charset"], "utf-8") {
		return out, denied
	}
	raw, e := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if e != nil || len(raw) > limit || !utf8.Valid(raw) || ctx.Err() != nil {
		return out, denied
	}
	out.Text, e = excerpt(raw, typ)
	return out, e
}
func excerpt(raw []byte, typ string) (string, error) {
	text := string(raw)
	if typ == "text/html" {
		z := html.NewTokenizer(bytes.NewReader(raw))
		var b strings.Builder
		var hidden []string
		for {
			k := z.Next()
			if k == html.ErrorToken {
				if z.Err() != io.EOF || len(hidden) > 0 {
					return "", denied
				}
				break
			}
			t := z.Token()
			switch k {
			case html.StartTagToken:
				switch t.Data {
				case "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr":
					continue
				}
				skip := false
				switch t.Data {
				case "head", "script", "style", "template", "form", "iframe", "object", "svg", "math", "noscript", "nav", "footer", "canvas", "audio", "video", "textarea", "button":
					skip = true
				}
				for _, a := range t.Attr {
					if a.Key == "hidden" || a.Key == "aria-hidden" && strings.EqualFold(a.Val, "true") || a.Key == "style" || a.Key == "inert" {
						skip = true
					}
				}
				if skip || len(hidden) > 0 {
					hidden = append(hidden, t.Data)
					if len(hidden) > 128 {
						return "", denied
					}
				}
			case html.EndTagToken:
				if n := len(hidden); n > 0 && hidden[n-1] == t.Data {
					hidden = hidden[:n-1]
				}
			case html.TextToken:
				if len(hidden) == 0 {
					b.WriteString(t.Data)
					b.WriteByte('\n')
				}
			}
		}
		text = b.String()
	}
	text = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) && !unicode.IsSpace(r) || unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, text)
	text = strings.Join(strings.Fields(text), " ")
	if text == "" {
		return "", denied
	}
	if len(text) > 15000 {
		text = text[:15000]
		for !utf8.ValidString(text) {
			text = text[:len(text)-1]
		}
		text += "（已截断）"
	}
	return text, nil
}
