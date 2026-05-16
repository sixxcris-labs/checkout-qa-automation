/**
 * JobList — the scrollable list of recent jobs. Polls every few seconds so
 * statuses update live without a refresh.
 */
import type { Job } from '@checkout-qa/shared';
import { StatusPill } from './StatusPill';

interface Props {
  jobs: Job[];
  selectedId: string | null;
  onSelect: (jobId: string) => void;
}

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function storeLabel(job: Job): string {
  if (job.type === 'checkout_qa' && 'storeUrl' in job.input) {
    try {
      return new URL(job.input.storeUrl).host;
    } catch {
      return job.input.storeUrl;
    }
  }
  return job.type;
}

export function JobList({ jobs, selectedId, onSelect }: Props) {
  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Jobs</h2>
        <span className="count">{jobs.length} shown</span>
      </div>
      {jobs.length === 0 ? (
        <div className="empty">No jobs yet. Start one from the form.</div>
      ) : (
        <div>
          {jobs.map((job) => (
            <div
              key={job.jobId}
              className={`job-row ${job.jobId === selectedId ? 'selected' : ''}`}
              onClick={() => onSelect(job.jobId)}
            >
              <div>
                <div className="job-id">{job.jobId.slice(0, 8)}</div>
                <div className="job-store">{storeLabel(job)}</div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <StatusPill status={job.status} />
                <div className="job-time">{relativeTime(job.createdAt)}</div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
