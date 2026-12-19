import {
  commonIndent,
  diffLines,
  diffSequences,
  gitLineMarkers,
  inlineWordDiff,
  revertChangeIsSafe,
  revertHunkChange,
  revertLineChange,
  type GitLineMarker,
} from './lineDiff';

const markers = (a: string, b: string): GitLineMarker[] => gitLineMarkers(a, b);

describe('Myers trace budget', () => {
  it('counts the working array and every snapshot before allocating them', () => {
    const original = globalThis.Int32Array;
    let bytes = 0;
    // TypedArray.slice also constructs its copy through this subclass.
    globalThis.Int32Array = class extends original {
      constructor(length: number) {
        super(length);
        bytes += this.byteLength;
      }
    } as Int32ArrayConstructor;
    try {
      const a = ['old', 'middle', 'end'];
      const b = ['new', 'middle', 'END'];
      const bytesForDepth = (d: number) => (d + 2) * (2 * d + 1) * original.BYTES_PER_ELEMENT;
      for (const limit of [0, bytesForDepth(1) - 1]) {
        bytes = 0;
        const hunks = diffSequences(a, b, limit);
        expect(bytes).toBe(0);
        expect(hunks).toEqual([{ fromA: 0, toA: 3, fromB: 0, toB: 3 }]);
      }
      for (const limit of [bytesForDepth(1), bytesForDepth(3)]) {
        bytes = 0;
        const hunks = diffSequences(a, b, limit);
        expect(bytes).toBeLessThanOrEqual(limit);
        expect(hunks).toEqual([{ fromA: 0, toA: 3, fromB: 0, toB: 3 }]);
      }
      bytes = 0;
      // Four edits need the working array plus snapshots at depths 0..4 with
      // width 2*4+1 (tighter than sizing rows to n + m).
      const exactBudget = bytesForDepth(4);
      const hunks = diffSequences(a, b, exactBudget);
      expect(bytes).toBeLessThanOrEqual(exactBudget);
      expect(hunks).toHaveLength(2);

      const large = Array.from({ length: 5000 }, (_, i) => String(i));
      const rewrite = large.map((line, i) => (i % 10 === 1 ? line : 'new' + line));
      bytes = 0;
      const coarse = diffSequences(large, rewrite, 64 * 1024);
      expect(bytes).toBeLessThanOrEqual(64 * 1024);
      expect(coarse).toEqual([{ fromA: 0, toA: 5000, fromB: 0, toB: 5000 }]);

      // With row width sized to the reachable depth, 1,200 edits across a large
      // file (beyond the old 1,046 cap) still fit inside the default 16 MiB budget.
      const mediumRewrite = large.map((line, i) =>
        i < 300 || i >= 4700 ? 'changed' + line : line
      );
      bytes = 0;
      const exactMedium = diffSequences(large, mediumRewrite);
      expect(bytes).toBeLessThanOrEqual(16 * 1024 * 1024);
      expect(exactMedium).toEqual([
        { fromA: 0, toA: 300, fromB: 0, toB: 300 },
        { fromA: 4700, toA: 5000, fromB: 4700, toB: 5000 },
      ]);
    } finally {
      globalThis.Int32Array = original;
    }
  });
});

describe('diffLines / markersFromHunks', () => {
  it('returns no markers for identical content', () => {
    expect(markers('a\nb\nc\n', 'a\nb\nc\n')).toEqual([]);
  });

  it('marks an inserted line as added', () => {
    expect(markers('a\nc\n', 'a\nb\nc\n')).toEqual([{ line: 2, type: 'added' }]);
  });

  it('marks a changed line as modified', () => {
    expect(markers('a\nb\nc\n', 'a\nX\nc\n')).toEqual([{ line: 2, type: 'modified' }]);
  });

  it('marks a removal as deleted on the following line', () => {
    expect(markers('a\nb\nc\n', 'a\nc\n')).toEqual([{ line: 2, type: 'deleted' }]);
  });

  it('handles multiple separate hunks', () => {
    const got = markers('a\nb\nc\nd\ne\n', 'a\nX\nc\nd\nY\ne\n');
    expect(got).toEqual([
      { line: 2, type: 'modified' },
      { line: 5, type: 'added' },
    ]);
  });

  it('treats an empty baseline as all lines added (untracked file)', () => {
    expect(markers('', 'a\nb\n')).toEqual([
      { line: 1, type: 'added' },
      { line: 2, type: 'added' },
    ]);
  });

  it('marks trailing additions', () => {
    expect(markers('a\n', 'a\nb\n')).toEqual([{ line: 2, type: 'added' }]);
  });

  it('a deletion at the end anchors to the last line', () => {
    expect(markers('a\nb\n', 'a\n')).toEqual([{ line: 1, type: 'deleted' }]);
  });

  // Ambiguous changes (a line added into a run of identical lines) are anchored
  // where `git diff` puts them — the bottom of the run — so the change-gutter
  // bars line up with the staging hunks git generates. Expectations below are
  // git-verified via `git diff -U0`.
  it('anchors a blank-run addition at the bottom of the run, like git', () => {
    // 'a', blank, 'b' → two blanks added: git marks lines 3 and 4, not 2 and 3.
    expect(markers('a\n\nb\n', 'a\n\n\n\nb\n')).toEqual([
      { line: 3, type: 'added' },
      { line: 4, type: 'added' },
    ]);
  });

  it('slides a run addition past earlier edits to match git', () => {
    // A blank inserted at line 4 and a third **ML** appended to the trailing
    // run: the appended line anchors at line 10 (git), not line 8.
    const base = 'y\n\n**ML**\nx\nc\na\n**ML**\n**ML**\n';
    const cur = 'y\n\n**ML**\n\nx\nc\na\n**ML**\n**ML**\n**ML**\n';
    expect(markers(base, cur)).toEqual([
      { line: 4, type: 'added' },
      { line: 10, type: 'added' },
    ]);
  });
});

describe('revertHunkChange', () => {
  const applyChange = (text: string, c: { from: number; to: number; insert: string }): string =>
    text.slice(0, c.from) + c.insert + text.slice(c.to);

  // Reverting one hunk restores exactly that hunk's baseline text.
  const revertOne = (baseline: string, current: string): string => {
    const hunks = diffLines(baseline, current);
    expect(hunks).toHaveLength(1);
    return applyChange(current, revertHunkChange(current, baseline, hunks[0]));
  };

  it('reverts a modified line', () => {
    expect(revertOne('a\nb\nc\n', 'a\nX\nc\n')).toBe('a\nb\nc\n');
  });

  it('reverts an inserted line (drops it)', () => {
    expect(revertOne('a\nc\n', 'a\nb\nc\n')).toBe('a\nc\n');
  });

  it('reverts a deleted line (restores it)', () => {
    expect(revertOne('a\nb\nc\n', 'a\nc\n')).toBe('a\nb\nc\n');
  });

  it('reverts a trailing insertion at EOF', () => {
    expect(revertOne('a\n', 'a\nb\n')).toBe('a\n');
  });

  it('reverts a deletion at EOF', () => {
    expect(revertOne('a\nb\n', 'a\n')).toBe('a\nb\n');
  });

  it('reverts an insertion at the first line', () => {
    expect(revertOne('b\nc\n', 'a\nb\nc\n')).toBe('b\nc\n');
  });

  // The core invariant: reverting every hunk (right-to-left, so earlier
  // offsets stay valid) reconstructs the baseline exactly.
  it('reverting all hunks reproduces the baseline', () => {
    const baseline = 'one\ntwo\nthree\nfour\nfive\n';
    const current = 'one\nTWO\nthree\ninserted\nfive\nsix\n';
    const hunks = diffLines(baseline, current);
    let text = current;
    for (let i = hunks.length - 1; i >= 0; i--) {
      text = applyChange(text, revertHunkChange(text, baseline, hunks[i]));
    }
    expect(text).toBe(baseline);
  });
});

describe('inlineWordDiff', () => {
  const ofType = (segs: ReturnType<typeof inlineWordDiff>, type: 'same' | 'del' | 'ins'): string =>
    segs
      .filter((s) => s.type === type)
      .map((s) => s.text)
      .join('');

  // The load-bearing invariant: non-ins segments rebuild the old text, non-del
  // segments rebuild the new text. If this holds the render can never lie.
  const expectRoundTrip = (oldText: string, newText: string): void => {
    const segs = inlineWordDiff(oldText, newText);
    const oldRebuilt = segs
      .filter((s) => s.type !== 'ins')
      .map((s) => s.text)
      .join('');
    const newRebuilt = segs
      .filter((s) => s.type !== 'del')
      .map((s) => s.text)
      .join('');
    expect(oldRebuilt).toBe(oldText);
    expect(newRebuilt).toBe(newText);
  };

  it('emits a single same-segment for identical text', () => {
    expect(inlineWordDiff('abc', 'abc')).toEqual([{ text: 'abc', type: 'same' }]);
  });

  it('shows pure insertions as ins segments (the asdf/fgh/ghgg case)', () => {
    const oldText = '// context is available.';
    const newText = '// context is asdf fgh available. ghgg';
    const segs = inlineWordDiff(oldText, newText);
    expect(ofType(segs, 'del')).toBe('');
    expect(ofType(segs, 'ins')).toContain('asdf');
    expect(ofType(segs, 'ins')).toContain('ghgg');
    expectRoundTrip(oldText, newText);
  });

  it('shows a replaced word as del followed by ins', () => {
    const segs = inlineWordDiff('DebounceMs = 100', 'DebounceMs = 250');
    expect(segs).toContainEqual({ text: '100', type: 'del' });
    expect(segs).toContainEqual({ text: '250', type: 'ins' });
    expectRoundTrip('DebounceMs = 100', 'DebounceMs = 250');
  });

  it('handles a pure deletion (working tree emptied the hunk)', () => {
    expect(inlineWordDiff('gone', '')).toEqual([{ text: 'gone', type: 'del' }]);
  });

  it('handles a pure addition (no baseline)', () => {
    expect(inlineWordDiff('', 'added line')).toEqual([{ text: 'added line', type: 'ins' }]);
  });

  it('round-trips a multi-edit line', () => {
    expectRoundTrip('the quick brown fox', 'the slow brown cat');
  });

  it('refines a similar word replacement down to characters (the *App -> *A case)', () => {
    // Removing "pp {" from "*App {" must show as a char-level deletion after
    // the kept "*A", not as del "*App {" + ins "*A".
    const oldText = 'func NewApp() *App {';
    const newText = 'func NewApp() *A';
    const segs = inlineWordDiff(oldText, newText);

    expect(ofType(segs, 'del')).toBe('pp {');
    expect(ofType(segs, 'ins')).toBe('');
    expectRoundTrip(oldText, newText);
  });

  it('keeps a dissimilar word replacement whole (no char confetti)', () => {
    const segs = inlineWordDiff('the quick fox', 'the slow fox');

    expect(segs).toContainEqual({ text: 'quick', type: 'del' });
    expect(segs).toContainEqual({ text: 'slow', type: 'ins' });
    expectRoundTrip('the quick fox', 'the slow fox');
  });

  it('keeps a trailing-space edit on its own line (newline never joins a whitespace run)', () => {
    // A single space added at each line end must diff as two tiny ins
    // segments, not as del/ins of "\n\t" runs spanning the line break —
    // that rendered as bogus red/green blocks in the peek popup.
    const oldText = '\tctx        context.Context\n\tconfigPath string';
    const newText = '\tctx        context.Context \n\tconfigPath string ';
    const segs = inlineWordDiff(oldText, newText);

    expect(ofType(segs, 'del')).toBe('');
    expect(ofType(segs, 'ins')).toBe('  ');
    expectRoundTrip(oldText, newText);
  });
});

describe('revertLineChange', () => {
  // Baseline lines 2-3 modified: hunk fromA=1 toA=3, fromB=1 toB=3.
  const baseline = 'a\nb\nc\nd';
  const current = 'a\nB\nC\nd';
  const hunk = { fromA: 1, toA: 3, fromB: 1, toB: 3 };

  it('reverts only the clicked line inside a multi-line hunk', () => {
    // Line 2 ("B") reverts to "b"; line 3 ("C") stays.
    expect(revertLineChange(current, baseline, hunk, 2)).toEqual({
      from: 2,
      to: 3,
      insert: 'b',
    });
    expect(revertLineChange(current, baseline, hunk, 3)).toEqual({
      from: 4,
      to: 5,
      insert: 'c',
    });
  });

  it('deletes an added line that has no baseline counterpart', () => {
    // Baseline lost nothing; current inserted "x" as line 2.
    const insHunk = { fromA: 1, toA: 1, fromB: 1, toB: 2 };
    expect(revertLineChange('a\nx\nb', 'a\nb', insHunk, 2)).toEqual({
      from: 2,
      to: 4,
      insert: '',
    });
  });

  it('returns null for a line outside the hunk or a pure deletion', () => {
    expect(revertLineChange(current, baseline, hunk, 1)).toBeNull();
    expect(
      revertLineChange('a\nd', 'a\nb\nc\nd', { fromA: 1, toA: 3, fromB: 1, toB: 1 }, 2)
    ).toBeNull();
  });
});

describe('revertChangeIsSafe', () => {
  // current: 5 lines, hunk covers lines 3-4 (0-based fromB=2, toB=4).
  const cur = 'l1\nl2\nl3\nl4\nl5\n';
  const hunk = { fromA: 2, toA: 2, fromB: 2, toB: 4 };

  it('accepts a change inside the hunk lines (plus one boundary line each side)', () => {
    // Deleting lines 3-4 (chars 6..12) is exactly the hunk's span.
    expect(revertChangeIsSafe({ from: 6, to: 12, insert: '' }, hunk, cur)).toBe(true);
    // EOF/boundary handling may extend one line beyond either edge.
    expect(revertChangeIsSafe({ from: 3, to: 12, insert: '' }, hunk, cur)).toBe(true);
  });

  it('rejects a change reaching outside the hunk window (the data-loss guard)', () => {
    // A change starting at the top of the document while the hunk sits at
    // lines 3-4 would destroy unrelated content: never dispatch it.
    expect(revertChangeIsSafe({ from: 0, to: 12, insert: '' }, hunk, cur)).toBe(false);
    // Two lines past the hunk's end is beyond the one-line boundary slack.
    const six = 'l1\nl2\nl3\nl4\nl5\nl6\n';
    expect(revertChangeIsSafe({ from: 6, to: six.length, insert: '' }, hunk, six)).toBe(false);
  });

  it('accepts pure-deletion hunk re-insertions at their anchor', () => {
    const del = { fromA: 1, toA: 3, fromB: 2, toB: 2 };
    // Insertion at line 3's start (char 6), zero-width.
    expect(revertChangeIsSafe({ from: 6, to: 6, insert: 'x\ny' }, del, cur)).toBe(true);
    expect(revertChangeIsSafe({ from: 0, to: 6, insert: 'x' }, del, cur)).toBe(false);
  });
});

describe('commonIndent', () => {
  it('finds the shared leading whitespace of both texts', () => {
    expect(commonIndent('\t\tfoo()\n\t\tbar()', '\t\tfoo()\n\t\t\tbaz()')).toBe('\t\t');
  });

  it('returns empty for unindented text', () => {
    expect(commonIndent('a\nb', 'a\nc')).toBe('');
  });

  it('ignores empty lines when finding the common indent', () => {
    expect(commonIndent('  a\n\n  b', '  a\n\n  c')).toBe('  ');
  });

  it('handles an empty side (pure addition or deletion hunks)', () => {
    expect(commonIndent('', '    added')).toBe('    ');
  });
});
