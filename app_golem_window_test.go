package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	goruntime "runtime"
	"strings"
	"testing"

	"firn/internal/appstate"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// Embed the runtime interface; override only methods exercised by these tests.
// Matching a name alone must never authenticate a replaced window.
type fakeWindow struct {
	application.Window
	id   uint
	name string
}

func (f *fakeWindow) ID() uint     { return f.id }
func (f *fakeWindow) Name() string { return f.name }
func ctxForWindow(w application.Window) context.Context {
	if w == nil {
		return context.Background()
	}
	return context.WithValue(context.Background(), application.WindowKey, w)
}

func TestCallerRoleFromCurrentWindowContext(t *testing.T) {
	mainWindow := &fakeWindow{id: 1, name: "main"}
	satellite := &fakeWindow{id: 2, name: "golem"}
	for _, tc := range []struct {
		name   string
		caller application.Window
		want   string
	}{
		{"main", mainWindow, "main"},
		{"satellite", satellite, "satellite"},
		{"old same-name satellite", &fakeWindow{id: 3, name: "golem"}, ""},
		{"wrong main", &fakeWindow{id: 4, name: "main"}, ""},
		{"absent", nil, ""},
		{"typed-nil caller", (*application.WebviewWindow)(nil), ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := callerRole(ctxForWindow(tc.caller), mainWindow, satellite)
			if got != tc.want || (err != nil) != (tc.want == "") {
				t.Fatalf("callerRole = %q, %v; want %q", got, err, tc.want)
			}
		})
	}
}

func TestCallerRoleWithTypedNilHandleNeverPanics(t *testing.T) {
	// A typed-nil *application.WebviewWindow boxed into the application.Window
	// interface parameter is a non-nil interface: `handle != nil` passes, and
	// handle.ID() then dereferences a nil receiver. callerRole must normalize
	// this to a genuine nil and return an error, never panic.
	var nilMain *application.WebviewWindow
	var nilSatellite *application.WebviewWindow
	mainWindow := &fakeWindow{id: 1, name: "main"}
	satellite := &fakeWindow{id: 2, name: "golem"}
	caller := &fakeWindow{id: 99, name: "other"}

	for _, tc := range []struct {
		name       string
		mainWindow application.Window
		satellite  application.Window
	}{
		{"typed-nil main handle", nilMain, satellite},
		{"typed-nil satellite handle", mainWindow, nilSatellite},
		{"both handles typed-nil", nilMain, nilSatellite},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := callerRole(ctxForWindow(caller), tc.mainWindow, tc.satellite)
			if err == nil {
				t.Fatalf("callerRole = %q, nil; want an error for an unmatched caller against a typed-nil handle", got)
			}
		})
	}
}

func TestValidateGolemWindowMessageRoles(t *testing.T) {
	ok := json.RawMessage(`{"a":1}`)
	cases := []struct {
		name     string
		msg      GolemWindowMessage
		from     string
		instance uint64
		err      string
	}{
		{"main publishes view", GolemWindowMessage{Kind: "view", Instance: 3, Revision: 1, Payload: ok}, "main", 3, ""},
		{"main publishes view error", GolemWindowMessage{Kind: "view-error", Instance: 3, Revision: 1, Payload: ok}, "main", 3, ""},
		{"view error needs revision", GolemWindowMessage{Kind: "view-error", Instance: 3, Payload: ok}, "main", 3, "zero id and a positive revision"},
		{"view error carries no id", GolemWindowMessage{Kind: "view-error", Instance: 3, ID: 1, Revision: 1, Payload: ok}, "main", 3, "zero id and a positive revision"},
		{"satellite cannot publish view error", GolemWindowMessage{Kind: "view-error", Instance: 3, Revision: 1, Payload: ok}, "satellite", 3, "kind view-error not allowed from satellite"},
		{"satellite cannot publish view", GolemWindowMessage{Kind: "view", Instance: 3, Payload: ok}, "satellite", 3, "kind view not allowed from satellite"},
		{"satellite sends action with id", GolemWindowMessage{Kind: "action", Instance: 3, ID: 7, Payload: ok}, "satellite", 3, ""},
		{"action needs an id", GolemWindowMessage{Kind: "action", Instance: 3, Payload: ok}, "satellite", 3, "action requires an id"},
		{"main cannot send action", GolemWindowMessage{Kind: "action", Instance: 3, ID: 1, Payload: ok}, "main", 3, "kind action not allowed from main"},
		{"stale instance", GolemWindowMessage{Kind: "ready", Instance: 2}, "satellite", 3, "stale window instance"},
		{"unknown kind", GolemWindowMessage{Kind: "patch", Instance: 3, Payload: ok}, "main", 3, "unknown kind"},
		{"oversized payload", GolemWindowMessage{Kind: "view", Instance: 3, Revision: 1, Payload: json.RawMessage(strings.Repeat("x", golemWindowMaxPayload+1))}, "main", 3, "payload too large"},
		{"drafts from satellite", GolemWindowMessage{Kind: "drafts", Instance: 3, ID: 2, Payload: ok}, "satellite", 3, ""},
		{"drafts from main", GolemWindowMessage{Kind: "drafts", Instance: 3, ID: 2, Payload: ok}, "main", 3, ""},
		{"ack from main", GolemWindowMessage{Kind: "ack", Instance: 3, Payload: ok}, "main", 3, ""},
		{"ack from satellite", GolemWindowMessage{Kind: "ack", Instance: 3, Payload: ok}, "satellite", 3, ""},
		{"zero window instance rejected", GolemWindowMessage{Kind: "ready", Instance: 0}, "satellite", 0, "stale window instance"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := validateGolemWindowMessage(tc.msg, tc.from, tc.instance)
			if tc.err == "" && err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if tc.err != "" && (err == nil || !strings.Contains(err.Error(), tc.err)) {
				t.Fatalf("err = %v, want containing %q", err, tc.err)
			}
		})
	}
}

// Firn saves the Golem window's real size and creates it at that size on the
// next launch, so a window created even one point short shrinks on every
// restart. Wails creates macOS windows a point short in each direction, and
// golemCreateSize asks for one more there and nowhere else.
func TestGolemCreateSizeCancelsTheMacOSShortfall(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		goos          string
		width, height int
	}{
		{goos: "darwin", width: 481, height: 721},
		{goos: "linux", width: 480, height: 720},
		{goos: "windows", width: 480, height: 720},
	} {
		width, height := golemCreateSize(480, 720, tc.goos)
		if width != tc.width || height != tc.height {
			t.Errorf("golemCreateSize(480, 720, %q) = %dx%d, want %dx%d",
				tc.goos, width, height, tc.width, tc.height)
		}
	}

	options := golemWindowOptions(appstate.GolemWindow{X: 10, Y: 20, Width: 480, Height: 720})
	wantWidth, wantHeight := 480, 720
	if goruntime.GOOS == "darwin" {
		wantWidth, wantHeight = 481, 721
	}
	if options.Width != wantWidth || options.Height != wantHeight {
		t.Fatalf("golemWindowOptions on %s asks for %dx%d, want %dx%d",
			goruntime.GOOS, options.Width, options.Height, wantWidth, wantHeight)
	}
	// The minimums and the position are the placed frame's own: only the size
	// Wails is asked for makes up the shortfall.
	if options.X != 10 || options.Y != 20 || options.MinWidth != golemWindowMinWidth ||
		options.MinHeight != golemWindowMinHeight {
		t.Fatalf("golemWindowOptions position and minimums = (%d,%d) %dx%d, want (10,20) %dx%d",
			options.X, options.Y, options.MinWidth, options.MinHeight,
			golemWindowMinWidth, golemWindowMinHeight)
	}
}

// golemCreateSize compensates for one line of the pinned Wails module. When
// Wails stops creating macOS windows a point short, this fails, and
// golemCreateSize's darwin case has to go: left in, it would grow the Golem
// window by a point on every restart.
func TestWailsStillCreatesMacOSWindowsAPointShort(t *testing.T) {
	t.Parallel()

	// The source this test binary was compiled against, found through a Wails
	// function's recorded file, not through `go list`: TestMain moves HOME,
	// and with it the default module cache.
	pc := reflect.ValueOf(application.NewWindow).Pointer()
	file, _ := goruntime.FuncForPC(pc).FileLine(pc)
	dir := filepath.Dir(file)
	src, err := os.ReadFile(filepath.Join(dir, "webview_window_darwin.go"))
	if err != nil {
		t.Fatalf("read the Wails macOS window source beside %s: %v", file, err)
	}
	const shortfall = "NSRect contentRect = NSMakeRect(0, 0, width-1, height-1);"
	if !bytes.Contains(src, []byte(shortfall)) {
		t.Fatalf("%s no longer contains %q: re-check how this Wails sizes a macOS window, "+
			"and if it no longer comes out a point short, remove golemCreateSize's darwin case",
			dir, shortfall)
	}
}
