package ai

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"time"
)

// CredentialStore is the narrow seam wrapping OS credential storage. Every
// method returns one of the sentinel errors below (or nil), never a raw
// platform error, so no caller can leak a store's own message.
type CredentialStore interface {
	// Backend names the platform store: keychain, credential_manager,
	// secret_service or none.
	Backend() string
	// Probe reports available, unavailable or locked without prompting.
	Probe(ctx context.Context) string
	// Get reads one account's secret.
	Get(ctx context.Context, account string) (string, error)
	// Set writes one account's secret, refusing more than maxStoreKeyBytes.
	Set(ctx context.Context, account, secret string) error
	// Delete removes one account's secret.
	Delete(ctx context.Context, account string) error
}

const (
	storeBackendKeychain          = "keychain"
	storeBackendCredentialManager = "credential_manager"
	storeBackendSecretService     = "secret_service"
	storeBackendNone              = "none"

	storeAvailable   = "available"
	storeUnavailable = "unavailable"
	storeLocked      = "locked"
	// storeUnchecked is a projection-only summary: nothing has observed the
	// store yet. No probe or store call ever returns it.
	storeUnchecked = "unchecked"

	storeProbeTimeout  = 2 * time.Second
	storeQuietTimeout  = 5 * time.Second
	storePromptTimeout = 120 * time.Second
)

var (
	// ErrCredentialNotFound means the store answered and holds no item.
	ErrCredentialNotFound = errors.New("credential not found")
	// ErrCredentialStoreUnavailable means there is confirmed to be no store.
	ErrCredentialStoreUnavailable = errors.New("credential store unavailable")
	// ErrCredentialStoreLocked means the store refused the call: locked,
	// access denied, a prompt dismissed, or the caller stopped waiting before
	// the call could start. Nothing was read, written or deleted, so a caller
	// never needs to read back after it.
	ErrCredentialStoreLocked = errors.New("credential store locked")
	// ErrCredentialStoreTimeout means the call started and its result is
	// unknown: the caller stopped waiting (it may still complete in the
	// background), the connection to the store failed mid-call (a mutation
	// may have committed and lost its reply), or the call panicked.
	ErrCredentialStoreTimeout = errors.New("credential store timed out")
	// errCredentialTooLarge refuses a secret over maxStoreKeyBytes before any
	// store call.
	errCredentialTooLarge = fmt.Errorf("credential exceeds %d byte store limit", maxStoreKeyBytes)
)

type (
	slotEnteredKey struct{}
	quietReadKey   struct{}
)

// withSlotEntered returns ctx carrying fn, which a keyringStore call runs on
// the caller's goroutine once it holds the store slot, before its platform
// call starts: the point at which the call is ordered among all others.
func withSlotEntered(ctx context.Context, fn func()) context.Context {
	return context.WithValue(ctx, slotEnteredKey{}, fn)
}

// withQuietRead marks a Get that must not raise an unlock prompt: where the
// platform can tell the store is locked before the call (Secret Service), the
// Get reports ErrCredentialStoreLocked instead of asking.
func withQuietRead(ctx context.Context) context.Context {
	return context.WithValue(ctx, quietReadKey{}, true)
}

func quietRead(ctx context.Context) bool {
	quiet, _ := ctx.Value(quietReadKey{}).(bool)
	return quiet
}

// keyringStore runs go-keyring calls one at a time. go-keyring takes no
// context, so a call cannot be cancelled: a caller that stops waiting gets
// ErrCredentialStoreTimeout while the abandoned call keeps the slot until it
// returns. Later calls wait for the slot under their own context and report
// ErrCredentialStoreLocked if it ends first, having started nothing. At most
// one goroutine is ever abandoned.
type keyringStore struct {
	backend  string
	get      func(account string, quiet bool) (string, error)
	set      func(account, secret string) error
	del      func(account string) error
	classify func(error) error
	probe    func(context.Context) string
	slot     chan struct{}
}

func newKeyringStore(
	backend string,
	get func(account string, quiet bool) (string, error),
	set func(account, secret string) error,
	del func(account string) error,
	classify func(error) error,
	probe func(context.Context) string,
) *keyringStore {
	return &keyringStore{
		backend:  backend,
		get:      get,
		set:      set,
		del:      del,
		classify: classify,
		probe:    probe,
		slot:     make(chan struct{}, 1),
	}
}

func (k *keyringStore) Backend() string {
	return k.backend
}

func (k *keyringStore) Probe(ctx context.Context) string {
	return k.probe(ctx)
}

// Get reports an item whose secret is empty (edited by hand) as not found: it
// holds no key to send, and Set never writes one (validKeyValue refuses it).
// A ctx marked withQuietRead asks the platform not to prompt.
func (k *keyringStore) Get(ctx context.Context, account string) (string, error) {
	quiet := quietRead(ctx)
	val, err := k.call(ctx, func() (string, error) { return k.get(account, quiet) })
	if err == nil && val == "" {
		return "", ErrCredentialNotFound
	}
	return val, err
}

func (k *keyringStore) Set(ctx context.Context, account, secret string) error {
	if len(secret) > maxStoreKeyBytes {
		return errCredentialTooLarge
	}
	_, err := k.call(ctx, func() (string, error) { return "", k.set(account, secret) })
	return err
}

func (k *keyringStore) Delete(ctx context.Context, account string) error {
	_, err := k.call(ctx, func() (string, error) { return "", k.del(account) })
	return err
}

// call runs op in the slot. A context that ends before the slot is free
// starts nothing, so no store call (or unlock dialog) begins after Close. The
// slot is freed before the result is handed back, so a caller's next call
// never finds its own finished call still holding it. A panic inside
// go-keyring (a bus that drops while a prompt is open) is reported as a
// timeout instead of ending the process: the call may have reached the store
// before it failed. Failures are logged by error type only: a platform message
// can quote the item it was handling.
func (k *keyringStore) call(ctx context.Context, op func() (string, error)) (string, error) {
	select {
	case k.slot <- struct{}{}:
	case <-ctx.Done():
		return "", ErrCredentialStoreLocked
	}
	if ctx.Err() != nil { // select picks at random when both were ready
		<-k.slot
		return "", ErrCredentialStoreLocked
	}
	if entered, ok := ctx.Value(slotEnteredKey{}).(func()); ok {
		entered()
	}
	type result struct {
		val string
		err error
	}
	ch := make(chan result, 1)
	go func() {
		res := result{err: ErrCredentialStoreTimeout}
		defer func() {
			if r := recover(); r != nil {
				// The type only: a panic value from the store library may hold
				// the secret it was handling.
				log.Printf("ai: %s store call panicked (%T)", k.backend, r)
				res = result{err: ErrCredentialStoreTimeout}
			}
			<-k.slot
			ch <- res
		}()
		val, err := op()
		if err != nil {
			res = result{err: k.classify(err)}
			if !errors.Is(res.err, ErrCredentialNotFound) {
				log.Printf("ai: %s store call failed (%T): %v", k.backend, err, res.err)
			}
			return
		}
		res = result{val: val}
	}()
	select {
	case res := <-ch:
		return res.val, res.err
	case <-ctx.Done():
		return "", ErrCredentialStoreTimeout
	}
}

// dialWithin runs dial and waits for it at most until ctx ends. A dial still
// running then is left to finish on its own, and closes what it opened, so a
// connection that never answers holds no caller past its deadline.
func dialWithin[C io.Closer](ctx context.Context, dial func() (C, error)) (C, error) {
	type dialed struct {
		conn C
		err  error
	}
	ch := make(chan dialed, 1)
	go func() {
		conn, err := dial()
		ch <- dialed{conn, err}
	}()
	select {
	case d := <-ch:
		return d.conn, d.err
	case <-ctx.Done():
		go func() {
			if d := <-ch; d.err == nil {
				_ = d.conn.Close()
			}
		}()
		var zero C
		return zero, ctx.Err()
	}
}
