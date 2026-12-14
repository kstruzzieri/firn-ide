/**
 * #490: what the Golem model row and its picker say about a model, in words.
 *
 * The picker's groups come from ONE function, `golemModelVerdict`, over the
 * per-card verdict the agent route editor already computes (`shortfalls`:
 * agent's floor plus whatever else the change would gate). #493 pins that
 * verdict to Apply's gates with a shared fixture; it reuses this function.
 *
 * [#459] Every answer comes from go-llm's evidence: yes, no, or not verified.
 * Not verified is never "no", and Apply refuses it all the same.
 */

import {
  CAPABILITY_NAMES,
  type CapabilityEvidence,
  type CapabilityName,
  type ModelProjection,
  type ProviderClassification,
} from '../../types/golem';
import {
  USE_CASE_FLOORS,
  type CapabilityAnswers,
  type FloorShortfall,
} from '../../types/golemConfig';

/** The use case Golem chat and commit messages run through. */
export const GOLEM_USE_CASE = 'agent';

/** What a model must do to run Golem: agent's floor. */
export const GOLEM_FLOOR: readonly CapabilityName[] = USE_CASE_FLOORS.get(GOLEM_USE_CASE) ?? [];

export type GolemModelVerdict = { eligible: true } | { eligible: false; reason: string };

/** "Tool support not verified", "Streaming not verified": a missing answer, by capability. */
export const NOT_VERIFIED: Record<CapabilityName, string> = {
  chat: 'Chat not verified',
  generate: 'Generation not verified',
  stream: 'Streaming not verified',
  embed: 'Embedding not verified',
  tool_call: 'Tool support not verified',
  thinking: 'Thinking not verified',
  insert: 'Insert not verified',
};

/**
 * Whether a card can run Golem, and if not, why, as visible text: the fact
 * for an answer no source has given ("Tool support not verified"), or what a
 * definite no means ("Can't stream").
 */
export function golemModelVerdict(
  model: Pick<ModelProjection, 'modelName' | 'type'> &
    Partial<Pick<ModelProjection, 'capabilityFacts'>>,
  short: readonly FloorShortfall[],
  moved = false
): GolemModelVerdict {
  if (short.length === 0) return { eligible: true };
  // The card's own type says why chat is short, in the words its answer
  // earns: "can't" only for a source's no, "not verified" when nothing has
  // answered (the type answers only what it can do). When chat is not short
  // (a dense role on the same model answers it), the reason is what is.
  const chat = short.find((shortfall) => shortfall.cap === 'chat');
  if (
    model.type === 'embedding' &&
    chat !== undefined &&
    (!chat.unverified || short.every((item) => item.unverified))
  )
    return {
      eligible: false,
      reason:
        chat.unverified === true
          ? 'Embedding model: chat not verified'
          : "Embedding model: can't chat",
    };
  const byCap = new Map(short.map((shortfall) => [shortfall.cap, shortfall]));
  const reason = CAPABILITY_NAMES.flatMap((cap) => {
    const shortfall = byCap.get(cap);
    if (shortfall === undefined) return [];
    if (shortfall.unverified === true)
      return [
        unverified(
          cap,
          moved
            ? undefined
            : model.capabilityFacts?.evidence.find((entry) => entry.capability === cap)
        ),
      ];
    return [
      cap === 'tool_call'
        ? 'No tool support'
        : cap === 'chat' || cap === 'stream'
          ? `Can't ${cap}`
          : `Missing ${cap}`,
    ];
  }).join(' · ');
  return { eligible: false, reason };
}

/** A check's bounded finding. A cut-off reports a finish reason, not a token count. */
export function checkResult(
  entry: Pick<CapabilityEvidence, 'detail' | 'method' | 'requestedTokens'>
): string {
  switch (entry.detail) {
    case 'tool_ignored':
    case 'tool_not_called':
      return 'Test returned no tool call';
    case 'cut_off':
      return entry.requestedTokens === undefined
        ? 'Test reply was cut off at the token limit'
        : `Test reply was cut off at ${entry.requestedTokens.toLocaleString('en-US')} tokens`;
    case 'request_rejected':
      return 'Provider refused the test request';
    case 'tool_call_invalid':
      return 'Test returned an unusable tool call';
    default:
      return entry.method === 'ollama-show'
        ? 'Ollama did not report this capability'
        : 'Last check got no usable answer';
  }
}

export const UNSAVED =
  'Not saved, so Firn cannot use it yet. Check again when the store is available.';

export function checkAction(entry: Pick<CapabilityEvidence, 'detail'>): string {
  switch (entry.detail) {
    case 'tool_ignored':
    case 'tool_not_called':
      return 'Check again or choose another model';
    case 'request_rejected':
    case 'cut_off':
    case 'tool_call_invalid':
      return 'Choose another model';
    default:
      return 'Check again';
  }
}

function unverified(cap: CapabilityName, entry?: CapabilityEvidence): string {
  if (entry?.unsaved) return UNSAVED;
  if (entry?.state === 'inconclusive') return `${checkResult(entry)} · ${checkAction(entry)}`;
  return NOT_VERIFIED[cap];
}

/** A draft can change a verdict. Only attribute the answer to a saved source
 * when the actual saved answer agrees with the one being shown. */
export function missingSource(cap: CapabilityName, entry?: CapabilityEvidence): string {
  if (!entry || entry.state !== 'no' || entry.unsaved) return '';
  const hint =
    entry.source === 'explicit' ? `. Add ${cap} to capabilities if the model supports it.` : '';
  return `${sourceWords(entry)}${hint}`;
}

/** The summary describes the prospective masks. Details always names the saved evidence. */
export function golemSummary(
  answers: CapabilityAnswers,
  evidence: readonly CapabilityEvidence[] = [],
  required: readonly CapabilityName[] = GOLEM_FLOOR
): string {
  const byCap = new Map(evidence.map((entry) => [entry.capability, entry]));
  const warnings: string[] = [];
  const plainYes: CapabilityName[] = [];
  const now = new Date();
  for (const cap of required) {
    if (!answers.caps.includes(cap)) continue;
    const entry = byCap.get(cap);
    if (entry?.flag?.cause === 'run_refused') {
      const { at, status } = entry.flag;
      const day = at && evidenceDate(at, now)?.date.slice(5);
      warnings.push(
        `${cap}: yes, but a run${day ? ` on ${day}` : ''} was refused${status ? ` (${status})` : ''}`
      );
    } else if (entry?.state === 'yes' && entry.stale === true) {
      const age = entry.checkedAt && evidenceDate(entry.checkedAt, now)?.age;
      const when = age ? `${sourceWords(entry)} ${age}, ` : '';
      warnings.push(`${cap}: yes, ${when}may have changed${age ? ' · Check again' : ''}`);
    } else {
      plainYes.push(cap);
    }
  }
  const parts = required
    .filter((cap) => !answers.caps.includes(cap))
    .map((cap) => {
      const entry = byCap.get(cap);
      if (answers.knownCaps.includes(cap)) {
        const source = missingSource(cap, entry);
        return `${cap}: no${source ? `, ${source}` : ''}`;
      }
      const text = unverified(cap, entry);
      return entry?.unsaved || entry?.state === 'inconclusive' ? `${cap}: ${text}` : text;
    });
  parts.push(...warnings);
  if (plainYes.length > 0) parts.push(`${plainYes.join(', ')}: yes`);
  return parts.join(' · ');
}

export function sourceWords(entry: CapabilityEvidence): string {
  switch (entry.source) {
    case 'explicit':
      return entry.state === 'yes'
        ? 'listed in the configuration'
        : 'not listed in the configuration';
    case 'probe':
      return 'checked';
    case 'observed':
      return 'seen in a run';
    case 'provider':
      return entry.method === 'ollama-show' ? 'reported by Ollama' : 'reported by the provider';
    case 'catalog':
      return 'in the model catalog';
    case 'type': {
      const types = entry.method?.startsWith('type:')
        ? entry.method.slice(5).replace(/\+/g, ', ')
        : '';
      return types === '' ? 'assumed from the model type' : `assumed from type ${types}`;
    }
    default:
      return 'no source has answered';
  }
}

/** Local calendar days, even over a daylight-saving change. Never give clock skew a negative age. */
export function evidenceDate(at: string, now: Date): { age: string; date: string } | null {
  const then = new Date(at);
  if (!Number.isFinite(then.getTime())) return null;
  const day = (d: Date) => {
    const utc = new Date(0);
    utc.setUTCFullYear(d.getFullYear(), d.getMonth(), d.getDate());
    return utc.getTime();
  };
  const days = (day(now) - day(then)) / 86_400_000;
  const minutes = Math.floor((now.getTime() - then.getTime()) / 60_000);
  const date = `${String(then.getFullYear()).padStart(4, '0')}-${String(then.getMonth() + 1).padStart(2, '0')}-${String(then.getDate()).padStart(2, '0')}`;
  if (minutes < 1) return { age: 'just now', date };
  if (minutes < 60) return { age: `${minutes} minute${minutes === 1 ? '' : 's'} ago`, date };
  if (days < 1) return { age: 'today', date };
  return { age: days === 1 ? 'yesterday' : `${days} days ago`, date };
}

/** The chat panel's own badge words for where a model runs. */
export const CLASSIFICATION_LABEL: Record<ProviderClassification, string> = {
  local: 'Local',
  remote: 'Remote',
  unknown: 'Unknown',
};
