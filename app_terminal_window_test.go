package main

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"firn/internal/appstate"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

// terminalHarness drives the terminal window over the fake windows and timers of
// the Golem window's tests.
type terminalHarness struct {
	*golemHarness
}

func newTerminalHarness(t *testing.T) *terminalHarness {
	t.Helper()
	h := &terminalHarness{newGolemHarness(t)}
	// A native call made with the state locked deadlocks here.
	reenter := func() {
		h.app.termWinMu.Lock()
		defer h.app.termWinMu.Unlock()
	}
	h.mainWin.reenter = reenter
	h.onNewWindow(func(window *fakeNative) { window.reenter = reenter })
	return h
}

func (h *terminalHarness) state() TerminalWindowState {
	h.app.termWinMu.Lock()
	defer h.app.termWinMu.Unlock()
	return h.app.termWin.current()
}

func (h *terminalHarness) wantPhase(want TerminalWindowPhase) TerminalWindowState {
	h.t.Helper()
	state := h.state()
	if state.Phase != want {
		h.t.Fatalf("phase = %s (%+v), want %s", state.Phase, state, want)
	}
	return state
}

func (h *terminalHarness) must(err error) {
	h.t.Helper()
	if err != nil {
		h.t.Fatal(err)
	}
}

func (h *terminalHarness) post(ctx context.Context, kind, payload string) error {
	return h.app.PostTerminalWindowMessage(ctx, TerminalWindowMessage{
		Kind: kind, Move: h.state().Move, Payload: json.RawMessage(payload),
	})
}

// opened leaves the window open with its page loading, moving with the page
// listening, and undocked with the terminals in it.
func (h *terminalHarness) opened() {
	h.t.Helper()
	h.must(h.app.OpenTerminalWindow(h.mainCtx()))
	h.wantPhase(terminalOpening)
}

func (h *terminalHarness) moving() {
	h.t.Helper()
	h.opened()
	_, err := h.app.AttachTerminalWindow(h.satCtx())
	h.must(err)
	h.wantPhase(terminalMoving)
}

func (h *terminalHarness) undocked() {
	h.t.Helper()
	h.moving()
	h.must(h.post(h.satCtx(), "installed", `null`))
	h.must(h.post(h.mainCtx(), "rest", `{}`))
	h.must(h.post(h.satCtx(), "released", `null`))
	h.wantPhase(terminalUndocked)
}

func (h *terminalHarness) docking() {
	h.t.Helper()
	h.undocked()
	h.must(h.app.DockTerminalWindow(h.mainCtx(), false))
	h.wantPhase(terminalDocking)
}

// got returns the messages a window was sent, with the payloads it has to fetch
// fetched.
func (h *terminalHarness) got(window *fakeNative) []string {
	h.t.Helper()
	window.mu.Lock()
	dispatched := slices.Clone(window.dispatched)
	window.mu.Unlock()
	var out []string
	for _, event := range dispatched {
		msg, ok := event.Data.(TerminalWindowMessage)
		if !ok || event.Name != eventTerminalWindowMessage {
			continue
		}
		payload := string(msg.Payload)
		if slices.Contains([]string{"list", "copy", "rest"}, msg.Kind) {
			payload = h.fetch(window, msg.Payload)
		}
		out = append(out, msg.Kind+" "+payload)
	}
	return out
}

func (h *terminalHarness) fetch(window *fakeNative, number json.RawMessage) string {
	var id uint64
	if err := json.Unmarshal(number, &id); err != nil {
		h.t.Fatalf("payload %s is not a number to fetch by: %v", number, err)
	}
	data, err := h.app.FetchTerminalWindowPayload(ctxForWindow(window), id)
	if err != nil {
		return "gone"
	}
	return string(data)
}

func (h *terminalHarness) saved() appstate.Window {
	state, _ := h.savedState()
	return state.TerminalWindow
}

// sent returns the phases published so far, each once.
func (h *terminalHarness) sent() []TerminalWindowPhase {
	h.mu.Lock()
	defer h.mu.Unlock()
	var phases []TerminalWindowPhase
	for _, event := range h.events {
		if state, ok := event.data.(TerminalWindowState); ok {
			phases = append(phases, state.Phase)
		}
	}
	return phases
}

func (h *terminalHarness) timer(delay time.Duration) *fakeTimer {
	h.t.Helper()
	for _, timer := range slices.Backward(h.liveTimers()) {
		if timer.delay == delay && !timer.isStopped() {
			return timer
		}
	}
	h.t.Fatalf("no timer of %s is running", delay)
	return nil
}

func TestTerminalsMoveOutAndBack(t *testing.T) {
	h := newTerminalHarness(t)
	h.opened()
	satellite := h.satellite()
	options := h.lastOptions()
	if options.Name != "terminal" || options.URL != "/#/terminal-window" || !options.Hidden ||
		options.MinWidth != 480 || options.MinHeight != 240 ||
		options.Mac.WebviewPreferences.TabFocusesLinks != application.Enabled {
		t.Fatalf("window options = %+v", options)
	}

	attach, err := h.app.AttachTerminalWindow(h.satCtx())
	h.must(err)
	if attach.State != h.wantPhase(terminalMoving) {
		t.Fatalf("attach answered %+v, want the state that was sent", attach.State)
	}
	h.must(h.post(h.mainCtx(), "list", `["term-1"]`))
	h.must(h.post(h.mainCtx(), "copy", `{"id":"term-1"}`))
	want := []string{`list ["term-1"]`, `copy {"id":"term-1"}`}
	// Twice: a fetch that failed on its way is made again.
	for range 2 {
		if got := h.got(satellite); !slices.Equal(got, want) {
			t.Fatalf("the terminal window got %q, want %q", got, want)
		}
	}
	if _, err := h.app.FetchTerminalWindowPayload(h.mainCtx(), 1); err == nil {
		t.Fatal("the main window could fetch what was sent to the terminal window")
	}
	if got := satellite.recorded(); slices.Contains(got, "show") {
		t.Fatalf("the window was shown before it had the terminals: %v", got)
	}
	h.must(h.post(h.satCtx(), "installed", `null`))
	h.must(h.post(h.mainCtx(), "rest", `{"term-1":[]}`))
	// The copies, which can be large, are not kept once they have arrived, and
	// the input is not once it is taken.
	for _, want := range [][]string{
		{`list gone`, `copy gone`, `rest {"term-1":[]}`},
		{`list gone`, `copy gone`, `rest gone`},
	} {
		if got := h.got(satellite); !slices.Equal(got, want) {
			t.Fatalf("the terminal window got %q, want %q", got, want)
		}
		if want[2] != `rest gone` {
			h.must(h.post(h.satCtx(), "released", `null`))
		}
	}
	if got := satellite.recorded(); !slices.Equal(got[len(got)-2:], []string{"show", "focus"}) {
		t.Fatalf("native calls = %v, want the window shown with focus", got)
	}
	if got := h.saved().Mode; got != appstate.ModeUndocked {
		t.Fatalf("saved mode = %q, want undocked", got)
	}

	h.must(h.post(h.satCtx(), "sessions", `"tabs"`))
	h.must(h.post(h.satCtx(), "command", `null`))
	h.must(h.app.DockTerminalWindow(h.satCtx(), false))
	h.must(h.post(h.satCtx(), "list", `["term-1"]`))
	h.must(h.post(h.satCtx(), "copy", `{"id":"term-1"}`))
	want = []string{`sessions "tabs"`, `command null`, `list ["term-1"]`, `copy {"id":"term-1"}`}
	if got := h.got(h.mainWin); !slices.Equal(got, want) {
		t.Fatalf("the main window got %q, want %q", got, want)
	}
	h.must(h.post(h.mainCtx(), "installed", `null`))
	if got := satellite.recorded(); got[len(got)-1] != "hide" {
		t.Fatalf("native calls = %v, want the window hidden until it has handed over", got)
	}
	// It can still hand over its input, and then it closes.
	h.must(h.post(ctxForWindow(satellite), "rest", `{"term-1":["x"]}`))
	if got := h.got(h.mainWin); got[len(got)-1] != `rest {"term-1":["x"]}` {
		t.Fatalf("the main window got %q, want the input that was left", got)
	}
	h.must(h.post(h.mainCtx(), "released", `null`))
	if satellite.countOf("close") != 1 || satellite.fire(events.Common.WindowClosing) {
		t.Fatalf("native calls = %v, want the window closed for good", satellite.recorded())
	}
	if h.mainWin.countOf("focus") != 1 {
		t.Fatalf("main window calls = %v, want it focused once", h.mainWin.recorded())
	}
	if got := h.saved().Mode; got != appstate.ModeDocked {
		t.Fatalf("saved mode = %q, want docked", got)
	}
	wantPhases := []TerminalWindowPhase{
		terminalOpening, terminalMoving, terminalUndocked, terminalDocking, terminalDocked,
	}
	if got := h.sent(); !slices.Equal(got, wantPhases) {
		t.Fatalf("phases sent = %v, want %v", got, wantPhases)
	}
	// And out again, in a new window.
	h.undocked()
	if h.createdCount() != 2 {
		t.Fatalf("%d windows were created, want 2", h.createdCount())
	}
}

func TestTerminalWindowRefusesWhatDoesNotBelong(t *testing.T) {
	kinds := []string{"list", "copy", "installed", "abort", "alive", "rest", "released", "sessions", "command", "left", "workspace", "other"}
	for _, tc := range []struct {
		phase           TerminalWindowPhase
		enter           func(*terminalHarness)
		main, satellite []string
	}{
		{terminalOpening, (*terminalHarness).opened, []string{"workspace"}, nil},
		{terminalMoving, (*terminalHarness).moving, []string{"list", "copy", "abort", "workspace"}, []string{"installed", "abort", "alive"}},
		{terminalUndocked, (*terminalHarness).undocked, []string{"rest", "workspace"}, []string{"released", "sessions", "command", "left"}},
		{
			terminalDocking, (*terminalHarness).docking,
			[]string{"installed", "abort", "workspace"},
			[]string{"list", "copy", "abort", "alive", "sessions", "command", "left"},
		},
	} {
		for _, from := range []string{"main", "satellite"} {
			for _, kind := range kinds {
				h := newTerminalHarness(t)
				tc.enter(h)
				ctx, allowed := h.mainCtx(), tc.main
				if from == "satellite" {
					ctx, allowed = h.satCtx(), tc.satellite
				}
				err := h.post(ctx, kind, `{}`)
				if want := slices.Contains(allowed, kind); (err == nil) != want {
					t.Errorf("%s from %s in phase %s: err = %v, want allowed %t", kind, from, tc.phase, err, want)
				}
			}
		}
	}

	h := newTerminalHarness(t)
	h.moving()
	stranger := ctxForWindow(newFakeNative(7, "terminal"))
	for name, err := range map[string]error{
		"an older move":        h.app.PostTerminalWindowMessage(h.satCtx(), TerminalWindowMessage{Kind: "installed", Move: h.state().Move - 1}),
		"an older copy":        h.app.PostTerminalWindowMessage(h.mainCtx(), TerminalWindowMessage{Kind: "copy", Move: h.state().Move - 1}),
		"another window":       h.post(stranger, "installed", `null`),
		"too large":            h.post(h.mainCtx(), "copy", strings.Repeat("x", terminalWindowMaxPayload+1)),
		"open by satellite":    h.app.OpenTerminalWindow(h.satCtx()),
		"focus by satellite":   h.app.FocusTerminalWindow(h.satCtx()),
		"force when answering": h.app.DockTerminalWindow(h.mainCtx(), true),
	} {
		if err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	if _, err := h.app.AttachTerminalWindow(h.mainCtx()); err == nil {
		t.Error("the main window could attach as the terminal window")
	}
	h.wantPhase(terminalMoving)
}

// Pressing the shortcut again, in either window, must not start a second move.
func TestTerminalWindowMovesOnceAtATime(t *testing.T) {
	h := newTerminalHarness(t)
	h.opened()
	move := h.state().Move
	h.must(h.app.OpenTerminalWindow(h.mainCtx()))
	h.must(h.app.DockTerminalWindow(h.mainCtx(), false))
	_, err := h.app.AttachTerminalWindow(h.satCtx())
	h.must(err)
	h.must(h.app.OpenTerminalWindow(h.mainCtx()))
	h.must(h.app.DockTerminalWindow(h.satCtx(), false))
	h.must(h.post(h.satCtx(), "installed", `null`))
	// Until the main window's input is handed over and taken, a dock would lose it.
	h.must(h.app.DockTerminalWindow(h.satCtx(), false))
	h.must(h.post(h.mainCtx(), "rest", `{"term-1":["x"]}`))
	h.must(h.app.DockTerminalWindow(h.satCtx(), false))
	if state := h.wantPhase(terminalUndocked); state.Move != move || h.createdCount() != 1 {
		t.Fatalf("move = %d with %d windows, want move %d with 1", state.Move, h.createdCount(), move)
	}
	h.must(h.post(h.satCtx(), "released", `null`))

	// With the window out, opening it again brings it forward.
	focused := h.satellite().countOf("focus")
	h.must(h.app.OpenTerminalWindow(h.mainCtx()))
	if h.createdCount() != 1 || h.satellite().countOf("focus") != focused+1 {
		t.Fatalf("%d windows, calls %v; want the one window focused", h.createdCount(), h.satellite().recorded())
	}
}

func TestTerminalMoveCalledOff(t *testing.T) {
	for _, tc := range []struct {
		name   string
		enter  func(*terminalHarness)
		end    func(*terminalHarness)
		phase  TerminalWindowPhase
		stuck  bool
		reason string
	}{
		{"the page never loads", (*terminalHarness).opened, func(h *terminalHarness) { h.timer(terminalMoveDeadline).fire() }, terminalDocked, false, "did not answer"},
		{"the window goes quiet on the way out", (*terminalHarness).moving, func(h *terminalHarness) { h.timer(terminalMoveDeadline).fire() }, terminalDocked, false, "did not answer"},
		{"the main window cannot go on", (*terminalHarness).moving, func(h *terminalHarness) { h.must(h.post(h.mainCtx(), "abort", `{"reason":"no copy"}`)) }, terminalDocked, false, "no copy"},
		{"the page starts over on the way out", (*terminalHarness).moving, func(h *terminalHarness) {
			if _, err := h.app.AttachTerminalWindow(h.satCtx()); err == nil {
				h.t.Error("the second attach was accepted")
			}
		}, terminalDocked, false, "started over"},
		{"the window does not answer when it is to dock", (*terminalHarness).docking, func(h *terminalHarness) { h.timer(terminalMoveDeadline).fire() }, terminalUndocked, true, "did not answer"},
		{"the main window misses output", (*terminalHarness).docking, func(h *terminalHarness) { h.must(h.post(h.mainCtx(), "abort", `{"reason":"a hole"}`)) }, terminalUndocked, false, "a hole"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newTerminalHarness(t)
			tc.enter(h)
			satellite := h.satellite()
			tc.end(h)
			state := h.wantPhase(tc.phase)
			if state.Stuck != tc.stuck || !strings.Contains(state.Reason, tc.reason) || state.Lost {
				t.Fatalf("state = %+v, want stuck %t and a reason with %q", state, tc.stuck, tc.reason)
			}
			closed := satellite.countOf("close") == 1
			if want := tc.phase == terminalDocked; closed != want {
				t.Fatalf("window closed = %t, want %t", closed, want)
			}
			if want := string(tc.phase); h.saved().Mode != want {
				t.Fatalf("saved mode = %q, want %q", h.saved().Mode, want)
			}
			// A late answer to the move that was called off changes nothing.
			_ = h.post(ctxForWindow(satellite), "installed", `null`)
			_ = h.post(h.mainCtx(), "installed", `null`)
			h.wantPhase(tc.phase)
		})
	}
}

func TestTerminalWindowThatIsBusyIsNotGivenUp(t *testing.T) {
	h := newTerminalHarness(t)
	h.docking()
	first := h.timer(terminalMoveDeadline)
	h.must(h.post(h.satCtx(), "alive", `null`))
	if !first.isStopped() {
		t.Fatal("a word from the window did not start the deadline over")
	}
	h.timer(terminalMoveDeadline)
}

func TestTerminalsComeBackWithoutTheirWindow(t *testing.T) {
	for name, lose := range map[string]func(*terminalHarness){
		"the user docks without it": func(h *terminalHarness) {
			h.docking()
			h.timer(terminalMoveDeadline).fire()
			h.must(h.app.DockTerminalWindow(h.mainCtx(), true))
		},
		"its page starts over": func(h *terminalHarness) {
			h.undocked()
			if _, err := h.app.AttachTerminalWindow(h.satCtx()); err == nil {
				h.t.Error("the second attach was accepted")
			}
		},
		"its page starts over while docking": func(h *terminalHarness) {
			h.docking()
			_, _ = h.app.AttachTerminalWindow(h.satCtx())
		},
	} {
		t.Run(name, func(t *testing.T) {
			h := newTerminalHarness(t)
			lose(h)
			state := h.wantPhase(terminalDocked)
			if !state.Lost || h.satellite().countOf("close") != 1 || h.saved().Mode != appstate.ModeDocked {
				t.Fatalf("state = %+v, calls %v, saved %+v", state, h.satellite().recorded(), h.saved())
			}
			// The old window's page cannot act on the terminals any more.
			if err := h.post(h.satCtx(), "sessions", `null`); err == nil {
				t.Error("the lost window could still post")
			}
			h.undocked()
			if h.wantPhase(terminalUndocked).Lost {
				t.Error("the next move still says the terminals were lost")
			}
		})
	}
}

func TestClosingTheTerminalWindowDocksIt(t *testing.T) {
	h := newTerminalHarness(t)
	h.undocked()
	if !h.satellite().fire(events.Common.WindowClosing) {
		t.Fatal("the close button closed the window with the terminals in it")
	}
	h.wantPhase(terminalDocking)
	if !h.satellite().fire(events.Common.WindowClosing) {
		t.Fatal("a second press closed the window while its terminals were on their way")
	}
}

func TestTerminalHandoverFirstResultWins(t *testing.T) {
	const marker = `{"term-1":[{"text":"marker"}]}`
	for _, tc := range []struct {
		name, rest string
	}{
		{"on time", marker},
		{"confirmed empty", `{}`},
		{"timeout", `null`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newTerminalHarness(t)
			h.moving()
			h.must(h.post(h.satCtx(), "installed", `null`))
			deadline := h.timer(terminalHandoverWait)
			if tc.rest == "null" {
				deadline.fire()
			} else {
				h.must(h.post(h.mainCtx(), "rest", tc.rest))
				deadline.fireRegardless() // raced the sender
			}
			// A retry or a late sender cannot replace a result or enqueue it twice.
			h.must(h.post(h.mainCtx(), "rest", marker))
			if got := h.got(h.satellite()); !slices.Equal(got, []string{"rest " + tc.rest}) {
				t.Fatalf("got %q, want only the first handover (%s)", got, tc.rest)
			}
			ack := h.timer(terminalHandoverWait)
			h.must(h.post(h.satCtx(), "released", `null`))
			h.must(h.app.DockTerminalWindow(h.satCtx(), false))
			h.must(h.post(h.mainCtx(), "installed", `null`))
			h.must(h.post(h.satCtx(), "rest", marker))
			ack.fireRegardless()
			if got := h.got(h.mainWin); !slices.Equal(got, []string{"rest " + marker}) {
				t.Fatalf("a late timer affected the next handover: %q", got)
			}
			h.must(h.post(h.mainCtx(), "released", `null`))
		})
	}
}

func TestTerminalHandoverDoesNotWaitForever(t *testing.T) {
	h := newTerminalHarness(t)
	h.docking()
	satellite := h.satellite()
	h.must(h.post(h.mainCtx(), "installed", `null`))
	if err := h.app.OpenTerminalWindow(h.mainCtx()); err == nil {
		t.Fatal("a second terminal window could open before the first had closed")
	}
	h.timer(terminalHandoverWait).fire()
	if got := h.got(h.mainWin); got[len(got)-1] != "rest null" {
		t.Fatalf("the main window got %q, want missing input distinguished from an empty handover", got)
	}
	if satellite.countOf("close") != 1 {
		t.Fatalf("native calls = %v, want the window closed", satellite.recorded())
	}
	if err := h.post(ctxForWindow(satellite), "rest", `{}`); err == nil {
		t.Fatal("the closed window could still hand over")
	}
	// Nor does Firn wait forever for the main window to take it.
	h.timer(terminalHandoverWait).fire()
	h.undocked()
}

// Hiding a full-screen window leaves its space behind, black.
func TestFullScreenTerminalWindowIsClosedWithoutHidingIt(t *testing.T) {
	h := newTerminalHarness(t)
	h.docking()
	satellite := h.satellite()
	satellite.mu.Lock()
	satellite.fullscreen = true
	satellite.mu.Unlock()
	h.must(h.post(h.mainCtx(), "installed", `null`))
	h.must(h.post(ctxForWindow(satellite), "rest", `{}`))
	if satellite.countOf("hide") != 0 || satellite.countOf("close") != 1 {
		t.Fatalf("native calls = %v, want it closed and never hidden", satellite.recorded())
	}
}

func TestTerminalWindowThatCannotOpen(t *testing.T) {
	h := newTerminalHarness(t)
	h.failFactoryOnce()
	h.must(h.app.OpenTerminalWindow(h.mainCtx()))
	if state := h.wantPhase(terminalDocked); !strings.Contains(state.Reason, "could not be created") {
		t.Fatalf("state = %+v, want the reason", state)
	}
	h.undocked()
}

func TestTerminalWindowQuit(t *testing.T) {
	permit := func(h *terminalHarness) {
		h.app.closeMu.Lock()
		h.app.closePhase = closePermitted
		h.app.closeMu.Unlock()
		h.app.saveTerminalFrameForShutdown()
	}
	for _, tc := range []struct {
		phase TerminalWindowPhase
		enter func(*terminalHarness)
		mode  string
	}{
		{terminalMoving, (*terminalHarness).moving, appstate.ModeDocked},
		{terminalUndocked, (*terminalHarness).undocked, appstate.ModeUndocked},
		{terminalDocking, (*terminalHarness).docking, appstate.ModeUndocked},
		{terminalDocked, func(h *terminalHarness) {
			// Quit overtakes the save that follows docking.
			h.docking()
			h.satellite().setFrame(application.Rect{X: 70, Y: 80, Width: 900, Height: 500})
			emit := h.app.emitFn
			h.app.emitFn = func(name string, data any) {
				emit(name, data)
				if state, ok := data.(TerminalWindowState); ok && state.Phase == terminalDocked {
					permit(h)
					h.writeFile("at-quit", []byte(h.saved().Mode))
				}
			}
			h.must(h.post(h.mainCtx(), "installed", `null`))
			if atQuit, _ := h.readFile("at-quit"); string(atQuit) != appstate.ModeDocked {
				t.Errorf("saved mode at quit = %q, want docked", atQuit)
			}
		}, appstate.ModeDocked},
	} {
		h := newTerminalHarness(t)
		tc.enter(h)
		h.satellite().setFrame(application.Rect{X: 70, Y: 80, Width: 900, Height: 500})
		permit(h)
		saved := h.saved()
		if saved.Mode != tc.mode || saved.X != 70 {
			t.Errorf("quit while %s saved %+v, want mode %q and the last frame", tc.phase, saved, tc.mode)
		}
		// The platform may close the window now, and nothing starts any more.
		if h.satellite().fire(events.Common.WindowClosing) {
			t.Errorf("quit while %s: the window refused to close", tc.phase)
		}
		if err := h.app.OpenTerminalWindow(h.mainCtx()); err == nil {
			t.Errorf("quit while %s: a window could still open", tc.phase)
		}
	}
}

const savedTerminalWindow = `{"version":1,"state":{` +
	`"golemWindow":{"mode":"undocked","x":1,"y":2,"width":480,"height":720},` +
	`"terminalWindow":{"mode":"undocked","x":5000,"y":60,"width":1000,"height":400}}}`

func TestTerminalWindowComesBackAfterARelaunch(t *testing.T) {
	h := newTerminalHarness(t)
	h.writeFile(h.appStatePath(), []byte(savedTerminalWindow))
	h.app.loadTerminalWindowPreference()
	if !h.wantPhase(terminalDocked).RestorePending {
		t.Fatal("the saved window is not to be restored")
	}
	h.opened()
	// The platform moves the hidden window as it creates it. A save then, or
	// quitting before the window is back, keeps it undocked.
	h.satellite().fire(events.Common.WindowDidMove)
	h.timer(golemBoundsDebounce).fire()
	if h.saved().Mode != appstate.ModeUndocked {
		t.Fatalf("saved = %+v, want undocked while the window comes back", h.saved())
	}
	_, err := h.app.AttachTerminalWindow(h.satCtx())
	h.must(err)
	h.must(h.post(h.satCtx(), "installed", `null`))
	if state := h.wantPhase(terminalUndocked); !state.Restored || state.RestorePending {
		t.Fatalf("state = %+v, want a restored window and no second restore", state)
	}
	if h.satellite().countOf("show") != 1 || h.satellite().countOf("focus") != 0 || h.mainWin.countOf("focus") != 0 {
		t.Fatalf("calls = %v and %v, want the window shown and no focus taken", h.satellite().recorded(), h.mainWin.recorded())
	}
	// It was on a display that is gone: it is whole on the one there is.
	options := h.lastOptions()
	if options.X < 0 || options.X+1000 > 2560 || options.Y < 0 || options.Y+400 > 1440 {
		t.Fatalf("placed at %d,%d, want it on the 2560x1440 display", options.X, options.Y)
	}
	// Golem's window is where it was.
	state, _ := h.savedState()
	if want := (appstate.Window{Mode: "undocked", X: 1, Y: 2, Width: 480, Height: 720}); state.GolemWindow != want {
		t.Fatalf("saved golem window = %+v, want %+v", state.GolemWindow, want)
	}
}

func TestTerminalWindowSavesWhereItIsMoved(t *testing.T) {
	h := newTerminalHarness(t)
	h.undocked()
	h.satellite().setFrame(application.Rect{X: -300, Y: 40, Width: 700, Height: 300})
	h.satellite().fire(events.Common.WindowDidMove)
	h.timer(golemBoundsDebounce).fire()
	want := appstate.Window{Mode: appstate.ModeUndocked, X: -300, Y: 40, Width: 700, Height: 300}
	if got := h.saved(); got != want {
		t.Fatalf("saved = %+v, want %+v", got, want)
	}
}

// Moved to the other display and docked at once, before the save that waits for
// the end of a drag.
func TestTerminalWindowKeepsItsLastPlaceWhenItDocks(t *testing.T) {
	h := newTerminalHarness(t)
	h.undocked()
	h.satellite().setFrame(application.Rect{X: 2600, Y: 40, Width: 700, Height: 300})
	h.satellite().fire(events.Common.WindowDidMove)
	h.must(h.app.DockTerminalWindow(h.satCtx(), false))
	h.must(h.post(h.mainCtx(), "installed", `null`))
	want := appstate.Window{Mode: appstate.ModeDocked, X: 2600, Y: 40, Width: 700, Height: 300}
	if got := h.saved(); got != want {
		t.Fatalf("saved = %+v, want %+v", got, want)
	}
}

// The old window may hand over its input the moment it hears that it is docked,
// and it is closed for that. By then it has to be hidden: Wails does not guard
// hiding a window that is gone.
func TestDockedTerminalWindowIsHiddenBeforeItCanClose(t *testing.T) {
	h := newTerminalHarness(t)
	h.docking()
	satellite := h.satellite()
	emit := h.app.emitFn
	h.app.emitFn = func(name string, data any) {
		emit(name, data)
		if state, ok := data.(TerminalWindowState); ok && state.Phase == terminalDocked {
			h.must(h.post(ctxForWindow(satellite), "rest", `{}`))
		}
	}
	h.must(h.post(h.mainCtx(), "installed", `null`))
	if got := satellite.recorded(); !slices.Equal(got[len(got)-2:], []string{"hide", "close"}) {
		t.Fatalf("native calls = %v, want hide and then close", got)
	}
}

func TestTerminalWindowLearnsTheWorkspace(t *testing.T) {
	h := newTerminalHarness(t)
	h.must(h.post(h.mainCtx(), "workspace", `"/one"`))
	h.opened()
	h.must(h.post(h.mainCtx(), "workspace", `"/two"`))
	attach, err := h.app.AttachTerminalWindow(h.satCtx())
	h.must(err)
	if string(attach.Workspace) != `"/two"` {
		t.Fatalf("workspace = %s, want the latest", attach.Workspace)
	}
	h.must(h.post(h.satCtx(), "installed", `null`))
	h.must(h.post(h.mainCtx(), "workspace", `"/three"`))
	if got := h.got(h.satellite()); !slices.Contains(got, `workspace "/three"`) {
		t.Fatalf("the terminal window got %q, want the new folder", got)
	}
}

func TestTerminalWindowSaveFailureIsSaid(t *testing.T) {
	h := newTerminalHarness(t)
	h.writeFile(h.appStatePath(), []byte(`{"version":99}`))
	h.undocked()
	h.mu.Lock()
	defer h.mu.Unlock()
	said := 0
	for _, event := range h.events {
		if event.name == eventGolemWindowPreferenceError {
			said++
		}
	}
	if said != 1 {
		t.Fatalf("the failure was said %d times, want once", said)
	}
	if _, err := h.app.appStateStore.Load(); !errors.Is(err, appstate.ErrUnknownVersion) {
		t.Fatalf("the newer file was changed: %v", err)
	}
}

func TestTerminalWindowStateWireShape(t *testing.T) {
	b, err := json.Marshal(TerminalWindowState{Phase: terminalUndocked, Move: 3, Revision: 9, Stuck: true, Reason: "r"})
	want := `{"phase":"undocked","move":3,"revision":9,"restorePending":false,"restored":false,"lost":false,"stuck":true,"reason":"r"}`
	if err != nil || string(b) != want {
		t.Fatalf("wire shape = %s (%v), want %s - terminalWindow/move.ts depends on it", b, err, want)
	}
}
