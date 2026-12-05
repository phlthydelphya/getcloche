package signal

import (
	"bufio"
	"encoding/base64"
	"io"
	"log"
	"net"
	"net/http"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"latch.local/meet-signal/internal/focus"
)

// Test K (SEC-TOK-1 kit 4.1, F4): what an unauthenticated caller can hold.
// K1 is the exposure that exists today: N connections that never finish a
// request, bounded by ReadHeaderTimeout. K2 is the exposure after the
// change: N upgraded sockets that never send the auth message, bounded by
// authTimeout. Both are measured in this process with raw TCP clients, the
// real ServeWS behind an http.Server as main.go configures it, and the
// server's own ConnState hook as the count of held connections.
//
// N is fixed. The memory caps (KQ7, recorded on the board with OD65) are
// asserted in a non-race build; a race build logs the figures and asserts
// only the structural parts, because the race detector inflates memory.
//
// The client side runs on a few workers, each dial paced against the
// server's accept count: sequential dials ran slower than the server's
// windows under -race on a loaded machine (K1 sockets aged past
// ReadHeaderTimeout before the sample; a K2 socket passed authTimeout before
// its 101 was read), and connects that outrun the accept loop overflow the
// listen backlog, which Windows answers with a reset instead of queueing.

const (
	holdN           = 1000
	holdPerSocket   = 128 << 10 // K2 per held socket
	holdOverIdle    = 96 << 10  // K2 minus K1 per socket
	holdTotalLimit  = 128 << 20 // K2 total at N
	holdWorkers     = 8
	holdOutstanding = 32              // dialed but not yet accepted by the server
	holdHeaderWait  = 5 * time.Second // as cmd/meet-signal/main.go
)

// memSample is heap plus stack in use after two collections.
func memSample() uint64 {
	runtime.GC()
	runtime.GC()
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	return ms.HeapAlloc + ms.StackInuse
}

// forEachSocket runs fn for every index on holdWorkers goroutines, pacing
// so that at most holdOutstanding sockets are dialed but not yet accepted
// (accepted reports the server's count), and fails the test with the first
// error. Nothing is retried.
func forEachSocket(t *testing.T, accepted func() int64, fn func(i int) error) {
	t.Helper()
	var wg sync.WaitGroup
	var next atomic.Int64
	var mu sync.Mutex
	var firstErr error
	acceptedBefore := accepted()
	for w := 0; w < holdWorkers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				i := int(next.Add(1) - 1)
				if i >= holdN {
					return
				}
				mu.Lock()
				stop := firstErr != nil
				mu.Unlock()
				if stop {
					return
				}
				for int64(i)-(accepted()-acceptedBefore) >= holdOutstanding {
					time.Sleep(200 * time.Microsecond)
				}
				if err := fn(i); err != nil {
					mu.Lock()
					if firstErr == nil {
						firstErr = err
					}
					mu.Unlock()
					return
				}
			}
		}()
	}
	wg.Wait()
	if firstErr != nil {
		t.Fatalf("%v (N is fixed; this is a stop, not a reason to lower it)", firstErr)
	}
}

func TestWSAuthHoldCost(t *testing.T) {
	setAuthTimeout(t, 3*time.Second)
	h := NewHub(focus.NewClient("http://127.0.0.1:1"), log.New(io.Discard, "", 0))
	h.RequireHostToken = true
	reg := newRecordingRegistry()
	h.SetRegistry(reg)
	// returned counts ServeWS returns: a hijacked connection reports no
	// further ConnState, so held K2 sockets are hijacked minus returned.
	var returned atomic.Int64
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		h.ServeWS(w, r)
		returned.Add(1)
	})

	var stateNew, stateClosed, stateHijacked atomic.Int64
	srv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: holdHeaderWait,
		ConnState: func(_ net.Conn, s http.ConnState) {
			switch s {
			case http.StateNew:
				stateNew.Add(1)
			case http.StateClosed:
				stateClosed.Add(1)
			case http.StateHijacked:
				stateHijacked.Add(1)
			}
		},
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go srv.Serve(ln)
	t.Cleanup(func() { srv.Close() })
	addr := ln.Addr().String()

	closeAll := func(conns []net.Conn) {
		for _, c := range conns {
			if c != nil {
				c.Close()
			}
		}
	}
	waitFor := func(what string, cond func() bool) {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for !cond() {
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting for %s", what)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}

	goroutinesBefore := runtime.NumGoroutine()

	// K1: N connections, nothing sent. The sample must land before the
	// first socket reaches ReadHeaderTimeout, or the count means nothing.
	base1 := memSample()
	conns := make([]net.Conn, holdN)
	k1Start := time.Now()
	forEachSocket(t, stateNew.Load, func(i int) error {
		c, err := net.DialTimeout("tcp", addr, 5*time.Second)
		if err != nil {
			return err
		}
		conns[i] = c
		return nil
	})
	k1Dial := time.Since(k1Start)
	waitFor("the server to accept N connections", func() bool { return stateNew.Load() >= holdN })
	time.Sleep(time.Second)
	k1 := memSample()
	k1Age := time.Since(k1Start)
	held1 := stateNew.Load() - stateClosed.Load()
	k1Total := int64(k1) - int64(base1)
	k1Per := k1Total / holdN
	t.Logf("K1 idle: N=%d held=%d total=%d bytes per-socket=%d bytes (%.1f KiB) goroutines=%d dial-phase=%v sample-at=%v", holdN, held1, k1Total, k1Per, float64(k1Per)/1024, runtime.NumGoroutine(), k1Dial.Round(time.Millisecond), k1Age.Round(time.Millisecond))
	if k1Age >= holdHeaderWait {
		t.Fatalf("K1: the sample came %v after the first dial, past ReadHeaderTimeout %v (dial phase %v): the machine is too slow for this measurement", k1Age.Round(time.Millisecond), holdHeaderWait, k1Dial.Round(time.Millisecond))
	}
	if held1 != holdN {
		t.Fatalf("K1: ConnState counted %d held connections, want %d", held1, holdN)
	}
	closeAll(conns)
	waitFor("the server to drop the K1 connections", func() bool { return stateClosed.Load() >= holdN })

	// K2: N upgraded sockets, no auth message. Each worker dials, sends the
	// upgrade and reads the 101 on its own socket, so upgraded[i] is when
	// that socket's auth deadline had already been set by the server.
	key := base64.StdEncoding.EncodeToString([]byte("0123456789abcdef"))
	request := "GET /ws HTTP/1.1\r\nHost: " + addr + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: " + key + "\r\nSec-WebSocket-Version: 13\r\n\r\n"
	base2 := memSample()
	hijackedBefore, returnedBefore := stateHijacked.Load(), returned.Load()
	conns = make([]net.Conn, holdN)
	readers := make([]*bufio.Reader, holdN)
	upgraded := make([]time.Time, holdN)
	k2Start := time.Now()
	forEachSocket(t, stateNew.Load, func(i int) error {
		c, err := net.DialTimeout("tcp", addr, 5*time.Second)
		if err != nil {
			return err
		}
		conns[i] = c
		if _, err := io.WriteString(c, request); err != nil {
			return err
		}
		c.SetReadDeadline(time.Now().Add(10 * time.Second))
		r := bufio.NewReaderSize(c, 512)
		status, err := r.ReadString('\n')
		if err != nil || !strings.HasPrefix(status, "HTTP/1.1 101 ") {
			return &holdError{"socket " + strconv.Itoa(i) + ": status " + strconv.Quote(status) + ", want 101", err}
		}
		for {
			line, err := r.ReadString('\n')
			if err != nil {
				return err
			}
			if line == "\r\n" {
				break
			}
		}
		readers[i] = r
		upgraded[i] = time.Now()
		return nil
	})
	k2Dial := time.Since(k2Start)
	earliest, latest := upgraded[0], upgraded[0]
	for _, u := range upgraded {
		if u.Before(earliest) {
			earliest = u
		}
		if u.After(latest) {
			latest = u
		}
	}
	waitFor("the server to hijack N connections", func() bool { return stateHijacked.Load()-hijackedBefore >= holdN })
	time.Sleep(time.Second)
	k2 := memSample()
	sampleAt := time.Now()
	held2 := (stateHijacked.Load() - hijackedBefore) - (returned.Load() - returnedBefore)
	k2Total := int64(k2) - int64(base2)
	k2Per := k2Total / holdN
	t.Logf("K2 upgraded: N=%d held=%d total=%d bytes (%.1f MiB) per-socket=%d bytes (%.1f KiB) over-idle=%d bytes (%.1f KiB) goroutines=%d upgrade-phase=%v spread=%v sample-at=%v", holdN, held2, k2Total, float64(k2Total)/(1<<20), k2Per, float64(k2Per)/1024, k2Per-k1Per, float64(k2Per-k1Per)/1024, runtime.NumGoroutine(), k2Dial.Round(time.Millisecond), latest.Sub(earliest).Round(time.Millisecond), sampleAt.Sub(earliest).Round(time.Millisecond))
	t.Logf("K caps: per-socket %d KiB, over-idle %d KiB, total %d MiB; race build: %v (caps %s)", holdPerSocket>>10, holdOverIdle>>10, holdTotalLimit>>20, raceEnabled, map[bool]string{true: "logged only", false: "asserted"}[raceEnabled])
	if sampleAt.Sub(earliest) >= authTimeout {
		t.Fatalf("K2: the sample came %v after the first upgrade, past authTimeout %v (upgrade phase %v): the machine is too slow for this measurement", sampleAt.Sub(earliest).Round(time.Millisecond), authTimeout, k2Dial.Round(time.Millisecond))
	}
	if held2 != holdN {
		t.Fatalf("K2: %d upgraded sockets still held at the sample, want %d", held2, holdN)
	}
	h.mu.Lock()
	rooms := len(h.rooms)
	h.mu.Unlock()
	if rooms != 0 || reg.counts() != (registryCounts{}) {
		t.Fatalf("K2: rooms=%d registry=%+v, want none and all zero", rooms, reg.counts())
	}
	if !raceEnabled {
		if k2Per > holdPerSocket {
			t.Errorf("K2 per-socket cost %d bytes exceeds the cap %d", k2Per, holdPerSocket)
		}
		if k2Per-k1Per > holdOverIdle {
			t.Errorf("K2 minus K1 per socket %d bytes exceeds the cap %d", k2Per-k1Per, holdOverIdle)
		}
		if k2Total > holdTotalLimit {
			t.Errorf("K2 total %d bytes exceeds the cap %d", k2Total, holdTotalLimit)
		}
	}

	// Release: every socket reads a close frame by authTimeout + 1 s after
	// its own upgrade, and the goroutines go back to the baseline.
	for i, c := range conns {
		c.SetReadDeadline(upgraded[i].Add(authTimeout + time.Second))
		b, err := readers[i].ReadByte()
		if err != nil {
			t.Fatalf("socket %d: no close frame by %v after its upgrade: %v", i, authTimeout+time.Second, err)
		}
		if b&0x0f != 0x8 {
			t.Fatalf("socket %d: first frame opcode %#x, want close (0x8)", i, b&0x0f)
		}
	}
	closeAll(conns)
	waitFor("goroutines to return to the baseline", func() bool {
		runtime.GC()
		n := runtime.NumGoroutine()
		return n <= goroutinesBefore+20
	})
	t.Logf("K release: all %d sockets read a close by %v after their upgrade; goroutines %d (baseline %d)", holdN, authTimeout+time.Second, runtime.NumGoroutine(), goroutinesBefore)
}

type holdError struct {
	msg string
	err error
}

func (e *holdError) Error() string {
	if e.err != nil {
		return e.msg + ": " + e.err.Error()
	}
	return e.msg
}
