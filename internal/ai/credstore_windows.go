//go:build windows

package ai

import (
	"context"

	"github.com/zalando/go-keyring"
)

func newPlatformCredentialStore() CredentialStore {
	return newKeyringStore(
		storeBackendCredentialManager,
		func(account string, _ bool) (string, error) { return keyring.Get(credentialService, account) },
		func(account, secret string) error { return keyring.Set(credentialService, account, secret) },
		func(account string) error { return keyring.Delete(credentialService, account) },
		classifyWincredErr,
		func(context.Context) string { return storeAvailable },
	)
}
