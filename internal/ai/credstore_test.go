package ai

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type keyringFuncs struct {
	get func(account string) (string, error)
	set func(account, secret string) error
	del func(account string) error
}

func newTestKeyringStore(f keyringFuncs) *keyringStore {
	if f.get == nil {
		f.get = func(string) (string, error) { return "", nil }
	}
	if f.set == nil {
		f.set = func(string, string) error { return nil }
	}
	if f.del == nil {
		f.del = func(string) error { return nil }
	}
	return newKeyringStore(
		storeBackendKeychain,
		f.get, f.set, f.del,
		func(err error) error { return err },
		func(context.Context) string { return storeAvailable },
	)
}

// blockFirstGet returns a get func whose first call signals started and waits
// for release; later calls answer "secret-<account>" at once.
func blockFirstGet(started chan<- struct{}, release <-chan struct{}, accounts *[]string) func(string) (string, error) {
	var calls atomic.Int32
	return func(account string) (string, error) {
		if accounts != nil {
			*accounts = append(*accounts, account)
		}
		if calls.Add(1) == 1 {
			started <- struct{}{}
			<-release
		}
		return "secret-" + account, nil
	}
}

func TestKeyringStoreWaitsForBusySlot(t *testing.T) {
	release := make(chan struct{})
	started := make(chan struct{}, 1)
	var accounts []string
	store := newTestKeyringStore(keyringFuncs{get: blockFirstGet(started, release, &accounts)})

	ctx1, cancel1 := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel1()
	if _, err := store.Get(ctx1, "acct-1"); !errors.Is(err, ErrCredentialStoreTimeout) {
		t.Fatalf("first Get error = %v, want ErrCredentialStoreTimeout", err)
	}
	<-started

	// A caller whose wait ends while the abandoned call holds the slot gets
	// locked, and its call never starts.
	ctx2, cancel2 := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel2()
	if _, err := store.Get(ctx2, "acct-2"); !errors.Is(err, ErrCredentialStoreLocked) {
		t.Fatalf("second Get error = %v, want ErrCredentialStoreLocked", err)
	}

	// A caller still waiting when the slot frees runs its call.
	type got struct {
		val string
		err error
	}
	third := make(chan got, 1)
	go func() {
		val, err := store.Get(context.Background(), "acct-3")
		third <- got{val, err}
	}()
	close(release)
	select {
	case g := <-third:
		if g.err != nil || g.val != "secret-acct-3" {
			t.Fatalf("third Get = %q, %v; want secret-acct-3, nil", g.val, g.err)
		}
	case <-time.After(time.Second):
		t.Fatal("third Get did not run after the slot freed")
	}
	if strings.Join(accounts, ",") != "acct-1,acct-3" {
		t.Fatalf("store calls = %v, want [acct-1 acct-3]", accounts)
	}
}

func TestKeyringStoreCancelReturnsTimeout(t *testing.T) {
	release := make(chan struct{})
	started := make(chan struct{}, 1)
	store := newTestKeyringStore(keyringFuncs{get: blockFirstGet(started, release, nil)})

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		<-started
		cancel()
	}()
	if _, err := store.Get(ctx, "acct"); !errors.Is(err, ErrCredentialStoreTimeout) {
		t.Fatalf("cancelled Get error = %v, want ErrCredentialStoreTimeout", err)
	}

	close(release)
	val, err := store.Get(context.Background(), "acct")
	if err != nil || val != "secret-acct" {
		t.Fatalf("Get after release = %q, %v; want secret-acct, nil", val, err)
	}
}

func TestKeyringStoreEndedContextStartsNothing(t *testing.T) {
	var calls atomic.Int32
	count := func() { calls.Add(1) }
	store := newTestKeyringStore(keyringFuncs{
		get: func(string) (string, error) { count(); return "k", nil },
		set: func(string, string) error { count(); return nil },
		del: func(string) error { count(); return nil },
	})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	for i := range 100 { // the slot is free, so select could pick either case
		if _, err := store.Get(ctx, "a"); !errors.Is(err, ErrCredentialStoreLocked) {
			t.Fatalf("Get %d: %v, want ErrCredentialStoreLocked", i, err)
		}
	}
	if err := store.Set(ctx, "a", "k"); !errors.Is(err, ErrCredentialStoreLocked) {
		t.Fatalf("Set: %v, want ErrCredentialStoreLocked", err)
	}
	if err := store.Delete(ctx, "a"); !errors.Is(err, ErrCredentialStoreLocked) {
		t.Fatalf("Delete: %v, want ErrCredentialStoreLocked", err)
	}
	if n := calls.Load(); n != 0 {
		t.Fatalf("store calls = %d, want 0", n)
	}
}

func TestKeyringStoreBackToBackCallsNeverCollide(t *testing.T) {
	store := newTestKeyringStore(keyringFuncs{get: func(a string) (string, error) { return a, nil }})
	for i := range 1000 {
		if _, err := store.Get(context.Background(), "a"); err != nil {
			t.Fatalf("Get %d: %v", i, err)
		}
	}
}

func TestKeyringStoreSetSizeLimit(t *testing.T) {
	var stored string
	store := newTestKeyringStore(keyringFuncs{set: func(_, secret string) error { stored = secret; return nil }})

	atLimit := strings.Repeat("k", maxStoreKeyBytes)
	if err := store.Set(context.Background(), "acct", atLimit); err != nil {
		t.Fatalf("Set %d bytes: %v", maxStoreKeyBytes, err)
	}
	if stored != atLimit {
		t.Fatalf("stored %d bytes, want %d", len(stored), maxStoreKeyBytes)
	}

	stored = ""
	if err := store.Set(context.Background(), "acct", atLimit+"k"); !errors.Is(err, errCredentialTooLarge) {
		t.Fatalf("Set %d bytes: %v, want errCredentialTooLarge", maxStoreKeyBytes+1, err)
	}
	if stored != "" {
		t.Fatal("underlying set ran for an oversize secret")
	}
}

func TestKeyringStoreClassifiesSetAndDeleteErrors(t *testing.T) {
	raw := errors.New("raw platform message")
	var classified []error
	store := newKeyringStore(
		storeBackendKeychain,
		func(string) (string, error) { return "", raw },
		func(string, string) error { return raw },
		func(string) error { return raw },
		func(err error) error {
			classified = append(classified, err)
			return ErrCredentialStoreLocked
		},
		func(context.Context) string { return storeAvailable },
	)

	if _, err := store.Get(context.Background(), "a"); !errors.Is(err, ErrCredentialStoreLocked) {
		t.Fatalf("Get: %v", err)
	}
	if err := store.Set(context.Background(), "a", "k"); !errors.Is(err, ErrCredentialStoreLocked) {
		t.Fatalf("Set: %v", err)
	}
	if err := store.Delete(context.Background(), "a"); !errors.Is(err, ErrCredentialStoreLocked) {
		t.Fatalf("Delete: %v", err)
	}
	if len(classified) != 3 {
		t.Fatalf("classify ran %d times, want 3", len(classified))
	}
	for _, err := range classified {
		if err != raw {
			t.Fatalf("classify got %v, want the raw error", err)
		}
	}
}

// An item whose password was emptied by hand holds no usable key. The seam
// reports it not found, so no caller caches a "found" with no bytes to send.
func TestKeyringStoreEmptySecretIsNotFound(t *testing.T) {
	store := newTestKeyringStore(keyringFuncs{get: func(string) (string, error) { return "", nil }})
	if val, err := store.Get(context.Background(), "a"); !errors.Is(err, ErrCredentialNotFound) || val != "" {
		t.Fatalf("Get = %q, %v; want \"\", ErrCredentialNotFound", val, err)
	}
}

// A panic can come mid-call, after the operation reached the store, so its
// result is unknown, never "nothing was done".
func TestKeyringStorePanicIsTimeoutAndFreesSlot(t *testing.T) {
	var calls atomic.Int32
	store := newTestKeyringStore(keyringFuncs{get: func(string) (string, error) {
		if calls.Add(1) == 1 {
			panic("bus dropped")
		}
		return "k", nil
	}})

	if _, err := store.Get(context.Background(), "a"); !errors.Is(err, ErrCredentialStoreTimeout) {
		t.Fatalf("panicking Get: %v, want ErrCredentialStoreTimeout", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if val, err := store.Get(ctx, "a"); err != nil || val != "k" {
		t.Fatalf("Get after panic = %q, %v; want k, nil", val, err)
	}
}
