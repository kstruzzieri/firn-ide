package main

import (
	"embed"
	"log"
	"os"
	goruntime "runtime"
	"time"

	"firn/internal/ai"
	"firn/internal/loginenv"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"gopkg.in/yaml.v3"
)

//go:embed all:frontend/dist
var assets embed.FS

//go:embed build/config.yml
var buildConfig []byte

// firnUserAgent is the User-Agent Golem chat sends an OpenAI-compatible
// provider: Firn at the packaged product version, info.version in
// build/config.yml, the version's single source of truth. debug.ReadBuildInfo
// cannot supply it: every build task passes -buildvcs=false, so the main
// module's version reads "(devel)". An unparsable config or an empty version
// returns "", which keeps go-llm's own default agent;
// TestFirnUserAgentCarriesTheProductVersion keeps that from shipping.
func firnUserAgent() string {
	var cfg struct {
		Info struct {
			Version string `yaml:"version"`
		} `yaml:"info"`
	}
	if err := yaml.Unmarshal(buildConfig, &cfg); err != nil {
		log.Printf(golemLogPrefix+"cannot parse build/config.yml, keeping go-llm's user agent: %v", err)
		return ""
	}
	if cfg.Info.Version == "" {
		log.Print(golemLogPrefix + "build/config.yml has no info.version, keeping go-llm's user agent")
		return ""
	}
	return "Firn/" + cfg.Info.Version
}

// firnWindowBackground is the ground every Firn window paints before the
// frontend does. One source, so the Golem window can never drift from main.
var firnWindowBackground = application.NewRGB(2, 6, 23)

// menuEvent hands a menu accelerator to the frontend with main in front of the
// user (#271 §5.3). The application menu is global — macOS serves it from the
// NSApp menu whatever has focus, and the Golem satellite sets
// UseApplicationMenu so Windows attaches it there too — so Go Back
// pressed in the satellite would otherwise navigate an editor in a window that
// is behind it, or minimised. focusMainWindow is a no-op during a permitted
// quit, which is the one time nothing may be revealed.
func (a *App) menuEvent(event string) {
	a.focusMainWindow()
	a.emit(event, nil)
}

// editEvent hands Edit > Undo or Redo to the window the user is in, and only
// to it (#786). Unlike menuEvent it raises nothing: Undo in the undocked Golem
// window's message box acts there. The page decides what to undo from its own
// focus, and the payload is when the menu item ran (Unix ms): Wails can queue
// an event behind a large one, so the page drops a command that arrives after
// focus has moved on. When the key window is not a Firn window (Wails then
// reports none), such as the Open Folder sheet, its text fields get the
// system's own undo.
func editEvent(to application.Window, event string, native func()) {
	if to = asLiveWindow(to); to != nil {
		to.DispatchWailsEvent(&application.CustomEvent{Name: event, Data: time.Now().UnixMilli()})
		return
	}
	native()
}

func buildAppMenu(app *App, wapp *application.App) *application.Menu {
	menu := wapp.Menu.New()

	// A custom menu replaces the macOS default entirely. Without the standard
	// App and Edit menus, the OS never wires Cmd+C/V/X/A or Cmd+Q to the
	// webview's responder chain, so copy/paste is dead in every text field.
	// Other platforms handle clipboard natively and need no menu entry.
	if goruntime.GOOS == "darwin" {
		menu.AddRole(application.AppMenu)

		// The Edit role's Undo and Redo send WebKit's undo:/redo:, which keeps
		// one undo list for the whole page and can replay typing in a hidden
		// editor, or spend its entry when that is refused (#784, #786). So
		// those two are Firn's own; everything else is the role's items, in
		// its order. An editor takes Cmd+Z itself; elsewhere the key reaches
		// these items.
		edit := menu.AddSubmenu("Edit")
		edit.Add("Undo").SetAccelerator("CmdOrCtrl+z").OnClick(func(_ *application.Context) {
			editEvent(wapp.Window.Current(), "edit:undo", nativeUndo)
		})
		edit.Add("Redo").SetAccelerator("CmdOrCtrl+Shift+z").OnClick(func(_ *application.Context) {
			editEvent(wapp.Window.Current(), "edit:redo", nativeRedo)
		})
		edit.AddSeparator()
		for _, role := range []application.Role{
			application.Cut, application.Copy, application.Paste,
			application.PasteAndMatchStyle, application.Delete, application.SelectAll,
		} {
			edit.AddRole(role)
		}
		edit.AddSeparator()
		edit.AddRole(application.SpeechMenu)
	}

	navigateMenu := menu.AddSubmenu("Navigate")
	navigateMenu.Add("Go Back").SetAccelerator("CmdOrCtrl+[").OnClick(func(_ *application.Context) {
		app.menuEvent("navigate:back")
	})
	navigateMenu.Add("Go Forward").SetAccelerator("CmdOrCtrl+]").OnClick(func(_ *application.Context) {
		app.menuEvent("navigate:forward")
	})

	workspaceMenu := menu.AddSubmenu("Workspace")
	workspaceMenu.Add("Switch Workspace").SetAccelerator("CmdOrCtrl+Shift+.").OnClick(func(_ *application.Context) {
		app.menuEvent("menu:switch-workspace")
	})

	return menu
}

// golemScreenAreas orders the display work areas #271's placement sees. The
// first area is the fallback a satellite is centred on when its saved display
// is gone.
func golemScreenAreas(screens []*application.Screen, mainWindow application.Window) []application.Rect {
	areas := make([]application.Rect, 0, len(screens)+1)
	for _, screen := range screens {
		if screen == nil {
			continue
		}
		if screen.IsPrimary {
			areas = append([]application.Rect{screen.WorkArea}, areas...)
			continue
		}
		areas = append(areas, screen.WorkArea)
	}
	// Main's own screen leads: §5.3 centres a satellite whose saved display is
	// gone on main's screen, not on the primary. The primary stays next, so it
	// still leads when main reports no screen at all.
	if window := asLiveWindow(mainWindow); window != nil {
		if screen, err := window.GetScreen(); err == nil && screen != nil {
			areas = append([]application.Rect{screen.WorkArea}, areas...)
		}
	}
	return areas
}

func main() {
	if (goruntime.GOOS == "darwin" || goruntime.GOOS == "linux") && len(os.Args) == 2 && os.Args[1] == ai.SandboxProbeArg {
		os.Exit(ai.SandboxProbeExitCode())
	}
	// First, so it runs while the window loads: everything Firn starts waits
	// for the user's login environment (#562). macOS only: launchd gives an
	// app opened from Finder or the Dock a bare PATH, while a Linux desktop
	// session already carries the user's login profile. Changing Firn's own
	// environment while it runs is also unsafe beside the webview's threads
	// with glibc's getenv, and WebKitGTK's helper processes would inherit it.
	if goruntime.GOOS == "darwin" {
		loginenv.Start()
	}

	app := NewApp()

	wapp := application.New(application.Options{
		Name:        "Firn",
		Description: "A lightweight, workspace-focused IDE for macOS, Linux, and Windows",
		Services: []application.Service{
			application.NewService(app),
		},
		Assets: application.AssetOptions{
			Handler: application.AssetFileServerFS(assets),
		},
		Mac: application.MacOptions{
			// v2 quit-on-window-close parity; v3 default keeps the app running.
			ApplicationShouldTerminateAfterLastWindowClosed: true,
		},
		ShouldQuit: app.shouldQuit,
		// Wails v3.1.0's own SIGINT/SIGTERM handler asks for one quit and then
		// stops reading signals: once the user cancels that quit, every later
		// signal is swallowed and only SIGKILL ends Firn. Off, a signal ends
		// Firn at once, as it did on beta.16, whose handler never started.
		DisableDefaultSignalHandler: true,
	})
	app.v3app = wapp

	// #271: the native seams the Golem window state machine needs, and the
	// terminal window's (#606), installed
	// once here so no bound call ever mutates a function field concurrently.
	// golemScreenAreas orders the work areas: main's own screen first (the
	// placement fallback when a saved window's display is gone), then the
	// primary, then the rest.
	app.golemWindowFactory = func(options application.WebviewWindowOptions) application.Window {
		// Unstarted: main.go's own handle and hooks are installed before the
		// window is registered and run, so a bootstrap cannot race them.
		return application.NewWindow(options)
	}
	app.screenBounds = func() []application.Rect {
		return golemScreenAreas(wapp.Screen.GetAll(), app.mainWindow)
	}
	app.golemWindowPresent = func(id uint) bool {
		_, present := wapp.Window.GetByID(id)
		return present
	}

	preferDarkGTKTheme(wapp)

	// Linux gets no application menu (#645). On GTK3 Wails draws it as a
	// classic menu bar under the title bar; beta.16 also never wired its
	// accelerators, and v3.1.0 does, but the bar stays off: Go Back and Go
	// Forward have Alt+Left and Alt+Right and the command palette, and Switch
	// Workspace has the header selector and its own Ctrl+Shift+. listener.
	// Main sets no menu at all on Linux because Menu.Set(nil) swaps in a
	// default one.
	if goruntime.GOOS != "linux" {
		wapp.Menu.Set(buildAppMenu(app, wapp))
	}

	win := wapp.Window.NewWithOptions(application.WebviewWindowOptions{
		Name:             golemWindowNameMain,
		Title:            "Firn",
		Width:            1440,
		Height:           900,
		MinWidth:         1024,
		MinHeight:        600,
		BackgroundColour: firnWindowBackground,
		// Windows attaches the global menu to a window only when this is true.
		// Linux sets no global menu (#645), and macOS ignores the flag and
		// always uses the NSApp menu.
		UseApplicationMenu: true,
		Mac: application.MacWindow{
			TitleBar: application.MacTitleBar{
				AppearsTransparent: true,
				Hide:               false,
				HideTitle:          true,
				FullSizeContent:    true,
				UseToolbar:         false,
			},
			Appearance: application.NSAppearanceNameDarkAqua,
			// WKWebView defaults to "Tab moves between text fields only" unless
			// macOS Full Keyboard Access is on, so buttons, links and every
			// other non-text control were unreachable by keyboard. Firn is an
			// IDE: Tab visits all controls, as it does in a browser.
			WebviewPreferences: application.MacWebviewPreferences{
				TabFocusesLinks: application.Enabled,
			},
		},
	})
	app.mainWindow = win

	// #271: the persisted Golem window preference is loaded once; the frontend
	// restores an undocked window itself once its chat owner is ready.
	app.loadGolemWindowPreference()
	app.loadTerminalWindowPreference()

	// The main window close button starts the quit handshake instead of closing
	// directly. The permitted transition issues the one final platform Quit.
	win.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
		app.handleMainWindowClosing(e.Cancel)
	})

	if err := wapp.Run(); err != nil {
		log.Fatalf("Error starting Firn IDE: %v", err)
	}
}
