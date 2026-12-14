/**
 * Test: CI/CD Configuration
 *
 * These tests verify GitHub Actions workflows are properly configured.
 * TDD: Written first to define expected behavior.
 */

import { existsSync, readFileSync, readdirSync } from 'fs';
import { resolve } from 'path';
import { parse } from 'yaml';

const rootDir = resolve(__dirname, '../../..');
const workflowsDir = resolve(rootDir, '.github/workflows');

// #527: every Linux job runs on this image, and it is Firn's Linux floor: the
// binary links the glibc and WebKit2GTK 4.1 of the userland it is built in.
// Moving the image moves the floor, so the glibc below and the README move
// with it.
const LINUX_RUNNER = 'ubuntu-24.04';
// Ubuntu 24.04's glibc.
const LINUX_GLIBC_FLOOR = '2.39';

function workflowSteps(content: string): string[][] {
  const lines = content.split(/\r?\n/);
  const steps: string[][] = [];

  for (let start = 0; start < lines.length; start += 1) {
    const stepStart = lines[start].match(/^(\s*)-\s+(?:name|uses|run):/);
    if (!stepStart) continue;

    const indent = stepStart[1].length;
    let end = start + 1;
    while (end < lines.length) {
      const nextStep = lines[end].match(/^(\s*)-\s+/);
      const nextContent = lines[end].match(/^(\s*)\S/);
      if (nextStep?.[1].length === indent || (nextContent && nextContent[1].length < indent)) break;
      end += 1;
    }

    steps.push(lines.slice(start, end));
    start = end - 1;
  }

  return steps;
}

type WorkflowEvent = Record<string, unknown> | null;

function workflowEvents(content: string): Record<string, WorkflowEvent> {
  return (parse(content) as { on?: Record<string, WorkflowEvent> }).on ?? {};
}

function workflowBranchFilters(content: string, event: string): string[] {
  const config = workflowEvents(content)[event];
  return config
    ? ['branches', 'branches-ignore'].filter((filter) => Object.hasOwn(config, filter))
    : [];
}

describe('CI Workflow', () => {
  it('should have test.yml workflow', () => {
    expect(existsSync(resolve(workflowsDir, 'test.yml'))).toBe(true);
  });

  it('should have lint.yml workflow', () => {
    expect(existsSync(resolve(workflowsDir, 'lint.yml'))).toBe(true);
  });

  it('should have build.yml workflow', () => {
    expect(existsSync(resolve(workflowsDir, 'build.yml'))).toBe(true);
  });

  // The setup-go count below would also break if this job were deleted, but it
  // would break citing step counts. Assert the thing we actually care about so
  // the failure names it: the path-portability suites must run on Windows.
  it('should run the path-sensitive Go suites on Windows', () => {
    const testYml = readFileSync(resolve(workflowsDir, 'test.yml'), 'utf-8');

    expect(testYml).toMatch(/runs-on:\s*windows-latest/);
    for (const pkg of ['./internal/filesystem', './internal/runhistory', './internal/workspace']) {
      expect(testYml).toContain(pkg);
    }
  });

  // `pull_request.branches` matches the PR's BASE branch, so a [main, develop]
  // filter silently gives stacked PRs zero checks -- no red X, just a mergeable
  // "no checks reported". Nothing else fails when this regresses, so assert it
  // for every workflow file, current or future. The three CI workflows also
  // may not path-filter: branch protection requires their checks, and a
  // filtered-out PR never reports them -- it would sit "Expected" forever and
  // be unmergeable.
  it('should run the CI workflows on pull requests regardless of base branch', () => {
    for (const file of ['test.yml', 'build.yml', 'lint.yml']) {
      const content = readFileSync(resolve(workflowsDir, file), 'utf-8');
      const events = workflowEvents(content);
      const pullRequest = events.pull_request;

      expect({ file, hasPullRequestTrigger: Object.hasOwn(events, 'pull_request') }).toEqual({
        file,
        hasPullRequestTrigger: true,
      });
      expect({
        file,
        pathFilters: pullRequest
          ? ['paths', 'paths-ignore'].filter((filter) => Object.hasOwn(pullRequest, filter))
          : [],
      }).toEqual({ file, pathFilters: [] });
    }

    for (const file of readdirSync(workflowsDir).filter((entry) => /\.ya?ml$/.test(entry))) {
      const content = readFileSync(resolve(workflowsDir, file), 'utf-8');

      expect({
        file,
        baseBranchFilters: workflowBranchFilters(content, 'pull_request').length,
      }).toEqual({ file, baseBranchFilters: 0 });
    }
  });

  it.each([
    {
      format: 'a quoted filter key',
      content: "name: fixture\non:\n  pull_request:\n    'branches': [main, develop]\n",
      filter: 'branches',
    },
    {
      format: 'CRLF line endings',
      content: ['name: fixture', 'on:', '  pull_request:', '    branches-ignore: [main]'].join(
        '\r\n'
      ),
      filter: 'branches-ignore',
    },
  ])('should detect pull-request branch filters with $format', ({ content, filter }) => {
    expect(workflowBranchFilters(content, 'pull_request')).toEqual([filter]);
  });

  // Counterpart to the filter above: `push` must stay scoped to the long-lived
  // branches. Widening it would run every feature-branch push twice -- once for
  // the push, once for the PR's synchronize event.
  it('should keep the push trigger scoped to the long-lived branches', () => {
    for (const file of ['test.yml', 'build.yml', 'lint.yml']) {
      const content = readFileSync(resolve(workflowsDir, file), 'utf-8');
      const push = workflowEvents(content).push;

      expect({ file, branches: push?.branches }).toEqual({
        file,
        branches: ['main', 'develop'],
      });
    }
  });

  it('should resolve every setup-go step from the Go version required by go.mod', () => {
    const goMod = readFileSync(resolve(rootDir, 'go.mod'), 'utf-8');
    const goVersion = goMod.match(/^go\s+(\d+\.\d+)/m)?.[1];
    const workflowFiles = readdirSync(workflowsDir).filter((file) => /\.ya?ml$/.test(file));
    const expectedSetupGoSteps: Record<string, number> = {
      'build.yml': 1,
      'govulncheck.yml': 1,
      'lint.yml': 1,
      'release.yml': 3,
      'test.yml': 2,
    };

    expect(goVersion).toBeDefined();

    for (const file of workflowFiles) {
      const content = readFileSync(resolve(workflowsDir, file), 'utf-8');
      const setupGoSteps = workflowSteps(content).filter((step) =>
        step.some((line) =>
          /^\s*(?:-\s*)?uses:\s*['"]?actions\/setup-go@[^'"\s]+['"]?\s*$/.test(line)
        )
      );
      const expectedCount = expectedSetupGoSteps[file] ?? 0;

      expect({ file, setupGoSteps: setupGoSteps.length }).toEqual({
        file,
        setupGoSteps: expectedCount,
      });

      for (const step of setupGoSteps) {
        const withIndex = step.findIndex((line) => /^\s*with:\s*$/.test(line));
        const withIndent = withIndex >= 0 ? step[withIndex].match(/^(\s*)/)?.[1].length : undefined;
        const afterWith = withIndex >= 0 ? step.slice(withIndex + 1) : [];
        const inputEnd =
          withIndent === undefined
            ? 0
            : afterWith.findIndex((line) => {
                if (!line.trim() || line.trimStart().startsWith('#')) return false;
                return (line.match(/^(\s*)/)?.[1].length ?? 0) <= withIndent;
              });
        const inputs = afterWith.slice(0, inputEnd < 0 ? undefined : inputEnd);

        expect({
          file,
          versionFiles: inputs.filter((line) =>
            /^\s*go-version-file:\s*['"]?go\.mod['"]?\s*$/.test(line)
          ).length,
          literalVersions: inputs.filter((line) => /^\s*go-version:\s*/.test(line)).length,
        }).toEqual({
          file,
          versionFiles: 1,
          literalVersions: 0,
        });
      }
    }
  });

  // #372: setup-go@v5 reads only the `go` directive, so without a `toolchain`
  // line every build used that directive's bare release (go1.25.0, v0.12.0
  // included). The `toolchain` line is what makes Go switch to a patched
  // release, so it must name a later release than the `go` directive.
  it('should build with a toolchain later than the go directive', () => {
    const goMod = readFileSync(resolve(rootDir, 'go.mod'), 'utf-8');
    const goVersion = goMod.match(/^go\s+(\d+\.\d+(?:\.\d+)?)\s*$/m)?.[1];
    const toolchain = goMod.match(/^toolchain\s+go(\d+\.\d+\.\d+)\s*$/m)?.[1];
    const parts = (version: string) => [...version.split('.').map(Number), 0].slice(0, 3);

    expect(goVersion).toBeDefined();
    expect(toolchain).toBeDefined();

    const [a, b] = [parts(toolchain!), parts(goVersion!)];
    const later = a.findIndex((n, i) => n !== b[i]);
    expect({ toolchain, goVersion, later: later >= 0 && a[later] > b[later] }).toEqual({
      toolchain,
      goVersion,
      later: true,
    });
  });

  // #376: the guard above cannot tell whether that toolchain is patched;
  // govulncheck can. It scans a build rather than the source: Wails calls
  // bound methods through reflection, which a source scan cannot follow, so
  // code the frontend reaches only through a binding would go unscanned. The
  // build uses the release tags, so the scan sees what ships. `go install m@v`
  // picks a Go at least as new as both m's `go` line and the toolchain line of
  // the go.mod in the directory it runs in, so the install runs at the
  // repository root, and from a pinned release, so a new govulncheck cannot
  // change the result unannounced. Only the text output exits non-zero on
  // findings, and no condition, trigger change or continue-on-error may skip
  // the scan or let the job pass with findings.
  it('should scan a release-tagged build with a pinned govulncheck', () => {
    const content = readFileSync(resolve(workflowsDir, 'govulncheck.yml'), 'utf-8');
    type Step = {
      run?: string;
      if?: unknown;
      'working-directory'?: string;
      'continue-on-error'?: unknown;
    };
    type Defaults = { run?: { 'working-directory'?: string } };
    const workflow = parse(content) as {
      defaults?: Defaults;
      jobs?: Record<
        string,
        { defaults?: Defaults; if?: unknown; 'continue-on-error'?: unknown; steps?: Step[] }
      >;
    };
    const job = workflow.jobs?.govulncheck;
    const steps = job?.steps ?? [];
    const runs = steps.map((step) => step.run?.trim());
    const directories = [
      workflow.defaults?.run?.['working-directory'],
      job?.defaults?.run?.['working-directory'],
      ...steps.map((step) => step['working-directory']),
    ].filter((directory) => directory !== undefined);
    const gates = [job, ...steps].filter(
      (entry) => entry?.if !== undefined || entry?.['continue-on-error'] !== undefined
    );

    expect(workflowEvents(content)).toEqual({
      push: { branches: ['develop'] },
      pull_request: { paths: ['**.go', 'go.mod', 'go.sum', '.github/workflows/govulncheck.yml'] },
      schedule: [{ cron: '23 7 * * *' }],
      workflow_dispatch: null,
    });
    expect(runs.find((run) => run?.includes('cmd/govulncheck@'))).toMatch(
      /^go install golang\.org\/x\/vuln\/cmd\/govulncheck@v\d+\.\d+\.\d+$/
    );
    expect(runs).toEqual(
      expect.arrayContaining([
        'go build -tags production,gtk3 -o "$RUNNER_TEMP/firn" .',
        'govulncheck -mode binary "$RUNNER_TEMP/firn"',
      ])
    );
    expect({ directories, gates }).toEqual({ directories: [], gates: [] });

    // The release tags the build above copies.
    const linuxTaskfile = readFileSync(resolve(rootDir, 'build/linux/Taskfile.yml'), 'utf-8');
    expect(linuxTaskfile).toContain('{{else}}-tags production{{');
    expect(linuxTaskfile).toContain("EXTRA_TAGS: 'gtk3{{");
  });

  it('should pin workflow wails3 installs to the module version', () => {
    const goMod = readFileSync(resolve(rootDir, 'go.mod'), 'utf-8');
    const wailsVersion = goMod.match(/^\s*github\.com\/wailsapp\/wails\/v3\s+(v\S+)/m)?.[1];
    expect(wailsVersion).toBeDefined();

    const workflowFiles = readdirSync(workflowsDir).filter((file) => /\.ya?ml$/.test(file));
    const installVersions = workflowFiles.flatMap((file) => {
      const content = readFileSync(resolve(workflowsDir, file), 'utf-8');
      return [...content.matchAll(/github\.com\/wailsapp\/wails\/v3\/cmd\/wails3@(\S+)/g)].map(
        (m) => m[1]
      );
    });
    expect(installVersions.length).toBeGreaterThan(0);
    expect(new Set(installVersions)).toEqual(new Set([wailsVersion]));
  });

  it('should pin @wailsio/runtime to the wails module version exactly', () => {
    const goMod = readFileSync(resolve(rootDir, 'go.mod'), 'utf-8');
    const wailsVersion = goMod.match(/^\s*github\.com\/wailsapp\/wails\/v3\s+(v\S+)/m)?.[1];
    const npmVersion = wailsVersion?.replace(/^v/, '');

    const pkg = JSON.parse(readFileSync(resolve(rootDir, 'frontend/package.json'), 'utf-8'));
    expect(pkg.dependencies['@wailsio/runtime']).toBe(npmVersion);

    const lock = JSON.parse(readFileSync(resolve(rootDir, 'frontend/package-lock.json'), 'utf-8'));
    expect(lock.packages['node_modules/@wailsio/runtime'].version).toBe(npmVersion);
  });

  // #273 (v2 -> v3 migration): package main now imports wailsapp/wails/v3, so
  // a stray v2 reference anywhere in the workflows would mean a job is
  // building or asserting against the wrong SDK line.
  it('should not reference the Wails v2 SDK in any workflow', () => {
    const workflowFiles = readdirSync(workflowsDir).filter((file) => /\.ya?ml$/.test(file));

    let scannedFiles = 0;
    for (const file of workflowFiles) {
      const content = readFileSync(resolve(workflowsDir, file), 'utf-8');
      expect({ file, hasV2Reference: /wailsapp\/wails\/v2|wails@v2/.test(content) }).toEqual({
        file,
        hasV2Reference: false,
      });
      scannedFiles += 1;
    }

    // A loop that only asserts inside its body passes vacuously if the
    // workflows directory is ever empty or unreadable -- assert it actually
    // scanned something.
    expect(scannedFiles).toBeGreaterThan(0);
  });

  // The v3 Linux ABI is CGO build-tag gated: without -tags gtk3, package main
  // compiles against the GTK4 path Firn does not ship (see build/linux and
  // .golangci.yml), so any job that compiles Go on a ubuntu runner must
  // either pass the tag directly, inherit it from .golangci.yml, or delegate
  // to the linux:build Task (which supplies it by default). The wails3 CLI
  // itself is also gtk3-gated on Linux (it links WebKit directly), so a
  // `go install ... cmd/wails3` step counts too.
  //
  // The runner pin is the other half of the same contract: the image IS the
  // Linux floor those tags target (#527), so no job anywhere may ride the
  // moving `ubuntu-latest` label, every Linux job names the floor's image and
  // runs on it directly, not in a container, and each job that produces the
  // Linux binary checks its GLIBC_ versions against the floor the README
  // declares.
  it('should pin the Linux runners and pass the gtk3 build tag wherever a Linux job compiles Go', () => {
    const golangciConfig = readFileSync(resolve(rootDir, '.golangci.yml'), 'utf-8');
    const golangciBuildTags =
      (parse(golangciConfig) as { run?: { 'build-tags'?: string[] } }).run?.['build-tags'] ?? [];
    const golangciHasGtk3Tag = golangciBuildTags.includes('gtk3');

    const goCompileMarkers = [
      'go test',
      'go build',
      'go vet',
      'golangci-lint',
      'wails3 task linux:build',
    ];
    const workflowFiles = readdirSync(workflowsDir).filter((file) => /\.ya?ml$/.test(file));
    let matchedSteps = 0;
    let linuxJobs = 0;
    let linuxBinaryJobs = 0;

    for (const file of workflowFiles) {
      const content = readFileSync(resolve(workflowsDir, file), 'utf-8');
      const workflow = parse(content) as {
        jobs?: Record<
          string,
          {
            'runs-on'?: unknown;
            container?: unknown;
            steps?: Array<{
              run?: string;
              uses?: string;
              if?: unknown;
              'continue-on-error'?: unknown;
            }>;
          }
        >;
      };

      for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
        const runsOn = job['runs-on'];
        const steps = job.steps ?? [];
        const stepTexts = steps.map((step) =>
          [step.run, step.uses].filter((value): value is string => Boolean(value)).join('\n')
        );

        // `runs-on` must be a plain string literal: an expression
        // (`${{ matrix.os }}`), an array, or an object form could carry
        // 'ubuntu-latest' while dodging a strict `=== 'ubuntu-latest'` check.
        const runsOnIsLiteralString = typeof runsOn === 'string' && !runsOn.includes('${{');
        expect({ file, job: jobName, runsOnIsLiteralString }).toEqual({
          file,
          job: jobName,
          runsOnIsLiteralString: true,
        });

        expect({
          file,
          job: jobName,
          ridesUbuntuLatest: JSON.stringify(runsOn).includes('ubuntu-latest'),
        }).toEqual({
          file,
          job: jobName,
          ridesUbuntuLatest: false,
        });

        if (typeof runsOn !== 'string' || !runsOn.startsWith('ubuntu')) continue;

        linuxJobs += 1;
        expect({ file, job: jobName, runsOn, container: job.container }).toEqual({
          file,
          job: jobName,
          runsOn: LINUX_RUNNER,
          container: undefined,
        });

        const buildIndex = stepTexts.findIndex((text) => text.includes('wails3 task linux:build'));
        if (buildIndex >= 0) {
          linuxBinaryJobs += 1;
          // The whole command, so a floor such as 2.390 cannot pass as a
          // substring, on a step after the build that always runs and fails
          // the job when it fails.
          const floorCheck = steps
            .slice(buildIndex + 1)
            .find(
              (step) =>
                step.run?.trim() ===
                `sh .github/scripts/check-glibc-floor.sh bin/firn ${LINUX_GLIBC_FLOOR}`
            );
          expect({
            file,
            job: jobName,
            floorCheck: floorCheck && {
              if: floorCheck.if,
              continueOnError: floorCheck['continue-on-error'],
            },
          }).toEqual({
            file,
            job: jobName,
            floorCheck: { if: undefined, continueOnError: undefined },
          });
        }

        for (const step of steps) {
          const stepText = [step.run, step.uses]
            .filter((value): value is string => Boolean(value))
            .join('\n');
          const isWailsCliInstall =
            stepText.includes('go install') && stepText.includes('cmd/wails3');
          const compilesGo =
            goCompileMarkers.some((marker) => stepText.includes(marker)) || isWailsCliInstall;
          if (!compilesGo) continue;
          matchedSteps += 1;

          const isLinuxTaskBuild = stepText.includes('wails3 task linux:build');
          const isGolangci = stepText.includes('golangci-lint');
          const hasTagArg = /-tags[= ]\S*gtk3\b/.test(stepText);
          const tagged = isLinuxTaskBuild || (isGolangci ? golangciHasGtk3Tag : hasTagArg);

          expect({ file, job: jobName, step: step.run ?? step.uses, tagged }).toEqual({
            file,
            job: jobName,
            step: step.run ?? step.uses,
            tagged: true,
          });
        }
      }
    }

    // A loop that only asserts inside its body passes vacuously if nothing
    // ever matches, so both counts are exact censuses rather than floors.
    //
    // Eight Linux steps that compile the app or the Wails CLI: test.yml
    // backend-tests (two `go test` steps), lint.yml golangci-lint, the
    // `go install ... cmd/wails3` and `wails3 task linux:build` steps in
    // build.yml, the same two in release.yml's build-linux job, and
    // govulncheck.yml's `go build`. govulncheck.yml's `go install` of the
    // scanner compiles Go too, but no app code, so it needs no tag.
    expect(matchedSteps).toBe(8);
    // Nine Linux jobs: build.yml build, test.yml frontend-tests and
    // backend-tests, lint.yml eslint and golangci-lint, govulncheck.yml
    // govulncheck, and release.yml build-linux, verify and release.
    expect(linuxJobs).toBe(9);
    // Two produce the Linux binary: build.yml build and release.yml
    // build-linux.
    expect(linuxBinaryJobs).toBe(2);
  });

  it('should declare the Linux glibc floor in the README install section', () => {
    const readme = readFileSync(resolve(rootDir, 'README.md'), 'utf-8');
    const linuxSection = readme.match(/^### Linux \(x86_64\)$([\s\S]*?)^### /m)?.[1] ?? '';

    expect(linuxSection).toContain(`glibc ${LINUX_GLIBC_FLOOR} or later`);
  });

  // generate:bindings runs with -clean=true, so a Go-facing API or exported
  // model shape that changed without regenerating frontend/bindings would
  // otherwise ship silently -- nothing else in CI would catch it. A build must
  // also leave the committed files under build/ alone (#725), so the failing
  // assertion itself, not only the diagnostic print, covers both.
  it('should verify the Linux build left committed bindings and build assets unchanged', () => {
    const content = readFileSync(resolve(workflowsDir, 'build.yml'), 'utf-8');
    const workflow = parse(content) as {
      jobs?: Record<string, { steps?: Array<{ run?: string }> }>;
    };
    const steps = workflow.jobs?.build?.steps ?? [];
    const buildStepIndex = steps.findIndex((step) => step.run?.includes('wails3 task linux:build'));

    expect(buildStepIndex).toBeGreaterThanOrEqual(0);

    const driftCheck = steps.slice(buildStepIndex + 1).find((step) => {
      const run = step.run;
      return (
        typeof run === 'string' &&
        run.includes('test -z "$(git status --porcelain -- frontend/bindings build)"')
      );
    });

    expect(driftCheck).toBeDefined();
  });

  // #725: the icon bytes depend on the wails3 release and on the Go release
  // that compiled the CLI, so a build that regenerated the committed icons
  // could leave them modified on other machines. The check above only notices while
  // CI's CLI happens to write different bytes. Scans every Taskfile the root
  // one includes, parsed so a comment naming the task does not count; only
  // the task's own definition may run it.
  it('should not regenerate the committed icons during a build', () => {
    type Taskfile = { includes?: Record<string, string>; tasks?: Record<string, unknown> };
    const root = parse(readFileSync(resolve(rootDir, 'Taskfile.yml'), 'utf-8')) as Taskfile;
    const taskfiles: Array<[string, Taskfile]> = [
      ['Taskfile.yml', root],
      ...Object.values(root.includes ?? {}).map((path): [string, Taskfile] => [
        path,
        parse(readFileSync(resolve(rootDir, path), 'utf-8')) as Taskfile,
      ]),
    ];
    let defined = false;
    const callers: string[] = [];
    for (const [path, taskfile] of taskfiles) {
      for (const [name, task] of Object.entries(taskfile.tasks ?? {})) {
        if (name === 'generate:icons') {
          defined = true;
        } else if (/generate[: ]icons/.test(JSON.stringify(task))) {
          callers.push(`${path} ${name}`);
        }
      }
    }

    // The scan reached the definition, so an emptied include list fails here.
    expect(defined).toBe(true);
    expect(callers).toEqual([]);
  });

  // #286 item 4: testutil.ListenNonLoopback skips its callers (the F15
  // admission-parity corpus and its siblings) when the host has no
  // non-loopback IPv4 interface. A CI runner that silently lacks one would
  // let those REMOTE-classification paths quietly stop being covered, so the
  // job turns that skip into a hard failure via job-level env -- covering
  // both the -v run and the coverage run without adding a step, so the
  // Go-step census above stays unchanged.
  it('should require CI to fail rather than silently skip non-loopback admission tests', () => {
    const content = readFileSync(resolve(workflowsDir, 'test.yml'), 'utf-8');
    const workflow = parse(content) as {
      jobs?: Record<string, { env?: Record<string, string> }>;
    };

    expect(workflow.jobs?.['backend-tests']?.env?.FIRN_REQUIRE_NONLOOPBACK).toBe('1');
    // The workflow pins the name; the helper must read that same name, or a
    // rename on either side silently brings the skip back.
    const helper = readFileSync(resolve(rootDir, 'internal/testutil/nonloopback.go'), 'utf-8');
    expect(helper).toContain('os.Getenv("FIRN_REQUIRE_NONLOOPBACK") == "1"');
  });
});

describe('Release Workflow', () => {
  it('should have release.yml workflow', () => {
    expect(existsSync(resolve(workflowsDir, 'release.yml'))).toBe(true);
  });

  it('should trigger on version tags', () => {
    const releaseYml = readFileSync(resolve(workflowsDir, 'release.yml'), 'utf-8');
    expect(releaseYml).toMatch(/tags:\s*\n\s*-\s*['"]?v/);
  });

  it('should build for macOS', () => {
    const releaseYml = readFileSync(resolve(workflowsDir, 'release.yml'), 'utf-8');
    expect(releaseYml).toMatch(/macos|darwin/i);
  });

  it('should build for Linux', () => {
    const releaseYml = readFileSync(resolve(workflowsDir, 'release.yml'), 'utf-8');
    expect(releaseYml).toMatch(/linux|ubuntu/i);
  });

  it('should use the tested release-note and checksum scripts', () => {
    const releaseYml = readFileSync(resolve(workflowsDir, 'release.yml'), 'utf-8');

    expect(releaseYml).toContain('.github/scripts/extract-changelog.sh');
    expect(releaseYml).toContain('.github/scripts/generate-checksums.sh');
    expect(releaseYml).toContain('SHA256SUMS');
  });

  it('should feed build/config.yml to the changelog script', () => {
    const releaseYml = readFileSync(resolve(workflowsDir, 'release.yml'), 'utf-8');
    expect(releaseYml).toContain('build/config.yml');
    expect(releaseYml).not.toContain('wails.json');
  });

  it('should keep dispatch read-only and publish only from tag pushes', () => {
    const releaseYml = readFileSync(resolve(workflowsDir, 'release.yml'), 'utf-8');
    const workflow = parse(releaseYml) as {
      on?: { workflow_dispatch?: { inputs?: Record<string, unknown> } };
      permissions?: Record<string, string>;
      jobs?: Record<string, { if?: string; permissions?: Record<string, string> }>;
    };

    expect(workflow.on?.workflow_dispatch?.inputs).toHaveProperty('release_tag');
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(workflow.jobs?.release?.if).toBe("github.event_name == 'push'");
    expect(workflow.jobs?.release?.permissions).toEqual({ contents: 'write' });
  });

  it('should verify archive root entries', () => {
    const releaseYml = readFileSync(resolve(workflowsDir, 'release.yml'), 'utf-8');
    expect(releaseYml).toContain('.github/scripts/verify-archive-roots.sh');
  });
});

describe('Lint Workflow', () => {
  it('should run ESLint', () => {
    const lintYml = readFileSync(resolve(workflowsDir, 'lint.yml'), 'utf-8');
    expect(lintYml).toMatch(/eslint|npm run lint/i);
  });

  it('should run golangci-lint', () => {
    const lintYml = readFileSync(resolve(workflowsDir, 'lint.yml'), 'utf-8');
    expect(lintYml).toMatch(/golangci-lint/i);
  });
});

describe('Frontend dependency install', () => {
  // `wails3 dev` (build/config.yml dev_mode) runs the Vite dev server and
  // `wails3 build` as separate processes, each with its own task graph, and
  // both depend on install:frontend:deps. Only an install the task itself
  // recognises as done keeps them from each running `npm ci`, and two
  // concurrent runs delete node_modules under each other.
  const installTask = () =>
    parse(readFileSync(resolve(rootDir, 'build/Taskfile.yml'), 'utf-8')).tasks[
      'install:frontend:deps'
    ];

  it('should treat an install against the current lockfile as up to date in every process', () => {
    const install = installTask();
    // The task runner never counts a directory under `generates` as present,
    // so `generates: [node_modules]` reinstalled on every invocation.
    expect(install.generates).toBeUndefined();
    // Checksums for `sources` are stored per include namespace (common:,
    // darwin:common:, ...), so a process reaching the task through another
    // include would still reinstall. A status check is shared by all of them.
    expect(install.sources).toBeUndefined();
    // A stamp the task writes only after `npm ci` succeeds (npm ci deletes
    // node_modules first, so a failed install leaves none), newer than both
    // manifests. npm's own node_modules/.package-lock.json is no proof: a
    // lockfile-only update rewrites it without installing anything.
    // The stamp also holds the platform Node reported at install time, since
    // npm ci picks native optional packages (@esbuild/*, @rollup/rollup-*) by
    // process.platform and process.arch: the same checkout reused under
    // another OS or architecture must reinstall.
    const platform = "process.platform + '-' + process.arch";
    expect(install.status).toEqual([
      'test -f node_modules/.npm-ci-stamp && test node_modules/.npm-ci-stamp -nt package.json && test node_modules/.npm-ci-stamp -nt package-lock.json',
      `node -e "process.exit(Number(require('fs').readFileSync('node_modules/.npm-ci-stamp', 'utf8') !== ${platform}))"`,
    ]);
    expect(install.dir).toBe('frontend');
    expect(install.cmds).toEqual([
      'npm ci',
      `node -e "require('fs').writeFileSync('node_modules/.npm-ci-stamp', ${platform})"`,
    ]);
  });

  it('should install before the dev server and the build start', () => {
    const config = parse(readFileSync(resolve(rootDir, 'build/config.yml'), 'utf-8'));
    const executes: { cmd: string; type: string }[] = config.dev_mode.executes;
    expect(executes[0]).toEqual({
      cmd: 'wails3 task common:install:frontend:deps',
      type: 'blocking',
    });
  });
});

describe('Changelog', () => {
  it('should have CHANGELOG.md', () => {
    expect(existsSync(resolve(rootDir, 'CHANGELOG.md'))).toBe(true);
  });
});
