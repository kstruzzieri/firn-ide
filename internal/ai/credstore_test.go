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
		func(account string, _ bool) (string, error) { return f.get(account) }, f.set, f.del,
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
		func(string, bool) (string, error) { return "", raw },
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

// A call's slot hook runs once the call holds the slot and before its platform
// call, never while it waits for the slot: that is when the call is ordered
// among all the others.
func TestKeyringCallRunsSlotHookOnceItHoldsTheSlot(t *testing.T) {
	var opRan, hooked atomic.Bool
	store := newTestKeyringStore(keyringFuncs{get: func(string) (string, error) {
		opRan.Store(true)
		return "v", nil
	}})
	store.slot <- struct{}{} // an abandoned call still holds it
	done := make(chan error, 1)
	go func() {
		ctx := withSlotEntered(context.Background(), func() {
			if opRan.Load() {
				t.Error("the hook ran after the platform call")
			}
			hooked.Store(true)
		})
		_, err := store.Get(ctx, "acct")
		done <- err
	}()
	time.Sleep(20 * time.Millisecond)
	if hooked.Load() {
		t.Fatal("the hook ran while the call waited for the slot")
	}
	<-store.slot
	if err := <-done; err != nil {
		t.Fatalf("Get: %v", err)
	}
	if !hooked.Load() || !opRan.Load() {
		t.Fatalf("hooked=%v opRan=%v, want both", hooked.Load(), opRan.Load())
	}
}

// A Get marked withQuietRead reaches the platform as quiet; any other does not.
func TestKeyringGetPassesQuietRead(t *testing.T) {
	var got []bool
	store := newKeyringStore(
		storeBackendSecretService,
		func(_ string, quiet bool) (string, error) {
			got = append(got, quiet)
			return "v", nil
		},
		func(string, string) error { return nil },
		func(string) error { return nil },
		func(err error) error { return err },
		func(context.Context) string { return storeAvailable },
	)
	_, _ = store.Get(withQuietRead(context.Background()), "a")
	_, _ = store.Get(context.Background(), "a")
	if len(got) != 2 || !got[0] || got[1] {
		t.Fatalf("quiet flags = %v, want [true false]", got)
	}
}

type closeRecorder struct{ closed chan struct{} }

func (c *closeRecorder) Close() error { close(c.closed); return nil }

// The Linux probe dials the session bus through dialWithin: godbus applies
// its context only once connected, so a bus address that never answers must
// not hold the caller past its deadline. The abandoned dial closes what it
// opens.
func TestDialWithinStopsWaitingAtTheDeadlineAndClosesALateConnection(t *testing.T) {
	release := make(chan struct{})
	late := &closeRecorder{closed: make(chan struct{})}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()

	start := time.Now()
	_, err := dialWithin(ctx, func() (*closeRecorder, error) {
		<-release
		return late, nil
	})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("dialWithin = %v, want the deadline", err)
	}
	if waited := time.Since(start); waited > time.Second {
		t.Fatalf("dialWithin waited %v for a dial that never answered", waited)
	}

	close(release)
	select {
	case <-late.closed:
	case <-time.After(5 * time.Second):
		t.Fatal("the late connection was never closed")
	}

	ready := &closeRecorder{closed: make(chan struct{})}
	got, err := dialWithin(context.Background(), func() (*closeRecorder, error) { return ready, nil })
	if err != nil || got != ready {
		t.Fatalf("dialWithin = (%v, %v), want the connection", got, err)
	}
	select {
	case <-ready.closed:
		t.Fatal("dialWithin closed a connection it returned")
	default:
	}
}
