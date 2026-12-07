package sshtunnel

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

// Config configures an SSH port-forwarding tunnel to a remote database.
type Config struct {
	// SSHAddr is the SSH bastion/server address, e.g. "203.0.113.10:22".
	SSHAddr string

	// User is the SSH username, e.g. "ubuntu" or "root".
	User string

	// PrivateKeyPath is the path to an SSH private key file (e.g. ~/.ssh/id_ed25519).
	PrivateKeyPath string

	// PrivateKeyPEM allows providing the raw PEM private key bytes directly (e.g. from env/secret manager).
	PrivateKeyPEM []byte

	// Passphrase is the optional passphrase for an encrypted private key.
	Passphrase string

	// Password is optional SSH password authentication (prefer PrivateKeyPath/PrivateKeyPEM).
	Password string

	// RemoteAddr is the database address reachable from the SSH host,
	// e.g. "127.0.0.1:5432" (PostgreSQL) or "rds-endpoint.amazonaws.com:3306" (MySQL).
	RemoteAddr string

	// LocalAddr is the local loopback address to listen on.
	// Defaults to "127.0.0.1:0" (auto-assigns a free ephemeral port).
	LocalAddr string

	// KnownHostsPath is the path to the SSH known_hosts file for host key verification.
	// Defaults to ~/.ssh/known_hosts.
	KnownHostsPath string

	// InsecureIgnoreHostKey disables SSH host key verification.
	// Only set to true in trusted dev environments where known_hosts is unavailable.
	InsecureIgnoreHostKey bool

	// Timeout sets the SSH dial timeout. Defaults to 10 seconds.
	Timeout time.Duration
}

// Tunnel represents an active local-to-remote SSH port forwarder.
type Tunnel struct {
	client   *ssh.Client
	listener net.Listener
	remote   string
	closeCh  chan struct{}
	once     sync.Once
}

// Open establishes the SSH connection and starts forwarding local TCP connections
// to Config.RemoteAddr through the SSH server.
func Open(cfg Config) (*Tunnel, error) {
	if cfg.SSHAddr == "" {
		return nil, errors.New("sshtunnel: SSHAddr is required")
	}
	if cfg.User == "" {
		return nil, errors.New("sshtunnel: User is required")
	}
	if cfg.RemoteAddr == "" {
		return nil, errors.New("sshtunnel: RemoteAddr is required")
	}
	if cfg.LocalAddr == "" {
		cfg.LocalAddr = "127.0.0.1:0"
	}
	if cfg.Timeout <= 0 {
		cfg.Timeout = 10 * time.Second
	}

	authMethods, err := buildAuthMethods(cfg)
	if err != nil {
		return nil, err
	}

	hostKeyCallback, err := buildHostKeyCallback(cfg)
	if err != nil {
		return nil, err
	}

	sshCfg := &ssh.ClientConfig{
		User:            cfg.User,
		Auth:            authMethods,
		HostKeyCallback: hostKeyCallback,
		Timeout:         cfg.Timeout,
	}

	client, err := ssh.Dial("tcp", cfg.SSHAddr, sshCfg)
	if err != nil {
		return nil, fmt.Errorf("sshtunnel: ssh dial %s: %w", cfg.SSHAddr, err)
	}

	listener, err := net.Listen("tcp", cfg.LocalAddr)
	if err != nil {
		_ = client.Close()
		return nil, fmt.Errorf("sshtunnel: listen %s: %w", cfg.LocalAddr, err)
	}

	t := &Tunnel{
		client:   client,
		listener: listener,
		remote:   cfg.RemoteAddr,
		closeCh:  make(chan struct{}),
	}

	go t.acceptLoop()
	return t, nil
}

// LocalAddr returns the local host:port (e.g. "127.0.0.1:54321") that GORM should connect to.
func (t *Tunnel) LocalAddr() string {
	return t.listener.Addr().String()
}

// LocalPort returns the local TCP port number assigned to the tunnel.
func (t *Tunnel) LocalPort() int {
	if tcpAddr, ok := t.listener.Addr().(*net.TCPAddr); ok {
		return tcpAddr.Port
	}
	return 0
}

// Close shuts down the local listener and closes the underlying SSH connection.
func (t *Tunnel) Close() error {
	var err error
	t.once.Do(func() {
		close(t.closeCh)
		_ = t.listener.Close()
		err = t.client.Close()
	})
	return err
}

func (t *Tunnel) acceptLoop() {
	for {
		localConn, err := t.listener.Accept()
		if err != nil {
			select {
			case <-t.closeCh:
				return
			default:
				continue
			}
		}
		go t.forward(localConn)
	}
}

func (t *Tunnel) forward(localConn net.Conn) {
	defer localConn.Close()

	remoteConn, err := t.client.Dial("tcp", t.remote)
	if err != nil {
		return
	}
	defer remoteConn.Close()

	done := make(chan struct{}, 2)
	copyHalf := func(dst io.Writer, src io.Reader) {
		_, _ = io.Copy(dst, src)
		done <- struct{}{}
	}
	go copyHalf(remoteConn, localConn)
	go copyHalf(localConn, remoteConn)
	<-done
}

func buildAuthMethods(cfg Config) ([]ssh.AuthMethod, error) {
	var methods []ssh.AuthMethod

	keyBytes := cfg.PrivateKeyPEM
	if len(keyBytes) == 0 && cfg.PrivateKeyPath != "" {
		b, err := os.ReadFile(cfg.PrivateKeyPath)
		if err != nil {
			return nil, fmt.Errorf("sshtunnel: read private key %s: %w", cfg.PrivateKeyPath, err)
		}
		keyBytes = b
	}

	if len(keyBytes) > 0 {
		var signer ssh.Signer
		var err error
		if cfg.Passphrase != "" {
			signer, err = ssh.ParsePrivateKeyWithPassphrase(keyBytes, []byte(cfg.Passphrase))
		} else {
			signer, err = ssh.ParsePrivateKey(keyBytes)
		}
		if err != nil {
			return nil, fmt.Errorf("sshtunnel: parse private key: %w", err)
		}
		methods = append(methods, ssh.PublicKeys(signer))
	}

	if cfg.Password != "" {
		methods = append(methods, ssh.Password(cfg.Password))
	}

	if len(methods) == 0 {
		return nil, errors.New("sshtunnel: provide PrivateKeyPath, PrivateKeyPEM, or Password")
	}
	return methods, nil
}

func buildHostKeyCallback(cfg Config) (ssh.HostKeyCallback, error) {
	if cfg.InsecureIgnoreHostKey {
		return ssh.InsecureIgnoreHostKey(), nil
	}
	khPath := cfg.KnownHostsPath
	if khPath == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return nil, fmt.Errorf("sshtunnel: cannot resolve known_hosts path: %w", err)
		}
		khPath = filepath.Join(home, ".ssh", "known_hosts")
	}
	cb, err := knownhosts.New(khPath)
	if err != nil {
		return nil, fmt.Errorf("sshtunnel: load known_hosts (%s): %w (set InsecureIgnoreHostKey: true only if intentional)", khPath, err)
	}
	return cb, nil
}
