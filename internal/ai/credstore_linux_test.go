//go:build linux

package ai

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"sync/atomic"
	"testing"
	"time"

	"github.com/godbus/dbus/v5"
	ss "github.com/zalando/go-keyring/secret_service"
)

// Use a private bus, never the desktop's login keyring. The service exports
// the read protocol only: a client that requests Unlock or Prompt cannot pass.
func TestSecretServiceQuietGetDoesNotUnlock(t *testing.T) {
	bin, err := exec.LookPath("dbus-daemon")
	if err != nil {
		t.Skip("dbus-daemon is not installed")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	daemon := exec.CommandContext(ctx, bin, "--session", "--nofork", "--print-address=1")
	daemon.Stderr = os.Stderr
	stdout, err := daemon.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := daemon.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cancel(); _ = daemon.Wait() })
	address, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", address[:len(address)-1])
	server, err := dbus.ConnectSessionBus(dbus.WithContext(ctx))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = server.Close() }()
	if _, err = server.RequestName(secretServiceBusName, dbus.NameFlagDoNotQueue); err != nil {
		t.Fatal(err)
	}

	const (
		root       dbus.ObjectPath = "/org/freedesktop/secrets"
		collection dbus.ObjectPath = secretServiceLoginPath
		item       dbus.ObjectPath = collection + "/1"
		session    dbus.ObjectPath = root + "/session/1"
		properties                 = "org.freedesktop.DBus.Properties"
	)
	export := func(path dbus.ObjectPath, iface string, methods map[string]any) {
		t.Helper()
		if err := server.ExportMethodTable(methods, path, iface); err != nil {
			t.Fatal(err)
		}
	}
	export(root, properties, map[string]any{"Get": func(iface, prop string) (dbus.Variant, *dbus.Error) {
		if iface != "org.freedesktop.Secret.Service" || prop != "Collections" {
			return dbus.Variant{}, dbus.MakeFailedError(fmt.Errorf("unexpected property %s.%s", iface, prop))
		}
		return dbus.MakeVariant([]dbus.ObjectPath{collection}), nil
	}})
	var collectionLocked, itemLocked atomic.Bool
	export(collection, properties, map[string]any{"Get": func(iface, prop string) (dbus.Variant, *dbus.Error) {
		if iface != "org.freedesktop.Secret.Collection" || prop != "Locked" {
			return dbus.Variant{}, dbus.MakeFailedError(fmt.Errorf("unexpected property %s.%s", iface, prop))
		}
		return dbus.MakeVariant(collectionLocked.Load()), nil
	}})
	export(collection, "org.freedesktop.Secret.Collection", map[string]any{"SearchItems": func(attrs map[string]string) ([]dbus.ObjectPath, *dbus.Error) {
		if attrs["service"] == credentialService && attrs["username"] == "configured" {
			return []dbus.ObjectPath{item}, nil
		}
		return []dbus.ObjectPath{}, nil
	}})
	export(root, "org.freedesktop.Secret.Service", map[string]any{"OpenSession": func(algorithm string, input dbus.Variant) (dbus.Variant, dbus.ObjectPath, *dbus.Error) {
		if algorithm != "plain" || input.Value() != "" {
			return dbus.Variant{}, "/", dbus.MakeFailedError(errors.New("unexpected session algorithm"))
		}
		return dbus.MakeVariant(""), session, nil
	}})
	export(item, "org.freedesktop.Secret.Item", map[string]any{"GetSecret": func(s dbus.ObjectPath) (ss.Secret, *dbus.Error) {
		if s != session {
			return ss.Secret{}, dbus.MakeFailedError(errors.New("unknown session"))
		}
		if itemLocked.Load() {
			return ss.Secret{}, dbus.NewError("org.freedesktop.Secret.Error.IsLocked", nil)
		}
		return ss.NewSecret(s, "fixture-value"), nil
	}})
	store := newPlatformCredentialStore()
	for _, tc := range []struct {
		name, account, want          string
		collectionLocked, itemLocked bool
		wantErr                      error
	}{
		{name: "unlocked", account: "configured", want: "fixture-value"},
		{name: "missing", account: "another account", wantErr: ErrCredentialNotFound},
		{name: "locked item", account: "configured", itemLocked: true, wantErr: errCredentialItemLocked},
		{name: "locked collection", account: "configured", collectionLocked: true, wantErr: ErrCredentialStoreLocked},
	} {
		t.Run(tc.name, func(t *testing.T) {
			itemLocked.Store(tc.itemLocked)
			collectionLocked.Store(tc.collectionLocked)
			got, err := store.Get(withQuietRead(ctx), tc.account)
			if got != tc.want || !errors.Is(err, tc.wantErr) {
				t.Fatalf("Get returned matching secret %v, err %v; want %v", got == tc.want, err, tc.wantErr)
			}
		})
	}
}

func TestSecretServiceDialSlotHonorsCanceledProbe(t *testing.T) {
	sessionBusDialSlot <- struct{}{}
	defer func() { <-sessionBusDialSlot }()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if bus, state := connectSecretBus(ctx); bus != nil || state != storeProbeFailed {
		t.Fatalf("canceled connect = %v, %q", bus, state)
	}
}
