//go:build linux

package ai

import (
	"context"
	"errors"
	"os"
	"slices"

	"github.com/godbus/dbus/v5"
	"github.com/zalando/go-keyring"
)

func newPlatformCredentialStore() CredentialStore {
	return newKeyringStore(
		storeBackendSecretService,
		func(account string, quiet bool) (string, error) {
			if err := requireSecretService(quiet); err != nil {
				return "", err
			}
			return keyring.Get(credentialService, account)
		},
		func(account, secret string) error {
			if err := requireSecretService(false); err != nil {
				return err
			}
			return keyring.Set(credentialService, account, secret)
		},
		func(account string) error {
			if err := requireSecretService(false); err != nil {
				return err
			}
			return keyring.Delete(credentialService, account)
		},
		classifySecretServiceErr,
		probeLinuxSecretService,
	)
}

// requireSecretService probes before every go-keyring call. go-keyring dials
// with dbus.SessionBus, which runs dbus-launch when no bus exists, and reports
// a missing bus or a missing collection as plain errors that would classify as
// locked; probing first turns those confirmed absences into
// ErrCredentialStoreUnavailable and never starts a bus. A locked answer lets
// the call run, so it can still raise the unlock prompt, unless the call is a
// quiet read (secretServiceGate).
func requireSecretService(quiet bool) error {
	return secretServiceGate(probeLinuxSecretService(context.Background()), quiet)
}

// probeLinuxSecretService uses its own private connection, never the shared
// session bus Wails and go-keyring use, and never starts a bus.
// storeProbeTimeout bounds the dial too (dialWithin), since godbus applies
// WithContext only once connected: Probe runs on its caller's goroutine,
// including a remote chat turn's look for a store that was unavailable, so a
// tcp: session-bus address that never answers must not hold it.
func probeLinuxSecretService(ctx context.Context) string {
	probeCtx, cancel := context.WithTimeout(ctx, storeProbeTimeout)
	defer cancel()

	conn, err := dialWithin(probeCtx, func() (*dbus.Conn, error) {
		return dbus.SessionBusPrivateNoAutoStartup(dbus.WithContext(probeCtx))
	})
	if err != nil {
		if probeCtx.Err() != nil {
			// No answer in time is not a confirmed absence.
			return storeLocked
		}
		// Read after the dial: godbus exports an address it discovered.
		return classifyBusDialErr(err, os.Getenv("DBUS_SESSION_BUS_ADDRESS"))
	}
	defer func() { _ = conn.Close() }()

	// The bus exists from here, so a failure is not a confirmed absence.
	if err := conn.Auth(nil); err != nil {
		return storeLocked
	}
	if err := conn.Hello(); err != nil {
		return storeLocked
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
