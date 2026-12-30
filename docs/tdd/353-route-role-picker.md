# Issue #353 — Choose a role in Model Routing

## Issue summary

[Issue #353](https://github.com/kstruzzieri/firn-ide/issues/353) lets a user bind a
route to a named role even when several roles use the same model. The
[routing clarification](https://github.com/kstruzzieri/firn-ide/issues/353#issuecomment-6537050409)
places the picker in Shared configuration and keeps the primary Golem picker
model-only.

## Acceptance criteria

- Select an eligible role by name. A bind changes only the route default.
  Unavailable roles explain why, and Assign selects the named unused role.
- Default a shared edit to a private copy. Allow a unique name or an explicit
  shared change with the affected routes shown. A new role starts without
  inherited fallbacks.
- Show every configured fallback role once in depth-first order, including
  roles that use the same model. Reflect staged changes to fallback models.
  The routing row still shows the effective chain of distinct provider/model
  pairs that the resolver tries.
- Describe preservation of optional fields without assuming they exist.
  Reopening a staged copy or shared change offers Change… and leaves Apply
  available until the user edits something.
- Resolve a bind against the latest capabilities staged for its model.
  Require the exact acknowledgement when a custom route moves to another
  role and changes its exposure in the same operation.
- Keep focus on Change… when expanding it. Done returns to the route and
  announces the staged role once.

## Test strategy

The Go tests apply changes to a temporary profile and reopen it. They compare
the parsed document after a bind and verify that rejected writes leave the
file untouched. The frontend tests exercise the reducer in both edit orders,
withdraw an assertion, and use the route editor to inspect fallbacks, rename
a staged copy and switch from shared scope back to private.

Run the focused regression checks from the repository root on macOS.

```sh
rtk proxy env GOMAXPROCS=4 go test -p 2 -parallel 4 ./internal/ai -run 'TestRolePicker'
rtk proxy npm --prefix frontend test -- --runInBand 'RouteEditor.test.tsx|types/golemConfig.test.ts' -t 'role selection in Shared configuration|a sibling assertion staged'
```

For the packaged app, use the isolated loopback profile and macOS
accessibility steps in [PR #827](https://github.com/kstruzzieri/firn-ide/pull/827).
Also edit chat on fast, choose beta, confirm the slot removal and stage the
copy. Check that Pending names small even though it also uses beta. Reopen
the copy, expand Change…, rename it and apply. The saved copy should retain
small and leave fast unchanged.

### Combined edits in the packaged app

Quit the scratch app. With `scratch` set as in the PR, prepare a separate
profile from the original fixture.

```sh
rtk proxy python3 - "$scratch" <<'PY'
import json, sys
from pathlib import Path

root = Path(sys.argv[1])
profile = json.loads((root / "seed.json").read_text())
profile["defaults"].update(custom="fast", chat="short")
model = {"name": "mu", "provider": "local", "type": "dense"}
profile["models"]["short"] = {**model, "capabilities": ["chat", "stream"]}
profile["models"]["twin"] = model
(root / "combined.json").write_text(json.dumps(profile))
PY
rtk proxy env HOME="$scratch" CFFIXED_USER_HOME="$scratch" GO_LLM_CONFIG="$scratch/combined.json" "$scratch/Firn.app/Contents/MacOS/firn"
```

1. Under Shared configuration, edit custom. Select owner, turn off tool_call
   and press Done. Verify that Firn asks for confirmation. Select Apply anyway,
   then Done and Apply. In `combined.json`, custom should use owner and owner
   should expose only chat and stream.
2. Edit chat and turn on tool_call for short. Press Done. Before applying,
   edit agent, choose twin and press Done. Both roles use mu. The agent row
   should read Modified with no missing tool_call warning. Apply and verify
   that agent uses twin, chat still uses short and both expose tool_call.

## Before and after

With the regression tests on `989fc31f`, the confirmed custom route received
`eligibility_unknown`. The frontend lost the sibling assertion, omitted a
fallback or showed its old model, claimed optional fields were present and
hid the scope controls on reopen.

```text
--- FAIL: TestRolePickerRebindWithOverrideRequiresExactAcknowledgement
FAIL    firn/internal/ai
Test Suites: 2 failed, 2 total
Tests:       7 failed, 692 skipped, 4 passed, 703 total
```

With the fixes, the same focused runs passed. The Jest name filter skips
unrelated cases in those two suites.

```text
ok      firn/internal/ai
Test Suites: 2 passed, 2 total
Tests:       692 skipped, 11 passed, 703 total
```
