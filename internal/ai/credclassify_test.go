package ai

import (
	"errors"
	"fmt"
	"os/exec"
	"runtime"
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
	t.Run("no owner and not activatable -> unavailable", func(t *testing.T) {
		bus := &fakeSecretBus{hasOwner: false, activatable: false}
		if got := probeSecretService(bus); got != storeUnavailable {
			t.Fatalf("got %q, want %q", got, storeUnavailable)
		}
	})

	t.Run("HasOwner error -> unavailable", func(t *testing.T) {
		bus := &fakeSecretBus{hasOwnerErr: errors.New("bus down")}
		if got := probeSecretService(bus); got != storeUnavailable {
			t.Fatalf("got %q, want %q", got, storeUnavailable)
		}
	})

	t.Run("login collection locked wins over unlocked default alias", func(t *testing.T) {
		bus := &fakeSecretBus{
			hasOwner:     true,
			collections:  []string{"/org/freedesktop/secrets/collection/login"},
			defaultAlias: "/org/freedesktop/secrets/collection/other",
			locked: map[string]bool{
				"/org/freedesktop/secrets/collection/login":   true,
				"/org/freedesktop/secrets/aliases/default":    false,
			},
		}
		if got := probeSecretService(bus); got != storeLocked {
			t.Fatalf("got %q, want %q", got, storeLocked)
		}
	})

	t.Run("login absent, DefaultAlias set, default alias unlocked -> available", func(t *testing.T) {
		bus := &fakeSecretBus{
			hasOwner:     true,
			collections:  []string{"/org/freedesktop/secrets/collection/session"},
			defaultAlias: "/org/freedesktop/secrets/collection/kdewallet",
			locked: map[string]bool{
				"/org/freedesktop/secrets/aliases/default": false,
			},
		}
		if got := probeSecretService(bus); got != storeAvailable {
			t.Fatalf("got %q, want %q", got, storeAvailable)
		}
	})

	t.Run("login absent and DefaultAlias is / -> unavailable", func(t *testing.T) {
		bus := &fakeSecretBus{
			hasOwner:     true,
			collections:  []string{"/org/freedesktop/secrets/collection/session"},
			defaultAlias: "/",
		}
		if got := probeSecretService(bus); got != storeUnavailable {
			t.Fatalf("got %q, want %q", got, storeUnavailable)
		}
	})

	t.Run("activatable when not owned -> checks collections", func(t *testing.T) {
		bus := &fakeSecretBus{
			hasOwner:    false,
			activatable: true,
			collections: []string{"/org/freedesktop/secrets/collection/login"},
			locked: map[string]bool{
				"/org/freedesktop/secrets/collection/login": false,
			},
		}
		if got := probeSecretService(bus); got != storeAvailable {
			t.Fatalf("got %q, want %q", got, storeAvailable)
		}
	})
}
