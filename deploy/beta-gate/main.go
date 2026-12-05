// Command beta-gate is the Cloche beta gatekeeper: a Telegram bot that hands out beta passes
// and the forward_auth endpoint Caddy asks before room-creation requests, plus the beta notice
// page that Pull up a chair opens when creation needs a pass.
// It is a separate service: meet-signal and the client never see a Telegram ID or a pass.
package main

import (
	"context"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"syscall"
	"time"
)

var domainRe = regexp.MustCompile(`^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$`)

func main() {
	if err := run(); err != nil {
		// Names the failing setting only, never a value.
		fmt.Fprintln(os.Stderr, "beta-gate:", err)
		os.Exit(2)
	}
}

func run() error {
	token := os.Getenv("TELEGRAM_BOT_TOKEN")
	if token == "" {
		return fmt.Errorf("TELEGRAM_BOT_TOKEN is not set")
	}
	admin, err := strconv.ParseInt(os.Getenv("ADMIN_TELEGRAM_ID"), 10, 64)
	if err != nil || admin <= 0 {
		return fmt.Errorf("ADMIN_TELEGRAM_ID must be a positive integer")
	}
	domain := os.Getenv("LATCH_DOMAIN")
	if !domainRe.MatchString(domain) {
		return fmt.Errorf("LATCH_DOMAIN is not a host name")
	}
	dir := envOr("DATA_DIR", "/data")
	addr := envOr("ADDR", ":8081")

	store, err := OpenStore(dir)
	if err != nil {
		return fmt.Errorf("cannot open the store in DATA_DIR")
	}
	bot := &Bot{
		API:     "https://api.telegram.org/bot" + token,
		Client:  &http.Client{Timeout: 70 * time.Second},
		Store:   store,
		AdminID: admin,
		Domain:  domain,
	}
	srv := &http.Server{
		Addr:              addr,
		Handler:           &Gate{Store: store, BotUsername: bot.Username},
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       2 * time.Minute,
		// The default error log writes the peer address on bad requests.
		ErrorLog: log.New(io.Discard, "", 0),
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	go bot.Run(ctx)
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		return fmt.Errorf("cannot listen on ADDR")
	}
	return nil
}

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}
