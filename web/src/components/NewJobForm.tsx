/**
 * NewJobForm — the "start a checkout QA job" panel.
 *
 * Collects a store URL + test contact info and submits a `checkout_qa` job.
 * The form is pre-filled with obvious TEST data to reinforce that this tool is
 * for QA, not real purchasing. Validation happens server-side via the shared
 * Zod schema; this just does light required-field checks for UX.
 */
import { useState } from 'react';
import type { CreateJobRequest, CheckoutTarget } from '@checkout-qa/shared';
import { api, ApiClientError } from '../lib/api';

interface Props {
  onCreated: () => void;
}

const BLANK = {
  storeUrl: '',
  productUrl: '',
  quantity: 1,
  target: 'reach_review' as CheckoutTarget,
  note: '',
  email: 'qa-test@example.com',
  firstName: 'QA',
  lastName: 'Tester',
  address1: '123 Test Street',
  address2: '',
  city: 'Austin',
  region: 'TX',
  postalCode: '78701',
  country: 'US',
  phone: '',
};

export function NewJobForm({ onCreated }: Props) {
  const [form, setForm] = useState(BLANK);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  function set<K extends keyof typeof form>(key: K, value: (typeof form)[K]) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  async function submit() {
    setError(null);
    setOk(null);

    if (!form.storeUrl.trim()) {
      setError('Store URL is required.');
      return;
    }

    const body: CreateJobRequest = {
      type: 'checkout_qa',
      input: {
        storeUrl: form.storeUrl.trim(),
        productUrl: form.productUrl.trim() || undefined,
        quantity: Number(form.quantity) || 1,
        target: form.target,
        // Defaults for the restored advanced schema. The richer UI controls
        // (variant/payment/keywords) are wired up in the dashboard restore step.
        variantMode: 'auto_available',
        paymentMode: 'none',
        completeCheckout: false,
        liveView: false,
        visibleBrowser: false,
        captureArtifacts: true,
        note: form.note.trim() || undefined,
        contact: {
          email: form.email.trim(),
          firstName: form.firstName.trim(),
          lastName: form.lastName.trim(),
          address1: form.address1.trim(),
          address2: form.address2.trim() || undefined,
          city: form.city.trim(),
          region: form.region.trim(),
          postalCode: form.postalCode.trim(),
          country: form.country.trim(),
          phone: form.phone.trim() || undefined,
        },
      },
    };

    setSubmitting(true);
    try {
      const res = await api.createJob(body);
      setOk(`Job ${res.job.jobId.slice(0, 8)} created and queued.`);
      onCreated();
    } catch (err) {
      if (err instanceof ApiClientError) {
        const detail = err.details?.map((d) => `${d.path}: ${d.message}`).join('; ');
        setError(detail ? `${err.message} — ${detail}` : err.message);
      } else {
        setError('Could not reach the API gateway. Is it running?');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="panel">
      <div className="panel-head">
        <h2>New Checkout QA Job</h2>
      </div>
      <div className="panel-body">
        {error && <div className="form-error">{error}</div>}
        {ok && <div className="form-ok">{ok}</div>}

        <div className="field">
          <label>Store URL *</label>
          <input
            value={form.storeUrl}
            onChange={(e) => set('storeUrl', e.target.value)}
            placeholder="https://your-store.myshopify.com"
          />
        </div>

        <div className="field">
          <label>Product URL (optional)</label>
          <input
            value={form.productUrl}
            onChange={(e) => set('productUrl', e.target.value)}
            placeholder="https://your-store.myshopify.com/products/..."
          />
        </div>

        <div className="field-row">
          <div className="field">
            <label>Quantity</label>
            <input
              type="number"
              min={1}
              max={10}
              value={form.quantity}
              onChange={(e) => set('quantity', Number(e.target.value))}
            />
          </div>
          <div className="field">
            <label>Target</label>
            <select
              value={form.target}
              onChange={(e) => set('target', e.target.value as CheckoutTarget)}
            >
              <option value="reach_review">Reach review page &amp; stop</option>
              <option value="await_approval">Reach review &amp; await approval</option>
            </select>
          </div>
        </div>

        <div className="fieldset-legend">Test contact / shipping info</div>

        <div className="field">
          <label>Email *</label>
          <input value={form.email} onChange={(e) => set('email', e.target.value)} />
        </div>

        <div className="field-row">
          <div className="field">
            <label>First name *</label>
            <input
              value={form.firstName}
              onChange={(e) => set('firstName', e.target.value)}
            />
          </div>
          <div className="field">
            <label>Last name *</label>
            <input value={form.lastName} onChange={(e) => set('lastName', e.target.value)} />
          </div>
        </div>

        <div className="field">
          <label>Address line 1 *</label>
          <input value={form.address1} onChange={(e) => set('address1', e.target.value)} />
        </div>
        <div className="field">
          <label>Address line 2</label>
          <input value={form.address2} onChange={(e) => set('address2', e.target.value)} />
        </div>

        <div className="field-row">
          <div className="field">
            <label>City *</label>
            <input value={form.city} onChange={(e) => set('city', e.target.value)} />
          </div>
          <div className="field">
            <label>State / region *</label>
            <input value={form.region} onChange={(e) => set('region', e.target.value)} />
          </div>
        </div>

        <div className="field-row">
          <div className="field">
            <label>Postal code *</label>
            <input
              value={form.postalCode}
              onChange={(e) => set('postalCode', e.target.value)}
            />
          </div>
          <div className="field">
            <label>Country (ISO-2) *</label>
            <input
              value={form.country}
              maxLength={2}
              onChange={(e) => set('country', e.target.value.toUpperCase())}
            />
          </div>
        </div>

        <div className="field">
          <label>Phone (optional)</label>
          <input value={form.phone} onChange={(e) => set('phone', e.target.value)} />
        </div>

        <div className="field">
          <label>Note (optional)</label>
          <textarea
            rows={2}
            value={form.note}
            onChange={(e) => set('note', e.target.value)}
            placeholder="e.g. regression check after theme update"
          />
        </div>

        <button onClick={submit} disabled={submitting}>
          {submitting ? 'Creating…' : 'Start QA Job'}
        </button>
      </div>
    </div>
  );
}
