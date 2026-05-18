/**
 * AI recovery — public surface for the worker.
 *
 * Import from this barrel rather than the individual files so external
 * consumers (checkout-flow, runner, tests) only depend on a stable shape.
 */
export { collectPageSnapshot, redactSnapshot, redactSnapshotText } from './page-snapshot.js';
export type {
  PageSnapshot,
  SnapshotButton,
  SnapshotInput,
  SnapshotLink,
  SnapshotHeading,
  SnapshotMeta,
} from './page-snapshot.js';

export {
  inspectPageWithLlm,
  configFromEnv as llmConfigFromEnv,
  aiPageDecisionSchema,
  SAFE_ACTIONS,
  HARD_STOP_STATES,
  PAGE_STATES,
  RECOMMENDED_ACTIONS,
  LlmInspectorError,
} from './llm-page-inspector.js';
export type {
  AiPageDecision,
  PageState,
  RecommendedAction,
  LlmInspectorConfig,
  LlmProvider,
  InspectResult,
} from './llm-page-inspector.js';

export { resolveAiRecoveryConfig, aiRecoveryConfig } from './ai-recovery-config.js';
export type { AiRecoveryConfig } from './ai-recovery-config.js';

export { AiRecoveryBudget } from './ai-recovery-budget.js';
export type { BudgetSnapshot, BudgetLimits } from './ai-recovery-budget.js';

export { recoverWithAi } from './ai-recovery.js';
export type { RecoveryContext, RecoveryRequest, RecoveryOutcome } from './ai-recovery.js';
