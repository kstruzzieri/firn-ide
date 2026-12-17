// Package appstate persists machine-scoped application preferences that are
// not tied to any repository: today, the docked/undocked mode and last normal
// bounds of the Golem window (#271 spec §3.2) and of the terminal window (#606).
// It never stores transcripts, drafts, or consent.
package appstate

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"path/filepath"
	"strings"
	"sync"

	"firn/internal/filesystem"
)

const (
	ModeDocked   = "docked"
	ModeUndocked = "undocked"
	fileName     = "app.json"
	version      = 1
)

// ErrUnknownVersion reports a file written by a newer Firn. The caller must
// leave the file alone and run on defaults.
var ErrUnknownVersion = errors.New("appstate: unknown file version")

// Window is the persisted preference of one window. Bounds are Wails logical
// coordinates and may be negative on displays left of / above the primary.
type Window struct {
	Mode   string `json:"mode"`
	X      int    `json:"x"`
	Y      int    `json:"y"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}

// GolemWindow is the Golem window's preference.
type GolemWindow = Window

// HasBounds reports whether a normal frame was ever saved.
func (w Window) HasBounds() bool { return w.Width > 0 && w.Height > 0 }

// State is the complete persisted app state.
type State struct {
	GolemWindow    GolemWindow `json:"golemWindow"`
	TerminalWindow Window      `json:"terminalWindow"`
}

// StateFile is the on-disk JSON format with a version envelope.
type StateFile struct {
	Version int   `json:"version"`
	State   State `json:"state"`
}

// Default is the state a fresh install runs on.
func Default() State {
	return State{GolemWindow: GolemWindow{Mode: ModeDocked}, TerminalWindow: Window{Mode: ModeDocked}}
}

// normalize reads any mode but undocked as docked.
func (s *State) normalize() {
	for _, window := range []*Window{&s.GolemWindow, &s.TerminalWindow} {
		if window.Mode != ModeUndocked {
			window.Mode = ModeDocked
		}
	}
}

// Store reads and writes ~/.firn/app.json. Writes are serialized and atomic.
type Store struct {
	fs   filesystem.FileSystem
	dir  string
	path string

	mu sync.Mutex
	// writeBlocked is latched after an unreadable/unparseable/future-version
	// existing file, so this session never overwrites content it could not
	// faithfully read back.
	writeBlocked error
}

// NewStore creates a Store rooted at firnDir. An empty firnDir disables
// writes (no home directory) while Load still answers defaults.
func NewStore(fsys filesystem.FileSystem, firnDir string) *Store {
	s := &Store{fs: fsys, dir: firnDir}
	if strings.TrimSpace(firnDir) != "" {
		s.path = filepath.Join(firnDir, fileName)
	}
	return s
}

// Load returns the saved state, Default() when no file exists, and
// ErrUnknownVersion (file untouched) for a newer envelope. An invalid mode
// normalizes to docked; other fields are validated by the window code.
func (s *Store) Load() (State, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.loadLocked()
}

// loadLocked reads the complete file under s.mu and latches any read or
// decode failure for the session.
func (s *Store) loadLocked() (State, error) {
	if s.path == "" {
		return Default(), nil
	}
	data, err := s.fs.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return Default(), nil
		}
		s.writeBlocked = fmt.Errorf("reading app state: %w", err)
		return Default(), s.writeBlocked
	}
	// Zero bytes hold no preference to preserve: read as absent rather than
	// latching writes off for the session (same rule as the workspace store).
	if len(bytes.TrimSpace(data)) == 0 {
		return Default(), nil
	}
	// Read the version envelope first: a newer Firn's schema is reported as
	// newer, not as corrupt.
	var envelope struct {
		Version int `json:"version"`
	}
	if err := json.Unmarshal(data, &envelope); err != nil {
		s.writeBlocked = fmt.Errorf("parsing app state: %w", err)
		return Default(), s.writeBlocked
	}
	if err := checkVersion(envelope.Version); err != nil {
		s.writeBlocked = err
		return Default(), s.writeBlocked
	}
	var sf StateFile
	if err := json.Unmarshal(data, &sf); err != nil {
		s.writeBlocked = fmt.Errorf("parsing app state: %w", err)
		return Default(), s.writeBlocked
	}
	sf.State.normalize()
	return sf.State, nil
}

// Update changes part of the state and writes the whole of it atomically (temp
// file + rename) with 0600, tightening ~/.firn to 0700 the way the workspace
// store does. change runs under the store's lock.
//
// It reads the file first, so each window's code changes its own part and keeps
// the other's (#606), and a file it cannot read faithfully (unreadable,
// unparseable, or from a newer Firn) is left as it is (spec §3.2). Another Firn
// that saves between the read and the write is still overwritten.
func (s *Store) Update(change func(*State)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	var state State
	if s.writeBlocked == nil {
		state, _ = s.loadLocked() // latches writeBlocked on failure
	}
	if s.writeBlocked != nil {
		return fmt.Errorf("app state writes disabled to preserve existing file: %w", s.writeBlocked)
	}
	if s.path == "" {
		return fmt.Errorf("home directory unavailable: app state storage is disabled")
	}
	change(&state)
	state.normalize()
	if err := filesystem.EnsureDirPerm(s.fs, s.dir, 0o700); err != nil {
		return fmt.Errorf("creating state directory: %w", err)
	}
	data, err := json.MarshalIndent(StateFile{Version: version, State: state}, "", "  ")
	if err != nil {
		return fmt.Errorf("marshaling app state: %w", err)
	}
	if err := filesystem.WriteFileAtomic(s.fs, s.path, data, 0o600); err != nil {
		return fmt.Errorf("writing app state: %w", err)
	}
	return nil
}

// checkVersion classifies a file's version envelope. Versions start at 1, so
// a missing, zero or negative one is a corrupt or partial file — never proof
// of a newer Firn — and is reported as such; only a positive unknown version
// is ErrUnknownVersion. Both latch writes for the session.
func checkVersion(v int) error {
	switch {
	case v == version:
		return nil
	case v < 1:
		return fmt.Errorf("parsing app state: missing or invalid version %d", v)
	default:
		return fmt.Errorf("%w: %d", ErrUnknownVersion, v)
	}
}
