package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"strconv"
	"time"

	"firn/internal/appstate"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

// The terminal panel in a window of its own (#606).
//
// The window that shows the terminals has their xterms and their list of tabs.
// A move copies them to the other window. Go owns the native window, passes the
// copies on, and alone decides whether a move happened: both pages follow the
// state it publishes. The shells are not part of it; they run on either way.
//
//	docked ─Open─> opening ─Attach─> moving ─installed─> undocked
//	undocked ─Dock─> docking ─installed─> docked
//
// A move that fails goes back to the state it came from.

const (
	terminalWindowName  = "terminal"
	terminalWindowTitle = "Firn — Terminal"
	// terminalWindowURL is the window's route inside the same Vite bundle.
	terminalWindowURL = "/#/terminal-window"

	eventTerminalWindowState   = "terminal:window-state"
	eventTerminalWindowMessage = "terminal:window-message"

	// terminalMoveDeadline is how long a move goes on without a word from the
	// terminal window.
	terminalMoveDeadline = 10 * time.Second
	// terminalHandoverWait is how long the window that got the terminals waits
	// for the input the other one had not sent, which waits a second for a call of
	// its own, and then how long it has to take that input.
	terminalHandoverWait = 3 * time.Second
	// terminalWindowMaxPayload is above the largest copy a page sends
	// (COPY_LIMIT in terminalCopy.ts) and below the 64 MiB Wails takes.
	terminalWindowMaxPayload = 40 << 20
)

var terminalWindowSizes = windowSizes{minWidth: 480, minHeight: 240, width: 960, height: 540}

// TerminalWindowPhase says where the terminals are, or where they are going.
type TerminalWindowPhase string

const (
	terminalDocked   TerminalWindowPhase = "docked"
	terminalOpening  TerminalWindowPhase = "opening"
	terminalMoving   TerminalWindowPhase = "moving"
	terminalUndocked TerminalWindowPhase = "undocked"
	terminalDocking  TerminalWindowPhase = "docking"
)

// TerminalWindowState is what both pages follow. It is sent on every change, on
// the same path as the terminals' output, so it falls at the same point of the
// output in both.
type TerminalWindowState struct {
	Phase TerminalWindowPhase `json:"phase"`
	// Move numbers the moves. A message belongs to one.
	Move uint64 `json:"move"`
	// Revision counts the changes, so a page can drop a state that comes late.
	Revision uint64 `json:"revision"`
	// RestorePending asks the main window to open the window again, as it was
	// when Firn quit.
	RestorePending bool `json:"restorePending"`
	// Restored marks a window opened that way, which nobody asked for just now.
	Restored bool `json:"restored"`
	// Lost marks terminals that came back without their output, because the page
	// that had it is gone.
	Lost bool `json:"lost"`
	// Stuck marks a window that did not answer when it was to dock.
	Stuck bool `json:"stuck"`
	// Reason says why the last move failed.
	Reason string `json:"reason"`
}

// TerminalWindowMessage is what one page says to the other, or to Go. Of a list,
// a copy or the rest of the input, the other page gets the number of the payload
// instead, and fetches it: Wails drops a large event in silence when the page
// cannot load it, and a call fails out loud and can be made again.
type TerminalWindowMessage struct {
	Kind    string          `json:"kind"`
	Move    uint64          `json:"move"`
	Payload json.RawMessage `json:"payload"`
}

// TerminalWindowAttach answers the window's page once it listens.
type TerminalWindowAttach struct {
	State TerminalWindowState `json:"state"`
	// Workspace is the last workspace message of the main window, or null.
	Workspace json.RawMessage `json:"workspace"`
}

// terminalWindowRuntime is the live state, guarded by App.termWinMu. No native
// call, no disk write and no event may run while that mutex is held, and
// quitPermitted (closeMu) is read before it is taken.
type terminalWindowRuntime struct {
	state TerminalWindowState

	handle application.Window
	unhook []func()
	// leaving is the window after its terminals docked. It is hidden, and closes
	// once it has handed over the input it had not sent.
	leaving application.Window

	// saved is the preference in app.json: the last normal frame, and the mode
	// of the last move that went through.
	saved     appstate.Window
	workspace json.RawMessage

	// payloads are what the pages still may fetch, by number. Copies can be
	// large, so they go when the move is over.
	payloads    map[uint64]terminalPayload
	lastPayload uint64

	// deadline ends the move, or after it the handover of the old window's input.
	// No other move starts while it runs.
	deadline golemTimer
	// handedOver says that the input is on its way to the window that got the
	// terminals.
	handedOver bool
	saveTimer  golemTimer
}

type terminalPayload struct {
	to   string
	data json.RawMessage
}

// keep stores a payload for a window's page to fetch, and answers with its
// number, as JSON.
func (r *terminalWindowRuntime) keep(to string, data json.RawMessage) json.RawMessage {
	if r.payloads == nil {
		r.payloads = map[uint64]terminalPayload{}
	}
	r.lastPayload++
	r.payloads[r.lastPayload] = terminalPayload{to: to, data: data}
	return json.RawMessage(strconv.FormatUint(r.lastPayload, 10))
}

// changed counts a change and answers with the state to send.
func (r *terminalWindowRuntime) changed() TerminalWindowState {
	r.state.Revision++
	return r.current()
}

func (r *terminalWindowRuntime) current() TerminalWindowState {
	state := r.state
	if state.Phase == "" {
		state.Phase = terminalDocked
	}
	return state
}

// begin starts a move.
func (r *terminalWindowRuntime) begin(phase TerminalWindowPhase) {
	r.state = TerminalWindowState{Phase: phase, Move: r.state.Move + 1, Revision: r.state.Revision}
	r.payloads = nil
	r.handedOver = false
}

func (r *terminalWindowRuntime) stopDeadline() {
	stopGolemTimer(r.deadline)
	r.deadline = nil
}

// takeWindow takes the window out of the state, for the caller to close. Its
// hooks find it gone, so they let it close.
func (r *terminalWindowRuntime) takeWindow() func() {
	handle, unhook := r.handle, r.unhook
	r.handle, r.unhook = nil, nil
	stopGolemTimer(r.saveTimer)
	r.saveTimer = nil
	return func() {
		releaseGolemHooks(unhook)
		if handle = asLiveWindow(handle); handle != nil {
			handle.Close()
		}
	}
}

func (a *App) emitTerminalWindowState(state TerminalWindowState) {
	a.emit(eventTerminalWindowState, state)
}

// terminalCallerRole verifies the caller against the live windows.
func (a *App) terminalCallerRole(ctx context.Context) (string, error) {
	a.termWinMu.Lock()
	satellite := a.termWin.handle
	if satellite == nil {
		satellite = a.termWin.leaving
	}
	a.termWinMu.Unlock()
	role, err := callerRole(ctx, a.mainWindow, satellite)
	if err != nil {
		return "", fmt.Errorf("terminal window: the caller is not a current Firn window")
	}
	return role, nil
}

// armTerminalDeadline starts the deadline over. Call with termWinMu held.
func (a *App) armTerminalDeadline() {
	move := a.termWin.state.Move
	a.termWin.stopDeadline()
	a.termWin.deadline = a.golemAfter(terminalMoveDeadline, func() { a.terminalDeadlineOver(move) })
}

func (a *App) terminalDeadlineOver(move uint64) {
	if a.quitPermitted() {
		return
	}
	if err := a.callOffTerminalMove(move, "The terminal window did not answer.", true); err != nil {
		log.Printf("firn: terminal window deadline: %v", err)
	}
}

// callOffTerminalMove leaves the terminals in the window they were in. stuck
// marks a terminal window that did not answer, for the main window to offer
// docking without it.
func (a *App) callOffTerminalMove(move uint64, reason string, stuck bool) error {
	a.termWinMu.Lock()
	r := &a.termWin
	if r.state.Move != move {
		a.termWinMu.Unlock()
		return fmt.Errorf("terminal window: move %d is over", move)
	}
	closeWindow := func() {}
	switch r.state.Phase {
	case terminalOpening, terminalMoving:
		r.state.Phase = terminalDocked
		// A window that failed to come back is not tried again at every launch.
		r.saved.Mode = appstate.ModeDocked
		closeWindow = r.takeWindow()
	case terminalDocking:
		r.state.Phase = terminalUndocked
		r.state.Stuck = stuck
	default:
		a.termWinMu.Unlock()
		return fmt.Errorf("terminal window: there is no move to call off in phase %s", r.state.Phase)
	}
	r.state.Reason = boundedGolemReason(reason)
	r.payloads = nil
	r.stopDeadline()
	state := r.changed()
	a.termWinMu.Unlock()

	log.Printf("firn: terminal window move %d called off: %s", move, reason)
	a.emitTerminalWindowState(state)
	closeWindow()
	a.saveTerminalPreference()
	return nil
}

// recoverTerminalsLocked docks without the terminal window, whose page is gone or does
// not answer. The main window opens a terminal for each shell. Call with
// termWinMu held; it releases it.
func (a *App) recoverTerminalsLocked(why string) {
	r := &a.termWin
	r.begin(terminalDocked)
	r.state.Lost = true
	r.saved.Mode = appstate.ModeDocked
	r.stopDeadline()
	closeWindow := r.takeWindow()
	state := r.changed()
	a.termWinMu.Unlock()

	log.Printf("firn: terminals docked without their window: %s", why)
	a.emitTerminalWindowState(state)
	closeWindow()
	a.saveTerminalPreference()
}

// commitTerminalMove makes the move happen: the window the terminals went to has
// all of them.
func (a *App) commitTerminalMove(move uint64) error {
	if a.quitPermitted() {
		return fmt.Errorf("terminal window: the application is quitting")
	}
	// Where the window is now: docking can come before the save that waits for
	// the end of a drag.
	a.noteTerminalFrame()
	a.termWinMu.Lock()
	r := &a.termWin
	if r.state.Move != move {
		a.termWinMu.Unlock()
		return fmt.Errorf("terminal window: move %d is over", move)
	}
	handle, docked := r.handle, false
	var unhook []func()
	switch r.state.Phase {
	case terminalMoving:
		r.state.Phase = terminalUndocked
		r.saved.Mode = appstate.ModeUndocked
	case terminalDocking:
		docked = true
		r.state.Phase = terminalDocked
		r.saved.Mode = appstate.ModeDocked
		r.leaving, unhook = handle, r.unhook
		r.handle, r.unhook = nil, nil
		stopGolemTimer(r.saveTimer)
		r.saveTimer = nil
	default:
		a.termWinMu.Unlock()
		return fmt.Errorf("terminal window: there is no move to finish in phase %s", r.state.Phase)
	}
	r.stopDeadline()
	r.deadline = a.golemAfter(terminalHandoverWait, func() { a.handOverTerminalInput(move, nil) })
	r.payloads = nil
	restored := r.state.Restored
	state := r.changed()
	a.termWinMu.Unlock()

	if docked {
		releaseGolemHooks(unhook)
		// Out of sight at once, for it closes a moment later. That is when its
		// page hears that it is docked, so it has to be hidden before. A
		// full-screen one would leave its space behind.
		if handle = asLiveWindow(handle); handle != nil && !handle.IsFullscreen() {
			handle.Hide()
		}
	}
	a.emitTerminalWindowState(state)
	switch {
	case docked:
		a.focusMainWindow()
	case restored:
		// Nobody asked for it just now, so it takes no focus. Why the main window
		// is shown again after it: see acceptGolemReady.
		a.showGolemWindow(handle)
		if main := asLiveWindow(a.mainWindow); main != nil && !main.IsMinimised() {
			main.Show()
		}
	default:
		a.revealGolemWindow(handle)
	}
	a.saveTerminalPreference()
	return nil
}

// handOverTerminalInput gives the window that got the terminals the input the
// old one had not sent. Only the old window can confirm an empty handover.
// A timeout sends null so the receiver won't submit a line with a gap in it.
func (a *App) handOverTerminalInput(move uint64, rest json.RawMessage) {
	a.termWinMu.Lock()
	r := &a.termWin
	if r.state.Move != move || r.deadline == nil || r.handedOver {
		a.termWinMu.Unlock()
		return
	}
	r.stopDeadline()
	r.handedOver = true
	r.deadline = a.golemAfter(terminalHandoverWait, func() { a.endTerminalHandover(move) })
	to, role, leaving := r.handle, fromSatellite, r.leaving
	if r.state.Phase == terminalDocked {
		to, role = a.mainWindow, fromMain
	}
	r.leaving = nil
	if rest == nil {
		rest = json.RawMessage(`null`)
	}
	number := r.keep(role, rest)
	a.termWinMu.Unlock()

	sendTerminalWindowMessage(to, TerminalWindowMessage{Kind: "rest", Move: move, Payload: number})
	if leaving = asLiveWindow(leaving); leaving != nil {
		leaving.Close()
	}
}

// endTerminalHandover is the end of a move: the input has been taken, or had the
// time to be.
func (a *App) endTerminalHandover(move uint64) {
	a.termWinMu.Lock()
	defer a.termWinMu.Unlock()
	r := &a.termWin
	if r.state.Move != move || !r.handedOver {
		return
	}
	r.stopDeadline()
	r.payloads = nil
}

// sendTerminalWindowMessage delivers a message to one window. It can arrive
// before a state sent just ahead of it, which goes to every window through one
// queue (see relayGolemEnvelope); a page holds a message of a move it has not
// heard of yet.
func sendTerminalWindowMessage(to application.Window, msg TerminalWindowMessage) {
	if to = asLiveWindow(to); to != nil {
		to.DispatchWailsEvent(&application.CustomEvent{Name: eventTerminalWindowMessage, Data: msg})
	}
}

// ---------------------------------------------------------------------------
// Saved position
// ---------------------------------------------------------------------------

// saveTerminalPreference writes the preference as it is when the store is ready
// for it, so the last of several saves has the newest one. Call it without
// termWinMu, which the change takes.
func (a *App) saveTerminalPreference() {
	a.golemSaveMu.Lock()
	var err error
	if a.appStateStore == nil {
		err = fmt.Errorf("no app state store")
	} else {
		err = a.appStateStore.Update(func(state *appstate.State) {
			a.termWinMu.Lock()
			defer a.termWinMu.Unlock()
			state.TerminalWindow = a.termWin.saved
		})
	}
	reason := a.preferenceSavedLocked("terminal", err)
	a.golemSaveMu.Unlock()
	if reason != "" {
		a.emit(eventGolemWindowPreferenceError, reason)
	}
}

// loadTerminalWindowPreference reads the preference once at startup. The main
// window's page opens the window again when it is ready to. A file that cannot be
// read is reported by loadGolemWindowPreference, which reads the same one.
func (a *App) loadTerminalWindowPreference() {
	if a.appStateStore == nil {
		return
	}
	state, err := a.appStateStore.Load()
	if err != nil {
		log.Printf("firn: terminal window preference not read, running on defaults: %v", err)
	}
	a.termWinMu.Lock()
	defer a.termWinMu.Unlock()
	a.termWin.saved = state.TerminalWindow
	a.termWin.state.RestorePending = state.TerminalWindow.Mode == appstate.ModeUndocked
}

// scheduleTerminalFrameSave reads the window's frame once a burst of moves or
// resizes is over. The saved mode is the one of the last move that went through,
// so this is safe at any time.
func (a *App) scheduleTerminalFrameSave(id uint) {
	if a.quitPermitted() {
		return
	}
	a.termWinMu.Lock()
	defer a.termWinMu.Unlock()
	r := &a.termWin
	if r.handle == nil || r.handle.ID() != id {
		return
	}
	stopGolemTimer(r.saveTimer)
	r.saveTimer = a.golemAfter(golemBoundsDebounce, func() { a.captureTerminalFrame() })
}

func (a *App) captureTerminalFrame() {
	if a.noteTerminalFrame() {
		a.saveTerminalPreference()
	}
}

// noteTerminalFrame reads where the window is, for the next save, unless it is
// minimised, maximised or full screen.
func (a *App) noteTerminalFrame() bool {
	a.termWinMu.Lock()
	handle := a.termWin.handle
	a.termWinMu.Unlock()
	frame, normal := normalFrame(handle)
	if !normal {
		return false
	}
	a.termWinMu.Lock()
	defer a.termWinMu.Unlock()
	if a.termWin.handle != handle {
		return false
	}
	frame.Mode = a.termWin.saved.Mode
	a.termWin.saved = frame
	return true
}

// saveTerminalFrameForShutdown is the close drain's step for this window, beside
// saveGolemFrameForShutdown and for its reason. Quitting in the middle of a move
// saves the mode the terminals had before it, and quitting right after one does
// not wait for the save that follows it.
func (a *App) saveTerminalFrameForShutdown() {
	a.termWinMu.Lock()
	a.termWin.stopDeadline()
	stopGolemTimer(a.termWin.saveTimer)
	a.termWin.saveTimer = nil
	moved := a.termWin.state.Move > 0
	a.termWinMu.Unlock()
	a.noteTerminalFrame()
	if moved {
		a.saveTerminalPreference()
	}
}

// ---------------------------------------------------------------------------
// The native window
// ---------------------------------------------------------------------------

func terminalWindowOptions(frame appstate.Window) application.WebviewWindowOptions {
	options := golemWindowOptions(frame)
	options.Name = terminalWindowName
	options.Title = terminalWindowTitle
	options.URL = terminalWindowURL
	options.MinWidth = min(terminalWindowSizes.minWidth, frame.Width)
	options.MinHeight = min(terminalWindowSizes.minHeight, frame.Height)
	// Tab reaches every control, as in the main window (main.go).
	options.Mac.WebviewPreferences.TabFocusesLinks = application.Enabled
	return options
}

// createTerminalWindow builds the window, hidden and not running yet.
func (a *App) createTerminalWindow(saved appstate.Window) (application.Window, appstate.Window, error) {
	if a.golemWindowFactory == nil {
		return nil, saved, fmt.Errorf("terminal window: no window factory is installed")
	}
	var screens []application.Rect
	if a.screenBounds != nil {
		screens = a.screenBounds()
	}
	var fallback application.Rect
	if len(screens) > 0 {
		fallback = screens[0]
	}
	frame, err := placeWindow(saved, screens, fallback, terminalWindowSizes)
	if err != nil {
		return nil, saved, fmt.Errorf("terminal window: %w", err)
	}
	window := asLiveWindow(a.golemWindowFactory(terminalWindowOptions(frame)))
	if window == nil {
		return nil, saved, fmt.Errorf("terminal window: the window could not be created")
	}
	return window, frame, nil
}

// handleTerminalWindowClosing is the window's close button: it docks. A window
// the state no longer has may close, and so may any during a permitted quit.
func (a *App) handleTerminalWindowClosing(id uint, cancel func()) {
	if a.quitPermitted() {
		return
	}
	a.termWinMu.Lock()
	current := a.termWin.handle != nil && a.termWin.handle.ID() == id
	a.termWinMu.Unlock()
	if !current {
		return
	}
	cancel()
	a.beginTerminalDock()
}

func (a *App) beginTerminalDock() {
	a.termWinMu.Lock()
	// With a deadline still running, the last move is not quite over: the main
	// window's input is being handed over.
	if a.termWin.state.Phase != terminalUndocked || a.termWin.deadline != nil {
		a.termWinMu.Unlock()
		return
	}
	a.termWin.begin(terminalDocking)
	a.armTerminalDeadline()
	state := a.termWin.changed()
	a.termWinMu.Unlock()
	a.emitTerminalWindowState(state)
}

// ---------------------------------------------------------------------------
// Bound methods
// ---------------------------------------------------------------------------

// GetTerminalWindowState returns where the terminals are.
// This is exposed to the frontend via Wails bindings.
func (a *App) GetTerminalWindowState(ctx context.Context) (TerminalWindowState, error) {
	if _, err := a.terminalCallerRole(ctx); err != nil {
		return TerminalWindowState{}, err
	}
	a.termWinMu.Lock()
	defer a.termWinMu.Unlock()
	return a.termWin.current(), nil
}

// OpenTerminalWindow starts moving the terminals into a window of their own, or
// brings that window forward. While a move is under way it does nothing. If the
// window cannot open, the state says why.
// This is exposed to the frontend via Wails bindings.
func (a *App) OpenTerminalWindow(ctx context.Context) error {
	if a.quitPermitted() {
		return fmt.Errorf("terminal window: the application is quitting")
	}
	if err := a.requireMain(ctx); err != nil {
		return err
	}

	a.termWinMu.Lock()
	r := &a.termWin
	switch {
	case r.state.Phase == terminalUndocked:
		handle := r.handle
		a.termWinMu.Unlock()
		a.revealGolemWindow(handle)
		return nil
	case r.current().Phase != terminalDocked:
		a.termWinMu.Unlock()
		return nil
	case r.deadline != nil:
		a.termWinMu.Unlock()
		return fmt.Errorf("the terminal window is still closing")
	}
	restored := r.state.RestorePending
	r.begin(terminalOpening)
	r.state.Restored = restored
	move, saved := r.state.Move, r.saved
	a.termWinMu.Unlock()

	window, frame, err := a.createTerminalWindow(saved)
	if err != nil {
		return a.callOffTerminalMove(move, err.Error(), false)
	}
	id := window.ID()
	unhook := []func(){
		window.RegisterHook(events.Common.WindowClosing, func(event *application.WindowEvent) {
			a.handleTerminalWindowClosing(id, event.Cancel)
		}),
		window.RegisterHook(events.Common.WindowDidMove, func(*application.WindowEvent) {
			a.scheduleTerminalFrameSave(id)
		}),
		window.RegisterHook(events.Common.WindowDidResize, func(*application.WindowEvent) {
			a.scheduleTerminalFrameSave(id)
		}),
	}

	a.termWinMu.Lock()
	r.handle, r.unhook = window, unhook
	r.saved = frame
	a.armTerminalDeadline()
	state := r.changed()
	a.termWinMu.Unlock()

	// Sent once the window is in place and before its page can ask for anything.
	a.emitTerminalWindowState(state)
	if a.v3app != nil {
		a.v3app.Window.Add(window)
	}
	window.Run()

	// A move called off just now closed a window that was not running, which does
	// nothing.
	a.termWinMu.Lock()
	gone := r.handle != window
	a.termWinMu.Unlock()
	if gone {
		window.Close()
	}
	return nil
}

func (a *App) requireMain(ctx context.Context) error {
	role, err := a.terminalCallerRole(ctx)
	if err != nil {
		return err
	}
	if role != golemWindowRoleMain {
		return fmt.Errorf("terminal window: only the main window may do this")
	}
	return nil
}

// FocusTerminalWindow brings the terminal window forward.
// This is exposed to the frontend via Wails bindings.
func (a *App) FocusTerminalWindow(ctx context.Context) error {
	if err := a.requireMain(ctx); err != nil {
		return err
	}
	a.termWinMu.Lock()
	handle := a.termWin.handle
	shown := a.termWin.state.Phase == terminalUndocked
	a.termWinMu.Unlock()
	if shown {
		a.revealGolemWindow(handle)
	}
	return nil
}

// DockTerminalWindow starts moving the terminals back into the main window.
// force docks without the terminal window's help and without the terminals'
// earlier output; the main window may ask for it once that window has not
// answered.
// This is exposed to the frontend via Wails bindings.
func (a *App) DockTerminalWindow(ctx context.Context, force bool) error {
	if a.quitPermitted() {
		return fmt.Errorf("terminal window: the application is quitting")
	}
	role, err := a.terminalCallerRole(ctx)
	if err != nil {
		return err
	}
	if !force {
		a.beginTerminalDock()
		return nil
	}
	a.termWinMu.Lock()
	if role != golemWindowRoleMain || a.termWin.state.Phase != terminalUndocked || !a.termWin.state.Stuck {
		a.termWinMu.Unlock()
		return fmt.Errorf("terminal window: there is no window to dock without")
	}
	a.recoverTerminalsLocked("the window did not answer")
	return nil
}

// AttachTerminalWindow is the terminal window's page saying that it listens to
// the terminals' output, so that nothing sent from here on can pass it by. The
// terminals then start moving.
//
// A page says it once. A second time means that the page started over, as Wails
// makes it do after a crash, and that what it had is gone.
// This is exposed to the frontend via Wails bindings.
func (a *App) AttachTerminalWindow(ctx context.Context) (TerminalWindowAttach, error) {
	role, err := a.terminalCallerRole(ctx)
	if err != nil {
		return TerminalWindowAttach{}, err
	}
	if role != golemWindowRoleSatellite {
		return TerminalWindowAttach{}, fmt.Errorf("terminal window: only the terminal window may attach")
	}

	a.termWinMu.Lock()
	r := &a.termWin
	switch r.state.Phase {
	case terminalOpening:
		r.state.Phase = terminalMoving
		a.armTerminalDeadline()
		state := r.changed()
		workspace := r.workspace
		a.termWinMu.Unlock()
		a.emitTerminalWindowState(state)
		return TerminalWindowAttach{State: state, Workspace: workspace}, nil
	case terminalMoving:
		move := r.state.Move
		a.termWinMu.Unlock()
		_ = a.callOffTerminalMove(move, "The terminal window started over.", false)
	case terminalUndocked, terminalDocking:
		a.recoverTerminalsLocked("its page started over")
	default:
		a.termWinMu.Unlock()
	}
	return TerminalWindowAttach{}, fmt.Errorf("terminal window: this page has no terminals to show")
}

// terminalMessageRule says who may send a message, and when.
type terminalMessageRule struct {
	phase TerminalWindowPhase
	from  string
}

const (
	fromMain      = golemWindowRoleMain
	fromSatellite = golemWindowRoleSatellite
)

var terminalMessageRules = map[string][]terminalMessageRule{
	// The terminals on their way: their list, then each copy.
	"list": {{terminalMoving, fromMain}, {terminalDocking, fromSatellite}},
	"copy": {{terminalMoving, fromMain}, {terminalDocking, fromSatellite}},
	// The window they go to has them all.
	"installed": {{terminalMoving, fromSatellite}, {terminalDocking, fromMain}},
	// Either window cannot go on with the move.
	"abort": {
		{terminalMoving, fromMain}, {terminalMoving, fromSatellite},
		{terminalDocking, fromMain}, {terminalDocking, fromSatellite},
	},
	// The terminal window is busy with the move.
	"alive": {{terminalMoving, fromSatellite}, {terminalDocking, fromSatellite}},
	// The input the old window had not sent when the move went through.
	"rest": {{terminalUndocked, fromMain}, {terminalDocked, fromSatellite}},
	// The window that got the terminals has that input.
	"released": {{terminalUndocked, fromSatellite}, {terminalDocked, fromMain}},
	// What the terminal window tells the main one: its list of tabs, that a
	// command finished, and that focus left the terminals.
	"sessions": {{terminalUndocked, fromSatellite}, {terminalDocking, fromSatellite}},
	"command":  {{terminalUndocked, fromSatellite}, {terminalDocking, fromSatellite}},
	"left":     {{terminalUndocked, fromSatellite}, {terminalDocking, fromSatellite}},
	// The folder new shells start in.
	"workspace": {
		{terminalDocked, fromMain}, {terminalOpening, fromMain}, {terminalMoving, fromMain},
		{terminalUndocked, fromMain}, {terminalDocking, fromMain},
	},
}

// PostTerminalWindowMessage takes a message from one page, and passes it to the
// other unless it is for Go alone. It refuses one that does not belong to the
// move under way, so a page that is behind cannot change anything.
// This is exposed to the frontend via Wails bindings.
func (a *App) PostTerminalWindowMessage(ctx context.Context, msg TerminalWindowMessage) error {
	role, err := a.terminalCallerRole(ctx)
	if err != nil {
		return err
	}
	if len(msg.Payload) > terminalWindowMaxPayload {
		return fmt.Errorf("terminal window: %s is too large (%d bytes)", msg.Kind, len(msg.Payload))
	}

	a.termWinMu.Lock()
	r := &a.termWin
	phase, allowed := r.current().Phase, false
	for _, rule := range terminalMessageRules[msg.Kind] {
		allowed = allowed || rule == terminalMessageRule{phase, role}
	}
	if !allowed {
		a.termWinMu.Unlock()
		return fmt.Errorf("terminal window: %q from %s is not expected in phase %s", msg.Kind, role, phase)
	}
	if msg.Kind != "workspace" && msg.Move != r.state.Move {
		a.termWinMu.Unlock()
		return fmt.Errorf("terminal window: %s belongs to move %d, and this is move %d", msg.Kind, msg.Move, r.state.Move)
	}
	if role == fromSatellite && (phase == terminalMoving || phase == terminalDocking) {
		a.armTerminalDeadline()
	}
	to, toRole := r.handle, fromSatellite
	if role == fromSatellite {
		to, toRole = a.mainWindow, fromMain
	}
	switch msg.Kind {
	case "workspace":
		r.workspace = msg.Payload
	case "list", "copy":
		msg.Payload = r.keep(toRole, msg.Payload)
	}
	a.termWinMu.Unlock()

	switch msg.Kind {
	case "alive":
		return nil
	case "installed":
		return a.commitTerminalMove(msg.Move)
	case "rest":
		a.handOverTerminalInput(msg.Move, msg.Payload)
		return nil
	case "released":
		a.endTerminalHandover(msg.Move)
		return nil
	case "abort":
		var abort struct {
			Reason string `json:"reason"`
		}
		_ = json.Unmarshal(msg.Payload, &abort)
		return a.callOffTerminalMove(msg.Move, abort.Reason, false)
	}
	sendTerminalWindowMessage(to, msg)
	return nil
}

// FetchTerminalWindowPayload returns a payload one of the pages was sent the
// number of. It can be fetched again, if it was lost on its way.
// This is exposed to the frontend via Wails bindings.
func (a *App) FetchTerminalWindowPayload(ctx context.Context, number uint64) (json.RawMessage, error) {
	role, err := a.terminalCallerRole(ctx)
	if err != nil {
		return nil, err
	}
	a.termWinMu.Lock()
	defer a.termWinMu.Unlock()
	payload, ok := a.termWin.payloads[number]
	if !ok || payload.to != role {
		return nil, fmt.Errorf("terminal window: there is no payload %d for this window", number)
	}
	return payload.data, nil
}
