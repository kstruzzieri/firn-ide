package main

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// main() is the one place the App is joined to the v3 runtime, and none of
// that wiring is reachable from a unit test: application.New starts a real
// platform app. So the wiring is checked structurally instead. Every clause
// below is load-bearing, and silently losing one breaks a whole feature with
// no failing test:
//
//   - Services / application.NewService(app): without it the generated
//     bindings resolve to nothing and the entire frontend API is dead.
//   - ShouldQuit: app.shouldQuit: the §5.5 close handshake's OS edge. Absent,
//     Cmd+Q quits immediately and skips the drain.
//   - DisableDefaultSignalHandler: true: Wails v3.1.0 starts a SIGINT/SIGTERM
//     handler that asks for one quit and then stops reading signals, so once
//     a user cancels that quit, every later signal is swallowed and only
//     SIGKILL ends Firn. Disabled, a signal ends Firn at once, as on beta.16.
//   - app.v3app and app.mainWindow: the handles (*App).emit, (*App).quit,
//     ToggleMaximize and OpenFolderDialog need; unset, they all no-op.
//   - the events.Common.WindowClosing hook calling app.handleMainWindowClosing:
//     without it the close button bypasses the handshake entirely.
//   - wapp.Menu.Set(buildAppMenu(app, wapp)), inside
//     `if goruntime.GOOS != "linux"`: the only registration of the global
//     menu. Absent, Navigate/Workspace vanish on macOS and Windows, and macOS
//     also loses the App menu and the Edit menu's clipboard roles that wire
//     Cmd+C/V/X/A into the webview's responder chain, and Firn's own Undo and
//     Redo (#786). Unguarded, GTK3 draws it as a classic menu
//     bar under Linux's title bar (#645).
//   - preferDarkGTKTheme(wapp): without it GTK3 draws a light title bar over
//     Firn's dark-only window on Linux (#645).
//   - WebviewWindowOptions.Name: golemWindowNameMain: #271 verifies every bound
//     window call against a live handle's id AND name. Without the name, main
//     matches nothing and every Golem window binding refuses its own caller.
//   - app.golemWindowFactory / app.screenBounds / app.golemWindowPresent: the
//     three native seams the #271 window machine needs. They are installed once
//     here rather than lazily inside a concurrent bound call; unset, undocking
//     is impossible and a close can never observe its own retirement.
//   - app.loadGolemWindowPreference(): the one read of the persisted Golem
//     window mode. Absent, an undocked window is never restored after a restart.
//   - WebviewWindowOptions.UseApplicationMenu: true: Windows attaches the
//     global menu (Navigate/Workspace) to a window only when this is true;
//     absent, that build silently loses the menu and its accelerators. Linux
//     sets no global menu (#645), and macOS ignores the flag and always uses
//     the NSApp menu.
//
// The matching is deliberately shallow - identifiers and selector paths, not
// types - so it states the shape of the wiring without duplicating main.go.

const mainWiringFile = "main.go"

// selectorPath renders an identifier or a chain of selectors as a dotted
// string ("app.v3app", "events.Common.WindowClosing"), or "" for anything
// else.
func selectorPath(expr ast.Expr) string {
	switch node := expr.(type) {
	case *ast.Ident:
		return node.Name
	case *ast.SelectorExpr:
		prefix := selectorPath(node.X)
		if prefix == "" {
			return ""
		}
		return prefix + "." + node.Sel.Name
	default:
		return ""
	}
}

// containsCallTo reports whether node contains a call whose callee is exactly
// the given dotted selector path. When args is non-nil the call's arguments
// must also render to exactly those selector paths.
func containsCallTo(node ast.Node, path string, args ...string) bool {
	found := false
	ast.Inspect(node, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		if selectorPath(call.Fun) != path {
			return true
		}
		if args != nil {
			if len(call.Args) != len(args) {
				return true
			}
			for i, want := range args {
				if selectorPath(call.Args[i]) != want {
					return true
				}
			}
		}
		found = true
		return false
	})
	return found
}

// fieldValue returns the value of the named field in any composite literal
// under node, or nil when the field is absent.
func fieldValue(node ast.Node, field string) ast.Expr {
	var value ast.Expr
	ast.Inspect(node, func(n ast.Node) bool {
		kv, ok := n.(*ast.KeyValueExpr)
		if !ok {
			return true
		}
		if key, isIdent := kv.Key.(*ast.Ident); isIdent && key.Name == field {
			value = kv.Value
			return false
		}
		return true
	})
	return value
}

// mainWindowOptionField returns the value of one field of the
// application.WebviewWindowOptions literal. fieldValue is not enough for Name:
// application.Options carries one too, and it is written first.
func mainWindowOptionField(node ast.Node, field string) ast.Expr {
	var value ast.Expr
	ast.Inspect(node, func(n ast.Node) bool {
		lit, ok := n.(*ast.CompositeLit)
		if !ok || selectorPath(lit.Type) != "application.WebviewWindowOptions" {
			return true
		}
		for _, element := range lit.Elts {
			kv, isPair := element.(*ast.KeyValueExpr)
			if !isPair {
				continue
			}
			if key, isIdent := kv.Key.(*ast.Ident); isIdent && key.Name == field {
				value = kv.Value
				return false
			}
		}
		return true
	})
	return value
}

// assignsTo reports whether node contains an assignment whose left-hand side
// is the given dotted selector path.
func assignsTo(node ast.Node, path string) bool {
	found := false
	ast.Inspect(node, func(n ast.Node) bool {
		assign, ok := n.(*ast.AssignStmt)
		if !ok {
			return true
		}
		for _, lhs := range assign.Lhs {
			if selectorPath(lhs) == path {
				found = true
				return false
			}
		}
		return true
	})
	return found
}

// registersWindowClosingHook reports whether node contains a RegisterHook call
// for events.Common.WindowClosing whose handler calls
// app.handleMainWindowClosing.
func registersWindowClosingHook(node ast.Node) bool {
	found := false
	ast.Inspect(node, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		if !strings.HasSuffix(selectorPath(call.Fun), ".RegisterHook") || len(call.Args) != 2 {
			return true
		}
		if selectorPath(call.Args[0]) != "events.Common.WindowClosing" {
			return true
		}
		if containsCallTo(call.Args[1], "app.handleMainWindowClosing") {
			found = true
			return false
		}
		return true
	})
	return found
}

// callsMenuSet reports whether node registers the menu buildAppMenu returns as
// the global application menu. UseApplicationMenu on its own attaches nothing:
// the framework also needs an application menu to have been set.
func callsMenuSet(node ast.Node) bool {
	found := false
	ast.Inspect(node, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		if !strings.HasSuffix(selectorPath(call.Fun), ".Menu.Set") || len(call.Args) != 1 {
			return true
		}
		if containsCallTo(call.Args[0], "buildAppMenu") {
			found = true
			return false
		}
		return true
	})
	return found
}

// menuSetSkipsLinux reports whether node sets the application menu inside
// `if goruntime.GOOS != "linux"` (#645). On GTK3 Wails draws any application
// menu as a classic menu bar under the title bar, which Firn leaves off, so
// Linux gets no menu at all.
func menuSetSkipsLinux(node ast.Node) bool {
	found := false
	ast.Inspect(node, func(n ast.Node) bool {
		ifStmt, ok := n.(*ast.IfStmt)
		if !ok {
			return true
		}
		cond, ok := ifStmt.Cond.(*ast.BinaryExpr)
		if !ok || cond.Op != token.NEQ || selectorPath(cond.X) != "goruntime.GOOS" {
			return true
		}
		if lit, ok := cond.Y.(*ast.BasicLit); !ok || lit.Value != `"linux"` {
			return true
		}
		if callsMenuSet(ifStmt.Body) {
			found = true
			return false
		}
		return true
	})
	return found
}

// scanMainWiring returns one description per missing wiring clause, or an
// empty slice when main() wires everything.
func scanMainWiring(fn *ast.FuncDecl) []string {
	var missing []string

	services := fieldValue(fn.Body, "Services")
	if services == nil || !containsCallTo(services, "application.NewService", "app") {
		missing = append(missing, "Options.Services must register application.NewService(app)")
	}

	if shouldQuit := fieldValue(fn.Body, "ShouldQuit"); selectorPath(shouldQuit) != "app.shouldQuit" {
		missing = append(missing, "Options.ShouldQuit must be app.shouldQuit")
	}
	if noSignals := fieldValue(fn.Body, "DisableDefaultSignalHandler"); selectorPath(noSignals) != "true" {
		missing = append(missing, "Options must set DisableDefaultSignalHandler: true")
	}
	if !assignsTo(fn.Body, "app.v3app") {
		missing = append(missing, "main must assign app.v3app")
	}
	if !assignsTo(fn.Body, "app.mainWindow") {
		missing = append(missing, "main must assign app.mainWindow")
	}
	if !callsMenuSet(fn.Body) {
		missing = append(missing, "main must call wapp.Menu.Set(buildAppMenu(app, wapp))")
	}
	if !menuSetSkipsLinux(fn.Body) {
		missing = append(missing, `main must set the application menu only inside if goruntime.GOOS != "linux"`)
	}
	if !containsCallTo(fn.Body, "preferDarkGTKTheme", "wapp") {
		missing = append(missing, "main must call preferDarkGTKTheme(wapp)")
	}
	if useAppMenu := fieldValue(fn.Body, "UseApplicationMenu"); selectorPath(useAppMenu) != "true" {
		missing = append(missing, "WebviewWindowOptions must set UseApplicationMenu: true")
	}
	if !registersWindowClosingHook(fn.Body) {
		missing = append(missing, "main must register events.Common.WindowClosing calling app.handleMainWindowClosing")
	}

	if name := mainWindowOptionField(fn.Body, "Name"); selectorPath(name) != "golemWindowNameMain" {
		missing = append(missing, "WebviewWindowOptions must set Name: golemWindowNameMain")
	}
	for _, seam := range []string{"app.golemWindowFactory", "app.screenBounds", "app.golemWindowPresent"} {
		if !assignsTo(fn.Body, seam) {
			missing = append(missing, "main must assign "+seam)
		}
	}
	if !containsCallTo(fn.Body, "app.loadGolemWindowPreference") {
		missing = append(missing, "main must call app.loadGolemWindowPreference()")
	}

	return missing
}

// parseMainFunc returns the `func main()` declaration in src, which is read
// from mainWiringFile when src is nil.
func parseMainFunc(t *testing.T, name string, src any) *ast.FuncDecl {
	t.Helper()

	file, err := parser.ParseFile(token.NewFileSet(), name, src, 0)
	if err != nil {
		t.Fatalf("parser.ParseFile(%s) error = %v, want nil", name, err)
	}
	for _, decl := range file.Decls {
		if fn, ok := decl.(*ast.FuncDecl); ok && fn.Recv == nil && fn.Name.Name == "main" && fn.Body != nil {
			return fn
		}
	}
	t.Fatalf("%s declares no func main() with a body", name)
	return nil
}

func TestMainWiresTheAppIntoTheV3Runtime(t *testing.T) {
	t.Parallel()

	missing := scanMainWiring(parseMainFunc(t, mainWiringFile, nil))

	if len(missing) > 0 {
		t.Fatalf("main() wiring gaps:\n%s", strings.Join(missing, "\n"))
	}
}

// screenWindow is a main window that reports which display it is on.
type screenWindow struct {
	fakeWindow
	screen *application.Screen
	err    error
}

func (w *screenWindow) GetScreen() (*application.Screen, error) { return w.screen, w.err }

// §5.3 centres a satellite whose saved display is gone on main's screen, and
// placement treats the first work area as that fallback. So main's screen has
// to lead, with the primary next for when main reports no screen at all.
func TestGolemScreenAreasPutMainsScreenFirst(t *testing.T) {
	t.Parallel()

	primary := application.Rect{X: 0, Y: 0, Width: 2560, Height: 1440}
	secondary := application.Rect{X: -1440, Y: 0, Width: 1440, Height: 900}
	tertiary := application.Rect{X: 2560, Y: 0, Width: 1920, Height: 1080}
	mains := application.Rect{X: 4480, Y: 0, Width: 1280, Height: 800}
	screens := []*application.Screen{
		{WorkArea: secondary},
		{WorkArea: primary, IsPrimary: true},
		nil,
		{WorkArea: tertiary},
	}
	named := func(rects []application.Rect) string { return fmt.Sprintf("%+v", rects) }

	for _, tc := range []struct {
		name       string
		mainWindow application.Window
		want       []application.Rect
	}{
		{
			name:       "main's screen leads, then the primary, then the rest",
			mainWindow: &screenWindow{fakeWindow: fakeWindow{id: 1, name: golemWindowNameMain}, screen: &application.Screen{WorkArea: mains}},
			want:       []application.Rect{mains, primary, secondary, tertiary},
		},
		{
			name:       "no main window falls back to the primary",
			mainWindow: nil,
			want:       []application.Rect{primary, secondary, tertiary},
		},
		{
			name:       "an unreported screen falls back to the primary",
			mainWindow: &screenWindow{fakeWindow: fakeWindow{id: 1, name: golemWindowNameMain}, err: fmt.Errorf("no screen")},
			want:       []application.Rect{primary, secondary, tertiary},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := golemScreenAreas(screens, tc.mainWindow)

			if named(got) != named(tc.want) {
				t.Fatalf("golemScreenAreas = %s, want %s", named(got), named(tc.want))
			}
		})
	}
}

// The guard is only worth having if it fails when the wiring goes: each
// fixture below drops exactly one clause from an otherwise complete main().
func TestMainWiringGuardDetectsMissingWiring(t *testing.T) {
	t.Parallel()

	const complete = `package main
func main() {
	app := NewApp()
	wapp := application.New(application.Options{
		Services:   []application.Service{application.NewService(app)},
		ShouldQuit: app.shouldQuit,
		DisableDefaultSignalHandler: true,
	})
	app.v3app = wapp
	app.golemWindowFactory = newGolemWindow
	app.screenBounds = golemScreens
	app.golemWindowPresent = golemPresent
	preferDarkGTKTheme(wapp)
	if goruntime.GOOS != "linux" {
		wapp.Menu.Set(buildAppMenu(app, wapp))
	}
	win := wapp.Window.NewWithOptions(application.WebviewWindowOptions{
		Name:               golemWindowNameMain,
		UseApplicationMenu: true,
	})
	app.mainWindow = win
	app.loadGolemWindowPreference()
	win.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
		app.handleMainWindowClosing(e.Cancel)
	})
	_ = wapp.Run()
}
`

	if missing := scanMainWiring(parseMainFunc(t, "complete.go", complete)); len(missing) > 0 {
		t.Fatalf("scanMainWiring(complete fixture) = %v, want no gaps", missing)
	}

	mutations := map[string]string{
		"hook removed": `win.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
		app.handleMainWindowClosing(e.Cancel)
	})`,
		"hook handler gutted":          "app.handleMainWindowClosing(e.Cancel)",
		"services removed":             "Services:   []application.Service{application.NewService(app)},",
		"should-quit removed":          "ShouldQuit: app.shouldQuit,",
		"signal handler re-enabled":    "DisableDefaultSignalHandler: true,",
		"v3app unassigned":             "app.v3app = wapp",
		"main window unassigned":       "app.mainWindow = win",
		"menu set removed":             "wapp.Menu.Set(buildAppMenu(app, wapp))",
		"menu set on linux":            ` != "linux"`,
		"dark theme call removed":      "preferDarkGTKTheme(wapp)",
		"use application menu removed": "UseApplicationMenu: true,",
		"main window name removed":     "Name:               golemWindowNameMain,",
		"window factory unassigned":    "app.golemWindowFactory = newGolemWindow",
		"screen seam unassigned":       "app.screenBounds = golemScreens",
		"manager seam unassigned":      "app.golemWindowPresent = golemPresent",
		"preference load removed":      "app.loadGolemWindowPreference()",
	}

	for name, removed := range mutations {
		t.Run(name, func(t *testing.T) {
			mutated := strings.Replace(complete, removed, "", 1)
			if mutated == complete {
				t.Fatalf("fixture mutation %q did not change the source", name)
			}

			missing := scanMainWiring(parseMainFunc(t, "mutated.go", mutated))

			if len(missing) == 0 {
				t.Errorf("scanMainWiring(%q fixture) found no gap, want one", name)
			}
		})
	}
}

// #271 B6: a menu accelerator is global — on Windows the satellite carries the
// same application menu, and on macOS the NSApp menu is live
// whichever window has focus. So every menu event has to restore, show and
// focus main BEFORE the frontend is asked to act on it, or Go Back scrolls an
// editor nobody can see.
func TestMenuEventFocusesMainBeforeEmitting(t *testing.T) {
	t.Parallel()

	win := newFakeNative(1, golemWindowNameMain)
	win.minimised = true
	app := &App{mainWindow: win}
	var emitted []string
	windowCallsAtEmit := -1
	app.emitFn = func(event string, _ any) {
		emitted = append(emitted, event)
		windowCallsAtEmit = len(win.recorded())
	}

	app.menuEvent("navigate:back")

	if got := fmt.Sprintf("%v", win.recorded()); got != "[unminimise show focus]" {
		t.Fatalf("menuEvent window calls = %s, want [unminimise show focus]", got)
	}
	// Exactly one event, and the window was already forward when it went out.
	if got := fmt.Sprintf("%v", emitted); got != "[navigate:back]" {
		t.Fatalf("menuEvent emitted %s, want [navigate:back]", got)
	}
	if windowCallsAtEmit != 3 {
		t.Fatalf("menuEvent emitted after %d window calls, want all 3 first", windowCallsAtEmit)
	}
}

// A permitted quit is the one case where nothing may be revealed: the drain is
// already running and re-showing main would resurrect a window on its way out.
func TestMenuEventStaysSilentDuringAPermittedQuit(t *testing.T) {
	t.Parallel()

	win := newFakeNative(1, golemWindowNameMain)
	app := &App{mainWindow: win}
	app.closePhase = closePermitted
	emitted := 0
	app.emitFn = func(string, any) { emitted++ }

	app.menuEvent("menu:switch-workspace")

	if calls := win.recorded(); len(calls) != 0 {
		t.Fatalf("menuEvent touched the window during a quit: %v", calls)
	}
	// The event still goes out: the frontend decides what a late one means.
	if emitted != 1 {
		t.Fatalf("menuEvent emitted %d events, want 1", emitted)
	}
}

// menuHandlerBodies returns the body of every OnClick handler registered in the
// named function of the named file.
func menuHandlerBodies(t *testing.T, file, fn string) []ast.Node {
	t.Helper()

	parsed, err := parser.ParseFile(token.NewFileSet(), file, nil, 0)
	if err != nil {
		t.Fatalf("parser.ParseFile(%s) error = %v, want nil", file, err)
	}
	var bodies []ast.Node
	for _, decl := range parsed.Decls {
		function, ok := decl.(*ast.FuncDecl)
		if !ok || function.Name.Name != fn || function.Body == nil {
			continue
		}
		ast.Inspect(function.Body, func(n ast.Node) bool {
			call, isCall := n.(*ast.CallExpr)
			if !isCall {
				return true
			}
			// The receiver is itself a call (`Add(...).SetAccelerator(...)`), so
			// `selectorPath` renders "" for the whole chain: match the selector.
			sel, isSel := call.Fun.(*ast.SelectorExpr)
			if !isSel || sel.Sel.Name != "OnClick" {
				return true
			}
			if len(call.Args) == 1 {
				bodies = append(bodies, call.Args[0])
			}
			return true
		})
	}
	return bodies
}

// Structural, because buildAppMenu needs a live application.App: every menu
// handler must route through one of the two helpers the tests above and below
// pin, and none may emit on its own. Edit > Undo and Redo (macOS only) use
// editEvent (#786); the rest use menuEvent.
func TestEveryMenuHandlerRoutesThroughMenuEvent(t *testing.T) {
	t.Parallel()

	bodies := menuHandlerBodies(t, mainWiringFile, "buildAppMenu")

	if len(bodies) != 5 {
		t.Fatalf("buildAppMenu registered %d OnClick handlers, want the five menu items", len(bodies))
	}
	edits := 0
	for i, body := range bodies {
		viaMenu, viaEdit := containsCallTo(body, "app.menuEvent"), containsCallTo(body, "editEvent")
		if viaMenu == viaEdit {
			t.Errorf("menu handler %d must call exactly one of app.menuEvent and editEvent", i)
		}
		if viaEdit {
			edits++
		}
		if containsCallTo(body, "app.emit") {
			t.Errorf("menu handler %d emits directly, bypassing the focus helper", i)
		}
	}
	if edits != 2 {
		t.Errorf("buildAppMenu routes %d handlers through editEvent, want Undo and Redo", edits)
	}
}

// editMenuItems maps each `Add(label).SetAccelerator(key).OnClick(fn)` chain
// in buildAppMenu whose handler calls editEvent to "label key" and that call's
// arguments, rendered as source.
func editMenuItems(t *testing.T) map[string][]string {
	t.Helper()

	fset := token.NewFileSet()
	parsed, err := parser.ParseFile(fset, mainWiringFile, nil, 0)
	if err != nil {
		t.Fatalf("parser.ParseFile(%s) error = %v, want nil", mainWiringFile, err)
	}
	source, err := os.ReadFile(mainWiringFile)
	if err != nil {
		t.Fatalf("ReadFile(%s) error = %v, want nil", mainWiringFile, err)
	}
	text := func(n ast.Node) string {
		return string(source[fset.Position(n.Pos()).Offset:fset.Position(n.End()).Offset])
	}
	// The argument of the call named `method` that `expr` is, or "".
	argOf := func(expr ast.Expr, method string) (string, ast.Expr) {
		call, ok := expr.(*ast.CallExpr)
		if !ok || len(call.Args) != 1 {
			return "", nil
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != method {
			return "", nil
		}
		return text(call.Args[0]), sel.X
	}

	items := map[string][]string{}
	for _, decl := range parsed.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Name.Name != "buildAppMenu" {
			continue
		}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || sel.Sel.Name != "OnClick" || len(call.Args) != 1 {
				return true
			}
			key, rest := argOf(sel.X, "SetAccelerator")
			label, _ := argOf(rest, "Add")
			ast.Inspect(call.Args[0], func(m ast.Node) bool {
				inner, ok := m.(*ast.CallExpr)
				if ok && selectorPath(inner.Fun) == "editEvent" {
					for _, arg := range inner.Args {
						items[label+" "+key] = append(items[label+" "+key], text(arg))
					}
				}
				return true
			})
			return true
		})
	}
	return items
}

// Undo and Redo must each keep the system's key, send their own event to the
// window in front, and fall back to their own native action (#786). Swapping
// any of these would still pass a count of handlers.
func TestEditMenuItemsSendTheirOwnCommand(t *testing.T) {
	t.Parallel()

	want := map[string][]string{
		`"Undo" "CmdOrCtrl+z"`:       {"wapp.Window.Current()", `"edit:undo"`, "nativeUndo"},
		`"Redo" "CmdOrCtrl+Shift+z"`: {"wapp.Window.Current()", `"edit:redo"`, "nativeRedo"},
	}
	if got := editMenuItems(t); fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("Edit menu items = %v, want %v", got, want)
	}
}

// #786: Edit > Undo in the undocked Golem window must act in that window. So
// editEvent goes to the one window it is given and raises nothing, unlike
// menuEvent. With no Firn window in front (a native sheet is key) it falls
// back to the system's own undo, and only then.
func TestEditEventGoesOnlyToTheWindowInFront(t *testing.T) {
	t.Parallel()

	satellite := newFakeNative(2, golemWindowNameGolem)
	natives := 0
	native := func() { natives++ }

	before := time.Now().UnixMilli()
	editEvent(satellite, "edit:undo", native)
	after := time.Now().UnixMilli()
	if natives != 0 {
		t.Fatalf("editEvent fell back to the native undo %d times with a window in front, want 0", natives)
	}
	editEvent(nil, "edit:redo", native)
	editEvent((*application.WebviewWindow)(nil), "edit:redo", native)

	if calls := satellite.recorded(); len(calls) != 0 {
		t.Fatalf("editEvent made window calls %v, want none", calls)
	}
	if len(satellite.dispatched) != 1 || satellite.dispatched[0].Name != "edit:undo" {
		t.Fatalf("editEvent dispatched %+v, want one edit:undo", satellite.dispatched)
	}
	// The page compares this with its last focus change, so it must be the
	// moment the item ran, in Unix milliseconds.
	if at, ok := satellite.dispatched[0].Data.(int64); !ok || at < before || at > after {
		t.Fatalf("edit:undo payload = %#v, want the Unix ms it was sent (%d..%d)", satellite.dispatched[0].Data, before, after)
	}
	if natives != 2 {
		t.Fatalf("editEvent fell back to the native undo %d times with no window, want 2", natives)
	}
}

// The satellite must never own a second copy of these handlers: they are
// registered once, on the application menu, and the satellite merely displays
// that menu (golemWindowOptions sets UseApplicationMenu so the accelerators
// work there at all — which is the whole reason menuEvent focuses main).
func TestTheSatelliteRegistersNoMenuHandlers(t *testing.T) {
	t.Parallel()

	if bodies := menuHandlerBodies(t, "app_golem_window.go", "golemWindowOptions"); len(bodies) != 0 {
		t.Fatalf("golemWindowOptions registered %d menu handlers, want none", len(bodies))
	}
	source, err := os.ReadFile("app_golem_window.go")
	if err != nil {
		t.Fatalf("ReadFile(app_golem_window.go) error = %v, want nil", err)
	}
	for _, forbidden := range []string{"Menu.Set", "AddSubmenu", "buildAppMenu", ".OnClick("} {
		if strings.Contains(string(source), forbidden) {
			t.Errorf("app_golem_window.go references %q; the menu has exactly one owner", forbidden)
		}
	}
}
