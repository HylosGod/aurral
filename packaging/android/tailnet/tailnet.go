// Package tailnet embeds Tailscale's userspace networking (tsnet) in the
// Aurral Android app, so no separate Tailscale app is needed.
//
// The WebView cannot use a VPN by itself, so this package starts a tiny
// loopback TCP proxy: the WebView talks to http://127.0.0.1:<port> and every
// connection is dialed through the tailnet to the server. Only this app's
// traffic goes over the tailnet - no system VPN, no second app.
//
// The auth key is used once: tsnet keeps the node identity in stateDir, so
// later launches pass an empty key and the app can delete the key it was
// given as soon as the join succeeds.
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
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"tailscale.com/net/netmon"
	"tailscale.com/tsnet"
)

// Android SDK 30+ denies Go's netlink access, so netmon asks the app for the
// interface list instead (tailscale.com issue 2293). The Kotlin side passes the
// real addresses from ConnectivityManager before Start.
var (
	addrMu     sync.Mutex
	localAddrs []net.Addr
)

func init() {
	netmon.RegisterInterfaceGetter(func() ([]netmon.Interface, error) {
		addrMu.Lock()
		addrs := append([]net.Addr(nil), localAddrs...)
		addrMu.Unlock()
		uplink := &net.Interface{Index: 1, MTU: 1500, Name: "wlan0", Flags: net.FlagUp}
		return []netmon.Interface{{Interface: uplink, AltAddrs: addrs}}, nil
	})
}

// SetLocalAddresses takes "ip/prefix,ip/prefix" from the Android side.
func SetLocalAddresses(csv string) {
	parsed := []net.Addr{}
	for _, entry := range strings.Split(csv, ",") {
		prefix, err := netip.ParsePrefix(strings.TrimSpace(entry))
		if err != nil {
			continue
		}
		parsed = append(parsed, &net.IPNet{
			IP:   net.IP(prefix.Addr().AsSlice()),
			Mask: net.CIDRMask(prefix.Bits(), prefix.Addr().BitLen()),
		})
	}
	addrMu.Lock()
	localAddrs = parsed
	addrMu.Unlock()
}

const maxLogLines = 200

var (
	logMu    sync.Mutex
	logLines []string
)

func record(format string, args ...any) {
	logMu.Lock()
	defer logMu.Unlock()
	line := fmt.Sprintf(format, args...)
	logLines = append(logLines, line)
	if len(logLines) > maxLogLines {
		logLines = logLines[len(logLines)-maxLogLines:]
	}
	// Also to stderr, which Android shows as GoLog in logcat.
	fmt.Fprintln(os.Stderr, "tailnet: "+line)
}

// Logs is the tail of tsnet's own log, for the app to show when a join fails.
func Logs() string {
	logMu.Lock()
	defer logMu.Unlock()
	return strings.Join(logLines, "\n")
}

// ResetLogs clears the log before a new attempt.
func ResetLogs() {
	logMu.Lock()
	defer logMu.Unlock()
	logLines = nil
}

// Proxy is the running tailnet connection plus its loopback proxy.
type Proxy struct {
	mu       sync.Mutex
	server   *tsnet.Server
	listener net.Listener
	closed   bool
	wg       sync.WaitGroup
}

func hasNodeState(stateDir string) bool {
	entries, err := os.ReadDir(stateDir)
	if err != nil {
		return false
	}
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".state") || entry.Name() == "tailscaled.state" {
			return true
		}
	}
	return false
}

// Start joins the tailnet (or reuses the saved identity) as hostname and
// serves a loopback proxy to target (for example "http://100.x.y.z:3001").
//
// authKey is a Tailscale auth key (tskey-auth-...). Pass "" after a first
// successful join: the identity in stateDir is reused.
// stateDir keeps the node identity between launches (the app's files dir).
func Start(hostname string, authKey string, target string, stateDir string, preferredPort int) (*Proxy, error) {
	ResetLogs()
	if strings.TrimSpace(hostname) == "" {
		hostname = "aurral-android"
	}
	if strings.TrimSpace(authKey) == "" && !hasNodeState(stateDir) {
		return nil, errors.New("a Tailscale auth key is required the first time")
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
	if err := os.MkdirAll(filepath.Clean(stateDir), 0o700); err != nil {
		return nil, err
	}
	// Android has no HOME and /tmp is not writable: tell Tailscale's log
	// policy and any temp file use where they may write.
	_ = os.Setenv("STATE_DIRECTORY", stateDir)
	_ = os.Setenv("TMPDIR", stateDir)

	record("starting tsnet as %s toward %s", hostname, hostPort)
	server := &tsnet.Server{
		Hostname: hostname,
		AuthKey:  strings.TrimSpace(authKey),
		Dir:      stateDir,
		Logf:     record,
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	if _, err := server.Up(ctx); err != nil {
		record("tailnet join failed: %v", err)
		server.Close()
		return nil, fmt.Errorf("joining the tailnet failed: %w", err)
	}
	record("tailnet joined")

	// A stable port keeps the WebView origin stable, so its local storage
	// (session, app mirror) survives restarts. Fall back to any free port.
	var listener net.Listener
	var err2 error
	if preferredPort > 0 {
		listener, err2 = net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", preferredPort))
	}
	if listener == nil {
		listener, err2 = net.Listen("tcp", "127.0.0.1:0")
	}
	if err2 != nil {
		server.Close()
		return nil, err2
	}
	proxy := &Proxy{server: server, listener: listener}
	proxy.wg.Add(1)
	go proxy.serve(hostPort)
	return proxy, nil
}

// LocalURL is the loopback address the WebView loads.
func (p *Proxy) LocalURL() string {
	return "http://" + p.listener.Addr().String()
}

// Hostname is this node's tailnet name.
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
				record("dial %s failed: %v", hostPort, err)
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
