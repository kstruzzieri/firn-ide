package ai

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"maps"
	"path/filepath"
	"strings"
	"sync"

	"firn/internal/filesystem"
	"firn/internal/workspace"
)

// ErrWorkspaceUnavailable wraps repository-root and workspace-detection
// failures: the repository cannot be bound at all, or a bound root is gone,
// moved or no longer a directory when a turn starts. The raw cause is retained
// in the chain for host logging (and may carry absolute paths); callers must
// match the sentinel, never the text.
var ErrWorkspaceUnavailable = errors.New("golem workspace unavailable")

// ErrRequestRejected wraps stale/invalid request identities and
// workspace-selection failures against a live binding. The raw cause is
// retained in the chain for host logging; callers must match the sentinel,
// never the text.
var ErrRequestRejected = errors.New("golem request rejected")

// ErrConversationBusy reports a request a conversation refuses only because
// it is not idle (a run, a cancellation, a pending consent or an admission is
// in flight). It clears on its own, unlike a stale or invalid request.
var ErrConversationBusy = errors.New("golem conversation busy")

// binding is one incarnation of a bound repository.
type binding struct {
	identity RepositoryIdentity
	repoRoot string // canonical
	defs     map[string]workspace.WorkspaceDef
}

// Bindings is the process-wide authority for which repository is bound and
// which epoch is current. All request identities are validated against it.
type Bindings struct {
	fs        filesystem.FileSystem
	mu        sync.Mutex
	nextEpoch uint64 // monotonic for the process lifetime; never reset
	current   *binding
}

// NewBindings returns an empty Bindings backed by fsys. fsys must view the
// real filesystem: canonicalization (filepath.Abs/EvalSymlinks) is OS-level,
// so a virtual fsys would disagree with the canonical roots derived here.
func NewBindings(fsys filesystem.FileSystem) *Bindings {
	return &Bindings{fs: fsys}
}

// Bind canonicalizes repoPath, detects its workspaces, and makes it the
// current binding. Rebinding the same canonical root is an idempotent refresh
// that keeps the epoch; any other transition allocates a new epoch.
//
// Detection runs outside the lock, so two concurrent same-root refreshes may
// publish defs out of order (same epoch either way; self-heals on the next
// refresh).
func (b *Bindings) Bind(repoPath string) (RepositoryIdentity, error) {
	root, err := canonicalRoot(repoPath)
	if err != nil {
		return RepositoryIdentity{}, err
	}
	info, err := b.fs.Stat(root)
	if err != nil {
		return RepositoryIdentity{}, fmt.Errorf("%w: stat %q: %w", ErrWorkspaceUnavailable, repoPath, err)
	}
	if !info.IsDir() {
		return RepositoryIdentity{}, fmt.Errorf("%w: %q is not a directory", ErrWorkspaceUnavailable, repoPath)
	}
	defs, err := workspace.DetectWorkspaces(b.fs, root)
	if err != nil {
		return RepositoryIdentity{}, fmt.Errorf("%w: detecting workspaces: %w", ErrWorkspaceUnavailable, err)
	}
	byID := defsByID(defs)

	key := sha256.Sum256([]byte(root))

	b.mu.Lock()
	defer b.mu.Unlock()
	var identity RepositoryIdentity
	if b.current != nil && b.current.repoRoot == root {
		identity = b.current.identity // idempotent refresh, same incarnation
	} else {
		b.nextEpoch++
		identity = RepositoryIdentity{RepoKey: hex.EncodeToString(key[:]), RepoEpoch: b.nextEpoch}
	}
	// Always publish a fresh binding: Resolve snapshots b.current and reads it
	// after unlocking, so a published binding must never be mutated.
	b.current = &binding{identity: identity, repoRoot: root, defs: byID}
	return identity, nil
}

// canonicalRoot resolves repoPath to the absolute, link-free path a binding is
// keyed by.
func canonicalRoot(repoPath string) (string, error) {
	abs, err := filepath.Abs(repoPath)
	if err != nil {
		return "", fmt.Errorf("%w: resolving %q: %w", ErrWorkspaceUnavailable, repoPath, err)
	}
	root, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", fmt.Errorf("%w: canonicalizing %q: %w", ErrWorkspaceUnavailable, repoPath, err)
	}
	return root, nil
}

// defsByID indexes defs. First-wins: DetectWorkspaces emits the synthetic
// "project" def first, so a subdirectory literally named "project" cannot
// shadow it.
func defsByID(defs []workspace.WorkspaceDef) map[string]workspace.WorkspaceDef {
	byID := make(map[string]workspace.WorkspaceDef, len(defs))
	for _, def := range defs {
		if _, ok := byID[def.ID]; !ok {
			byID[def.ID] = def
		}
	}
	return byID
}

// Refresh replaces the current binding's workspaces with defs when repoPath is
// its repository, and reports whether they differ. It never binds, unbinds or
// changes the epoch.
func (b *Bindings) Refresh(repoPath string, defs []workspace.WorkspaceDef) (bool, error) {
	root, err := canonicalRoot(repoPath)
	if err != nil {
		return false, err
	}
	byID := defsByID(defs)

	b.mu.Lock()
	defer b.mu.Unlock()
	if b.current == nil || b.current.repoRoot != root || maps.Equal(b.current.defs, byID) {
		return false, nil
	}
	// A fresh binding, as in Bind: a published one must never be mutated.
	b.current = &binding{identity: b.current.identity, repoRoot: root, defs: byID}
	return true, nil
}

// Unbind drops the current binding. The next Bind allocates a new epoch.
func (b *Bindings) Unbind() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.current = nil
}

// Current returns the current repository identity, if any.
func (b *Bindings) Current() (RepositoryIdentity, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.current == nil {
		return RepositoryIdentity{}, false
	}
	return b.current.identity, true
}

// Resolve validates a request identity against the current binding and
// returns the workspace with its canonical, repo-contained tool root.
func (b *Bindings) Resolve(repoEpoch uint64, workspaceID string) (ResolvedWorkspace, error) {
	b.mu.Lock()
	cur := b.current
	b.mu.Unlock()
	if cur == nil {
		return ResolvedWorkspace{}, fmt.Errorf("%w: no repository bound", ErrWorkspaceUnavailable)
	}
	if repoEpoch == 0 || repoEpoch != cur.identity.RepoEpoch {
		return ResolvedWorkspace{}, fmt.Errorf("%w: epoch %d is not current epoch %d", ErrRequestRejected, repoEpoch, cur.identity.RepoEpoch)
	}
	def, ok := cur.defs[workspaceID]
	if !ok {
		return ResolvedWorkspace{}, fmt.Errorf("%w: unknown workspace %q", ErrRequestRejected, workspaceID)
	}
	toolRoot, workspaceRel, err := toolRootFor(cur.repoRoot, def.RelDir)
	if err != nil {
		return ResolvedWorkspace{}, err
	}
	workspaceLexicalRel := def.RelDir
	if workspaceLexicalRel == workspaceRel {
		workspaceLexicalRel = ""
	}
	return ResolvedWorkspace{
		RepositoryIdentity:  cur.identity,
		WorkspaceID:         def.ID,
		WorkspaceName:       def.Name,
		WorkspaceRel:        workspaceRel,
		workspaceLexicalRel: workspaceLexicalRel,
		RepoRoot:            cur.repoRoot,
		ToolRoot:            toolRoot,
	}, nil
}

// toolRootFor canonicalizes repoRoot+relDir at request time, rejects any result
// that escapes the canonical repo root, and returns the canonical repo-relative
// slash prefix the scope policy must evaluate.
func toolRootFor(repoRoot, relDir string) (string, string, error) {
	if relDir == "" {
		return repoRoot, "", nil
	}
	toolRoot, err := filepath.EvalSymlinks(filepath.Join(repoRoot, filepath.FromSlash(relDir)))
	if err != nil {
		return "", "", fmt.Errorf("%w: canonicalizing workspace %q: %w", ErrRequestRejected, relDir, err)
	}
	rel, err := filepath.Rel(repoRoot, toolRoot)
	if err != nil || filepath.IsAbs(rel) || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", "", fmt.Errorf("%w: workspace %q resolves outside the repository", ErrRequestRejected, relDir)
	}
	return toolRoot, filepath.ToSlash(rel), nil
}

// ConversationID derives the stable conversation ID for a workspace within a
// canonical repository. The epoch is deliberately excluded so a session store
// can restore the conversation after a rebind; NUL keeps the repoKey and
// workspaceID unambiguous.
func ConversationID(repoKey, workspaceID string) string {
	sum := sha256.Sum256([]byte(repoKey + "\x00" + workspaceID))
	return "golem-" + hex.EncodeToString(sum[:])
}

// chatSeparator joins a workspace's conversation ID to the ID of one of its
// later chats.
const chatSeparator = "."

// ConversationInWorkspace reports whether id names one of the workspace's chats
// (#684). The first chat is ConversationID itself; New chat makes each later
// one that ID, a dot and a canonical v4 UUID, minted by the frontend the way
// it mints run IDs. So every chat ID names its own workspace, needs no
// registry, and, like ConversationID, leaves out the epoch: a reopened folder
// gets all of its chats back.
func ConversationInWorkspace(id, repoKey, workspaceID string) bool {
	base := ConversationID(repoKey, workspaceID)
	if id == base {
		return true
	}
	chat, ok := strings.CutPrefix(id, base+chatSeparator)
	return ok && isCanonicalV4RunID(chat)
}
