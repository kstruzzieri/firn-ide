package ai

import (
	"errors"
	"io"
	"net"
	"os/exec"
	"slices"
	"strings"
	"syscall"

	"github.com/godbus/dbus/v5"
	"github.com/zalando/go-keyring"
)

const (
	secretServiceBusName      = "org.freedesktop.secrets"
	secretServiceLoginPath    = "/org/freedesktop/secrets/collection/login"
	secretServiceDefaultAlias = "/org/freedesktop/secrets/aliases/default"
	// dbusServiceUnknown is the bus daemon's answer when no process owns, or
	// can be started for, the Secret Service name.
	dbusServiceUnknown = "org.freedesktop.DBus.Error.ServiceUnknown"
	// The bus's replies for a call it stopped waiting on; the service may
	// still act on it.
	dbusNoReply      = "org.freedesktop.DBus.Error.NoReply"
	dbusTimeout      = "org.freedesktop.DBus.Error.Timeout"
	dbusDisconnected = "org.freedesktop.DBus.Error.Disconnected"
	// keychainItemNotFound is /usr/bin/security's exit status for
	// errSecItemNotFound (-25300).
	keychainItemNotFound = 44
)

// classifyKeychainErr maps a macOS go-keyring error. Only "no such item" is
// not-found; every other failure (locked keychain, denied access, a dismissed
// dialog, an unexpected exit) is locked, so a key is never silently omitted.
func classifyKeychainErr(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, keyring.ErrNotFound) {
		return ErrCredentialNotFound
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && exitErr.ExitCode() == keychainItemNotFound {
		return ErrCredentialNotFound
	}
	return ErrCredentialStoreLocked
}

// classifySecretServiceErr maps a Linux go-keyring error. The Linux seam has
// already confirmed a Secret Service exists before calling go-keyring, and
// returns ErrCredentialStoreUnavailable itself when it does not. A transport
// failure (the connection closed, a short read, a socket error) can come after
// the daemon committed a mutation, so its result is unknown: a timeout. Only a
// bus reply or go-keyring's own refusal (a dismissed unlock prompt) proves the
// call did nothing, which is what locked promises, except the bus's own
// "gave up waiting" replies (the service may still commit after them). A
// connect that failed sent nothing, so it is locked.
func classifySecretServiceErr(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, ErrCredentialStoreUnavailable) {
		return ErrCredentialStoreUnavailable
	}
	if errors.Is(err, keyring.ErrNotFound) {
		return ErrCredentialNotFound
	}
	var dbusErr dbus.Error
	if errors.As(err, &dbusErr) {
		switch dbusErr.Name {
		case dbusServiceUnknown:
			return ErrCredentialStoreUnavailable
		case dbusNoReply, dbusTimeout, dbusDisconnected:
			return ErrCredentialStoreTimeout
		}
		return ErrCredentialStoreLocked
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) && opErr.Op == "dial" {
		return ErrCredentialStoreLocked
	}
	var netErr net.Error
	var errno syscall.Errno
	if errors.Is(err, dbus.ErrClosed) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.As(err, &netErr) || errors.As(err, &errno) {
		return ErrCredentialStoreTimeout
	}
	return ErrCredentialStoreLocked
}

// classifyWincredErr maps a Windows go-keyring error.
func classifyWincredErr(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, keyring.ErrNotFound) {
		return ErrCredentialNotFound
	}
	return ErrCredentialStoreLocked
}

// classifyBusDialErr maps a failed session-bus dial to the address it used.
// Only a confirmed absence is unavailable: godbus found no usable address (its
// error carries no OS cause), or the one address is a unix socket that does
// not exist. A bus that is there but refused the dial (ECONNREFUSED while dbus
// restarts, EACCES, EMFILE, a tcp timeout), a failure after the connect (a
// nonce-tcp nonce file), and any failure among several addresses (godbus
// reports only the last one's) are locked, so a remote send still tries the
// store instead of going out keyless.
func classifyBusDialErr(err error, address string) string {
	if strings.Contains(address, ";") {
		return storeLocked
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) && opErr.Op == "dial" && opErr.Net == "unix" && errors.Is(opErr.Err, syscall.ENOENT) {
		return storeUnavailable
	}
	var errno syscall.Errno
	var netErr net.Error
	if errors.As(err, &errno) || errors.As(err, &netErr) {
		return storeLocked
	}
	return storeUnavailable
}

// secretBus is the read-only slice of the session bus the probe uses.
type secretBus interface {
	HasOwner(name string) (bool, error)
	Activatable(name string) (bool, error)
	Collections() ([]string, error)
	CollectionLocked(path string) (bool, error)
	DefaultAlias() (string, error)
}

// probeSecretService mirrors the collection go-keyring will use: login when it
// is listed, else the default alias. "unavailable" is only ever a confirmed
// answer: nothing owns or can start the Secret Service, or neither collection
// exists (go-keyring never creates one). Once the service is confirmed, any
// error or timeout is "locked", so the send path still makes its one prompting
// attempt instead of sending without a key.
func probeSecretService(b secretBus) string {
	owned, err := b.HasOwner(secretServiceBusName)
	if err != nil {
		return storeLocked
	}
	if !owned {
		activatable, err := b.Activatable(secretServiceBusName)
		if err != nil {
			return storeLocked
		}
		if !activatable {
			return storeUnavailable
		}
	}

	cols, err := b.Collections()
	if err != nil {
		return storeLocked
	}

	target := secretServiceLoginPath
	if !slices.Contains(cols, secretServiceLoginPath) {
		alias, err := b.DefaultAlias()
		if err != nil {
			return storeLocked
		}
		if alias == "" || alias == "/" {
			return storeUnavailable
		}
		target = secretServiceDefaultAlias
	}

	locked, err := b.CollectionLocked(target)
	if err != nil || locked {
		return storeLocked
	}
	return storeAvailable
}
