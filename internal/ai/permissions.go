package ai

import (
	"os"

	"github.com/kstruzzieri/go-llm/agent"
	"github.com/kstruzzieri/go-llm/golem"
)

// InspectPermissions is only for display in the current panel. In particular
// the workspace is never part of Status, a request path, or saved chat state.
type InspectPermissions struct {
	Mode          string   `json:"mode"`
	Workspace     string   `json:"workspace"`
	Tools         []string `json:"tools"`
	Runtime       string   `json:"runtime"`
	Network       string   `json:"network"`
	ReadOnlyRoots []string `json:"readOnlyRoots"`
	Verification  string   `json:"verification"`
}

// Permissions reads the matching runtime when one exists. Before the first
// turn (even with no provider configured), construct the very same Inspect
// policy without bootstrapping a model, touching the session store or running it.
func (s *Service) Permissions(id ConversationIdentity) (InspectPermissions, error) {
	p, err := s.inspectPermissions(id)
	if err != nil {
		return InspectPermissions{}, s.publicErr("permissions", err)
	}
	return p, nil
}

func (s *Service) inspectPermissions(id ConversationIdentity) (InspectPermissions, error) {
	s.bindingGate.RLock()
	defer s.bindingGate.RUnlock()
	ws, err := s.resolveTurnIdentity(RunIdentity{RepoEpoch: id.RepoEpoch, WorkspaceID: id.WorkspaceID, ConversationID: id.ConversationID})
	if err != nil {
		return InspectPermissions{}, err
	}
	info, err := s.runnerRootInfo(ws.ToolRoot)
	if err != nil {
		return InspectPermissions{}, err
	}
	s.lifecycleMu.Lock()
	binding, conv, closing := s.binding, s.conversations[id.ConversationID], s.closing
	s.lifecycleMu.Unlock()
	if closing || binding == nil || binding.identity != ws.RepositoryIdentity {
		return InspectPermissions{}, ErrWorkspaceUnavailable
	}
	if conv != nil {
		if live, ok := liveInspectPermissions(conv, id.RepoEpoch, ws.ToolRoot, info); ok {
			return describeInspect(live, ws.ToolRoot)
		}
	}

	guard := binding.policy.Guard(ws.WorkspaceRel, ws.workspaceLexicalRel)
	r, err := newInspectRuntime(s.baseCtx, ws.ToolRoot, guard, golem.Options{
		Orchestrator:       agent.New(nil, agent.ContextManager{}),
		DisableCompression: true,
	})
	if err != nil {
		return InspectPermissions{}, err
	}
	defer func() { _ = r.Close() }()
	return describeInspect(r.EffectivePermissions(), ws.ToolRoot)
}

// liveInspectPermissions holds the admission mutex for the snapshot alone, so
// describing a chat before its first turn never makes a Send wait on a
// runtime being built.
func liveInspectPermissions(conv *conversationRecord, epoch uint64, root string, info os.FileInfo) (golem.EffectivePermissions, bool) {
	conv.mu.Lock()
	defer conv.mu.Unlock()
	rec := conv.runner
	if rec == nil || conv.runnerStale || conv.runnerEpoch != epoch ||
		rec.toolRoot != root || !os.SameFile(rec.rootIdentity, info) {
		return golem.EffectivePermissions{}, false
	}
	r, ok := rec.runner.(*golemRunner)
	if !ok {
		return golem.EffectivePermissions{}, false
	}
	return r.runtime.EffectivePermissions(), true
}

func describeInspect(p golem.EffectivePermissions, root string) (InspectPermissions, error) {
	if p.Profile != golem.ProfileInspect || p.Root != root {
		return InspectPermissions{}, ErrWorkspaceUnavailable
	}
	result := InspectPermissions{
		Mode: p.Profile.String(), Workspace: displayRoot(p.Root),
		Runtime: p.Command.Runtime, Network: p.Command.Network,
		Verification:  p.Verification.State,
		Tools:         make([]string, 0, len(p.Tools)),
		ReadOnlyRoots: make([]string, 0, len(p.Command.ReadOnlyRoots)),
	}
	for _, path := range p.Command.ReadOnlyRoots {
		result.ReadOnlyRoots = append(result.ReadOnlyRoots, displayRoot(path))
	}
	for _, tool := range p.Tools {
		result.Tools = append(result.Tools, tool.Name)
	}
	return result, nil
}

func displayRoot(path string) string {
	const limit = 1024
	path = sanitizeIdentifier(noteBreaks.Replace(path))
	if len(path) > limit {
		return trimToBytes(path, limit-len("…")) + "…"
	}
	return path
}
