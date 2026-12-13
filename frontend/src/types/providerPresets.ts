/**
 * Provider presets for the Add provider form (#322, design §5.5).
 *
 * One embedded table, no network: picking a preset fills the form and nothing
 * else. A preset never carries a key, a capability list (detection owns those)
 * or a price (they go stale).
 *
 * go-llm v0.8.0 accepts only `openai-compat` and `ollama` (`config/config.go`),
 * so every hosted preset is its provider's OpenAI-compatible endpoint. go-llm
 * trims a trailing slash and appends `/v1/models` and `/v1/chat/completions`
 * itself (`provider/openaicompat/client.go`, `openaicompat.go`), so each
 * endpoint is the documented base URL WITHOUT its `/v1`.
 *
 * Sources, checked 2026-11-07:
 * - Command Code: commandcode.ai/docs/provider (base `…/provider/v1`, keys,
 *   "Every plan except the Go plan has API access"); listing left `unknown`
 *   until a consented listing is inspected (design decision 9).
 * - OpenCode Go: a working profile's `https://opencode.ai/zen/go` (#322, #505).
 *   opencode.ai/docs/go now shows `/inference/go/...` paths whose model list
 *   does not sit under the chat prefix, so the working endpoint stays until one
 *   is checked. Keys: the same page ("Subscribe in the console, copy your API
 *   key"). Only the Go plan is a preset here.
 * - OpenRouter: openrouter.ai/docs (base `https://openrouter.ai/api/v1`, keys at
 *   openrouter.ai/keys, `GET /models` lists all models).
 * - OpenAI: developers.openai.com/api/reference (base `https://api.openai.com/v1`,
 *   keys at platform.openai.com/settings/organization/api-keys).
 * - Anthropic: platform.claude.com/docs/en/cli-sdks-libraries/libraries/openai-sdk
 *   (base `https://api.anthropic.com/v1/`; no prompt caching; "The response
 *   doesn't include Claude's thinking"; a key not scoped to a workspace needs
 *   the `anthropic-workspace-id` header, which go-llm cannot send). Live
 *   check passed 2026-11-07: claude-sonnet-5-5, workspace-scoped personal key,
 *   one tool call and its result through go-llm v0.5.0's openai-compat client.
 * - OpenRouter: not checked (no key), so it ships disabled.
 * - Gemini: its compatible API lives under `/v1beta/openai/`, so no base URL
 *   works until go-llm accepts one that carries its own version path (#322).
 * - llama.cpp: `common/common.h` `port = 9931`, host 127.0.0.1.
 * - llama-swap: its README's Homebrew and MacPorts examples `--listen localhost:8080`.
 * - Ollama: 11434 (docs.ollama.com); go-llm's ollama client appends `/api/*`.
 * - LM Studio: lmstudio.ai/docs "assume the server port is 1234".
 */

import type { APIFormat } from './golem';
import presets from '../../../internal/ai/provider_presets.json';

/**
 * What a provider's model list shows, per #495:
 * - `account`: the models this key (or this local server) can use;
 * - `catalog`: a global catalog, some of which the key's plan may not include;
 * - `none`: no model list; models are added by exact name;
 * - `unknown`: not yet checked.
 */
export type PresetListing = 'account' | 'catalog' | 'none' | 'unknown';

export interface ProviderPreset {
  /** The dropdown's option value. */
  id: string;
  label: string;
  /** The default provider name; it stays editable. Blank for Custom. */
  name: string;
  /** Null only where the preset has none to give: Custom, and disabled Gemini. */
  apiFormat: APIFormat | null;
  /** Blank only for Custom and for a disabled preset with no working endpoint. */
  endpoint: string;
  listing: PresetListing;
  /** Null for Custom: whether a key is needed is as entered. */
  keyRequired: boolean | null;
  /** Plain text saying where the provider issues keys. Shown, never fetched. */
  keyHint: string;
  /** Facts the form shows as visible text once the preset is picked. */
  notes?: readonly string[];
  /** Present on a preset that cannot be picked; shown as visible text. */
  disabledReason?: string;
}

export const CUSTOM_PRESET_ID = 'custom';

// Go embeds the same file. Coverage tests pin the allowed values and pairs.
export const PROVIDER_PRESETS = presets as readonly ProviderPreset[];

/** A display hint only. Go validates and classifies the actual destination. */
export function listingEndpoint(endpoint: string): URL | null {
  if (
    !/^https?:\/\/[^/@%]+(?:\/|$)/i.test(endpoint) ||
    /[?#\\\s]|[^\x20-\x7e]|%(?![0-9a-f]{2})/i.test(endpoint)
  )
    return null;
  // URL silently folds dot segments. The consent identity rejects them.
  if (endpoint.split('/').some((part) => /^(?:\.|%2e){1,2}$/i.test(part))) return null;
  try {
    const url = new URL(endpoint);
    return url.username || url.password ? null : url;
  } catch {
    return null;
  }
}

export function matchingPreset(endpoint: string, apiFormat: APIFormat): ProviderPreset | undefined {
  const url = listingEndpoint(endpoint);
  if (!url) return undefined;
  const base = url.origin + url.pathname.replace(/\/+$/, '');
  return PROVIDER_PRESETS.find((row) => row.endpoint === base && row.apiFormat === apiFormat);
}

export function listingKind(endpoint: string, apiFormat: APIFormat): PresetListing {
  return matchingPreset(endpoint, apiFormat)?.listing ?? 'unknown';
}
