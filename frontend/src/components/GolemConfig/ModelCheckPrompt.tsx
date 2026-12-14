import { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { EVIDENCE_DETAILS, type APIFormat, type ModelProjection } from '../../types/golem';
import { USE_CASE_FLOORS } from '../../types/golemConfig';
import { endpointScope } from '../../utils/golemConsentScope';
import { selectorKey } from './modelRows';
import { CapabilityContext } from './capabilityContext';
import { checkAction, checkResult, UNSAVED } from './golemModel';
import {
  useModelDiscovery,
  type CheckPlanResult,
  type CheckRunResult,
  type ModelCheckPlan,
  type ModelDiscovery,
} from './modelDiscovery';
import styles from './GolemConfig.module.css';

interface Props {
  editor: string;
  retryForce?: boolean;
  model: ModelProjection;
  useCase: string;
  apiFormat?: APIFormat;
  eligible: boolean;
  /** The strip's own button starts a check: the owner holds this model in the strip. */
  onStart: () => void;
  onUse: () => void;
  onReturn: () => void;
  prompt: boolean;
}

type State =
  | { step: 'idle' }
  | { step: 'planning'; force: boolean; challengeToken?: string; replanned?: boolean }
  | { step: 'approve'; force: boolean; token: string; endpoint: string }
  | { step: 'confirm'; force: boolean; plan: ModelCheckPlan }
  | { step: 'running'; stopping?: boolean; unconfirmed?: boolean }
  | { step: 'result'; text: string; reviewAccess?: boolean; use?: boolean; blocked?: boolean };

const planMessage: Record<
  Exclude<CheckPlanResult['status'], 'ready' | 'consent_required'>,
  string
> = {
  explicit: 'The configuration sets this model’s capabilities. A check cannot change them.',
  fresh: 'The saved answers are current. No check was sent.',
  unsupported: 'This provider cannot check the required capabilities.',
  unavailable: 'Could not prepare this check. Review the provider and capability store.',
  busy: 'Wait for the current operation to finish.',
  plan_stale: 'The provider or its key changed. Pick the model again.',
  listing_required: 'Refresh models or add this model by its exact name.',
  invalid: 'Review the model name and provider.',
  save_failed: 'Could not save destination approval. No check was sent.',
};

function PlanDescription({ plan }: { plan: ModelCheckPlan }) {
  const {
    method,
    host,
    usualRequests,
    maxRequests,
    maxOutputTokensPerRequest,
    billingPlan,
    modelLoads,
  } = plan;
  return (
    <>
      {method === 'ollama-show' ? (
        <p className={styles.golemLine}>
          Reads the model’s details from Ollama at {host}. Nothing is generated.
        </p>
      ) : (
        <>
          <p className={styles.golemLine}>
            {method === 'chat-stream-tools'
              ? 'Checks chat, streaming and tool calls with a streamed test request.'
              : 'Checks chat and streaming with a streamed test request.'}
          </p>
          <p className={styles.golemLine}>
            {`Usually ${usualRequests} request${usualRequests === 1 ? '' : 's'} to ${host}, at most ${maxRequests}, each requesting at most ${maxOutputTokensPerRequest.toLocaleString('en-US')} output token${maxOutputTokensPerRequest === 1 ? '' : 's'}.`}
          </p>
          <p className={styles.golemLine}>
            {modelLoads > 0 &&
              `May load ${modelLoads} model${modelLoads === 1 ? '' : 's'} locally. `}
            {billingPlan
              ? `Billed to your ${billingPlan} plan.`
              : 'Your provider may charge for this check.'}
          </p>
        </>
      )}
      <p className={styles.golemLine}>
        {plan.store === 'file'
          ? 'The answer is saved for Firn and the golem CLI.'
          : 'The answer is saved for this session only.'}
      </p>
    </>
  );
}

function resultMessage(
  result: CheckRunResult,
  plan: ModelCheckPlan,
  model: string,
  useCase: string
) {
  if (result.status === 'unavailable' || result.code === 'no_result')
    return 'Could not confirm the result. Review the saved answers before checking again.';
  switch (result.status) {
    case 'cancelled':
      return 'Check stopped.';
    case 'busy':
      return planMessage.busy;
    case 'save_failed':
      return UNSAVED;
    case 'plan_stale':
      return planMessage.plan_stale;
  }
  switch (result.code) {
    case 'auth_failed':
      return 'API key refused';
    case 'model_refused':
    case 'refused':
      return 'Provider refused';
    case 'rate_limited':
      return 'Could not check: rate limited · Try later';
    case 'rejected':
      return 'Provider refused the test request · Choose another model';
    case 'destination_not_granted':
      return 'Approve this destination for Golem before checking.';
  }
  if (result.status === 'failed')
    return `Could not check: no usable answer from ${plan.host} · Check again`;
  const detail = EVIDENCE_DETAILS.find((code) => code === result.detail);
  const outcome =
    detail && detail !== 'tool_called'
      ? `${checkResult({ detail, method: plan.method, requestedTokens: plan.maxOutputTokensPerRequest })} · ${checkAction({ detail })}`
      : result.eligible
        ? `${model} can ${useCase === 'agent' ? 'run Golem' : `serve ${useCase}`}.`
        : `Checked ${model}. Review the required capabilities.`;
  return result.memoryOnly ? `${outcome} Checked for this session only.` : outcome;
}

export function ModelCheckPrompt(props: Props) {
  const discovery = useModelDiscovery();
  const context = useContext(CapabilityContext);
  const { model, useCase } = props;
  const floor = USE_CASE_FLOORS.get(useCase);
  if (!discovery || !floor?.length) return null;
  if (discovery.pending.has(model.provider))
    return <p className={styles.fieldHint}>Apply or undo the provider change first.</p>;
  if (model.capabilityFacts.evidence.some((entry) => entry.source === 'explicit'))
    return <p className={styles.fieldHint}>{planMessage.explicit}</p>;
  if (props.apiFormat === 'openai-compat' && floor.includes('embed'))
    return <p className={styles.fieldHint}>{planMessage.unsupported}</p>;
  if (context?.store === 'disabled' || context?.store === 'unreadable')
    return <p className={styles.fieldCaution}>{UNSAVED}</p>;
  // An external credential observation can revoke a plan even when the
  // provider, selector and document revision all stayed the same.
  return <Check key={discovery.epoch} {...props} discovery={discovery} />;
}

function Check({
  editor,
  retryForce,
  model,
  useCase,
  eligible,
  onStart,
  onUse,
  onReturn,
  prompt,
  discovery,
}: Props & { discovery: ModelDiscovery }) {
  const context = useContext(CapabilityContext);
  const { provider, modelName } = model;
  const [state, setState] = useState<State>(
    prompt
      ? { step: 'planning', force: retryForce ?? false, replanned: retryForce !== undefined }
      : { step: 'idle' }
  );
  const [wasOpen, setWasOpen] = useState(prompt);
  if (wasOpen !== prompt) {
    setWasOpen(prompt);
    if (prompt && state.step === 'idle') setState({ step: 'planning', force: false });
  }

  const heading = useRef<HTMLHeadingElement>(null);
  const action = useRef<HTMLButtonElement>(null);
  const active = useRef<string | null>(null);
  const used = useRef(false);
  const stopped = useRef(false);
  const release = useEffectEvent(() => {
    if (active.current && !stopped.current) discovery.cancel(active.current);
    active.current = null;
  });
  useLayoutEffect(() => () => release(), []);
  useLayoutEffect(() => {
    if (state.step === 'confirm' || state.step === 'approve') heading.current?.focus();
    if (
      state.step === 'running' ||
      (state.step === 'result' && !state.use && document.activeElement === document.body)
    )
      action.current?.focus();
  }, [state]);

  // Only planning is automatic. A late plan cannot be reused after focus
  // moved to a different model, even if it completes after our cleanup.
  const prepare = useEffectEvent(
    async (intent: Extract<State, { step: 'planning' }>, signal: AbortSignal) => {
      const { force, challengeToken } = intent;
      const result = await discovery
        .plan({
          provider,
          model: modelName,
          useCase,
          force,
          ...(challengeToken ? { challengeToken } : {}),
        })
        .catch(() => ({ status: 'unavailable' }) as const);
      if (signal.aborted) {
        if (result.status === 'ready') discovery.cancel(result.plan.token);
        if (result.status === 'consent_required') discovery.cancel(result.token);
        return;
      }
      active.current = null;
      stopped.current = false;
      if (result.status === 'consent_required') {
        active.current = result.token;
        setState({ step: 'approve', force, token: result.token, endpoint: result.endpoint });
      } else if (result.status === 'ready') {
        active.current = result.plan.token;
        setState({ step: 'confirm', force, plan: result.plan });
      } else if (result.status === 'plan_stale' && !intent.replanned) {
        setState({ step: 'planning', force, replanned: true });
      } else {
        const text = planMessage[result.status];
        const blocked = ['explicit', 'unsupported', 'invalid', 'listing_required'].includes(
          result.status
        );
        setState({ step: 'result', text, blocked });
        discovery.announce(provider, text);
      }
    }
  );
  useEffect(() => {
    if (state.step !== 'planning') return;
    const controller = new AbortController();
    void Promise.resolve().then(() => {
      if (!controller.signal.aborted) return prepare(state, controller.signal);
    });
    return () => controller.abort();
  }, [state]);

  // The normal editor owns staging and Apply. Wait for its verdict on the
  // published model, even if the run reply arrived before the new projection.
  useEffect(() => {
    if (state.step === 'result' && state.use && eligible && !used.current) {
      used.current = true;
      onUse();
    }
  }, [state, eligible, onUse]);

  const dismiss = () => {
    if (state.step === 'running') return;
    if (active.current) discovery.cancel(active.current);
    active.current = null;
    setState({ step: 'idle' });
    onReturn();
  };
  const confirm = async () => {
    if (discovery.busy) return;
    if (state.step === 'approve') {
      setState({ step: 'planning', force: state.force, challengeToken: state.token });
      return;
    }
    if (state.step !== 'confirm') return;
    const { plan, force } = state;
    used.current = false;
    stopped.current = false;
    setState({ step: 'running' });
    const result: CheckRunResult = await discovery
      .run(plan.token, { editor, selector: selectorKey(model), force })
      .catch(() => ({ status: 'unavailable' }) as const);
    if (active.current !== plan.token) return;
    active.current = null;
    // A reply may cross Stop after the library committed its answer. Keep
    // that evidence in the page, but never assign a stopped choice.
    if (!stopped.current && result.status === 'plan_stale') {
      setState({ step: 'planning', force, replanned: true });
      return;
    }
    const text =
      stopped.current && result.status === 'completed'
        ? 'The check finished before it could be stopped. The model was not changed.'
        : resultMessage(result, plan, modelName, useCase);
    const reviewAccess = ['auth_failed', 'refused', 'model_refused'].includes(result.code ?? '');
    const use =
      !stopped.current &&
      !force &&
      result.status === 'completed' &&
      result.eligible &&
      !result.code &&
      (!result.detail || result.detail === 'tool_called');
    setState({ step: 'result', text, reviewAccess, use });
    discovery.announce(provider, reviewAccess ? `${text} · Review access` : text);
  };

  if (state.step === 'idle' || state.step === 'result') {
    const checked = model.capabilityFacts.evidence.some(
      (e) => e.source === 'probe' || e.lastAttempt || e.lastCheck || e.stale
    );
    const force = eligible || checked || state.step === 'result';
    return (
      <div>
        {state.step === 'result' && (
          <p className={styles.golemLine}>
            {state.reviewAccess && context?.reviewAccess ? (
              <>
                <span>{state.text}</span> ·{' '}
                <button
                  type="button"
                  ref={action}
                  className={`${styles.button} ${styles.small} ${styles.quiet}`}
                  onClick={() => context.reviewAccess?.(provider)}
                >
                  Review access<span className={styles.srOnly}>{` for ${provider}`}</span>
                </button>
              </>
            ) : (
              state.text
            )}
          </p>
        )}
        {!discovery.busy && !(state.step === 'result' && state.blocked) && (
          <button
            type="button"
            ref={
              state.step === 'result' && state.reviewAccess && context?.reviewAccess
                ? undefined
                : action
            }
            className={`${styles.button} ${styles.small}`}
            onClick={() => {
              onStart();
              setState({ step: 'planning', force });
            }}
          >
            {force
              ? checked || state.step === 'result'
                ? 'Check again…'
                : 'Re-check this model…'
              : 'Check and use…'}
          </button>
        )}
      </div>
    );
  }
  if (state.step === 'running') {
    return (
      <div
        className={styles.golemLine}
        onKeyDown={(e) => {
          if (e.key === 'Escape') e.stopPropagation();
        }}
      >
        {state.unconfirmed
          ? 'Could not confirm Stop. Waiting for the check result.'
          : state.stopping
            ? 'Stopping check…'
            : `Checking ${modelName}…`}{' '}
        <button
          type="button"
          ref={action}
          className={styles.button}
          aria-disabled={state.stopping}
          onClick={() => {
            if (state.stopping || !active.current) return;
            stopped.current = true;
            const token = active.current;
            setState({ step: 'running', stopping: true });
            void discovery.cancel(token).then((confirmed) => {
              if (!confirmed && active.current === token) {
                setState({ step: 'running', stopping: true, unconfirmed: true });
                discovery.announce(
                  provider,
                  'Could not confirm Stop. Waiting for the check result.'
                );
              }
            });
          }}
        >
          Stop
        </button>
      </div>
    );
  }
  return (
    <div
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          dismiss();
        }
      }}
    >
      {state.step === 'planning' ? (
        <p className={styles.golemLine}>Preparing check…</p>
      ) : (
        <>
          <h4 tabIndex={-1} ref={heading} className={styles.grantTitle}>
            {state.step === 'approve' ? 'Approve destination for Golem' : `Check ${modelName}`}
          </h4>
          {state.step === 'approve' ? (
            <p className={styles.golemLine}>
              {provider} · {state.endpoint}. {endpointScope(modelName)} You’ll confirm the check
              separately.
            </p>
          ) : (
            <PlanDescription plan={state.plan} />
          )}
        </>
      )}
      <div className={styles.editorFooter}>
        {state.step !== 'planning' && (
          <button
            type="button"
            className={`${styles.button} ${styles.primary}`}
            disabled={discovery.busy}
            onClick={confirm}
          >
            {state.step === 'approve'
              ? 'Approve for Golem'
              : state.force
                ? 'Check again'
                : 'Check and use'}
          </button>
        )}
        <button type="button" data-model-check-cancel className={styles.button} onClick={dismiss}>
          Cancel
        </button>
      </div>
    </div>
  );
}
