# Firn IDE — Roadmap

> A lightweight, workspace-focused desktop IDE for macOS, Linux, and Windows.
> Built with [Wails](https://wails.io) (Go backend + system WebView + React frontend).

## Vision

Firn IDE brings the focused, keyboard-first productivity of JetBrains IDEs to a lightweight, open-source package. Instead of loading an entire monorepo into one IDE instance, Firn lets you define **multiple workspaces** within a single repository — each with its own layout state, language servers, and run profiles.

**Key Differentiators:**
- **Workspace-first design** — One repo, multiple focused workspaces (frontend, backend, infra)
- **Lightweight binary** — ~15MB via Wails (vs ~150MB+ for Electron apps)
- **JetBrains-inspired UX** — Dockable tool windows, keyboard-first, search everywhere
- **Run Profiles** — First-class build/lint/test/deploy configurations per workspace
- **Firn Glacier theme** — Blue-tinted gradient dark theme with workspace-specific accent colors

## Progress Summary

> **Note:** Issue numbers below are **GitHub issue numbers**. See the [design specification](design-specification.md) for detailed UI/UX requirements.

| Milestone | Status | GitHub Issues |
|-----------|--------|---------------|
| Infrastructure | **COMPLETE** | #28-32 |
| Milestone 1: Core File Operations | **COMPLETE** | #3-9 |
| UI/UX Polish | **COMPLETE** | #35-36 |
| Milestone 2: Terminal Integration | **COMPLETE** | #10-12 + #116 + #47 complete |
| Milestone 3: Workspace Management | **COMPLETE** | #13-15, #53-54 complete |
| Milestone 4: Run Profiles | **COMPLETE** | #16-17, #59-64 complete; #18/#71 Phase 1 (#123) + #71 P2 panel (#125) + P2 follow-ups/recency sidecar (#127) + #18 P3 header selector (#129) + lifecycle-script detection fix (#130) + #18 P4 create/edit form (#132) + UI polish (#133) + store persist rollback (#134) shipped → **#18/#71 closed**; LANES output #107 (#138) + #137 (#139) shipped; #103 run execution identity (#144) merged → epic complete |
| Milestone 5: Language Server Protocol | **COMPLETE** | #19-22, #73-76 complete |
| Milestone 6: Search | **COMPLETE** | #23-25 |
| Milestone 7: Git Integration | **COMPLETE** | #26-27 shipped (PR #162); #163 hunk-level staging shipped (PR #173, hardened #174/#176); #167 intent-to-add shipped (PR #177); #169 editable diff shipped (PR #181); #164 shipped in full via PRs #208/#209/#213/#239/#244 and is closed; #222 and #242 closed, with merge follow-ups #219/#220/#221/#223/#240/#241 and #166 open (#165 shipped) |
| Performance | **IN PROGRESS** | #38 complete; #37 virtualization (#111) + lazy directory loading Phase 2 (#147), #149 nested `.gitignore` (#192), #39 dynamic languages (#200), and #195 unreadable-directory UX (#203) shipped; #148/#196 remain benchmark-gated |
| Editor & LSP DX | **COMPLETE** | #113/#114 theme + #119 picker a11y; #112 provisioning shipped via PRs #121/#150/#178, final fixes merged in PR #183, packaged native closure gate passed, and #112 closed as completed; #168 Structure view closed |
| Workspace & Search UX | **COMPLETE** | #202 hybrid tree rails shipped (PR #211); #207 search hierarchy (PR #214) and #215 dimmed syntax tokens (PR #217) closed |
| Toolchain | **COMPLETE** | #225 module and every CI job on Go 1.25 via `go-version-file: 'go.mod'`; unblocked #165/#226, both now shipped |
| Dependency Upgrades | **COMPLETE** | #40 |
| Code Quality | **IN PROGRESS** | #42 closed; #41 remains an incremental extraction constraint, not a standalone refactor project |
| Accessibility | **COMPLETE** | #43 closed via PR #201 after the WCAG AA remainder and automated evidence landed; a human VoiceOver/NVDA pass remains prudent release validation |
| Future Features | **IN PROGRESS** | #44 shipped via PR #206 and is closed; #45/#46 are unlocked; #226 Golem chat panel shipped via PR #262 on the #165 embedded runtime; #263 Phase 1 and slices A and B shipped via PRs #269/#270/#272, Slice C named profiles and the narrow-pane redesign via PR #333 (2026-09-18, closing #284/#308/#309/#310/#315), exposure chips, filled model cards and the model note via PR #343 (2026-09-20), the staged-changes bar's deltas in the rows' amber-italic glyph via PR #347 (2026-09-21, closing #345), each routing row's role line and the Defined models band via PR #354 (2026-09-24, closing #344/#348), and text separators for assistive technology via PR #357 (2026-09-25, closing #356), all after the release; #285 phase routing shipped via PR #287, and #271 center panel and undock shipped via PR #288; #264/#265, the polish follow-ups #289/#291, the role picker (#353), and the configuration-workspace follow-ups filed from its live gates and reviews (#293, #317, #319, #321, #323, #336, #340-#342; the rest filed then, #307, #311, #314, #316, #318, #322, #335, #337, #338, #349, #350 and #355, are closed) remain open, with #312 and #339 closed as shipped in #333 and #334 folded into #353; the new-chat, run-profile and restore defects #359-#361 are scheduled by the release contracts |
| Platform | **COMPLETE** | #273 Wails v3.0.0-beta.16 host migration shipped via PRs #274/#280; macOS floor raised to 12, Linux pinned to WebKit2GTK 4.1 (GTK3); #527 moved CI off the retiring `ubuntu-22.04` image and raised the Linux floor to glibc 2.39 (Ubuntu 24.04); #526 moves the pin to v3.1.0, whose tree still ships GTK3; #281 (GTK4 + WebKitGTK 6.0) and #282 hygiene follow-ups open |
| Bug Fixes | **COMPLETE** | #33, #34, #194, and #204 closed; linked-worktree Git isolation shipped via PR #197; editor nav-scroll (#216/#218) and clipped run-profile adopt button (#227) fixed |

---

## Current Repository Review and Prioritized Roadmap

This section supersedes the archived delivery narrative below for current prioritization.

### Repository health

- `v0.16.0` is live from `main` at `717e525` (PR #688, 2026-12-07). The release workflow, Build, Tests, and Lint passed. macOS amd64/arm64, Linux amd64, Windows amd64, and `SHA256SUMS` are published, all built with go1.27.4.
- Releases now run on a three-week train, each with a contract in [`docs/releases/`](releases/README.md): `v0.16.0` shipped 2026-12-07, a week after its planned 2026-11-30 (its contract records why), and `v0.17.0` targets 2027-01-05, moved from 2026-12-22 when #684 joined it first. A patch release is cut only for a regression or data loss.
- #39 removed the eager all-language chunk: initial static JavaScript fell from **541,248 gzip bytes to 399,225 gzip bytes** (26.24%) with a manifest regression gate.
- Git, LSP, search, commands, and merge-session state already have dedicated seams. Do not run #41 as a big-bang refactor; extract only the run domain if #146 directly needs it.
- Release documentation and install examples now target `v0.16.0`.
- PR #228 raised the module to **Go 1.25** and switched every workflow from a repeated `go-version` literal to `go-version-file: 'go.mod'`, so the module is the single source of truth for future upgrades. The pinned `golangci-lint` v2.11.4 is built with go1.26.1 and therefore analyzes a 1.25 module without complaint. Workflow Wails installs now pin `wails3` to the module's `v3.0.0-beta.16`; cross-platform PR verification remains a future release-engineering improvement. #373 (PR #420, 2026-10-10) moved the `toolchain` line to go1.27.2 after Go 1.25 left security support; the `go 1.25.0` directive stays, golangci-lint is pinned at v2.14.0 (the first release that reads go1.27.2 export data), the Taskfiles name garble v0.18.0 for obfuscated builds, and the generated bindings were regenerated (Go 1.27 routes `json.RawMessage` through `encoding/json/jsontext`).
- #194 removed the linked-worktree Git-environment safety gate; new worktrees may branch from current `develop` after verifying a clean baseline.
- The merge-resolution MVP (#164 Phase 2) generated its own follow-up backlog — #219-#223 — and the Phase 3 confidence layer added #240-#242, rather than any observed regression. Treat those as scoped enhancements, not defects.

### Latest delivery wave

**v0.16.0 (2026-12-07)** shipped what `develop` held at the 2026-11-25 freeze,
plus the post-freeze fixes its [contract](releases/v0.16.0.md) admitted:

1. **Golem model:** a model card that changes the model behind Golem chat and
   commit messages in one step (#490), provider presets in the Add provider
   form (#322), commit messages sent only to that model (#491), a line naming
   the model a request went to (#492), Apply that checks only Golem's model
   and the routes a change touches (#493, #350, #337), and a Declare form that
   sets a model's context window (#506). A `models.json` in Firn's starting
   folder can no longer read environment variables (#524).
2. **File tree and search:** dot-folders and tracked files a `.gitignore`
   pattern matches, with a Show hidden folders button (#450, #536). PR #671
   fixed a regression from #540 after the freeze: a folder git cannot list
   shows in the tree and search again (#669).
3. **Saving and files:** a run-profiles file Firn finds changed on disk is not
   saved over, and an unreadable last-run file is not rewritten (#397,
   #442); file names keep a backslash on macOS and Linux (#510); open files
   without unsaved edits reload when git replaces them (#563); and run-profile
   files are written through temporary files with random names (#673).
4. **Terminal:** terminals set `TERM`, hang up their shell on close so it can
   save its history, and keep zsh history in its usual file (#556, #558,
   #560).
5. **Accessibility:** VoiceOver speaks status and error messages it used to
   skip, and the destination approval prompt no longer repeats itself every
   second. Busy buttons keep keyboard focus or move it to the next place to
   work, and the run-profile form keeps focus in its delete row and hands it
   to New profile when it closes (#550, #591, #547, #552).

**v0.15.0 (2026-11-14)** shipped what `develop` held at the 2026-11-04 freeze,
plus the post-freeze fixes its [contract](releases/v0.15.0.md) admitted:

1. **Golem configuration:** the route editor no longer refuses the model a
   route already uses, and a refusal names the use case that fails instead of
   a role (#311, #338, #335); an override and a move off a shared model apply
   together (#474); and the editor's notices name only what an edit changes
   and every defined role it rewrites (#307, #349).
2. **Golem runtime and commit messages:** go-llm v0.5.0 with its default tool
   guards (#418), and a local chat endpoint dialed on loopback only (#427).
   Commit message generation withholds the staged files Golem's file access
   rules deny (#384), works with OpenCode Go and shows its progress (#505).
3. **File tree, editor and diff:** paths read in the project folder's own
   syntax (#447), tree rows that no longer select their text on double-click
   (#462), a file tab click that focuses the editor (#505), diff-pane
   scrollbars kept in sight (#448), and welcome-screen shortcut hints that
   match the keys (#454). PRs #514 and #517 fixed two regressions from #505
   after the freeze: a click on the tree's blank space and a press on its
   scrollbar (#516) give it keyboard focus again.
4. **Accessibility:** VoiceOver speaks a successful Apply, a repeated route
   refusal and each file tree row (#505).
5. **Platform and build:** release builds moved to go1.27.4 for GO-2026-6859
   (#574).

**v0.14.0 (2026-10-25)** shipped what `develop` held at the 2026-10-13 freeze,
plus the post-freeze fixes its [contract](releases/v0.14.0.md) admitted:

1. **Golem runtime:** go-llm v0.3.0, which marks tool results as untrusted
   data, with Firn sending `x-opencode-session` only to opencode (#306); New
   chat also clears the conversation the model sees (#361), and a cleared
   conversation can no longer be overwritten (#418). Golem refuses more
   credential files (#430).
2. **Editor and terminal:** Cmd+[ and Cmd+] (#279), scroll buttons for an
   overflowing tab strip (#406), terminal scrollback kept across a
   bottom-panel collapse (#275), and a new terminal session takes focus
   (#276).
3. **Workspace state:** the file tree matches the disk when a project opens
   (#256), session saves land in order (#401) and keep the Python
   interpreter (#392), and the Run Profiles panel says when its file cannot
   be loaded and offers Reload (#366, #367). PR #440 fixed two regressions
   from #415 that the release review found after the freeze.
4. **Accessibility:** the Golem configuration notices reach screen readers
   (#314).
5. **Platform and build:** macOS 14 is the floor (#316); on Windows, Firn's
   Git commands drop the variables that redirect Git to another repository,
   whatever their letter case (#369); release builds moved to go1.27.2 (#373)
   and then go1.27.3 (#465); CI runs `govulncheck` (#376); and `wails3 task`
   reinstalls the frontend's dependencies only when its package files, OS or
   CPU architecture change (#414).

**v0.13.0 (2026-10-02)** shipped what `develop` held at the 2026-09-25 freeze,
plus the post-freeze fixes its [contract](releases/v0.13.0.md) admitted:

1. **#263, the Golem configuration workspace:** named configuration profiles
   with the narrow-pane redesign (PR #333), exposure chips, model cards and the
   model note (PR #343), the staged-changes bar's deltas (PR #347), each routing
   row's role line and the Defined models band (PR #354), and text separators
   for assistive technology (PR #357). PR #391 fixed three regressions in it
   that the release review found after the freeze.
2. **Golem runtime:** every chat run ends with a visible outcome (#303), and the
   context budget follows the model's declared window (#304).
3. **State files:** an unreadable workspace state file (#332, #290) or
   run-profiles file (#359) is never overwritten, and a workspace session is no
   longer saved over while it restores (#360).
4. **Toolchain:** release builds moved to go1.25.14 (#372).
5. **Merge editor and styles:** the merge confirmation dialogs (#313, #327) and
   design-token references (#328-#331).

**v0.12.0 (2026-09-06)** shipped the tracks below. The four that landed after
the previous wave are listed first:

1. **#273 — Wails v2.11 to v3.0.0-beta.16, via PRs #274/#280:** host access is
   confined to a `frontend/src/wails/` adapter module (guard-tested), runtime
   events carry a single payload, the macOS floor rose to 12 (Monterey), and
   Linux stays on WebKit2GTK 4.1 behind the `gtk3` tag. Golem contract results
   are validated on the raw wire payload through nine `Call.ByID` adapter
   overrides, because v3 generated constructors default missing required fields
   before the validators run. The move to GTK4/WebKitGTK 6.0 is #281. Wails
   v3.1.0 still ships the GTK3 path (#526 adopts it), so GTK3 is checked in
   each tag's tree rather than assumed gone from v3.1.
2. **#263 — Golem configuration workspace, via PRs #269/#270/#272:** Phase 1
   read-only projection and diagnostics, Slice A complete projection with typed
   diagnostics, and Slice B transactional writes. Shipped next, in
   v0.13.0: Slice C named configuration profiles with the
   narrow-pane redesign (grouped source picker, subgrid tables, reach-marked
   rows, staged-changes bar) via PR #333 (2026-09-18), the exposure chips,
   filled model cards and model note on the route editor via PR #343
   (2026-09-20), the staged-changes bar printing its capability and Think
   deltas in the rows' amber-italic glyph, one pill per changed capability,
   via PR #347 (2026-09-21, closing #345), each routing row naming the role
   it runs through and the Defined models heading set apart as a band via
   PR #354 (2026-09-24, closing #344 and #348), and label/value text
   separators for assistive technology via PR #357 (2026-09-25, closing
   #356). Remaining: the add-use-case control, the role picker (#353: choose
   a route's role in the editor), profile Export and Delete (cut from Slice
   C, gated on go-llm#537/#536), and Slice D (the inventory-backed picker:
   Refresh list, capability facts, tool_call tri-state and Probe, on the
   go-llm inventory and probe operations Firn's pin has carried since Slice
   B's bump to `bf94237`).
3. **#285 — go-llm phase routing and destination admission, via PR #287:**
   consent-derived `DestinationPolicy`, `requiredAgentCaps` capability floors,
   `NormalizeEndpoint` aligned with destination/v1, reachable-set admission
   mirroring upstream, batch settings-apply consent with provenance, atomic
   `GrantMany`, and the grant-only "Approve missing destinations" transaction.
4. **#271 — Golem center panel and undocked window, via PR #288:** the chat
   moved out of the right dock into a full-height center island beside Files,
   with persisted per-repository order/width/collapse, command bars for both
   panels, and drag/keyboard/palette reorder. It optionally undocks into a
   second native window that shares the surface while the main window remains
   the only executing owner, projecting a `GolemView` snapshot and admitting or
   refusing every action the satellite posts. Mode and bounds persist in
   `~/.firn/app.json`. Smoke-tested on macOS; the Windows and Linux rows of the
   checklist are untested.

Carried from the previous wave:

1. **#44 — implemented via PR #206:** the native-dialog command palette, deterministic fuzzy matcher, late-bound command registry, and shared shortcuts shipped. The issue closed on 2026-07-30.
2. **#164 — shipped in full and closed, phases 0-3 via PRs #208/#209/#213/#239 and phase 4 via PR #244:** backend conflict snapshots, the guarded merge-session store, the CodeMirror Result-spine merge editor, the confidence layer (preview, word marks, provenance stripes, targeted reopen, base display, line numbers, announcements), and multi-file hardening. What remains is the follow-up backlog, not the issue itself.
3. **#202 — closed via PR #211:** Workspace view now carries two distinct rails for active scope and per-file ownership without adding a third visual channel or changing Project view.
4. **#207 / #215 — closed via PRs #214/#217:** search results gained match-anchored rows and file/directory hierarchy, then dimmed syntax-token highlighting that keeps the match the brightest element in the row.
5. **#216 / #218 — editor navigation fixes:** navigating to a line now scrolls correctly both for a freshly opened file and for an already-open background tab.
6. **#146 Phase 2 (complete, issue closed):** Phase 2A merged via PR #224, Phase 2B same-profile parallelism via PR #232, Phase 2C persisted run history via PR #233, and Phase 2D owned compound execution plans via PR #237. `internal/runhistory` retains 50 summaries and 5 rich ordinary records per profile, with 10 MiB per-record and 20 MiB per-workspace bounds. Terminal events enqueue persistence; close gives appends a best-effort 300 ms drain, waits durably for explicit redactions, and still withholds acknowledgement when editor flush fails. Phase 2D landed an `executionNode` tree deep-copied at admission behind a recursive reflection guard, and the two bugs it surfaced are fixed: the run-output listener unmounting on panel collapse (#235 via PR #245) and compound drains misclassifying an administratively cancelled preflight as failed (#236 via PR #238). #351, a Phase 2B contract test (`TestExecutor_DrainInvalidatesAndWaitsForExactRestartReservation`) that bounded a real process stop with a fixed 3 s wall clock and flaked once on PR #347's CI, now bounds it on the stop grace period (PR #370).

PR #227 additionally fixed a clipped adopt button in the run-profile card action row.

### Parallel development plan

#### Current wave — open after v0.13.0

| Lane | Ticket | Primary ownership | Dependency and conflict rule |
|------|--------|-------------------|------------------------------|
| A | Golem follow-ups — #263 settings UI, #264 durable multi-conversation, #265 token/context usage | `internal/ai`, `frontend/src/components/Golem`, `golemStore` | #165 and #226 are both shipped: the embedded `go-llm` runtime replaced the commit-message shell-out, and PR #262 landed the chat panel on it. #265 is blocked on go-llm emitting usage; go-llm #393 (sanitized tool args on `tool.started`/`tool.finished`) would fill in the tool-chip detail view. #263 Phase 1 (read-only projection, diagnostics, panel view) merged as PR #269, Slice A (read-only configuration workspace and diagnostics) merged as PR #270, and Slice B (transactional settings writes) merged as PR #272. The go-llm phase-routing and destination-admission consumer slice — pin bump to go-llm `be8e259`, `requiredAgentCaps`/`agent.ModelCallCapabilities` floor with `planning` in the vocabulary, the commit-message generator behind a consent-derived `DestinationPolicy`, `NormalizeEndpoint` aligned with destination/v1, reachable-set admission mirroring upstream, batch settings-apply consent with provenance, atomic `GrantMany`, and a grant-only "Approve missing destinations" transaction — is tracked as #285 on this branch. #263 Slice C (named configuration profiles) merged inside PR #333 with the narrow-pane redesign of the workspace (2026-09-18), PR #343 (2026-09-20) added the route editor's exposure chips, two- or three-line model cards with a hoverable popup, and the model note carried through the projection, and PR #347 (2026-09-21, closing #345) made the staged-changes bar print its capability and Think deltas in the rows' amber-italic glyph, one pill per changed capability, so the bar and the row show the same badge for the same change. PR #354 (2026-09-24, closing #344 and #348) prints the role each routing row runs through beneath its use case, sets the Defined models heading and its description apart as one band, and raises the strip's note-line role names, and PR #357 (2026-09-25, closing #356) separates labels from values with text rather than margins, so assistive technology no longer reads them as one word. Remaining: the add-use-case control, the role picker (#353: choose a route's role in the editor, binding an existing role or naming a new one), profile Export and Delete (cut from Slice C, gated on go-llm#537/#536), and Slice D (the inventory-backed picker: Refresh list, capability facts, tool_call tri-state and Probe); Slice D's upstream gate is met — go-llm's inventory refresh and tool_call probe (go-llm #456) have been in Firn's pin since Slice B's bump to `bf94237`, carried forward by #285 — so it no longer owns a pin bump. Open configuration follow-ups: #293, #307, #311, #314, #316-#319, #321-#323, #335-#338, #340-#342, #355 (the destination approval row names one model while approval covers the whole provider endpoint, and hides the fallback path that reaches it), and from PR #347's live gate #349 (the shared-model notice names use cases only, so a selector-wide override's reach onto unrouted roles surfaces after Done rather than before it) and #350 (the Apply-anyway gate asks for confirmation whenever a change reaches a use case with no requirements floor on record, even if it only adds capabilities or sets Think). |
| B | #164 merge follow-up backlog — #220, #219, #221, #223, #240, #241 | `frontend/src/components/Editor/Merge*`, merge-specific `GitPanel` seams, `gitStore` merge tests | #164 itself is closed: phase 4 shipped via PR #244, and #222 and #242 are closed. What remains is the follow-up backlog above. Do not start #166 or #46 against the same editor/Git seams. |
| C | #45 — context menus | `FileExplorer` row/context surfaces, editor tab-bar menus, command registry entries | Unblocked: #202 released the File Explorer seams. Reuse #44's registry instead of adding a parallel action path. Keep out of the merge editor while Lane B is active. |

#### Follow-on queue

1. Work the #164 merge follow-up backlog in Lane B — #220 auto-merged region hints, #219 key-hold preview, #221 multi-file conflict rail, #223 bulk take-Current/Incoming, #240 pre-stage diagnostics check, #241 base-relative word marks. #164 phase 4 shipped via PR #244; #222 newline metadata and #242 collapsed conflicted-file diagnostics are closed.
2. Start #166 only after the merge surface stabilizes. Split it into safe/read-only branch metadata and later destructive merge/rebase/rename/delete operations.
3. Start #46 after the #164 editor surface stabilizes; keep sibling navigation compatible with lazy directory loading.
4. Work the Golem follow-ups in Lane A now that #226 has shipped. #263 settings UI Phase 1 is merged (PR #269); Slice A read-only diagnostics is merged (PR #270); Slice B write phases are merged (PR #272). The go-llm phase-routing and destination-admission consumer slice (#285) is on this branch: pin bump to go-llm `be8e259`, capability-aware chat/commit-message routing via `requiredAgentCaps`/`agent.ModelCallCapabilities`, aligned `NormalizeEndpoint` and reachable-set admission, batch settings-apply consent with provenance, and the grant-only "Approve missing destinations" transaction. #263 Slice C named profiles and the narrow-pane redesign are merged (PR #333), as are the exposure chips, model cards and model note (PR #343), the staged-changes bar's amber-italic deltas (PR #347), the routing row's role line and the Defined models band (PR #354) and screen-reader text separators (PR #357), all shipped in v0.13.0; the add-use-case control, the role picker (#353), profile Export and Delete (gated on go-llm#537/#536) and Slice D (inventory-backed picker) remain, and Slice D no longer owns a pin bump — Slice B's `bf94237` already carried the inventory and probe operations. Scheduling now follows the release contracts: v0.14.0 takes the go-llm v0.3.0 bump (#306) and the defects users hit, with #322's provider presets as stretch, v0.15.0 route eligibility and refusal explanations (#311, #335, #338) with the #384 privacy fix, and the role picker (#353) and the #264 design move to v0.16.0 (v0.15.0 amendment, 2026-10-24). Hold #265 until go-llm emits usage.
5. Keep #148/#196 benchmark-gated and #41 unscheduled as a standalone rewrite.

### Ticket priority and disposition

| Priority | Ticket | Recommended disposition |
|----------|--------|-------------------------|
| Closed | #42 Hardcoded macOS paths | Closed as completed on 2026-07-11; retain release smoke coverage. |
| Closed | #112 LSP zero-config | Packaged native closure gate passed on 2026-07-12; final fixes merged in PR #183 and the issue is closed as completed. |
| Closed | #34 Button types | Closed via PR #190 on 2026-07-13; explicit literal types on all production buttons plus an AST regression guard. |
| Closed | #149 Nested `.gitignore` | Closed via PR #192 on 2026-07-14; recursive and shallow readers share nested Git-compatible rule evaluation. |
| Closed | #142 Workspace-colored tabs | Closed via PR #191 on 2026-07-13; tabs resolve the owning workspace independently of the active workspace. |
| Closed | #194 Git environment isolation | Closed via PR #197 on 2026-07-14; linked-worktree Git commands scrub repository-local environment. |
| Closed | #43 WCAG AA | Closed via PR #201 on 2026-07-15; automated contrast, keyboard, focus, and ID-reference evidence landed. |
| Closed | #39 Dynamic languages | Closed after PR #200; lazy CodeMirror loading cut initial static-JS gzip size by 26.24% and added a bundle gate. |
| Closed | #143 Infra file accents | Closed after PR #199; Docker/Terraform identity now layers over workspace presentation. |
| Closed | #195 Unreadable directories | Closed via PR #203; unreadable nodes remain visible and retry in place. |
| Closed | #204 Loading skeleton | Closed via PR #205; uncached workspace loading no longer flashes a false empty state. |
| Closed | #202 Hybrid workspace rails | Closed via PR #211; the two-rail Workspace view ships without changing Project view or adding a third visual channel. |
| Closed | #207 Search result hierarchy | Closed via PR #214; match-anchored rows and file/directory hierarchy stay readable in a narrow panel. |
| Closed | #215 Dimmed syntax tokens | Closed via PR #217; match context carries dimmed language tokens while the match stays the brightest element. |
| Closed | Editor nav scroll (PRs #216/#218) | Fixed directly in PRs #216/#218; line navigation scrolls correctly for freshly opened and already-open background tabs. |
| Closed | #44 Command Palette | Shipped via PR #206; the issue closed on 2026-07-30. |
| Closed | #225 Go 1.25 toolchain | Module and every CI job resolve Go from `go-version-file: 'go.mod'`; shipped via PR #228. |
| Closed | #164 Phase 3 merge confidence | Shipped via PR #239: preview, word marks, provenance stripes, targeted reopen, base display, line numbers, announcements. |
| Closed | #164 Phase 4 multi-file hardening | Shipped via PR #244; queue auto-advance and the watcher/external-change policy landed with the atomic single-snapshot swap intact. #164 is closed. |
| P1 | #45 Context menus | Reuse #44 commands now that #202 has released the File Explorer seams. |
| P2 | #46 Breadcrumbs | Build on shared navigation commands and the lazy tree-loading contract after the merge editor stabilizes. |
| P2 | #220 Auto-merged region hints | Indicate what Git already merged so reviewers can distinguish it from unresolved regions. |
| P2 | #219 Key-hold resolution preview | Preview a side without committing the decision; must not mutate the Result document. |
| P2 | #221 Multi-file conflict rail | Extend the conflict rail across files in the Git panel; keep per-file finalize guards intact. |
| Closed | #222 Newline metadata | Closed via PR #246; per-side no-trailing-newline metadata survives resolution and write. |
| P2 | #223 Bulk conflict resolution | Add confirmed take-all-Current/Incoming actions; never silently overwrite manual decisions, never auto-write or stage. |
| P2 | #240 Pre-stage diagnostics check | Once the buffer is marker-free, report whether the resolution compiles before it is staged. Needs a document handoff, not a refcounted lease. |
| P2 | #241 Base-relative word marks | When git recorded a base, mark each side against it to show what that side changed rather than how the sides differ. |
| Closed | #242 Conflicted-file diagnostics | Closed via PR #252; per-marker errors collapse into one warning keyed on git's `UU` status, with the status-bar summary aligned in PR #255. |
| P2 | #166 Rich VCS menu | Start after #164; separate safe/read-only behavior from destructive branch operations. |
| Partly shipped | #263 Golem settings UI | Models, roles, and keys from the panel; project keys write-only so a stored secret never reads back. Phase 1 merged (PR #269); Slice A read-only diagnostics merged (PR #270); Slice B write phases merged (PR #272); Slice C named configuration profiles merged with the narrow-pane redesign (PR #333, 2026-09-18); exposure chips, filled model cards and the model note merged (PR #343, 2026-09-20); the staged-changes bar's capability and Think deltas in the rows' amber-italic glyph merged (PR #347, 2026-09-21); each routing row's role line and the Defined models band merged (PR #354, 2026-09-24); text separators for assistive technology merged (PR #357, 2026-09-25) — all shipped in v0.13.0. The add-use-case control, the role picker (#353), profile Export and Delete (cut from Slice C, gated on go-llm#537/#536) and Slice D (the inventory-backed picker: Refresh list, capability facts, tool_call tri-state and Probe) remain; Slice D's upstream gate is met — the inventory and probe operations have been in Firn's go-llm pin since Slice B's `bf94237`. |
| P2 | #322 Golem provider presets | The Add provider form starts with a blank endpoint. A small embedded table of common providers fills the API format and endpoint when one is picked, leaving the name and key editable. v0.14.0 stretch, after #306. |
| Closed | #271 Golem center panel (Plan A) | Golem moves out of the right dock into a full-height center island beside the Files column: persisted per-repository order/width/collapse, an effective-layout budget that rails the non-requested panel under window pressure, command bars for both panels, drag/keyboard/palette reorder, and Files reveal on every explicit editor, configuration, diff, merge and run-output intent. Shipped via PR #288 in v0.12.0. |
| Closed | #271 Golem undocked window (Plan B) | The same chat, optionally hosted by a second native window. Go owns the lifecycle (open, ready, closing, closed) and persists mode plus last normal bounds in `~/.firn/app.json`; the main window stays the only executing owner, projecting a `GolemView` snapshot to the satellite and admitting or refusing every action it posts. Covers the bounded draft handoff in both directions, abort and re-dock recovery, restore on relaunch, delta ingest while the main window is minimized, the undocked Files/rail geometry, and the scoped window shortcuts. Shipped via PR #288 in v0.12.0; smoke-tested on macOS, with the Windows and Linux rows of the checklist still untested. |
| P2 | #264 Golem durable multi-conversation | Persist and switch between conversations; the New chat reset shipped with #226 is the in-memory slice of this, and #361 (v0.14.0) makes it reset the backend thread too. Its design moves to v0.16.0 (v0.15.0 amendment, 2026-10-24). |
| P3 | #265 Golem token and context usage | Blocked: needs go-llm to emit usage on its run events first. |
| Closed | #273 Wails v3 migration | Shipped via PRs #274/#280 in v0.12.0; host access confined to the `frontend/src/wails/` adapter, macOS floor 12, Linux on WebKit2GTK 4.1 behind the `gtk3` tag. |
| P1 | #281 Linux GTK4 + WebKitGTK 6.0 | Wails v3.1.0 still ships the gtk3 path (#526 adopts it), but upstream may remove it in any weekly release: check each Wails tag's tree for it before adopting the tag. Follows #526 and #527. |
| Closed | #373 Go toolchain past 1.25 | Shipped via PR #420 on 2026-10-10 (v0.14.0 Stretch): `toolchain go1.27.2`, golangci-lint v2.14.0, garble v0.18.0 hint, bindings regenerated; `govulncheck` reports no vulnerabilities on 1.27.2. |
| Closed | #376 `govulncheck` in CI | Shipped via PR #412 on 2026-10-03: a scheduled and pull-request scan of a release-tagged Linux build with govulncheck v1.8.0 in binary mode. Its first red run (2026-10-09, ten go1.25.14 standard-library findings) is what triggered #373. |
| P2 | #282 Wails v3 hygiene | The open items from the #273 review triage. |
| Closed | #285 Phase routing and destination admission | Shipped via PR #287 in v0.12.0; consent-derived `DestinationPolicy`, capability floors, reachable-set admission, batch consent with provenance. Consumer follow-ups tracked in #286. |
| Incremental | #41 Zustand slices | Extract only domains required by active feature work; do not schedule a standalone rewrite. |
| Gated | #148 Lazy watcher registration | Benchmark first; implementation has meaningful lifecycle/race risk. |
| Gated | #196 Ignore-rule cache | Benchmark lazy expansion first; if needed, cache per directory with watcher-based invalidation, never polling. |

### #112 manual smoke pass and closure gate

The automated coverage is already strong; this smoke pass verifies the user-visible seams that unit tests cannot fully prove. Run it against the current `develop` build using a disposable Firn home so the test does not touch real Firn settings or managed-server caches.

#### 2026-07-12 packaged native rerun: PASS — #112 closure gate satisfied

The packaged macOS arm64 app was exercised from disposable root `/private/tmp/firn-112-gate.qiqBFG` with user-installed language servers excluded from the launch `PATH`.

| Check | Result | Evidence |
|-------|--------|----------|
| Clean-cache lazy provisioning | **Pass** | Python `1.39.9`, gopls `v0.22.0`, TypeScript `5.3.0`, and rust-analyzer `2026-07-06` appeared under the disposable Firn cache only after their files were opened, one family at a time. The rerun exposed a missing frontend `.rs` mapping; a failing regression was added before the one-line fix, after which the packaged Rust path provisioned and reached ready. |
| Python environment wiring | **Pass** | `structlog`, `src/smoke_pkg`, and `datetime.UTC` resolved with the detected Python 3.11.14 `.venv`. The Problems panel contained only the deliberate `Literal[42]`-to-`str` diagnostic; no import diagnostic or raw setup toast appeared. |
| Interpreter override/reset | **Pass** | The native picker selected `/private/tmp/firn-112-gate.qiqBFG/manual-venv/bin/python3`, the setup card identified the manual interpreter, imports remained resolved, and **Reset to auto** restored the project `.venv` and cleared the persisted override. |
| Offline and same-session Retry | **Pass** | A second empty Firn cache and isolated empty installer cache ran behind a deliberately unavailable process-scoped proxy. Firn stayed usable and rendered `Could not download the language server (offline)` with **Retry**. Bringing the proxy online and clicking Retry in the same app session installed basedpyright and restored the single deliberate diagnostic. |
| Scope and host hygiene | **Pass** | Managed artifacts remained under the disposable Firn homes; the host language-server paths and global `PATH` were unchanged. Wi-Fi and all smoke processes were restored/stopped after the run. |

All close criteria below are satisfied. The fix/evidence PR #183 merged at `b0445c9`, and #112 is closed as completed.

#### 2026-07-12 defect-fix rerun: AUTOMATED PASS; native gate still pending (historical)

The fix was exercised on macOS arm64 with disposable root `/private/tmp/firn-112-smoke.I3boO5`. The temporary real-server Go harness was removed after the run. These fixes later merged in PR #183 and are included in the completed closure state above.

| Check | Result | Evidence |
|-------|--------|----------|
| TDD regressions | **Pass** | The initial focused run failed in the intended four places: whole-section and leaf-section configuration still returned `[src]`, while override mode lost detected metadata in both provider and emitted status. Review then exposed stale missing-interpreter diagnostics and unvalidated persisted overrides; focused regressions failed with `misconfigured_env` and an accepted deleted interpreter before their fixes. Reset-to-auto now returns to ordinary detection. |
| LSP and repository Go verification | **Pass** | `go test ./internal/lsp/... -count=1`: **214 tests passed** across 3 packages. `go test ./... -count=1`: **655 tests passed** across 12 packages. `go vet ./...`: no issues. |
| Real basedpyright 1.39.9, detected environment | **Pass** | A Python **3.11.14** `.venv` contained a normal `six==1.17.0` site-packages install; the workspace also contained `src/smoke_pkg`, `datetime.UTC`, and one deliberate line-8 assignment error. Basedpyright requested `python`, `basedpyright.analysis`, and `basedpyright`; its only diagnostic was `Literal[42]` not assignable to `str`. No site-packages, `src`, or stdlib import diagnostic appeared. |
| Real basedpyright 1.39.9, manual override | **Pass** | Repeating the same stdio session setup with the manual override pointed at the fixture `.venv/bin/python` retained detected venv and rooted `extraPaths`; the unit regression also covers preservation of detected Python-version metadata. The same three configuration sections were requested and the deliberate line-8 type error remained the only diagnostic. |
| Explicit project configuration semantics | **Pass** | The detector remains unchanged: existing `pyrightconfig.json` or `[tool.pyright] extraPaths` declarations suppress Firn's `src` injection. Only detector-delivered relative paths are rooted at the LSP configuration boundary; already-absolute paths remain absolute. Existing detector/config-provider coverage passed in the complete suite. |
| Packaged build | **Pass** | Wails 2.11.0 production build completed and produced `build/bin/Firn.app/Contents/MacOS/firn`. Generated-binding content remained unchanged. |
| Native lazy-family and Offline-to-Retry gate | **Not observed** | The packaged app launched with fresh home `/private/tmp/firn-112-native.HWdWfR`; `.firn/servers` was absent before launch. macOS returned `osascript is not allowed assistive access` and displayed the Accessibility permission dialog over Firn. Screen capture worked, but interaction was blocked, so no claim is made for one-family-at-a-time provisioning or same-session Offline-to-Retry recovery. |

At this interim checkpoint, required follow-up items 1–3 below were complete and item 4 remained the closure blocker. The later packaged native rerun passed item 4, PR #183 merged, and #112 closed as completed.

#### 2026-07-11 execution result: FAILED (historical; superseded by closure pass)

Smoke root: `/private/tmp/firn-lsp-smoke.XCPypG` on macOS arm64, using a fresh packaged `develop` build and disposable homes/caches. Temporary harness files were removed after the run; only this evidence remains in the repository.

| Check | Result | Evidence |
|-------|--------|----------|
| Packaged build | **Pass** | `wails build` completed and produced `build/bin/Firn.app/Contents/MacOS/firn`. |
| Fresh real managed installs | **Pass** | Pinned basedpyright `1.39.9`, gopls `v0.22.0`, typescript-language-server `5.3.0`, and rust-analyzer `2026-07-06` downloaded, verified/extracted, committed to a fresh cache, resolved from `launch.json`, and each stayed alive over stdio during a launch probe. |
| Python 3.11 interpreter + site-packages | **Pass** | Firn detected the fixture `.venv/bin/python`; a normally installed site-packages module resolved. `datetime.UTC` produced no compatibility diagnostic. Editable installs that rely on executable `.pth` import hooks are not a valid static-analysis fixture, so the final pass used a normal wheel install. |
| Python `src` layout | **Fail — product blocker** | The detector returned `extraPaths: ["src"]`; basedpyright requested `python`, `basedpyright.analysis`, and `basedpyright` configuration and received that value, but still published `Import "smoke_pkg" could not be resolved`. A smoke-only absolute value (`<projectRoot>/src`) immediately cleared the import error while retaining the deliberate type-error diagnostic. Production must resolve injected paths against the project root before returning LSP configuration. |
| Manual interpreter override | **Fail — product blocker** | Selecting the same valid `.venv` interpreter changed `ConfigSource` to `override`, but `PythonEnv` replaced the detected environment with an interpreter-only object. `VenvDir`, `ExtraPaths`, and `PythonVersion` were lost (`extraPaths=[]`), so override mode can regress the same imports it is intended to repair. Overlay the override path/source onto detected metadata instead of returning early with a partial environment. |
| Offline/retry plumbing | **Automated pass; native manual check pending** | Six focused Go tests passed for offline classification, retry root routing, and override plumbing; all 18 `LSPSetupCard` tests passed, including Retry invocation and error handling. A real native offline toggle/retry was not observed. |
| Native setup-card/lazy-family UI | **Not observed** | The isolated Firn process launched, but macOS withheld both the Accessibility tree and screen capture from the automation host. No visual claim is made. Rerun this portion after granting the host Accessibility and Screen Recording permissions, or perform it manually. |

Historical #112 follow-up checklist (now complete), in execution order:

1. Convert detector-generated relative extra paths to project-root-resolved absolute paths at the LSP configuration boundary; retain explicit project config semantics.
2. Make interpreter overrides enrich/overlay the detected environment so venv, `src`, and Python-version metadata survive.
3. Add regressions for absolute `workspace/configuration` values and override metadata retention, plus a real basedpyright integration smoke that proves site-packages, `src` imports, Python 3.11 stdlib, and a deliberate diagnostic together.
4. Rerun the full packaged native pass, including lazy one-family-at-a-time provisioning and an offline-to-Retry recovery in the same app session. Close #112 only when every row above passes.

#### 1. Prepare a clean launch environment

Build the current `develop` revision normally, then launch the packaged binary with a disposable home and a minimal tool shim. Building first avoids making the Go/npm build caches part of the smoke environment. The shim keeps the Go toolchain available for managed `gopls` installation while excluding user-installed `gopls`, `typescript-language-server`, `rust-analyzer`, and Python language servers from `PATH`.

```bash
wails3 task darwin:package ARCH=arm64
SMOKE_HOME="$(mktemp -d)"
SMOKE_BIN="$SMOKE_HOME/bin"
mkdir -p "$SMOKE_BIN"
ln -s "$(command -v go)" "$SMOKE_BIN/go"
env HOME="$SMOKE_HOME" \
  PATH="$SMOKE_BIN:/usr/bin:/bin:/usr/sbin:/sbin" \
  bin/Firn.app/Contents/MacOS/firn
```

The final path is the macOS build. Use `wails3 task linux:build` and `bin/firn` for Linux; on Windows, use `wails3 task windows:build` and launch `bin/firn.exe` under a disposable user profile with the equivalent restricted `PATH`. Before opening a file, confirm `$SMOKE_HOME/.firn/servers` is absent or empty. If a platform needs another runtime tool, add only that executable to `SMOKE_BIN`; do not add an entire directory containing language-server binaries.

#### 2. Use a four-workspace smoke repository

Prepare a disposable repository with:

- Python: `pyproject.toml`, Python 3.11+ `.venv`, `src/smoke_pkg/__init__.py`, and `src/main.py`; install one third-party package such as `structlog` into the venv.
- Go: `go.mod` and `main.go`.
- TypeScript: `package.json`, `tsconfig.json`, and `src/index.ts`.
- Rust: `Cargo.toml` and `src/main.rs`.

In `src/main.py`, import all three cases from #112:

```python
import structlog
from datetime import UTC
from smoke_pkg import VALUE
```

The file must be clean without `pyrightconfig.json` or Firn-specific configuration.

#### 3. Verify lazy managed provisioning

1. Open only the Python workspace and `src/main.py`.
2. Confirm the setup card reports provisioning without a raw error toast, then clears or reports ready.
3. Confirm only the Python family appears under `$SMOKE_HOME/.firn/servers`; Go, TypeScript, and Rust must not provision before their workspaces become active.
4. Open one file in each remaining workspace, one family at a time. Confirm each transitions through managed provisioning to ready and creates only its own pinned cache directory.
5. Confirm `command -v basedpyright-langserver`, `command -v gopls`, `command -v typescript-language-server`, and `command -v rust-analyzer` remain unchanged outside the smoke process. Firn must not mutate the global `PATH` or install into a global tool directory.

#### 4. Verify Python environment wiring

- `structlog` resolves from `.venv` site-packages.
- `smoke_pkg` resolves through the detected `src` layout.
- `datetime.UTC` resolves under the detected Python 3.11+ interpreter.
- Add a deliberate type error and confirm a diagnostic appears; remove it and confirm the diagnostic clears.
- If a project `pyrightconfig.json` or `[tool.pyright]` is added, confirm Firn honors it rather than overriding it.

#### 5. Verify actionable failure and retry

1. Use a second fresh smoke home, disconnect networking, and open a supported file that requires provisioning.
2. Confirm Firn remains usable and shows an actionable non-blocking Offline/Failed card with **Retry**, not a bare server-not-found error or blocking dialog.
3. Reconnect networking and click **Retry** without changing projects.
4. Confirm provisioning completes and language features become active.

#### 6. Verify interpreter override polish

- Exercise **Select interpreter** with a valid alternate Python interpreter.
- Confirm the setup UI identifies the manual override.
- Click **Reset to auto** and confirm Firn returns to the detected project interpreter.
- In a nested monorepo Python project, trigger **Retry** and confirm the server starts at the nested project root, not the repository root.

#### 7. Closure criteria (all satisfied; #112 closed)

The criteria used to close #112 were recorded in the final issue evidence:

- [x] Clean-cache managed provisioning succeeds without a system/project server.
- [x] Python third-party, first-party `src`, and Python-version imports resolve with zero Firn config.
- [x] Missing network/server produces a non-blocking actionable card and Retry recovers.
- [x] Provisioning is lazy by active workspace and writes only under the Firn-managed cache.
- [x] Python, Go, TypeScript, and Rust each reach a usable ready state.
- [x] Interpreter override, Reset to auto, and nested-project Retry behave correctly.
- [x] No raw setup error toast, global install, or global `PATH` mutation occurs.

One primary-platform manual pass is sufficient for closure when the cross-platform catalog/provisioner tests and release build matrix remain green. Repeat the smoke on another OS only if the primary pass exposes platform-specific behavior.

---

## Delivery History (Archived)

> The narrative below preserves implementation context from earlier roadmap snapshots. Its references to "open" or "remaining" work are historical; the authoritative backlog and priorities are in the section above.

Current status: **Milestone 7 (Git Integration) is complete and merged (PR #162, develop `eb43370`) — every planned milestone is now shipped.** Working-tree status in the file tree and status bar; a read-only side-by-side diff viewer with next/prev navigation, resizable columns, and a live editor-buffer diff; JetBrains-style commit panel with per-file include checkboxes, stage/commit/pull/push (Publish when there is no upstream), and workspace scoping via the ownership model; a portaled branch switcher shared between the header pill and the status bar; and gutter change bars with a peek popup showing a unified word-level inline diff and one-click revert-to-HEAD. The LSP hover was also reworked to highlight signatures with the file's real language parser (Go and all languages) and render doc links as clickable. **#163** hunk-level staging shipped (PR #173, hardened via review PR #174/#176) and **#167** intent-to-add (`git add -N`, track-without-staging on untracked rows so new files diff and hunk-stage) shipped via PR #177; on the LSP side **#151** Phase 3 managed provisioning for `gopls`, `tsserver`, and `rust-analyzer` shipped via PR #178 (Python landed in #150). **#165** go-llm library integration shipped, replacing the golem CLI shell-out with the embedded runtime. **#164** 3-way merge UI, **#169** editable diff, #152 (LSP provisioning polish), #149 (nested gitignore), #146 (run-identity Phase 2), #142 (workspace-colored tabs), and #168 (Structure view from document symbols) have all since shipped and closed. Open Git follow-ups: **#166** richer branch/VCS menu plus the #164 merge backlog (#219, #220, #221, #223, #240, #241). Other open follow-ups: #148/#196, both benchmark-gated.

Earlier: **Milestone 4 (Run Profiles) closed — #103 run execution identity merged via PR #144.** The overloaded `profileId` string (which carried saved-config, compound-aggregate, compound-step, process-key, and event-routing meanings) is replaced by a first-class `RunIdentity{runInstanceId, profileId, parentRunInstanceId?, stepIdx}` embedded in every run event. The executor keys processes/compounds by a per-`Executor` monotonic `runInstanceId` and tracks `activeByProfile` (retiring the old `processAliases`); the synthetic `compound:<base64>:<idx>` step keys and their reserved-namespace validation are deleted; the frontend stores route output by explicit fields with a `runInstanceId`-based stale-drop/rotate rule (no namespace parsing). Documented Stop/Restart/Status semantics: an idle/unknown id is an idempotent no-op, terminal status is retained only for top-level runs. Phase 1 only — **Phase 2** (single-profile output/tabs/history re-keyed to `runInstanceId`, per-run retained tabs, same-profile parallelism, persisted run history) is a separate follow-up ticket. With the #18/#71 UI epic and LANES (#107/#137) already shipped, **Milestone 4 is complete**.

Earlier: **Milestone 2 closed — #47 Terminal shell integration (OSC 133 error markers + command separators) shipped**: embedded zsh/bash wrapper scripts inject `precmd`/`preexec` hooks (fail-open to a plain shell), an xterm OSC 133 state machine renders red/neutral gutter markers + block separators, atomic wrapper writes for concurrent-creation safety, with PTY-gated emission tests. Also **Milestone 4 #18 Run Profiles UI complete — P4 create/edit form shipped via PR #132**, with a UI/UX polish follow-up (PR #133) and a store persist-failure rollback fix (PR #134). This closes the #18/#71 Run Profiles UI epic. The form is a panel-takeover create / edit / **customize** / delete surface for single profiles: a "Start from" detected-command picker, name + command, working directory (native folder picker, relativized to the repo root), inline `KEY=value` env rows with a duplicate-key guard, an env file, and round-tripped env variants. It is the first consumer of `SaveRunProfile` / `DeleteRunProfile` / `ValidateRunProfile`, which now **emit `runprofiles:changed` on success** so the list refreshes with backend-normalized fields (no optimistic store mutation). **Copy-on-write identity:** editing a detected profile reuses its id so the detected twin is suppressed via `combineUnitLocked` — no duplicate. PR #133 retuned the card color scheme to the workspace-accent palette (a deep-navy `--surface-base` card surface matching the bottom output panel, accent-tinted hover / selected / failed / running states, a filled Cmd+R-target dot + full-card highlight, click-anywhere-to-target) and fixed the header run/stop button rendering as a blank, off-center square (the icon components had no intrinsic size). PR #134 makes `Store.Save` / `Store.Delete` roll back their in-memory mutation when the disk write fails, so memory and disk can't diverge (the emit path made that observable). Remaining Run Profiles work: **#103** (compound execution identity hardening) — the LANES output work (#107 via PR #138, #137 via PR #139) is now shipped.

Earlier: **Milestone 4 #71 P2 closed — review follow-ups + recency sidecar shipped via PR #127** (on top of the P2 panel, PR #125). #127 closes the three open P2 review follow-ups: a nil-`executor` guard in `StartRunProfile` (mirrors `StopRunProfile`); **run recency split into the `.firn/run-recency.json` sidecar**, separate from `run-profiles.json` (now profile definitions + adoption only), so stamping a run writes the tiny sidecar *synchronously* and never rewrites profile definitions — fixing per-run write amplification at the root with no debounce timer (and therefore no orphaned-write race, no lost-on-SIGKILL window, and write errors surfaced to the caller); legacy v3 files that embedded recency migrate into the sidecar on load; and `Store.PruneState` drops stale recency-only `profileState` entries on load (saved+detected IDs valid) while preserving `adopted` entries through branch churn. Also a repo-hygiene commit: a `trimws` git clean filter + `.gitattributes` kills the perpetual trailing-whitespace churn Wails emits into `wailsjs/go/*.ts` on every build.

The **P2 panel (PR #125)** is a four-section working set (Working Set / Pinned / RECENT / Detected) driven by a pure `groupProfiles` selector, with per-workspace adoption persisted in `.firn/run-profiles.json` **v3** and run recency in the `.firn/run-recency.json` sidecar, a `RunProfilesSnapshot{profiles, profileState}` single hydration contract emitted on every `runprofiles:changed`, Workspace/Project views (reusing the tree-view toggle, single source of truth), view-scoped `● N running · M total` counters, and a 5-min-windowed workspace-accent "just-ran" highlight. New app bindings `AdoptRunProfile`/`UnadoptRunProfile`/`GetRunProfilesSnapshot`. Earlier: **Phase 1 (workspace-owned detection + identity) shipped via #123** — repo-scoped `ProjectRunProfileManager`, owning-workspace identity + workspace-scoped IDs, per-workspace store with v1→v2 migration, owner-routed save/pin/delete, plus detector hardening (language markers beat infra; infra split Docker/Terraform; dot-dirs skipped). Remaining Run Profiles UI: **P4** create/edit form (#18) — **P3** header `[▶ Profile ▾]` selector shipped via PR #129.

Earlier: **#112 Phase 1 (Python LSP environment auto-wiring) shipped via PR #121** — pyright now resolves imports/types in a standard `src`-layout uv/venv project with zero per-project config. New pure `internal/lsp/pythonenv` interpreter/venv detector; the client answers pyright's `workspace/configuration` pull (was replying `-32601` to all server requests — the root cause) and advertises the capability + `didChangeConfiguration`; a Manager-owned, dialect-agnostic `WorkspaceConfigProvider` forwards `pythonPath`/`venvPath`/`analysis.extraPaths`; raw server errors are replaced by a typed setup status + non-blocking `LSPSetupCard`. Earlier shipped: **editor theme system + diagnostic tooltip (#113/#114, PR #117)** with #119 picker focus polish, **terminal PTY-exhaustion actionable error (#116)**, **file-tree / tab-bar scrollbar fixes (#118)**. Milestone 3 (Workspace Management) complete; file-tree virtualization shipped (#37/#38, PR #111). The #17 Run Profiles Execution Engine epic (#59-64) is complete; remaining Run Profiles work is the UI layer. Lazy-loading (#37 Phase 2) deferred to its own spec.

1. **Git integration follow-ups (Milestone 7 shipped via PR #162)** — deepen the just-shipped feature. **#163** hunk-level staging (PR #173, hardened #174/#176) and **#167** intent-to-add (PR #177) shipped. **#165** replaced the golem CLI shell-out with the embedded go-llm library for the AI commit message. **#169** editable diff and **#164** 3-way merge UI have since shipped and closed. Next highest value: **#166** richer branch/VCS menu, then the #164 merge backlog (#219, #220, #221, #223, #240, #241).
2. **LSP managed provisioning follow-ups** (#112 Phase 2 shipped via PR #150) — **#151 Phase 3 provisioning for `gopls`, `tsserver`, and `rust-analyzer` shipped via PR #178**; **#152** polish also shipped and closed — `configSource "override"` emission for Reset-to-auto, `RetryProvision` re-keyed to the project root for nested monorepos, and musllinux node wheels.
3. **File-tree lazy-loading follow-ups** (#37 Phase 2 shipped via PR #147) — **#149** nested `.gitignore` handling shipped via PR #192; **#148:** lazy watcher reconcile remains, benchmark-gated.
4. **Run execution identity Phase 2** (#146; follow-up to #103) — re-key single-profile output/tabs/history by `runInstanceId`: per-run retained tabs, same-profile parallelism, persisted run history, and an internal execution-plan abstraction (`executionNode`) enabling retry/resume/parallel-group later. All five #103 acceptance criteria are already met by Phase 1; this is a capability upgrade, not a fix. Complete and closed: **Phase 2A** shipped via PR #224, **2B** same-profile parallelism via PR #232, **2C** persisted history via PR #233, and **2D** owned execution plans via PR #237. The two bugs 2D surfaced are fixed in PRs #245 (#235) and #238 (#236); #351, a 2B contract test whose fixed 3 s wall-clock bound on a real process stop flaked once on PR #347's CI, was fixed in PR #370.
5. **#142: Workspace-colored open-file tabs** — surfaced while reviewing #117: open editor tabs should always carry their owning workspace's accent (tab/font) regardless of the active workspace, so files are instantly attributable; future stretch is filtering open tabs to the active workspace. Bundle the **button-in-button DOM fix** in the editor tab bar (close `<button>` nested inside the tab `<button role="tab">` → React hydration warning) since it touches the same component.
6. **#143: File-level infra accent in the tree** — surfaced during #123 testing: infra files (`Dockerfile`, `docker-compose.y*ml`, `.dockerignore`, `*.tf`/`*.tfvars`) should render with the Docker (purple) / Terraform (amber) accent even when shown inside another workspace's tree, so deployment/infra files are spottable regardless of the active workspace. File-level decoration layered on the existing per-workspace tinting.

---

## Milestone 1: Core File Operations (COMPLETE)

### #3: File System - Read Directory Tree ✅
`ReadDirectory(path string)` returns nested file/folder structure with .gitignore support, file metadata, graceful error handling.

### #4: File System - Read File Contents ✅
`ReadFile(path string)` with UTF-8/UTF-16/Latin-1 encoding detection, binary file handling, metadata.

### #5: File System - Write File Contents ✅
`WriteFile(path, content)` with encoding preservation, backup creation, error handling.

### #6: File System - Watch for Changes ✅
OS-native file watcher with 100ms debounce, create/modify/delete/rename events.

### #7: File Explorer - Display Directory Tree ✅
Tree UI with expand/collapse, file type icons, loading states, click-to-open.

### #8: Editor - Open Files from Explorer ✅
Double-click opens in CodeMirror, tab created, language detection from extension.

### #9: Editor - Autosave (JetBrains-style) ✅
Debounced autosave after ~1.5s idle, save on focus loss, Cmd+S support, error toast on failure.

---

## Milestone 2: Terminal Integration (COMPLETE)

### #10: Terminal - PTY Backend ✅
- [x] Create PTY session with shell (bash/zsh)
- [x] Bidirectional communication (stdin/stdout)
- [x] Handle terminal resize (SIGWINCH)
- [x] Support ANSI escape codes
- [x] Clean session termination

### #11: Terminal - xterm.js Integration ✅
- [x] Install and configure xterm.js
- [x] Connect to backend PTY via Wails bindings
- [x] Render terminal output with ANSI colors
- [x] Send keyboard input to backend
- [x] Handle resize events, match Firn Glacier theme

### #12: Terminal - Multiple Sessions & Unified Tab Bar ✅
- [x] Unified single-row tab bar (Output/Problems/Terminal + session tabs)
- [x] Create/switch/close terminal session tabs
- [x] Rename terminal tabs (double-click or right-click context menu)
- [x] Drag-and-drop tab reorder
- [x] Right-click context menu (Rename, Close Terminal)
- [x] Fixed orange accent for bottom panel (`data-accent="orange"`)
- [x] xterm.js theme: near-black bg, warm foreground, orange cursor
- [x] Kill process on tab close (graceful SIGHUP via PTY close + SIGKILL fallback)

### #47: Terminal - Shell Integration (Error Markers & Command Separators) ✅
- [x] OSC 133 shell integration injected via embedded, versioned zsh/bash wrapper scripts (zsh `ZDOTDIR`, bash `--rcfile`), chaining the user's real rc; fail-open to a plain shell on any setup failure
- [x] `precmd`/`preexec` hooks emit `133;A|C|D;<exit>`; zsh hooks prepended (capture `$?` before prompt tooling), bash is DEBUG-trap-safe and preserves exit status
- [x] Red gutter marker on failed commands, neutral on success, via xterm `registerMarker`/`registerDecoration` driven by an OSC 133 state machine (executed-gate, decorate-once, marker pruning on scrollback dispose)
- [x] Faint command separators between blocks; zsh + bash only, unsupported shells silently plain
- [x] Atomic wrapper-file writes (temp+rename) for concurrent-creation safety; PTY-gated emission test + pure-logic unit tests

---

## Milestone 3: Workspace Management

### #13: Workspace - Open Folder Dialog ✅
- [x] Menu item and keyboard shortcut (Cmd+O)
- [x] Native folder picker dialog
- [x] Load selected folder into file explorer
- [x] Update window title with folder name

### #14: Workspace - Persistence ✅
- [x] Save/restore open files, cursor positions, scroll state
- [x] Save panel sizes and layout
- [x] Save active workspace/folder
- [x] Store in `~/.firn/workspaces/`

### #15: Workspace - Recent Projects ✅
- [x] Store recent opened folders
- [x] Display in workspace menu
- [x] Click to reopen project

### #53: Workspace - Identity & Accent System (COMPLETE)
Defines workspace identity: type, accent color, and how workspaces are configured within a repo.
- [x] Workspace configuration schema (name, root dir, type, accent color)
- [ ] Store workspace definitions in `.firn/workspaces.json` (deferred — detection is read-only/in-memory; see design spec §1)
- [x] Auto-detect workspace type from content (package.json → Frontend, go.mod → Go, etc.)
- [x] CSS accent system wired to active workspace (`.ide--accent-blue`, `.ide--accent-green`, etc.)
- [x] Workspace selector dropdown in header (with accent dot per workspace)
- [x] `⌘⇧.` keyboard shortcut for quick workspace switching

> **Design spec ref:** Sections 2 (Accent Colors), 4 (Workspace Model & Multi-Workspace Editing)

### #54: Workspace - File Tree Views (NEW)
Project View (unified) vs Workspace View (focused) with color-coded regions.
- [x] Segmented PROJECT / WORKSPACE toggle at top of file tree panel
- [x] Project View: full repo tree with color-coded workspace regions (~6% accent tint)
- [x] Workspace View: scoped tree with workspace tabs for switching
- [x] File type association for tinting (e.g., `docker-compose.yml` gets Infrastructure tint at root)

> **Bridge note:** Run Profiles grouping/filtering by view intentionally deferred to #71/#18; the Run Profiles panel behavior is unchanged across tree views.

> **Design spec ref:** Section 4 (File Tree Views)

---

## Milestone 4: Run Profiles

### #16: Run Profiles - Configuration Schema ✅
- [x] JSON schema (name, command, cwd, env, envFile, envVariants, tags, steps)
- [x] Auto-detect from package.json, go.mod, Makefile, pyproject.toml, docker-compose
- [x] Validate profile configuration
- [x] Persistent storage in `.firn/run-profiles.json`
- [x] Reactive re-detection on config file changes via file watcher
- [x] Pin detected profiles to saved profiles
- [x] Backend: 7 Wails bindings (Load/GetAll/Save/Delete/Pin/Validate/Detect)
- [x] Frontend: Zustand store slice, useRunProfiles hook, basic sidebar panel

### #17: Run Profiles - Execution Engine [Epic] ✅
Sub-issues:
- [x] #59: Core Process Runner — `os/exec` implementation, env/cwd/envFile, start/stop bindings
- [x] #60: Output Streaming — pipe stdout/stderr, Wails events, output panel
- [x] #61: Process Lifecycle UI — play/stop/restart controls, state indicators
- [x] #62: Clickable Error Links — `file:line:col` parsing, stable run-time working-dir resolution, jump-to-error
- [x] #63: Compound Profile Execution — sequential steps, stop-on-failure
- [x] #64: Environment Variants — env file swapping by active variant

### #18 / #71 Phase 1: Workspace-Owned Detection & Identity ✅ (PR #123)
Backend prerequisite for the Run Profiles UI — profiles now carry an owning workspace.
- [x] Repo-scoped `ProjectRunProfileManager`: eager multi-root detection across all workspaces → one combined list
- [x] `WorkspaceID`/`WorkspaceName`/`WorkspaceRelDir` on RunProfile; workspace-scoped deterministic detected IDs (no cross-workspace collisions; unpin invariant preserved)
- [x] Per-workspace `.firn/run-profiles.json` with v1→v2 migration (ownership stamp, ID scope, intra-file compound-step rewrite, repo-root-relative `workingDir` rebase)
- [x] Owner-routed save/pin/delete/variant; explicit owner preserved (`project` vs `root:go`); cross-workspace duplicate IDs rejected
- [x] Load resilience: atomic build-then-swap, degrade-on-corrupt-store, non-fatal migration persist, surfaced warnings
- [x] Workspace detector fixes: language markers beat infra; infra split → Docker (purple) / Terraform (amber); dot-directories skipped (no phantom `.worktrees` workspaces); duplicate workspace names disambiguated; file-explorer tree hides dot-folders (dot-files stay)

### #71: Run Profiles - Activated State, Section Reorganization, and Selection Persistence (P2) ✅ CLOSED (PR #125 panel + PR #127 follow-ups)
- [x] Activated profile working set (adopt/unadopt; persisted per workspace)
- [x] Reorganize sections into Working Set / Pinned / RECENT / Detected (four-section cascade via pure `groupProfiles`)
- [x] RECENT section: a just-run profile floats above Detected unless already saved/pinned
- [x] Persist activation in `.firn/run-profiles.json` v3 (definitions + adoption) and run recency in the `.firn/run-recency.json` sidecar (split in #127), both atomic temp+rename writes
- [x] Header counter with running/total counts (view-scoped)
- [x] Workspace/Project view filter & grouping (reuses tree-view toggle, single source of truth)
- [x] Workspace-accent just-ran highlight (5-min window) to distinguish the just-ran profile
- [x] **P2 review follow-ups (PR #127):** nil-`executor` guard in `StartRunProfile`; recency moved to a synchronous sidecar (no per-run profiles-file rewrite, no debounce timer); legacy-recency migration on load; `Store.PruneState` drops stale recency-only state on load while preserving adopted entries

### #18: Run Profiles - UI Integration
- [x] Profile selector dropdown in header toolbar (`[▶ Profile ▾]`) + Cmd+R run target (PR #129)
- [x] Play/stop/restart controls in run profile cards
- [x] Running status indicators and status badges
- [x] Output panel with streaming logs
- [x] Clickable file:line:col output links with historical working-dir stability
- [x] Compound execution view with stage indicators
- [x] Environment variant selector (`[env: dev ▾]`)
- [x] Edit profile form — create/edit/customize/delete single profiles (PR #132); card/form UI polish (PR #133); `Store.Save`/`Delete` persist-failure rollback (PR #134)
- [x] Profiles grouped by workspace with accent colors (Project View, PR #125)
- [x] Status bar / output focus integration for running profiles

> **Design spec ref:** Section 5 (Run Profiles UI)

### #107: Run Profiles - LANES Output View Polish
UI-only follow-up on the run-output LANES tab.
- [x] Resizable stdout/stderr columns (PR #138)
- [x] STDERR header glyph color (PR #138)
- [x] Sticky header bleed-through and independent lane scrolling (PR #138, refined by #137/PR #139)

### Run-output preview (shipped, PR #106)
- [x] Scrollable in-card output preview (`overflow-y: auto`, taller `max-height`)
- [x] Click/keyboard-activatable preview opens the full virtualized Output tab; selection-safe click

---

## Milestone 5: Language Server Protocol (COMPLETE)

### #74: LSP - Language Intelligence [Epic] ✅
Epic for Firn's production LSP foundation and TypeScript vertical slice.
- [x] Backend LSP foundation
- [x] Frontend document sync
- [x] Diagnostics UX and Problems panel
- [x] Completion, hover, and definition UX
- [x] TypeScript project-root detection completion (#20)
- [x] Go/Python project-root detection completion (#75/#76 via PR #96)

### #19: LSP - Client Foundation ✅
- [x] JSON-RPC 2.0 message handling
- [x] Initialize/shutdown lifecycle
- [x] `textDocument/didOpen`, `didChange`, `didSave`, `didClose`
- [x] stdio transport
- [x] Capability negotiation and storage
- [x] Path/URI normalization for macOS, Linux, and Windows
- [x] Crash detection and safe restart behavior
- [x] Graceful teardown on last document close and app shutdown
- [x] Request timeout/cancellation plumbing
- [x] Backend diagnostics, status, and error events

### #73: LSP - Frontend Document Sync ✅
- [x] Send `didOpen` for newly opened/restored editor files
- [x] Maintain per-file document versions
- [x] Debounced `didChange` without dropping latest state
- [x] Send `didSave` after successful save
- [x] Send `didClose` on tab close and workspace switch
- [x] Reconnect handling after language-server crash recovery
- [x] Surface backend LSP status/errors through frontend events

### #20: LSP - TypeScript Integration ✅
- [x] PR #95 merged into `develop` with per-package TypeScript project-root detection and nested-root reconnect handling
- [x] Auto-detect TypeScript/JavaScript projects by nearest `tsconfig.json`, `jsconfig.json`, or `package.json` (bounded by active workspace)
- [x] Resolve `typescript-language-server` from project-local install first, then PATH
- [x] Launch `typescript-language-server --stdio`
- [x] Start/stop the server based on open TS/JS documents (per detected project root, so monorepo packages get separate servers)
- [x] Route diagnostics, hover, definition, and completion requests through the shared client
- [x] Surface actionable errors when server startup fails

### #21: LSP - Diagnostics UX & Problems Panel ✅
- [x] Convert LSP diagnostics into CodeMirror lint diagnostics
- [x] Editor underlines and lint gutter markers
- [x] Problems tab grouped by file
- [x] Click diagnostics to open and position the editor
- [x] Status bar counts derived from `lspStore`
- [x] Clear stale diagnostics on workspace switch

### #22: LSP - Completion, Hover & Definition UX ✅
- [x] CodeMirror completion source backed by LSP completion requests
- [x] Trigger-character support and non-blocking request behavior
- [x] Completion details, documentation, and snippets
- [x] Hover tooltips backed by LSP hover responses
- [x] F12 and Cmd/Ctrl-click go-to-definition
- [x] Cross-file definition navigation through the existing editor open flow

### #75: LSP - Go Integration ✅
- [x] Auto-detect Go workspaces by nearest `go.mod`
- [x] Resolve and launch `gopls` through the shared LSP client
- [x] Use shared diagnostics, hover, definition, and completion plumbing
- [x] Handle multi-module edge cases explicitly through nearest-module root routing

### #76: LSP - Python Integration ✅
- [x] Auto-detect Python projects by nearest `pyproject.toml`, `requirements.txt`, or `setup.py`
- [x] Resolve `pyright-langserver` from active virtual environment before PATH
- [x] Resolve and launch `pyright-langserver --stdio` through the shared LSP client
- [x] Use shared diagnostics, hover, definition, and completion plumbing

---

## Milestone 6: Search (COMPLETE)

### #23: Search - ripgrep Integration ✅
- [x] Call `rg` with structured arguments
- [x] Parse JSON results and respect ignore files
- [x] Support regex, case sensitivity, and whole word
- [x] Typed statuses for no matches, missing tool, invalid regex, canceled, and failed

### #24: Search - UI Panel ✅
- [x] Search input with regex, case, and whole-word toggles
- [x] Results grouped by file with context and highlights
- [x] Cmd+Shift+F opens workspace search
- [x] Click result to open the file at the match location
- [x] Keyboard navigation and robust loading/error states

### #25: Search - Find in File ✅
- [x] Cmd+F opens CodeMirror's in-file search panel
- [x] Highlight all matches and navigate between them
- [x] Replace and Replace All through CodeMirror search
- [x] Regex support

---

## Milestone 7: Git Integration (COMPLETE — PR #162)

### #26: Git - Status Display ✅
- [x] Show current branch in status bar (and an always-visible header pill)
- [x] Color-code modified/added/deleted/untracked files in explorer (`--git-*` tokens)
- [x] Refresh on file system changes

### #27: Git - Basic Operations ✅
- [x] Stage/unstage files (per-file and section select-all), commit with message
- [x] Pull/push, Publish for no-upstream, branch switching (portaled switcher)
- [x] Diff viewer (read-only side-by-side, next/prev nav, live editor-buffer diff)
- [x] Gutter change bars with peek popup: word-level inline diff + revert-to-HEAD
- [x] Actionable messaging for a `core.bare=true` repo (not "not a git repository")
- [x] Hunk-level staging in the diff viewer (#163, PR #173; hardened PR #174/#176)
- [x] Intent-to-add (`git add -N`) track-without-staging for new files (#167, PR #177)

### #164: Git - Conflict Resolution (COMPLETE — phases 0-4 shipped, issue closed)
- [x] **Phase 0 (PR #208)** — backend conflict snapshots: per-region Base/Current/Incoming data sourced from the real merge state.
- [x] **Phase 1 (PR #209)** — guarded merge-session store with close-without-write, stale-session, durable-write-before-stage, and zero-unresolved guards.
- [x] **Phase 2 (PR #213)** — CodeMirror Result-spine merge editor with Current / Incoming / Both / Manual decisions, conflict rail, keyboard navigation, undo-safe region mapping, and accessible side labels.
- [x] **Phase 3 (PR #239)** — confidence layer: exact targeted reopen (re-inserts the original marker bytes captured at session build; the header offers a jump back rather than moving the viewport), hover/focus preview of the exact resulting lines, word-level marks between the sides, provenance stripes on resolved lines, the common ancestor per region or as a lazy stage-`:1` strip, line numbers with per-card line ranges, and polite live-region announcements.
- [x] **Phase 4 (PR #244)** — multi-file flow and external-change hardening. Queue auto-advance is on: `MergeFinalizeOptions` and its suppression branch are gone, the panel queue rotates at open so resolving from the middle walks the rest in panel order, and the gap between a finalized session and the next is marked pending so the shell treats it as a hand-off rather than a close. Every mutation carries the `SourceVersion` the caller reviewed and re-derives it in the same call, returning `Applied=false` rather than touching the worktree when it moved. Reconciliation is one atomic whole-session swap — never a regions-only refetch onto stale content — driven by the watcher and by accepted git-status snapshots. External changes raise a scoped notice: worktree-only offers Reload or Keep working, while moved heads or stages are Reload-only, and overwriting a working-tree change is a separate destructive step behind a modal.

Three design notes from Phase 3, preserved through Phase 4 and worth keeping for the follow-up backlog: store-level merge guards pair the workspace `epoch` with per-open `requestRevision`, while the component-local base-strip swap uses `requestRevision` as its prop identity; preview is deliberately DOM-only rather than a `StateEffect`, because any dispatch rebuilds the card and destroys keyboard focus; and the decorations builder declares `['doc', field]` explicitly so a future field memoization cannot silently stale the provenance stripes.

Merge follow-ups surfaced by the Phase 2 MVP: #219 key-hold preview, #220 auto-merged region hints, #221 multi-file conflict rail, #223 bulk take-Current/Incoming — all open. #222 per-side newline metadata is closed (PR #246).

Further follow-ups surfaced by Phase 3: #240 pre-stage LSP diagnostics check (run once the buffer is marker-free, answering "does my resolution compile?" before staging), #241 base-relative word marks (diff each side against base when git recorded one, showing what each side *changed* rather than how they differ), #242 collapse conflicted-file diagnostics in the Problems panel, closed via PR #252 with the status-bar summary aligned in PR #255.

Other follow-ups: #165 go-llm library shipped; #166 branch menu remains open. #169 editable diff shipped via PR #181.

---

## UI/UX Polish (COMPLETE)

### #35: Panel Resize & Collapse System ✅
Drag-to-resize handles between all panel junctions, collapse/expand chevrons, CSS variable-driven sizing, min-size constraints.

### #36: Icon System & Dark Background Fixes ✅
currentColor SVGs, sidebar active indicators, devicons light fills for dark backgrounds, binary file type icons.

---

## Performance

### #37: File Tree Virtualization & Lazy Loading ✅
- [x] **Virtualization + memoization — shipped (PR #111).** Pure `flattenVisibleTree` lowers the expanded tree into a flat `FlatRow[]` (precomputed region accent + aria level/setsize/posinset); `@tanstack/react-virtual` mounts only the visible window; `TreeRow` is `React.memo` over primitive props. The region resolver runs once per visible row instead of per node per render. Off-screen rows do not mount (5k-node tree → bounded window, asserted by a regression test). WAI-ARIA single-tab-stop keyboard nav via `aria-activedescendant`. Selected/active rows inherit their region/workspace accent (consistent Project + Workspace views).
- [x] **Lazy loading — Phase 2 shipped (PR #147).** Directory reads occur on expansion with surgical reconcile rather than full-tree reloads; watcher-registration laziness remains benchmark-gated in #148.

### #38: TreeNode Memoization ✅
Shipped in PR #111 (closed). Flattening lowers `expandedPaths` (a fresh `Set` each update) and the region resolver (a closure) into per-row primitives, so `React.memo` on the row actually holds; toggling/selecting re-renders only changed rows.

### #39: Dynamic CodeMirror Language Loading ✅ CLOSED
Shipped via PR #200. CodeMirror languages load per filename with stale-result guards and a manifest regression gate; initial static JavaScript fell from 541,248 to 399,225 gzip bytes (26.24%).

---

## Editor & LSP Developer Experience (NEW)

Surfaced while testing a Python workspace (`quantum_trader`) during the file-tree work (#111).

### #112: LSP - auto-provision language servers + wire project environment (COMPLETE; CLOSED)
Zero-config language support, in two layers. Provisioning implementation and review follow-ups are shipped, the 2026-07-12 packaged native closure gate passed, final fixes merged in PR #183, and #112 is closed as completed. See the [recorded smoke evidence and closure gate](#112-manual-smoke-pass-and-closure-gate).

**Phase 1 — project environment auto-wiring: SHIPPED via PR #121.** Pyright now resolves third-party (venv site-packages), first-party (`src` via `extraPaths`), and version-gated stdlib (`datetime.UTC`) imports in a standard `src`-layout uv/venv project with no per-project Firn config. New pure (no command execution) `internal/lsp/pythonenv` detector (interpreter precedence: in-root `VIRTUAL_ENV` → `.venv` → `venv` → pyenv stat-check → system; out-of-root `VIRTUAL_ENV` ignored). The client gained a server→client request handler that answers pyright's `workspace/configuration` pull (root cause: it was replying `-32601` to **all** server requests), advertises the `workspace.configuration` capability, and sends `didChangeConfiguration`. A Manager-owned, language-generic `WorkspaceConfigProvider` (dialect-agnostic across `python`/`pyright`/`basedpyright`, object + leaf sections) forwards `pythonPath`/`venvPath`/`analysis.extraPaths`. Raw server error strings replaced by typed `ServerStatus` setup fields (`setupState`: ready|missing_server|missing_interpreter|misconfigured_env|config_degraded|retryable, + action/detailCode) rendered as a non-blocking `LSPSetupCard` above the editor; `useLSPEvents` suppresses the raw Toast when typed status is present.

**Phase 2 — managed Python server provisioning: SHIPPED via PR #150.** Missing Python servers provision a pinned `basedpyright` toolchain under `~/.firn/servers`, with checksum verification, atomic installation, command-backed uv/poetry interpreter discovery, a Doctor-backed interpreter picker, and actionable offline/retry states. Provisioning is lazy to the active workspace and never mutates global PATH or project dependencies.

**Phase 3 — managed Go/TypeScript/Rust provisioning: SHIPPED via #151 / PR #178.** The family-generic provisioner now covers `gopls`, `typescript-language-server`, and `rust-analyzer` with pinned artifacts/toolchain installs, shared cache resolution, and family-aware failure guidance.

**Review polish: SHIPPED via #152; final override fixes merged in PR #183.** Manual interpreter overrides surface so **Reset to auto** is reachable; Retry preserves the nested project root; musllinux Node wheels cover Alpine's manual fallback. Override handling preserves rooted `extraPaths`, Python-version metadata, and confidence while dropping stale venv identity and superseded missing-interpreter diagnostics when necessary; reset returns to ordinary detection. Real basedpyright 1.39.9 retained only the deliberate diagnostic before and after override.

### #113: Editor - diagnostic hover tooltip has no background ✅
Shipped: the lint tooltip content (`.cm-tooltip-lint`, which renders inside the intentionally-transparent `.cm-tooltip-hover` container) now gets an opaque surface — background, border, padding, shadow, z-index — with per-severity (error/warning/info/hint) left-accent borders, all from the shared chrome design tokens.

### #114: Editor - syntax highlighting color enhancements ✅
Shipped as a **selectable syntax theme system**: `theme.ts` refactored into a pure palette registry (`palettes.ts`) + builders (`buildHighlightStyle` / `buildChrome` / `buildTheme`); 7 themes (Firn Glacier refined, Solar Flare, Tropic Coral Reef, Nebula Jewel, Ember Bifrost, Aurora Bloom, and the default Abyssal Current with its own deeper canvas), live-swapped via the editor `themeCompartment`, chosen from a StatusBar picker, and persisted globally in `localStorage`. Follow-up: per-workspace theme override (Go workspace field + regenerated bindings) and an optional darker-canvas toggle for the other themes.

---

## Workspace & Search UX (COMPLETE)

### #202: Hybrid Workspace Tree Rails ✅ CLOSED
Shipped via PR #211. Workspace view renders two distinct rails — active scope and per-file ownership — without changing Project view or introducing a third visual channel.

### #207: Search Result Hierarchy ✅ CLOSED
Shipped via PR #214. Result rows are anchored on the match itself, with file and directory hierarchy that stays legible when the panel is narrow.

### #215: Dimmed Syntax-Token Highlighting ✅ CLOSED
Shipped via PR #217. Match context carries real language tokens rendered at reduced emphasis, so the match remains the brightest element in the row. Lezer parses each context line standalone; token offsets merge through a single cursor pass that reconciles byte and UTF-16 indexing, and a WCAG guard keeps the dimmed palette above contrast minimums.

---

## Toolchain (COMPLETE)

### #225: Upgrade Firn from Go 1.23 to Go 1.25 ✅ SHIPPED
Shipped via PR #228 as the toolchain prerequisite for the embedded Golem consumers (#165, #226), which depend on a `go-llm` runtime that requires Go 1.25.
- [x] `go.mod` declares `go 1.25`
- [x] Every Build, Test, Lint, and Release job resolves its Go version from `go-version-file: 'go.mod'` instead of a repeated literal, so future upgrades change one line
- [x] `README.md`, `CLAUDE.md`, and this roadmap state Go 1.25+
- [x] Historical changelog entries left unchanged
- [x] Verified with `go build`, `go vet`, `go test ./...`, `golangci-lint run ./...` (pinned v2.11.4, built with go1.26.1), and the frontend suite/build/lint/format gates
- [x] No generated Wails binding changes

Out of scope: adopting `go-llm` itself (#165/#226) and unrelated dependency bumps.

---

## Dependency Upgrades (COMPLETE)

### #40: Upgrade TypeScript, Vite & Test Tooling ✅
TypeScript 5.7+, Vite 6.x, @swc/jest, path aliases, optimizeDeps.

---

## Code Quality

### #41: Split Zustand Store into Domain Slices
Re-scope against the current architecture: Git, LSP, search, commands, and merge sessions already have dedicated seams. Do not schedule a standalone decomposition. Preserve the existing selector/action API and extract only the run domain if #146 proves that a focused extraction materially reduces its implementation.

### #42: Fix Hardcoded macOS Paths ✅ CLOSED
Closed as completed on 2026-07-11. Production paths use `os.UserHomeDir`, `filepath`, platform-specific implementations, and cross-platform release builds rather than hard-coded macOS locations.

---

## Accessibility

### #43: Accessibility Improvements (WCAG AA) ✅ CLOSED
Shipped via PR #201. Bypass navigation, contrast corrections, APG keyboard/focus behavior, terminal focus restoration, ID-reference semantics, numeric WCAG guards, and interaction regressions are covered. A human VoiceOver/NVDA and 200% visual pass remains prudent release validation, not open implementation scope.

---

## Future Features

### #44: Command Palette ✅ IMPLEMENTED (PR #206; CLOSED)
Cmd/Ctrl+Shift+P opens a native-dialog palette backed by the shared late-bound command registry, deterministic fuzzy matching, keyboard navigation, and shortcut display. The implementation is merged and the issue is closed.

### #45: Context Menus
Right-click menus for file explorer (new/rename/delete/copy path) and editor tabs (close/close others).

### #46: Breadcrumb Navigation
Clickable file path breadcrumbs above editor with sibling dropdown navigation.

### #226: Golem - Read-Only Workspace Chat Panel — SHIPPED
Shipped via PR #262 (squashed to develop `e56b28e`). The first AI surface: a consent-gated, read-only chat panel scoped to the active workspace, on the embedded `go-llm` runtime from #165. Assistant replies settle to sanitized Markdown once their run finishes, tool activity groups into expandable operation detail, and a per-run 128 KiB assistant-output cap stops a runaway model — the run fails rather than truncating, because Golem skips its thread save on a sink error and a manufactured success would persist a suffix the user never saw.

Follow-ups: #263 settings UI, #264 durable multi-conversation, #265 token/context usage (blocked on go-llm usage emission).

### Golem AI — SHIPPED (v0.12.0, v0.13.0)

The assistant is no longer a future feature. #226 shipped the read-only chat
panel on the embedded `go-llm` runtime, #165 moved commit messages onto it,
#263 added the configuration workspace (Phase 1 and slices A and B, PRs
#269/#270/#272), #285 added phase routing and destination admission, and
#271 moved the chat into a center island that optionally undocks into a
second native window. v0.13.0 added #263's
named profiles with the narrow-pane redesign (Slice C, PR #333), the route
editor's exposure chips and model cards (PR #343), the staged-changes bar's
amber-italic deltas (PR #347), the routing row's role line (PR #354) and
screen-reader text separators (PR #357).

Remaining: #263's add-use-case control, role picker (#353), profile Export
and Delete (gated on go-llm#537/#536) and Slice D inventory-backed picker,
#264 durable multi-conversation, #265 token and context usage (blocked on
`go-llm` emitting usage), and #261 guarded preview-and-apply.

### gRPC Service Integration (v2.0+)
Service Adapter Pattern for connecting to external backends.

---

## Bug Fixes

### #33: Window Dragging Not Working ✅ CLOSED
Fixed via Wails macOS titlebar configuration and `--wails-draggable: drag` on the header.

### #34: Add Button Type Attributes ✅ CLOSED
Closed via PR #190 on 2026-07-13. All production buttons declare explicit literal `type` attributes, and a TypeScript AST regression test enforces valid literal values while guarding against a vacuous directory scan.

### Editor navigation scroll ✅ FIXED (PRs #216, #218)
Navigating to a line failed to scroll in two distinct cases: a file opened fresh by the navigation itself, and an already-open tab sitting in the background. Both now scroll the target line into view.

### Run-profile card action row clipped ✅ FIXED (PR #227)
The adopt button was clipped at narrow card widths; the action row now wraps.

---

## Infrastructure (COMPLETE)

### #28: Testing - Setup Jest + React Testing Library ✅
### #29: Testing - Setup Go Tests ✅
### #30: CI/CD - GitHub Actions ✅
### #31: Code Quality - ESLint + Prettier ✅
### #32: Documentation - Architecture Guide ✅
