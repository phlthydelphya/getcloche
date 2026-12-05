package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// testCert makes a throwaway ECDSA P-256 certificate for 127.0.0.1 and the
// pool that trusts it. Nothing here is a secret: it never leaves the test.
func testCert(t testing.TB) (tls.Certificate, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		// Set so CreateCertificate never derives it: on a go 1.23 language line
		// that derivation uses SHA-1 and panics under fips140=only.
		SubjectKeyId: []byte{1, 2, 3, 4},
		Subject:      pkix.Name{CommonName: "latch-test"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
		DNSNames:     []string{"localhost"},
		IsCA:         true, BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(leaf)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}, pool
}

// countingListener counts Accept calls on the dedicated listener under one
// test server. One server per test, so the count is that test's alone.
type countingListener struct {
	net.Listener
	accepted atomic.Int32
}

func (l *countingListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err == nil {
		l.accepted.Add(1)
	}
	return c, err
}

func newCountingListener(t testing.TB) *countingListener {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	return &countingListener{Listener: ln}
}

// startPlainServer serves h over plain HTTP on a counting listener.
func startPlainServer(t testing.TB, h http.Handler) (*httptest.Server, *countingListener) {
	t.Helper()
	ln := newCountingListener(t)
	srv := httptest.NewUnstartedServer(h)
	srv.Listener = ln
	srv.Start()
	t.Cleanup(srv.Close)
	return srv, ln
}

// startTLSServer serves h over TLS, using the production TLS config from
// serverTLSConfig plus the test certificate, on a counting listener.
func startTLSServer(t testing.TB, h http.Handler, cert tls.Certificate) (*httptest.Server, *countingListener) {
	t.Helper()
	ln := newCountingListener(t)
	srv := httptest.NewUnstartedServer(h)
	srv.Listener = ln
	cfg := serverTLSConfig()
	cfg.Certificates = []tls.Certificate{cert}
	srv.TLS = cfg
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv, ln
}
