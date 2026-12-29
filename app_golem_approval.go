package main

import (
	"context"
	"errors"

	"firn/internal/ai"
	"github.com/wailsapp/wails/v3/pkg/application"
)

// ApprovalBridge is intentionally absent from main's Wails services. The
// isolated host registers it separately. Decisions never use the action relay
// or its acknowledgements. State is guarded by the owning App's golemWinMu,
// then the broker mutex. The broker never calls back into the App.
type ApprovalBridge struct {
	app        *App
	broker     *ai.ApprovalBroker
	chat       ai.ConversationIdentity
	visible    bool
	generation uint64
}

var errReviewHost = errors.New("file review host is unavailable")

func (r *golemWindowRuntime) presentApprovalLocked() {
	b := r.approvals
	if b == nil {
		return
	}
	if r.reason != "" || r.viewError != nil || r.retirementFailed {
		b.broker.Close()
		return
	}
	var host string
	switch r.phase {
	case golemPhaseClosed, "":
		if b.visible {
			host = golemWindowRoleMain
		}
	case golemPhaseReady:
		if r.handle == nil {
			b.broker.Close()
			return
		}
		host = golemWindowRoleSatellite
	}
	b.generation++
	b.broker.Present(host, b.generation)
}

func (r *golemWindowRuntime) endApprovalsLocked() {
	if r.approvals != nil {
		r.approvals.broker.Close()
	}
}

// Native queries are outside the window lock. The caller must still be
// current when they return. Present invalidates the submitted revision under
// this same lock if a transition happens after the final identity check.
func (b *ApprovalBridge) caller(ctx context.Context, interactive bool) (string, error) {
	a := b.app
	a.golemWinMu.Lock()
	sat := a.golemWin.handle
	generation := b.generation
	a.golemWinMu.Unlock()
	role, err := callerRole(ctx, a.mainWindow, sat)
	if err != nil {
		return "", errReviewHost
	}
	win, _ := ctx.Value(application.WindowKey).(application.Window)
	if (role == golemWindowRoleMain && win != a.mainWindow) || (role == golemWindowRoleSatellite && win != sat) {
		return "", errReviewHost
	}
	if interactive && (!win.IsVisible() || win.IsMinimised()) {
		return "", errReviewHost
	}
	a.golemWinMu.Lock()
	defer a.golemWinMu.Unlock()
	r := &a.golemWin
	if r.approvals != b || (role == golemWindowRoleSatellite && r.handle != sat) {
		return "", errReviewHost
	}
	if interactive {
		if generation != b.generation ||
			(role == golemWindowRoleMain && (!b.visible || r.snapshot().Phase != golemPhaseClosed)) ||
			(role == golemWindowRoleSatellite && r.phase != golemPhaseReady) {
			return "", errReviewHost
		}
	}
	return role, nil
}

func (b *ApprovalBridge) Snapshot(ctx context.Context) (ai.ApprovalSnapshot, error) {
	if _, err := b.caller(ctx, false); err != nil {
		return ai.ApprovalSnapshot{}, err
	}
	return b.broker.Snapshot(), nil
}

// CheckEvidence compares the complete display copy before either host enables
// review. A newer snapshot can legitimately overtake this round trip. An
// announcement claim alone never changes the contents being authorized.
func (b *ApprovalBridge) CheckEvidence(ctx context.Context, revision uint64, request ai.ApprovalRequest) (string, error) {
	s, err := b.Snapshot(ctx)
	if err != nil {
		return "", err
	}
	if revision < s.Revision {
		return "stale", nil
	}
	if revision != s.Revision || s.Pending == nil {
		return "invalid", nil
	}
	request.Heard = s.Pending.Heard
	if request != *s.Pending {
		return "invalid", nil
	}
	return "current", nil
}

// Lost reports loss of the current host or its evidence stream. An
// authorized redock retires the satellite without ending the chat.
func (b *ApprovalBridge) Lost(ctx context.Context) {
	role, err := b.caller(ctx, false)
	if err != nil {
		return
	}
	b.app.golemWinMu.Lock()
	defer b.app.golemWinMu.Unlock()
	r := &b.app.golemWin
	if r.approvals == b && (role == golemWindowRoleMain || (r.handle == ctx.Value(application.WindowKey) && !r.closeAuthorized)) {
		b.broker.Close()
	}
}

func (b *ApprovalBridge) Decide(ctx context.Context, reply ai.ApprovalReply) bool {
	host, err := b.caller(ctx, true)
	return err == nil && b.broker.Decide(host, reply)
}

func (b *ApprovalBridge) Claim(ctx context.Context, id, kind string, revision uint64) bool {
	host, err := b.caller(ctx, true)
	return err == nil && b.broker.Claim(host, id, kind, revision)
}

func (b *ApprovalBridge) Revoke(ctx context.Context, revision uint64) bool {
	host, err := b.caller(ctx, true)
	return err == nil && b.broker.Revoke(host, revision)
}

// Only the owner can report a committed change of selected chat. A null
// identity means departure, whereas a collapsed chat keeps its identity.
func (b *ApprovalBridge) Visibility(ctx context.Context, visible bool, id *ai.RunIdentity) error {
	if role, err := b.caller(ctx, false); err != nil || role != golemWindowRoleMain {
		return errReviewHost
	}
	a := b.app
	a.golemWinMu.Lock()
	defer a.golemWinMu.Unlock()
	if a.golemWin.approvals != b {
		return errReviewHost
	}
	if id == nil || id.RepoEpoch != b.chat.RepoEpoch || id.WorkspaceID != b.chat.WorkspaceID ||
		id.ConversationID != b.chat.ConversationID || !b.broker.Selected(*id) {
		b.broker.Close()
		return nil
	}
	if visible != b.visible {
		b.visible = visible
		if a.golemWin.snapshot().Phase == golemPhaseClosed {
			a.golemWin.presentApprovalLocked()
		}
	}
	return nil
}
