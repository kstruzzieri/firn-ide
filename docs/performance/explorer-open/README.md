# Explorer reads on project open

[Issue #417](https://github.com/kstruzzieri/firn-ide/issues/417) · Firn `8855bd03fa4fab837663bbd69f735e229ba07a7a` · macOS arm64

**Keep the current scheduling.** With 36 directories expanded, CodeMirror was ready for editing a median **632 ms after process launch**. Explorer finished reconciling at a median **717 ms**. All nine launches reached both milestones in under 746 ms, below the [2–4 second total startup budget](../../../CLAUDE.md#performance-budgets) on this machine.

Each cold open read the root twice. Treat [#416](https://github.com/kstruzzieri/firn-ide/issues/416) as a separate consistency and maintenance decision. On the 36-directory fixture the two requests overlapped for a median of 56 ms (55–61 ms), and both were still pending at editor readiness. Removing one would save a call and a 51-entry response on this checkout. These samples cannot establish a wall-time saving. The timings give little reason to cap concurrency or delay nested reads. Revisit with slower storage, a wider tree or evidence of input stalls.

## Native measurements

Nine pairs per fixture. Times are medians in milliseconds with observed ranges. The first three timing columns start at the call to `openWorkspaceByPath`. The last two include app startup. Totals are computed per sample before taking medians.

| Fixture and open | Shallow reads |    Restore |  Editor ready | Tree reconciled | Launch to editor | Launch to tree |
| ---------------- | ------------: | ---------: | ------------: | --------------: | ---------------: | -------------: |
| Tiny, cold       |             4 | 25 (19–30) |    54 (48–58) |      70 (62–72) |    627 (600–960) |  641 (614–971) |
| Tiny, warm       |             3 |          — | already ready |        4 (3–11) |                — |              — |
| Firn 2, cold     |             4 | 30 (24–35) |    66 (60–71) |      85 (80–87) |    643 (611–646) |  658 (622–665) |
| Firn 2, warm     |             3 |          — | already ready |        7 (6–15) |                — |              — |
| Firn 36, cold    |            46 | 33 (27–42) |    76 (69–84) |   162 (150–176) |    632 (613–655) |  717 (696–745) |
| Firn 36, warm    |            45 |          — | already ready |      57 (50–74) |                — |              — |

On the same checkout, expanding 36 directories instead of two added 42 reads. The medians increased by 3 ms through restore, 10 ms through editor readiness and 77 ms through reconciliation. The median gap between editor readiness and final reconciliation was 86 ms on Firn 36. The launch-to-open medians varied by 15 ms between the two cases, enough to reverse the order of the launch-to-editor medians.

### Where the reads went

- Every cold open issued one root call from [useDirectoryTree](../../../frontend/src/components/FileExplorer/useDirectoryTree.ts) and one from the forced [ensurePathLoaded](../../../frontend/src/hooks/useEnsurePathLoaded.ts) walk. In **all 27 cold opens**, both calls were pending at restore completion and still pending at editor readiness. Restore applied every saved snapshot. The loader issued no additional on-demand reads.
- [useWorkspacePersistence](../../../frontend/src/hooks/useWorkspacePersistence.ts) starts that walk without awaiting it. [Same-path reopen](../../../frontend/src/utils/workspace.ts) only starts the walk. The editor was already editable and no restore ran on any warm open. Both controls had one forced read at each depth 0, 1 and 2. Only cold opens duplicated depth 0.
- Firn 36 had **45 forced reads** per walk, comprising one root, 36 expanded directories and eight distinct collapsed ancestors. The forced reads returned 824 entries. The extra cold root raised the total to 875. The following counts were identical across runs. A level's span runs from the first forced request to the last reply at that depth. Calls within a level overlap. Spans exclude gaps between levels and work after replies.

| Depth | Forced reads | Entries | Cold median span (ms) | Warm median span (ms) |
| ----: | -----------: | ------: | --------------------: | --------------------: |
|     0 |            1 |      51 |                    59 |                     2 |
|     1 |            4 |      45 |                     6 |                     4 |
|     2 |           13 |     323 |                    22 |                    14 |
|     3 |           11 |     196 |                    16 |                    10 |
|     4 |           12 |     152 |                    16 |                    12 |
|     5 |            3 |      47 |                     5 |                     4 |
|     6 |            1 |      10 |                     1 |                     1 |

The [Go reader](../../../internal/filesystem/reader.go) consults tracked-ignore state, loads ignore rules along the path, lists the directory, filters entries, stats retained entries and sorts them. Measured calls include native IPC, decoding and time waiting for the JS thread. They do not isolate filesystem time or count syscalls.

[PR #415](https://github.com/kstruzzieri/firn-ide/pull/415) introduced the disk reconciliation that keeps saved listings fresh. [PR #837](https://github.com/kstruzzieri/firn-ide/pull/837) keeps an older root failure from interrupting that walk after a fresh merge. The study leaves both readers, ticket ordering, current-failure handling and UI waits intact. These were successful opens. Failure ordering and Go to File are covered separately by the existing regression tests.

## Reproduce

Start at the root of a checkout containing this study on macOS with the normal Firn build tools, Python 3.9 or later, RTK and a desktop session. The runner lives in this checkout. Run it from a scratch clone at the measured revision so the study files themselves stay out of the fixture. Keep competing builds and test suites idle. The last command opens and closes 27 temporary native windows sequentially.

```sh
runner="$PWD/docs/performance/explorer-open/measure.py"
scratch=$(rtk proxy mktemp -d)
rtk proxy git clone --no-hardlinks . "$scratch/Firn"
rtk proxy git -C "$scratch/Firn" switch -c reproduce-417 8855bd03fa4fab837663bbd69f735e229ba07a7a
rtk proxy npm --prefix "$scratch/Firn/frontend" ci
(cd "$scratch/Firn" && rtk proxy python3 "$runner" "$scratch/results" 9)
```

[measure.py](measure.py) exports HEAD for the build and makes a separate depth-one local Git clone for the project. It injects [observe.js](observe.js) into the temporary export only, runs Vite and builds an ad hoc signed Wails app with the production Go tag and an isolated bundle ID. Each process uses its own disposable home, shell environment, working directory and version-1 saved workspace. The runner cleans up the app, sources, project and homes after the run. Nothing in the regular app imports the observer.

- **Environment.** Apple M3 Max, 128 GiB, macOS 26.6.2 (25G83), Go 1.27.5, Wails 3.1.0, Node 26.13.1, Vite 7.3.1, Python 3.13.12. Local temporary storage. Runs serialized with other heavy work. A separate installed Firn process was idle at the preflight check.
- **Fixtures.** Tiny has LICENSE and `frontend/src/example.txt`, without Git. Firn 2 and Firn 36 share a 1,515-file checkout with Git metadata and no installed dependencies. All use a seeded tree snapshot with fixed modification timestamps, expanded root, Explorer visible and one active plain-text LICENSE tab. The two controls expand `frontend` and `frontend/src`. The full path list is in the runner. It includes a six-level test directory under a collapsed `__tests__` and `internal/lsp/provision` under a collapsed `lsp`.
- **Cache conditions.** Cold means a new process with empty in-memory Firn caches. The first Recent Projects response triggers the open directly. The runner seeds snapshots by walking the fixture before launch, warming filesystem metadata. OS and WebKit caches were left alone. Warm reselects the same active path in the same process after all marks and replies plus a 400 ms settling interval. The interval is excluded from timings. Fixture order rotates each round.
- **Milestones.** Restore ends immediately after clearing the restoring flag. Editor readiness is the first animation-frame check after the shown CodeMirror view mounts with text, the expected active file and a connected, editable content element of positive height. Tree completion is the end of the final reconciliation level after merges. The observer returns each original binding promise and records replies separately. The runner checks coverage of forced paths, successful replies, expansion count, a clean tree and editor availability.
- **Limits.** Native runs used synthetic saved state and an automated open in an instrumented build. There was no human selection delay, language server workload, disk-cache purge, simulated latency or comparison build with a reader removed. The editor check is a DOM readiness proxy. It does not measure first keystroke latency, accessibility events or completed screen paint. Timers showed millisecond granularity. Launch estimates join Python wall time just before spawning with WebKit's time origin and monotonic clock. Results describe this machine and fixture, including the first launch of the study. Other hardware, large tab sets, missing snapshots and network volumes remain unmeasured.

## Raw data

[samples.csv](samples.csv) contains all 54 opens. Add `launchToOpen` to each cold milestone for estimated time since process launch. Blank warm cells identify skipped work. `painted` records whether restore applied the snapshot. Issued and answered counts are cumulative at each mark. `lastReply` covers both readers.

[reads.csv](reads.csv) contains all 945 calls in start order, keyed by trial, fixture and mode, with root-relative paths (`.` is the root), caller, depth, start, reply and entry count. Times use the same open origin as the sample. For each pair of cold root calls, overlap is the earlier reply minus the later start. The fixture keys are `tiny`, `small` (Firn 2) and `large` (Firn 36).
