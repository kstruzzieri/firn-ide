package ai

import (
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/kstruzzieri/go-llm/agent"
	"github.com/kstruzzieri/go-llm/golem"
)

func TestInspectPermissionsFollowTheBoundWorkspace(t *testing.T) {
	h := newServiceHarness(t, "http://127.0.0.1:1")
	first, repo := h.bind(t)
	check := func(id RepositoryIdentity, workspace, root string) ConversationIdentity {
		t.Helper()
		chat := ConversationIdentity{id.RepoEpoch, workspace, ConversationID(id.RepoKey, workspace)}
		p, err := h.svc.Permissions(chat)
		if err != nil {
			t.Fatalf("Permissions(%v): %v", chat, err)
		}
		if p.Mode != "inspect" || p.Workspace != canonical(t, root) || p.Runtime != "n/a" || p.Network != "n/a" ||
			p.Verification != "none" || p.ReadOnlyRoots == nil || len(p.ReadOnlyRoots) != 0 ||
			!slices.Equal(p.Tools, []string{"read_file", "search", "glob", "list"}) {
			t.Errorf("Permissions(%v) = %+v, want four Inspect reads at %q without command permissions", chat, p, root)
		}
		return chat
	}
	old := check(first, "project", repo)
	check(first, "frontend", filepath.Join(repo, "frontend"))
	second, next := h.bind(t)
	check(second, "project", next)
	if p, err := h.svc.Permissions(old); err == nil || p.Workspace != "" {
		t.Errorf("Permissions(stale) = %+v, %v, want rejection without a workspace", p, err)
	}
}

func TestInspectPermissionsReadTheMatchingRuntime(t *testing.T) {
	h := newServiceHarness(t, "http://127.0.0.1:1")
	repo, dir := h.bind(t)
	root := canonical(t, dir)
	info, err := h.svc.runnerRootInfo(root)
	if err != nil {
		t.Fatal(err)
	}
	// A narrower fixture distinguishes the live snapshot from the four-tool
	// pre-turn description without running a turn or contacting a provider.
	r, err := golem.New(t.Context(), golem.Options{
		Root: root, Profile: golem.ProfileInspect, ToolAllowlist: []string{"list"},
		Orchestrator: agent.New(nil, agent.ContextManager{}), DisableCompression: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	id := ConversationIdentity{repo.RepoEpoch, "project", ConversationID(repo.RepoKey, "project")}
	h.svc.conversations[id.ConversationID] = &conversationRecord{
		id: id.ConversationID, runnerEpoch: repo.RepoEpoch,
		runner: &runnerRecord{runner: &golemRunner{runtime: r}, toolRoot: root, rootIdentity: info},
	}
	got, err := h.svc.Permissions(id)
	if err != nil || !slices.Equal(got.Tools, []string{"list"}) {
		t.Errorf("Permissions(matching runner) = %q, %v, want only list", got.Tools, err)
	}
}

func TestInspectPermissionsBoundDisplayValues(t *testing.T) {
	root := "/tmp/\u202e\u200b\x1b\n\u2028" + strings.Repeat("界", 500)
	got, err := describeInspect(golem.EffectivePermissions{Root: root}, root)
	if err != nil || len(got.Workspace) > 1024 || !utf8.ValidString(got.Workspace) ||
		strings.ContainsAny(got.Workspace, "\u202e\u200b\x1b\n\u2028") || !strings.HasSuffix(got.Workspace, "…") {
		t.Errorf("describeInspect(unsafe workspace) = %q, %v, want a scrubbed bounded path", got.Workspace, err)
	}
}
