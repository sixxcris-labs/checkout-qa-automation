/**
 * adaptive-interaction.ts — humanized fallback helpers.
 *
 * These are used by `safe-action.ts` when a fast Playwright action does not
 * confirm. They are NOT a humanization framework: the goal is to clear
 * legitimate friction on real checkout pages (covered elements that respond
 * only to dispatched mouse events, inputs that reject `fill()`, payment
 * iframes that need real keystrokes). No typos. No theatrical delays.
 *
 * Pure helpers — no logging, no profiler hooks. The caller (safe-action) owns
 * those side effects so this module stays trivially testable.
 */
import type { Locator, Page } from 'playwright';
import { pickInRange, type InteractionProfile, type Range } from './interaction-profile.js';

/** A point on the page in viewport coordinates. */
export interface MousePoint {
  x: number;
  y: number;
}

export interface AdaptiveClickAttempt {
  method: 'mouse' | 'locator' | 'force_locator';
  result: 'success' | 'failed';
  error?: string;
}

/**
 * Build a chain of intermediate points from `from` to `to` with a few pixels
 * of perpendicular wobble so the path doesn't look like a single jump. Length
 * of the returned array is the number of moves the caller should issue.
 */
export function generateMousePath(
  from: MousePoint,
  to: MousePoint,
  profile: InteractionProfile,
): MousePoint[] {
  const steps = Math.max(1, pickInRange(profile.mouseSteps));
  if (steps <= 1) return [to];

  const dx = to.x - from.x;
  const dy = to.y - from.y;
  // Unit perpendicular to the travel vector — for wobble.
  const len = Math.sqrt(dx * dx + dy * dy) || 1;
  const perpX = -dy / len;
  const perpY = dx / len;

  const path: MousePoint[] = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const baseX = from.x + dx * t;
    const baseY = from.y + dy * t;
    const wobble = i === steps ? 0 : signedWobble(profile.mouseWobblePx);
    path.push({
      x: Math.round(baseX + perpX * wobble),
      y: Math.round(baseY + perpY * wobble),
    });
  }
  return path;
}

function signedWobble(range: Range): number {
  const magnitude = pickInRange(range);
  if (magnitude === 0) return 0;
  return Math.random() < 0.5 ? -magnitude : magnitude;
}

/** Sleep, but only if the duration is positive. */
async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((r) => setTimeout(r, ms));
}

/**
 * adaptiveClick — scroll the target into view, walk the mouse to it through a
 * short path, pause briefly, then click via the real mouse API. Falls through
 * to a forced click as the very last resort.
 *
 * Returns true if any click variant landed without throwing. The caller is
 * responsible for verifying the click actually had an effect.
 */
export async function adaptiveClick(
  page: Page,
  locator: Locator,
  profile: InteractionProfile,
  onAttempt?: (attempt: AdaptiveClickAttempt) => void,
): Promise<boolean> {
  const target = locator.first();
  await target.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => undefined);

  const box = await target.boundingBox().catch(() => null);
  if (box) {
    const to: MousePoint = {
      x: Math.round(box.x + box.width / 2),
      y: Math.round(box.y + box.height / 2),
    };
    // We don't know the current mouse position; pick a reasonable starting
    // point a bit away from the target so the path has somewhere to go.
    const from: MousePoint = {
      x: Math.max(2, to.x - 80),
      y: Math.max(2, to.y - 40),
    };
    const path = generateMousePath(from, to, profile);
    for (const point of path) {
      await page.mouse.move(point.x, point.y).catch(() => undefined);
    }
    await sleep(pickInRange(profile.preClickDelayMs));
    try {
      await page.mouse.down();
      await page.mouse.up();
      onAttempt?.({ method: 'mouse', result: 'success' });
      return true;
    } catch (err) {
      onAttempt?.({
        method: 'mouse',
        result: 'failed',
        error: err instanceof Error ? err.message : String(err),
      });
      // Fall through to the locator-based attempts.
    }
  }

  try {
    await target.click({ timeout: profile.fastActionTimeoutMs });
    onAttempt?.({ method: 'locator', result: 'success' });
    return true;
  } catch (err) {
    onAttempt?.({
      method: 'locator',
      result: 'failed',
      error: err instanceof Error ? err.message : String(err),
    });
    /* try force */
  }
  try {
    await target.click({ force: true, timeout: profile.fastActionTimeoutMs });
    onAttempt?.({ method: 'force_locator', result: 'success' });
    return true;
  } catch (err) {
    onAttempt?.({
      method: 'force_locator',
      result: 'failed',
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * adaptiveType — focus the field then dispatch real keystrokes at a rate
 * derived from the profile's `typingCpm`. Optional low-probability "thinking
 * pause" between words.
 */
export async function adaptiveType(
  page: Page,
  locator: Locator,
  value: string,
  profile: InteractionProfile,
): Promise<void> {
  const target = locator.first();
  await target.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => undefined);
  await target.focus({ timeout: profile.fastActionTimeoutMs }).catch(() => undefined);

  const baseDelayMs = Math.max(8, Math.round(60_000 / Math.max(60, profile.typingCpm)));
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] as string;
    // Optional micro-pause between words — very low probability, very short.
    if (
      profile.thinkingPauseChance > 0 &&
      (ch === ' ' || ch === '\t') &&
      Math.random() < profile.thinkingPauseChance
    ) {
      await sleep(120 + Math.floor(Math.random() * 80));
    }
    await page.keyboard.type(ch, { delay: jitter(baseDelayMs) });
  }
}

function jitter(baseMs: number): number {
  if (baseMs <= 0) return 0;
  const swing = Math.max(2, Math.round(baseMs * 0.25));
  return Math.max(1, baseMs + Math.floor(Math.random() * (2 * swing + 1)) - swing);
}

/**
 * adaptiveScroll — chunked scrollBy so a sticky header / lazy-loaded section
 * has time to settle. Falls back to `scrollIntoViewIfNeeded` on the locator.
 */
export async function adaptiveScroll(
  page: Page,
  locator: Locator,
  profile: InteractionProfile,
): Promise<void> {
  const target = locator.first();
  const box = await target.boundingBox().catch(() => null);
  if (!box) {
    await target.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => undefined);
    return;
  }
  const viewport = page.viewportSize();
  if (!viewport) {
    await target.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => undefined);
    return;
  }
  const targetCenter = box.y + box.height / 2;
  const viewportCenter = viewport.height / 2;
  const deltaY = targetCenter - viewportCenter;
  if (Math.abs(deltaY) < 40) return;

  const steps = Math.max(1, pickInRange(profile.scrollSteps));
  const perStep = Math.round(deltaY / steps);
  for (let i = 0; i < steps; i++) {
    await page.mouse.wheel(0, perStep).catch(() => undefined);
    await sleep(20);
  }
}
