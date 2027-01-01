package runprofile

import (
	"errors"
	"firn/internal/filesystem"
	"firn/internal/workspace"
	"fmt"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
)

// storeUnit is one detection-target root (a workspace's relDir) with its own
// saved-profile store, detector, and last detection snapshot.
type storeUnit struct {
	relDir    string
	ownerID   string
	ownerName string
	store     *Store
	detector  *Detector
	detected  []RunProfile
}

// ProjectRunProfileManager is the repo-scoped coordinator: it detects run
// profiles across every workspace at load, stamps ownership, scopes detected
// IDs, routes persistence to the owning workspace's store, and presents one
// combined repo-wide profile list. It is the app-facing contract (replacing the
// single-workspace Manager).
type ProjectRunProfileManager struct {
	repoRoot string
	fs       filesystem.FileSystem

	mu                    sync.RWMutex
	units                 map[string]*storeUnit             // keyed by relDir
	order                 []string                          // relDirs in display order
	defs                  []workspace.WorkspaceDef          // the last Load's workspaces, in detection order
	rootID                string                            // the typed root's ID since the first Load that found one; "" before
	ownerRelDir           map[string]string                 // workspaceId -> relDir
	ownerDefs             map[string]workspace.WorkspaceDef // workspaceId -> def
	conflicts             map[string]bool                   // conflicting IDs have no safe ID-only action until resolved
	moveConflicts         map[string]bool                   // IDs blocked by an incomplete move until Load
	unreconciledConflicts map[string]bool                   // previously conflicted IDs kept blocked while a store failed to Load
	conflictWarnings      []string                          // live conflict notices derived from saved/detected/unreconciled state
	warnings              []string                          // non-fatal store issues from the last Load; detector issues are read live (panelWarningsLocked, warningsLocked)
}

// NewProjectManager creates a coordinator rooted at the opened repo.
func NewProjectManager(fsys filesystem.FileSystem, repoRoot string) *ProjectRunProfileManager {
	return &ProjectRunProfileManager{
		repoRoot:    repoRoot,
		fs:          fsys,
		units:       map[string]*storeUnit{},
		ownerRelDir: map[string]string{},
		ownerDefs:   map[string]workspace.WorkspaceDef{},
	}
}

// Load detects workspaces, then builds one unit per detection target.
//
// The whole working set is built into local maps first and swapped into place
// under the lock only after the build completes, so a failure mid-build can
// never leave the coordinator in a half-populated state. A single workspace
// whose saved-profile store cannot be read (corrupt JSON, unreadable file)
// degrades to a warning — its detected profiles still surface and the rest of
// the repo is unaffected. Only a failure to enumerate the repo's workspaces is
// fatal, since without that there is nothing to load.
func (m *ProjectRunProfileManager) Load() error {
	defs, err := workspace.DetectWorkspaces(m.fs, m.repoRoot)
	if err != nil {
		return fmt.Errorf("detect workspaces: %w", err)
	}

	units := map[string]*storeUnit{}
	var order []string
	ownerRelDir := map[string]string{}
	ownerDefs := map[string]workspace.WorkspaceDef{}
	var warnings []string
	hasLoadErr := false

	// Repo-root owner: the typed root-marker def if present, else project.
	rootOwner := workspace.WorkspaceDef{ID: "project", Name: "Project", RelDir: ""}
	// "root:<type>" carries the type the folder had when it was opened. Profile
	// IDs, live runs, open forms and chats hold the ID, so it stays the same
	// until the folder is opened again, whatever type a later Load finds.
	m.mu.RLock()
	rootID := m.rootID
	m.mu.RUnlock()
	for i := range defs {
		if defs[i].RelDir == "" && workspace.IsRootID(defs[i].ID) {
			if rootID == "" {
				rootID = defs[i].ID
			}
			defs[i].ID = rootID
			rootOwner = defs[i]
			break
		}
	}

	for _, d := range defs {
		ownerRelDir[d.ID] = d.RelDir
		ownerDefs[d.ID] = d
	}

	// Distinct detection targets (relDirs) and the owner def for each.
	targetOwner := map[string]workspace.WorkspaceDef{"": rootOwner}
	for _, d := range defs {
		if d.RelDir == "" {
			continue
		}
		if _, ok := targetOwner[d.RelDir]; !ok {
			targetOwner[d.RelDir] = d
		}
	}

	validByDir := make(map[string]map[string]bool, len(targetOwner))
	savedOwners := make(map[string]*storeUnit)

	for relDir, owner := range targetOwner {
		root := m.repoRoot
		if relDir != "" {
			root = filepath.Join(m.repoRoot, relDir)
		}
		scope := MigrationScope{
			WorkspaceID:     owner.ID,
			WorkspaceName:   owner.Name,
			WorkspaceRelDir: relDir,
		}

		store := NewStore(m.fs, root)
		store.SetScope(scope)
		saved, err := store.Load()
		if err != nil {
			// Degrade, don't fail the whole repo: keep the unit so its detected
			// profiles still surface, and record why its saved profiles are gone.
			hasLoadErr = true
			warnings = append(warnings, fmt.Sprintf("workspace %q: saved run profiles could not be loaded and changes to them will not be saved (%v); %s", owner.Name, err, loadRemedy(err)))
		}
		warnings = append(warnings, store.Warnings...)

		det := NewDetector(m.fs, root)
		det.SetScope(scope)
		det.openedRoot = m.repoRoot
		detected := det.DetectAll()

		u := &storeUnit{
			relDir:    relDir,
			ownerID:   owner.ID,
			ownerName: owner.Name,
			store:     store,
			detector:  det,
			detected:  detected,
		}
		units[relDir] = u
		order = append(order, relDir)
		valid := make(map[string]bool, len(saved)+len(detected))
		for _, p := range saved {
			valid[p.ID] = true
			if _, exists := savedOwners[p.ID]; exists {
				savedOwners[p.ID] = nil // ambiguous until the user resolves the copies
			} else {
				savedOwners[p.ID] = u
			}
		}
		for _, p := range detected {
			valid[p.ID] = true
		}
		validByDir[relDir] = valid
	}

	// Repo root first, then subdir relDirs ascending — deterministic regardless
	// of map iteration order above.
	sort.SliceStable(order, func(i, j int) bool {
		if order[i] == "" {
			return true
		}
		if order[j] == "" {
			return false
		}
		return order[i] < order[j]
	})

	// An unreadable store may own a timestamp left behind in another unit.
	// Wait for a complete view before transferring or pruning those times.
	if !hasLoadErr {
		for _, dir := range order {
			warnings = append(warnings, units[dir].reconcileRecency(validByDir[dir], savedOwners)...)
		}
	}

	m.mu.Lock()
	prevConflicts := m.conflicts
	m.units = units
	m.order = order
	m.ownerRelDir = ownerRelDir
	m.ownerDefs = ownerDefs
	m.defs = defs
	m.rootID = rootID
	m.warnings = warnings
	m.moveConflicts = make(map[string]bool)
	m.unreconciledConflicts = nil
	if hasLoadErr && len(prevConflicts) > 0 {
		// Keep every previously conflicted ID blocked across consecutive
		// incomplete loads until every store reads cleanly.
		m.unreconciledConflicts = make(map[string]bool, len(prevConflicts))
		for id := range prevConflicts {
			m.unreconciledConflicts[id] = true
		}
	}
	m.recomputeConflictsLocked()
	m.mu.Unlock()
	return nil
}

// A completed move clears adoption in the source. An adopted entry belongs to
// its own workspace, and detected IDs cannot move between files.
func canTransferRecency(id string, st ProfileUIState) bool {
	return st.LastRunAt > 0 && !st.Adopted && !looksLikeDetectedID(id)
}

// reconcileRecency retries a failed move transfer before pruning the old store.
// A round trip can leave an older, nonzero timestamp in the current owner.
func (u *storeUnit) reconcileRecency(valid map[string]bool, savedOwners map[string]*storeUnit) []string {
	var warnings []string
	for id, st := range u.store.GetState() {
		if valid[id] || !canTransferRecency(id, st) {
			continue
		}
		owner, saved := savedOwners[id]
		if !saved {
			continue
		}
		if owner == nil {
			valid[id] = true
			continue
		}
		if st.LastRunAt <= owner.store.lastRunAt(id) {
			continue
		}
		if err := owner.store.RecordRun(id, st.LastRunAt); err != nil {
			valid[id] = true
			warnings = append(warnings, fmt.Sprintf("Could not transfer the last-run time for %q to %s. Choose Reload to retry. %v",
				id, filepath.Join(owner.relDir, recencyFileName), err))
		}
	}
	// Unsafe paths and latched recency refusals are reported from the store.
	if err := u.store.PruneState(valid); err != nil && !errors.Is(err, filesystem.ErrUnsafePath) && !errors.Is(err, ErrRecencyRefused) {
		warnings = append(warnings, fmt.Sprintf("workspace %q: could not prune stale profile state: %v", u.ownerName, err))
	}
	return warnings
}

// Workspaces returns the last load's definitions without rebuilding all profiles.
func (m *ProjectRunProfileManager) Workspaces() []workspace.WorkspaceDef {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return slices.Clone(m.defs)
}

// Warnings returns the non-fatal issues currently known, for the log: everything
// the panel shows (panelWarningsLocked), then each workspace detector's other
// warnings from its latest detection. The combined profile list is otherwise
// complete and usable.
func (m *ProjectRunProfileManager) Warnings() []string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.warningsLocked()
}

// panelWarningsLocked returns a fresh, never-nil slice: the store warnings, then
// each manifest a unit's latest detection found but did not read, in display
// order. Those are read live because HandleFileChange and ReDetect
// re-run detection (which resets them) without a Load, so fixing the file clears
// its notice. The caller holds m.mu (read or write).
func (m *ProjectRunProfileManager) panelWarningsLocked() []string {
	out := m.storeWarningsLocked()
	for _, relDir := range m.order {
		if u := m.units[relDir]; u != nil {
			for _, failure := range u.detector.readFailures {
				out = append(out, fmt.Sprintf("workspace %q: %s", u.ownerName, failure))
			}
		}
	}
	return out
}

// warningsLocked returns a fresh slice: panelWarningsLocked, then each unit's
// current detector.Warnings, read live for the same reason. The caller holds m.mu
// (read or write).
func (m *ProjectRunProfileManager) warningsLocked() []string {
	out := m.panelWarningsLocked()
	for _, relDir := range m.order {
		if u := m.units[relDir]; u != nil {
			out = append(out, u.detector.Warnings...)
		}
	}
	return out
}

// storeWarningsLocked returns a fresh, never-nil slice: the last Load's store
// warnings, then a notice for each store that has refused a write, during that
// Load or since, because its profiles file changed on disk (#397) or because
// the path to one of its files is no longer safe (#691). Those refusals name
// Reload, and the panel offers Reload only while it has a warning to show, which
// this list always reaches (panelWarningsLocked). The caller holds m.mu (read or
// write).
func (m *ProjectRunProfileManager) storeWarningsLocked() []string {
	out := append([]string{}, m.warnings...)
	out = append(out, m.conflictWarnings...)
	for _, relDir := range m.order {
		u := m.units[relDir]
		if u == nil {
			continue
		}
		if err := u.store.ChangedOnDisk(); err != nil {
			out = append(out, fmt.Sprintf("workspace %q: %v", u.ownerName, err))
		}
		if err := u.store.RecencyRefusal(); err != nil {
			out = append(out, fmt.Sprintf("workspace %q: %v", u.ownerName, err))
		}
		for _, err := range u.store.PathRefusals() {
			out = append(out, fmt.Sprintf("workspace %q: %v", u.ownerName, err))
		}
	}
	return out
}

// GetAllProfiles merges every unit's (saved + non-shadowed detected) into one
// repo-wide list, in unit display order.
func (m *ProjectRunProfileManager) GetAllProfiles() []RunProfile {
	m.mu.RLock()
	defer m.mu.RUnlock()

	var merged []RunProfile
	for _, relDir := range m.order {
		profiles, _ := m.combineUnitLocked(m.units[relDir])
		merged = append(merged, profiles...)
	}
	if merged == nil {
		merged = []RunProfile{}
	}
	return merged
}

// combineUnitLocked replicates Manager merge semantics for one unit: saved
// profiles first, then detected profiles whose ID is not shadowed by a saved
// one. Saved profiles are owner-normalized in case of legacy gaps.
// Only a saved profile hiding a matching detected profile is eligible for Unpin.
func (m *ProjectRunProfileManager) combineUnitLocked(u *storeUnit) ([]RunProfile, []string) {
	if u == nil {
		return nil, nil
	}
	saved := u.store.GetAll()
	savedIDs := make(map[string]ProfileType, len(saved))
	var pinned []string

	out := make([]RunProfile, 0, len(saved)+len(u.detected))
	for _, p := range saved {
		if m.conflicts[p.ID] {
			continue
		}
		savedIDs[p.ID] = p.Type
		out = append(out, m.normalizeOwner(p, u))
	}
	for _, d := range u.detected {
		if m.conflicts[d.ID] {
			continue
		}
		if savedType, ok := savedIDs[d.ID]; ok {
			if savedType == d.Type {
				pinned = append(pinned, d.ID)
			}
			continue
		}
		out = append(out, d)
	}
	return out, pinned
}

// normalizeOwner presents a saved profile under its owner as last detected. The
// unit's owner stands in for a missing one and, in the root's own store, for the
// root under an earlier type. A nested store keeps a root ID: the folder is
// opened by itself too, and there that ID is right.
func (m *ProjectRunProfileManager) normalizeOwner(p RunProfile, u *storeUnit) RunProfile {
	owner, known := m.ownerDefs[p.WorkspaceID]
	earlierRoot := !known && u.relDir == "" && workspace.IsRootID(p.WorkspaceID)
	// Older versions used the raw child path even when it matched a root
	// ID. Require the saved relative directory too: a standalone root
	// profile in the same file has no relative directory.
	legacyChild := u.ownerID != u.relDir && u.relDir != "" && p.WorkspaceID == u.relDir && p.WorkspaceRelDir == u.relDir
	if p.WorkspaceID == "" || earlierRoot || legacyChild {
		p.WorkspaceID = u.ownerID
		p.WorkspaceName = u.ownerName
		p.WorkspaceRelDir = u.relDir
	} else if known && owner.RelDir == u.relDir {
		p.WorkspaceName = owner.Name
	}
	if p.WorkingDir == "" && u.relDir != "" {
		p.WorkingDir = u.relDir
	}
	return p
}

// unitAndOwnerForWorkspaceLocked resolves a workspace id to its owning unit and
// the exact owner def to persist. Empty id routes to the repo-root unit owner for
// backward compatibility; non-empty ids preserve the requested owner even when
// multiple owners share one unit (e.g. "project" and "root:go").
func (m *ProjectRunProfileManager) unitAndOwnerForWorkspaceLocked(workspaceID string) (*storeUnit, workspace.WorkspaceDef, bool) {
	if workspaceID == "" {
		u := m.units[""]
		if u == nil {
			return nil, workspace.WorkspaceDef{}, false
		}
		return u, m.ownerDefs[u.ownerID], true
	}

	relDir, ok := m.ownerRelDir[workspaceID]
	if !ok {
		return nil, workspace.WorkspaceDef{}, false
	}
	u := m.units[relDir]
	if u == nil {
		return nil, workspace.WorkspaceDef{}, false
	}
	return u, m.ownerDefs[workspaceID], true
}

// unitForProfileIDLocked finds the unit that currently owns a profile id
// (searching saved then detected across units). The saved lookup uses
// Store.Contains to avoid deep-copying every unit's profile list.
func (m *ProjectRunProfileManager) unitForProfileIDLocked(id string) *storeUnit {
	if m.conflicts[id] {
		return nil
	}
	for _, relDir := range m.order {
		u := m.units[relDir]
		if u.store.Contains(id) {
			return u
		}
		for _, d := range u.detected {
			if d.ID == id {
				return u
			}
		}
	}
	return nil
}

// profileIDExistsOutsideUnitLocked prevents ambiguous ID-only operations. Public
// runtime and mutation APIs still address profiles by ID only, so saved profile
// IDs must be globally unique across units.
func (m *ProjectRunProfileManager) profileIDExistsOutsideUnitLocked(id string, allowed *storeUnit) bool {
	for _, relDir := range m.order {
		u := m.units[relDir]
		if u == nil || u == allowed {
			continue
		}
		if u.store.Contains(id) {
			return true
		}
		for _, d := range u.detected {
			if d.ID == id {
				return true
			}
		}
	}
	return false
}

// ValidateProfile applies the same workspace and identity checks as SaveProfile.
func (m *ProjectRunProfileManager) ValidateProfile(p RunProfile) ValidationResult {
	m.mu.RLock()
	defer m.mu.RUnlock()

	_, _, result := m.validateProfileLocked(p, nil)
	return result
}

func (m *ProjectRunProfileManager) validateProfileLocked(p RunProfile, source *storeUnit) (*storeUnit, workspace.WorkspaceDef, ValidationResult) {
	result := Validate(p)
	if !result.Valid {
		return nil, workspace.WorkspaceDef{}, result
	}

	unit, owner, ok := m.unitAndOwnerForWorkspaceLocked(p.WorkspaceID)
	if !ok {
		return nil, owner, ValidationResult{Errors: []ValidationError{
			{Field: "workspaceId", Message: fmt.Sprintf("unknown workspace: %q", p.WorkspaceID)},
		}}
	}
	// A move may reuse the ID only in its verified source. This still
	// rejects a collision in the destination or any third workspace.
	if source == nil {
		source = unit
	}
	if m.conflicts[p.ID] || m.profileIDExistsOutsideUnitLocked(p.ID, source) {
		return nil, owner, ValidationResult{Errors: []ValidationError{
			{Field: "id", Message: fmt.Sprintf("profile id already exists in another workspace: %s", p.ID)},
		}}
	}

	// Live runs and retained output are keyed by profile ID. Changing its type
	// would route controls for an existing run to the wrong execution state.
	profiles, _ := m.combineUnitLocked(unit)
	for _, current := range profiles {
		if current.ID == p.ID && current.Type != p.Type {
			return nil, owner, ValidationResult{Errors: []ValidationError{
				{Field: "type", Message: "Create a new profile to use a different profile type."},
			}}
		}
	}
	return unit, owner, result
}

// SaveProfile validates and saves a profile to its owning workspace store.
func (m *ProjectRunProfileManager) SaveProfile(p RunProfile) (ValidationResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	unit, owner, result := m.validateProfileLocked(p, nil)
	if !result.Valid {
		return result, nil
	}

	return result, unit.store.Save(profileForOwner(p, owner))
}

func profileForOwner(p RunProfile, owner workspace.WorkspaceDef) RunProfile {
	p.Source = ProfileSourceUser
	p.WorkspaceID = owner.ID
	p.WorkspaceName = owner.Name
	p.WorkspaceRelDir = owner.RelDir
	if p.WorkingDir == "" && owner.RelDir != "" {
		p.WorkingDir = owner.RelDir
	}
	return p
}

// DeleteProfile removes a saved profile, routing by the profile's owning unit.
func (m *ProjectRunProfileManager) DeleteProfile(id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	unit := m.unitForProfileIDLocked(id)
	if unit == nil {
		return fmt.Errorf("profile not found: %s", id)
	}
	return unit.store.Delete(id)
}

// PinProfile converts a detected profile to a saved one in its owning unit.
func (m *ProjectRunProfileManager) PinProfile(id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.conflicts[id] {
		return fmt.Errorf("cannot pin a profile with conflicting copies: %s", id)
	}
	for _, relDir := range m.order {
		u := m.units[relDir]
		for i := range u.detected {
			if u.detected[i].ID == id {
				if m.profileIDExistsOutsideUnitLocked(id, u) {
					return fmt.Errorf("cannot pin a profile whose ID exists in another workspace: %s", id)
				}
				return u.store.Pin(u.detected[i])
			}
		}
	}
	return fmt.Errorf("detected profile not found: %s", id)
}

// ErrUnpinUnavailable signals that re-detection found no replacement for the saved profile.
var ErrUnpinUnavailable = errors.New("no matching detected profile is available")

// UnpinProfile removes a saved (pinned) profile so the detected twin resurfaces.
func (m *ProjectRunProfileManager) UnpinProfile(id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	unit := m.unitForProfileIDLocked(id)
	if unit == nil {
		return fmt.Errorf("profile not found: %s", id)
	}
	// A manifest edit can precede its debounced watcher event. Check the owning
	// workspace on disk under the lock, even when the menu still shows Unpin.
	unit.detected = unit.detector.DetectAll()
	m.recomputeConflictsLocked()
	if m.conflicts[id] {
		return fmt.Errorf("cannot unpin a profile with conflicting copies: %s", id)
	}
	_, pinned := m.combineUnitLocked(unit)
	if !slices.Contains(pinned, id) {
		return fmt.Errorf("cannot unpin %q: %w", id, ErrUnpinUnavailable)
	}
	if err := unit.store.Delete(id); err != nil {
		return fmt.Errorf("unpin profile %s: %w", id, err)
	}
	return nil
}

// SetActiveVariant updates a profile's env variant, routing saved profiles to
// their store and detected profiles to the in-memory snapshot.
func (m *ProjectRunProfileManager) SetActiveVariant(id string, variant string) error {
	activeVariant := strings.TrimSpace(variant)

	m.mu.Lock()
	defer m.mu.Unlock()

	unit := m.unitForProfileIDLocked(id)
	if unit == nil {
		return fmt.Errorf("profile not found: %s", id)
	}

	for _, profile := range unit.store.GetAll() {
		if profile.ID != id {
			continue
		}
		if err := ensureActiveVariantAllowed(profile, activeVariant); err != nil {
			return err
		}
		profile.ActiveVariant = activeVariant
		return unit.store.Save(profile)
	}
	for i := range unit.detected {
		if unit.detected[i].ID != id {
			continue
		}
		if err := ensureActiveVariantAllowed(unit.detected[i], activeVariant); err != nil {
			return err
		}
		unit.detected[i].ActiveVariant = activeVariant
		return nil
	}
	return fmt.Errorf("profile not found: %s", id)
}

// ReDetect re-runs detection for every unit and returns the combined detected
// snapshot (saved profiles excluded), matching the legacy Manager.ReDetect
// contract used by App.DetectRunProfiles.
func (m *ProjectRunProfileManager) ReDetect() []RunProfile {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, relDir := range m.order {
		u := m.units[relDir]
		u.detected = u.detector.DetectAll()
	}
	m.recomputeConflictsLocked()
	var detected []RunProfile
	for _, relDir := range m.order {
		u := m.units[relDir]
		for _, d := range u.detected {
			if !m.conflicts[d.ID] {
				detected = append(detected, d)
			}
		}
	}
	if detected == nil {
		detected = []RunProfile{}
	}
	return detected
}

// HandleFileChange re-detects only the workspace that owns the changed config
// file (longest relDir prefix match). Returns true if a unit re-detected.
func (m *ProjectRunProfileManager) HandleFileChange(path string) bool {
	if !IsConfigFile(filepath.Base(path)) {
		return false
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	rel, err := filepath.Rel(m.repoRoot, path)
	if err != nil {
		rel = ""
	}
	// relDir keys are forward-slash (workspace detection uses path.Join for
	// portability), so normalize the OS-separator rel path before matching.
	dir := filepath.ToSlash(filepath.Dir(rel))
	if dir == "." {
		dir = ""
	}

	best := ""
	bestLen := -1
	for relDir := range m.units {
		if relDir == "" {
			if bestLen < 0 {
				best, bestLen = "", 0
			}
			continue
		}
		if hasPathPrefix(dir, relDir) && len(relDir) > bestLen {
			best, bestLen = relDir, len(relDir)
		}
	}

	unit, ok := m.units[best]
	if !ok || unit == nil {
		return false
	}
	unit.detected = unit.detector.DetectAll()
	m.recomputeConflictsLocked()
	return true
}

// RunProfilesSnapshot is the combined repo-wide view consumed by the frontend:
// the merged profile list plus per-profile UI state keyed by (globally unique)
// profile ID. It is the single hydration contract for initial load and the
// runprofiles:changed event.
type RunProfilesSnapshot struct {
	// PinnedProfileIDs is derived from detection and never persisted.
	PinnedProfileIDs []string                  `json:"pinnedProfileIds,omitempty"`
	Profiles         []RunProfile              `json:"profiles"`
	ProfileState     map[string]ProfileUIState `json:"profileState"`
	WorkspaceEpoch   uint64                    `json:"workspaceEpoch"`
	// Workspaces are the ones the last Load detected.
	Workspaces []workspace.WorkspaceDef `json:"workspaces"`
	// LoadWarnings are the store-related issues that Reload can clear: those from
	// the last Load (a profiles file that could not be read, a migration that
	// could not be written back, a run-recency sidecar problem, a failed prune),
	// and a write refused since then because the profiles file changed on disk
	// or because the path to a store file is no longer safe. Then each project
	// manifest the latest detection could not read or refused to (#735).
	// Shown in the panel with Reload. A manifest that does not parse is logged,
	// not shown.
	LoadWarnings []string `json:"loadWarnings"`
}

// Snapshot returns the merged profile list and the union of every unit's
// per-profile UI state. IDs are workspace-scoped and globally unique (Phase 1),
// so a flat merged map is unambiguous. It also carries LoadWarnings, the last
// Load's store-related issues plus any write refused since because the profiles
// file changed on disk or because the path to a store file is no longer safe,
// then the manifests detection did not read (never nil, so it marshals as an
// empty array).
func (m *ProjectRunProfileManager) Snapshot() RunProfilesSnapshot {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var merged []RunProfile
	var pinned []string
	state := map[string]ProfileUIState{}
	owners := make(map[string]*storeUnit)
	for _, relDir := range m.order {
		u := m.units[relDir]
		profiles, ids := m.combineUnitLocked(u)
		merged = append(merged, profiles...)
		pinned = append(pinned, ids...)
		for _, p := range profiles {
			owners[p.ID] = u
		}
	}
	// Adoption belongs to the workspace. A moved command's newest timestamp
	// may still be in its previous store while a transfer is pending.
	for _, relDir := range m.order {
		u := m.units[relDir]
		if u == nil {
			continue
		}
		for id, st := range u.store.GetState() {
			if m.conflicts[id] {
				continue
			}
			if owner := owners[id]; owner != nil && owner != u {
				if !canTransferRecency(id, st) {
					continue
				}
				st.Adopted = state[id].Adopted
			}
			st.LastRunAt = max(st.LastRunAt, state[id].LastRunAt)
			state[id] = st
		}
	}
	if merged == nil {
		merged = []RunProfile{}
	}
	return RunProfilesSnapshot{
		Workspaces: append([]workspace.WorkspaceDef{}, m.defs...),

		Profiles: merged, ProfileState: state, PinnedProfileIDs: pinned,
		LoadWarnings: m.panelWarningsLocked(),
	}
}

// AdoptProfile marks a profile (by ID) as adopted into the owning workspace's working set.
func (m *ProjectRunProfileManager) AdoptProfile(id string) error { return m.setAdopted(id, true) }

// UnadoptProfile clears the adoption flag for a profile (by ID).
func (m *ProjectRunProfileManager) UnadoptProfile(id string) error { return m.setAdopted(id, false) }

func (m *ProjectRunProfileManager) setAdopted(id string, adopted bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	unit := m.unitForProfileIDLocked(id)
	if unit == nil {
		return fmt.Errorf("profile not found: %s", id)
	}
	return unit.store.SetAdopted(id, adopted)
}

// RecordRun stamps run recency (epoch millis) for a profile (by ID) in its owning workspace store.
func (m *ProjectRunProfileManager) RecordRun(id string, ts int64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	unit := m.unitForProfileIDLocked(id)
	if unit == nil {
		return fmt.Errorf("profile not found: %s", id)
	}
	return unit.store.RecordRun(id, ts)
}

// hasPathPrefix reports whether p is within the directory prefix (forward-slash
// aware), e.g. hasPathPrefix("backend/python/sub", "backend/python") == true.
func hasPathPrefix(p, prefix string) bool {
	if prefix == "" {
		return true
	}
	return p == prefix || strings.HasPrefix(p, prefix+"/")
}
