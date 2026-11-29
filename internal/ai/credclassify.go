package ai

import (
	"errors"
	"os/exec"
	"slices"

	"github.com/godbus/dbus/v5"
	"github.com/zalando/go-keyring"
)

const (
	secretServiceBusName      = "org.freedesktop.secrets"
	secretServiceLoginPath    = "/org/freedesktop/secrets/collection/login"
	secretServiceDefaultAlias = "/org/freedesktop/secrets/aliases/default"
)

func classifyKeychainErr(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, keyring.ErrNotFound) {
		return ErrCredentialNotFound
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && exitErr.ExitCode() == 44 {
		return ErrCredentialNotFound
	}
	return ErrCredentialStoreLocked
}

func classifySecretServiceErr(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, keyring.ErrNotFound) {
		return ErrCredentialNotFound
	}
	var dbusErr dbus.Error
	if errors.As(err, &dbusErr) && dbusErr.Name == "org.freedesktop.DBus.Error.ServiceUnknown" {
		return ErrCredentialStoreUnavailable
	}
	return ErrCredentialStoreLocked
}

func classifyWincredErr(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, keyring.ErrNotFound) {
		return ErrCredentialNotFound
	}
	return ErrCredentialStoreLocked
}

type secretBus interface {
	HasOwner(name string) (bool, error)
	Activatable(name string) (bool, error)
	Collections() ([]string, error)
	CollectionLocked(path string) (bool, error)
	DefaultAlias() (string, error)
}

func probeSecretService(b secretBus) string {
	owned, err := b.HasOwner(secretServiceBusName)
	if err != nil {
		return storeUnavailable
	}
	if !owned {
		activatable, err := b.Activatable(secretServiceBusName)
		if err != nil || !activatable {
			return storeUnavailable
		}
	}

	cols, err := b.Collections()
	if err != nil {
		return storeUnavailable
	}

	target := secretServiceLoginPath
	if !slices.Contains(cols, secretServiceLoginPath) {
		alias, err := b.DefaultAlias()
		if err != nil || alias == "" || alias == "/" {
			return storeUnavailable
		}
		target = secretServiceDefaultAlias
	}

	locked, err := b.CollectionLocked(target)
	if err != nil {
		return storeUnavailable
	}
	if locked {
		return storeLocked
	}
	return storeAvailable
}
