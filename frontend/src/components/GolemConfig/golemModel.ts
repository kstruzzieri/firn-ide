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
const NOT_VERIFIED: Record<CapabilityName, string> = {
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
  model: ModelProjection,
  short: readonly FloorShortfall[]
): GolemModelVerdict {
  if (short.length === 0) return { eligible: true };
  // The card's own type says why chat is short, in the words its answer
  // earns: "can't" only for a source's no, "not verified" when nothing has
  // answered (the type answers only what it can do). When chat is not short
  // (a dense role on the same model answers it), the reason is what is.
  const chat = short.find((shortfall) => shortfall.cap === 'chat');
  if (model.type === 'embedding' && chat !== undefined)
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
    if (shortfall.unverified === true) return [NOT_VERIFIED[cap]];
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

/**
 * The detail strip's one-line summary over Golem's floor: a needed answer
 * that is not a plain yes leads, then the yeses grouped. It names no source.
 */
export function golemSummary(answers: CapabilityAnswers): string {
  const yes = GOLEM_FLOOR.filter((cap) => answers.caps.includes(cap));
  const parts = GOLEM_FLOOR.filter((cap) => !answers.caps.includes(cap)).map((cap) =>
    answers.knownCaps.includes(cap) ? `${cap}: no` : `${cap}: not verified`
  );
  if (yes.length > 0) parts.push(`${yes.join(', ')}: yes`);
  return parts.join(' · ');
}

/** One row of Details: a capability, its answer and where it came from. */
export interface CapabilityAnswer {
  cap: CapabilityName;
  answer: string;
  source: string;
}

/** Where an answer came from, in words. */
function sourceWords(entry: CapabilityEvidence): string {
  switch (entry.source) {
    case 'explicit':
      return entry.state === 'yes'
        ? 'listed in the configuration'
        : 'not listed in the configuration';
    case 'probe':
      return entry.method === 'chat-stream-tools' || entry.method === 'chat-stream'
        ? 'checked with a streamed test request'
        : 'checked with a test request';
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
    case 'history':
      return entry.history === undefined
        ? 'not counted: an earlier check'
        : `not counted: checked earlier under provider ${entry.history.provider}`;
    default:
      return 'no source has answered';
  }
}

/** What an inconclusive check found, by its bounded detail code. */
const INCONCLUSIVE: Partial<Record<NonNullable<CapabilityEvidence['detail']>, string>> = {
  tool_ignored: 'test returned no tool call',
  tool_not_called: 'test returned no tool call',
  cut_off: 'test reply was cut off',
  request_rejected: 'provider refused the test request',
  check_failed: 'last check got no usable answer',
  tool_call_invalid: 'test returned an unusable tool call',
};

/** An answer as a word: yes, no, not verified, or what an inconclusive check found. */
function answerWords(entry: CapabilityEvidence): string {
  if (entry.unsaved === true) return 'not saved, so Firn cannot use it yet';
  switch (entry.state) {
    case 'yes':
      return entry.stale === true ? 'yes, may have changed' : 'yes';
    case 'no':
      return 'no';
    case 'inconclusive':
      return (entry.detail && INCONCLUSIVE[entry.detail]) ?? 'last check settled nothing';
    default:
      return 'not verified';
  }
}

/**
 * Details for a card: every capability, its answer, and where it came from,
 * from go-llm's evidence (#459). Every card naming the same model shares one
 * explanation, so there is nothing to reconcile across them.
 */
export function capabilityAnswers(card: ModelProjection): CapabilityAnswer[] {
  return card.capabilityFacts.evidence.map((entry) => ({
    cap: entry.capability,
    answer: answerWords(entry),
    source: sourceWords(entry),
  }));
}

/** The chat panel's own badge words for where a model runs. */
export const CLASSIFICATION_LABEL: Record<ProviderClassification, string> = {
  local: 'Local',
  remote: 'Remote',
  unknown: 'Unknown',
};
