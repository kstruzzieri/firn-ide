package runprofile

import (
	"bytes"
	"encoding/json"
	"fmt"
	"path/filepath"
)

// MoveResult distinguishes a rejected edit from a published copy whose
// source could not be removed. Only a complete move returns Valid.
type MoveResult struct {
	Validation ValidationResult `json:"validation"`
	Incomplete string           `json:"incomplete,omitempty"`
}

// MoveProfile holds both stores under the project lock. A process exit between
// the two atomic replacements leaves both definitions for manual recovery.
func (m *ProjectRunProfileManager) MoveProfile(original, edited RunProfile) (MoveResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	source, _, ok := m.unitAndOwnerForWorkspaceLocked(original.WorkspaceID)
	if !ok || original.WorkspaceID == "" || edited.WorkspaceID == "" ||
		original.ID != edited.ID || original.Type != edited.Type || original.Source != ProfileSourceUser ||
		!m.matchesSourceLocked(source, original) {
		return MoveResult{}, fmt.Errorf("cannot move %q. Reopen the saved profile and check its workspace and contents", original.Name)
	}
	dest, owner, validation := m.validateProfileLocked(edited, source)
	if !validation.Valid {
		return MoveResult{Validation: validation}, nil
	}
	if source != dest {
		// A pin shares its ID with a detected command. Moving the saved copy
		// would expose the original command under that same ID.
		if looksLikeDetectedID(original.ID) {
			return MoveResult{}, fmt.Errorf("cannot move %q while it uses a detected profile ID. Keep the pin here and create a new profile in %s", original.Name, owner.Name)
		}
		if err := source.store.checkUnchanged(); err != nil {
			return MoveResult{}, fmt.Errorf("cannot move %q from %s: %w", original.Name, original.WorkspaceName, err)
		}
		if original.WorkingDir == "" && edited.WorkingDir == "" && dest.relDir != "" {
			edited.WorkingDir = "." // preserve the implicit project root
		}
	}
	if err := dest.store.save(profileForOwner(edited, owner), dest.store.refuseIfChangedLocked); err != nil {
		return MoveResult{}, fmt.Errorf("cannot move %q to %s: %w", original.Name, owner.Name, err)
	}
	if source != dest {
		// We hold the project lock throughout. The store guard runs with
		// the source locked, after staging the deletion. Check both files
		// again here in case an external edit landed during either write.
		err := source.store.delete(original.ID, func() error {
			if err := dest.store.checkUnchanged(); err != nil {
				return err
			}
			return source.store.refuseIfChangedLocked()
		})
		if err != nil {
			// The publication may itself have changed or disappeared. Block
			// ID-only actions until Reload establishes what is still on disk.
			m.conflicts[original.ID] = true
			notice := fmt.Sprintf("Move of %q incomplete. Check %q in %s and %q in %s. Back up any copies, keep ID %q on only one version, then choose Reload.",
				edited.Name, original.Name, source.profilesPath(), edited.Name, dest.profilesPath(), original.ID)
			m.warnings = append(m.warnings, notice)
			return MoveResult{Incomplete: fmt.Sprintf("%s %v", notice, err)}, nil
		}
	}
	return MoveResult{Validation: validation}, nil
}

func (u *storeUnit) profilesPath() string {
	return filepath.Join(u.relDir, profilesFileName)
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

// A restart between writes has no in-memory move result. Derive the same
// protection from the files themselves, without guessing which copy is newer.
func (m *ProjectRunProfileManager) findConflictsLocked() {
	m.conflicts = make(map[string]bool)
	type entry struct {
		unit    *storeUnit
		profile RunProfile
	}
	seen := make(map[string]entry)
	for _, dir := range m.order {
		u := m.units[dir]
		for _, p := range u.store.GetAll() {
			if first, ok := seen[p.ID]; ok {
				m.recordConflictLocked(first.unit, first.profile, u, p)
			} else {
				seen[p.ID] = entry{u, p}
			}
		}
	}
}

func (m *ProjectRunProfileManager) recordConflictLocked(a *storeUnit, first RunProfile, b *storeUnit, second RunProfile) {
	m.conflicts[first.ID] = true
	m.warnings = append(m.warnings, fmt.Sprintf(
		"Conflicting profiles with ID %q are unavailable. Compare %q in %s and %q in %s. Back up both files, keep the ID on only the version you want, then choose Reload.",
		first.ID, first.Name, a.profilesPath(), second.Name, b.profilesPath()))
}
