package ai

import (
	"context"
	"errors"
	"fmt"
	"time"
)

// CredentialStore is the narrow seam wrapping OS credential storage.
type CredentialStore interface {
	Backend() string
	Probe(ctx context.Context) string
	Get(ctx context.Context, account string) (string, error)
	Set(ctx context.Context, account, secret string) error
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

	storeProbeTimeout  = 2 * time.Second
	storeQuietTimeout  = 5 * time.Second
	storePromptTimeout = 120 * time.Second
)

var (
	ErrCredentialNotFound         = errors.New("credential not found")
	ErrCredentialStoreUnavailable = errors.New("credential store unavailable")
	ErrCredentialStoreLocked      = errors.New("credential store locked")
	ErrCredentialStoreTimeout     = errors.New("credential store timed out")
)

type keyringStore struct {
	backend  string
	get      func(account string) (string, error)
	set      func(account, secret string) error
	del      func(account string) error
	classify func(error) error
	probe    func(context.Context) string
	slot     chan struct{}
}

func newKeyringStore(
	backend string,
	get func(account string) (string, error),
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
	if k.probe == nil {
		return storeUnavailable
	}
	return k.probe(ctx)
}

func (k *keyringStore) tryAcquireSlot() bool {
	select {
	case k.slot <- struct{}{}:
		return true
	default:
		return false
	}
}

func (k *keyringStore) classifyErr(err error) error {
	if err == nil {
		return nil
	}
	if k.classify != nil {
		return k.classify(err)
	}
	return err
}

func (k *keyringStore) Get(ctx context.Context, account string) (string, error) {
	if !k.tryAcquireSlot() {
		return "", ErrCredentialStoreLocked
	}
	type result struct {
		val string
		err error
	}
	ch := make(chan result, 1)
	go func() {
		defer func() { <-k.slot }()
		val, err := k.get(account)
		ch <- result{val: val, err: err}
	}()
	select {
	case res := <-ch:
		if res.err != nil {
			return "", k.classifyErr(res.err)
		}
		return res.val, nil
	case <-ctx.Done():
		return "", ErrCredentialStoreTimeout
	}
}

func (k *keyringStore) Set(ctx context.Context, account, secret string) error {
	if len(secret) > maxStoreKeyBytes {
		return fmt.Errorf("credential exceeds %d byte store limit", maxStoreKeyBytes)
	}
	if !k.tryAcquireSlot() {
		return ErrCredentialStoreLocked
	}
	ch := make(chan error, 1)
	go func() {
		defer func() { <-k.slot }()
		ch <- k.set(account, secret)
	}()
	select {
	case err := <-ch:
		return k.classifyErr(err)
	case <-ctx.Done():
		return ErrCredentialStoreTimeout
	}
}

func (k *keyringStore) Delete(ctx context.Context, account string) error {
	if !k.tryAcquireSlot() {
		return ErrCredentialStoreLocked
	}
	ch := make(chan error, 1)
	go func() {
		defer func() { <-k.slot }()
		ch <- k.del(account)
	}()
	select {
	case err := <-ch:
		return k.classifyErr(err)
	case <-ctx.Done():
		return ErrCredentialStoreTimeout
	}
}
