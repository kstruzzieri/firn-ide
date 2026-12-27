<p align="center">
  <img src="docs/screenshots/firn-ide.png" alt="Firn IDE - Light Core, Deep Focus" width="800">
</p>

<p align="center">
  <img src="https://img.shields.io/badge/status-in%20development-blue" alt="Status">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey" alt="Platform">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="License">
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Go-1.27+-00ADD8?logo=go&logoColor=white" alt="Go">
  <img src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black" alt="React">
  <img src="https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/Wails-3-DF0000?logo=wails&logoColor=white" alt="Wails">
</p>

---

## Why Firn?

Modern monorepos contain frontend (React/TypeScript), backend services (Python, Go), and infrastructure code. Traditional IDEs either:

- **Load everything at once** — consuming 4-8GB+ RAM with all language servers running
- **Require separate windows** — losing context when switching between frontend and backend

**Firn takes a different approach:** One repo, multiple focused workspaces.

Each workspace has its own view of the file tree and Git changes, and its own Run Profiles. Your open tabs and panel layout stay put when you switch, so it's instant—like changing perspectives, not opening a new app. Language servers run on demand: one starts when you open a file that needs it and stops when you close the last one.

## Install

**Quick install** (macOS and Linux) — downloads the latest release and installs it:

```bash
curl -fsSL https://raw.githubusercontent.com/kstruzzieri/firn-ide/v0.16.0/install.sh | sh
```

Put the assignment on the `sh` side of the pipe so the script actually receives it — pin a version with `FIRN_VERSION`, or preview without installing with `FIRN_DRY_RUN`:

```bash
# preview the resolved download URL and target dir without installing
curl -fsSL https://raw.githubusercontent.com/kstruzzieri/firn-ide/v0.16.0/install.sh | FIRN_DRY_RUN=1 sh

# pin a specific release instead of the latest
curl -fsSL https://raw.githubusercontent.com/kstruzzieri/firn-ide/v0.16.0/install.sh | FIRN_VERSION=v0.16.0 sh
```

Windows users: use the manual zip below.

Prefer to do it by hand? Download the latest build for your platform from the [Releases page](https://github.com/kstruzzieri/firn-ide/releases/latest).

> **Preview builds are unsigned**, so macOS and Windows warn on first launch. The per-platform steps below get you past it.

### macOS (14 Sonoma or later)

1. Download `Firn-macos-arm64.zip` (Apple Silicon) or `Firn-macos-amd64.zip` (Intel).
2. Unzip and move `Firn.app` to `/Applications`.
3. First launch is blocked by Gatekeeper. Either right-click `Firn.app` → **Open** → **Open**, or clear the quarantine flag:

   ```bash
   xattr -dr com.apple.quarantine /Applications/Firn.app
   ```

### Linux (x86_64)

1. Download `Firn-linux-amd64.tar.gz`.
2. Extract and run:

   ```bash
   tar -xzf Firn-linux-amd64.tar.gz
   chmod +x firn
   ./firn
   ```

3. Supported on glibc 2.39 or later with WebKit2GTK 4.1: Ubuntu 24.04, Debian 13 or Fedora 40, or newer. Ubuntu 22.04 and Debian 12 are not supported. Install WebKit2GTK on Debian/Ubuntu with `sudo apt install libwebkit2gtk-4.1-0`, on Fedora with `sudo dnf install webkit2gtk4.1`. Both packages depend on `bubblewrap`. Keep it installed. Without its `bwrap` program, **Open Folder** can crash Firn on systems where GTK uses glycin to load icons (#818).

### Windows 10/11 (x64)

1. Download `Firn-windows-amd64.zip` and extract `firn.exe`.
2. First launch may show a SmartScreen warning → **More info** → **Run anyway**.
3. Requires the [WebView2 runtime](https://developer.microsoft.com/microsoft-edge/webview2/) (preinstalled on Windows 11; auto-installed or downloadable on Windows 10).

Prefer to build from source? See [Development](#development).

## Key Design Decisions

### Wails over Electron

Firn uses [Wails](https://wails.io) (Go backend + system WebView) instead of Electron:

| Aspect | Electron | Wails |
|--------|----------|-------|
| Binary size | ~150MB+ | ~15MB |
| RAM baseline | ~300MB+ | ~50-100MB |
| Startup | 2-5 seconds | <1 second |
| Bundled runtime | Chromium + Node.js | System WebView |

The trade-off: Fewer npm packages that rely on Node.js APIs work out-of-the-box. Worth it for a lightweight, fast IDE.

### Golem, the built-in assistant

Firn ships an assistant rather than integrating an external one. Golem runs on
the embedded [`go-llm`](https://github.com/kstruzzieri/go-llm) runtime in the Go
process — there is no CLI shell-out and no separate service — and it is scoped
to the bound repository with a sensitive-path floor.

Remote egress is consent-gated per destination and durable: nothing leaves the
machine until a destination is approved, and the approval is recorded so it is
not asked again. Providers, models, roles and destinations are configured from
the Golem configuration workspace inside the app, and the same runtime writes
commit messages under the same sensitive-path rules: a staged file the policy
denies is withheld from the model by name and content, and the Git panel lists
it locally.

Still ahead: a chat list for each workspace that follows the open workspace
(#684), chats kept across a restart (#264), token and context usage
once `go-llm` emits it (#265), and a guarded preview-and-apply mode for
mutating edits (#261).

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                        Wails Runtime                            │
├─────────────────────────────────────────────────────────────────┤
│                                                                 │
│  ┌─────────────────┐              ┌─────────────────────────┐   │
│  │   Go Backend    │◄────────────►│    React Frontend       │   │
│  │                 │   bindings   │                         │   │
│  │  • File System  │              │  • CodeMirror 6 Editor  │   │
│  │  • FS Watcher   │              │  • Zustand State        │   │
│  │  • Run Profiles │              │  • Run Profile Panel    │   │
│  │  • Run History  │              │  • Run Output Views     │   │
│  │  • PTY Terminal │              │  • Panel System         │   │
│  │  • Workspace    │              │  • LSP Editor UX        │   │
│  │  • Git          │              │  • Git + Merge Views    │   │
│  │  • LSP Client   │              │  • Search UI            │   │
│  │  • ripgrep      │              │  • Golem Chat + Config  │   │
│  │  • Golem/go-llm │              │                         │   │
│  └─────────────────┘              └─────────────────────────┘   │
│                                          ▲                      │
│                                          │ window relay         │
│                                          ▼                      │
│                              ┌─────────────────────────┐        │
│                              │  Undocked Golem Window  │        │
│                              │  (passive view; the     │        │
│                              │   main window executes) │        │
│                              └─────────────────────────┘        │
│                                                                 │
└─────────────────────────────────────────────────────────────────┘
```

| Component | Technology |
|-----------|------------|
| Backend | Go 1.27+ (packages by area under `internal/`) |
| Frontend | React 19 + Vite + TypeScript |
| State | Zustand |
| Editor | CodeMirror 6 |
| File Watching | fsnotify with debounce |
| Language Intelligence | LSP, started on demand for open files |
| Search | ripgrep workspace search + CodeMirror in-file search |
| Golem chat | Center island in the main window, or a second native window |

### The Golem chat window

The Golem chat lives in the center of the main window beside the Files column,
and can be undocked into a second native window: **Undock into a window** on the
GOLEM command bar, or `Golem: Undock into a Window` in the command palette. It
comes back with **Dock in main window** on that window's title bar, `Cmd/Ctrl+W`
there, or **Dock Golem panel** on the Golem rail the main window shows while the
chat is away. Both windows render the same chat surface, but only the main
window ever executes: it owns the conversation store and sends each turn to the
`go-llm` runtime in the Go process, and the undocked window is a passive view
that posts actions across the window relay and waits for the main window to
admit or refuse each one. During a handoff neither window accepts chat input,
and composer text is carried over with the transfer rather than re-derived.

Whether the chat is docked, and where the undocked window last sat, live in
`~/.firn/app.json` as a mode and a bounds rectangle, beside the same pair for the
terminal window (#606). Display choices that apply to every repository, such as
word wrap (#619), the editor theme and the Golem chat colors (#684), are kept in
the WebView's local storage instead. No transcript, draft or consent decision is
written to `app.json`: transcripts and drafts stay in memory, and approved
destinations are recorded in `~/.firn/golem-consent.json`.

### Performance Targets

- **Cold start:** < 2 seconds
- **Idle CPU:** near 0% (event-driven, no polling)
- **Core RAM:** ~200-450MB (without language servers)
- **Workspace switch:** Instant (0ms perceived delay)

## Current Implementation

### Completed

**Backend (Go)**
- [x] Packages organized by area under `internal/` (filesystem, git, lsp, runprofile, search, terminal and others), bound to the frontend through the `App` struct
- [x] `ReadDirectory` — recursive directory listing with file metadata
- [x] `ReadFile` — content reading with automatic encoding detection (UTF-8, UTF-16, Latin-1)
- [x] `WriteFile` — content writing that keeps UTF-8 (with or without a BOM) and UTF-16; a Latin-1 file is saved as UTF-8 (#676)
- [x] File system watcher — real-time external change detection with debounced events
- [x] Workspace store — open folder, persistence, recent projects
- [x] LSP client foundation — JSON-RPC framing, stdio transport, lifecycle, crash recovery, diagnostics/status events
- [x] Search backend — ripgrep JSON parsing, cancellation, typed errors, and result caps

**Run Profiles (Go + React)**
- [x] Auto-detection from package.json, go.mod, Makefile, pyproject.toml, docker-compose
- [x] Process executor with lifecycle management (start, stop, restart, SIGTERM grace period)
- [x] Real-time output streaming with line assembly and FIFO truncation
- [x] Pin/unpin profiles (promote detected to saved, demote back)
- [x] Run history tracking (last 50 runs per profile with pass/fail/duration)
- [x] Compact profile rows — a still state glyph that is also the run, stop or restart button, the elapsed time, exit code or last duration, a link to a file reference in a failed run's output or the local URL a running one printed, an environment variant picker, and a countdown while a run stops
- [x] Profile detail view — run controls, configuration, pipeline stages, environment variants, the last 20 lines of output, recent runs with their saved output, a diff against the previous run, and Ask Golem to diagnose a failure
- [x] Pipeline builder in the profile form — add single profiles as steps, reorder them and remove them
- [x] Predicted completion time from the median of past successful runs — running profiles sort first, soonest to finish on top, in every section but Recent, and a running pipeline's output shows the sum of its steps' estimates
- [x] Reactive re-detection on config file changes via file watcher
- [x] Workspace-owned detection and identity — each profile belongs to a workspace, detected profiles have workspace-scoped IDs, and each workspace folder has its own `.firn/run-profiles.json`
- [x] Four-section working set (Working Set / Pinned / Recent / Detected) in Workspace view, with per-workspace adoption; Project view groups profiles by workspace instead
- [x] Header profile selector with a single `Cmd+R` run target, shared with the panel
- [x] Create / edit / customize / delete profile form (Start-from picker, inline env vars, env file, working-dir folder picker)
- [x] Hidden-profile section to unhide, and header **+** to create a profile

**Frontend (React/TypeScript)**
- [x] CodeMirror 6 editor with Firn Glacier theme
- [x] Syntax highlighting (JS, TS, Python, Go, CSS, HTML, JSON, Markdown)
- [x] Tab-based editing with modified indicators
- [x] JetBrains-style autosave (1.5 seconds after a file's first unsaved change, on tab switch and on focus loss)
- [x] Per-file undo/redo history preserved across tab switches
- [x] File explorer with tree navigation — virtualized rows with lazy per-directory loading on expand
- [x] Hybrid workspace tree rails — active-scope and per-file ownership shown as two distinct rails in Workspace view
- [x] Unreadable directories stay visible, labeled, and retryable in place
- [x] Workspace accent color system (9 accents, including the neutral project one)
- [x] Command palette (`Cmd/Ctrl+Shift+P`) over a shared late-bound command registry with deterministic fuzzy matching
- [x] Panel layout system with drag-to-resize and collapse/expand
- [x] Icon system with currentColor SVGs
- [x] Status bar (cursor position, language, git branch)
- [x] Toast notification system

**Language Intelligence**
- [x] Frontend document sync (`didOpen`, debounced `didChange`, `didSave`, `didClose`)
- [x] TypeScript/JavaScript LSP vertical slice through `typescript-language-server --stdio`
- [x] Diagnostics underlines, gutter markers, Problems panel, and status-bar counts
- [x] Completion source with trigger characters, detail/docs, and snippet support
- [x] Hover tooltips and go-to-definition (`F12`, Cmd/Ctrl-click)
- [x] Current-file Structure view built from document symbols
- [x] Shared registry entries for Go (`gopls`) and Python (`pyright-langserver`)
- [x] Managed server provisioning — pinned `basedpyright`, `gopls`, `typescript-language-server`, and `rust-analyzer` installed under `~/.firn`, with interpreter wiring and offline/retry setup guidance (installed when an open file first needs one; never mutates global env/PATH)

**Search**
- [x] Workspace-wide ripgrep search with regex, case, and whole-word options
- [x] Results grouped by file with highlighted matches and keyboard navigation
- [x] Match-anchored result rows with file/directory hierarchy that stays readable in a narrow panel
- [x] Dimmed syntax-token highlighting in match context, so the match itself stays the brightest element
- [x] Cmd+Shift+F opens workspace search
- [x] Click result to open the file at the match location
- [x] In-file find/replace through CodeMirror search (`Cmd+F`)

**Terminal Integration (macOS and Linux)**
- [x] PTY backend — shell sessions with bidirectional I/O and ANSI support
- [x] xterm.js frontend — themed terminal with Firn Glacier colors
- [x] Multiple terminal sessions — create, switch, close, rename, drag-to-reorder
- [x] Keyboard exit — Control+Tab and Control+Shift+Tab leave a terminal, Tab stays with the shell
- [x] Own window (#606) — the terminal undocks into a native window and docks back with its shells running and its history kept
- [x] Graceful process termination — SIGHUP via PTY close with SIGKILL fallback
- [x] Shell integration — OSC 133 command separators and exit-status error markers (zsh/bash; see [what bash setups are supported](docs/shell-integration-bash.md))

**Run Output Panel**
- [x] Per-profile output display with tab selection
- [x] Multiple view modes (merged, lanes, diff, timeline)
- [x] Independent per-stream lane scrolling (stdout/stderr) with a resizable split
- [x] Auto-scroll with toggle
- [x] Output folding for repeated patterns
- [x] Compound run profiles — sequential multi-step execution with per-step output and aggregate status
- [x] First-class run execution identity — output, lifecycle, and status routed by execution-instance id
- [x] Retained run history — same-profile parallel runs plus persisted terminal ordinary/compound summaries and lazy ordinary output from `internal/runhistory`
- [x] Bounded history retention — 50 summaries and 5 rich ordinary records per profile, 10 MiB per record, and a 20 MiB workspace target
- [x] Explicit durability boundary — terminal events enqueue history; close drains appends for up to 300 ms, waits for explicit redactions, and still withholds acknowledgement when editor flush fails
- [x] Owned compound execution plans (#146 Phase 2D) — an ordered list of steps deep-copied at admission; steps must be single profiles, so a pipeline that names itself or another pipeline does not start

**Version Control (Git)**
- [x] Working-tree status in the file tree (modified/added/deleted/untracked colors) and current branch in the status bar
- [x] Branch switcher shared between an always-visible header pill and the status bar
- [x] Diff viewer — side-by-side, next/prev change navigation, resizable columns, and an editable working-tree side for unstaged changes
- [x] Commit panel — per-file and section include checkboxes, stage/commit, pull/push (Publish when there is no upstream); Workspace view lists only the active workspace's files, while a commit takes everything staged in the repository
- [x] Gutter change bars with a peek popup — unified word-level inline diff and one-click revert-to-HEAD
- [x] Hunk-level stage/unstage from the diff gutter, including intent-to-add support for untracked files
- [x] Merge conflict resolution editor — Current / Incoming / Both / Manual decisions on a live Result spine, with a conflict rail, keyboard navigation, undo-safe region mapping, and no write or stage until every region is resolved
- [x] Merge confidence layer — hover and focus preview of the exact lines a choice produces, word-level marks between the two sides, provenance stripes showing where each resolution landed, exact targeted reopen of any decision, the common ancestor per region or as a lazy stage-`:1` strip, line numbers with per-card line ranges, and polite screen-reader announcements

**AI (Golem)**
- [x] Workspace chat panel (#226 phase 1) — read-only assistant on the embedded `go-llm` runtime, scoped to the bound repository with a sensitive-path floor, consent-gated remote egress with durable per-destination approval, streamed conversations that survive workspace switches, and a persistent status-bar segment (`Cmd/Ctrl+Shift+I`)
- [x] Git commit messages on the embedded `go-llm` runtime (#165) — the CLI shell-out is gone
- [x] Configuration workspace (#263 Phase 1 and slices A, B and C) — models, roles, profiles and provider destinations as a complete projection with typed diagnostics, applied through transactional writes to `models.json`, with a provider key saved separately in the system credential store where there is one and a partly applied change reported as such, and with project keys write-only so a stored secret never reads back; named configuration profiles and a layout that works in narrow panes (a grouped source picker, subgrid tables, rows marked by how a staged change reaches them, and a staged-changes bar whose capability and Think deltas print in the rows' amber-italic glyph, one pill per changed capability); a route editor with capability exposure chips (required and optional; a required chip that was already exposed is locked; a selected chip the model's card does not list is footnoted), model cards with a hoverable popup of every fact, and each model's note from the configuration; each routing row names the role it runs through, and the Defined models heading and its description form a distinct band above the unrouted roles
- [x] Single-destination sending (#285, #491) — chat and commit messages go only to Golem's own model, with no router and no fallback; that model must meet the capability floor, a remote destination must be approved before anything is sent to it, and applying settings that switch to a new remote destination asks for that approval first
- [x] Center panel and undocked window (#271) — a full-height center island beside the Files column with persisted per-repository order, width and collapse, command bars for both panels, drag/keyboard/palette reorder, and an optional second native window that shares the surface while the main window stays the only executing owner

If Firn cannot open or validate the Golem consent store when it starts — a banner appears, and remote egress is blocked — remove or hand-repair `~/.firn/golem-consent.json`, restart Firn, then re-consent through the chat panel, the settings surface, or the configuration workspace's `Check destinations…` action to write a fresh record. The store is opened only at startup, so refreshing configuration or approving again cannot recover it until Firn restarts with the repaired or removed file.

### Planned

- [ ] Git merge follow-ups — auto-merged region hints (#220), key-hold preview (#219), multi-file conflict rail (#221), bulk take-Current/Incoming (#223), pre-stage diagnostics check (#240), base-relative word marks (#241)
- [ ] Git — richer branch/VCS menu (#166)
- [ ] Context menus (#45) and breadcrumb navigation (#46)
- [ ] Golem — #263's add-use-case control, role picker (#353), profile Export and Delete (gated on upstream `go-llm`) and Slice D inventory-backed picker, a chat list for each workspace (#684), chats kept across a restart (#264), token and context usage (#265), guarded preview-and-apply mode (#261)
- [ ] Linux — GTK4 and WebKitGTK 6.0 (#281). Wails v3.1.0 still ships the GTK3 path this release targets, but upstream may remove it in a future release, so each Wails tag is checked for it before Firn adopts it

## Project Structure

```
firn-ide/
├── main.go                     # Application entry
├── app.go                      # Wails bindings
├── internal/
│   ├── ai/                     # Golem service, settings, consent, go-llm runtime
│   ├── appstate/               # Machine-scoped app state (~/.firn/app.json)
│   ├── filesystem/             # File read/write/watch
│   ├── git/                    # Status, diff, hunk staging, merge conflict data
│   ├── lsp/                    # LSP client, registry, transports, managed provisioning
│   ├── runprofile/             # Run profile detection, execution, management
│   ├── runhistory/             # Bounded persisted terminal run history
│   ├── search/                 # ripgrep search runner and parser
│   ├── terminal/               # PTY session management
│   ├── watcher/                # FS event watcher
│   ├── workspace/              # Workspace persistence
│   └── process/                # Process management
├── frontend/
│   ├── src/
│   │   ├── components/         # React components
│   │   │   ├── CommandPalette/ # Command palette over the shared registry
│   │   │   ├── Editor/         # CodeMirror 6 editor + merge resolution view
│   │   │   ├── FileExplorer/   # File tree navigation
│   │   │   ├── GitPanel/       # Commit/stage panel and diff surfaces
│   │   │   ├── Golem/          # Golem chat panel and center island
│   │   │   ├── GolemConfig/    # Golem configuration workspace
│   │   │   ├── GolemWindow/    # Undocked Golem window shell
│   │   │   ├── RunProfiles/    # Run profile rows, detail view and form
│   │   │   ├── RunOutput/      # Output display (merged, lanes, diff, timeline)
│   │   │   ├── Search/         # Workspace-wide search
│   │   │   ├── Structure/      # Current-file symbol outline
│   │   │   ├── Terminal/       # xterm.js terminal
│   │   │   ├── TerminalWindow/ # Undocked terminal window shell
│   │   │   └── layout/         # Panel system, sidebar, header
│   │   ├── stores/             # Zustand state (ide, git, lsp, search, golem, terminal)
│   │   ├── hooks/              # Custom React hooks
│   │   ├── utils/              # Shared utilities
│   │   ├── types/              # TypeScript type definitions
│   │   └── wails/              # Adapter — single import surface for generated bindings
│   └── bindings/               # Generated Go bindings
└── docs/
    ├── roadmap.md              # Consolidated roadmap with all issues
    ├── design-specification.md # Full UI/UX specification
    └── architecture.md         # System architecture guide
```

## Development

### Prerequisites

- Go 1.27+
- Node.js 18+
- Wails CLI: `go install github.com/wailsapp/wails/v3/cmd/wails3@v3.1.0` (on Linux, install `libgtk-3-dev` and `libwebkit2gtk-4.1-dev` first, then add `-tags gtk3` to that install command, matching CI)
- Linux only: `libgtk-3-dev` and `libwebkit2gtk-4.1-dev` (the Linux build compiles with the `gtk3` tag against WebKit2GTK 4.1)

### Commands

```bash
# Live development with hot reload
wails3 task dev

# Production build for the host platform -> bin/
wails3 task build

# Run frontend tests
cd frontend && npm test

# Run Go tests
go test -tags gtk3 ./...
```

See [build/README.md](build/README.md) for the per-platform tasks (`darwin:build`, `darwin:package`, `linux:build`, `windows:build`) and build-asset regeneration.

### Generated Wails Bindings

`frontend/bindings/**` is generated by `wails3`. The frontend no longer imports it directly — every import routes through the `frontend/src/wails/` adapter, enforced by a guard test (`frontend/src/__tests__/wails/no-direct-wailsjs.test.ts`) — but the generated output stays tracked as the checked-in input that adapter wraps. `wails3 task <os>:build` is the portable way to regenerate them (it passes each platform's `BUILD_FLAGS`, including Linux's `-tags gtk3` — the generator's package load resolves the GTK4 path without it). To regenerate by hand on macOS or Windows:

```bash
wails3 generate bindings -ts -time-type=string -clean=true -d frontend/bindings
```

On Linux, add `-f '-tags gtk3'` to that command or the generator loads the wrong package. `-clean=true` removes bindings for Go methods that no longer exist. Any `wails3 task <os>:build` regenerates bindings first (`-clean=true`), so a routine build keeps them current. The generated output is canonical and is never run through Prettier (`frontend/bindings` is excluded via `.prettierignore` and sits outside lint-staged's `frontend/src/**` glob). Commit changes only when a Go-facing API or exported model shape changes.

## Design Documentation

The [Design Specification](docs/design-specification.md) contains the complete UI/UX blueprint:

- Visual identity and theme tokens
- Workspace model and multi-workspace editing
- Run Profiles system
- AI Chat Panel design
- Keyboard shortcuts

See the [Roadmap](docs/roadmap.md) for implementation progress and all tracked issues.

## Current Priorities

`v0.16.0` is live. A Golem model card that changes the model behind Golem chat and commit messages in one step (#490), provider presets in the Add provider form (#322), commit messages sent only to that model (#491), a line naming the model Firn sent a chat or commit-message request to (#492), Apply that checks only Golem's model and the routes a change touches and asks Apply anyway less often (#493, #350, #337), a Declare form that sets a model's context window (#506), dot-folders and tracked files a `.gitignore` pattern matches in the file tree and search, with a Show hidden folders button (#450, #536), a `models.json` Firn finds in its starting folder that can no longer read environment variables (#524), a run-profiles file Firn refuses to save over when it finds it changed on disk, and a last-run file that is no longer rewritten when it could not be read (#397, #442), file names that keep a backslash on macOS and Linux (#510), terminals that set `TERM`, hang up their shell on close so it can save its history, and keep zsh history in its usual file (#556, #558, #560), open files without unsaved edits that reload when git replaces them (#563), and VoiceOver announcements it used to skip or repeat, with keyboard focus kept on busy buttons and in the run-profile form (#550, #547, #552, #591) have all shipped since v0.15.0.

Active tracks:

1. **Golem:** v0.17.0 first makes Golem chat follow the open workspace, with a chat list for each workspace (#684), then moves Firn to go-llm v0.8.0 with runtime profiles (#480, #494), lists a provider's models for the current key (#495) and lets the picker and route editor offer and check every listed model (#496), says where each capability answer comes from (#459), and names the provider and its status when a provider refuses a run with a 4xx other than 401, 403 and 429 (#497). Provider API keys added in Golem settings already go to the system credential store on `develop` and ship in v0.17.0 (#435); on Linux without a Secret Service, Settings warns before saving one in `models.json`. The configuration UI epic (#263) stays open for the add-use-case control, the role picker (#353), profile Export and Delete (gated on upstream `go-llm`) and the Slice D inventory-backed picker. After those come chats kept across a restart (#264), whose design comes first, and token/context usage (#265), which waits on `go-llm` emitting usage; guarded preview mode (#261) follows. Model card contrast (#293) rolls to v0.17.0's Stretch list, Golem chat readability (#291, #381) is on the v0.17.0 milestone, and the panel/undock follow-ups (#289) are queued behind the rest.
2. **Platform:** v0.17.0 moves Firn off Wails v3.0.0-beta.16 to v3.1.0 (#526), whose tree still ships the GTK3 path Linux builds use. Upstream may remove GTK3 in a future release, so each Wails tag is checked for it before Firn adopts it; the move to GTK4 and WebKitGTK 6.0 is #281. Migration hygiene follow-ups are tracked in #282.
3. **Git merge:** #164 is closed; the remaining backlog is auto-merged region hints (#220), key-hold preview (#219), the multi-file conflict rail (#221), bulk take-Current/Incoming (#223), and the phase 3 diagnostics follow-ups (#240, #241). Destructive VCS operations (#166) come after.
4. **Command UX:** context menus (#45) and breadcrumbs (#46), both reusing the #44 command registry.

Watcher and ignore-rule caching (#148/#196) stay benchmark-gated. Store extraction (#41) happens only when one of the tracks above needs it, not as a standalone rewrite.

## Contributing

This project follows a ticket-based workflow:

1. Issues tracked via GitHub Issues
2. Feature branches created from `develop`
3. Test-driven development required
4. PRs merged to `develop` after review
5. `main` reserved for releases

## License

MIT
