package ai

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"syscall"
	"testing"

	"github.com/godbus/dbus/v5"
	"github.com/zalando/go-keyring"
)

func TestClassifyKeychainErr(t *testing.T) {
	if got := classifyKeychainErr(keyring.ErrNotFound); !errors.Is(got, ErrCredentialNotFound) {
		t.Fatalf("keyring.ErrNotFound -> %v, want ErrCredentialNotFound", got)
	}
	if runtime.GOOS == "windows" {
		t.Skip("exit-code test uses POSIX sh")
	}

	exitErr := func(code int) error {
		return exec.Command("sh", "-c", fmt.Sprintf("exit %d", code)).Run()
	}

	if got := classifyKeychainErr(exitErr(44)); !errors.Is(got, ErrCredentialNotFound) {
		t.Fatalf("exit 44 -> %v, want ErrCredentialNotFound", got)
	}
	for _, code := range []int{36, 51, 128, 1} {
		if got := classifyKeychainErr(exitErr(code)); !errors.Is(got, ErrCredentialStoreLocked) {
			t.Fatalf("exit %d -> %v, want ErrCredentialStoreLocked", code, got)
		}
	}
	// A security process killed by a signal may have finished its write.
	killed := exec.Command("sh", "-c", "kill -KILL $$").Run()
	var ee *exec.ExitError
	if !errors.As(killed, &ee) || ee.ExitCode() != -1 {
		t.Fatalf("killed process = %v, want an ExitError with ExitCode -1", killed)
	}
	if got := classifyKeychainErr(killed); !errors.Is(got, ErrCredentialStoreTimeout) {
		t.Fatalf("killed by a signal -> %v, want ErrCredentialStoreTimeout", got)
	}
}

// Locked promises nothing was read, written or deleted, so only an identified
// refusal that precedes any mutation is locked: a bus error reply, a failed
// dial, go-keyring's unlock refusal. Anything else (a transport failure, an
// answer go-keyring could not decode) can follow a committed mutation, so it
// is a timeout (result unknown). The dropped-call errors come from a real
// godbus connection, the length mismatch from godbus's own Store.
func TestClassifySecretServiceErr(t *testing.T) {
	dropped, afterClose := droppedBusCallErrs(t)
	var prompt dbus.ObjectPath
	emptyReply := dbus.Store(nil, &prompt) // a Delete answered with an empty body
	if emptyReply == nil {
		t.Fatal("dbus.Store of an empty body into one value succeeded")
	}
	cases := []struct {
		name string
		err  error
		want error
	}{
		{"not found", keyring.ErrNotFound, ErrCredentialNotFound},
		{"seam found no service", ErrCredentialStoreUnavailable, ErrCredentialStoreUnavailable},
		{"ServiceUnknown reply", dbus.Error{Name: dbusServiceUnknown}, ErrCredentialStoreUnavailable},
		{"other bus reply", dbus.Error{Name: "org.freedesktop.Secret.Error.IsLocked"}, ErrCredentialStoreLocked},
		{"access denied reply", dbus.Error{Name: "org.freedesktop.DBus.Error.AccessDenied"}, ErrCredentialStoreLocked},
		{"dismissed prompt", fmt.Errorf("failed to unlock correct collection '%v'", dbus.ObjectPath("/org/freedesktop/secrets/aliases/default")), ErrCredentialStoreLocked},
		{"connection dropped mid-call", dropped, ErrCredentialStoreTimeout},
		{"call on a closed connection", afterClose, ErrCredentialStoreTimeout},
		{"dbus.ErrClosed", dbus.ErrClosed, ErrCredentialStoreTimeout},
		{"EOF", io.EOF, ErrCredentialStoreTimeout},
		{"unexpected EOF", io.ErrUnexpectedEOF, ErrCredentialStoreTimeout},
		{"read reset", &net.OpError{Op: "read", Net: "unix", Err: os.NewSyscallError("read", syscall.ECONNRESET)}, ErrCredentialStoreTimeout},
		{"bare errno", syscall.EPIPE, ErrCredentialStoreTimeout},
		{"NoReply reply", dbus.Error{Name: "org.freedesktop.DBus.Error.NoReply"}, ErrCredentialStoreTimeout},
		{"Timeout reply", dbus.Error{Name: "org.freedesktop.DBus.Error.Timeout"}, ErrCredentialStoreTimeout},
		{"Disconnected reply", dbus.Error{Name: "org.freedesktop.DBus.Error.Disconnected"}, ErrCredentialStoreTimeout},
		{"refused dial sent nothing", &net.OpError{Op: "dial", Net: "unix", Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)}, ErrCredentialStoreLocked},
		{"empty reply body after the call", emptyReply, ErrCredentialStoreTimeout},
		{"unrecognized error", errors.New("something unexpected"), ErrCredentialStoreTimeout},
		{"reworded unlock refusal degrades to unknown", errors.New("could not unlock collection"), ErrCredentialStoreTimeout},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := classifySecretServiceErr(tc.err); !errors.Is(got, tc.want) {
				t.Fatalf("classifySecretServiceErr(%v) = %v, want %v", tc.err, got, tc.want)
			}
		})
	}
}

// droppedBusCallErrs returns what godbus hands a method call whose connection
// drops before the reply, and a call made on the connection afterwards. A fake
// bus completes the EXTERNAL handshake, reads the call and hangs up.
func droppedBusCallErrs(t *testing.T) (midCall, afterClose error) {
	t.Helper()
	client, server := net.Pipe()
	go func() {
		defer func() { _ = server.Close() }()
		in := bufio.NewReader(server)
		if _, err := in.ReadByte(); err != nil { // the null byte
			return
		}
		for _, reply := range []string{"REJECTED EXTERNAL\r\n", "OK 0123456789abcdef0123456789abcdef\r\n", ""} {
			if _, err := in.ReadString('\n'); err != nil {
				return
			}
			if _, err := io.WriteString(server, reply); err != nil {
				return
			}
		}
		buf := make([]byte, 512)
		_, _ = in.Read(buf) // the method call; then hang up without replying
	}()
	conn, err := dbus.NewConn(client)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	if err := conn.Auth([]dbus.Auth{dbus.AuthExternal("0")}); err != nil {
		t.Fatalf("Auth: %v", err)
	}
	obj := conn.Object(secretServiceBusName, "/org/freedesktop/secrets")
	midCall = obj.Call("org.freedesktop.Secret.Service.Unlock", 0).Err
	afterClose = obj.Call("org.freedesktop.Secret.Service.Unlock", 0).Err
	if midCall == nil || afterClose == nil {
		t.Fatalf("calls on a dropped connection returned (%v, %v), want errors", midCall, afterClose)
	}
	return midCall, afterClose
}

func TestClassifyWincredErr(t *testing.T) {
	if got := classifyWincredErr(keyring.ErrNotFound); !errors.Is(got, ErrCredentialNotFound) {
		t.Fatalf("keyring.ErrNotFound -> %v, want ErrCredentialNotFound", got)
	}
	if got := classifyWincredErr(errors.New("access denied")); !errors.Is(got, ErrCredentialStoreLocked) {
		t.Fatalf("other err -> %v, want ErrCredentialStoreLocked", got)
	}
	// go-keyring's Delete reads, then calls CredDelete; an item deleted in
	// between comes back as CredDelete's raw ERROR_NOT_FOUND, bare or wrapped.
	if got := classifyWincredErr(syscall.Errno(1168)); !errors.Is(got, ErrCredentialNotFound) {
		t.Fatalf("ERROR_NOT_FOUND -> %v, want ErrCredentialNotFound", got)
	}
	if got := classifyWincredErr(fmt.Errorf("delete: %w", syscall.Errno(1168))); !errors.Is(got, ErrCredentialNotFound) {
		t.Fatalf("wrapped ERROR_NOT_FOUND -> %v, want ErrCredentialNotFound", got)
	}
	if got := classifyWincredErr(syscall.Errno(5)); !errors.Is(got, ErrCredentialStoreLocked) {
		t.Fatalf("ERROR_ACCESS_DENIED -> %v, want ErrCredentialStoreLocked", got)
	}
}

type fakeSecretBus struct {
	hasOwner        bool
	hasOwnerErr     error
	activatable     bool
	activatableErr  error
	collections     []string
	collectionsErr  error
	locked          map[string]bool
	lockedErr       map[string]error
	defaultAlias    string
	defaultAliasErr error
	calls           []string
}

func (b *fakeSecretBus) HasOwner(name string) (bool, error) {
	b.calls = append(b.calls, "HasOwner:"+name)
	return b.hasOwner, b.hasOwnerErr
}

func (b *fakeSecretBus) Activatable(name string) (bool, error) {
	b.calls = append(b.calls, "Activatable:"+name)
	return b.activatable, b.activatableErr
}

func (b *fakeSecretBus) Collections() ([]string, error) {
	b.calls = append(b.calls, "Collections")
	return b.collections, b.collectionsErr
}

func (b *fakeSecretBus) CollectionLocked(path string) (bool, error) {
	b.calls = append(b.calls, "CollectionLocked:"+path)
	if b.lockedErr != nil {
		if err := b.lockedErr[path]; err != nil {
			return false, err
		}
	}
	return b.locked[path], nil
}

func (b *fakeSecretBus) DefaultAlias() (string, error) {
	b.calls = append(b.calls, "DefaultAlias")
	return b.defaultAlias, b.defaultAliasErr
}

func TestProbeSecretService(t *testing.T) {
	const (
		login   = "/org/freedesktop/secrets/collection/login"
		session = "/org/freedesktop/secrets/collection/session"
		alias   = "/org/freedesktop/secrets/collection/kdewallet"
		name    = "org.freedesktop.secrets"
	)
	busDown := errors.New("bus down")
	cases := []struct {
		name  string
		bus   fakeSecretBus
		want  string
		calls []string
	}{
		{
			name:  "not owned and not activatable -> unavailable",
			bus:   fakeSecretBus{},
			want:  storeUnavailable,
			calls: []string{"HasOwner:" + name, "Activatable:" + name},
		},
		{
			name:  "HasOwner error -> inconclusive",
			bus:   fakeSecretBus{hasOwnerErr: busDown},
			want:  storeProbeFailed,
			calls: []string{"HasOwner:" + name},
		},
		{
			name:  "Activatable error -> inconclusive",
			bus:   fakeSecretBus{activatableErr: busDown},
			want:  storeProbeFailed,
			calls: []string{"HasOwner:" + name, "Activatable:" + name},
		},
		{
			name:  "Collections error -> inconclusive",
			bus:   fakeSecretBus{hasOwner: true, collectionsErr: busDown},
			want:  storeProbeFailed,
			calls: []string{"HasOwner:" + name, "Collections"},
		},
		{
			name: "login locked wins over an unlocked default alias",
			bus: fakeSecretBus{
				hasOwner:     true,
				collections:  []string{login},
				defaultAlias: "/org/freedesktop/secrets/collection/other",
				locked:       map[string]bool{login: true, alias: false},
			},
			want:  storeLocked,
			calls: []string{"HasOwner:" + name, "Collections", "CollectionLocked:" + login},
		},
		{
			name: "activatable, login unlocked -> available",
			bus: fakeSecretBus{
				activatable: true,
				collections: []string{login},
				locked:      map[string]bool{login: false},
			},
			want:  storeAvailable,
			calls: []string{"HasOwner:" + name, "Activatable:" + name, "Collections", "CollectionLocked:" + login},
		},
		{
			name: "login absent, default alias set and unlocked -> available",
			bus: fakeSecretBus{
				hasOwner:     true,
				collections:  []string{session},
				defaultAlias: "/org/freedesktop/secrets/collection/kdewallet",
				locked:       map[string]bool{alias: false},
			},
			want:  storeAvailable,
			calls: []string{"HasOwner:" + name, "Collections", "DefaultAlias", "CollectionLocked:" + alias},
		},
		{
			name:  "login absent and default alias is / -> unavailable",
			bus:   fakeSecretBus{hasOwner: true, collections: []string{session}, defaultAlias: "/"},
			want:  storeUnavailable,
			calls: []string{"HasOwner:" + name, "Collections", "DefaultAlias"},
		},
		{
			name:  "no collections and no default alias -> unavailable",
			bus:   fakeSecretBus{hasOwner: true},
			want:  storeUnavailable,
			calls: []string{"HasOwner:" + name, "Collections", "DefaultAlias"},
		},
		{
			name:  "DefaultAlias error -> inconclusive",
			bus:   fakeSecretBus{hasOwner: true, collections: []string{session}, defaultAliasErr: busDown},
			want:  storeProbeFailed,
			calls: []string{"HasOwner:" + name, "Collections", "DefaultAlias"},
		},
		{
			name: "CollectionLocked error -> inconclusive",
			bus: fakeSecretBus{
				hasOwner:    true,
				collections: []string{login},
				lockedErr:   map[string]error{login: busDown},
			},
			want:  storeProbeFailed,
			calls: []string{"HasOwner:" + name, "Collections", "CollectionLocked:" + login},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			bus := tc.bus
			if got := probeSecretService(&bus); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
			if !slices.Equal(bus.calls, tc.calls) {
				t.Fatalf("calls = %v, want %v", bus.calls, tc.calls)
			}
		})
	}
}

// Only a bus that is confirmed absent reads as no store: no address resolves,
// or the one unix socket it names does not exist. A bus that is there but
// refused the dial, a failure after the connect (a nonce-tcp nonce file), and
// any failure among several listed addresses (godbus reports only the last)
// are locked, so a remote send still tries the store instead of going out
// keyless. The real cases dial through godbus itself, so the test pins the
// shapes godbus v5 actually returns.
func TestClassifyBusDialErr(t *testing.T) {
	dir, err := os.MkdirTemp("", "bus") // short: a unix socket path is length-limited
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })

	type dialCase struct {
		name    string
		address string
		err     error
		want    string
	}
	dial := func(name, address, want string) dialCase {
		_, err := dbus.Dial(address)
		return dialCase{name, address, err, want}
	}

	missing := "unix:path=" + filepath.Join(dir, "missing")
	stale := filepath.Join(dir, "stale")
	if runtime.GOOS != "windows" {
		ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: stale, Net: "unix"})
		if err != nil {
			t.Fatal(err)
		}
		ln.SetUnlinkOnClose(false) // the socket file stays, with nothing listening
		_ = ln.Close()
	}

	dialErr := func(network string, cause error) error {
		return &net.OpError{Op: "dial", Net: network, Err: cause}
	}
	dialUnix := func(name, address string, cause error, want string) dialCase {
		if runtime.GOOS == "windows" {
			// godbus has no Unix transport here. Supply the same connect error
			// that the real socket fixtures exercise on Unix.
			return dialCase{name, address, dialErr("unix", os.NewSyscallError("connect", cause)), want}
		}
		return dial(name, address, want)
	}
	cases := []dialCase{
		{"no session bus address", "", errors.New("dbus: couldn't determine address of session bus"), storeUnavailable},
		// godbus reads "autolaunch:" as no address set.
		{"autolaunch with no bus found", "autolaunch:", errors.New("dbus: couldn't determine address of session bus"), storeUnavailable},
		dial("address names no transport", "", storeUnavailable),
		dialUnix("socket path does not exist", missing, syscall.ENOENT, storeUnavailable),
		dialUnix("connection refused", "unix:path="+stale, syscall.ECONNREFUSED, storeProbeFailed),
		dialUnix("several addresses, all missing", missing+";"+missing, syscall.ENOENT, storeProbeFailed),
		// A bare socket path, missing its "unix:path=" prefix, is a session
		// that has a bus Firn cannot parse, not a confirmed absence.
		dial("malformed configured address", filepath.Join(dir, "bus"), storeProbeFailed),
		{"permission denied", missing, dialErr("unix", os.NewSyscallError("connect", syscall.EACCES)), storeProbeFailed},
		{"too many open files", missing, dialErr("unix", os.NewSyscallError("socket", syscall.EMFILE)), storeProbeFailed},
		{"tcp timeout", "tcp:host=127.0.0.1,port=1", dialErr("tcp", os.ErrDeadlineExceeded), storeProbeFailed},
		{"tcp ENOENT is not a missing socket", "tcp:host=127.0.0.1,port=1", dialErr("tcp", os.NewSyscallError("connect", syscall.ENOENT)), storeProbeFailed},
	}
	if runtime.GOOS != "windows" { // godbus registers nonce-tcp off Windows only
		tcp, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = tcp.Close() })
		port := tcp.Addr().(*net.TCPAddr).Port
		// The connect succeeds; reading the nonce file then fails with ENOENT.
		cases = append(cases, dial("nonce file missing after connect",
			fmt.Sprintf("nonce-tcp:host=127.0.0.1,port=%d,noncefile=%s", port, filepath.Join(dir, "nonce")), storeProbeFailed))
	}
	if runtime.GOOS == "darwin" { // godbus discovers no address of its own there
		t.Setenv("DBUS_SESSION_BUS_ADDRESS", "")
		_, err := dbus.SessionBusPrivateNoAutoStartup()
		cases = append(cases, dialCase{"godbus finds no address", "", err, storeUnavailable})
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.err == nil {
				t.Fatal("dial unexpectedly succeeded")
			}
			if got := classifyBusDialErr(tc.err, tc.address); got != tc.want {
				t.Fatalf("classifyBusDialErr(%v, %q) = %q, want %q", tc.err, tc.address, got, tc.want)
			}
		})
	}
}

// The probe before each Secret Service call decides the call: no store is
// unavailable, and a locked collection refuses a quiet read instead of letting
// go-keyring raise the unlock prompt. A prompting call still runs.
func TestSecretServiceGate(t *testing.T) {
	for _, tc := range []struct {
		state string
		quiet bool
		want  error
	}{
		{storeAvailable, false, nil},
		{storeAvailable, true, nil},
		{storeLocked, false, nil},
		{storeLocked, true, errCredentialCollectionLocked},
		{storeProbeFailed, true, ErrCredentialStoreLocked},
		{storeProbeFailed, false, nil},
		{storeUnavailable, false, ErrCredentialStoreUnavailable},
		{storeUnavailable, true, ErrCredentialStoreUnavailable},
	} {
		if err := secretServiceGate(tc.state, tc.quiet); !errors.Is(err, tc.want) {
			t.Errorf("secretServiceGate(%q, quiet=%v) = %v, want %v", tc.state, tc.quiet, err, tc.want)
		}
		// The gate's answer reaches the caller through the Linux classifier,
		// which must keep it: a quiet read that saw locked is locked, not a
		// timeout.
		if err := classifySecretServiceErr(secretServiceGate(tc.state, tc.quiet)); err != tc.want {
			t.Errorf("classified gate(%q, quiet=%v) = %v, want %v", tc.state, tc.quiet, err, tc.want)
		}
	}
}
