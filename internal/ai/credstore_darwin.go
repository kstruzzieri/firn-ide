//go:build darwin

package ai

import (
	"context"

	"github.com/zalando/go-keyring"
)

func newPlatformCredentialStore() CredentialStore {
	return newKeychainCredentialStore(credentialService)
}

// The file-based Keychain adapter uses /usr/bin/security, which can prompt
// even on a read. A local chat starts keyless until Settings reads the item.
// Keep that unread account eligible for Check/Retry.
type keychainStore struct{ *keyringStore }

func (s *keychainStore) Get(ctx context.Context, account string) (string, error) {
	if localCredentialRead(ctx) {
		return "", errCredentialReadDeferred
	}
	return s.keyringStore.Get(ctx, account)
}

func newKeychainCredentialStore(service string) *keychainStore {
	return &keychainStore{newKeyringStore(
		storeBackendKeychain,
		func(account string, _ bool) (string, error) { return keyring.Get(service, account) },
		func(account, secret string) error { return keyring.Set(service, account, secret) },
		func(account string) error { return keyring.Delete(service, account) },
		classifyKeychainErr,
		func(context.Context) string { return storeAvailable },
	)}
}
