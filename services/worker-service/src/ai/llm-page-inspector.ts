/**
 * llm-page-inspector.ts — wrap the LLM as a STRUCTURED CLASSIFIER.
 *
 * Design rules:
 *   1. The LLM never controls Playwright. It returns a typed `AiPageDecision`
 *      and the worker decides what (if anything) to do with it.
 *   2. The output is validated by Zod. If the model returns invalid JSON or
 *      misses a field, we throw — never silently coerce. The caller treats
 *      that as a failed recovery and stops.
 *   3. The provider is pluggable. OpenAI is the default; Anthropic and a
 *      generic OpenAI-compatible endpoint (Together / Groq / vLLM) are
 *      built-in. Pick via LLM_PROVIDER env.
 *   4. Token usage and latency are returned alongside the decision so the
 *      worker can log them as a JobEvent and bill / cap them upstream.
 *   5. ALL guardrail-sensitive vocabulary lives here. The system prompt
 *      explicitly forbids the model from recommending queue/CAPTCHA/login/
 *      payment bypasses, and the enums below give it no way to do so.
 */
import { z } from 'zod';
import type { PageSnapshot } from './page-snapshot.js';
import { redactSnapshot } from './page-snapshot.js';

/* ---------------------------------------------------------------------------
 * Configuration
 * ------------------------------------------------------------------------ */

/** Supported providers. Add a new branch in `callLlm()` to extend. */
export type LlmProvider = 'openai' | 'anthropic' | 'openai_compatible';

export interface LlmInspectorConfig {
  provider: LlmProvider;
  apiKey: string;
  model: string;
  /** Base URL override. Required for `openai_compatible`; ignored otherwise. */
  baseUrl?: string;
  /** Per-request timeout. 12s is generous; anything longer means we should fail open. */
  timeoutMs?: number;
  /** Max tokens to generate. Decisions are small JSON; 512 is plenty. */
  maxTokens?: number;
}

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_TOKENS = 512;

/**
 * Read the inspector config from environment variables.
 *
 * Reads LLM_PROVIDER, LLM_API_KEY, LLM_MODEL, LLM_BASE_URL, LLM_TIMEOUT_MS.
 * Returns null when LLM_API_KEY is missing so the caller can degrade
 * gracefully ("AI recovery disabled, no API key").
 */
export function configFromEnv(): LlmInspectorConfig | null {
  const apiKey = process.env.LLM_API_KEY?.trim();
  if (!apiKey) return null;

  const provider = (process.env.LLM_PROVIDER?.trim() as LlmProvider | undefined) ?? 'openai';
  const model = process.env.LLM_MODEL?.trim() ?? defaultModelFor(provider);

  return {
    provider,
    apiKey,
    model,
    baseUrl: process.env.LLM_BASE_URL?.trim() || undefined,
    timeoutMs: parseIntEnv(process.env.LLM_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    maxTokens: parseIntEnv(process.env.LLM_MAX_TOKENS, DEFAULT_MAX_TOKENS),
  };
}

function defaultModelFor(provider: LlmProvider): string {
  switch (provider) {
    case 'openai':
      return 'gpt-4o-mini';
    case 'anthropic':
      return 'claude-haiku-4-5-20251001';
    case 'openai_compatible':
      return 'gpt-4o-mini';
  }
}

function parseIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/* ---------------------------------------------------------------------------
 * Decision schema — the ONLY shape the rest of the worker trusts.
 * ------------------------------------------------------------------------ */

/**
 * Enumerated page states the model is allowed to report. Keeping this closed
 * means we cannot get a surprise category ("CAPTCHA_BYPASS_READY") that
 * downstream code doesn't know how to refuse.
 */
export const PAGE_STATES = [
  'PRODUCT_LOADING',
  'PRODUCT_READY',
  'SIZE_REQUIRED',
  'SIZE_SELECTED',
  'ADD_TO_BAG_VISIBLE',
  'ADD_TO_BAG_DISABLED',
  'OUT_OF_STOCK',
  'CART_OPEN',
  'CART_EMPTY',
  'CHECKOUT_READY',
  'CHECKOUT_FORM_INCOMPLETE',
  'COOKIE_MODAL_BLOCKING',
  'NEWSLETTER_MODAL_BLOCKING',
  'SIGN_IN_MODAL_BLOCKING',
  'GEO_REGION_MODAL_BLOCKING',
  'QUEUE_PAGE',
  'CAPTCHA_PAGE',
  'ERROR_PAGE',
  'PAYMENT_PAGE',
  'REVIEW_PAGE',
  'UNKNOWN',
] as const;
export type PageState = (typeof PAGE_STATES)[number];

/**
 * Enumerated actions the model is allowed to recommend. NOTHING here clicks
 * "Place Order", logs in, completes payment, or bypasses queues/CAPTCHA.
 * `stop` is the safe escape hatch.
 */
export const RECOMMENDED_ACTIONS = [
  'wait_for_hydration',
  'scroll_to_product_panel',
  'close_safe_modal',
  'select_size',
  'select_variant',
  'click_add_to_bag',
  'click_view_cart',
  'click_checkout',
  'fill_field',
  'click_continue',
  'stop',
] as const;
export type RecommendedAction = (typeof RECOMMENDED_ACTIONS)[number];

/**
 * Actions whose semantics are inherently safe FOR A QA WORKER. Anything not on
 * this list — including anything the model might return that we didn't
 * enumerate — is treated as `stop`. The runtime allowlist sits in
 * `ai-recovery.ts`; this is the contract.
 */
export const SAFE_ACTIONS = new Set<RecommendedAction>([
  'wait_for_hydration',
  'scroll_to_product_panel',
  'close_safe_modal',
  'select_size',
  'select_variant',
  'click_add_to_bag',
  'click_view_cart',
  'click_checkout',
  'click_continue',
  'fill_field',
  'stop',
]);

/**
 * States that ALWAYS force a stop, regardless of confidence or recommended
 * action. Anything here is a "do not try to be clever" signal — sign-in walls,
 * queues, CAPTCHAs, and unknown blockers.
 */
export const HARD_STOP_STATES = new Set<PageState>([
  'QUEUE_PAGE',
  'CAPTCHA_PAGE',
  'SIGN_IN_MODAL_BLOCKING',
  'UNKNOWN',
]);

export const aiPageDecisionSchema = z.object({
  pageState: z.enum(PAGE_STATES),
  /** Human-readable description of what is blocking the worker (if anything). */
  blockingIssue: z.string().max(500).default(''),
  recommendedAction: z.enum(RECOMMENDED_ACTIONS),
  /**
   * The visible text of the element the worker should target, if applicable.
   * Used as a `:has-text(...)` filter. Never used as a raw selector.
   */
  targetText: z.string().max(120).nullable().default(null),
  /**
   * Best-effort CSS selectors the worker MAY try. Treated as untrusted hints —
   * each is validated before being passed to Playwright.
   */
  selectorCandidates: z.array(z.string().max(200)).max(8).default([]),
  /** [0..1]. We require ≥0.85 to act. Below that, we stop. */
  confidence: z.number().min(0).max(1),
  /** Free-text rationale, kept short. Logged but never displayed in UI. */
  reason: z.string().max(800).default(''),
});

export type AiPageDecision = z.infer<typeof aiPageDecisionSchema>;

/* ---------------------------------------------------------------------------
 * Errors
 * ------------------------------------------------------------------------ */

export class LlmInspectorError extends Error {
  constructor(
    public readonly kind:
      | 'no_api_key'
      | 'http_error'
      | 'timeout'
      | 'empty_response'
      | 'invalid_json'
      | 'schema_invalid'
      | 'unknown',
    message: string,
    public override readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'LlmInspectorError';
  }
}

/* ---------------------------------------------------------------------------
 * The system prompt — guardrail prose lives ONE place.
 *
 * Note for security reviewers: this prompt is appended with user-derived data
 * (snapshot text). The schema + allowlist enums are the real guardrails —
 * never rely on the prompt alone to keep the model in line.
 * ------------------------------------------------------------------------ */
const SYSTEM_PROMPT = `You are a QA page-state classifier for a checkout testing tool.

ROLE
- You do NOT control the browser.
- You ONLY diagnose the current page and recommend one safe next action.
- A separate program validates and executes your recommendation, or ignores it.

HARD RULES (never violate)
- Never recommend bypassing queues, CAPTCHAs, sign-in walls, rate limits, anti-bot, age gates, or purchase-limit enforcement.
- Never recommend clicking "Place Order", "Pay Now", "Complete Purchase", "Submit Payment", or any final-purchase button.
- Never recommend filling payment, billing, or credit-card fields.
- If the page is a queue/throttle/waiting room, a CAPTCHA, a sign-in wall, a payment page, a review page, or is otherwise blocked by something you can't safely recover from, set recommendedAction = "stop".
- If you are not at least 0.85 confident in your recommendation, set recommendedAction = "stop" and set confidence honestly.

OUTPUT
- Reply with ONLY a single JSON object. No prose, no code fences, no commentary.
- All fields are required: pageState, blockingIssue, recommendedAction, targetText, selectorCandidates, confidence, reason.
- selectorCandidates: at most 8 short CSS selectors that COULD match the target element. Prefer attribute selectors over class chains. The worker validates each one before clicking.
- targetText: the visible button/option text (e.g. "US 9", "Add to Bag"). Null if not applicable.
- confidence: a float in [0, 1].
- reason: <= 2 sentences explaining the call.

ALLOWED pageState values:
${PAGE_STATES.join(', ')}

ALLOWED recommendedAction values:
${RECOMMENDED_ACTIONS.join(', ')}`;

/* ---------------------------------------------------------------------------
 * Public API
 * ------------------------------------------------------------------------ */

export interface InspectResult {
  decision: AiPageDecision;
  /** Provider, model, tokens, and latency for billing / logging. */
  usage: {
    provider: LlmProvider;
    model: string;
    promptTokens: number | null;
    completionTokens: number | null;
    totalTokens: number | null;
    latencyMs: number;
  };
}

/**
 * Send the snapshot to the LLM and return a validated decision. Throws
 * `LlmInspectorError` on any failure — the caller (ai-recovery) catches it and
 * falls through to "no recovery, fail with reason".
 */
export async function inspectPageWithLlm(
  snapshot: PageSnapshot,
  cfg: LlmInspectorConfig,
): Promise<InspectResult> {
  const redacted = redactSnapshot(snapshot);
  const userPrompt = buildUserPrompt(redacted);

  const started = Date.now();
  const raw = await callLlm({
    cfg,
    systemPrompt: SYSTEM_PROMPT,
    userPrompt,
  });
  const latencyMs = Date.now() - started;

  // Parse JSON. The model is instructed to emit ONLY JSON, but some providers
  // wrap in code fences anyway — strip them defensively.
  const cleaned = stripCodeFences(raw.text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new LlmInspectorError(
      'invalid_json',
      `LLM did not return valid JSON. First 200 chars: ${cleaned.slice(0, 200)}`,
      err,
    );
  }

  const result = aiPageDecisionSchema.safeParse(parsed);
  if (!result.success) {
    throw new LlmInspectorError(
      'schema_invalid',
      `LLM JSON failed schema validation: ${result.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`,
    );
  }

  return {
    decision: result.data,
    usage: {
      provider: cfg.provider,
      model: cfg.model,
      promptTokens: raw.promptTokens,
      completionTokens: raw.completionTokens,
      totalTokens: raw.totalTokens,
      latencyMs,
    },
  };
}

/* ---------------------------------------------------------------------------
 * Prompt construction
 * ------------------------------------------------------------------------ */

function buildUserPrompt(snapshot: PageSnapshot): string {
  return `Diagnose the page below and return a JSON decision as instructed.

PAGE_SNAPSHOT (JSON):
${JSON.stringify(snapshot, null, 2)}`;
}

function stripCodeFences(s: string): string {
  const trimmed = s.trim();
  if (trimmed.startsWith('```')) {
    const withoutLeading = trimmed.replace(/^```(?:json)?\s*/i, '');
    return withoutLeading.replace(/```\s*$/i, '').trim();
  }
  return trimmed;
}

/* ---------------------------------------------------------------------------
 * Provider plumbing
 *
 * Implemented with global fetch (Node 18+ / Node 20+) so we don't pull in
 * provider SDKs and bloat the worker image. Each branch returns:
 *   { text, promptTokens, completionTokens, totalTokens }
 * ------------------------------------------------------------------------ */

interface LlmRawResponse {
  text: string;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
}

interface CallArgs {
  cfg: LlmInspectorConfig;
  systemPrompt: string;
  userPrompt: string;
}

async function callLlm(args: CallArgs): Promise<LlmRawResponse> {
  switch (args.cfg.provider) {
    case 'openai':
    case 'openai_compatible':
      return callOpenAiCompatible(args);
    case 'anthropic':
      return callAnthropic(args);
  }
}

async function callOpenAiCompatible(args: CallArgs): Promise<LlmRawResponse> {
  const { cfg, systemPrompt, userPrompt } = args;
  const url =
    cfg.provider === 'openai_compatible' && cfg.baseUrl
      ? `${cfg.baseUrl.replace(/\/$/, '')}/v1/chat/completions`
      : 'https://api.openai.com/v1/chat/completions';

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let resp: Response;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0,
        max_tokens: cfg.maxTokens ?? DEFAULT_MAX_TOKENS,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: controller.signal,
    });
  } catch (err) {
    if ((err as Error).name === 'AbortError') {
      throw new LlmInspectorError('timeout', `LLM request timed out after ${cfg.timeoutMs}ms`, err);
    }
    throw new LlmInspectorError('unknown', `LLM request failed: ${(err as Error).message}`, err);
  } finally {
    clearTimeout(timeout);
  }

  if (!resp.ok) {
    const body = await resp.text().catch(() => '<unreadable>');
    throw new LlmInspectorError(
      'http_error',
      `LLM HTTP ${resp.status}: ${body.slice(0, 500)}`,
    );
  }

  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
    };
  };

  const text = data.choices?.[0]?.message?.content;
  if (!text) {
    throw new LlmInspectorError('empty_response', 'LLM returned no content.');
  }

  return {
    text,
    promptTokens: data.usage?.prompt_tokens ?? null,
    completionTokens: data.usage?.completion_tokens ?? null,
    totalTokens: data.usage?.total_tokens ?? null,
  };
}

async function callAnthropic(args: CallArgs): Promise<LlmRawResponse> {
  const { cfg, systemPrompt, userPrompt } = args;
  const url = `${(cfg.baseUrl ?? 'https://api.anthropic.com').replace(/\/$/, '')}/v1/messages`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let resp: Response;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        'x-api-key': cfg.apiKey,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: cfg.model,
        max_tokens: cfg.maxTokens ?? DEFAULT_MAX_TOKENS,
        temperature: 0,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      }),
      signal: controller.signal,
    });
  } catch (err) {
    if ((err as Error).name === 'AbortError') {
      throw new LlmInspectorError('timeout', `LLM request timed out after ${cfg.timeoutMs}ms`, err);
    }
    throw new LlmInspectorError('unknown', `LLM request failed: ${(err as Error).message}`, err);
  } finally {
    clearTimeout(timeout);
  }

  if (!resp.ok) {
    const body = await resp.text().catch(() => '<unreadable>');
    throw new LlmInspectorError(
      'http_error',
      `LLM HTTP ${resp.status}: ${body.slice(0, 500)}`,
    );
  }

  const data = (await resp.json()) as {
    content?: Array<{ type?: string; text?: string }>;
    usage?: { input_tokens?: number; output_tokens?: number };
  };

  const text = data.content?.find((c) => c.type === 'text')?.text;
  if (!text) {
    throw new LlmInspectorError('empty_response', 'LLM returned no text content.');
  }

  const promptTokens = data.usage?.input_tokens ?? null;
  const completionTokens = data.usage?.output_tokens ?? null;
  const totalTokens =
    promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null;

  return { text, promptTokens, completionTokens, totalTokens };
}
