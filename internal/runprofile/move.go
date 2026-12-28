package runprofile

import (
	"bytes"
	"encoding/json"
	"errors"
	"firn/internal/filesystem"
	"fmt"
	"path/filepath"
	"sort"
)

// MoveResult distinguishes a rejected edit from a published copy whose
// source could not be removed. Only a complete move returns Valid.
type MoveResult struct {
	Validation ValidationResult `json:"validation"`
	Incomplete string           `json:"incomplete,omitempty"`
}

// MoveProfile holds both stores under the project lock. Every move flushes the
// destination file and directory on filesystems that support WriteFileSync
// and SyncDir, even when the original is replaced in the same file. A separate
// source is removed only after publication. On Windows, SyncDir is a platform
// no-op after FlushFileBuffers + MoveFileEx; on macOS, SyncDir uses fsync
// rather than F_FULLFSYNC; non-durable filesystems fall back to atomic rename.
// Any process interruption or cleanup failure leaves recoverable copies for
// manual review.
func (m *ProjectRunProfileManager) MoveProfile(original, edited RunProfile) (MoveResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	source := m.savedUnitForProfileIDLocked(original.ID)
	if source == nil || original.WorkspaceID == "" || edited.WorkspaceID == "" ||
		original.ID != edited.ID || original.Type != edited.Type || original.Source != ProfileSourceUser ||
		!m.matchesSourceLocked(source, original) {
		return MoveResult{}, fmt.Errorf("cannot move %q. Reopen the saved profile and check its workspace and contents", original.Name)
	}
	dest, owner, validation := m.validateProfileLocked(edited, source)
	if !validation.Valid {
		return MoveResult{Validation: validation}, nil
	}
	sourceName := source.ownerName
	if srcOwner, ok := m.ownerDefs[original.WorkspaceID]; ok && srcOwner.RelDir == source.relDir && srcOwner.Name != "" {
		sourceName = srcOwner.Name
	}
	if source != dest {
		// A pin shares its ID with a detected command. Moving the saved copy
		// would expose the original command under that same ID.
		if looksLikeDetectedID(original.ID) {
			return MoveResult{}, fmt.Errorf("cannot move %q while it uses a detected profile ID. Keep the pin here and create a new profile in %s", original.Name, owner.Name)
		}
		if err := source.store.checkUnchanged(); err != nil {
			return MoveResult{}, fmt.Errorf("cannot move %q from %s: %w", original.Name, sourceName, err)
		}
	}
	// As on a normal save, a blank working directory follows the selected
	// workspace. An explicit "." continues to mean the project root.
	if err := dest.store.save(profileForOwner(edited, owner), true, dest.store.refuseIfChangedLocked); err != nil {
		if errors.Is(err, filesystem.ErrDurabilityUncertain) {
			return m.recordIncompleteMoveLocked(original, edited, source, dest, err), nil
		}
		return MoveResult{}, fmt.Errorf("cannot move %q to %s: %w", original.Name, owner.Name, err)
	}
	if source != dest {
		// We hold the project lock throughout. The store guard runs with
		// the source locked, after staging the deletion. Check both files
		// again here in case an external edit landed during either write.
		err := source.store.delete(original.ID, true, func() error {
			if err := dest.store.checkUnchanged(); err != nil {
				return err
			}
			return source.store.refuseIfChangedLocked()
		})
		if err != nil {
			return m.recordIncompleteMoveLocked(original, edited, source, dest, err), nil
		}
		// Carry last-run recency to the new store before clearing the old one.
		// If the destination sidecar write fails, keep the source timestamp so
		// neither store loses it silently and surface a warning in the snapshot.
		if ts := source.store.lastRunAt(original.ID); ts > 0 {
			if err := dest.store.RecordRun(original.ID, ts); err != nil {
				m.warnings = append(m.warnings, fmt.Sprintf(
					"Moved %q to %s, but could not carry its last-run time to %s: %v",
					edited.Name, owner.Name, filepath.Join(dest.relDir, recencyFileName), err))
			} else if err := source.store.clearRecency(original.ID); err != nil {
				m.warnings = append(m.warnings, fmt.Sprintf(
					"Moved %q to %s, but could not clear its previous last-run time from %s: %v",
					edited.Name, owner.Name, filepath.Join(source.relDir, recencyFileName), err))
			}
		}
	}
	return MoveResult{Validation: validation}, nil
}

func (m *ProjectRunProfileManager) recordIncompleteMoveLocked(original, edited RunProfile, source, dest *storeUnit, err error) MoveResult {
	// The publication may itself have changed, failed to sync, or disappeared.
	// Block ID-only actions until Reload establishes what is still on disk.
	if m.moveConflicts == nil {
		m.moveConflicts = make(map[string]bool)
	}
	m.moveConflicts[original.ID] = true
	m.recomputeConflictsLocked()
	var notice string
	if source == dest {
		notice = fmt.Sprintf("Firn wrote %q to %s but could not sync the folder. Back up the file, then choose Reload to check the saved profile.",
			edited.Name, dest.profilesPath())
	} else {
		notice = fmt.Sprintf("Move of %q incomplete. Check %q in %s and %q in %s. Back up any copies, keep ID %q on only one version, then choose Reload.",
			edited.Name, original.Name, source.profilesPath(), edited.Name, dest.profilesPath(), original.ID)
	}
	m.warnings = append(m.warnings, notice)
	return MoveResult{Incomplete: fmt.Sprintf("%s %v", notice, err)}
}

func (u *storeUnit) profilesPath() string {
	return filepath.Join(u.relDir, profilesFileName)
}

func (m *ProjectRunProfileManager) savedUnitForProfileIDLocked(id string) *storeUnit {
	if id == "" || m.conflicts[id] {
		return nil
	}
	for _, relDir := range m.order {
		u := m.units[relDir]
		if u != nil && u.store.Contains(id) {
			return u
		}
	}
	return nil
}

// Compare the form's original to the current wire representation. Empty
// optional slices and maps are omitted when the form is hydrated.
func (m *ProjectRunProfileManager) matchesSourceLocked(u *storeUnit, original RunProfile) bool {
	for _, saved := range u.store.GetAll() {
		if saved.ID == original.ID {
			current, err := json.Marshal(m.normalizeOwner(saved, u))
			if err != nil {
				return false
			}
			expected, err := json.Marshal(original)
			return err == nil && bytes.Equal(current, expected)
		}
	}
	return false
}

// Derive conflict protection from saved stores, cross-workspace detected IDs,
// active incomplete moves, and any prior conflicts that could not be verified
// because a store file failed to load.
func (m *ProjectRunProfileManager) recomputeConflictsLocked() {
	m.conflicts = make(map[string]bool, len(m.moveConflicts)+len(m.unreconciledConflicts))
	m.conflictWarnings = nil
	for id := range m.moveConflicts {
		m.conflicts[id] = true
	}

	type entry struct {
		unit    *storeUnit
		profile RunProfile
	}
	seenSaved := make(map[string]entry)
	for _, dir := range m.order {
		u := m.units[dir]
		if u == nil {
			continue
		}
		for _, p := range u.store.GetAll() {
			if first, ok := seenSaved[p.ID]; ok {
				m.conflicts[p.ID] = true
				if !m.moveConflicts[p.ID] {
					m.recordSavedConflictLocked(first.unit, first.profile, u, p)
				}
			} else {
				seenSaved[p.ID] = entry{u, p}
			}
		}
	}

	// Catch a saved profile whose ID collides with a detected command in a
	// different store unit (same-unit shadowing is intentional pinning).
	for _, dir := range m.order {
		u := m.units[dir]
		if u == nil {
			continue
		}
		for _, d := range u.detected {
			if first, ok := seenSaved[d.ID]; ok && first.unit != u {
				m.conflicts[d.ID] = true
				if !m.moveConflicts[d.ID] {
					m.conflictWarnings = append(m.conflictWarnings, fmt.Sprintf(
						"Conflicting profiles with ID %q are unavailable. %q in %s shares its ID with detected command %q in workspace %q. Back up %s, remove or rename the saved ID, then choose Reload.",
						d.ID, first.profile.Name, first.unit.profilesPath(), d.Name, u.ownerName, first.unit.profilesPath()))
				}
			}
		}
	}

	if len(m.unreconciledConflicts) > 0 {
		ids := make([]string, 0, len(m.unreconciledConflicts))
		for id := range m.unreconciledConflicts {
			if !m.conflicts[id] {
				ids = append(ids, id)
			}
		}
		sort.Strings(ids)
		for _, id := range ids {
			m.conflicts[id] = true
			m.conflictWarnings = append(m.conflictWarnings, fmt.Sprintf(
				"Conflicting profile ID %q remains unavailable while a workspace profiles file cannot be loaded. Fix or remove the unreadable file, keep the ID on only one version, then choose Reload.",
				id))
		}
	}
}

func (m *ProjectRunProfileManager) recordSavedConflictLocked(a *storeUnit, first RunProfile, b *storeUnit, second RunProfile) {
	if a == b {
		m.conflictWarnings = append(m.conflictWarnings, fmt.Sprintf(
			"Conflicting profiles with ID %q are unavailable. Compare %q and %q in %s. Back up the file, keep the ID on only the version you want, then choose Reload.",
			first.ID, first.Name, second.Name, a.profilesPath()))
		return
	}
	m.conflictWarnings = append(m.conflictWarnings, fmt.Sprintf(
		"Conflicting profiles with ID %q are unavailable. Compare %q in %s and %q in %s. Back up both files, keep the ID on only the version you want, then choose Reload.",
		first.ID, first.Name, a.profilesPath(), second.Name, b.profilesPath()))
}
