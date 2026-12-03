//go:build linux

package ai

import (
	"context"
	"errors"
	"os"
	"slices"

	"github.com/godbus/dbus/v5"
	"github.com/zalando/go-keyring"
	ss "github.com/zalando/go-keyring/secret_service"
)

func newPlatformCredentialStore() CredentialStore {
	return newKeyringStore(
		storeBackendSecretService,
		func(account string, quiet bool) (string, error) {
			if quiet {
				return readSecretWithoutUnlock(account)
			}
			if err := requireSecretService(); err != nil {
				return "", err
			}
			return keyring.Get(credentialService, account)
		},
		func(account, secret string) error {
			if err := requireSecretService(); err != nil {
				return err
			}
			return keyring.Set(credentialService, account, secret)
		},
		func(account string) error {
			if err := requireSecretService(); err != nil {
				return err
			}
			return keyring.Delete(credentialService, account)
		},
		classifySecretServiceErr,
		probeLinuxSecretService,
	)
}

// Only a confirmed collection (including a locked one) or an inconclusive
// query on an authenticated bus may lead to go-keyring's interactive path.
// A failed bus connection must never cause go-keyring to start a session bus.
func requireSecretService() error {
	ctx, cancel := context.WithTimeout(context.Background(), storeProbeTimeout)
	defer cancel()
	bus, state := connectSecretBus(ctx)
	if bus == nil {
		return secretServiceGate(state, true)
	}
	defer func() { _ = bus.conn.Close() }()
	return secretServiceGate(probeSecretService(bus), false)
}

func probeLinuxSecretService(ctx context.Context) string {
	ctx, cancel := context.WithTimeout(ctx, storeProbeTimeout)
	defer cancel()
	bus, state := connectSecretBus(ctx)
	if bus == nil {
		return state
	}
	defer func() { _ = bus.conn.Close() }()
	return probeSecretService(bus)
}

// godbus applies WithContext after the underlying dial. Keep at most one dial
// running past a caller's deadline, even when Settings refreshes concurrently.
// The abandoned dial closes its own connection if it eventually succeeds.
var sessionBusDialSlot = make(chan struct{}, 1)

func connectSecretBus(ctx context.Context) (*dbusSecretBus, string) {
	select {
	case sessionBusDialSlot <- struct{}{}:
	case <-ctx.Done():
		return nil, storeProbeFailed
	}
	if ctx.Err() != nil {
		<-sessionBusDialSlot
		return nil, storeProbeFailed
	}
	type result struct {
		conn *dbus.Conn
		err  error
	}
	ready := make(chan result)
	go func() {
		defer func() { <-sessionBusDialSlot }()
		conn, err := dbus.SessionBusPrivateNoAutoStartup(dbus.WithContext(ctx))
		select {
		case ready <- result{conn, err}:
		case <-ctx.Done():
			if conn != nil {
				_ = conn.Close()
			}
		}
	}()
	var dialed result
	select {
	case <-ctx.Done():
		return nil, storeProbeFailed
	case dialed = <-ready:
	}
	if ctx.Err() != nil {
		if dialed.conn != nil {
			_ = dialed.conn.Close()
		}
		return nil, storeProbeFailed
	}
	if dialed.err != nil {
		return nil, classifyBusDialErr(dialed.err, os.Getenv("DBUS_SESSION_BUS_ADDRESS"))
	}
	conn := dialed.conn
	if err := conn.Auth(nil); err != nil {
		_ = conn.Close()
		return nil, storeProbeFailed
	}
	if err := conn.Hello(); err != nil {
		_ = conn.Close()
		return nil, storeProbeFailed
	}
	return &dbusSecretBus{ctx: ctx, conn: conn}, storeAvailable
}

// go-keyring's Get calls Unlock on the collection and the item. Passive reads
// use the same collection, attributes and plain session, without ever issuing
// Unlock or Prompt. GetSecret itself refuses if the item locks during the read.
func readSecretWithoutUnlock(account string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), storeQuietTimeout)
	defer cancel()
	bus, state := connectSecretBus(ctx)
	if bus == nil {
		return "", secretServiceGate(state, true)
	}
	defer func() { _ = bus.conn.Close() }()
	collection, state := probeSecretCollection(bus)
	if err := secretServiceGate(state, true); err != nil {
		return "", err
	}
	key, err := bus.readItem(dbus.ObjectPath(collection), account)
	var reply dbus.Error
	if errors.As(err, &reply) && reply.Name == "org.freedesktop.Secret.Error.IsLocked" {
		return "", errCredentialItemLocked
	}
	return key, err
}

func (b *dbusSecretBus) readItem(collection dbus.ObjectPath, account string) (string, error) {
	var matches []dbus.ObjectPath
	attrs := map[string]string{"username": account, "service": credentialService}
	err := b.conn.Object(secretServiceBusName, collection).
		CallWithContext(b.ctx, "org.freedesktop.Secret.Collection.SearchItems", 0, attrs).Store(&matches)
	if err != nil {
		return "", err
	}
	if len(matches) == 0 {
		return "", keyring.ErrNotFound
	}
	var output dbus.Variant
	var session dbus.ObjectPath
	err = b.conn.Object(secretServiceBusName, "/org/freedesktop/secrets").
		CallWithContext(b.ctx, "org.freedesktop.Secret.Service.OpenSession", 0, "plain", dbus.MakeVariant("")).Store(&output, &session)
	if err != nil {
		return "", err
	}
	// Closing the private bus also releases every session opened by this client.
	var secret ss.Secret
	err = b.conn.Object(secretServiceBusName, matches[0]).
		CallWithContext(b.ctx, "org.freedesktop.Secret.Item.GetSecret", 0, session).Store(&secret)
	return string(secret.Value), err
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
