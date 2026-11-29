package ai

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestKeyringStoreSlotFailsFastWhileBusy(t *testing.T) {
	release := make(chan struct{})
	started := make(chan struct{}, 1)
	var calls atomic.Int32

	store := newKeyringStore(
		storeBackendKeychain,
		func(account string) (string, error) {
			if calls.Add(1) == 1 {
				started <- struct{}{}
				<-release
			}
			return "secret-" + account, nil
		},
		func(account, secret string) error { return nil },
		func(account string) error { return nil },
		func(err error) error { return err },
		func(context.Context) string { return storeAvailable },
	)

	ctx1, cancel1 := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel1()
	_, err := store.Get(ctx1, "acct-1")
	if !errors.Is(err, ErrCredentialStoreTimeout) {
		t.Fatalf("first Get error = %v, want ErrCredentialStoreTimeout", err)
	}
	<-started

	// Second Get while slot is still occupied must fail fast with ErrCredentialStoreLocked.
	start := time.Now()
	_, err = store.Get(context.Background(), "acct-2")
	elapsed := time.Since(start)
	if !errors.Is(err, ErrCredentialStoreLocked) {
		t.Fatalf("second Get error = %v, want ErrCredentialStoreLocked", err)
	}
	if elapsed > 50*time.Millisecond {
		t.Fatalf("second Get took %v, expected fail-fast", elapsed)
	}

	// Release the first goroutine; wait briefly for slot release, then third Get succeeds.
	close(release)
	deadline := time.Now().Add(time.Second)
	for {
		val, err := store.Get(context.Background(), "acct-3")
		if err == nil {
			if val != "secret-acct-3" {
				t.Fatalf("third Get = %q, want %q", val, "secret-acct-3")
			}
			break
		}
		if !errors.Is(err, ErrCredentialStoreLocked) || time.Now().After(deadline) {
			t.Fatalf("third Get error = %v", err)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestKeyringStoreCancelReturnsTimeout(t *testing.T) {
	release := make(chan struct{})
	started := make(chan struct{}, 1)
	var calls atomic.Int32

	store := newKeyringStore(
		storeBackendKeychain,
		func(account string) (string, error) {
			if calls.Add(1) == 1 {
				started <- struct{}{}
				<-release
			}
			return "ok", nil
		},
		func(account, secret string) error { return nil },
		func(account string) error { return nil },
		func(err error) error { return err },
		func(context.Context) string { return storeAvailable },
	)

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		<-started
		cancel()
	}()

	_, err := store.Get(ctx, "acct")
	if !errors.Is(err, ErrCredentialStoreTimeout) {
		t.Fatalf("cancelled Get error = %v, want ErrCredentialStoreTimeout", err)
	}

	// Releasing the abandoned goroutine must free the slot for a subsequent call.
	close(release)
	deadline := time.Now().Add(time.Second)
	for {
		val, err := store.Get(context.Background(), "acct")
		if err == nil {
			if val != "ok" {
				t.Fatalf("subsequent Get = %q, want %q", val, "ok")
			}
			break
		}
		if !errors.Is(err, ErrCredentialStoreLocked) || time.Now().After(deadline) {
			t.Fatalf("subsequent Get error = %v", err)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestKeyringStoreRefusesOversizeSet(t *testing.T) {
	var setCalled atomic.Bool
	store := newKeyringStore(
		storeBackendKeychain,
		func(account string) (string, error) { return "", nil },
		func(account, secret string) error {
			setCalled.Store(true)
			return nil
		},
		func(account string) error { return nil },
		func(err error) error { return err },
		func(context.Context) string { return storeAvailable },
	)

	err := store.Set(context.Background(), "acct", strings.Repeat("k", maxStoreKeyBytes+1))
	if err == nil {
		t.Fatal("Set with 2561 bytes succeeded, want error")
	}
	if setCalled.Load() {
		t.Fatal("underlying set func was called for oversize secret")
	}
}
