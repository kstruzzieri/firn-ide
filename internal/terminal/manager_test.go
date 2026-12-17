package terminal

import (
	"slices"
	"sync"
	"testing"
	"time"
)

func TestManagerCreateUniqueIDs(t *testing.T) {
	requirePTY(t)
	mgr := NewManager()
	defer func() { _ = mgr.CloseAll() }()

	id1, err := mgr.Create("", 0, 0)
	if err != nil {
		t.Fatalf("Create() returned error: %v", err)
	}

	id2, err := mgr.Create("", 0, 0)
	if err != nil {
		t.Fatalf("Create() returned error: %v", err)
	}

	if id1 == id2 {
		t.Fatalf("expected unique IDs, got %s and %s", id1, id2)
	}
}

func TestManagerIDUniquenessAfterDeletion(t *testing.T) {
	requirePTY(t)
	mgr := NewManager()
	defer func() { _ = mgr.CloseAll() }()

	id1, err := mgr.Create("", 0, 0)
	if err != nil {
		t.Fatalf("Create() returned error: %v", err)
	}

	// Close the first session
	if err := mgr.Close(id1); err != nil {
		t.Fatalf("Close() returned error: %v", err)
	}

	// Create a new session — should NOT reuse id1
	id2, err := mgr.Create("", 0, 0)
	if err != nil {
		t.Fatalf("Create() returned error: %v", err)
	}

	if id1 == id2 {
		t.Fatalf("ID collision after deletion: both are %s", id1)
	}
}

func TestManagerCloseNotFound(t *testing.T) {
	mgr := NewManager()

	err := mgr.Close("nonexistent")
	if err == nil {
		t.Fatal("expected error for closing nonexistent session")
	}
}

func TestManagerWriteNotFound(t *testing.T) {
	mgr := NewManager()

	err := mgr.Write("nonexistent", []byte("hello"))
	if err == nil {
		t.Fatal("expected error for writing to nonexistent session")
	}
}

func TestManagerResizeNotFound(t *testing.T) {
	mgr := NewManager()

	err := mgr.Resize("nonexistent", 24, 80)
	if err == nil {
		t.Fatal("expected error for resizing nonexistent session")
	}
}

func TestManagerConcurrentAccess(t *testing.T) {
	mgr := NewManager()
	defer func() { _ = mgr.CloseAll() }()

	const n = 5
	var wg sync.WaitGroup
	ids := make(chan string, n)

	// Create sessions concurrently
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			id, err := mgr.Create("", 0, 0)
			if err != nil {
				// PTY allocation can fail under resource limits; skip
				t.Logf("Create() returned error (may be resource limit): %v", err)
				return
			}
			ids <- id
		}()
	}

	wg.Wait()
	close(ids)

	// Verify all successfully created IDs are unique
	seen := make(map[string]bool)
	for id := range ids {
		if seen[id] {
			t.Fatalf("duplicate ID: %s", id)
		}
		seen[id] = true
	}

	if len(seen) == 0 {
		t.Skip("no sessions created (PTY resource limit)")
	}
}

func TestManagerCloseAll(t *testing.T) {
	requirePTY(t)
	mgr := NewManager()

	_, err := mgr.Create("", 0, 0)
	if err != nil {
		t.Fatalf("Create() returned error: %v", err)
	}
	_, err = mgr.Create("", 0, 0)
	if err != nil {
		t.Fatalf("Create() returned error: %v", err)
	}

	if err := mgr.CloseAll(); err != nil {
		t.Fatalf("CloseAll() returned error: %v", err)
	}

	// Creating after CloseAll should still work
	id, err := mgr.Create("", 0, 0)
	if err != nil {
		t.Fatalf("Create() after CloseAll returned error: %v", err)
	}

	_, ok := mgr.Get(id)
	if !ok {
		t.Fatal("expected to find session after CloseAll + Create")
	}
}

// The undocked terminal window can be lost with its page (#606). Firn then
// brings back every terminal the manager has, also one whose shell has ended.
func TestManagerListsItsSessions(t *testing.T) {
	requirePTY(t)
	t.Setenv("SHELL", "/bin/sh")
	mgr := NewManager()
	defer func() { _ = mgr.CloseAll() }()

	var ids []string
	for range 11 { // so that an order by text would put term-10 before term-2
		id, err := mgr.Create("", 0, 0)
		if err != nil {
			t.Fatalf("Create() returned error: %v", err)
		}
		ids = append(ids, id)
	}
	ended, _ := mgr.Get(ids[1])
	if err := mgr.Write(ids[1], []byte("exit 3\n")); err != nil {
		t.Fatalf("Write() returned error: %v", err)
	}
	ended.Stream(func(string) {})
	if err := mgr.Close(ids[2]); err != nil {
		t.Fatalf("Close() returned error: %v", err)
	}

	var want []Info
	for i, id := range ids {
		switch i {
		case 1:
			want = append(want, Info{ID: id, Ended: true, Exit: Exit{Code: 3}})
		case 2: // closed
		default:
			want = append(want, Info{ID: id})
		}
	}
	if got := mgr.List(); !slices.Equal(got, want) {
		t.Fatalf("List() = %+v, want %+v", got, want)
	}
}

// A shell that is still starting when the window is lost has no tab yet
// anywhere, so a list without it would leave it running out of sight.
func TestManagerListWaitsForASessionBeingCreated(t *testing.T) {
	mgr := NewManager()
	mgr.creating.RLock() // what Create holds until the session has its ID
	listed := make(chan []Info)
	go func() { listed <- mgr.List() }()
	select {
	case got := <-listed:
		t.Fatalf("List() = %+v while a session was being created", got)
	case <-time.After(50 * time.Millisecond):
	}
	mgr.mu.Lock()
	mgr.sessions["term-1"] = &Session{}
	mgr.mu.Unlock()
	mgr.creating.RUnlock()
	if got := <-listed; len(got) != 1 || got[0].ID != "term-1" {
		t.Fatalf("List() = %+v, want the new session", got)
	}
}
