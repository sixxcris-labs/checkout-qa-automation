/**
 * App — the dashboard shell. Three regions: the new-job form, the job list, and
 * the selected job's detail. Polls the API every 3s so running jobs update live.
 */
import { useCallback, useState } from 'react';
import type { Job } from '@checkout-qa/shared';
import { api, API_BASE_URL } from './lib/api';
import { usePolling } from './hooks/usePolling';
import { NewJobForm } from './components/NewJobForm';
import { JobList } from './components/JobList';
import { JobDetail } from './components/JobDetail';

export function App() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [connError, setConnError] = useState(false);

  const selectedJob = jobs.find((j) => j.jobId === selectedId) ?? null;

  const refresh = useCallback(async () => {
    try {
      const res = await api.listJobs({ limit: 50 });
      setJobs(res.jobs);
      setConnError(false);
      // Auto-select the newest job on first load.
      setSelectedId((current) => current ?? res.jobs[0]?.jobId ?? null);
    } catch {
      setConnError(true);
    }
  }, []);

  // Poll for the list. A 3s cadence is fine for the MVP — see usePolling.
  usePolling(refresh, 3000);

  return (
    <div className="app">
      <header className="masthead">
        <h1>Checkout QA Automation</h1>
        <span className="tagline">Find · Verify · Act · Confirm</span>
      </header>

      <div className="guardrail-banner">
        <span>⚠</span>
        <span>
          <strong>QA tool — not a purchasing bot.</strong> Jobs stop at the final
          review page. The worker never places an order without an explicit,
          recorded human approval. Use test data or data you own.
        </span>
      </div>

      {connError && (
        <div className="form-error">
          Can't reach the API gateway at <code>{API_BASE_URL}</code>. Make sure
          the backend is running (<code>npm run dev</code>).
        </div>
      )}

      <div className="columns">
        <div>
          <NewJobForm onCreated={refresh} />
        </div>
        <div>
          <JobList jobs={jobs} selectedId={selectedId} onSelect={setSelectedId} />
          <div style={{ height: 24 }} />
          <JobDetail job={selectedJob} onChanged={refresh} />
        </div>
      </div>
    </div>
  );
}
