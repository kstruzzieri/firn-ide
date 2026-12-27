# Firn IDE Architecture

This document describes the system architecture of Firn IDE for contributors and maintainers.

## Component Overview

Firn IDE uses a hybrid architecture: a **Go backend** for system operations and a **React frontend** for the user interface, connected via the Wails framework.

```
┌─────────────────────────────────────────────────────────────────────┐
│                         Firn IDE Application                         │
├─────────────────────────────────────────────────────────────────────┤
│                                                                      │
│  ┌────────────────────────────────────────────────────────────────┐ │
│  │                     React Frontend (Vite)                       │ │
│  │                                                                  │ │
│  │  ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌──────────┐       │ │
│  │  │  Header  │  │ Sidebar  │  │  Editor  │  │ Terminal │       │ │
│  │  └──────────┘  └──────────┘  └──────────┘  └──────────┘       │ │
│  │        │             │             │             │              │ │
│  │        └─────────────┴──────┬──────┴─────────────┘              │ │
│  │                             │                                    │ │
│  │                    ┌────────▼────────┐                          │ │
│  │                    │  Zustand Store  │                          │ │
│  │                    │   (ideStore)    │                          │ │
│  │                    └────────┬────────┘                          │ │
│  └─────────────────────────────┼────────────────────────────────────┘ │
│                                │                                      │
│  ┌─────────────────────────────▼────────────────────────────────────┐ │
│  │                    Wails Runtime Bridge                          │ │
│  │              (JavaScript ↔ Go function calls)                    │ │
│  └─────────────────────────────┬────────────────────────────────────┘ │
│                                │                                      │
│  ┌─────────────────────────────▼────────────────────────────────────┐ │
│  │                       Go Backend                                 │ │
│  │                                                                  │ │
│  │  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐          │ │
│  │  │     App      │  │  FileSystem  │  │ProcessManager│          │ │
│  │  │  (app.go)    │  │ (interfaces) │  │ (interfaces) │          │ │
│  │  └──────────────┘  └──────────────┘  └──────────────┘          │ │
│  └──────────────────────────────────────────────────────────────────┘ │
│                                                                      │
└─────────────────────────────────────────────────────────────────────┘
```

### Frontend Components

| Component | Location | Responsibility |
|-----------|----------|----------------|
| `IDEShell` | `components/layout/` | Main layout container with panels |
| `Header` | `components/Header/` | Logo, workspace/recent-project selector, search trigger |
| `Sidebar` | `components/Sidebar/` | Navigation icons (Explorer, Search, Git, Run) |
| `FileExplorer` | `components/FileExplorer/` | File tree navigation |
| `Editor` | `components/Editor/` | CodeMirror 6 code editor |
| `SearchPanel` | `components/Search/` | Workspace-wide ripgrep search UI |
| `Terminal` | `components/Terminal/` | Integrated terminal panel |
| `RunProfiles` | `components/RunProfiles/` | Build/run configurations |
| `RunOutput` | `components/RunOutput/` | Streaming run output views |
| `StatusBar` | `components/StatusBar/` | Git branch, cursor position, diagnostics |

### Backend Components

| Component | File | Responsibility |
|-----------|------|----------------|
| `App` | `app.go` | Main application struct, Wails lifecycle and bindings |
| `filesystem` | `internal/filesystem/` | Directory reads, file reads/writes, metadata, encodings |
| `watcher` | `internal/watcher/` | fsnotify-based file watching with debounce |
| `workspace` | `internal/workspace/` | Workspace state persistence and recent projects |
| `runprofile` | `internal/runprofile/` | Profile detection, persistence, execution, output streaming |
| `terminal` | `internal/terminal/` | PTY session management |
| `lsp` | `internal/lsp/` | LSP client, stdio transport, registry, URI handling |
| `search` | `internal/search/` | ripgrep runner, JSON parser, cancellation, typed results |
| `ai` | `internal/ai/` | Golem chat: repository binding/epochs, scope policy, Remote consent, run lifecycle |

## Data Flow

Data flows through the application in a unidirectional pattern:

```
┌─────────────┐     ┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│   User      │     │   React     │     │   Wails     │     │     Go      │
│  Action     │────▶│  Component  │────▶│  Runtime    │────▶│   Backend   │
└─────────────┘     └──────┬──────┘     └─────────────┘     └──────┬──────┘
                          │                                        │
                          │                                        │
                   ┌──────▼──────┐                                │
                   │   Zustand   │◀────────────────────────────────┘
                   │    Store    │         (async response)
                   └──────┬──────┘
                          │
                   ┌──────▼──────┐
                   │  UI Update  │
                   │ (re-render) │
                   └─────────────┘
```

### Example: Opening a File

1. User clicks a file in `FileExplorer`, or a search result, Problems entry or file reference in run output
2. The component calls `ensureEditorFileOpen`, or `navigateToEditorLocation` for a jump to a line, which takes an intent ticket (`beginEditorIntent()`) synchronously, before its first await
3. The helper flushes any pending write of the file, then reads it from Go via Wails (`ReadFile`), unless it is already open
4. `openFile` adds the tab and activates it; if a newer user action overtook the ticket during the read, the tab opens in the background instead
5. `Editor` re-renders, and CodeMirror applies the requested jump only while its ticket is still the newest, taking focus only if the user has not moved it elsewhere

Any new entry point goes through these helpers, or calls `beginEditorIntent()` before its first await, and its async work checks `isEditorIntentCurrent` before switching the tab, revealing Files, scrolling or taking focus.

### Example: Workspace Search

1. User presses Cmd+Shift+F or opens the Search sidebar
2. `useWorkspaceSearch` debounces query/options from `searchStore`
3. React calls `SearchWorkspace` through Wails
4. Go runs `rg --json` with explicit arguments and cancellation
5. Parsed file/match results are stored in `searchStore`
6. `SearchPanel` renders grouped results and opens matches through the editor navigation flow

## State Management

Firn uses **Zustand** for state management. `ideStore` owns the main IDE/session state, while focused stores such as `lspStore` and `searchStore` own feature-specific state that should not live as derived counters or duplicated data in `ideStore`.

### Store Structure

```typescript
// frontend/src/stores/ideStore.ts

interface IDEState {
  // Workspace
  workspace: WorkspaceInfo | null;
  isLoadingTree: boolean;

  // Sidebar
  activeSidebarView: 'explorer' | 'search' | 'git' | 'run';

  // Editor
  openFiles: EditorFile[];
  activeFileId: string | null;
  cursorPosition: { line: number; column: number };

  // Terminal
  activeTerminalTab: 'terminal' | 'output' | 'problems';

  // Run profiles
  runProfiles: RunProfile[];
  runOutputs: Record<string, RunOutputState>;

  // Status
  gitBranch: string;
}
```

Terminal sessions live in `terminalStore`, apart from the IDE's stores, because the undocked terminal window (#606) has that store and none of the others. `app_terminal_window.go` owns the window and decides every move; `frontend/src/terminalWindow/` is each page's part in one.

Diagnostics live in `lspStore` as a full URI -> diagnostics map. The Problems panel and StatusBar share the conflict-aware `useProblemsProjection()` hook; severity totals are derived from that projection rather than separately maintained status fields.

### Selector Hooks

Use provided selector hooks to prevent unnecessary re-renders:

```typescript
// Good: Uses stable selector
const workspace = useWorkspace();
const activeFile = useActiveFile();

// Avoid: Creates new selector on each render
const workspace = useIDEStore(state => state.workspace);
```

### Available Selectors

| Hook | Returns |
|------|---------|
| `useWorkspace()` | Current workspace info |
| `useIsLoading()` | Loading state |
| `useSidebarView()` | Active sidebar view |
| `useOpenFiles()` | Array of open files |
| `useActiveFileId()` | ID of active file |
| `useActiveFile()` | Active file object |
| `useCursorPosition()` | Cursor line/column |
| `useTerminalTab()` | Active terminal tab |
| `useGitBranch()` | Current git branch |
| `useRunProfiles()` | Run profile list |
| `useProblemsProjection()` | Conflict-aware Problems groups and total count |

### Actions

```typescript
const store = useIDEStore();

// Workspace
store.setWorkspace(workspace);
store.setLoading(true);

// Sidebar
store.setSidebarView('explorer');

// Editor
store.openFile(file);
store.closeFile(fileId);
store.setActiveFile(fileId);
store.setCursorPosition({ line: 10, column: 5 });
store.setFileModified(fileId, true);

// Terminal
store.setTerminalTab('output');

// Status
store.setGitBranch('main');
```

For LSP diagnostics and workspace search state, use `lspStore` and `searchStore` actions rather than adding parallel counters or result state to `ideStore`.

## Run Profiles: Persistence and UI State

Run profiles live in per-workspace `.firn/` metadata owned by the `internal/runprofile` package. Saved profile definitions and adoption live in `.firn/run-profiles.json`; volatile run recency lives in `.firn/run-recency.json`.

`.firn/` can come from the repository, so the store keeps both files inside the workspace (#691). Every read and write first checks, without following links, each folder between the opened folder and the file: the detected workspace's own folders, then `.firn`. Each must be a real directory, and the file must be absent or a regular file. Reads go through `filesystem.ReadFileBounded`, which refuses a final link and stops at 1 MiB; writes over 1 MiB are refused too. The opened folder itself is trusted as given, so opening a folder through a link still works; a folder replaced by a link after it was opened is followed too (#733). A save creates `.firn` but never recreates the opened folder or a workspace folder inside it. A link or wrong entry found at load time is a load warning; one found by a later write (for example after a branch checkout replaced a folder with a link) latches for that file until Reload and is reported the same way. A write over the limit does not latch: it fails the action that tried it, or becomes a load warning when that was the version-1 migration.

### File Schema (v3)

The profiles file is versioned. **v3** adds an adoption-only `profileState` map keyed by profile ID, alongside the unchanged `profiles` array:

```jsonc
{
  "version": 3,
  "profiles": [ /* saved run profiles — unchanged from v2 */ ],
  "profileState": {
    "<profileId>": {
      "adopted": true  // working-set membership (user pulled a detected profile in)
    }
  }
}
```

`v2 → v3` migration is **additive**: a v2 file loads cleanly with an empty `profileState`, and the saved `profiles` are untouched. Older v3 files that embedded `lastRunAt` are migrated into `.firn/run-recency.json` on load.

Run recency is stored separately:

```jsonc
{
  "version": 1,
  "recency": {
    "<profileId>": 1700000000000
  }
}
```

### Detection Reads

Run-profile detection reads `package.json` and `Makefile`, and workspace detection reads `package.json` to tell Frontend from Node. Both come from the repository, so both use `filesystem.ReadFileWithin` with the opened folder as the boundary (#735): links are followed while the file they lead to is inside the opened folder, and the file must be a regular one of at most 8 MiB (`filesystem.RepoFileLimit`). The boundary is the opened folder rather than the detected workspace, so a package may link to a manifest at the repository root. A refused or unreadable manifest is skipped, the rest still loads, and the panel names it. Workspace detection stays quiet, because run-profile detection reads the same `package.json` and reports it. Every other recognized file is matched by name only and never opened.

On macOS, fsnotify watches a symlink's target and skips named pipes. Firn also listens for changes to the directories containing those entries with kqueue. It checks the affected names when the directory changes, so replacing a link or removing a pipe refreshes the profiles without polling. If the last warning disappears while its message or Reload button has focus, focus moves to the persistent status region.

Three other kinds of project file share that size limit; search's ignore files have a smaller one, described below. Their rules differ because of who else reads them:

| File | Links | Named pipes | When it is refused |
| --- | --- | --- | --- |
| `.gitignore` (file tree) | Followed inside the opened folder (`ReadFileWithin`). Git follows none. | Refused | Its rules do not apply, those of the folders above still do, and the log says why |
| `.python-version`, `pyproject.toml`, `pyrightconfig.json` (Python detection) | Followed anywhere (`ReadFileLinked`), because the language server opens the same files through the same links | Refused | Detection carries on as if the file were absent, and the log says why |
| `.gitignore`, `.ignore`, `.rgignore` (search) | Followed inside the opened folder; between it and the repository's top folder, inside the repository; above that, anywhere. Git's global excludes and `info/exclude` are the user's own, and followed anywhere; a global file named by a relative path is in the repository and stays inside it | Refused | Its rules do not apply, everything else is searched, and the log says why |
| Env files named by a run profile | Followed anywhere; the profile chose the path | Read, because 1Password mounts local `.env` files as pipes. On macOS and Linux, stopping a pipeline ends the wait for the writer | The run does not start, and its error says why |

A cloud placeholder can grow while it downloads. Both regular and cloud reads stop at the limit plus one byte to detect overflow. Ordinary runs use a blocking open for env files. On macOS and Linux, pipeline steps wait for either the env pipe or a private cancellation pipe. Closing the latter wakes only that step. An empty writer closing ends the env file, just as it does for a nonempty writer.

### Search Ignore Rules

ripgrep reads no ignore file itself. It would follow any link, read without a limit and wait on a named pipe, and a repository can hold all three (#741). `filesystem.ReadSearchRules` walks the opened folder instead and `internal/search` runs ripgrep with `--no-ignore` and the rules in `--ignore-file`s:

- **Sources, lowest precedence first:** the user's global excludes (`git.Service.GlobalExcludes`), each repository's `info/exclude`, then every `.gitignore`, every `.ignore`, every `.rgignore`, outer folders first. Parent folders count too, but no `.gitignore` from above the repository, whose top is the nearest folder holding `.git`.
- **When Git is missing or too old**, Firn reads `core.excludesFile` from the user's XDG Git config and `~/.gitconfig`, or from `GIT_CONFIG_GLOBAL` when set. It follows ordinary includes in order, up to ten levels and 8 MiB of config in total. System settings and conditional includes require Git.
- **Each rule carries its folder**, because `--ignore-file` rules apply from the folder ripgrep runs in. That is the highest folder with a rule, so results come back relative and the runner makes them absolute again.
- **Limits on the rules of one search:** 512 KiB and 20,000 rules. ripgrep's memory grows with the number of rules, so the tree's 8 MiB is too much here. A file that would pass a limit is left out whole. The walk itself is bounded by the search's 30-second limit.
- **At most 1,000 rules share a file.** ripgrep passes over a rule it cannot read, but drops a whole file whose rules together compile too large.
- **The walk passes over a folder only when a plain name ignores it.** The tree's matcher and ripgrep read some wildcards differently, and passing over a folder ripgrep enters would lose its rules.

`TestManager_MatchesRipgrepsOwnIgnoreHandling` compares the result with ripgrep's own ignore handling on random folders. Git still reads `.gitignore` files itself to list tracked ones (#536), which can hold up a search for git's own 15-second limit (#677).

### Snapshot Hydration Contract

`RunProfilesSnapshot{ profiles, profileState, loadWarnings }` (defined in `internal/runprofile/project_manager.go`) is the single contract the frontend hydrates from; `loadWarnings` carries only the store-related issues Reload can clear: those from the last load (a `.firn/run-profiles.json` that could not be read, a migration that could not be written back, a run-recency sidecar problem, a failed prune) and a write refused since then because the profiles file changed on disk or the path to a store file is no longer safe; and then the project manifests detection could not read or refused to. The panel shows them with a Reload action; a manifest that does not parse is logged, not shown. It is:

- Returned by `App.GetRunProfilesSnapshot()` for the initial load.
- Emitted on the `runprofiles:changed` Wails event after every state change — initial load, pin/unpin, variant change, adopt/unadopt, the panel's Reload (`App.ReloadRunProfiles`, an in-place re-read that leaves running profiles and language servers alone), file-watcher re-detection of a changed config file (`handleWatchEvent` → `HandleFileChange`), and a successful run.

The snapshot also carries `workspaces`, the definitions the last load detected, and `setRunProfilesSnapshot` stores them in the same update as the profiles. `App.DetectWorkspaces` fills the list when a folder opens, unless a snapshot got there first. Profile loading and Golem binding start independently. After either finishes, `Bindings.Refresh` applies the latest loaded workspace list if the repository matches.

Child workspace IDs normally equal their relative paths. If the path is a possible typed root ID, the detector prefixes the child ID with `./` and keeps the path unchanged. For example, `./root:node` identifies the child directory even when Reload keeps `root:node` for the repository. A removed child such as `root:docs` falls back to Project.

A root workspace's ID contains its type (`root:node`, `root:frontend`), and profile IDs, live runs, open forms and Golem chats all hold it. The ID is therefore fixed while the folder is open (`ProjectRunProfileManager.rootID`): a reload that finds another type changes the name, type and accent only. The next open takes the ID of the new type. A selection saved under the old one then resolves to the root (`resolveWorkspaceId` in `ideStore`), and so does the owner of a profile in the root's own store (`normalizeOwner`). Detected profile IDs do change at that point: an adopted profile leaves the Working Set, a pinned one is listed beside its detected twin, and a pipeline step that names one no longer resolves.

The frontend re-validates the payload with `normalizeSnapshot` (`hooks/useRunProfiles.ts`) before storing it via `setRunProfilesSnapshot`, so `runProfiles`, `runProfileState` and `profilesLoadWarnings` in `ideStore` always come from a validated snapshot rather than ad-hoc updates. Adopt/unadopt apply an optimistic local change first (`adoptProfileLocal`/`unadoptProfileLocal`) and revert it if the backend call rejects; the next snapshot reconciles the authoritative state.

### Section Model

The panel renders each profile in the **first** matching section (`utils/groupProfiles.ts`):

| Section | Membership |
|---------|------------|
| Activated (Working Set) | Detected profile that has been adopted |
| Pinned | Saved/user profiles |
| Recent | Detected, previously run, top 5 by `lastRunAt` |
| Detected | Everything else detected |

Run recency drives both the Recent ranking and the "just ran" indicator. For a compound profile, launching it records `lastRunAt` only for the launched profile — its child steps are not stamped.

## Adding New Features

Follow this guide when adding new functionality to Firn IDE.

### 1. Create the Go Backend (if needed)

Add methods to `app.go` that will be exposed to the frontend:

```go
// app.go

// ReadFile reads a file and returns its contents.
// Exposed to frontend via Wails binding.
func (a *App) ReadFile(path string) (string, error) {
    content, err := os.ReadFile(path)
    if err != nil {
        return "", err
    }
    return string(content), nil
}
```

### 2. Update Interfaces (for testability)

If the feature requires system calls, add to `interfaces.go`:

```go
// interfaces.go

type FileSystem interface {
    // ... existing methods ...

    // NewMethod does something new.
    NewMethod(param string) (Result, error)
}
```

### 3. Add Frontend State (if needed)

Extend the Zustand store in `frontend/src/stores/ideStore.ts`:

```typescript
interface IDEState {
  // ... existing state ...
  newFeatureData: NewFeatureType | null;
}

interface IDEActions {
  // ... existing actions ...
  setNewFeatureData: (data: NewFeatureType) => void;
}
```

### 4. Create React Component

Create a new component directory:

```
frontend/src/components/NewFeature/
├── NewFeature.tsx        # Component implementation
├── NewFeature.module.css # Scoped styles
└── index.ts              # Public export
```

### 5. Write Tests First (TDD)

Create failing tests before implementation:

```typescript
// frontend/src/__tests__/NewFeature.test.tsx

describe('NewFeature', () => {
  it('should render correctly', () => {
    // Test implementation
  });
});
```

```go
// newfeature_test.go

func TestNewFeature(t *testing.T) {
    // Test implementation
}
```

### 6. Document in TDD Directory

Create `docs/tdd/NNN-feature-name.md` with:
- Issue summary
- Acceptance criteria
- Test strategy
- Before/after test output

## Wails Bindings

Wails automatically exposes Go methods to the frontend JavaScript.

### How Bindings Work

1. Structs registered as an `application.Service` in `main.go`'s `Services` option have their public methods exposed
2. `wails3 generate bindings` emits TypeScript bindings (also run automatically by `wails3 task <os>:build`)
3. Generated bindings call the Wails v3 runtime (`$Call.ByID(...)`); application code imports them through `frontend/src/wails/bindings`

### Current Bindings

```go
// main.go
Services: []application.Service{
    application.NewService(app), // Exposes all public methods on *App
},
```

### Exposed Methods

| Go Method | Application Call | Returns |
|-----------|------------------|---------|
| `App.GetWorkspaceInfo(repoPath)` | `GetWorkspaceInfo(repoPath)` | `Promise<WorkspaceInfo>` |
| `App.GetGolemStatus(req)` | `GetGolemStatus(req)` | `Promise<ai.Status>` |
| `App.GetGolemPermissions(id)` | `GetGolemPermissions(id)` | `Promise<ai.InspectPermissions>` |
| `App.ProbeGolemSandbox(retry)` | `ProbeGolemSandbox(retry)` | `Promise<string>` |
| `App.RunGolemTurn(req)` | `RunGolemTurn(req)` | `Promise<ai.TurnAdmission>` |
| `App.CancelGolemRun(identity)` | `CancelGolemRun(identity)` | `Promise<boolean>` |
| `App.GetGolemSettings()` | `GetGolemSettings()` | `Promise<ai.SettingsProjection>` |
| `App.ReloadGolemSettings()` | `ReloadGolemSettings()` | `Promise<ai.SettingsReloadResult>` |

The Golem surface is deliberately narrow. `GetWorkspaceInfo` is the only call
that takes a path: it binds the repository, returns the canonical root the
backend authorized plus its `repoKey`/`repoEpoch`, and unbinds when given `""`.
`GetGolemStatus`, `GetGolemPermissions`, `RunGolemTurn`, and `CancelGolemRun`
carry `internal/ai` structs unchanged and address work by identity alone — no
caller-supplied path, no provider endpoint — so a frontend caller cannot
redirect the repository root or the destination. `GetGolemPermissions` returns
display-only canonical workspace and read-only toolchain roots for the
addressed conversation while `GetGolemStatus` stays path-free; `ProbeGolemSandbox`
takes only a retry flag and returns a fixed host sandbox state code. Every error
they return is a fixed public message; the raw cause is logged host-side only.
Run output arrives asynchronously on the `golem:event`, `golem:run-status`, and
`golem:status-changed` events.

`GetGolemSettings` and `ReloadGolemSettings` are a separate, deliberately
scoped read-only surface: both take no input, so nothing a caller supplies can
influence configuration discovery. The returned `SettingsProjection` carries
only an allowlisted set of diagnostic codes paired with safe subject names
(a role, model, or provider identifier) — never the raw go-llm error text.
Configuration source paths (the discovered `models.json` location) never
cross this boundary either, matching the run-path's own protection; the
fixed-message error seal that `SanitizeError` applies to run-path failures is
unchanged by this addition. `ReloadGolemSettings` rebuilds the effective
snapshot only under an idle barrier — every conversation must be fully idle,
or the call reports `busy: true` with the unchanged current projection — so a
reload can never observe or interrupt an in-flight run.

### Adding New Bindings

1. Add a public method to `App` (or create a new struct):

```go
// app.go

// SaveFile saves content to a file path.
func (a *App) SaveFile(path string, content string) error {
    return os.WriteFile(path, []byte(content), 0644)
}
```

2. Rebuild the application (`wails3 task build` or `wails3 task dev`)

3. Wails generates bindings in `frontend/bindings/firn/`:

```typescript
// Auto-generated
export function SaveFile(path: string, content: string): Promise<void>;
```

4. Import and use in React through the adapters. Only
   `frontend/src/wails/bindings.ts` and `frontend/src/wails/runtime.ts` may
   import generated `bindings/` paths, enforced by `no-direct-wailsjs.test.ts`:

```typescript
import { SaveFile } from '../wails/bindings';

async function handleSave() {
    await SaveFile('/path/to/file', editorContent);
}
```

### Binding Conventions

- **Method names**: PascalCase (Go convention)
- **Return values**: Automatically converted to JavaScript equivalents
- **Errors**: Returned as rejected promises
- **Structs**: Returned as generated class instances (`createFrom`), not plain objects.
  `frontend/tsconfig.json` sets `useDefineForClassFields`, so every declared optional field is
  an own property valued `undefined` on every instance, whether or not the wire carried it — a
  presence check at a boundary must therefore mean "own key holding a defined value"
  (`hasPresentKey` in `frontend/src/types/golem.ts`), not a bare `Object.hasOwn`.
- **Golem contract calls**: the object-returning Golem bindings are the one exception —
  the adapter reads them raw through the runtime's `Call.ByID` so the wire-contract validators
  in `frontend/src/types/golem.ts` and `golemConfig.ts` see the untouched payload instead of a
  class instance that has already defaulted missing fields and emptied null collections. The
  header comment on `GOLEM_RAW_CALL_IDS` in `frontend/src/wails/bindings.ts` is the primary
  record; `frontend/src/__tests__/wails/golemRawCalls.test.ts` pins the ids to the generated
  bindings and fails when a new object-returning binding is not routed raw — it keys on the
  generated return type (`$CancellablePromise<ai$0.…`), plus any Golem-named binding, so a
  future object-returning call in this area escapes the guard neither by being renamed nor by
  never having carried "Golem" in its name.

### Type Mapping

| Go Type | TypeScript Type |
|---------|-----------------|
| `string` | `string` |
| `int`, `int64` | `number` |
| `bool` | `boolean` |
| `[]byte` | `string` (base64) |
| `struct` | generated `class` |
| `error` | `Promise rejection` |

## Project Structure

```
firn-ide/
├── main.go                 # Application entry point
├── app.go                  # App struct and business logic
├── interfaces.go           # Testable interfaces
├── *_test.go              # Go tests
├── frontend/
│   ├── src/
│   │   ├── App.tsx        # Root React component
│   │   ├── main.tsx       # React entry point
│   │   ├── components/    # React components
│   │   ├── stores/        # Zustand stores
│   │   ├── styles/        # Global CSS (tokens, reset)
│   │   ├── utils/         # Utility functions
│   │   ├── __tests__/     # Jest tests
│   │   └── wails/         # Adapter — single import surface for generated bindings
│   ├── bindings/          # Auto-generated Wails bindings
│   └── package.json
├── build/                  # Build config, Taskfiles, platform assets (packaged output goes to root bin/)
├── docs/
│   ├── architecture.md    # This file
│   └── tdd/               # TDD documentation per issue
└── .github/workflows/     # CI/CD configuration
```
