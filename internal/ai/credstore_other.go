//go:build !darwin && !linux && !windows

package ai

import "context"

func newPlatformCredentialStore() CredentialStore {
	return unsupportedCredentialStore{}
}

type unsupportedCredentialStore struct{}

func (unsupportedCredentialStore) Backend() string                  { return storeBackendNone }
func (unsupportedCredentialStore) Probe(context.Context) string     { return storeUnavailable }
func (unsupportedCredentialStore) Get(context.Context, string) (string, error) {
	return "", ErrCredentialStoreUnavailable
}
func (unsupportedCredentialStore) Set(context.Context, string, string) error {
	return ErrCredentialStoreUnavailable
}
func (unsupportedCredentialStore) Delete(context.Context, string) error {
	return ErrCredentialStoreUnavailable
}
