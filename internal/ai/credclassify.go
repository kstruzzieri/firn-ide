package ai

import (
	"errors"
	"net"
	"os/exec"
	"slices"
	"strings"
	"syscall"

	"github.com/godbus/dbus/v5"
	"github.com/zalando/go-keyring"
)

const (
	secretServiceBusName   = "org.freedesktop.secrets"
	secretServiceLoginPath = "/org/freedesktop/secrets/collection/login"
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
	// secretServiceUnlockRefused is the start of go-keyring's own error when
	// the unlock prompt is dismissed or unlocks the wrong collection; it
	// comes before any write or delete.
	secretServiceUnlockRefused = "failed to unlock correct collection"
	// winErrorNotFound is Windows' ERROR_NOT_FOUND (syscall.ERROR_NOT_FOUND,
	// defined only on Windows), spelled numerically so the classifier and its
	// test build on every OS.
	winErrorNotFound = syscall.Errno(1168)
)

// classifyKeychainErr maps a macOS go-keyring error. Only "no such item" is
// not-found. A security process killed by a signal (ExitCode -1) may have
// finished its write first, so its result is unknown: a timeout. Every other
// failure (locked keychain, denied access, a dismissed dialog: security
// reports a refusal with a normal exit status) is locked, so a key is never
// silently omitted.
func classifyKeychainErr(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, keyring.ErrNotFound) {
		return ErrCredentialNotFound
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		switch exitErr.ExitCode() {
		case keychainItemNotFound:
			return ErrCredentialNotFound
		case -1:
			return ErrCredentialStoreTimeout
		}
	}
	return ErrCredentialStoreLocked
}

// classifySecretServiceErr maps a Linux go-keyring error. The Linux seam has
// already confirmed a Secret Service exists before calling go-keyring, and
// returns ErrCredentialStoreUnavailable itself when it does not. Locked
// promises the call did nothing, so it is kept for refusals identified as
// coming before any mutation: a bus error reply (except the bus's own "gave up
// waiting" replies, after which the service may still commit), a failed dial
// (only a dial is known to have sent nothing), and go-keyring's unlock
// refusal, and the seam's own quiet-read refusal of a locked store.
// Everything else is a timeout (result unknown): a transport failure
// can follow a committed mutation, an EOF during godbus's auth or Hello is
// indistinguishable from one, and an answer go-keyring could not decode
// (godbus's "dbus.Store: length mismatch" when a Delete is answered with an
// empty body) comes after the service acted. The unlock refusal is matched by
// its message; if go-keyring rewords it, it degrades to a timeout, the safe
// direction.
func classifySecretServiceErr(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, ErrCredentialStoreUnavailable) {
		return ErrCredentialStoreUnavailable
	}
	if errors.Is(err, errCredentialCollectionLocked) {
		return errCredentialCollectionLocked
	}
	if errors.Is(err, errCredentialItemLocked) {
		return errCredentialItemLocked
	}
	if errors.Is(err, ErrCredentialStoreLocked) {
		return ErrCredentialStoreLocked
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
	if strings.HasPrefix(err.Error(), secretServiceUnlockRefused) {
		return ErrCredentialStoreLocked
	}
	return ErrCredentialStoreTimeout
}

// classifyWincredErr maps a Windows go-keyring error. go-keyring's Delete
// reads the credential and then calls CredDelete; an item another process
// deleted in between comes back as CredDelete's raw ERROR_NOT_FOUND, not
// keyring.ErrNotFound.
func classifyWincredErr(err error) error {
	if err == nil {
		return nil
	}
	var errno syscall.Errno
	if errors.Is(err, keyring.ErrNotFound) || (errors.As(err, &errno) && errno == winErrorNotFound) {
		return ErrCredentialNotFound
	}
	return ErrCredentialStoreLocked
}

// classifyBusDialErr maps a failed session-bus dial to the address it used.
// Only a confirmed absence is unavailable: godbus found no address at all, or
// the one address is a unix socket that does not exist. A bus that is there
// but refused the dial (ECONNREFUSED while dbus restarts, EACCES, EMFILE, a
// tcp timeout), a failure after the connect (a nonce-tcp nonce file), any
// failure among several addresses (godbus reports only the last one's), and
// an address godbus cannot parse (a bare socket path) are inconclusive, so a
// remote send still tries the store instead of going out keyless. "autolaunch:" is
// no address, as godbus reads it.
func classifyBusDialErr(err error, address string) string {
	if strings.Contains(address, ";") {
		return storeProbeFailed
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) && opErr.Op == "dial" && opErr.Net == "unix" && errors.Is(opErr.Err, syscall.ENOENT) {
		return storeUnavailable
	}
	var errno syscall.Errno
	var netErr net.Error
	if (address != "" && address != "autolaunch:") || errors.As(err, &errno) || errors.As(err, &netErr) {
		return storeProbeFailed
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

// secretServiceGate turns the probe run before every Secret Service call into
// that call's answer: a confirmed absence is ErrCredentialStoreUnavailable, and
// a locked collection refuses a quiet read with ErrCredentialStoreLocked rather
// than letting go-keyring raise the unlock prompt. Otherwise the call runs.
func secretServiceGate(state string, quiet bool) error {
	switch {
	case state == storeUnavailable:
		return ErrCredentialStoreUnavailable
	case state == storeLocked && quiet:
		return errCredentialCollectionLocked
	case state == storeProbeFailed && quiet:
		return ErrCredentialStoreLocked
	}
	return nil
}

// probeSecretService mirrors the collection go-keyring will use: login when it
// is listed, else the default alias. "unavailable" is only ever a confirmed
// answer: nothing owns or can start the Secret Service, or neither collection
// exists (go-keyring never creates one). Once the service is confirmed, any
// error or timeout is inconclusive. The send path still makes its prompting
// attempt before sending.
func probeSecretService(b secretBus) string {
	_, state := probeSecretCollection(b)
	return state
}

// probeSecretCollection returns the collection it actually checked, so a
// subsequent read need not resolve a mutable default alias a second time.
func probeSecretCollection(b secretBus) (string, string) {
	owned, err := b.HasOwner(secretServiceBusName)
	if err != nil {
		return "", storeProbeFailed
	}
	if !owned {
		activatable, err := b.Activatable(secretServiceBusName)
		if err != nil {
			return "", storeProbeFailed
		}
		if !activatable {
			return "", storeUnavailable
		}
	}

	cols, err := b.Collections()
	if err != nil {
		return "", storeProbeFailed
	}

	target := secretServiceLoginPath
	if !slices.Contains(cols, secretServiceLoginPath) {
		alias, err := b.DefaultAlias()
		if err != nil {
			return "", storeProbeFailed
		}
		if alias == "" || alias == "/" {
			return "", storeUnavailable
		}
		target = alias
	}

	locked, err := b.CollectionLocked(target)
	if err != nil {
		return "", storeProbeFailed
	}
	if locked {
		return target, storeLocked
	}
	return target, storeAvailable
}
