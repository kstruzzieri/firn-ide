"""Opt-in native Explorer measurement on macOS. Run from the repository root."""

import csv
import hashlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

HERE = Path(__file__).resolve().parent
SMALL = ["frontend", "frontend/src"]
LARGE = (
    SMALL
    + """
build build/darwin docs docs/screenshots frontend/bindings/firn/internal/workspace
frontend/src/__tests__/components/Editor/codemirror frontend/src/__tests__/hooks
frontend/src/components frontend/src/components/Editor frontend/src/components/Editor/codemirror
frontend/src/components/FileExplorer frontend/src/components/GitPanel
frontend/src/components/Golem frontend/src/components/Header frontend/src/components/RunProfiles
frontend/src/components/Search frontend/src/components/Terminal frontend/src/golem
frontend/src/hooks frontend/src/stores frontend/src/styles frontend/src/utils frontend/src/wails
internal internal/ai internal/filesystem internal/git internal/lsp/provision internal/runprofile
internal/search internal/terminal internal/terminal/integration/zdotdir internal/watcher internal/workspace
""".split()
)


def directories(expanded):
    return {d for p in map(Path, expanded) for d in (p, *p.parents)}


def seed(home, root, expanded):
    loaded = directories(expanded)
    for path in loaded:
        if not (root / path).is_dir():
            raise ValueError(path)

    def listing(folder):
        rows = []
        for p in sorted(folder.iterdir(), key=lambda p: (not p.is_dir(), p.name)):
            if p.name == ".git":
                continue
            row = dict(
                name=p.name,
                path=str(p),
                isDir=p.is_dir(),
                size=p.stat().st_size,
                modTime="2026-01-01T00:00:00Z",
            )
            if p.relative_to(root) in loaded:
                row["children"] = listing(p)
            rows.append(row)
        return rows

    file = str(root / "LICENSE")
    state = dict(
        workspacePath=str(root),
        workspaceName=root.name,
        activeSidebar="explorer",
        lastOpened="2026-01-01T00:00:00Z",
        layout=dict(bottomCollapsed=True, rightCollapsed=True, golemCollapsed=True),
        editor=dict(activeFilePath=file, openFiles=[dict(path=file)]),
        explorer=dict(
            rootExpanded=True,
            expandedPaths=[str(root / p) for p in expanded],
            treeSnapshot=listing(root),
        ),
    )
    folder = home / ".firn/workspaces"
    folder.mkdir(parents=True)
    key = hashlib.sha256(str(root).encode()).hexdigest()[:16]
    (folder / (key + ".json")).write_text(json.dumps(dict(version=1, state=state), indent=2))


def instrument(src):
    # Fail on source drift. The only changes are observers in the scratch export.
    def replace(file, before, after):
        path = src / file
        text = path.read_text()
        if text.count(before) != 1:
            raise ValueError(f"Check instrumentation in {file}: {before}")
        path.write_text(text.replace(before, after))

    shutil.copy(HERE / "observe.js", src)
    app = src / "App.tsx"
    app.write_text("import './observe.js';\n" + app.read_text())
    hook = "components/FileExplorer/useDirectoryTree.ts"
    ensure = "hooks/useEnsurePathLoaded.ts"
    persistence = "hooks/useWorkspacePersistence.ts"
    for file, caller, path in [
        (hook, "'hook'", "workspace.path"),
        (ensure, "opts.force ? 'forced' : 'demand'", "path"),
    ]:
        call = f"ReadDirectoryShallow({path}, {'root' if file == ensure else path})"
        replace(file, call, f"study.read({caller}, {path}, () => {call})")
    for file, line, name in [
        (persistence, "store.setDirectoryTree(state.explorer.treeSnapshot);", "snapshot"),
        (persistence, "useIDEStore.getState().setRestoringWorkspace(false);", "restore"),
        (ensure, "if (useIDEStore.getState().dirtyPaths.has(root)) return;\n  }", "tree"),
    ]:
        replace(file, line, line + f"\n    study.mark('{name}');")
    line = "editorRef.current = view;"
    replace(
        "components/Editor/CodeMirrorEditor.tsx",
        line,
        line + "\n    if (shown) study.mounted(view);",
    )


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def build(tmp, fixtures):
    src = tmp / "src"
    src.mkdir()
    run("git", "archive", "HEAD", "-o", tmp / "src.tar")
    run("tar", "-xf", tmp / "src.tar", "-C", src)
    front = src / "frontend"
    instrument(front / "src")
    (front / "node_modules").symlink_to(Path("frontend/node_modules").resolve(strict=True))
    run(
        "node_modules/.bin/vite",
        "build",
        "--manifest",
        cwd=front,
        env=dict(os.environ, VITE_RESULT=str(tmp / "result.json"), VITE_FIXTURES=str(fixtures)),
    )
    bundle = tmp / "Study.app/Contents"
    binary = bundle / "MacOS/firn"
    binary.parent.mkdir(parents=True)
    info = plistlib.loads((src / "build/darwin/Info.plist").read_bytes())
    info["CFBundleIdentifier"] = "local.firn.study." + uuid.uuid4().hex
    (bundle / "Info.plist").write_bytes(plistlib.dumps(info))
    flags = "-mmacosx-version-min=14.0"
    run(
        "go",
        "build",
        "-tags",
        "production",
        "-trimpath",
        "-buildvcs=false",
        "-ldflags=-w -s",
        "-o",
        binary,
        cwd=src,
        env=dict(
            os.environ,
            GOMAXPROCS="4",
            CGO_CFLAGS=flags,
            CGO_LDFLAGS=flags,
            MACOSX_DEPLOYMENT_TARGET="14.0",
        ),
    )
    run("codesign", "--force", "--deep", "--sign", "-", bundle.parent)
    return binary


def launch(tmp, binary, home):
    result = tmp / "result.json"
    result.unlink(missing_ok=True)
    env = dict(
        HOME=str(home),
        CFFIXED_USER_HOME=str(home),
        ZDOTDIR=str(home),
        SHELL="/bin/zsh",
        PATH="/usr/bin:/bin:/usr/sbin:/sbin",
        LANG="en_US.UTF-8",
        TMPDIR=str(home) + "/",
    )
    start = time.time_ns() / 1e6
    subprocess.run([binary], cwd=home, env=env, check=True, timeout=20)
    cold, warm = json.loads(result.read_text())
    cold["launchToOpen"] = cold.pop("openEpoch") - start
    del warm["openEpoch"]
    return cold, warm


def record(out, trial, name, mode, data, expanded):
    reads = data.pop("reads")
    missing = directories(expanded) - {Path(r["path"]) for r in reads if r["caller"] == "forced"}
    if (
        missing
        or any("failed" in r for r in reads)
        or not data["clean"]
        or not data["editable"]
        or data["expanded"] != len(expanded)
        or (mode == "warm" and (not data["alreadyEditable"] or "restore" in data))
    ):
        raise ValueError((name, mode, missing, data, reads))
    row = [trial, name, mode]
    out.writerow(
        row
        + [
            len(reads),
            sum(not r["path"] for r in reads),
            "snapshot" in data,
            *[
                round(data[k], 2) if k in data else ""
                for k in (
                    "launchToOpen",
                    "restore",
                    "editor",
                    "tree",
                    "restoreIssued",
                    "restoreAnswered",
                    "editorIssued",
                    "editorAnswered",
                )
            ],
            round(max(r["end"] for r in reads), 2),
        ]
    )


def main(tmp, rounds, output):
    fixtures = tmp / "fixtures"
    repo = fixtures / "Firn"
    rev = run("git", "rev-parse", "HEAD", capture_output=True, text=True).stdout.strip()
    branch = run("git", "branch", "--show-current", capture_output=True, text=True).stdout.strip()
    if branch:
        run("git", "clone", "--no-local", "--depth=1", "--single-branch", "--branch", branch, ".", repo)
    else:
        run("git", "init", "-q", repo)
        run("git", "-C", repo, "fetch", "--depth=1", Path.cwd(), "HEAD")
        run("git", "-C", repo, "checkout", "-q", "FETCH_HEAD")
    if rev != run("git", "rev-parse", "HEAD", cwd=repo, capture_output=True, text=True).stdout.strip():
        raise ValueError("Fixture and source revisions differ")
    tiny = fixtures / "Tiny"
    (tiny / "frontend/src").mkdir(parents=True)
    shutil.copy(repo / "LICENSE", tiny)
    (tiny / "frontend/src/example.txt").write_text("example\n")
    binary = build(tmp, fixtures)
    cases = [("tiny", tiny, SMALL), ("small", repo, SMALL), ("large", repo, LARGE)]
    with (output / "samples.csv").open("x") as summary, (output / "reads.csv").open("x") as detail:
        out, calls = (
            csv.writer(summary, lineterminator="\n"),
            csv.writer(detail, lineterminator="\n"),
        )
        out.writerow(
            "trial,fixture,mode,reads,roots,painted,launchToOpen,restore,editor,tree,restoreIssued,restoreAnswered,editorIssued,editorAnswered,lastReply".split(
                ","
            )
        )
        calls.writerow("trial,fixture,mode,caller,path,depth,start,end,entries".split(","))
        for i in range(rounds):
            for name, root, expanded in cases:
                home = tmp / f"home-{i}-{name}"
                seed(home, root, expanded)
                print("Launching", i + 1, name, flush=True)
                pair = launch(tmp, binary, home)
                for mode, data in zip(("cold", "warm"), pair):
                    for r in data["reads"]:
                        calls.writerow(
                            [
                                i + 1,
                                name,
                                mode,
                                r["caller"],
                                r["path"] or ".",
                                len(Path(r["path"]).parts),
                                round(r["start"], 2),
                                round(r["end"], 2),
                                r.get("entries"),
                            ]
                        )
                    record(out, i + 1, name, mode, data, expanded)
            cases = cases[1:] + cases[:1]


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="explorer-", dir="/private/tmp") as tmp:
        output = Path(sys.argv[1])
        output.mkdir()
        main(Path(tmp), int(sys.argv[2]) if len(sys.argv) > 2 else 9, output)
