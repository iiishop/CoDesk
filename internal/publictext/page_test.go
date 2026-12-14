package publictext

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"testing"
	"time"
)

type peer struct {
	net.Conn
	address *net.TCPAddr
}

func (p peer) RemoteAddr() net.Addr { return p.address }

func TestSingleHop(t *testing.T) {
	t.Setenv("HTTPS_PROXY", "https://proxy.test")
	key, e := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if e != nil {
		t.Fatal(e)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), DNSNames: []string{"news.test"}}
	der, e := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if e != nil {
		t.Fatal(e)
	}
	cert, e := x509.ParseCertificate(der)
	if e != nil {
		t.Fatal(e)
	}
	roots := x509.NewCertPool()
	roots.AddCert(cert)
	ip := netip.MustParseAddr("93.184.216.34")
	for _, tc := range []struct{ name, response, want string }{
		{"html", "200 OK\r\nContent-Type: text/html; charset=UTF-8\r\nSet-Cookie: a=b\r\n\r\n<article>甲&amp;乙<script>不可见</script><div hidden>隐藏</div><form>秘密</form><img src=/track>中文</article>", "甲&乙 中文"},
		{"redirect", "302 Found\r\nLocation: /other\r\n\r\n", "https://news.test/other"},
		{"protocol", "302 Found\r\nLocation: http://news.test/other\r\n\r\n", ""},
		{"plain", "200 OK\r\nContent-Type: text/plain\r\n\r\n合成", "合成"},
		{"short", "200 OK\r\nContent-Length: 100\r\nContent-Type: text/plain\r\n\r\n短", ""},
		{"gzip", "200 OK\r\nContent-Encoding: gzip\r\nContent-Type: text/plain\r\n\r\nx", ""},
		{"large", "200 OK\r\nContent-Type: text/plain\r\n\r\n" + strings.Repeat("a", 2<<20+1), ""},
		{"wrong-peer", "", ""}, {"wrong-cert", "", ""}, {"mixed", "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var count int
			lookup := func(_ context.Context, n, host string) ([]netip.Addr, error) {
				count++
				if n != "ip" || host != "news.test." || count != 1 {
					t.Fatal("dns", host)
				}
				if tc.name == "mixed" {
					return []netip.Addr{ip, netip.MustParseAddr("::ffff:127.0.0.1")}, nil
				}
				return []netip.Addr{ip}, nil
			}
			done := make(chan int, 1)
			dial := func(ctx context.Context, n, addr string) (net.Conn, error) {
				if addr != ip.String()+":443" || n != "tcp" {
					t.Error(addr)
				}
				left, right := net.Pipe()
				if e := right.SetDeadline(time.Now().Add(4 * time.Second)); e != nil {
					t.Error(e)
				}

				remote := net.TCPAddrFromAddrPort(netip.AddrPortFrom(ip, 443))
				if tc.name == "wrong-peer" {
					remote.Port = 80
				}
				go func() {
					defer right.Close()
					c := tls.Server(right, &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}})
					req, e := http.ReadRequest(bufio.NewReader(c))
					if e != nil {
						done <- 0
						return
					}
					if req.Host != "news.test" || c.ConnectionState().ServerName != "news.test" || req.Method != "GET" || req.Header.Get("Accept-Encoding") != "identity" {
						t.Error("request drift")
					}
					for _, k := range []string{"Cookie", "Authorization", "Referer", "Proxy-Authorization"} {
						if req.Header.Get(k) != "" {
							t.Error(k)
						}
					}
					_, err := io.WriteString(c, "HTTP/1.1 "+tc.response)
					if err != nil && tc.want != "" {
						t.Error(err)
					}
					done <- 1
				}()
				return peer{left, remote}, nil
			}
			ca := roots
			if tc.name == "wrong-cert" {
				ca = x509.NewCertPool()
			}
			result, e := read(t.Context(), "https://news.test/", lookup, dial, ca)
			if (e == nil) != (tc.want != "") || result.Text+result.Next != tc.want || count != 1 {
				t.Fatal(e, result, count)
			}
			if tc.name == "mixed" {
				if len(done) > 0 {
					t.Fatal("mixed dial")
				}
				return
			}
			select {
			case got := <-done:
				if (got == 1) != (tc.response != "") {
					t.Fatal("http requests", got)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("connection leaked")
			}
		})
	}
}
func TestBlockedTargets(t *testing.T) {
	for _, s := range strings.Fields("http://news.test/ https://x:y@news.test/ https://127.0.0.1 https://192.168.1.1 https://localhost https://n.local https://news.test:444 https://news.test/a?key=b https://news.test/%5c https://news.test/reset https://news.test/a/../b https://2130706433") {
		if u, e := Target(s); e == nil {
			t.Error(u)
		}
	}
	for _, s := range strings.Fields("0.1.2.3 127.0.0.1 ::ffff:10.0.0.1 100.64.0.1 169.254.169.254 192.0.2.1 198.18.0.5 240.0.0.1 ::1 2001:db8::1 2002::1 64:ff9b::1 3fff::1 fe80::1") {
		if public(netip.MustParseAddr(s)) {
			t.Fatal(s)
		}
	}
	text, e := excerpt([]byte(strings.Repeat("中文", 5000)), "text/plain")
	if e != nil || !strings.HasSuffix(text, "（已截断）") {
		t.Fatal(fmt.Sprint(e))
	}
}
