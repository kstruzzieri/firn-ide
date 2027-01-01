package runprofile

import (
	"bytes"
	"encoding/json"
	"errors"
	"firn/internal/filesystem"
	"fmt"
	"io/fs"
	"path/filepath"
	"strings"
	"sync"
)

const profilesFileName = ".firn/run-profiles.json"

// profilesFileVersion is the current on-disk schema version. v2 adds workspace
// ownership fields and workspace-scoped detected IDs. v1 files are migrated on
// load (see migrateV1Profiles). v3 adds profileState; as of the recency-sidecar
// split, profileState carries adoption only — run recency lives in the sidecar.
const profilesFileVersion = 3

// recencyFileName / recencyFileVersion identify the run-recency sidecar. Run
// recency is volatile and written once per run, so it is kept out of
// run-profiles.json: stamping a run must not rewrite profile definitions.
const recencyFileName = ".firn/run-recency.json"
const recencyFileVersion = 1

// storeFileLimit bounds every read and write of either store file. Both come
// from the repository, so a read must not take whatever a file holds (#691).
const storeFileLimit int64 = 1 << 20

// Store manages persistent storage of run profiles. Durable config (profile
// definitions + adoption) lives in run-profiles.json; volatile run recency
// lives in the run-recency.json sidecar. In memory the two are merged into a
// single per-profile ProfileUIState map.
type Store struct {
	fs            filesystem.FileSystem
	workspaceRoot string
	mu            sync.RWMutex
	profiles      []RunProfile
	state         map[string]ProfileUIState
	scope         MigrationScope
	// Warnings collects non-fatal load issues (e.g. a v1->v2 migration that
	// could not be written back to a read-only directory). The migrated data is
	// still usable in memory; callers surface these rather than failing the load.
	Warnings []string
	// loadErr latches the last Load failure other than a missing file (#359).
	// A failed Load leaves the in-memory list empty, so writing it back would
	// erase every profile the unreadable file still holds; writeProfilesLocked
	// refuses while this is set. The next successful Load clears it.
	loadErr error
	// diskProfiles is run-profiles.json as this store last read or wrote it (nil
	// when absent). Every durable write re-reads the file and compares it with
	// this before replacing it, so a rewrite made outside Firn after Load (a
	// branch checkout, a merge, a hand edit) is never overwritten from memory
	// (#397).
	diskProfiles []byte
	// changedErr latches the refusal once a write finds the file differs from
	// diskProfiles. In-memory profiles are stale from then on, so every durable
	// write is refused until the next Load reads the file again and clears it.
	changedErr error
	// recencyErr latches a failed read or unsupported schema, including one
	// found just before a write. Only Load may clear the refusal.
	// recencyErrAfterLoad marks a refusal latched after Load, which Load's
	// Warnings snapshot could not have carried.
	recencyErr          error
	recencyErrAfterLoad bool
	// pathErrs latches, per store file (profilesFileName, recencyFileName), a
	// write refused because a folder on the way to the file, or the file itself,
	// is a link or not what it should be (#691). Load-time refusals stay in
	// loadErr and recencyErr; this one is found after Load, for example once a
	// branch checkout replaced a folder, and nothing else would show it. Writes
	// to that file stay refused until the next Load clears it.
	pathErrs map[string]error
}

// ErrProfilesFileChanged marks a durable write refused because
// run-profiles.json changed on disk after this store loaded it. The refusal
// latches, so the caller's snapshot gains a notice it must show (see
// ProjectRunProfileManager.Snapshot).
var ErrProfilesFileChanged = errors.New("changed on disk")

// ErrRecencyRefused marks a recency sidecar write refused because the sidecar
// could not be read or uses an unsupported schema. The refusal latches, so the
// caller's snapshot gains a notice it must show (see
// ProjectRunProfileManager.Snapshot).
var ErrRecencyRefused = errors.New("recency sidecar refused")

// errNewerProfilesVersion marks a profiles file written by a newer Firn, whose
// remedy differs from a corrupt file's: it is live data, not damage.
var errNewerProfilesVersion = errors.New("unsupported profiles file version")

var errNewerRecencyVersion = errors.New("unsupported recency sidecar version")
var errRecencyLock = errors.New("could not lock the folder for last-run times")

// SetScope assigns the owning-workspace identity used when migrating a legacy
// v1 file loaded by this store. Its WorkspaceRelDir also names the folders the
// store checks on the way to its files (containmentDirs): a store for a
// workspace below the opened folder that skips SetScope checks only .firn.
// Call before Load.
func (s *Store) SetScope(scope MigrationScope) {
	s.scope = scope
}

// NewStore creates a Store for the given workspace root directory.
func NewStore(fsys filesystem.FileSystem, workspaceRoot string) *Store {
	return &Store{
		fs:            fsys,
		workspaceRoot: workspaceRoot,
		profiles:      []RunProfile{},
		state:         map[string]ProfileUIState{},
	}
}

// Load reads profiles from disk. Returns empty list (not error) if file doesn't exist.
func (s *Store) Load() ([]RunProfile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.Warnings = nil
	s.loadErr = nil
	s.changedErr = nil
	s.pathErrs = nil

	path := filepath.Join(s.workspaceRoot, profilesFileName)
	data, err := s.readStoreFileLocked(profilesFileName)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, s.latchLoadErr(fmt.Errorf("reading profiles file %s: %w", path, err))
	}
	if err != nil {
		data = nil
	}
	// The baseline is what was read, before any migration below rewrites it.
	s.diskProfiles = data
	// A missing file, or one with zero bytes (a crash after the non-fsynced
	// rename, a touch), holds no profiles to preserve: treat both as absent, as
	// the workspace store does (#332). A recency sidecar may still exist on its
	// own (a run was recorded for a detected profile that was never saved).
	if err != nil || len(bytes.TrimSpace(data)) == 0 {
		s.profiles = []RunProfile{}
		s.state = map[string]ProfileUIState{}
		s.loadRecencyLocked()
		return s.profiles, nil
	}

	// Read the version before the full document: a newer Firn's schema must be
	// reported as newer, not as corrupt, or the remedy would say to remove it.
	var envelope struct {
		Version int `json:"version"`
	}
	if err := json.Unmarshal(data, &envelope); err != nil {
		return nil, s.latchLoadErr(fmt.Errorf("parsing profiles file %s: %w", path, err))
	}
	if envelope.Version > profilesFileVersion {
		return nil, s.latchLoadErr(fmt.Errorf("%w in %s: %d (expected 1-%d; written by a newer Firn)", errNewerProfilesVersion, path, envelope.Version, profilesFileVersion))
	}

	var pf ProfilesFile
	if err := json.Unmarshal(data, &pf); err != nil {
		return nil, s.latchLoadErr(fmt.Errorf("parsing profiles file %s: %w", path, err))
	}

	s.state = map[string]ProfileUIState{}
	switch pf.Version {
	case 1:
		migrated, changed := migrateV1Profiles(orEmptyProfiles(pf.Profiles), s.scope)
		s.profiles = migrated
		if changed {
			// Persist is best-effort: a successful migration must not be lost
			// just because the directory is read-only. Keep the migrated data
			// in memory and record a warning instead of failing the load.
			// A refusal because the file changed since the read above, or because
			// its path is no longer safe, is latched and reported from the latch
			// (ChangedOnDisk, PathRefusals), not repeated here.
			if err := s.persistProfiles(s.state, false, nil); err != nil && !errors.Is(err, ErrProfilesFileChanged) && !errors.Is(err, filesystem.ErrUnsafePath) {
				s.Warnings = append(s.Warnings, fmt.Sprintf("could not write migrated profiles to %s: %v", path, err))
			}
		}
	case 2:
		// v2 → v3: additive upgrade; profileState stays empty.
		s.profiles = orEmptyProfiles(pf.Profiles)
	case profilesFileVersion:
		s.profiles = orEmptyProfiles(pf.Profiles)
		if pf.ProfileState != nil {
			// Store takes ownership of the unmarshalled map (pf is function-local).
			s.state = pf.ProfileState
		}
	default:
		return nil, s.latchLoadErr(fmt.Errorf("unsupported profiles file version in %s: %d (expected 1-%d)", path, pf.Version, profilesFileVersion))
	}

	// Merge run recency from the sidecar (authoritative over any legacy recency
	// embedded in an older profiles file).
	s.loadRecencyLocked()

	return s.copyProfiles(), nil
}

// latchLoadErr records a Load failure so no durable write can replace the file
// this store could not read. Caller holds s.mu.
func (s *Store) latchLoadErr(err error) error {
	s.loadErr = err
	// The sidecar stays readable and writable while latched. Load it so
	// RecordRun merges into it instead of replacing it with one entry. With an
	// empty state the legacy-migration branch cannot write anything.
	s.state = map[string]ProfileUIState{}
	s.loadRecencyLocked()
	return err
}

// loadRemedy is the single source of the recovery wording shared by the write
// refusal and the load warning: a sentence-case clause naming the step that
// fixes the file and the Reload that makes Firn read it again.
func loadRemedy(err error) string {
	switch {
	case errors.Is(err, filesystem.ErrUnsafePath):
		return "Make the path named above a regular folder or file inside the workspace, not a link, then choose Reload in the Run Profiles panel"
	case errors.Is(err, errNewerRecencyVersion):
		return "Open the workspace with the newer Firn that wrote the sidecar, or restore a supported copy and choose Reload in the Run Profiles panel"
	case errors.Is(err, errNewerProfilesVersion):
		return "Remove the file and choose Reload in the Run Profiles panel, or open the workspace with the newer Firn that wrote it"
	case errors.Is(err, fs.ErrPermission):
		return "Restore read access to the file and its .firn directory, then choose Reload in the Run Profiles panel"
	case errors.Is(err, errRecencyLock):
		return "Check that the folder supports locking and choose Reload in the Run Profiles panel to retry"
	}
	return "Fix or remove the file, then choose Reload in the Run Profiles panel"
}

// containmentDirs returns the folders between the folder the user opened and the
// store files, outermost first: each folder of the workspace's path relative to
// the opened folder, then .firn. The opened folder itself is trusted as given,
// so opening a folder through a link keeps working, and one replaced by a link
// after it was opened is followed too (#733). Everything below it comes from the
// repository and may have been replaced by a link since detection, for example
// by a branch checkout.
func (s *Store) containmentDirs() []string {
	var parts []string
	if rel := s.scope.WorkspaceRelDir; rel != "" && rel != "." {
		parts = strings.Split(rel, "/")
	}
	dirs := make([]string, len(parts), len(parts)+1)
	dir := s.workspaceRoot
	for i := len(parts) - 1; i >= 0; i-- {
		dirs[i] = dir
		dir = filepath.Dir(dir)
	}
	return append(dirs, filepath.Join(s.workspaceRoot, ".firn"))
}

// checkDirsLocked returns .firn's metadata and refuses links (symlinks or
// Windows junctions) and files anywhere in containmentDirs. Lstat reports a
// missing folder as not existing, which readers treat as an absent store file.
// With create, a missing .firn is made, then checked again like the rest; the
// opened folder and the workspace folders in it are never recreated. Caller
// holds s.mu.
//
// ponytail: each folder is checked by path and then used by path, so a process
// that swaps one for a link in between still wins; repository content cannot.
func (s *Store) checkDirsLocked(create bool) (fs.FileInfo, error) {
	dirs := s.containmentDirs()
	var info fs.FileInfo
	var err error
	for i, dir := range dirs {
		info, err = filesystem.Lstat(s.fs, dir)
		if create && i == len(dirs)-1 && errors.Is(err, fs.ErrNotExist) {
			// MkdirAll would recreate a deleted opened folder along with .firn.
			// Stat, because the opened folder may be a link.
			if _, err := s.fs.Stat(s.workspaceRoot); err != nil {
				return nil, err
			}
			if err := s.fs.MkdirAll(dir, 0o755); err != nil {
				return nil, err
			}
			info, err = filesystem.Lstat(s.fs, dir)
		}
		if err != nil {
			return nil, err
		}
		if !info.IsDir() {
			return nil, fmt.Errorf("%w: %s is not a directory", filesystem.ErrPathTypeMismatch, dir)
		}
	}
	return info, nil
}

// readStoreFileLocked reads one store file without following a link at it or
// on the way to it, and without reading past storeFileLimit. On Windows a cloud
// placeholder file (OneDrive) reports as irregular and is refused, as it is for
// every other ReadFileBounded caller. Caller holds s.mu.
func (s *Store) readStoreFileLocked(relName string) ([]byte, error) {
	if _, err := s.checkDirsLocked(false); err != nil {
		return nil, err
	}
	data, _, err := filesystem.ReadFileBounded(s.fs, filepath.Join(s.workspaceRoot, relName), storeFileLimit)
	return data, err
}

// loadRefusal explains why writeProfilesLocked will not write: the file, the
// reason (the wrapped load error names both) and the remedy. Run profiles are
// reloaded in place by App.ReloadRunProfiles, which the Run Profiles panel's
// Reload action calls while the last load carried warnings, and on folder open
// by LoadRunProfiles, so that is the recovery step the message names.
func loadRefusal(err error) error {
	return fmt.Errorf("run profile changes are not saved, to preserve a profiles file that could not be loaded (%w); %s", err, loadRemedy(err))
}

type recencyRefusalError struct {
	err error
}

func (e recencyRefusalError) Error() string {
	return fmt.Sprintf("last-run times are not being recorded, to preserve a run-recency sidecar that could not be loaded (%v); %s", e.err, loadRemedy(e.err))
}

func (e recencyRefusalError) Unwrap() error { return e.err }

func (e recencyRefusalError) Is(target error) bool { return target == ErrRecencyRefused }

// recencyRefusal is the single source of the wording shared by the sidecar
// write refusal and the load warning the panel shows: what is not happening,
// why (the wrapped error names the file), and the remedy.
func recencyRefusal(err error) error {
	return recencyRefusalError{err: err}
}

// latchRecencyErr records a sidecar read or parse failure so no write replaces
// the sidecar this store could not read, and surfaces it as a load warning.
// Caller holds s.mu.
func (s *Store) latchRecencyErr(err error) {
	s.recencyErr = err
	s.Warnings = append(s.Warnings, recencyRefusal(err).Error())
}

// readRecencyLocked returns nil for a missing or empty sidecar (#332). Keep
// the original bytes for a final check immediately before the atomic rename.
func (s *Store) readRecencyLocked() (*RecencyFile, []byte, error) {
	path := filepath.Join(s.workspaceRoot, recencyFileName)
	data, err := s.readStoreFileLocked(recencyFileName)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, fmt.Errorf("reading recency sidecar %s: %w", path, err)
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return nil, data, nil
	}

	// A future schema may have a completely different type for recency.
	var header struct {
		Version int `json:"version"`
	}
	if err := json.Unmarshal(data, &header); err != nil {
		return nil, nil, fmt.Errorf("parsing recency sidecar %s: %w", path, err)
	}
	if header.Version > recencyFileVersion {
		return nil, nil, fmt.Errorf("%w in %s: %d (expected %d)", errNewerRecencyVersion, path, header.Version, recencyFileVersion)
	}
	if header.Version != recencyFileVersion {
		return nil, nil, fmt.Errorf("unsupported recency sidecar version in %s: %d (expected %d)", path, header.Version, recencyFileVersion)
	}
	var rf RecencyFile
	if err := json.Unmarshal(data, &rf); err != nil {
		return nil, nil, fmt.Errorf("parsing recency sidecar %s: %w", path, err)
	}
	return &rf, data, nil
}

// Lock the containing directory: the sidecar may not exist yet, and each
// atomic rename replaces its identity. Never create .firn just to load it.
func (s *Store) lockRecencyLocked(create bool) (func(), error) {
	info, err := s.checkDirsLocked(create)
	if err != nil {
		return nil, fmt.Errorf("preparing the folder for %s: %w", recencyFileName, err)
	}
	if info.Sys() == nil {
		// A virtual filesystem has no directory handle on the host.
		virtualRecencyMu.Lock()
		return virtualRecencyMu.Unlock, nil
	}
	dir := filepath.Join(s.workspaceRoot, ".firn")
	unlock, err := lockRecencyDir(dir)
	if err != nil {
		return nil, fmt.Errorf("%w (%s): %w", errRecencyLock, dir, err)
	}
	return unlock, nil
}

var virtualRecencyMu sync.Mutex

// Load and migration share the writer lock. Two concurrent opens must not
// both decide to migrate legacy v3 recency over a newly recorded run.
func (s *Store) loadRecencyLocked() {
	s.recencyErr = nil
	s.recencyErrAfterLoad = false
	unlock, err := s.lockRecencyLocked(false)
	if errors.Is(err, fs.ErrNotExist) {
		return
	}
	if err != nil {
		s.latchRecencyErr(err)
		return
	}
	defer unlock()
	rf, before, err := s.readRecencyLocked()
	if err != nil {
		s.latchRecencyErr(err)
		return
	}
	if rf != nil {
		s.state = stateWithRecency(s.state, rf)
	} else if hasRecency(s.state) {
		if err := s.writeRecencyLocked(s.state, before, true); err != nil && s.recencyErr == nil && !errors.Is(err, filesystem.ErrUnsafePath) {
			s.Warnings = append(s.Warnings, fmt.Sprintf("could not migrate recency to %s: %v", filepath.Join(s.workspaceRoot, recencyFileName), err))
		}
	}
}

// The sidecar is authoritative, including removals. Carrying forward every
// cached timestamp would undo another store's prune or completed move.
func stateWithRecency(state map[string]ProfileUIState, rf *RecencyFile) map[string]ProfileUIState {
	next := adoptionState(state)
	for id, ts := range rf.Recency {
		st := next[id]
		st.LastRunAt = ts
		next[id] = st
	}
	return next
}

// Save upserts a profile by ID and persists to disk.
func (s *Store) Save(profile RunProfile) error {
	return s.save(profile, false, nil)
}

func (s *Store) save(profile RunProfile, durable bool, beforeRename func() error) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	// Apply to a fresh slice so a persist failure can restore the prior in-memory
	// state — otherwise memory and disk diverge (and the emit-on-change path would
	// surface a profile that was never written).
	prev := s.profiles
	updated := make([]RunProfile, len(s.profiles))
	copy(updated, s.profiles)

	found := false
	for i, p := range updated {
		if p.ID == profile.ID {
			updated[i] = profile
			found = true
			break
		}
	}
	if !found {
		updated = append(updated, profile)
	}
	s.profiles = updated

	if err := s.persistProfiles(s.state, durable, beforeRename); err != nil {
		// ErrDurabilityUncertain means the rename already published the new
		// bytes; keep memory aligned with disk while surfacing the uncertainty.
		if !errors.Is(err, filesystem.ErrDurabilityUncertain) {
			s.profiles = prev
		}
		return err
	}
	return nil
}

// Delete removes a profile by ID and persists to disk.
func (s *Store) Delete(id string) error {
	return s.delete(id, false, nil)
}

func (s *Store) delete(id string, dropAdopted bool, beforeRename func() error) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	idx := -1
	for i, p := range s.profiles {
		if p.ID == id {
			idx = i
			break
		}
	}
	if idx == -1 {
		return fmt.Errorf("profile not found: %s", id)
	}

	// Remove into a fresh slice so a persist failure can restore the original
	// (the prior in-place splice mutated the backing array, corrupting any rollback).
	prev := s.profiles
	updated := make([]RunProfile, 0, len(s.profiles)-1)
	updated = append(updated, s.profiles[:idx]...)
	updated = append(updated, s.profiles[idx+1:]...)
	s.profiles = updated

	nextState := s.state
	if dropAdopted {
		if st, ok := s.state[id]; ok && st.Adopted {
			nextState = copyProfileState(s.state)
			st.Adopted = false
			if st.LastRunAt == 0 {
				delete(nextState, id)
			} else {
				nextState[id] = st
			}
		}
	}

	if err := s.persistProfiles(nextState, false, beforeRename); err != nil {
		s.profiles = prev
		return err
	}
	return nil
}

// GetAll returns a copy of all stored profiles.
func (s *Store) GetAll() []RunProfile {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.copyProfiles()
}

// Contains reports whether a saved profile with the given ID exists, without
// deep-copying the profile list (unlike GetAll).
func (s *Store) Contains(id string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for i := range s.profiles {
		if s.profiles[i].ID == id {
			return true
		}
	}
	return false
}

// Pin converts a detected profile to a user profile and persists it.
func (s *Store) Pin(profile RunProfile) error {
	profile.Source = ProfileSourceUser
	profile.DetectedFrom = ""
	return s.Save(profile)
}

// SetAdopted sets the per-workspace adoption flag for a profile ID and persists.
// Clearing adoption on an entry with no recency drops the entry to keep the map tidy.
func (s *Store) SetAdopted(id string, adopted bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := copyProfileState(s.state)
	st := next[id]
	st.Adopted = adopted
	if !st.Adopted && st.LastRunAt == 0 {
		delete(next, id)
	} else {
		next[id] = st
	}
	return s.persistProfiles(next, false, nil)
}

// lastRunAt returns the recorded last-run timestamp for id, or 0 if absent.
func (s *Store) lastRunAt(id string) int64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.state[id].LastRunAt
}

// clearRecency drops a profile's last-run timestamp from the sidecar when present.
func (s *Store) clearRecency(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	ts := s.state[id].LastRunAt
	if ts == 0 {
		return nil
	}
	// A newer run has not yet been transferred. Leave it for reconciliation.
	return s.removeRecencyLocked(map[string]int64{id: ts})
}

// RecordRun stamps the last-run timestamp (epoch millis) for a profile ID and
// persists it to the recency sidecar. The write is synchronous and tiny — it
// records one timestamp without rewriting profile definitions — and the
// in-memory value is rolled back if the write fails, so the caller (and its
// logs) observe the error.
func (s *Store) RecordRun(id string, ts int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.updateRecencyLocked(func(next map[string]ProfileUIState) bool {
		st := next[id]
		st.LastRunAt = max(st.LastRunAt, ts)
		next[id] = st
		return true
	})
}

// PruneState drops profileState entries whose ID is not in validIDs, except
// adopted entries — those survive so a workspace's working set is not lost when
// a detected profile temporarily disappears (e.g. a git branch switch). Pruned
// entries are recency-only (adopted entries are kept), so only the recency
// sidecar is rewritten, and only when something was actually removed.
func (s *Store) PruneState(validIDs map[string]bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.loadErr != nil || s.changedErr != nil || s.recencyErr != nil {
		// The saved IDs and adoption flags are unknown while the profiles file is
		// latched, so validIDs would wrongly drop every saved profile's recency.
		// The same holds once the file changed under a v1 migration during Load:
		// validIDs describe the file that was read, not the one on disk now.
		// While the sidecar is latched there is nothing safe to rewrite.
		return nil
	}
	stale := make(map[string]int64)
	for id, st := range s.state {
		if !validIDs[id] && !st.Adopted {
			stale[id] = st.LastRunAt
		}
	}
	if len(stale) == 0 {
		return nil
	}
	return s.removeRecencyLocked(stale)
}

// Only remove timestamps actually reviewed by this store. A concurrent run
// may belong to a newly saved profile or still need transfer to another store.
func (s *Store) removeRecencyLocked(stale map[string]int64) error {
	return s.updateRecencyLocked(func(next map[string]ProfileUIState) bool {
		changed := false
		for id, ts := range stale {
			st, ok := next[id]
			if !ok || st.LastRunAt != ts {
				continue
			}
			if st.Adopted {
				next[id] = ProfileUIState{Adopted: true}
			} else {
				delete(next, id)
			}
			changed = true
		}
		return changed
	})
}

// GetState returns a copy of the per-profile UI state map.
func (s *Store) GetState() map[string]ProfileUIState {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make(map[string]ProfileUIState, len(s.state))
	for k, v := range s.state {
		out[k] = v
	}
	return out
}

// persistProfiles writes run-profiles.json (definitions + adoption) for the
// given state and, on success, commits the state to memory. Used by the durable
// config writers (Save/Delete/Pin/SetAdopted).
func (s *Store) persistProfiles(state map[string]ProfileUIState, durable bool, beforeRename func() error) error {
	if err := s.writeProfilesLocked(state, durable, beforeRename); err != nil {
		if errors.Is(err, filesystem.ErrDurabilityUncertain) {
			s.state = state
		}
		return err
	}
	s.state = state
	return nil
}

// updateRecencyLocked serializes the entire read, edit and rename, including
// the first write. s.mu alone protects only one Store in one Firn process.
func (s *Store) updateRecencyLocked(edit func(map[string]ProfileUIState) bool) error {
	if s.recencyErr != nil {
		return recencyRefusal(s.recencyErr)
	}
	if err := s.pathErrs[recencyFileName]; err != nil {
		return err
	}
	unlock, err := s.lockRecencyLocked(true)
	if err != nil {
		if errors.Is(err, filesystem.ErrUnsafePath) {
			return s.refusePathLocked(recencyFileName, err)
		}
		return err
	}
	defer unlock()
	if err := s.checkWriteTargetLocked(recencyFileName); err != nil {
		return err
	}
	rf, before, err := s.readRecencyLocked()
	if err != nil {
		return s.refuseRecencyLocked(err, false)
	}
	var next map[string]ProfileUIState
	if rf == nil {
		// Includes legacy recency whose best-effort migration failed.
		next = copyProfileState(s.state)
	} else {
		next = stateWithRecency(s.state, rf)
	}
	changed := edit(next)
	// An older writer can also regress existing entries. Merge maxima only for
	// timestamps still present after the edit, never deletions — even when the
	// edit was a no-op, so memory does not regress to an older disk copy.
	for id, st := range next {
		if st.LastRunAt != 0 && s.state[id].LastRunAt > st.LastRunAt {
			st.LastRunAt = s.state[id].LastRunAt
			next[id] = st
		}
	}
	if changed {
		if err := s.writeRecencyLocked(next, before, false); err != nil {
			return err
		}
	}
	s.state = next
	return nil
}

func (s *Store) refuseRecencyLocked(err error, fromLoad bool) error {
	if errors.Is(err, filesystem.ErrUnsafePath) {
		return s.refusePathLocked(recencyFileName, err)
	}
	if fromLoad {
		s.latchRecencyErr(err)
	} else {
		s.recencyErr = err
		s.recencyErrAfterLoad = true
	}
	return recencyRefusal(err)
}

// writeProfilesLocked atomically writes profile definitions plus adoption flags
// to run-profiles.json. Recency is intentionally excluded — it lives in the
// sidecar — so this file changes only on user actions, not on every run. Caller
// holds s.mu.
func (s *Store) writeProfilesLocked(state map[string]ProfileUIState, durable bool, beforeRename func() error) error {
	if s.loadErr != nil {
		return loadRefusal(s.loadErr)
	}
	if err := s.refuseIfChangedLocked(); err != nil {
		return err
	}
	profiles := s.profiles
	if profiles == nil {
		profiles = []RunProfile{}
	}
	pf := ProfilesFile{
		Version:      profilesFileVersion,
		Profiles:     profiles,
		ProfileState: adoptionState(state),
	}
	data, err := json.MarshalIndent(pf, "", "  ")
	if err != nil {
		return fmt.Errorf("marshaling profiles: %w", err)
	}
	if err := s.atomicWriteLocked(profilesFileName, data, durable, beforeRename); err != nil {
		if errors.Is(err, filesystem.ErrDurabilityUncertain) {
			s.diskProfiles = data
		}
		return err
	}
	s.diskProfiles = data
	return nil
}

// sameProfilesFile reports whether the profiles file on disk now (nil when
// absent) is the one this store last read or wrote.
func sameProfilesFile(known, onDisk []byte) bool {
	return bytes.Equal(known, onDisk)
}

// checkUnchanged runs the same disk guard as a write without rewriting the file.
func (s *Store) checkUnchanged() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.refuseIfChangedLocked()
}

// refuseIfChangedLocked re-reads run-profiles.json and refuses the write when
// it is not the file this store last read or wrote (#397). A difference
// latches: memory is stale until a Load. An unsafe path latches too
// (refusePathLocked). Any other failed re-read refuses this write only, since
// nothing is known to have changed. Caller holds s.mu.
//
// ponytail: check-then-rename leaves a window of a few microseconds in which
// an external write can still be lost; closing it needs a lock every writer
// honours, which git and editors do not.
func (s *Store) refuseIfChangedLocked() error {
	if s.changedErr != nil {
		return s.changedErr
	}
	if err := s.pathErrs[profilesFileName]; err != nil {
		return err
	}
	path := filepath.Join(s.workspaceRoot, profilesFileName)
	onDisk, err := s.readStoreFileLocked(profilesFileName)
	if errors.Is(err, filesystem.ErrUnsafePath) {
		return s.refusePathLocked(profilesFileName, err)
	}
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		remedy := "Check the file, then try again"
		if errors.Is(err, fs.ErrPermission) {
			remedy = "Restore read access to the file and its .firn directory, then try again"
		}
		return fmt.Errorf("run profile changes are not saved, because the profiles file could not be re-read to confirm it is unchanged (reading profiles file %s: %w); %s", path, err, remedy)
	}
	if err != nil {
		onDisk = nil
	}
	if sameProfilesFile(s.diskProfiles, onDisk) {
		return nil
	}
	s.changedErr = fmt.Errorf("run profile changes are not saved, to preserve a profiles file that %w after Firn loaded it (%s); Choose Reload in the Run Profiles panel to read the file as it is now", ErrProfilesFileChanged, path)
	return s.changedErr
}

// ChangedOnDisk returns the latched refusal when a write found run-profiles.json
// changed on disk after Load, or nil.
func (s *Store) ChangedOnDisk() error {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.changedErr
}

// RecencyRefusal returns the latched refusal when a write after Load found the
// run-recency sidecar unreadable or unsupported, or nil. Load-time refusals are
// reported through Warnings.
func (s *Store) RecencyRefusal() error {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.recencyErr == nil || !s.recencyErrAfterLoad {
		return nil
	}
	return recencyRefusal(s.recencyErr)
}

// PathRefusals returns the latched write refusals for an unsafe path, profiles
// file first, or nil.
func (s *Store) PathRefusals() []error {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var out []error
	for _, name := range []string{profilesFileName, recencyFileName} {
		if err := s.pathErrs[name]; err != nil {
			out = append(out, err)
		}
	}
	return out
}

// pathRefusal is the single source of the wording for a write refused because
// the path to a store file is unsafe: what is not happening, why (the wrapped
// error names the path) and the remedy.
func pathRefusal(relName string, err error) error {
	if relName == recencyFileName {
		return fmt.Errorf("last-run times are not being recorded, because the path to the run-recency sidecar is unsafe (%w); %s", err, loadRemedy(err))
	}
	return fmt.Errorf("run profile changes are not saved, because the path to the profiles file is unsafe (%w); %s", err, loadRemedy(err))
}

// refusePathLocked latches the refusal for relName until the next Load and
// returns it. Caller holds s.mu.
func (s *Store) refusePathLocked(relName string, err error) error {
	if s.pathErrs == nil {
		s.pathErrs = map[string]error{}
	}
	s.pathErrs[relName] = pathRefusal(relName, err)
	return s.pathErrs[relName]
}

// Caller holds both s.mu and the workspace recency lock. An editor or older
// Firn may ignore that lock, so also check the bytes just before publication.
func (s *Store) writeRecencyLocked(state map[string]ProfileUIState, before []byte, fromLoad bool) error {
	rf := RecencyFile{
		Version: recencyFileVersion,
		Recency: recencyMap(state),
	}
	data, err := json.MarshalIndent(rf, "", "  ")
	if err != nil {
		return fmt.Errorf("marshaling recency: %w", err)
	}
	return s.atomicWriteLocked(recencyFileName, data, false, func() error {
		_, now, err := s.readRecencyLocked()
		if err != nil {
			return s.refuseRecencyLocked(err, fromLoad)
		}
		if !bytes.Equal(before, now) {
			return fmt.Errorf("%s changed while saving last-run times; try again", filepath.Join(s.workspaceRoot, recencyFileName))
		}
		return nil
	})
}

// durableStoreFS mirrors filesystem.durableFileSystem so moves can flush the
// destination even when the source and destination share a file.
type durableStoreFS interface {
	WriteFileSync(path string, data []byte, perm fs.FileMode) error
	SyncDir(path string) error
}

// syncedFS forwards WriteFileSync and SyncDir alongside the pre-rename guard.
type syncedFS struct {
	filesystem.FileSystem
	durable      durableStoreFS
	beforeRename func() error
}

func (f syncedFS) WriteFileSync(path string, data []byte, perm fs.FileMode) error {
	return f.durable.WriteFileSync(path, data, perm)
}

func (f syncedFS) SyncDir(path string) error {
	return f.durable.SyncDir(path)
}

func (f syncedFS) Rename(from, to string) error {
	if f.beforeRename != nil {
		if err := f.beforeRename(); err != nil {
			return err
		}
	}
	return f.FileSystem.Rename(from, to)
}

// unsyncedFS exposes only the FileSystem methods, so WriteFileAtomic writes
// without fsyncing the file or the .firn directory, as this store always has.
// A failed directory sync lands after the rename: the file would be written
// but the save reported as failed, and its baseline left stale.
// ponytail: no durability; a crash can leave an empty file, which Load treats
// as absent. Fsync here only with a sync failure that still counts as saved.
type unsyncedFS struct {
	filesystem.FileSystem
	beforeRename func() error
}

// Check after writing the temporary file, immediately before publication.
// WriteFileAtomic still owns temp cleanup and preserves refusal causes.
func (f unsyncedFS) Rename(from, to string) error {
	if f.beforeRename != nil {
		if err := f.beforeRename(); err != nil {
			return err
		}
	}
	return f.FileSystem.Rename(from, to)
}

// atomicWriteLocked writes data to <root>/<relName> via a sibling temp file and
// a rename, so a torn write can never corrupt the destination — important
// because the recency sidecar is written frequently. The temp name is random:
// .firn comes from the repository, so a file or link already at a fixed name
// would be written through.
//
// Every folder on the way must be a real directory and the destination absent
// or a regular file (#691); a refusal latches for that file until the next
// Load. A rename would replace a link at the destination rather than write
// through it, but the store refuses it anyway, so a repository's link is never
// silently swapped for a file. Caller holds s.mu.
func (s *Store) atomicWriteLocked(relName string, data []byte, durable bool, beforeRename func() error) error {
	if err := s.pathErrs[relName]; err != nil {
		return err
	}
	if int64(len(data)) > storeFileLimit {
		return fmt.Errorf("%s would be larger than %d MiB, the most Firn reads or writes", relName, storeFileLimit>>20)
	}
	if _, err := s.checkDirsLocked(true); err != nil {
		if errors.Is(err, filesystem.ErrUnsafePath) {
			return s.refusePathLocked(relName, err)
		}
		// A workspace folder that no longer exists, or a .firn that could not
		// be made; the wrapped error names the path.
		return fmt.Errorf("preparing the folder for %s: %w", relName, err)
	}
	if err := s.checkWriteTargetLocked(relName); err != nil {
		return err
	}
	dest := filepath.Join(s.workspaceRoot, relName)
	var target filesystem.FileSystem = unsyncedFS{s.fs, beforeRename}
	if durable {
		if d, ok := s.fs.(durableStoreFS); ok {
			// A failed sync leaves .firn visible, even across Reload. Its
			// existence cannot prove that the parent entry reached disk.
			if err := d.SyncDir(s.workspaceRoot); err != nil {
				return fmt.Errorf("syncing workspace before writing %s: %w", relName, err)
			}
			target = syncedFS{FileSystem: s.fs, durable: d, beforeRename: beforeRename}
		}
	}
	if err := filesystem.WriteFileAtomic(target, dest, data, fs.FileMode(0o644)); err != nil {
		return fmt.Errorf("writing %s: %w", relName, err)
	}
	return nil
}

func (s *Store) checkWriteTargetLocked(relName string) error {
	dest := filepath.Join(s.workspaceRoot, relName)
	info, err := filesystem.Lstat(s.fs, dest)
	switch {
	case errors.Is(err, fs.ErrNotExist):
	case err != nil:
		// Fail closed: a write must know what it would replace.
		return fmt.Errorf("checking %s before writing: %w", relName, err)
	case !info.Mode().IsRegular():
		return s.refusePathLocked(relName, fmt.Errorf("%w: %s is not a regular file", filesystem.ErrPathTypeMismatch, dest))
	}
	return nil
}

// adoptionState projects the durable adoption flags out of the combined UI
// state; recency is excluded (it lives in the sidecar).
func adoptionState(state map[string]ProfileUIState) map[string]ProfileUIState {
	out := map[string]ProfileUIState{}
	for id, st := range state {
		if st.Adopted {
			out[id] = ProfileUIState{Adopted: true}
		}
	}
	return out
}

// recencyMap projects last-run timestamps out of the combined UI state.
func recencyMap(state map[string]ProfileUIState) map[string]int64 {
	out := map[string]int64{}
	for id, st := range state {
		if st.LastRunAt != 0 {
			out[id] = st.LastRunAt
		}
	}
	return out
}

// hasRecency reports whether any entry carries a last-run timestamp.
func hasRecency(state map[string]ProfileUIState) bool {
	for _, st := range state {
		if st.LastRunAt != 0 {
			return true
		}
	}
	return false
}

// orEmptyProfiles returns a non-nil slice for a possibly-nil profile list.
func orEmptyProfiles(p []RunProfile) []RunProfile {
	if p == nil {
		return []RunProfile{}
	}
	return p
}

func copyProfileState(in map[string]ProfileUIState) map[string]ProfileUIState {
	out := make(map[string]ProfileUIState, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func (s *Store) copyProfiles() []RunProfile {
	out := make([]RunProfile, len(s.profiles))
	for i, p := range s.profiles {
		out[i] = deepCopyProfile(p)
	}
	return out
}

// deepCopyProfile returns a fully independent copy of a RunProfile,
// cloning all reference-type fields (maps, slices).
func deepCopyProfile(p RunProfile) RunProfile {
	if p.Env != nil {
		env := make(map[string]string, len(p.Env))
		for k, v := range p.Env {
			env[k] = v
		}
		p.Env = env
	}
	if p.EnvVariants != nil {
		variants := make(EnvVariants, len(p.EnvVariants))
		copy(variants, p.EnvVariants)
		p.EnvVariants = variants
	}
	if p.Tags != nil {
		tags := make([]ProfileTag, len(p.Tags))
		copy(tags, p.Tags)
		p.Tags = tags
	}
	if p.Steps != nil {
		steps := make([]string, len(p.Steps))
		copy(steps, p.Steps)
		p.Steps = steps
	}
	return p
}
