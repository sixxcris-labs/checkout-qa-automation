/**
 * StatusPill — renders a job status as a bordered pill. Color comes from CSS
 * classes keyed on the status string (see styles.css).
 */
import type { JobStatus } from '@checkout-qa/shared';

const LABELS: Record<JobStatus, string> = {
  pending: 'pending',
  queued: 'queued',
  running: 'running',
  awaiting_approval: 'awaiting approval',
  success: 'success',
  failed: 'failed',
  cancelled: 'cancelled',
};

export function StatusPill({ status }: { status: JobStatus }) {
  return <span className={`pill ${status}`}>{LABELS[status]}</span>;
}
