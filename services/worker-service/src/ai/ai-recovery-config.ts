/**
 * ai-recovery-config.ts — typed configuration for AI recovery.
 *
 * Why a dedicated file: the worker's main `config.ts` is already long and
 * validates the entire service envelope at startup. We don't want a missing
 * `LLM_API_KEY` to crash the worker — AI recovery is an optional capability
 * that degrades gracefully. So we validate it here, on demand, and return a
 * disabled config rather than throwing when the key is absent.
 *
 * Set these in `.env` to enable AI recovery:
 *   AI_RECOVERY_ENABLED=true
 *   LLM_API_KEY=sk-...
 *   LLM_PROVIDER=openai            # or anthropic | openai_compatible
 *   LLM_MODEL=gpt-4o-mini          # provider default if omitted
 *   LLM_BASE_URL=                  # required only for openai_compatible
 *   LLM_TIMEOUT_MS=12000
 *   LLM_MAX_TOKENS=512
 *   AI_RECOVERY_MIN_CONFIDENCE=0.85
 *   AI_RECOVERY_MAX_ATTEMPTS_PER_JOB=3
 *   AI_RECOVERY_PER_CALL_BUDGET_MS=15000
 */
import { z } from 'zod';
import { configFromEnv as inspectorConfigFromEnv } from './llm-page-inspector.js';
import type { LlmInspectorConfig } from './llm-page-inspector.js';

const aiRecoveryEnvSchema = z.object({
  AI_RECOVERY_ENABLED: z
    .string()
    .default('false')
    .transform((s) => s.toLowerCase() === 'true'),
  AI_RECOVERY_MIN_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.85),
  AI_RECOVERY_MAX_ATTEMPTS_PER_JOB: z.coerce.number().int().min(1).max(10).default(3),
  AI_RECOVERY_PER_CALL_BUDGET_MS: z.coerce.number().int().min(1_000).max(60_000).default(15_000),
});

export interface AiRecoveryConfig {
  enabled: boolean;
  minConfidence: number;
  maxAttemptsPerJob: number;
  perCallBudgetMs: number;
  /** Null when no API key is configured, even if AI_RECOVERY_ENABLED=true. */
  inspector: LlmInspectorConfig | null;
}

/**
 * Resolve AI recovery config from the environment.
 *
 * If `AI_RECOVERY_ENABLED` is false, we still return a populated object with
 * `enabled: false`. That way the caller can check one field and decide,
 * rather than handling null specially everywhere.
 */
export function resolveAiRecoveryConfig(env: NodeJS.ProcessEnv = process.env): AiRecoveryConfig {
  const parsed = aiRecoveryEnvSchema.safeParse(env);
  if (!parsed.success) {
    return {
      enabled: false,
      minConfidence: 0.85,
      maxAttemptsPerJob: 3,
      perCallBudgetMs: 15_000,
      inspector: null,
    };
  }

  const inspector = inspectorConfigFromEnv();
  return {
    enabled: parsed.data.AI_RECOVERY_ENABLED && inspector !== null,
    minConfidence: parsed.data.AI_RECOVERY_MIN_CONFIDENCE,
    maxAttemptsPerJob: parsed.data.AI_RECOVERY_MAX_ATTEMPTS_PER_JOB,
    perCallBudgetMs: parsed.data.AI_RECOVERY_PER_CALL_BUDGET_MS,
    inspector,
  };
}

/** Module-level singleton for the common case. Re-read by tests if needed. */
export const aiRecoveryConfig = resolveAiRecoveryConfig();
