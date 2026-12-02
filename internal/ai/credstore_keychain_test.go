//go:build darwin && keychain_integration

package ai

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/zalando/go-keyring"
)

const (
	testKeychainService    = "io.github.kstruzzieri.go-llm.provider-api-key.test"
	keychainHelperEnvKey   = "FIRN_KEYCHAIN_HELPER_ACCOUNT"
	keychainHelperValuePfx = "KEYCHAIN_VALUE="
)

func cleanupKeychainAccount(t *testing.T, store CredentialStore, account string) {
	t.Helper()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := store.Delete(ctx, account); err != nil && !errors.Is(err, ErrCredentialNotFound) {
			t.Logf("cleanup store.Delete(%q): %v", account, err)
		}
		if err := keyring.Delete(testKeychainService, account); err != nil && !errors.Is(err, keyring.ErrNotFound) {
			t.Logf("cleanup keyring.Delete(%q): %v", account, err)
		}
	})
}

func uniqueTestAccount(t *testing.T, label string) string {
	t.Helper()
	return fmt.Sprintf("firn-test-%s-%d", label, time.Now().UnixNano())
}

func TestKeychainRoundTripAndCLIInterop(t *testing.T) {
	store := newKeychainCredentialStore(testKeychainService)

	acct := uniqueTestAccount(t, "roundtrip")
	cleanupKeychainAccount(t, store, acct)

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	const secret = "sk-firn-roundtrip-secret"
	if err := store.Set(ctx, acct, secret); err != nil {
		t.Fatalf("store.Set: %v", err)
	}

	got, err := store.Get(ctx, acct)
	if err != nil {
		t.Fatalf("store.Get: %v", err)
	}
	if got != secret {
		t.Fatalf("store.Get = %q, want %q", got, secret)
	}

	// Plain go-keyring Get exercises the exact read path used by the golem CLI.
	cliGot, err := keyring.Get(testKeychainService, acct)
	if err != nil {
		t.Fatalf("keyring.Get: %v", err)
	}
	if cliGot != secret {
		t.Fatalf("keyring.Get = %q, want %q", cliGot, secret)
	}

	if err := store.Delete(ctx, acct); err != nil {
		t.Fatalf("store.Delete: %v", err)
	}

	_, err = store.Get(ctx, acct)
	if !errors.Is(err, ErrCredentialNotFound) {
		t.Fatalf("store.Get after Delete = %v, want ErrCredentialNotFound", err)
	}
}

func TestKeychainMaxSizeKey(t *testing.T) {
	store := newKeychainCredentialStore(testKeychainService)

	// The longest real account: a full slug, "-", and 64 hex digits. go-keyring
	// passes service, account and secret on one security(1) command line, so
	// the size limit only holds if it holds with the longest account.
	acct := uniqueTestAccount(t, "maxsize")
	acct += strings.Repeat("x", maxCredentialSlugBytes+1+64-len(acct))
	cleanupKeychainAccount(t, store, acct)

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	secret := strings.Repeat("k", maxStoreKeyBytes)
	if err := store.Set(ctx, acct, secret); err != nil {
		t.Fatalf("store.Set(%d bytes): %v", len(secret), err)
	}

	got, err := store.Get(ctx, acct)
	if err != nil {
		t.Fatalf("store.Get: %v", err)
	}
	if got != secret {
		t.Fatalf("store.Get len=%d, want len=%d", len(got), len(secret))
	}

	cliGot, err := keyring.Get(testKeychainService, acct)
	if err != nil {
		t.Fatalf("keyring.Get: %v", err)
	}
	if cliGot != secret {
		t.Fatalf("keyring.Get len=%d, want len=%d", len(cliGot), len(secret))
	}
}

func TestKeychainMinimalEnvSubprocess(t *testing.T) {
	store := newKeychainCredentialStore(testKeychainService)

	acct := uniqueTestAccount(t, "minenv")
	cleanupKeychainAccount(t, store, acct)

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	const secret = "sk-firn-dock-launch-minimal-env"
	if err := store.Set(ctx, acct, secret); err != nil {
		t.Fatalf("store.Set: %v", err)
	}

	home := os.Getenv("HOME")
	if home == "" {
		t.Fatal("HOME is empty in test environment")
	}

	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestKeychainHelper$", "-test.v")
	// Simulate Dock/Finder launch environment (env -i HOME=$HOME).
	cmd.Env = []string{
		"HOME=" + home,
		keychainHelperEnvKey + "=" + acct,
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("minimal-env helper failed: %v\noutput:\n%s", err, string(out))
	}

	wantLine := keychainHelperValuePfx + secret
	found := false
	for _, line := range strings.Split(string(out), "\n") {
		if strings.TrimSpace(line) == wantLine {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("helper output missing %q:\n%s", wantLine, string(out))
	}
}

func TestKeychainHelper(t *testing.T) {
	acct := os.Getenv(keychainHelperEnvKey)
	if acct == "" {
		t.Skip("helper subprocess only")
	}

	store := newKeychainCredentialStore(testKeychainService)

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	got, err := store.Get(ctx, acct)
	if err != nil {
		t.Fatalf("helper store.Get(%q): %v", acct, err)
	}
	fmt.Printf("%s%s\n", keychainHelperValuePfx, got)
}
