package ai

import (
	"errors"
	"fmt"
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
}

func TestClassifySecretServiceErr(t *testing.T) {
	if got := classifySecretServiceErr(keyring.ErrNotFound); !errors.Is(got, ErrCredentialNotFound) {
		t.Fatalf("keyring.ErrNotFound -> %v, want ErrCredentialNotFound", got)
	}
	svcUnknown := dbus.Error{Name: "org.freedesktop.DBus.Error.ServiceUnknown"}
	if got := classifySecretServiceErr(svcUnknown); !errors.Is(got, ErrCredentialStoreUnavailable) {
		t.Fatalf("ServiceUnknown -> %v, want ErrCredentialStoreUnavailable", got)
	}
	if got := classifySecretServiceErr(errors.New("prompt dismissed")); !errors.Is(got, ErrCredentialStoreLocked) {
		t.Fatalf("prompt dismissed -> %v, want ErrCredentialStoreLocked", got)
	}
}

func TestClassifyWincredErr(t *testing.T) {
	if got := classifyWincredErr(keyring.ErrNotFound); !errors.Is(got, ErrCredentialNotFound) {
		t.Fatalf("keyring.ErrNotFound -> %v, want ErrCredentialNotFound", got)
	}
	if got := classifyWincredErr(errors.New("access denied")); !errors.Is(got, ErrCredentialStoreLocked) {
		t.Fatalf("other err -> %v, want ErrCredentialStoreLocked", got)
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
		alias   = "/org/freedesktop/secrets/aliases/default"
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
			name:  "HasOwner error -> locked",
			bus:   fakeSecretBus{hasOwnerErr: busDown},
			want:  storeLocked,
			calls: []string{"HasOwner:" + name},
		},
		{
			name:  "Activatable error -> locked",
			bus:   fakeSecretBus{activatableErr: busDown},
			want:  storeLocked,
			calls: []string{"HasOwner:" + name, "Activatable:" + name},
		},
		{
			name:  "Collections error -> locked",
			bus:   fakeSecretBus{hasOwner: true, collectionsErr: busDown},
			want:  storeLocked,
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
			name:  "DefaultAlias error -> locked",
			bus:   fakeSecretBus{hasOwner: true, collections: []string{session}, defaultAliasErr: busDown},
			want:  storeLocked,
			calls: []string{"HasOwner:" + name, "Collections", "DefaultAlias"},
		},
		{
			name: "CollectionLocked error -> locked",
			bus: fakeSecretBus{
				hasOwner:    true,
				collections: []string{login},
				lockedErr:   map[string]error{login: busDown},
			},
			want:  storeLocked,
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
// or the socket it names does not exist. A bus that is there but refused the
// dial is locked, so a remote send still tries the store instead of going out
// keyless. The real cases dial through godbus itself, so the test pins the
// shapes godbus v5 actually returns.
func TestClassifyBusDialErr(t *testing.T) {
	dir, err := os.MkdirTemp("", "bus") // short: a unix socket path is length-limited
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })

	missing := filepath.Join(dir, "missing")
	_, missingErr := dbus.Dial("unix:path=" + missing)
	_, noTransportErr := dbus.Dial("")

	stale := filepath.Join(dir, "stale")
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: stale, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	ln.SetUnlinkOnClose(false) // the socket file stays, with nothing listening
	_ = ln.Close()
	_, refusedErr := dbus.Dial("unix:path=" + stale)

	dialErr := func(network string, cause error) error {
		return &net.OpError{Op: "dial", Net: network, Err: cause}
	}
	cases := []struct {
		name string
		err  error
		want string
	}{
		{"no session bus address", errors.New("dbus: couldn't determine address of session bus"), storeUnavailable},
		{"address names no transport", noTransportErr, storeUnavailable},
		{"socket path does not exist", missingErr, storeUnavailable},
		{"connection refused", refusedErr, storeLocked},
		{"permission denied", dialErr("unix", os.NewSyscallError("connect", syscall.EACCES)), storeLocked},
		{"too many open files", dialErr("unix", os.NewSyscallError("socket", syscall.EMFILE)), storeLocked},
		{"tcp timeout", dialErr("tcp", os.ErrDeadlineExceeded), storeLocked},
	}
	if runtime.GOOS == "darwin" { // godbus discovers no address of its own there
		t.Setenv("DBUS_SESSION_BUS_ADDRESS", "")
		_, err := dbus.SessionBusPrivateNoAutoStartup()
		cases = append(cases, struct {
			name string
			err  error
			want string
		}{"godbus finds no address", err, storeUnavailable})
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.err == nil {
				t.Fatal("dial unexpectedly succeeded")
			}
			if got := classifyBusDialErr(tc.err); got != tc.want {
				t.Fatalf("classifyBusDialErr(%v) = %q, want %q", tc.err, got, tc.want)
			}
		})
	}
}
