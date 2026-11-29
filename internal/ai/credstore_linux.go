//go:build linux

package ai

import (
	"context"
	"errors"
	"slices"

	"github.com/godbus/dbus/v5"
	"github.com/zalando/go-keyring"
)

func newPlatformCredentialStore() CredentialStore {
	return newKeyringStore(
		storeBackendSecretService,
		func(account string) (string, error) { return keyring.Get(credentialService, account) },
		func(account, secret string) error { return keyring.Set(credentialService, account, secret) },
		func(account string) error { return keyring.Delete(credentialService, account) },
		classifySecretServiceErr,
		probeLinuxSecretService,
	)
}

func probeLinuxSecretService(ctx context.Context) string {
	probeCtx, cancel := context.WithTimeout(ctx, storeProbeTimeout)
	defer cancel()

	conn, err := dbus.SessionBusPrivateNoAutoStartup(dbus.WithContext(probeCtx))
	if err != nil {
		return storeUnavailable
	}
	defer func() { _ = conn.Close() }()

	if err := conn.Auth(nil); err != nil {
		return storeUnavailable
	}
	if err := conn.Hello(); err != nil {
		return storeUnavailable
	}

	return probeSecretService(&dbusSecretBus{ctx: probeCtx, conn: conn})
}

type dbusSecretBus struct {
	ctx  context.Context
	conn *dbus.Conn
}

func (b *dbusSecretBus) HasOwner(name string) (bool, error) {
	var owned bool
	err := b.conn.BusObject().CallWithContext(
		b.ctx,
		"org.freedesktop.DBus.NameHasOwner",
		0,
		name,
	).Store(&owned)
	return owned, err
}

func (b *dbusSecretBus) Activatable(name string) (bool, error) {
	var names []string
	err := b.conn.BusObject().CallWithContext(
		b.ctx,
		"org.freedesktop.DBus.ListActivatableNames",
		0,
	).Store(&names)
	if err != nil {
		return false, err
	}
	return slices.Contains(names, name), nil
}

func (b *dbusSecretBus) Collections() ([]string, error) {
	var v dbus.Variant
	err := b.conn.Object(secretServiceBusName, "/org/freedesktop/secrets").CallWithContext(
		b.ctx,
		"org.freedesktop.DBus.Properties.Get",
		0,
		"org.freedesktop.Secret.Service",
		"Collections",
	).Store(&v)
	if err != nil {
		return nil, err
	}
	paths, ok := v.Value().([]dbus.ObjectPath)
	if !ok {
		return nil, errors.New("unexpected Collections property type")
	}
	out := make([]string, len(paths))
	for i, p := range paths {
		out[i] = string(p)
	}
	return out, nil
}

func (b *dbusSecretBus) CollectionLocked(path string) (bool, error) {
	var v dbus.Variant
	err := b.conn.Object(secretServiceBusName, dbus.ObjectPath(path)).CallWithContext(
		b.ctx,
		"org.freedesktop.DBus.Properties.Get",
		0,
		"org.freedesktop.Secret.Collection",
		"Locked",
	).Store(&v)
	if err != nil {
		return false, err
	}
	locked, ok := v.Value().(bool)
	if !ok {
		return false, errors.New("unexpected Locked property type")
	}
	return locked, nil
}

func (b *dbusSecretBus) DefaultAlias() (string, error) {
	var path dbus.ObjectPath
	err := b.conn.Object(secretServiceBusName, "/org/freedesktop/secrets").CallWithContext(
		b.ctx,
		"org.freedesktop.Secret.Service.ReadAlias",
		0,
		"default",
	).Store(&path)
	if err != nil {
		return "", err
	}
	return string(path), nil
}
