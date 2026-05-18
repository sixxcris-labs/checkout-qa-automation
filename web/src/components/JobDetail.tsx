/**
 * JobDetail — the full view of one job: metadata, the event timeline, captured
 * artifacts, and the action bar.
 *
 * The action bar is where the human-in-the-loop guardrail surfaces in the UI:
 * a job sitting in `awaiting_approval` shows an explicit "Approve order
 * placement" control that requires typing an approver name. Nothing places an
 * order without that deliberate step.
 */
import { useState } from 'react';
import type { Job } from '@checkout-qa/shared';
import { StatusPill } from './StatusPill';
import { api, ApiClientError } from '../lib/api';
import { calculateCheckoutReadinessScore } from '../lib/checkout-readiness';

interface Props {
  job: Job | null;
  onChanged: () => void;
}

function fmtTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function maskCard(cardNumber: string): string {
  const digits = cardNumber.replace(/\D/g, '');
  const suffix = digits.slice(-4) || cardNumber.slice(-4);
  return `****${suffix}`;
}

function formatExpiry(month: string, year: string): string {
  return `${month.padStart(2, '0').slice(-2)}/${year.slice(-2)}`;
}

export function JobDetail({ job, onChanged }: Props) {
  const [approver, setApprover] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  if (!job) {
    return (
      <div className="panel">
        <div className="panel-head">
          <h2>Job Detail</h2>
        </div>
        <div className="empty">Select a job to see its timeline and artifacts.</div>
      </div>
    );
  }

  const canCancel = !['success', 'failed', 'cancelled'].includes(job.status);
  const awaitingApproval = job.status === 'awaiting_approval';

  async function doCancel() {
    if (!job) return;
    setBusy(true);
    setActionError(null);
    try {
      await api.cancelJob(job.jobId);
      onChanged();
    } catch (err) {
      setActionError(err instanceof ApiClientError ? err.message : 'Cancel failed.');
    } finally {
      setBusy(false);
    }
  }

  async function doApprove() {
    if (!job) return;
    if (!approver.trim()) {
      setActionError('Enter your name to approve — this is recorded for audit.');
      return;
    }
    setBusy(true);
    setActionError(null);
    try {
      await api.approveJob(job.jobId, {
        confirmPlaceOrder: true,
        approvedBy: approver.trim(),
      });
      setApprover('');
      onChanged();
    } catch (err) {
      setActionError(err instanceof ApiClientError ? err.message : 'Approval failed.');
    } finally {
      setBusy(false);
    }
  }

  const note =
    job.type === 'checkout_qa' && 'note' in job.input ? job.input.note : undefined;
  const storeUrl =
    job.type === 'checkout_qa' && 'storeUrl' in job.input ? job.input.storeUrl : '—';
  const checkoutInput = job.type === 'checkout_qa' && 'storeUrl' in job.input ? job.input : null;
  const variantOptions = checkoutInput?.variantOptions ?? null;
  const paymentProfile = checkoutInput?.testPaymentProfile;

  // Compute readiness score from events (only for checkout_qa jobs with events).
  const readiness =
    job.type === 'checkout_qa' && job.events.length > 0
      ? calculateCheckoutReadinessScore(job.events)
      : null;

  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Job Detail</h2>
        <StatusPill status={job.status} />
      </div>
      <div className="panel-body">
        <dl className="detail-meta">
          <dt>Job ID</dt>
          <dd>{job.jobId}</dd>
          <dt>Correlation</dt>
          <dd>{job.correlationId}</dd>
          <dt>Type</dt>
          <dd>{job.type}</dd>
          <dt>Store</dt>
          <dd>{storeUrl}</dd>
          {checkoutInput && (
            <>
              <dt>Variant mode</dt>
              <dd>
                {checkoutInput.variantMode === 'override'
                  ? 'Override variant options'
                  : 'Use default / available variant'}
              </dd>
              <dt>Variants</dt>
              <dd>
                {variantOptions && Object.keys(variantOptions).length > 0
                  ? Object.entries(variantOptions).map(([key, value]) => (
                      <div key={key}>
                        {key}: {value}
                      </div>
                    ))
                  : 'Default / available product selection'}
              </dd>
              <dt>Payment mode</dt>
              <dd>
                {checkoutInput.paymentMode === 'test_simulation'
                  ? 'Test simulation'
                  : 'None'}
              </dd>
              {paymentProfile && (
                <>
                  <dt>Card</dt>
                  <dd>{maskCard(paymentProfile.cardNumber)}</dd>
                  <dt>Name on card</dt>
                  <dd>{paymentProfile.nameOnCard}</dd>
                  <dt>Expiration</dt>
                  <dd>{formatExpiry(paymentProfile.expMonth, paymentProfile.expYear)}</dd>
                </>
              )}
            </>
          )}
          <dt>Created</dt>
          <dd>{new Date(job.createdAt).toLocaleString()}</dd>
          {job.finishedAt && (
            <>
              <dt>Finished</dt>
              <dd>{new Date(job.finishedAt).toLocaleString()}</dd>
            </>
          )}
          {note && (
            <>
              <dt>Note</dt>
              <dd>{note}</dd>
            </>
          )}
          {job.error && (
            <>
              <dt>Error</dt>
              <dd style={{ color: 'var(--st-failed)' }}>{job.error}</dd>
            </>
          )}
        </dl>

        {/* --- checkout readiness score ------------------------------------ */}
        {readiness && (
          <div className={`readiness-badge readiness-${readiness.level}`}>
            <div className="readiness-header">
              <span className="readiness-label">Checkout Readiness</span>
              <span className="readiness-level-pill">{readiness.level}</span>
            </div>
            <div className="readiness-score">{readiness.score}</div>
            <div className="readiness-reason">{readiness.reason}</div>
          </div>
        )}

        {/* --- action bar / guardrail ------------------------------------ */}
        {(awaitingApproval || canCancel) && (
          <div className="detail-actions">
            {awaitingApproval ? (
              <>
                <div className="approve-note">
                  This job reached the final review page and is <strong>holding</strong>.
                  The worker will not place the order. Approving records your name and
                  signals explicit human consent.
                </div>
                <input
                  placeholder="your name"
                  value={approver}
                  onChange={(e) => setApprover(e.target.value)}
                  style={{ width: 140 }}
                />
                <button onClick={doApprove} disabled={busy}>
                  Approve placement
                </button>
              </>
            ) : (
              <div className="approve-note">
                Job is {job.status}. You can cancel it before it finishes.
              </div>
            )}
            {canCancel && (
              <button className="danger" onClick={doCancel} disabled={busy}>
                Cancel
              </button>
            )}
          </div>
        )}
        {actionError && <div className="form-error">{actionError}</div>}

        {/* --- artifacts ------------------------------------------------- */}
        {job.artifacts && job.artifacts.screenshots.length > 0 && (
          <>
            <div className="fieldset-legend">
              Artifacts — {job.artifacts.dir}
            </div>
            <div className="artifact-grid">
              {job.artifacts.screenshots.map((shot) => (
                <div key={shot} className="artifact-thumb">
                  📷 {shot}
                </div>
              ))}
              {job.artifacts.tracePath && (
                <div className="artifact-thumb">🧵 {job.artifacts.tracePath}</div>
              )}
              {job.artifacts.logs?.map((logFile) => (
                <div key={logFile} className="artifact-thumb">
                  📝 {logFile}
                </div>
              ))}
            </div>
            <p style={{ fontSize: 10, color: 'var(--ink-faint)', marginTop: 6 }}>
              Artifacts are written to the worker's ARTIFACT_DIR. Wire a static
              file route or object-storage URLs to view them inline — see
              docs/ARCHITECTURE.md.
            </p>
          </>
        )}

        {/* --- timeline -------------------------------------------------- */}
        <div className="fieldset-legend">Event timeline — {job.events.length} events</div>
        <div className="timeline">
          {job.events.length === 0 ? (
            <div className="empty">No events yet.</div>
          ) : (
            job.events.map((event, i) => (
              <div key={i} className={`event level-${event.level}`}>
                <span className="event-ts">{fmtTime(event.ts)}</span>
                <span className="event-step">{event.step}</span>
                <span className="event-msg">{event.message}</span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
