import { parseApprovalSnapshot } from '../../golem/approvals';

const identity = { repoEpoch: 1, workspaceId: 'ws', conversationId: 'chat', runId: 'run' };
const evidence = {
  operation: 'edit',
  path: '"docs/one.txt"',
  detail: 'Final newline added.',
  warning: '',
  diff: '@@ -1,1 +1,1 @@\n- "old"\n+ "new\\n"',
};
const pending = { identity, id: 'a', deadline: Date.now() + 10000, canGrant: true, evidence };
const snapshot = { revision: 1, granted: false, pending, outcomes: [] };
const withEvidence = (change: Partial<typeof evidence>) =>
  parseApprovalSnapshot({
    ...snapshot,
    pending: { ...pending, evidence: { ...evidence, ...change } },
  });

it('accepts only complete, bounded printable evidence and counts JSON escaping like Go', () => {
  expect(parseApprovalSnapshot(snapshot)).toEqual(snapshot);
  const remaining = 65536 - JSON.stringify(evidence).length;
  const exact = '&'.repeat(Math.floor(remaining / 6)) + 'x'.repeat(remaining % 6);
  expect(withEvidence({ warning: exact })).not.toBeNull();
  expect(withEvidence({ warning: exact + 'x' })).toBeNull();
  expect(withEvidence({ warning: 'a\n'.repeat(393) + 'a' })).not.toBeNull();
  expect(withEvidence({ warning: 'a\n'.repeat(394) + 'a' })).toBeNull();
  for (const change of [
    { operation: 'command' },
    { operation: 'promote' },
    { path: 'unquoted' },
    { path: '"one" "two"' },
    { detail: '' },
    { diff: '' },
    { diff: '\x1b]8;;spoofed' },
    { diff: '+ "invisible\u200d"' },
    { warning: 'bidi\u202e' },
    { path: '"a\nb"' },
  ]) {
    expect(withEvidence(change)).toBeNull();
  }
});

it('accepts complete unified hunks and rejects omitted, overlapping and damaged rows', () => {
  const diff =
    '@@ -2,2 +2,3 @@\n  "old\\n"\n- "line\\n"\n+ "one\\n"\n+ "two\\n"\n@@ -19,1 +20,1 @@\n- "end"\n+ "new"';
  expect(withEvidence({ diff })).not.toBeNull();
  expect(withEvidence({ diff: '@@ -1,1 +0,0 @@\n- "only"' })).not.toBeNull();
  for (const broken of [
    diff.replace('+ "two\\n"\n', ''),
    diff.replace('-19,1', '-2,1'),
    diff.replace('+20,1', '+19,1'),
    diff.replace('  "old\\n"', '  "old\u202e\\n"'),
    '- "old"\n+ "new"',
    '@@ -1,1 +1,1 @@\n  "unchanged"',
  ])
    expect(withEvidence({ diff: broken })).toBeNull();
});

it('requires explicit outcomes and one bounded history with unique decisions', () => {
  const item = { identity, id: 'r', number: 1, operation: 'create', outcome: 'expired' };
  const archived = { ...snapshot, history: [item] };
  expect(parseApprovalSnapshot(archived)).toEqual(archived);
  for (const change of [
    { outcomes: null },
    { outcomes: undefined },
    { history: null },
    { outcomes: [item] },
    { history: [{ ...item, number: 0 }] },
    { history: Array.from({ length: 33 }, (_, i) => ({ ...item, number: i + 1, id: String(i) })) },
  ])
    expect(parseApprovalSnapshot({ ...archived, ...change })).toBeNull();
});

it('requires every promotion fact, the exact parent, and the entire escaped addition', () => {
  const diff = '+ "one\\n"\n+ "two"';
  const promotion = {
    id: 'scr-0123456789abcdef0123456789abcdef',
    parent: '"docs"',
    createOnly: true,
    size: 7,
    mode: '0640',
    hash: 'a'.repeat(64),
    diffBytes: diff.length,
  };
  const parse = (facts: unknown, change = diff, canGrant = false) =>
    parseApprovalSnapshot({
      ...snapshot,
      pending: {
        ...pending,
        canGrant,
        evidence: {
          ...evidence,
          operation: 'promote',
          detail: 'Result is 7 bytes (no final newline).',
          diff: change,
          promotion: facts,
        },
      },
    });
  expect(parse(promotion)).not.toBeNull();
  for (const key of Object.keys(promotion)) {
    const incomplete = Object.fromEntries(
      Object.entries(promotion).filter(([name]) => name !== key)
    );
    expect(parse(incomplete)).toBeNull();
  }
  for (const change of [
    { createOnly: false },
    { parent: '"other"' },
    { mode: '7777' },
    { size: 6 },
    { id: 'unknown' },
    { hash: 'abc' },
  ]) {
    expect(parse({ ...promotion, ...change })).toBeNull();
  }
  expect(parse(promotion, '+ "one\\n"')).toBeNull();
  expect(parse(promotion, diff, true)).toBeNull();
});
