package main

import (
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"

	gormstudio "github.com/Araryarch67/gorm-studio-fiber"
	"github.com/Araryarch67/gorm-studio-fiber/sshtunnel"
	"github.com/glebarez/sqlite"
	"github.com/gofiber/fiber/v2"
	"gorm.io/gorm"
)

func main() {
	dsn := flag.String("dsn", "", "SQLite file path or DSN (e.g. ./app.db)")
	addr := flag.String("addr", "127.0.0.1:5555", "Listen address (defaults to localhost only)")
	prefix := flag.String("prefix", "/studio", "URL prefix for Studio UI")
	title := flag.String("title", "GORM Studio", "Brand title shown in the UI")
	readOnly := flag.Bool("readonly", false, "Enable read-only mode (blocks writes & non-SELECT SQL)")
	mask := flag.String("mask", "password,password_hash,secret,token,api_key", "Comma-separated sensitive column names to mask")

	// Optional SSH tunnel flags (for forwarding remote TCP services)
	sshAddr := flag.String("ssh", "", "Optional SSH bastion address (e.g. 203.0.113.10:22)")
	sshUser := flag.String("ssh-user", "", "SSH username")
	sshKey := flag.String("ssh-key", "", "Path to SSH private key")
	sshRemote := flag.String("ssh-remote", "", "Remote DB host:port behind SSH (e.g. 127.0.0.1:5432)")
	sshInsecure := flag.Bool("ssh-insecure", false, "Skip SSH known_hosts verification (dev only)")

	flag.Parse()

	if *dsn == "" {
		fmt.Fprintln(os.Stderr, "Usage: gorm-studio --dsn ./my.db [--addr 127.0.0.1:5555] [--readonly]")
		flag.PrintDefaults()
		os.Exit(1)
	}

	if *sshAddr != "" {
		tunnel, err := sshtunnel.Open(sshtunnel.Config{
			SSHAddr:               *sshAddr,
			User:                  *sshUser,
			PrivateKeyPath:        *sshKey,
			RemoteAddr:            *sshRemote,
			InsecureIgnoreHostKey: *sshInsecure,
		})
		if err != nil {
			log.Fatalf("SSH tunnel error: %v", err)
		}
		defer tunnel.Close()
		log.Printf("SSH tunnel active: %s -> %s (via %s)", tunnel.LocalAddr(), *sshRemote, *sshAddr)
	}

	db, err := gorm.Open(sqlite.Open(*dsn), &gorm.Config{})
	if err != nil {
		log.Fatalf("failed to open database: %v", err)
	}

	var maskCols []string
	for _, col := range strings.Split(*mask, ",") {
		if c := strings.TrimSpace(col); c != "" {
			maskCols = append(maskCols, c)
		}
	}

	app := fiber.New(fiber.Config{
		DisableStartupMessage: true,
		AppName:               *title,
	})

	gormstudio.MustMount(app, db, gormstudio.Config{
		Prefix:      *prefix,
		Title:       *title,
		ReadOnly:    *readOnly,
		LocalOnly:   strings.HasPrefix(*addr, "127.0.0.1") || strings.HasPrefix(*addr, "localhost"),
		MaskColumns: maskCols,
	})

	go func() {
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
		<-sig
		_ = app.Shutdown()
	}()

	log.Printf("%s running at http://%s%s", *title, *addr, *prefix)
	if err := app.Listen(*addr); err != nil {
		log.Fatal(err)
	}
}
