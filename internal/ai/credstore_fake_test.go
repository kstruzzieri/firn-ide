package ai

import (
	"context"
	"sync"
)

// fakeCredentialStore is a deterministic in-memory CredentialStore for tests.
type fakeCredentialStore struct {
	mu sync.Mutex

	backend string
	probe   string
	items   map[string]string

	probeFn func(ctx context.Context) string
	getFn   func(ctx context.Context, account string) (string, error)
	setFn   func(ctx context.Context, account, secret string) error
	delFn   func(ctx context.Context, account string) error

	setErr        map[string]error
	defaultGetErr error
	defaultSetErr error
	defaultDelErr error

	hang chan struct{}

	probeCalls int
	getCalls   int
	setCalls   int
	delCalls   int
}

func newFakeCredentialStore() *fakeCredentialStore {
	return &fakeCredentialStore{
		backend: storeBackendKeychain,
		probe:   storeAvailable,
		items:   make(map[string]string),
	}
}

func (f *fakeCredentialStore) Backend() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.backend == "" {
		return storeBackendKeychain
	}
	return f.backend
}

func (f *fakeCredentialStore) Probe(ctx context.Context) string {
	f.mu.Lock()
	f.probeCalls++
	state := f.probe
	fn := f.probeFn
	f.mu.Unlock()
	if fn != nil {
		return fn(ctx)
	}
	if state == "" {
		return storeAvailable
	}
	return state
}

func (f *fakeCredentialStore) waitHang(ctx context.Context, hang <-chan struct{}) error {
	if hang == nil {
		return nil
	}
	select {
	case <-hang:
		return nil
	case <-ctx.Done():
		return ErrCredentialStoreTimeout
	}
}

func (f *fakeCredentialStore) Get(ctx context.Context, account string) (string, error) {
	f.mu.Lock()
	f.getCalls++
	fn := f.getFn
	hang := f.hang
	f.mu.Unlock()

	if err := f.waitHang(ctx, hang); err != nil {
		return "", err
	}
	if fn != nil {
		return fn(ctx, account)
	}

	f.mu.Lock()
	defer f.mu.Unlock()
	if f.defaultGetErr != nil {
		return "", f.defaultGetErr
	}
	v, ok := f.items[account]
	if !ok {
		return "", ErrCredentialNotFound
	}
	return v, nil
}

func (f *fakeCredentialStore) Set(ctx context.Context, account, secret string) error {
	f.mu.Lock()
	f.setCalls++
	fn := f.setFn
	hang := f.hang
	f.mu.Unlock()

	if err := f.waitHang(ctx, hang); err != nil {
		return err
	}
	if fn != nil {
		return fn(ctx, account, secret)
	}

	f.mu.Lock()
	defer f.mu.Unlock()
	if err := f.setErr[account]; err != nil {
		return err
	}
	if f.defaultSetErr != nil {
		return f.defaultSetErr
	}
	if f.items == nil {
		f.items = make(map[string]string)
	}
	f.items[account] = secret
	return nil
}

func (f *fakeCredentialStore) Delete(ctx context.Context, account string) error {
	f.mu.Lock()
	f.delCalls++
	fn := f.delFn
	hang := f.hang
	f.mu.Unlock()

	if err := f.waitHang(ctx, hang); err != nil {
		return err
	}
	if fn != nil {
		return fn(ctx, account)
	}

	f.mu.Lock()
	defer f.mu.Unlock()
	if f.defaultDelErr != nil {
		return f.defaultDelErr
	}
	if _, ok := f.items[account]; !ok {
		return ErrCredentialNotFound
	}
	delete(f.items, account)
	return nil
}

func (f *fakeCredentialStore) counts() (probe, get, set, del int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.probeCalls, f.getCalls, f.setCalls, f.delCalls
}

func (f *fakeCredentialStore) resetCounts() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.probeCalls = 0
	f.getCalls = 0
	f.setCalls = 0
	f.delCalls = 0
}

func (f *fakeCredentialStore) getItem(account string) (string, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, ok := f.items[account]
	return v, ok
}

// slotted wraps the fake in the real keyringStore, so its calls queue on the
// one-call slot the way the platform store's do.
func (f *fakeCredentialStore) slotted() *keyringStore {
	ctx := context.Background()
	return newKeyringStore(
		f.Backend(),
		func(account string, _ bool) (string, error) { return f.Get(ctx, account) },
		func(account, secret string) error { return f.Set(ctx, account, secret) },
		func(account string) error { return f.Delete(ctx, account) },
		func(err error) error { return err },
		f.Probe,
	)
}
