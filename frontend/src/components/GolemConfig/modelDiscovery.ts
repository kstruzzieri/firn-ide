import { createContext, useContext } from 'react';
import type { ModelProjection, SettingsProjection } from '../../types/golem';

export interface ModelCheckPlan {
  token: string;
  host: string;
  method: 'chat-stream' | 'chat-stream-tools' | 'ollama-show';
  usualRequests: number;
  maxRequests: number;
  maxOutputTokensPerRequest: number;
  modelLoads: number;
  billingPlan?: string;
  store: 'file' | 'memory-only';
}

export type CheckPlanResult =
  | { status: 'ready'; plan: ModelCheckPlan }
  | { status: 'consent_required'; token: string; endpoint: string }
  | {
      status:
        | 'explicit'
        | 'fresh'
        | 'unsupported'
        | 'unavailable'
        | 'busy'
        | 'plan_stale'
        | 'listing_required'
        | 'invalid'
        | 'save_failed';
    };
export interface CheckRunResult {
  status:
    | 'completed'
    | 'cancelled'
    | 'plan_stale'
    | 'unavailable'
    | 'busy'
    | 'save_failed'
    | 'failed';
  eligible?: boolean;
  code?: string;
  detail?: string;
  memoryOnly?: boolean;
  projection?: SettingsProjection;
}
export type NamedFailure =
  | 'invalid'
  | 'busy'
  | 'save_failed'
  | 'unavailable'
  | 'conflict'
  | 'no_result';
export interface RetryCheck {
  editor: string;
  selector: string;
  force: boolean;
}
export interface ModelDiscovery {
  retryCheck?: RetryCheck;
  choices: readonly ModelProjection[];
  pending: ReadonlySet<string>;
  busy: boolean;
  checking?: boolean;
  loading: boolean;
  epoch: number;
  addName: (provider: string, model: string) => Promise<'completed' | NamedFailure>;
  plan: (req: {
    provider: string;
    model: string;
    useCase: string;
    force: boolean;
    challengeToken?: string;
  }) => Promise<CheckPlanResult>;
  run: (token: string, retryCheck: RetryCheck) => Promise<CheckRunResult>;
  cancel: (token: string) => Promise<boolean>;
  announce: (provider: string, text: string) => void;
}

export const ModelDiscoveryContext = createContext<ModelDiscovery | null>(null);
export const useModelDiscovery = () => useContext(ModelDiscoveryContext);
