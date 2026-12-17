package terminal

import (
	"cmp"
	"errors"
	"fmt"
	"slices"
	"sync"
	"sync/atomic"
)

type Manager struct {
	mu       sync.RWMutex
	sessions map[string]*Session
	nextID   atomic.Uint64
	// creating is read-locked while a session is being created. Its shell runs
	// before the session is in the map, so List waits for it.
	creating sync.RWMutex
}

// Info is one session as List reports it. Exit is set once it has ended.
type Info struct {
	ID    string
	Ended bool
	Exit  Exit
}

func NewManager() *Manager {
	return &Manager{sessions: make(map[string]*Session)}
}

// Create creates a new terminal session starting in dir (empty inherits the
// app process working directory), rows by cols in size, and returns its ID. The
// session keeps its ID until Close, also after its shell has exited.
func (m *Manager) Create(dir string, rows, cols uint16) (string, error) {
	m.creating.RLock()
	defer m.creating.RUnlock()

	session, err := NewSession(dir, rows, cols)
	if err != nil {
		return "", err
	}

	id := m.nextID.Add(1)
	sessionID := fmt.Sprintf("term-%d", id)

	m.mu.Lock()
	m.sessions[sessionID] = session
	m.mu.Unlock()

	return sessionID, nil
}

// List returns every session that has not been closed, the oldest first, once
// any that is being created is among them.
func (m *Manager) List() []Info {
	m.creating.Lock()
	defer m.creating.Unlock()
	m.mu.RLock()
	defer m.mu.RUnlock()

	list := make([]Info, 0, len(m.sessions))
	for id, session := range m.sessions {
		info := Info{ID: id}
		if exit := session.exit.Load(); exit != nil {
			info.Ended, info.Exit = true, *exit
		}
		list = append(list, info)
	}
	// "term-10" comes after "term-2".
	slices.SortFunc(list, func(a, b Info) int {
		return cmp.Or(cmp.Compare(len(a.ID), len(b.ID)), cmp.Compare(a.ID, b.ID))
	})
	return list
}

// Get returns the session for the given ID, or false if not found.
func (m *Manager) Get(id string) (*Session, bool) {
	m.mu.RLock()
	val, ok := m.sessions[id]
	m.mu.RUnlock()
	return val, ok
}

// Write sends input data to the terminal with the given ID.
func (m *Manager) Write(id string, data []byte) error {
	session, ok := m.Get(id)
	if !ok {
		return fmt.Errorf("session not found: %s", id)
	}

	return session.Write(data)
}

// Resize updates the terminal dimensions for the given ID.
func (m *Manager) Resize(id string, rows uint16, cols uint16) error {
	session, ok := m.Get(id)
	if !ok {
		return fmt.Errorf("session not found: %s", id)
	}

	return session.Resize(rows, cols)
}

// Close terminates the terminal session and removes it from the manager.
func (m *Manager) Close(id string) error {
	m.mu.Lock()
	session, ok := m.sessions[id]
	if !ok {
		m.mu.Unlock()
		return fmt.Errorf("session not found: %s", id)
	}
	delete(m.sessions, id)
	m.mu.Unlock()

	return session.Close()
}

// CloseAll terminates all terminal sessions and returns any errors encountered.
func (m *Manager) CloseAll() error {
	m.mu.Lock()
	sessions := make(map[string]*Session, len(m.sessions))
	for k, v := range m.sessions {
		sessions[k] = v
	}
	m.sessions = make(map[string]*Session)
	m.mu.Unlock()

	var errs []error
	for id, session := range sessions {
		if err := session.Close(); err != nil {
			errs = append(errs, fmt.Errorf("closing session %s: %w", id, err))
		}
	}
	return errors.Join(errs...)
}
