package main

import (
	"crypto/tls"
	"errors"
	"fmt"
)

// fipsBuild is "1" in a FIPS build. The shipped image sets it with
// -ldflags "-X main.fipsBuild=1" (Dockerfile build arg LATCH_FIPS, default 1).
// A FIPS build must never run with the module off or on any module other than
// the validated one, so the check below refuses to start.
var fipsBuild string

// fipsModuleVersion is the only Go Cryptographic Module version a FIPS build
// may link: v1.0.0, CMVP certificate #5247. The toolchain does not stop a
// build from linking another one (go1.26.x accepts GOFIPS140=v1.26.0, which is
// not validated), so the startup check does.
const fipsModuleVersion = "v1.0.0"

// checkFIPS is the FIPS startup check. fipsBuild says whether this binary was
// built as a FIPS build; enabled and version are fips140.Enabled() and
// fips140.Version(), passed in so tests can vary them without a second build.
func checkFIPS(fipsBuild, enabled bool, version string) error {
	if !fipsBuild {
		return nil
	}
	if !enabled {
		return errors.New("refusing to start: this is a FIPS build and fips140 mode is off (check GODEBUG=fips140 and GOFIPS140)")
	}
	if version != fipsModuleVersion {
		return fmt.Errorf("refusing to start: this is a FIPS build and the linked Go Cryptographic Module is %q, want %q", version, fipsModuleVersion)
	}
	return nil
}

// tlsEnabled reports whether meet-signal terminates TLS itself. Both variables
// set means yes, neither means plain HTTP (dev, or a proxy in front), and one
// without the other is a startup error.
func tlsEnabled(certFile, keyFile string) (bool, error) {
	switch {
	case certFile == "" && keyFile == "":
		return false, nil
	case certFile != "" && keyFile != "":
		return true, nil
	}
	return false, errors.New("TLS_CERT_FILE and TLS_KEY_FILE must be set together or not at all")
}

// serverTLSConfig is the listener's TLS config: TLS 1.3 only. CurvePreferences
// stays nil on purpose (FIPS-01 D1b, ruled (W)). Latch makes no FIPS claim
// about the TLS key exchange. Do not restrict the groups here without a new
// ruling.
func serverTLSConfig() *tls.Config {
	return &tls.Config{MinVersion: tls.VersionTLS13}
}
