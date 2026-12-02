//go:build darwin

package ai

import (
	"context"

	"github.com/zalando/go-keyring"
)

func newPlatformCredentialStore() CredentialStore {
	return newKeychainCredentialStore(credentialService)
}

func newKeychainCredentialStore(service string) CredentialStore {
	return newKeyringStore(
		storeBackendKeychain,
		func(account string, _ bool) (string, error) { return keyring.Get(service, account) },
		func(account, secret string) error { return keyring.Set(service, account, secret) },
		func(account string) error { return keyring.Delete(service, account) },
		classifyKeychainErr,
		func(context.Context) string { return storeAvailable },
	)
}
