import type { Locator, Page } from 'playwright';

export type ClickResult = 'success' | 'failed' | 'blocked' | 'skipped';

export interface ClickMetric {
  index: number;
  at: string;
  elapsedSinceRunStartMs: number;
  msSincePreviousClick: number | null;
  purpose: string;
  selector?: string;
  label?: string;
  url: string;
  result: ClickResult;
  error?: string;
  blocker?: {
    tagName?: string;
    id?: string | null;
    className?: string;
    text?: string;
    ariaLabel?: string | null;
    role?: string | null;
  } | null;
}

export interface ClickMetricsSummary {
  totalClicks: number;
  successfulClicks: number;
  failedClicks: number;
  blockedClicks: number;
  skippedClicks: number;
  averageMsBetweenClicks: number | null;
  minMsBetweenClicks: number | null;
  maxMsBetweenClicks: number | null;
  clicksByPurpose: Record<string, number>;
  failuresByPurpose: Record<string, number>;
  firstClickAt: string | null;
  lastClickAt: string | null;
}

export class ClickMetricsRecorder {
  private readonly startedAtMs: number;
  private readonly timeline: ClickMetric[] = [];
  private previousClickAtMs: number | null = null;

  constructor(startedAtMs = Date.now()) {
    this.startedAtMs = startedAtMs;
  }

  recordClick(input: {
    purpose: string;
    selector?: string;
    label?: string;
    url: string;
    result: ClickResult;
    error?: string;
    blocker?: ClickMetric['blocker'];
  }): ClickMetric {
    const now = Date.now();
    const metric: ClickMetric = {
      index: this.timeline.length + 1,
      at: new Date().toISOString(),
      elapsedSinceRunStartMs: Math.max(0, now - this.startedAtMs),
      msSincePreviousClick:
        this.previousClickAtMs === null ? null : Math.max(0, now - this.previousClickAtMs),
      purpose: input.purpose,
      selector: input.selector,
      label: input.label,
      url: input.url,
      result: input.result,
      error: input.error,
      blocker: input.blocker,
    };
    this.timeline.push(metric);
    this.previousClickAtMs = now;
    return metric;
  }

  getTimeline(): ClickMetric[] {
    return this.timeline.map((click) => ({ ...click }));
  }

  getSummary(): ClickMetricsSummary {
    const deltas = this.timeline
      .map((click) => click.msSincePreviousClick)
      .filter((value): value is number => typeof value === 'number');
    const clicksByPurpose: Record<string, number> = {};
    const failuresByPurpose: Record<string, number> = {};

    for (const click of this.timeline) {
      clicksByPurpose[click.purpose] = (clicksByPurpose[click.purpose] ?? 0) + 1;
      if (click.result === 'failed' || click.result === 'blocked') {
        failuresByPurpose[click.purpose] = (failuresByPurpose[click.purpose] ?? 0) + 1;
      }
    }

    return {
      totalClicks: this.timeline.length,
      successfulClicks: this.timeline.filter((click) => click.result === 'success').length,
      failedClicks: this.timeline.filter((click) => click.result === 'failed').length,
      blockedClicks: this.timeline.filter((click) => click.result === 'blocked').length,
      skippedClicks: this.timeline.filter((click) => click.result === 'skipped').length,
      averageMsBetweenClicks:
        deltas.length === 0
          ? null
          : Math.round(deltas.reduce((sum, value) => sum + value, 0) / deltas.length),
      minMsBetweenClicks: deltas.length === 0 ? null : Math.min(...deltas),
      maxMsBetweenClicks: deltas.length === 0 ? null : Math.max(...deltas),
      clicksByPurpose,
      failuresByPurpose,
      firstClickAt: this.timeline[0]?.at ?? null,
      lastClickAt: this.timeline.at(-1)?.at ?? null,
    };
  }
}

export interface TrackedClickOptions {
  recorder?: ClickMetricsRecorder;
  purpose: string;
  selector?: string;
  label?: string;
  blocker?: ClickMetric['blocker'];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function trackedLocatorClick(
  page: Page,
  locator: Locator,
  opts: TrackedClickOptions & { force?: boolean; timeout?: number },
): Promise<void> {
  try {
    await locator.click({ force: opts.force, timeout: opts.timeout });
    opts.recorder?.recordClick({
      purpose: opts.purpose,
      selector: opts.selector,
      label: opts.label,
      url: page.url(),
      result: 'success',
    });
  } catch (err) {
    opts.recorder?.recordClick({
      purpose: opts.purpose,
      selector: opts.selector,
      label: opts.label,
      url: page.url(),
      result: 'failed',
      error: errorText(err),
    });
    throw err;
  }
}

export async function trackedCheck(
  page: Page,
  locator: Locator,
  opts: TrackedClickOptions & { force?: boolean; timeout?: number },
): Promise<void> {
  try {
    await locator.check({ force: opts.force, timeout: opts.timeout });
    opts.recorder?.recordClick({
      purpose: opts.purpose,
      selector: opts.selector,
      label: opts.label,
      url: page.url(),
      result: 'success',
    });
  } catch (err) {
    opts.recorder?.recordClick({
      purpose: opts.purpose,
      selector: opts.selector,
      label: opts.label,
      url: page.url(),
      result: 'failed',
      error: errorText(err),
    });
    throw err;
  }
}

export function recordBlockedClick(args: {
  recorder?: ClickMetricsRecorder;
  purpose: string;
  selector?: string;
  label?: string;
  url: string;
  blocker?: ClickMetric['blocker'];
}): void {
  args.recorder?.recordClick({
    purpose: args.purpose,
    selector: args.selector,
    label: args.label,
    url: args.url,
    result: 'blocked',
    blocker: args.blocker,
  });
}
