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
export interface ModelDiscovery {
  choices: readonly ModelProjection[];
  pending: ReadonlySet<string>;
  busy: boolean;
  checking?: boolean;
  loading: boolean;
  epoch: number;
  addName: (provider: string, model: string) => Promise<boolean>;
  plan: (req: {
    provider: string;
    model: string;
    useCase: string;
    force: boolean;
    challengeToken?: string;
  }) => Promise<CheckPlanResult>;
  run: (token: string) => Promise<CheckRunResult>;
  cancel: (token: string) => void;
  announce: (provider: string, text: string) => void;
}

export const ModelDiscoveryContext = createContext<ModelDiscovery | null>(null);
export const useModelDiscovery = () => useContext(ModelDiscoveryContext);
