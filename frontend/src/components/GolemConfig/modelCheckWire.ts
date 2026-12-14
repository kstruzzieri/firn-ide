import {
  contractError,
  EVIDENCE_DETAILS,
  EVIDENCE_PROBE_METHODS,
  hasOnlyKeys,
  isCleanIdentifier,
  isListingCursor,
  isOneOf,
  isRecord,
  parseSettingsProjection,
  type SettingsProjection,
} from '../../types/golem';
import { listingEndpoint, PROVIDER_PRESETS } from '../../types/providerPresets';
import type { CheckPlanResult, CheckRunResult, NamedFailure } from './modelDiscovery';

const positive = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
export function readCheckPlan(value: unknown): CheckPlanResult {
  if (!isRecord(value)) return contractError();
  const { status, plan, token, endpoint } = value;
  if (
    status === 'consent_required' &&
    hasOnlyKeys(value, ['status', 'token', 'endpoint']) &&
    isListingCursor(token) &&
    typeof endpoint === 'string' &&
    listingEndpoint(endpoint)
  )
    return { status, token, endpoint };
  if (status !== 'ready') {
    if (
      !hasOnlyKeys(value, ['status']) ||
      !isOneOf(status, [
        'explicit',
        'fresh',
        'unsupported',
        'unavailable',
        'busy',
        'plan_stale',
        'listing_required',
        'invalid',
        'save_failed',
      ] as const)
    )
      return contractError();
    return { status };
  }
  if (
    !hasOnlyKeys(value, ['status', 'plan']) ||
    !isRecord(plan) ||
    !hasOnlyKeys(plan, [
      'token',
      'host',
      'method',
      'usualRequests',
      'maxRequests',
      'maxOutputTokensPerRequest',
      'modelLoads',
      'billingPlan',
      'store',
    ])
  )
    return contractError();
  const {
    host,
    method,
    usualRequests,
    maxRequests,
    maxOutputTokensPerRequest,
    modelLoads,
    billingPlan,
    store,
  } = plan;
  if (
    !isListingCursor(plan.token) ||
    !isCleanIdentifier(host, 1024) ||
    !host ||
    /[/\\?#@\s]/u.test(host) ||
    !listingEndpoint('https://' + host) ||
    !isOneOf(method, EVIDENCE_PROBE_METHODS) ||
    !positive(usualRequests) ||
    !positive(maxRequests) ||
    maxRequests < usualRequests ||
    !(modelLoads === 0 || modelLoads === 1) ||
    !(store === 'file' || store === 'memory-only') ||
    !(positive(maxOutputTokensPerRequest) || maxOutputTokensPerRequest === 0) ||
    (method === 'ollama-show'
      ? maxOutputTokensPerRequest !== 0 || modelLoads !== 0 || billingPlan !== undefined
      : maxOutputTokensPerRequest === 0) ||
    (billingPlan !== undefined &&
      (typeof billingPlan !== 'string' ||
        !PROVIDER_PRESETS.some(
          (p) =>
            p.id === 'commandcode' &&
            p.label === billingPlan &&
            listingEndpoint(p.endpoint)?.host === host
        )))
  )
    return contractError();
  return {
    status,
    plan: {
      token: plan.token,
      host,
      method,
      usualRequests,
      maxRequests,
      maxOutputTokensPerRequest,
      modelLoads,
      store,
      ...(billingPlan ? { billingPlan } : {}),
    },
  };
}

const checkCodes = [
  'auth_failed',
  'model_refused',
  'refused',
  'rate_limited',
  'timeout',
  'unreachable',
  'server_error',
  'rejected',
  'malformed_response',
  'response_too_large',
  'destination_not_granted',
] as const;
export function readCheckRun(value: unknown): CheckRunResult {
  if (!isRecord(value)) return contractError();
  const { status, code, eligible, detail, memoryOnly } = value;
  if (
    status === 'cancelled' ||
    status === 'plan_stale' ||
    status === 'busy' ||
    status === 'unavailable'
  ) {
    if (!hasOnlyKeys(value, ['status'])) return contractError();
    return { status };
  }
  const projection = parseSettingsProjection(value.projection);
  if (
    status === 'failed' &&
    hasOnlyKeys(value, ['status', 'code', 'projection']) &&
    isOneOf(code, checkCodes)
  )
    return { status, code, projection };
  if (status === 'save_failed' && hasOnlyKeys(value, ['status', 'projection']))
    return { status, projection };
  if (
    status !== 'completed' ||
    !hasOnlyKeys(value, ['status', 'projection', 'detail', 'eligible', 'memoryOnly']) ||
    (eligible !== undefined && eligible !== true) ||
    (memoryOnly !== undefined && memoryOnly !== true) ||
    (projection.capabilityStore !== 'file' && projection.capabilityStore !== 'memory-only') ||
    (memoryOnly === true) !== (projection.capabilityStore === 'memory-only') ||
    (detail !== undefined && (!isOneOf(detail, EVIDENCE_DETAILS) || eligible))
  )
    return contractError();
  return { status, projection, eligible, detail, memoryOnly };
}

export function readNamedResult(value: unknown): SettingsProjection | NamedFailure {
  if (!isRecord(value)) return contractError();
  if (value.status === 'completed' && hasOnlyKeys(value, ['status', 'projection']))
    return parseSettingsProjection(value.projection);
  if (
    hasOnlyKeys(value, ['status']) &&
    isOneOf(value.status, ['unavailable', 'invalid', 'conflict', 'busy', 'save_failed'] as const)
  )
    return value.status;
  return contractError();
}
