package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"firn/internal/ai"
	"firn/internal/testutil"
	"firn/internal/watcher"
	"fmt"
	"go/ast"
	"go/parser"
	"go/printer"
	"go/token"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/kstruzzieri/go-llm/provider"
)

// golemMarker stands in for any credential-shaped text a raw Golem cause could
// carry. No Wails-facing string may ever contain it.
const golemMarker = "API_KEY_MARKER_sk-live-0f9a8b7c6d5e"

// golemRunID is a canonical lowercase RFC 4122 v4 UUID, the exact shape
// crypto.randomUUID produces and ai.Service accepts.
const golemRunID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d"

// golemConsentDegraded is the only Remote-consent degradation notice.
const golemConsentDegraded = "Remote consent storage is unavailable; open Golem configuration for repair steps."

// golemPublicMessages is the complete set of user-visible Golem failures.
// Anything else crossing the boundary is a leak or an unprojected error.
var golemPublicMessages = map[string]bool{
	"Golem configuration was not found.":     true,
	"Golem configuration is invalid.":        true,
	golemConsentDegraded:                     true,
	"The Golem request is invalid or stale.": true,
	"The Golem workspace is unavailable.":    true,
	"The Golem run failed.":                  true,
	"Golem is unavailable.":                  true,
}

// memCredentialStore is a deterministic in-memory ai.CredentialStore so root-
// package tests never read from or write to the host OS credential store.
type memCredentialStore struct {
	mu    sync.Mutex
	items map[string]string
}

func newMemCredentialStore() *memCredentialStore {
	return &memCredentialStore{items: make(map[string]string)}
}

func (m *memCredentialStore) Backend() string              { return "keychain" }
func (m *memCredentialStore) Probe(context.Context) string { return "available" }

func (m *memCredentialStore) Get(_ context.Context, account string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	v, ok := m.items[account]
	if !ok {
		return "", ai.ErrCredentialNotFound
	}
	return v, nil
}

func (m *memCredentialStore) Set(_ context.Context, account, secret string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.items[account] = secret
	return nil
}

func (m *memCredentialStore) Delete(_ context.Context, account string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.items[account]; !ok {
		return ai.ErrCredentialNotFound
	}
	delete(m.items, account)
	return nil
}

func (m *memCredentialStore) containsSecret(secret string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, v := range m.items {
		if v == secret {
			return true
		}
	}
	return false
}

func (m *memCredentialStore) count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.items)
}

// newGolemApp starts an App whose Golem service is live but deterministic:
// GO_LLM_CONFIG is pinned empty so config discovery can never reach the
// developer's real go-llm configuration.
func newGolemApp(t *testing.T) *App {
	t.Helper()
	t.Setenv("GO_LLM_CONFIG", "")
	app := NewApp()
	app.emitFn = func(string, any) {}
	app.startup(context.Background())
	if app.aiService == nil {
		t.Fatal("startup did not create the Golem service")
	}
	app.aiService.SetCredentialStore(newMemCredentialStore())
	t.Cleanup(app.closeAIService)
	return app
}

// bindGolemRepo binds a fresh empty repository and returns its info.
func bindGolemRepo(t *testing.T, app *App) WorkspaceInfo {
	t.Helper()
	info, err := app.GetWorkspaceInfo(t.TempDir())
	if err != nil {
		t.Fatalf("GetWorkspaceInfo: %v", err)
	}
	return info
}

func TestGetWorkspaceInfoReturnsCanonicalRootAndRepoIdentity(t *testing.T) {
	app := newGolemApp(t)
	repo := t.TempDir()
	canonical, err := filepath.EvalSymlinks(repo)
	if err != nil {
		t.Fatalf("EvalSymlinks: %v", err)
	}

	info, err := app.GetWorkspaceInfo(repo)
	if err != nil {
		t.Fatalf("GetWorkspaceInfo: %v", err)
	}
	if info.Path != canonical {
		t.Errorf("Path = %q, want the canonical root %q", info.Path, canonical)
	}
	if info.Name != filepath.Base(canonical) {
		t.Errorf("Name = %q, want %q", info.Name, filepath.Base(canonical))
	}
	if len(info.RepoKey) != 64 {
		t.Errorf("RepoKey = %q, want a 64-character SHA-256 digest", info.RepoKey)
	}
	if strings.ContainsAny(info.RepoKey, `/\`) {
		t.Errorf("RepoKey = %q, want a digest, not a path", info.RepoKey)
	}
	if info.RepoEpoch == 0 {
		t.Error("RepoEpoch = 0, want the allocated incarnation epoch")
	}

	// The root reported back must be a fixpoint of Bind: feeding it in again
	// changes nothing, epoch included.
	again, err := app.GetWorkspaceInfo(info.Path)
	if err != nil {
		t.Fatalf("rebinding the returned root: %v", err)
	}
	if again != info {
		t.Errorf("rebinding the returned root gave %+v, want the unchanged %+v", again, info)
	}
}

// TestGetWorkspaceInfoPathIsTheServiceAuthorizedRoot pins Path to the root
// ai.Service reports having authorized, rather than to any canonicalization
// App performs for itself. Binding through a symlink separates the caller's
// input from the authorized root, and the comparison target is the service's
// own return: a rebind of the live incarnation hands back the root stored on
// the binding, so this asserts Path equals what the backend actually holds.
func TestGetWorkspaceInfoPathIsTheServiceAuthorizedRoot(t *testing.T) {
	app := newGolemApp(t)
	target := t.TempDir()
	link := filepath.Join(t.TempDir(), "repo-link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatalf("Symlink: %v", err)
	}

	info, err := app.GetWorkspaceInfo(link)
	if err != nil {
		t.Fatalf("GetWorkspaceInfo: %v", err)
	}
	if info.Path == link {
		t.Fatalf("Path = %q, want the resolved root rather than the caller's input", link)
	}

	// Same root, so this is the same-incarnation refresh: the returned root is
	// the one recorded when GetWorkspaceInfo bound it, not a fresh derivation.
	identity, authorized, err := app.aiService.BindRepository(link)
	if err != nil {
		t.Fatalf("BindRepository: %v", err)
	}
	if info.Path != authorized {
		t.Errorf("Path = %q, want the service-authorized root %q", info.Path, authorized)
	}
	if info.Name != filepath.Base(authorized) {
		t.Errorf("Name = %q, want %q", info.Name, filepath.Base(authorized))
	}
	if info.RepoKey != identity.RepoKey || info.RepoEpoch != identity.RepoEpoch {
		t.Errorf("identity = {%q %d}, want the service's {%q %d}",
			info.RepoKey, info.RepoEpoch, identity.RepoKey, identity.RepoEpoch)
	}
}

func TestGetWorkspaceInfoRebindKeepsEpochAndUnbindAdvancesIt(t *testing.T) {
	app := newGolemApp(t)
	repo := t.TempDir()

	first, err := app.GetWorkspaceInfo(repo)
	if err != nil {
		t.Fatalf("first bind: %v", err)
	}
	again, err := app.GetWorkspaceInfo(repo)
	if err != nil {
		t.Fatalf("repeated bind: %v", err)
	}
	if again.RepoEpoch != first.RepoEpoch {
		t.Errorf("repeated bind epoch = %d, want the unchanged %d", again.RepoEpoch, first.RepoEpoch)
	}
	if again.RepoKey != first.RepoKey {
		t.Errorf("repeated bind key = %q, want %q", again.RepoKey, first.RepoKey)
	}

	empty, err := app.GetWorkspaceInfo("")
	if err != nil {
		t.Fatalf("unbind returned an error: %v", err)
	}
	if empty != (WorkspaceInfo{}) {
		t.Errorf("unbind returned %+v, want zero values", empty)
	}

	rebound, err := app.GetWorkspaceInfo(repo)
	if err != nil {
		t.Fatalf("rebind: %v", err)
	}
	if rebound.RepoEpoch <= first.RepoEpoch {
		t.Errorf("rebind epoch = %d, want an advance past %d", rebound.RepoEpoch, first.RepoEpoch)
	}
	if rebound.RepoKey != first.RepoKey {
		t.Errorf("rebind key = %q, want the same root digest %q", rebound.RepoKey, first.RepoKey)
	}

	// The stale epoch must no longer authorize anything.
	stale, err := app.GetGolemStatus(ai.StatusRequest{RepoEpoch: first.RepoEpoch, WorkspaceID: "project"})
	if err != nil {
		t.Fatalf("stale status transport error: %v", err)
	}
	if stale.Available {
		t.Error("stale-epoch status reported Available")
	}
	if stale.InitError != "The Golem request is invalid or stale." {
		t.Errorf("stale status InitError = %q, want the stale-request message", stale.InitError)
	}
	_, err = app.RunGolemTurn(ai.TurnRequest{
		Identity: ai.RunIdentity{
			RepoEpoch:      first.RepoEpoch,
			WorkspaceID:    "project",
			ConversationID: ai.ConversationID(first.RepoKey, "project"),
			RunID:          golemRunID,
		},
		Message: "hello",
	})
	if err == nil {
		t.Fatal("stale-epoch turn was admitted")
	}
	if err.Error() != "The Golem request is invalid or stale." {
		t.Errorf("stale turn error = %q, want the stale-request message", err.Error())
	}
}

func TestGolemStatusNeverReturnsARepositoryRoot(t *testing.T) {
	app := newGolemApp(t)
	repo := t.TempDir()
	info, err := app.GetWorkspaceInfo(repo)
	if err != nil {
		t.Fatalf("GetWorkspaceInfo: %v", err)
	}

	status, err := app.GetGolemStatus(ai.StatusRequest{RepoEpoch: info.RepoEpoch, WorkspaceID: "project"})
	if err != nil {
		t.Fatalf("GetGolemStatus: %v", err)
	}
	if status.ActiveRuns == nil {
		t.Error("ActiveRuns is nil, want a non-nil slice")
	}
	if status.Identity.RepoEpoch != info.RepoEpoch || status.Identity.WorkspaceID != "project" {
		t.Errorf("Identity = %+v, want the requested epoch/workspace", status.Identity)
	}
	if want := ai.ConversationID(info.RepoKey, "project"); status.Identity.ConversationID != want {
		t.Errorf("ConversationID = %q, want the deterministic %q", status.Identity.ConversationID, want)
	}

	encoded, err := json.Marshal(status)
	if err != nil {
		t.Fatalf("marshal status: %v", err)
	}
	for _, forbidden := range []string{info.Path, repo, filepath.Dir(info.Path)} {
		if strings.Contains(string(encoded), forbidden) {
			t.Errorf("status JSON leaked %q: %s", forbidden, encoded)
		}
	}
}

func TestGolemPermissionsCurrentWorkspaceOnly(t *testing.T) {
	app := newGolemApp(t)
	info, err := app.GetWorkspaceInfo(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	id := ai.ConversationIdentity{RepoEpoch: info.RepoEpoch, WorkspaceID: "project", ConversationID: ai.ConversationID(info.RepoKey, "project")}
	p, err := app.GetGolemPermissions(id)
	if err != nil || p.Workspace != info.Path || p.Mode != "inspect" {
		t.Fatalf("GetGolemPermissions(project) = %+v, %v, want Inspect at %q", p, err, info.Path)
	}
	id.WorkspaceID = golemMarker
	if p, err := app.GetGolemPermissions(id); err == nil || strings.Contains(err.Error(), golemMarker) || p.Workspace != "" {
		t.Errorf("GetGolemPermissions(unbound) = %+v, %v, want a fixed rejection", p, err)
	}
	if got, err := new(App).ProbeGolemSandbox(false); err == nil || got != "" {
		t.Errorf("ProbeGolemSandbox(before startup) = %q, %v, want unavailable", got, err)
	}
}

// The Golem methods must never let a caller redirect the repository root or
// the provider endpoint through the Wails surface.
func TestGolemMethodSignaturesCarryStructsUnchanged(t *testing.T) {
	appType := reflect.TypeOf(&App{})
	errorType := reflect.TypeOf((*error)(nil)).Elem()
	cases := []struct {
		method string
		in     reflect.Type
		out    reflect.Type
	}{
		{"GetWorkspaceInfo", reflect.TypeOf(""), reflect.TypeOf(WorkspaceInfo{})},
		{"GetGolemStatus", reflect.TypeOf(ai.StatusRequest{}), reflect.TypeOf(ai.Status{})},
		{"GetGolemPermissions", reflect.TypeOf(ai.ConversationIdentity{}), reflect.TypeOf(ai.InspectPermissions{})},
		{"ProbeGolemSandbox", reflect.TypeOf(false), reflect.TypeOf("")},
		{"RunGolemTurn", reflect.TypeOf(ai.TurnRequest{}), reflect.TypeOf(ai.TurnAdmission{})},
		{"CancelGolemRun", reflect.TypeOf(ai.RunIdentity{}), reflect.TypeOf(false)},
		// The provider name only orders the retry: it is the projection's own.
		{"RetryGolemCredentials", reflect.TypeOf(""), reflect.TypeOf(ai.SettingsProjection{})},
	}
	for _, tc := range cases {
		method, ok := appType.MethodByName(tc.method)
		if !ok {
			t.Errorf("App has no method %s", tc.method)
			continue
		}
		signature := method.Type
		if signature.NumIn() != 2 || signature.In(1) != tc.in {
			t.Errorf("%s takes %v, want exactly (%v)", tc.method, signature, tc.in)
			continue
		}
		if signature.NumOut() != 2 || signature.Out(0) != tc.out || signature.Out(1) != errorType {
			t.Errorf("%s returns %v, want (%v, error)", tc.method, signature, tc.out)
		}
	}

	// The reset names a conversation and either clears it or refuses: its
	// only result is the error.
	if method, ok := appType.MethodByName("ResetGolemConversation"); !ok {
		t.Error("App has no method ResetGolemConversation")
	} else if signature := method.Type; signature.NumIn() != 2 ||
		signature.In(1) != reflect.TypeOf(ai.ConversationIdentity{}) ||
		signature.NumOut() != 1 || signature.Out(0) != errorType {
		t.Errorf("ResetGolemConversation is %v, want (ai.ConversationIdentity) error", signature)
	}

	// Request types carry identity only. ai.Status/ai.TurnAdmission may expose
	// the resolved ProviderDestination, but nothing a caller supplies may.
	forbidden := []string{"path", "root", "dir", "endpoint", "url", "host", "key", "token"}
	for _, requestType := range []reflect.Type{
		reflect.TypeOf(ai.StatusRequest{}),
		reflect.TypeOf(ai.TurnRequest{}),
		reflect.TypeOf(ai.RunIdentity{}),
		reflect.TypeOf(ai.ConversationIdentity{}),
	} {
		for i := range requestType.NumField() {
			name := strings.ToLower(requestType.Field(i).Name)
			for _, bad := range forbidden {
				if strings.Contains(name, bad) {
					t.Errorf("%s.%s accepts a %s from the frontend",
						requestType.Name(), requestType.Field(i).Name, bad)
				}
			}
		}
	}

	// The two settings methods take no input at all: nothing a caller supplies
	// can influence discovery, and the projection is the only output.
	zeroInput := []struct {
		method string
		out    reflect.Type
	}{
		{"GetGolemSettings", reflect.TypeOf(ai.SettingsProjection{})},
		{"ReloadGolemSettings", reflect.TypeOf(ai.SettingsReloadResult{})},
	}
	for _, tc := range zeroInput {
		method, ok := appType.MethodByName(tc.method)
		if !ok {
			t.Errorf("App has no method %s", tc.method)
			continue
		}
		signature := method.Type
		if signature.NumIn() != 1 {
			t.Errorf("%s takes arguments (%v); it must take none", tc.method, signature)
			continue
		}
		if signature.NumOut() != 2 || signature.Out(0) != tc.out || signature.Out(1) != errorType {
			t.Errorf("%s returns %v, want (%v, error)", tc.method, signature, tc.out)
		}
	}

	// Settings RESPONSE types may expose endpoints (like ProviderDestination)
	// but never paths, roots, keys, or tokens. ProviderProjection.KeyMigratable
	// is a boolean eligibility flag, never a credential value.
	forbiddenResponse := []string{"path", "root", "dir", "key", "token"}
	for _, responseType := range []reflect.Type{
		reflect.TypeOf(ai.SettingsProjection{}),
		reflect.TypeOf(ai.SettingsReloadResult{}),
		reflect.TypeOf(ai.RouteProjection{}),
		reflect.TypeOf(ai.ModelProjection{}),
		reflect.TypeOf(ai.CapabilityFacts{}),
		reflect.TypeOf(ai.ProviderProjection{}),
		reflect.TypeOf(ai.Diagnostic{}),
	} {
		for i := range responseType.NumField() {
			field := responseType.Field(i)
			if responseType.Name() == "ProviderProjection" && field.Name == "KeyMigratable" && field.Type.Kind() == reflect.Bool {
				continue
			}
			name := strings.ToLower(field.Name)
			for _, bad := range forbiddenResponse {
				if strings.Contains(name, bad) {
					t.Errorf("%s.%s would carry a %s across the settings boundary",
						responseType.Name(), field.Name, bad)
				}
			}
		}
	}
}

// The settings methods share the same pre-startup guard as the other
// Golem-bound methods: no service means the fixed unavailable projection, not
// a nil-pointer panic.
func TestGolemSettingsMethodsUninitializedService(t *testing.T) {
	app := &App{}
	if _, err := app.GetGolemSettings(); err == nil || err.Error() != "Golem is unavailable." {
		t.Fatalf("GetGolemSettings uninitialized = %v", err)
	}
	if _, err := app.ReloadGolemSettings(); err == nil || err.Error() != "Golem is unavailable." {
		t.Fatalf("ReloadGolemSettings uninitialized = %v", err)
	}
	if _, err := app.RetryGolemCredentials(""); err == nil || err.Error() != "Golem is unavailable." {
		t.Fatalf("RetryGolemCredentials uninitialized = %v", err)
	}
}

// Every error each of these five struct-carrying Wails methods returns is a
// fixed public projection: no absolute root, no config or consent path, no
// credential text. The two zero-input settings methods carry the same
// guarantee, checked separately above and by the golemError-routing tests
// below.
func TestGolemWailsMethodsReturnOnlyFixedPublicErrors(t *testing.T) {
	app := newGolemApp(t)
	leaky := filepath.Join(t.TempDir(), golemMarker, "no-such-repository")
	notStarted := &App{}

	// A second app bound to a live root whose canonical path carries the
	// marker. The unbound cases below cannot leak a root that does not exist;
	// these can, so the stale-request projections are checked against one.
	markerApp := newGolemApp(t)
	markerRoot := filepath.Join(t.TempDir(), golemMarker)
	if err := os.Mkdir(markerRoot, 0o700); err != nil {
		t.Fatalf("mkdir marker root: %v", err)
	}
	bound, err := markerApp.GetWorkspaceInfo(markerRoot)
	if err != nil {
		t.Fatalf("bind marker root: %v", err)
	}
	if !strings.Contains(bound.Path, golemMarker) {
		t.Fatalf("bound root %q lost the marker; the leak assertions would be vacuous", bound.Path)
	}
	staleEpoch := bound.RepoEpoch + 1
	staleIdentity := ai.RunIdentity{
		RepoEpoch:      staleEpoch,
		WorkspaceID:    "project",
		ConversationID: ai.ConversationID(bound.RepoKey, "project"),
		RunID:          golemRunID,
	}

	cases := []struct {
		name string
		call func() error
		want string
	}{
		{
			name: "GetWorkspaceInfo on an unresolvable root",
			call: func() error { _, err := app.GetWorkspaceInfo(leaky); return err },
			want: "The Golem workspace is unavailable.",
		},
		{
			name: "GetGolemStatus before startup",
			call: func() error { _, err := notStarted.GetGolemStatus(ai.StatusRequest{}); return err },
			want: "Golem is unavailable.",
		},
		{
			name: "GetGolemPermissions before startup",
			call: func() error { _, err := notStarted.GetGolemPermissions(ai.ConversationIdentity{}); return err },
			want: "Golem is unavailable.",
		},
		{
			name: "GetGolemPermissions with no repository bound",
			call: func() error {
				_, err := app.GetGolemPermissions(ai.ConversationIdentity{
					RepoEpoch: 99, WorkspaceID: "project", ConversationID: "golem-unbound",
				})
				return err
			},
			want: "The Golem workspace is unavailable.",
		},
		{
			name: "GetGolemPermissions against a stale epoch of a marker-bearing root",
			call: func() error {
				_, err := markerApp.GetGolemPermissions(ai.ConversationIdentity{
					RepoEpoch:      staleIdentity.RepoEpoch,
					WorkspaceID:    staleIdentity.WorkspaceID,
					ConversationID: staleIdentity.ConversationID,
				})
				return err
			},
			want: "The Golem request is invalid or stale.",
		},
		{
			name: "ProbeGolemSandbox before startup",
			call: func() error { _, err := notStarted.ProbeGolemSandbox(false); return err },
			want: "Golem is unavailable.",
		},
		{
			name: "RunGolemTurn with no repository bound",
			call: func() error {
				_, err := app.RunGolemTurn(ai.TurnRequest{
					Identity: ai.RunIdentity{
						RepoEpoch: 99, WorkspaceID: "project",
						ConversationID: "golem-unbound", RunID: golemRunID,
					},
					Message: "hello",
				})
				return err
			},
			want: "The Golem workspace is unavailable.",
		},
		{
			name: "CancelGolemRun for an unknown run",
			call: func() error {
				_, err := app.CancelGolemRun(ai.RunIdentity{
					RepoEpoch: 99, WorkspaceID: "project",
					ConversationID: "golem-unbound", RunID: golemRunID,
				})
				return err
			},
			want: "The Golem request is invalid or stale.",
		},
		{
			name: "RunGolemTurn against a stale epoch of a marker-bearing root",
			call: func() error {
				_, err := markerApp.RunGolemTurn(ai.TurnRequest{Identity: staleIdentity, Message: "hello"})
				return err
			},
			want: "The Golem request is invalid or stale.",
		},
		{
			name: "CancelGolemRun against a stale epoch of a marker-bearing root",
			call: func() error {
				_, err := markerApp.CancelGolemRun(staleIdentity)
				return err
			},
			want: "The Golem request is invalid or stale.",
		},
		{
			name: "ResetGolemConversation before startup",
			call: func() error { return notStarted.ResetGolemConversation(ai.ConversationIdentity{}) },
			want: "Golem is unavailable.",
		},
		{
			name: "ResetGolemConversation against a stale epoch of a marker-bearing root",
			call: func() error {
				return markerApp.ResetGolemConversation(ai.ConversationIdentity{
					RepoEpoch:      staleIdentity.RepoEpoch,
					WorkspaceID:    staleIdentity.WorkspaceID,
					ConversationID: staleIdentity.ConversationID,
				})
			},
			want: "The Golem request is invalid or stale.",
		},
		{
			name: "GetWorkspaceInfo on an unresolvable child of a marker-bearing root",
			call: func() error {
				_, err := markerApp.GetWorkspaceInfo(filepath.Join(bound.Path, "no-such-child"))
				return err
			},
			want: "The Golem workspace is unavailable.",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := tc.call()
			if err == nil {
				t.Fatal("expected a rejection, got nil")
			}
			var public ai.PublicError
			if !errors.As(err, &public) {
				t.Fatalf("error type = %T, want ai.PublicError", err)
			}
			if err.Error() != tc.want {
				t.Errorf("message = %q, want %q", err.Error(), tc.want)
			}
			if !golemPublicMessages[err.Error()] {
				t.Errorf("message %q is not on the fixed public allowlist", err.Error())
			}
			assertNoGolemLeak(t, err.Error(), leaky, bound.Path)
			encoded, marshalErr := json.Marshal(err.Error())
			if marshalErr != nil {
				t.Fatalf("marshal error string: %v", marshalErr)
			}
			assertNoGolemLeak(t, string(encoded), leaky, bound.Path)
		})
	}
}

// The helper is the single seal: whatever raw cause reaches it, only the fixed
// projection leaves. The synthetic causes below exist to prove the Wails side
// is sealed, not because the app ever logs credentials on purpose.
func TestGolemErrorProjectsRawCausesToFixedMessages(t *testing.T) {
	app := &App{}
	separator := string(filepath.Separator)
	root := filepath.Join(separator, "Users", "dev", "repo")
	config := filepath.Join(root, ".config", "go-llm", "models.json")
	consent := filepath.Join(separator, "Users", "dev", ".firn", "golem-consent.json")

	cases := []struct {
		name  string
		cause error
		want  string
	}{
		{
			name:  "config missing",
			cause: fmt.Errorf("%w: reading %s (key %s)", ai.ErrAgentConfigMissing, config, golemMarker),
			want:  "Golem configuration was not found.",
		},
		{
			name:  "consent unavailable",
			cause: fmt.Errorf("%w: writing %s under %s (key %s)", ai.ErrConsentUnavailable, consent, root, golemMarker),
			want:  golemConsentDegraded,
		},
		{
			name:  "run failed",
			cause: fmt.Errorf("%w: provider call from %s failed (key %s)", ai.ErrRunFailed, root, golemMarker),
			want:  "The Golem run failed.",
		},
		{
			name:  "unrecognized cause takes the catch-all",
			cause: fmt.Errorf("dial tcp: %s rejected key %s", root, golemMarker),
			want:  "Golem is unavailable.",
		},
		{
			name:  "already public errors keep their selected message",
			cause: ai.PublicError{Code: "config_invalid", Message: "Golem configuration is invalid."},
			want:  "Golem configuration is invalid.",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := app.golemError(tc.cause)
			if got == nil {
				t.Fatal("golemError returned nil for a non-nil cause")
			}
			if got.Error() != tc.want {
				t.Errorf("message = %q, want %q", got.Error(), tc.want)
			}
			assertNoGolemLeak(t, got.Error(), root, config, consent)
			var public ai.PublicError
			if !errors.As(got, &public) {
				t.Fatalf("type = %T, want ai.PublicError", got)
			}
			// The code is a host-side classification; concatenating it into the
			// user-visible message would widen the boundary for no benefit.
			if strings.Contains(got.Error(), public.Code) {
				t.Errorf("message %q embeds the internal code %q", got.Error(), public.Code)
			}
		})
	}

	if got := app.golemError(nil); got != nil {
		t.Errorf("golemError(nil) = %v, want nil", got)
	}
}

// Every error result of the Wails Golem methods is a golemError call. Three of
// them receive only already-projected ai errors today, so returning one raw
// would change no message — the seal would simply be gone the first time an
// App-constructed cause appeared. This pins it structurally, including the
// branch that no reachable input exercises. The method list is derived from
// the source, so every aiService-touching method is covered the day it is
// written — six today, more tomorrow.
func TestGolemWailsMethodsReturnErrorsOnlyThroughGolemError(t *testing.T) {
	fset, files := golemPackageFiles(t)

	methods := golemWailsMethods(files)
	// Sixteen bound Golem methods today: the four struct-carrying chat methods,
	// the error-only conversation reset, the two zero-input settings reads, the
	// five §5.2 write-side bindings, the two profile-library calls, and the two
	// grant-only approval calls.
	// The floor stays below that on purpose — fewer than six means the
	// derivation itself broke, and everything below it would pass vacuously.
	if len(methods) < 6 {
		t.Fatalf("derived %d exported App methods using the Golem service (%v), want at least 6 (sixteen expected today)",
			len(methods), golemSortedNames(methods))
	}

	for _, name := range golemSortedNames(methods) {
		sealed := 0
		ast.Inspect(methods[name].Body, func(node ast.Node) bool {
			ret, ok := node.(*ast.ReturnStmt)
			if !ok || len(ret.Results) == 0 {
				return true
			}
			last := ret.Results[len(ret.Results)-1]
			if identifier, ok := last.(*ast.Ident); ok && identifier.Name == "nil" {
				return true
			}
			if call, ok := last.(*ast.CallExpr); ok {
				if selector, ok := call.Fun.(*ast.SelectorExpr); ok && selector.Sel.Name == "golemError" {
					sealed++
					return true
				}
			}
			t.Errorf("%s returns %s as its error result; every error must pass through golemError",
				name, golemNodeText(t, fset, last))
			return true
		})
		// Counting golemError returns specifically, not returns in general:
		// deleting a method's error path outright would still leave returns
		// behind, and the floor is meant to mean "this method still routes its
		// errors through the seal".
		if sealed == 0 {
			t.Errorf("%s routes no error through golemError; the seal is gone from it", name)
		}
	}
}

// golemError is the only host-side record of a raw Golem cause: the raw text —
// credential marker and all — reaches the log, and only the fixed projection is
// returned. A method returning its error without the helper loses the log line.
func TestGolemWailsMethodsHostLogRawCausesWithoutReturningThem(t *testing.T) {
	app := newGolemApp(t)
	leaky := filepath.Join(t.TempDir(), golemMarker, "no-such-repository")
	notStarted := &App{}
	unknownRun := ai.RunIdentity{
		RepoEpoch: 99, WorkspaceID: "project",
		ConversationID: "golem-unbound", RunID: golemRunID,
	}

	for _, tc := range []struct {
		name string
		call func() error
		// wantRaw is raw cause text that must reach the host log, if the cause
		// carries any; the projection returned to the UI must never contain it.
		wantRaw string
	}{
		{
			name:    "GetWorkspaceInfo",
			call:    func() error { _, err := app.GetWorkspaceInfo(leaky); return err },
			wantRaw: golemMarker,
		},
		{
			name: "GetGolemStatus",
			call: func() error { _, err := notStarted.GetGolemStatus(ai.StatusRequest{}); return err },
		},
		{
			name: "RunGolemTurn",
			call: func() error {
				_, err := app.RunGolemTurn(ai.TurnRequest{Identity: unknownRun, Message: "hello"})
				return err
			},
		},
		{
			name: "CancelGolemRun",
			call: func() error { _, err := app.CancelGolemRun(unknownRun); return err },
		},
		{
			name: "ResetGolemConversation",
			call: func() error {
				return app.ResetGolemConversation(ai.ConversationIdentity{
					RepoEpoch:      unknownRun.RepoEpoch,
					WorkspaceID:    unknownRun.WorkspaceID,
					ConversationID: unknownRun.ConversationID,
				})
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			logged := captureGolemLog(t)
			err := tc.call()
			if err == nil {
				t.Fatal("expected a rejection, got nil")
			}
			if !strings.Contains(logged(), golemLogPrefix) {
				t.Errorf("host log %q carries no %q line: the error never passed through golemError",
					logged(), golemLogPrefix)
			}
			if tc.wantRaw != "" && !strings.Contains(logged(), tc.wantRaw) {
				t.Errorf("host log %q dropped the raw cause %q", logged(), tc.wantRaw)
			}
			if !golemPublicMessages[err.Error()] {
				t.Errorf("message %q is not on the fixed public allowlist", err.Error())
			}
			assertNoGolemLeak(t, err.Error(), leaky)
		})
	}
}

// A missing home directory must not fall back to a relative .firn, must leave
// Local chat usable, and must report Remote consent as explicitly degraded.
func TestGolemStartupWithoutFirnDirDegradesRemoteConsent(t *testing.T) {
	t.Setenv("HOME", "")
	t.Setenv("GO_LLM_CONFIG", "")
	repo := t.TempDir()
	cwd := t.TempDir()
	t.Chdir(cwd)

	app := NewApp()
	if app.firnDir != "" {
		t.Fatalf("firnDir = %q, want empty when the home directory is unavailable", app.firnDir)
	}
	app.emitFn = func(string, any) {}
	app.startup(context.Background())
	t.Cleanup(app.closeAIService)

	info, err := app.GetWorkspaceInfo(repo)
	if err != nil {
		t.Fatalf("GetWorkspaceInfo: %v", err)
	}
	status, err := app.GetGolemStatus(ai.StatusRequest{RepoEpoch: info.RepoEpoch, WorkspaceID: "project"})
	if err != nil {
		t.Fatalf("GetGolemStatus: %v", err)
	}
	if !golemHasWarning(status, golemConsentDegraded) {
		t.Errorf("Warnings = %v, want the Remote consent degradation notice", status.Warnings)
	}
	// Nothing at all lands in the process CWD. Naming the artifacts instead
	// would miss most of them: without the firnDir guard the consent path is
	// the bare relative "golem-consent.json", so the hazard is a file beside
	// the working directory rather than a .firn under it.
	entries, err := os.ReadDir(cwd)
	if err != nil {
		t.Fatalf("read CWD: %v", err)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, entry := range entries {
			names = append(names, entry.Name())
		}
		t.Errorf("startup wrote %v into the process CWD, want nothing", names)
	}
}

// The consent store lives at exactly <firnDir>/golem-consent.json: an unusable
// file at that path must degrade Remote consent, and a clean home must not.
func TestGolemStartupUsesConsentPathUnderFirnDir(t *testing.T) {
	t.Setenv("GO_LLM_CONFIG", "")

	poisoned := t.TempDir()
	firnDir := filepath.Join(poisoned, ".firn")
	if err := os.MkdirAll(firnDir, 0o700); err != nil {
		t.Fatalf("mkdir .firn: %v", err)
	}
	// Invalid content fails the store closed on every OS, so the exact filename
	// stays pinned on Windows too, where mode-bit poisoning would not apply.
	consentPath := filepath.Join(firnDir, "golem-consent.json")
	if err := os.WriteFile(consentPath, []byte(`{"version":`), 0o600); err != nil {
		t.Fatalf("write consent file: %v", err)
	}

	for _, tc := range []struct {
		name         string
		home         string
		wantDegraded bool
	}{
		{name: "unreadable consent state at the expected path", home: poisoned, wantDegraded: true},
		{name: "clean home", home: t.TempDir(), wantDegraded: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("HOME", tc.home)
			app := NewApp()
			if want := filepath.Join(tc.home, ".firn"); app.firnDir != want {
				t.Fatalf("firnDir = %q, want %q", app.firnDir, want)
			}
			app.emitFn = func(string, any) {}
			app.startup(context.Background())
			t.Cleanup(app.closeAIService)

			info, err := app.GetWorkspaceInfo(t.TempDir())
			if err != nil {
				t.Fatalf("GetWorkspaceInfo: %v", err)
			}
			status, err := app.GetGolemStatus(ai.StatusRequest{RepoEpoch: info.RepoEpoch, WorkspaceID: "project"})
			if err != nil {
				t.Fatalf("GetGolemStatus: %v", err)
			}
			if got := golemHasWarning(status, golemConsentDegraded); got != tc.wantDegraded {
				t.Errorf("degraded = %v, want %v (warnings %v)", got, tc.wantDegraded, status.Warnings)
			}
		})
	}
}

// A watched policy manifest reloads in place and announces a payload-free
// status change; every other file event does neither.
func TestGolemWatchEventReloadsPolicyOnlyForWatchedManifests(t *testing.T) {
	app := newGolemApp(t)
	info := bindGolemRepo(t, app)

	sink := &golemEventSink{}
	app.emitFn = sink.emit

	manifest := filepath.Join(info.Path, "ai-kit.yaml")
	app.handleWatchEvent(watcher.FileEvent{Path: manifest, Type: watcher.EventModified})

	events := sink.drain()
	if len(events) != 2 {
		t.Fatalf("manifest change emitted %d events (%+v), want file:changed then golem:status-changed",
			len(events), events)
	}
	if events[0].event != "file:changed" {
		t.Errorf("first event = %q, want file:changed emitted before the policy reload", events[0].event)
	}
	if events[1].event != ai.EventGolemStatusChanged {
		t.Errorf("second event = %q, want %q", events[1].event, ai.EventGolemStatusChanged)
	}
	if events[1].data != nil {
		t.Errorf("%s carried a payload %+v, want none", ai.EventGolemStatusChanged, events[1].data)
	}

	app.handleWatchEvent(watcher.FileEvent{
		Path: filepath.Join(info.Path, "src", "main.go"),
		Type: watcher.EventModified,
	})
	if events = sink.drain(); len(events) != 1 || events[0].event != "file:changed" {
		t.Fatalf("unrelated change emitted %+v, want only file:changed", events)
	}

	// No binding, no reload: an unbound service must not announce anything.
	if _, err := app.GetWorkspaceInfo(""); err != nil {
		t.Fatalf("unbind: %v", err)
	}
	sink.drain()
	app.handleWatchEvent(watcher.FileEvent{Path: manifest, Type: watcher.EventModified})
	if events = sink.drain(); len(events) != 1 || events[0].event != "file:changed" {
		t.Fatalf("unbound manifest change emitted %+v, want only file:changed", events)
	}
}

func TestGolemCloseAIServiceClosesAdmissionAndToleratesNoService(t *testing.T) {
	// A nil service is the pre-startup case; closing must be a no-op.
	(&App{}).closeAIService()

	app := newGolemApp(t)
	info := bindGolemRepo(t, app)

	app.closeAIService()

	_, err := app.RunGolemTurn(ai.TurnRequest{
		Identity: ai.RunIdentity{
			RepoEpoch:      info.RepoEpoch,
			WorkspaceID:    "project",
			ConversationID: ai.ConversationID(info.RepoKey, "project"),
			RunID:          golemRunID,
		},
		Message: "hello",
	})
	if err == nil {
		t.Fatal("a closed Golem service admitted a turn")
	}
	if err.Error() != "Golem is unavailable." {
		t.Errorf("closed-service message = %q, want the catch-all", err.Error())
	}

	app.closeAIService() // idempotent
}

// startCloseDrain owns the shutdown fan-out. Search cancellation and the LSP
// shutdown have no idle-state observable, so the shape of the drain — and the
// fact that shouldQuit, the v3 quit edge, alone starts none of it — is asserted
// structurally, alongside the behavioural §5.5 rows in app_test.go.
func TestCloseDrainRunsAIShutdownAsAThirdConcurrentWorker(t *testing.T) {
	fset, files := golemPackageFiles(t)
	drain := golemFuncDecl(t, files, "startCloseDrain")

	// Each worker is a goroutine that closes its own done channel.
	closedInGoroutines := map[string]bool{}
	ast.Inspect(drain.Body, func(node ast.Node) bool {
		goStatement, ok := node.(*ast.GoStmt)
		if !ok {
			return true
		}
		ast.Inspect(goStatement.Call, func(inner ast.Node) bool {
			call, ok := inner.(*ast.CallExpr)
			if !ok || len(call.Args) != 1 {
				return true
			}
			if name, ok := call.Fun.(*ast.Ident); !ok || name.Name != "close" {
				return true
			}
			if channel, ok := call.Args[0].(*ast.Ident); ok {
				closedInGoroutines[channel.Name] = true
			}
			return true
		})
		return true
	})
	for _, worker := range []string{"runnerDone", "lspDone", "aiDone"} {
		if !closedInGoroutines[worker] {
			t.Errorf("startCloseDrain has no goroutine closing %s; want three concurrent shutdown workers", worker)
		}
	}

	// The AI worker runs the service shutdown, not something else, and the
	// drain is also what cancels in-flight searches and closes run admission.
	for _, teardown := range []string{"closeAIService", "CancelAll", "beginRunShutdown"} {
		if !golemCallsFunction(drain.Body, teardown) {
			t.Errorf("startCloseDrain never calls %s", teardown)
		}
	}

	// §5.5: the first close only asks the frontend. Nothing it does may reach
	// the teardown, which is exactly what a cancelled handshake relies on.
	shouldQuit := golemFuncDecl(t, files, "shouldQuit")
	for _, teardown := range []string{"closeAIService", "CancelAll", "beginRunShutdown", "StopAllWithReason", "ShutdownAll"} {
		if golemCallsFunction(shouldQuit.Body, teardown) {
			t.Errorf("shouldQuit calls %s directly; awaiting_frontend must start no teardown", teardown)
		}
	}

	// The outer deadline stays at two seconds and drains every worker channel.
	source := golemNodeText(t, fset, drain)
	if !strings.Contains(source, "2 * time.Second") {
		t.Error("startCloseDrain no longer bounds shutdown with the 2 s outer deadline")
	}
	for _, channel := range []string{"runnerDoneCh", "lspDoneCh", "aiDoneCh"} {
		// Declared, tested in the loop condition, and selected on.
		if strings.Count(source, channel) < 3 {
			t.Errorf("%s is not declared, tested in the loop condition, and selected on", channel)
		}
	}

	// The AI shutdown gets its own 1500 ms budget inside that deadline.
	closeAI := golemFuncDecl(t, files, "closeAIService")
	if text := golemNodeText(t, fset, closeAI); !strings.Contains(text, "1500*time.Millisecond") &&
		!strings.Contains(text, "1500 * time.Millisecond") {
		t.Error("closeAIService does not bound ai.Service.Close with a 1500 ms context")
	}
}

// captureGolemLog redirects the standard logger for the rest of the test and
// returns an accessor for everything written to it.
func captureGolemLog(t *testing.T) func() string {
	t.Helper()
	sink := &golemLogSink{}
	previous := log.Writer()
	log.SetOutput(sink)
	t.Cleanup(func() { log.SetOutput(previous) })
	return sink.String
}

// golemLogSink is readable while service goroutines are still logging.
type golemLogSink struct {
	mu    sync.Mutex
	lines bytes.Buffer
}

func (s *golemLogSink) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lines.Write(p)
}

func (s *golemLogSink) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lines.String()
}

// golemEventSink records emit calls. ai.Service is handed App.emit at startup
// and calls it from run goroutines, so the recorder a test installs must be
// safe to append to and read concurrently even when this particular test
// starts no runs.
type golemEventSink struct {
	mu     sync.Mutex
	events []golemEmitted
}

type golemEmitted struct {
	event string
	data  any
}

func (s *golemEventSink) emit(event string, data any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.events = append(s.events, golemEmitted{event: event, data: data})
}

// drain returns everything recorded since the last drain and resets the sink.
func (s *golemEventSink) drain() []golemEmitted {
	s.mu.Lock()
	defer s.mu.Unlock()
	recorded := s.events
	s.events = nil
	return recorded
}

func golemHasWarning(status ai.Status, want string) bool {
	for _, warning := range status.Warnings {
		if warning == want {
			return true
		}
	}
	return false
}

// golemPackageFiles parses every non-test source file in the package. Scanning
// the package rather than app.go by name keeps splitting app.go a free choice:
// the contracts below follow the declarations wherever they move.
func golemPackageFiles(t *testing.T) (*token.FileSet, []*ast.File) {
	t.Helper()
	paths, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatalf("glob package sources: %v", err)
	}
	fset := token.NewFileSet()
	var files []*ast.File
	for _, path := range paths {
		if strings.HasSuffix(path, "_test.go") {
			continue
		}
		parsed, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", path, err)
		}
		files = append(files, parsed)
	}
	if len(files) == 0 {
		t.Fatal("no non-test sources found in the package directory")
	}
	return fset, files
}

func golemFuncDecl(t *testing.T, files []*ast.File, name string) *ast.FuncDecl {
	t.Helper()
	for _, file := range files {
		for _, declaration := range file.Decls {
			function, ok := declaration.(*ast.FuncDecl)
			if ok && function.Name.Name == name {
				return function
			}
		}
	}
	t.Fatalf("the package has no %s function", name)
	return nil
}

// golemWailsMethods returns the exported App methods that reach the Golem
// service, keyed by name — the set that crosses the Wails boundary carrying
// ai errors.
func golemWailsMethods(files []*ast.File) map[string]*ast.FuncDecl {
	found := map[string]*ast.FuncDecl{}
	for _, file := range files {
		for _, declaration := range file.Decls {
			method, ok := declaration.(*ast.FuncDecl)
			if !ok || method.Recv == nil || method.Body == nil || !method.Name.IsExported() {
				continue
			}
			ast.Inspect(method.Body, func(node ast.Node) bool {
				if selector, ok := node.(*ast.SelectorExpr); ok && selector.Sel.Name == "aiService" {
					found[method.Name.Name] = method
				}
				return true
			})
		}
	}
	return found
}

func golemSortedNames(methods map[string]*ast.FuncDecl) []string {
	names := make([]string, 0, len(methods))
	for name := range methods {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

func golemCallsFunction(body ast.Node, name string) bool {
	found := false
	ast.Inspect(body, func(node ast.Node) bool {
		call, ok := node.(*ast.CallExpr)
		if !ok {
			return true
		}
		switch fun := call.Fun.(type) {
		case *ast.SelectorExpr:
			if fun.Sel.Name == name {
				found = true
			}
		case *ast.Ident:
			if fun.Name == name {
				found = true
			}
		}
		return true
	})
	return found
}

// golemNodeText renders node back to Go source.
func golemNodeText(t *testing.T, fset *token.FileSet, node ast.Node) string {
	t.Helper()
	var buf bytes.Buffer
	if err := printer.Fprint(&buf, fset, node); err != nil {
		t.Fatalf("print node: %v", err)
	}
	return buf.String()
}

func assertNoGolemLeak(t *testing.T, text string, forbidden ...string) {
	t.Helper()
	if strings.Contains(text, golemMarker) {
		t.Errorf("%q leaked the credential marker", text)
	}
	for _, secret := range forbidden {
		if secret != "" && strings.Contains(text, secret) {
			t.Errorf("%q leaked %q", text, secret)
		}
	}
}

// ---------------------------------------------------------------------------
// Settings writes (spec §5.2/§5.5/§5.6): the seven write-side bindings.
// ---------------------------------------------------------------------------

// golemTargetConfigJSON is a valid, floor-satisfying local target: the agent
// role carries every agent-floor capability, so a write against it is refused
// for contract reasons only — never because the fixture was unusable.
const golemTargetConfigJSON = `{
  "providers": {"ollama": {"base_url": "http://localhost:11434"}},
  "models": {"agent": {"name": "agent-model", "provider": "ollama", "type": "dense",
                       "capabilities": ["chat", "stream", "tool_call"]}},
  "defaults": {"agent": "agent", "chat": "agent"}
}`

// golemNoRevision is a well-formed revision that cannot be the staged target's,
// so an Apply carrying it is refused before any mutation.
const golemNoRevision = "0000000000000000000000000000000000000000000000000000000000000000"

// stageGolemTarget makes body the active go-llm target for this test, with
// every other discovery location pointed at a throwaway home first.
func stageGolemTarget(t *testing.T, body string) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	t.Setenv("AppData", filepath.Join(home, "AppData", "Roaming"))
	path := filepath.Join(t.TempDir(), "models.json")
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatalf("write models.json: %v", err)
	}
	t.Setenv("GO_LLM_CONFIG", path)
	return path
}

// newGolemAppWithTarget is newGolemApp against a staged configuration target
// instead of the deliberately empty one.
func newGolemAppWithTarget(t *testing.T, body string) (*App, string) {
	t.Helper()
	path := stageGolemTarget(t, body)
	app := NewApp()
	app.emitFn = func(string, any) {}
	app.startup(context.Background())
	if app.aiService == nil {
		t.Fatal("startup did not create the Golem service")
	}
	app.aiService.SetCredentialStore(newMemCredentialStore())
	t.Cleanup(app.closeAIService)
	return app, path
}

// The seven write-side bindings carry the ai contract types unchanged: nothing
// in app.go may widen, narrow, or re-shape what the frontend sends or sees.
func TestGolemSettingsWriteMethodSignatures(t *testing.T) {
	appType := reflect.TypeOf(&App{})
	errorType := reflect.TypeOf((*error)(nil)).Elem()
	for _, tc := range []struct {
		method string
		in     reflect.Type
		out    reflect.Type
	}{
		{"ApplyGolemSettings", reflect.TypeOf(ai.SettingsApplyRequest{}), reflect.TypeOf(ai.SettingsApplyResult{})},
		{"CreateGolemSettings", reflect.TypeOf(ai.SettingsApplyRequest{}), reflect.TypeOf(ai.SettingsApplyResult{})},
		{"ConfirmGolemSettingsApply", reflect.TypeOf(ai.ConfirmSettingsApplyRequest{}), reflect.TypeOf(ai.SettingsApplyResult{})},
		// Cancel's input IS the opaque challenge token; its result is the single
		// idempotent success variant.
		{"CancelGolemSettingsApply", reflect.TypeOf(""), reflect.TypeOf(ai.CancelSettingsApplyResult{})},
		{"LoadGolemProfile", reflect.TypeOf(""), reflect.TypeOf(ai.GolemProfileLoadResult{})},
		// Prepare is Call 1 of the grant-only approval flow and takes no input at
		// all; a nil tc.in marks that zero-input case below.
		{"PrepareGolemDestinationGrants", nil, reflect.TypeOf(ai.DestinationGrantsResult{})},
		// Confirm's input IS the opaque challenge token, like Cancel above.
		{"ConfirmGolemDestinationGrants", reflect.TypeOf(""), reflect.TypeOf(ai.DestinationGrantsResult{})},
	} {
		method, ok := appType.MethodByName(tc.method)
		if !ok {
			t.Errorf("App has no method %s", tc.method)
			continue
		}
		signature := method.Type
		if tc.in == nil {
			if signature.NumIn() != 1 {
				t.Errorf("%s takes %v, want no input", tc.method, signature)
				continue
			}
		} else if signature.NumIn() != 2 || signature.In(1) != tc.in {
			t.Errorf("%s takes %v, want exactly (%v)", tc.method, signature, tc.in)
			continue
		}
		if signature.NumOut() != 2 || signature.Out(0) != tc.out || signature.Out(1) != errorType {
			t.Errorf("%s returns %v, want (%v, error)", tc.method, signature, tc.out)
		}
	}
}

// golemBoundaryFields walks every field reachable from a boundary type and
// returns them as "Type.Field". Pointers, slices, arrays, and maps are
// followed, so a key or a path added three levels down is still seen.
func golemBoundaryFields(root reflect.Type) []string {
	seen := map[reflect.Type]bool{}
	var fields []string
	var walk func(reflect.Type)
	walk = func(typ reflect.Type) {
		for typ.Kind() == reflect.Pointer || typ.Kind() == reflect.Slice ||
			typ.Kind() == reflect.Array || typ.Kind() == reflect.Map {
			typ = typ.Elem()
		}
		if typ.Kind() != reflect.Struct || seen[typ] {
			return
		}
		seen[typ] = true
		for i := range typ.NumField() {
			field := typ.Field(i)
			if !field.IsExported() {
				continue
			}
			fields = append(fields, typ.Name()+"."+field.Name)
			walk(field.Type)
		}
	}
	walk(root)
	return fields
}

// Per-type allowlists, not a blanket substring ban. Endpoints are projected on
// purpose (§5.4) and the request-only key map is the one way a credential ever
// travels, so the contract is stated as the EXACT set of fields allowed to
// carry each sensitive word — anything else, anywhere in the reachable graph,
// is a leak.
func TestGolemWriteBoundaryPerTypeAllowlists(t *testing.T) {
	// Every type that crosses the boundary in either direction, including the
	// run-path event/status records that must never gain a key.
	roots := []reflect.Type{
		reflect.TypeOf(ai.SettingsApplyRequest{}),
		reflect.TypeOf(ai.ConfirmSettingsApplyRequest{}),
		reflect.TypeOf(ai.SettingsApplyResult{}),
		reflect.TypeOf(ai.CancelSettingsApplyResult{}),
		reflect.TypeOf(ai.DestinationGrantsResult{}),
		reflect.TypeOf(ai.GolemProfileLoadResult{}),
		reflect.TypeOf(ai.SettingsProjection{}),
		reflect.TypeOf(ai.SettingsReloadResult{}),
		reflect.TypeOf(ai.Status{}),
		reflect.TypeOf(ai.TurnAdmission{}),
		reflect.TypeOf(ai.RelayedEvent{}),
		reflect.TypeOf(ai.RunStatusEvent{}),
		reflect.TypeOf(WorkspaceInfo{}),
	}
	found := map[string]bool{}
	for _, root := range roots {
		for _, field := range golemBoundaryFields(root) {
			found[field] = true
		}
	}
	if len(found) < 40 {
		t.Fatalf("walked only %d boundary fields; the walker broke and every check below is vacuous", len(found))
	}

	// RequestedTokens is a probe recipe's output limit. Pin both fields to
	// integer counts before allowing their exact names below.
	if reflect.TypeOf(ai.CapabilityEvidence{}.RequestedTokens).Kind() != reflect.Int ||
		reflect.TypeOf(ai.EvidenceAnswer{}.RequestedTokens).Kind() != reflect.Int {
		t.Fatal("only integer probe limits may cross as requestedTokens")
	}

	allowed := map[string]map[string]bool{
		// No CONFIGURATION location crosses in either direction. The one
		// exception is the repository root the user themselves opened, which
		// GetWorkspaceInfo has always echoed back canonicalized; it is the
		// workspace the frontend already holds, never a config or consent path.
		"path": {"WorkspaceInfo.Path": true},
		"root": {},
		"dir":  {},
		// Keys cross frontend→backend only, inside the one request map.
		// WorkspaceInfo.RepoKey is a SHA-256 digest of that root — an identity,
		// never a credential (TestGetWorkspaceInfo… pins its digest shape).
		// ProviderProjection.KeyMigratable and Change.DeleteStoredKey are
		// booleans, and SettingsApplyRequest.KeyDestination is the "store"|"file"
		// destination enum; none of the three carries a credential.
		"key": {
			"SettingsApplyRequest.Keys":           true,
			"SettingsApplyRequest.KeyDestination": true,
			"Change.DeleteStoredKey":              true,
			"ProviderProjection.KeyMigratable":    true,
			"WorkspaceInfo.RepoKey":               true,
		},
		// Consent tokens live in the challenge the backend issues, the Confirm request
		// that resends it, and nowhere else. Cancel takes its token as a bare
		// string argument, pinned by the signature test above.
		"token": {
			"ApplyChallenge.Token":                       true,
			"ConfirmSettingsApplyRequest.ChallengeToken": true,
			"CapabilityEvidence.RequestedTokens":         true,
			"EvidenceAnswer.RequestedTokens":             true,
		},
		// Endpoints are projected deliberately (§5.4).
		"endpoint": {
			"Change.Endpoint":              true,
			"ProviderProjection.Endpoint":  true,
			"ApplyDestination.Endpoint":    true,
			"ProviderDestination.Endpoint": true,
		},
	}
	for word, allowlist := range allowed {
		for field := range found {
			name := strings.ToLower(field[strings.Index(field, ".")+1:])
			if !strings.Contains(name, word) || allowlist[field] {
				continue
			}
			t.Errorf("%s carries %q across the Golem boundary; it is not on the %q allowlist", field, word, word)
		}
		// An allowlist entry that no longer names a real field would silently
		// stop protecting anything.
		for field := range allowlist {
			if !found[field] {
				t.Errorf("allowlist entry %s (%q) is not a reachable boundary field", field, word)
			}
		}
	}
}

// golemBindingParamType returns the exact type Wails decodes this binding's
// argument into. Wails builds each argument with reflect.New on the BOUND
// METHOD's own parameter type and json.Unmarshal's the raw frontend JSON into
// it (wails v2 internal/binding/boundMethod.go, ParseArgs). Deriving the type
// from the method rather than naming it is what makes the decode assertions
// below a proof about the real boundary instead of about a hand-picked struct.
func golemBindingParamType(t *testing.T, method string) reflect.Type {
	t.Helper()
	bound, ok := reflect.TypeOf(&App{}).MethodByName(method)
	if !ok {
		t.Fatalf("App has no method %s", method)
	}
	if bound.Type.NumIn() != 2 {
		t.Fatalf("%s takes %d arguments; the decode proof assumes exactly one", method, bound.Type.NumIn()-1)
	}
	return bound.Type.In(1)
}

// golemDecodeBindingArg mirrors ParseArgs for one argument.
func golemDecodeBindingArg(t *testing.T, method, raw string) (reflect.Value, error) {
	t.Helper()
	inputValue := reflect.New(golemBindingParamType(t, method))
	if err := json.Unmarshal([]byte(raw), inputValue.Interface()); err != nil {
		return reflect.Value{}, err
	}
	return inputValue.Elem(), nil
}

// golemCallBinding decodes raw frontend JSON the way Wails does and then
// invokes the bound method through reflection, as BoundMethod.Call does.
func golemCallBinding(t *testing.T, app *App, method, raw string) (any, error) {
	t.Helper()
	arg, err := golemDecodeBindingArg(t, method, raw)
	if err != nil {
		t.Fatalf("%s: the boundary rejected a valid request: %v", method, err)
	}
	out := reflect.ValueOf(app).MethodByName(method).Call([]reflect.Value{arg})
	if len(out) != 2 {
		t.Fatalf("%s returned %d values, want (result, error)", method, len(out))
	}
	var callErr error
	if !out[1].IsNil() {
		callErr = out[1].Interface().(error)
	}
	return out[0].Interface(), callErr
}

// The request types the Wails bindings decode into are the strict ones: an
// unknown field anywhere in the request is rejected by the decode step itself,
// before the method ever runs. The rows walk the nesting because each variant
// decodes through its own strict struct.
func TestGolemWriteBindingsRejectUnknownFieldsAtTheBoundary(t *testing.T) {
	app, _ := newGolemAppWithTarget(t, golemTargetConfigJSON)
	revision := golemStagedRevision(t, app)
	valid := golemApplyRequestJSON(revision, golemMarker)

	for _, tc := range []struct {
		name   string
		method string
		raw    string
	}{
		{"top-level unknown member", "ApplyGolemSettings",
			`{"targetRevision":"` + revision + `","source":{"kind":"applied"},"changes":[],"keys":{},"sneak":1}`},
		{"unknown member inside the source union", "ApplyGolemSettings",
			`{"targetRevision":"` + revision + `","source":{"kind":"applied","profileId":"curated/local"},"changes":[],"keys":{}}`},
		{"unknown member inside a change", "ApplyGolemSettings",
			`{"targetRevision":"` + revision + `","source":{"kind":"applied"},` +
				`"changes":[{"kind":"provider-key-set","name":"extra","value":"` + golemMarker + `"}],"keys":{}}`},
		{"unknown member on the create request", "CreateGolemSettings",
			`{"source":{"kind":"blank"},"changes":[],"keys":{},"targetPath":"/tmp/models.json"}`},
		{"unknown member on the confirm wrapper", "ConfirmGolemSettingsApply",
			`{"challengeToken":"tok","request":` + valid + `,"replay":true}`},
		{"unknown member inside the confirmed request", "ConfirmGolemSettingsApply",
			`{"challengeToken":"tok","request":{"targetRevision":"` + revision +
				`","source":{"kind":"applied"},"changes":[],"keys":{},"sneak":1}}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := golemDecodeBindingArg(t, tc.method, tc.raw); err == nil {
				t.Fatalf("%s accepted an unknown field: %s", tc.method, tc.raw)
			}
		})
	}

	// The same decode path accepts the contract-valid request, so the rows
	// above fail on the unknown member and not on the fixture.
	for _, method := range []string{"ApplyGolemSettings", "CreateGolemSettings"} {
		if _, err := golemDecodeBindingArg(t, method, valid); err != nil {
			t.Fatalf("%s rejected the contract-valid request: %v", method, err)
		}
	}
	if _, err := golemDecodeBindingArg(t, "ConfirmGolemSettingsApply",
		`{"challengeToken":"tok","request":`+valid+`}`); err != nil {
		t.Fatalf("ConfirmGolemSettingsApply rejected the contract-valid request: %v", err)
	}
}

// golemStagedRevision reads the active target's revision the way the frontend
// does: from the read-only projection.
func golemStagedRevision(t *testing.T, app *App) string {
	t.Helper()
	projection, err := app.GetGolemSettings()
	if err != nil {
		t.Fatalf("GetGolemSettings: %v", err)
	}
	if projection.State != "ready" || projection.Revision == "" {
		t.Fatalf("staged target projected as %+v, want a ready document with a revision", projection)
	}
	return projection.Revision
}

// golemApplyRequestJSON is the frontend's wire form of "add a local provider
// and set its API key" — the one request shape that legitimately carries a
// credential across the boundary.
func golemApplyRequestJSON(revision, key string) string {
	return `{"targetRevision":"` + revision + `","source":{"kind":"applied"},"changes":[` +
		`{"kind":"provider-add","name":"extra","endpoint":"http://localhost:11700"},` +
		`{"kind":"provider-key-set","name":"extra"}],"keys":{"extra":"` + key + `"},"keyDestination":"store"}`
}

// A key crosses frontend→backend, is applied, and never comes back: not in the
// result, not in the host log, and not in models.json when stored in the
// credential store. The applied row also proves the binding really publishes
// and writes the key to the store, so the refused row's "no bytes written" is
// not vacuous.
func TestGolemWriteBindingsApplyKeysWithoutEchoingThem(t *testing.T) {
	for _, tc := range []struct {
		name       string
		revision   func(t *testing.T, app *App) string
		wantStatus string
		wantWrite  bool
	}{
		{"a published apply", golemStagedRevision, "applied", true},
		{
			name:       "a refused apply writes nothing",
			revision:   func(*testing.T, *App) string { return golemNoRevision },
			wantStatus: "conflict",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			app, path := newGolemAppWithTarget(t, golemTargetConfigJSON)
			store := newMemCredentialStore()
			app.aiService.SetCredentialStore(store)
			before, err := os.ReadFile(path)
			if err != nil {
				t.Fatalf("read staged target: %v", err)
			}
			logged := captureGolemLog(t)

			out, callErr := golemCallBinding(t, app, "ApplyGolemSettings",
				golemApplyRequestJSON(tc.revision(t, app), golemMarker))
			if callErr != nil {
				t.Fatalf("ApplyGolemSettings: %v", callErr)
			}
			result, ok := out.(ai.SettingsApplyResult)
			if !ok {
				t.Fatalf("result type = %T, want ai.SettingsApplyResult", out)
			}
			if result.Status != tc.wantStatus {
				t.Fatalf("status = %q, want %q (%+v)", result.Status, tc.wantStatus, result)
			}

			encoded, marshalErr := json.Marshal(result)
			if marshalErr != nil {
				t.Fatalf("marshal result: %v", marshalErr)
			}
			assertNoGolemLeak(t, string(encoded), path)
			assertNoGolemLeak(t, logged())

			after, err := os.ReadFile(path)
			if err != nil {
				t.Fatalf("re-read staged target: %v", err)
			}
			if wrote := !bytes.Equal(before, after); wrote != tc.wantWrite {
				t.Fatalf("target written = %v, want %v", wrote, tc.wantWrite)
			}
			if bytes.Contains(after, []byte(golemMarker)) {
				t.Fatal("stored API key must not be written to models.json")
			}
			if tc.wantWrite && !store.containsSecret(golemMarker) {
				t.Fatal("the applied key never reached the credential store; the leak assertions above are vacuous")
			}
			if !tc.wantWrite && store.count() != 0 {
				t.Fatalf("refused apply wrote %d credential store entries, want 0", store.count())
			}
		})
	}
}

// Cancel is idempotent through the binding and never reflects the token it was
// handed; an unknown token is already cancelled.
func TestGolemCancelSettingsApplyIsIdempotent(t *testing.T) {
	app, _ := newGolemAppWithTarget(t, golemTargetConfigJSON)
	for range 2 {
		result, err := app.CancelGolemSettingsApply("never-issued-" + golemMarker)
		if err != nil {
			t.Fatalf("CancelGolemSettingsApply: %v", err)
		}
		if result.Status != "cancelled" {
			t.Fatalf("status = %q, want cancelled", result.Status)
		}
		encoded, marshalErr := json.Marshal(result)
		if marshalErr != nil {
			t.Fatalf("marshal result: %v", marshalErr)
		}
		assertNoGolemLeak(t, string(encoded))
	}
}

// LoadGolemProfile returns the closed §5.6 domain result, never a raw store
// error, and never a path.
func TestGolemLoadProfileReturnsAClosedResult(t *testing.T) {
	app, _ := newGolemAppWithTarget(t, golemTargetConfigJSON)
	for _, id := range []string{"user/does-not-exist", "not a profile id", "curated/local"} {
		result, err := app.LoadGolemProfile(id)
		if err != nil {
			t.Fatalf("LoadGolemProfile(%q): %v", id, err)
		}
		if result.Status != "loaded" && result.Status != "diagnostics" {
			t.Fatalf("LoadGolemProfile(%q) status = %q, want loaded or diagnostics", id, result.Status)
		}
		encoded, marshalErr := json.Marshal(result)
		if marshalErr != nil {
			t.Fatalf("marshal result: %v", marshalErr)
		}
		assertNoGolemLeak(t, string(encoded))
	}
}

// The write bindings share the pre-startup guard: no service means the fixed
// unavailable projection, not a nil-pointer panic.
func TestGolemWriteMethodsUninitializedService(t *testing.T) {
	app := &App{}
	calls := map[string]func() error{
		"ApplyGolemSettings":        func() error { _, err := app.ApplyGolemSettings(ai.SettingsApplyRequest{}); return err },
		"CreateGolemSettings":       func() error { _, err := app.CreateGolemSettings(ai.SettingsApplyRequest{}); return err },
		"ConfirmGolemSettingsApply": func() error { _, err := app.ConfirmGolemSettingsApply(ai.ConfirmSettingsApplyRequest{}); return err },
		"CancelGolemSettingsApply":  func() error { _, err := app.CancelGolemSettingsApply("tok"); return err },
		"LoadGolemProfile":          func() error { _, err := app.LoadGolemProfile("curated/local"); return err },
		"PrepareGolemDestinationGrants": func() error {
			_, err := app.PrepareGolemDestinationGrants()
			return err
		},
		"ConfirmGolemDestinationGrants": func() error {
			_, err := app.ConfirmGolemDestinationGrants("tok")
			return err
		},
	}
	for name, call := range calls {
		err := call()
		if err == nil {
			t.Errorf("%s uninitialized returned nil, want a rejection", name)
			continue
		}
		if err.Error() != "Golem is unavailable." {
			t.Errorf("%s uninitialized = %q, want the fixed unavailable message", name, err.Error())
		}
	}
}

// ---------------------------------------------------------------------------
// Grant-only approval (spec D13; I11): the approve flow is what unblocks a
// real run. Nothing here is mocked — one live App, one live consent store, one
// real MessageGenerator, and an HTTP stub that only answers once its
// destination is durably approved.
// ---------------------------------------------------------------------------

// golemApproveFallbackEndpoint is a fallback only the golem CLI reaches.
// ".invalid" can never resolve, so a run that reached it would fail and the
// assertions below stay honest.
const golemApproveFallbackEndpoint = "http://firn-approve-fallback.invalid"

// golemChatStubModel is the model name every fixture below configures.
const golemChatStubModel = "chat-model"

// golemChatStubHandler answers the OpenAI-compatible chat-completion endpoint,
// streaming answer as the assistant's reply, and the models listing.
func golemChatStubHandler(answer string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/models", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"data":[{"id":%q}]}`, golemChatStubModel)
	})
	mux.HandleFunc("/v1/chat/completions", func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		encoded, _ := json.Marshal(answer)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprintf(w, "data: {\"model\":%q,\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":%s},\"finish_reason\":\"stop\"}]}\n\n",
			golemChatStubModel, encoded)
		_, _ = fmt.Fprintf(w, "data: {\"model\":%q,\"choices\":[],\"usage\":{\"prompt_tokens\":2,\"completion_tokens\":2,\"total_tokens\":4}}\n\n",
			golemChatStubModel)
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	})
	return mux
}

// golemPrimaryOnlyConfigJSON routes the agent role at the served endpoint and
// nothing else.
func golemPrimaryOnlyConfigJSON(primaryURL string) string {
	return fmt.Sprintf(`{
  "providers": {"primary": {"base_url": %q, "api_format": "openai-compat", "timeout": "5s"}},
  "models": {"chat-model": {"name": "chat-model", "provider": "primary", "type": "dense",
    "context_window": 32768, "capabilities": ["chat", "stream", "tool_call"]}},
  "defaults": {"agent": "chat-model"}
}`, primaryURL)
}

// golemFallbackConfigJSON routes the agent role at the served remote, with a
// fallback that only the golem CLI would reach (#491).
func golemFallbackConfigJSON(primaryURL string) string {
	return fmt.Sprintf(`{
  "providers": {
    "primary": {"base_url": %q, "api_format": "openai-compat", "timeout": "5s"},
    "fallback": {"base_url": %q, "api_format": "openai-compat", "timeout": "5s"}
  },
  "models": {
    "chat-model": {"name": "chat-model", "provider": "primary", "type": "dense",
      "context_window": 32768, "capabilities": ["chat", "stream", "tool_call"],
      "fallbacks": ["fallback-model"]},
    "fallback-model": {"name": "fallback-model", "provider": "fallback", "type": "dense",
      "context_window": 32768, "capabilities": ["chat", "stream", "tool_call"]}
  },
  "defaults": {"agent": "chat-model"}
}`, primaryURL, golemApproveFallbackEndpoint)
}

func golemFileDigest(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", filepath.Base(path), err)
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// golemApproveGrants runs the two-call approve handshake and fails the test
// unless it reaches the terminal success; it returns the listing the user was
// shown so the caller can assert what was actually approved.
func golemApproveGrants(t *testing.T, app *App) []ai.ApplyDestination {
	t.Helper()
	prepared, err := app.PrepareGolemDestinationGrants()
	if err != nil {
		t.Fatalf("PrepareGolemDestinationGrants: %v", err)
	}
	if prepared.Status != "consent_required" || prepared.Challenge == nil {
		t.Fatalf("prepare = %+v, want consent_required with a challenge", prepared)
	}
	confirmed, err := app.ConfirmGolemDestinationGrants(prepared.Challenge.Token)
	if err != nil {
		t.Fatalf("ConfirmGolemDestinationGrants: %v", err)
	}
	if confirmed.Status != "granted" || confirmed.Challenge != nil {
		t.Fatalf("confirm = %+v, want granted with no challenge", confirmed)
	}
	return prepared.Challenge.Destinations
}

// Approving missing destinations names the Golem model alone, never its
// fallback, and that one grant is what commit messages need (#491).
func TestApproveMissingDestinationsUnblocksCommitMessageGeneration(t *testing.T) {
	listener, primaryURL := testutil.ListenNonLoopback(t)
	server := &http.Server{Handler: golemChatStubHandler("feat: approved and generated")}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	app, path := newGolemAppWithTarget(t, golemFallbackConfigJSON(primaryURL))

	// The shipped binding: the app's own generator, wired at startup.
	repo := initGitRepoForApp(t)
	if _, err := app.GetWorkspaceInfo(repo); err != nil {
		t.Fatalf("bind repository: %v", err)
	}
	if err := app.GitStage(repo, []string{"f.txt"}); err != nil {
		t.Fatalf("stage: %v", err)
	}
	if _, err := app.GitGenerateCommitMessage(repo); !errors.Is(err, provider.ErrDestinationDenied) {
		t.Fatalf("GitGenerateCommitMessage before approval = %v, want a destination denial", err)
	}

	before := golemFileDigest(t, path)
	shown := golemApproveGrants(t, app)

	if len(shown) != 1 || shown[0].Provider != "primary" || shown[0].Model != "chat-model" ||
		shown[0].Classification != "remote" || len(shown[0].Provenance) != 1 || shown[0].Provenance[0] != "agent" {
		t.Fatalf("approved %+v, want the Golem model alone", shown)
	}
	if after := golemFileDigest(t, path); after != before {
		t.Fatal("approving destinations rewrote the configuration")
	}
	if prepared, err := app.PrepareGolemDestinationGrants(); err != nil || prepared.Status != "none" {
		t.Fatalf("PrepareGolemDestinationGrants after approval = %+v, %v, want none: the fallback is never asked about", prepared, err)
	}

	// The SAME generator instance, with no restart and no re-injection: the
	// grant is read fresh on every run.
	result, err := app.GitGenerateCommitMessage(repo)
	if err != nil || result.Message != "feat: approved and generated" {
		t.Fatalf("GitGenerateCommitMessage after approval = %+v, %v, want a message", result, err)
	}
}

// The product version the user agent carries is info.version from
// build/config.yml. An empty or unparsed version must fail here rather than
// ship as a bare "Firn/" or a wrong field (the top-level `version: '3'` is the
// Taskfile schema, not the product).
func TestFirnUserAgentCarriesTheProductVersion(t *testing.T) {
	if ua := firnUserAgent(); !regexp.MustCompile(`^Firn/[0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.+-]*$`).MatchString(ua) {
		t.Fatalf("firnUserAgent() = %q, want Firn/<info.version from build/config.yml>", ua)
	}
}

// Golem chat identifies as Firn and sends no x-opencode-session to a
// destination that is not opencode (#306 D1, D2). The whole path runs: the
// user agent startup hands the service, the runner it builds, and the real
// conversation's thread id on the wire.
func TestGolemChatIdentifiesAsFirnAndSendsNoSessionHeader(t *testing.T) {
	headers := make(chan http.Header, 4)
	stub := golemChatStubHandler("hello")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/chat/completions" {
			headers <- r.Header.Clone()
		}
		stub.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)

	app, _ := newGolemAppWithTarget(t, golemPrimaryOnlyConfigJSON(server.URL))
	info := bindGolemRepo(t, app)
	admission, err := app.RunGolemTurn(ai.TurnRequest{
		Identity: ai.RunIdentity{
			RepoEpoch:      info.RepoEpoch,
			WorkspaceID:    "project",
			ConversationID: ai.ConversationID(info.RepoKey, "project"),
			RunID:          golemRunID,
		},
		Message: "hi",
	})
	if err != nil || admission.State != "accepted" {
		t.Fatalf("RunGolemTurn = %+v, %v, want an accepted local turn", admission, err)
	}

	select {
	case h := <-headers:
		if got, want := h.Get("User-Agent"), firnUserAgent(); got != want {
			t.Errorf("User-Agent = %q, want %q", got, want)
		}
		if got, ok := h["X-Opencode-Session"]; ok {
			t.Errorf("x-opencode-session = %q, want the header absent for a non-opencode destination", got)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the turn never reached the provider")
	}
}

// Commit generation sends through chat's transport (#491), so it identifies as
// Firn and, to an endpoint that is not opencode, sends no session header.
func TestCommitGenerationIdentifiesAsFirnAndSendsNoSessionHeader(t *testing.T) {
	headers := make(chan http.Header, 4)
	stub := golemChatStubHandler("feat: identified")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/chat/completions" {
			headers <- r.Header.Clone()
		}
		stub.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	app, _ := newGolemAppWithTarget(t, golemPrimaryOnlyConfigJSON(server.URL))
	repo := initGitRepoForApp(t)
	if _, err := app.GetWorkspaceInfo(repo); err != nil {
		t.Fatalf("bind repository: %v", err)
	}
	if err := app.GitStage(repo, []string{"f.txt"}); err != nil {
		t.Fatalf("stage: %v", err)
	}

	if result, err := app.GitGenerateCommitMessage(repo); err != nil || result.Message != "feat: identified" {
		t.Fatalf("GitGenerateCommitMessage = %+v, %v", result, err)
	}

	h := <-headers
	if got, want := h.Get("User-Agent"), firnUserAgent(); got != want {
		t.Errorf("User-Agent = %q, want %q", got, want)
	}
	if got, ok := h["X-Opencode-Session"]; ok {
		t.Errorf("x-opencode-session = %q, want the header absent for a non-opencode destination", got)
	}
}

// Golem chat and commit messages send to the model the configuration Golem
// has loaded: an edit made outside Firn reaches neither until Refresh, and
// both after it (#491). The stub records the model each request names.
func TestGolemChatAndCommitMessagesSendTheLoadedModel(t *testing.T) {
	models := make(chan string, 8)
	stub := golemChatStubHandler("feat: shared model")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/chat/completions" {
			body, err := io.ReadAll(r.Body)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			var request struct {
				Model string `json:"model"`
			}
			_ = json.Unmarshal(body, &request)
			models <- request.Model
			r.Body = io.NopCloser(bytes.NewReader(body))
		}
		stub.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	configFor := func(model string) string {
		return fmt.Sprintf(`{
  "providers": {"primary": {"base_url": %q, "api_format": "openai-compat", "timeout": "5s"}},
  "models": {"agent-m": {"name": %q, "provider": "primary", "type": "dense",
    "context_window": 32768, "capabilities": ["chat", "stream", "tool_call"]}},
  "defaults": {"agent": "agent-m"}
}`, server.URL, model)
	}
	app, path := newGolemAppWithTarget(t, configFor("first-model"))
	repo := initGitRepoForApp(t)
	info, err := app.GetWorkspaceInfo(repo)
	if err != nil {
		t.Fatalf("bind repository: %v", err)
	}
	if err := app.GitStage(repo, []string{"f.txt"}); err != nil {
		t.Fatalf("stage: %v", err)
	}
	sent := func(what string) string {
		t.Helper()
		select {
		case model := <-models:
			return model
		case <-time.After(10 * time.Second):
			t.Fatalf("%s never reached the provider", what)
			return ""
		}
	}
	chat := func() string {
		t.Helper()
		admission, err := app.RunGolemTurn(ai.TurnRequest{
			Identity: ai.RunIdentity{
				RepoEpoch:      info.RepoEpoch,
				WorkspaceID:    "project",
				ConversationID: ai.ConversationID(info.RepoKey, "project"),
				RunID:          uuid.NewString(),
			},
			Message: "hi",
		})
		if err != nil || admission.State != "accepted" {
			t.Fatalf("RunGolemTurn = %+v, %v", admission, err)
		}
		model := sent("the chat turn")
		for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(10 * time.Millisecond) {
			status, err := app.GetGolemStatus(ai.StatusRequest{RepoEpoch: info.RepoEpoch, WorkspaceID: "project"})
			if err == nil && len(status.ActiveRuns) == 0 {
				return model
			}
			if time.Now().After(deadline) {
				t.Fatalf("the chat turn never ended: %+v, %v", status, err)
			}
		}
	}
	commit := func() string {
		t.Helper()
		if _, err := app.GitGenerateCommitMessage(repo); err != nil {
			t.Fatalf("GitGenerateCommitMessage: %v", err)
		}
		return sent("the commit message request")
	}
	expect := func(when, want string) {
		t.Helper()
		if got := chat(); got != want {
			t.Fatalf("%s: chat sent %q, want %q", when, got, want)
		}
		if got := commit(); got != want {
			t.Fatalf("%s: commit message sent %q, want %q", when, got, want)
		}
	}

	expect("before the edit", "first-model")
	if err := os.WriteFile(path, []byte(configFor("second-model")), 0o600); err != nil {
		t.Fatal(err)
	}
	expect("after an outside edit", "first-model")
	if res, err := app.ReloadGolemSettings(); err != nil || res.Busy {
		t.Fatalf("ReloadGolemSettings = %+v, %v", res, err)
	}
	expect("after Refresh", "second-model")
}

// promptStore is memCredentialStore whose Set waits on an unlock prompt the
// user never answers: it returns only when its caller stops waiting.
type promptStore struct {
	*memCredentialStore
	inSet chan struct{}
}

func (p *promptStore) Set(ctx context.Context, _, _ string) error {
	close(p.inSet)
	<-ctx.Done()
	return ai.ErrCredentialStoreTimeout
}

// Quit pressed while Apply waits on an unanswered credential prompt: the
// frontend awaits Apply before it acknowledges the quit, so the first close
// request must end Apply's store wait, or the backstop forces the drain and
// skips the close confirmation and the workspace flush.
func TestFirstCloseRequestEndsApplyStoreWait(t *testing.T) {
	app, _ := newGolemAppWithTarget(t, golemTargetConfigJSON)
	app.closeBackstopOverride = time.Hour
	t.Cleanup(app.CancelBeforeClose)
	store := &promptStore{memCredentialStore: newMemCredentialStore(), inSet: make(chan struct{})}
	app.aiService.SetCredentialStore(store)

	done := make(chan ai.SettingsApplyResult, 1)
	raw := golemApplyRequestJSON(golemStagedRevision(t, app), golemMarker)
	go func() {
		out, err := golemCallBinding(t, app, "ApplyGolemSettings", raw)
		if err != nil {
			t.Errorf("ApplyGolemSettings: %v", err)
		}
		res, _ := out.(ai.SettingsApplyResult)
		done <- res
	}()
	select {
	case <-store.inSet:
	case <-time.After(5 * time.Second):
		t.Fatal("Apply never reached the store")
	}

	if app.shouldQuit() {
		t.Fatal("the first quit request must be refused while the frontend prepares")
	}
	select {
	case res := <-done:
		if res.CredentialOutcome != "uncertain" {
			t.Fatalf("ApplyGolemSettings = %+v, want the uncertain outcome of an abandoned Set", res)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Apply still waits on the credential prompt after the close request")
	}
}

// Quit pressed after Apply was clicked but before it reached the backend:
// that Apply must not wait on an unlock prompt either, or the backstop forces
// the drain. Cancelling the close lets the next Apply wait on the store again.
func TestCloseRequestEndsStoreWaitOfApplyNotYetStarted(t *testing.T) {
	app, _ := newGolemAppWithTarget(t, golemTargetConfigJSON)
	app.closeBackstopOverride = time.Hour
	t.Cleanup(app.CancelBeforeClose)
	store := &promptStore{memCredentialStore: newMemCredentialStore(), inSet: make(chan struct{})}
	app.aiService.SetCredentialStore(store)

	if app.shouldQuit() {
		t.Fatal("the first quit request must be refused while the frontend prepares")
	}
	apply := func() <-chan ai.SettingsApplyResult {
		done := make(chan ai.SettingsApplyResult, 1)
		raw := golemApplyRequestJSON(golemStagedRevision(t, app), golemMarker)
		go func() {
			out, err := golemCallBinding(t, app, "ApplyGolemSettings", raw)
			if err != nil {
				t.Errorf("ApplyGolemSettings: %v", err)
			}
			res, _ := out.(ai.SettingsApplyResult)
			done <- res
		}()
		return done
	}
	select {
	case res := <-apply():
		if res.CredentialOutcome == "applied" {
			t.Fatalf("ApplyGolemSettings = %+v, want its store call ended by the pending close", res)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("an Apply begun after the close request still waits on the credential prompt")
	}

	app.CancelBeforeClose()
	app.aiService.SetCredentialStore(newMemCredentialStore())
	select {
	case res := <-apply():
		if res.CredentialOutcome != "applied" {
			t.Fatalf("ApplyGolemSettings after the close was cancelled = %+v, want applied", res)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Apply after the cancelled close never returned")
	}
}
