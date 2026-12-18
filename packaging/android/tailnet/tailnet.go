// Package tailnet embeds Tailscale's userspace networking (tsnet) in the
// Aurral Android app, so no separate Tailscale app is needed.
//
// The WebView cannot use a VPN by itself, so this package starts a tiny
// loopback TCP proxy: the WebView talks to http://127.0.0.1:<port> and every
// connection is dialed through the tailnet to the server. Only this app's
// traffic goes over the tailnet - no system VPN, no second app.
//
// Built into an AAR with gomobile:
//
//	gomobile bind -target=android -androidapi 26 -o tsnet.aar ./...
package tailnet

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"strings"
	"sync"
	"time"

	"tailscale.com/tsnet"
)

// Proxy is the running tailnet connection plus its loopback proxy.
type Proxy struct {
	mu       sync.Mutex
	server   *tsnet.Server
	listener net.Listener
	closed   bool
	wg       sync.WaitGroup
}

// Start joins the tailnet as a node called hostname and serves a loopback
// proxy to target (for example "http://100.x.y.z:3001").
//
// authKey is a Tailscale auth key (tskey-auth-...). An empty key returns an
// error: interactive login is not supported in this first version.
// stateDir keeps the node identity between launches (pass the app's files dir).
// The returned Proxy's LocalURL is what the WebView should load.
func Start(hostname string, authKey string, target string, stateDir string) (*Proxy, error) {
	if strings.TrimSpace(hostname) == "" {
		hostname = "aurral-android"
	}
	if strings.TrimSpace(authKey) == "" {
		return nil, errors.New("a Tailscale auth key is required")
	}
	targetURL, err := url.Parse(strings.TrimSpace(target))
	if err != nil || targetURL.Host == "" {
		return nil, fmt.Errorf("invalid server address %q", target)
	}
	hostPort := targetURL.Host
	if targetURL.Port() == "" {
		if targetURL.Scheme == "https" {
			hostPort = net.JoinHostPort(targetURL.Hostname(), "443")
		} else {
			hostPort = net.JoinHostPort(targetURL.Hostname(), "80")
		}
	}

	server := &tsnet.Server{
		Hostname: hostname,
		AuthKey:  authKey,
		Dir:      stateDir,
		Logf:     func(string, ...any) {},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	if _, err := server.Up(ctx); err != nil {
		server.Close()
		return nil, fmt.Errorf("joining the tailnet failed: %w", err)
	}

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		server.Close()
		return nil, err
	}
	proxy := &Proxy{server: server, listener: listener}
	proxy.wg.Add(1)
	go proxy.serve(hostPort)
	return proxy, nil
}

// LocalURL is the loopback address the WebView loads (scheme-less host:port,
// prefixed by the caller with http://).
func (p *Proxy) LocalURL() string {
	return "http://" + p.listener.Addr().String()
}

// Hostname is this node's tailnet name, when known.
func (p *Proxy) Hostname() string {
	return p.server.Hostname
}

func (p *Proxy) serve(hostPort string) {
	defer p.wg.Done()
	for {
		conn, err := p.listener.Accept()
		if err != nil {
			return
		}
		go func(in net.Conn) {
			defer in.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			out, err := p.server.Dial(ctx, "tcp", hostPort)
			cancel()
			if err != nil {
				return
			}
			defer out.Close()
			done := make(chan struct{}, 2)
			go func() { _, _ = io.Copy(out, in); done <- struct{}{} }()
			go func() { _, _ = io.Copy(in, out); done <- struct{}{} }()
			<-done
		}(conn)
	}
}

// Close leaves the tailnet and stops the proxy.
func (p *Proxy) Close() {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	p.mu.Unlock()
	_ = p.listener.Close()
	_ = p.server.Close()
	p.wg.Wait()
}
