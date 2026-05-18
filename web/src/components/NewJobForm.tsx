/**
 * NewJobForm — the "start a checkout QA job" panel.
 *
 * Collects a store URL + test contact info and submits a `checkout_qa` job.
 * The form is pre-filled with obvious TEST data to reinforce that this tool is
 * for QA, not real purchasing. Validation happens server-side via the shared
 * Zod schema; this just does light required-field checks for UX.
 */
import { useState } from 'react';
import {
  DEFAULT_TEST_PAYMENT_PROFILE,
  type CreateJobRequest,
  type PaymentMode,
  type VariantMode,
} from '@checkout-qa/shared';
import { api, ApiClientError } from '../lib/api';

interface Props {
  onCreated: () => void;
}

type SizeType = 'clothing' | 'shoe';

const BLANK = {
  storeUrl: '',
  productUrl: '',
  keywords: '',
  excludeKeywords: '',
  quantity: 1,
  variantMode: 'auto_available' as VariantMode,
  sizeType: 'clothing' as SizeType,
  size: 'auto',
  shoeSize: 'auto',
  color: 'auto',
  customSize: '',
  customShoeSize: '',
  customColor: '',
  paymentMode: 'none' as PaymentMode,
  cardNumber: DEFAULT_TEST_PAYMENT_PROFILE.cardNumber as string,
  nameOnCard: DEFAULT_TEST_PAYMENT_PROFILE.nameOnCard as string,
  expMonth: DEFAULT_TEST_PAYMENT_PROFILE.expMonth as string,
  expYear: DEFAULT_TEST_PAYMENT_PROFILE.expYear as string,
  cvv: DEFAULT_TEST_PAYMENT_PROFILE.cvv as string,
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
  visibleBrowser: false,
};

const SIZE_OPTIONS = ['auto', 'XS', 'Small', 'Medium', 'Large', 'XL', 'XXL', 'XXXL'];
const SHOE_SIZE_OPTIONS = [
  'auto', '4', '4.5', '5', '5.5', '6', '6.5', '7', '7.5',
  '8', '8.5', '9', '9.5', '10', '10.5', '11', '11.5',
  '12', '12.5', '13', '14', '15',
];
const COLOR_OPTIONS = [
  'auto',
  'Black',
  'White',
  'Red',
  'Blue',
  'Green',
  'Gray',
  'Grey',
  'Brown',
  'Tan',
  'Beige',
  'Yellow',
  'Orange',
  'Pink',
  'Purple',
];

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
    const parsedKeywords = form.keywords
      .split(/[,\n]/)
      .map((k) => k.trim())
      .filter(Boolean);
    const parsedExcludes = form.excludeKeywords
      .split(/[,\n]/)
      .map((k) => k.trim())
      .filter(Boolean);
    if (!form.productUrl.trim() && parsedKeywords.length === 0) {
      setError('Provide either a Product URL or one or more Keywords.');
      return;
    }
    if (form.paymentMode === 'test_simulation') {
      if (
        !form.cardNumber.trim() ||
        !form.nameOnCard.trim() ||
        !form.expMonth.trim() ||
        !form.expYear.trim() ||
        !form.cvv.trim()
      ) {
        setError('Test payment simulation requires card number, name, expiration, and CVV.');
        return;
      }
    }

    const variantOptions: Record<string, string> = {};
    // Size is mutually exclusive: either clothing size or shoe size, based on sizeType toggle.
    const requestedSize =
      form.sizeType === 'shoe'
        ? form.customShoeSize.trim() || (form.shoeSize === 'auto' ? '' : form.shoeSize)
        : form.customSize.trim() || (form.size === 'auto' ? '' : form.size);
    const requestedColor = form.customColor.trim() || (form.color === 'auto' ? '' : form.color);
    if (requestedSize) variantOptions.Size = requestedSize;
    if (requestedColor) variantOptions.Color = requestedColor;

    const body: CreateJobRequest = {
      type: 'checkout_qa',
      input: {
        storeUrl: form.storeUrl.trim(),
        productUrl: form.productUrl.trim() || undefined,
        keywords: parsedKeywords.length > 0 ? parsedKeywords : undefined,
        productMatch:
          parsedExcludes.length > 0 ? { exclude: parsedExcludes } : undefined,
        quantity: Number(form.quantity) || 1,
        target: 'await_approval',
        completeCheckout: form.paymentMode === 'test_simulation',
        liveView: false,
        visibleBrowser: form.visibleBrowser,
        captureArtifacts: true,
        variantMode: form.variantMode,
        variantOptions:
          form.variantMode === 'override' && Object.keys(variantOptions).length > 0
            ? variantOptions
            : undefined,
        paymentMode: form.paymentMode,
        testPaymentProfile:
          form.paymentMode === 'test_simulation'
            ? {
                cardNumber: form.cardNumber.trim(),
                nameOnCard: form.nameOnCard.trim(),
                expMonth: form.expMonth.trim(),
                expYear: form.expYear.trim(),
                cvv: form.cvv.trim(),
                testOnly: true,
              }
            : undefined,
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
          <label>Product URL (optional if Keywords provided)</label>
          <input
            value={form.productUrl}
            onChange={(e) => set('productUrl', e.target.value)}
            placeholder="https://your-store.myshopify.com/products/..."
          />
        </div>

        <div className="field">
          <label>Keywords (comma-separated, optional if Product URL provided)</label>
          <input
            value={form.keywords}
            onChange={(e) => set('keywords', e.target.value)}
            placeholder="e.g. box logo, hooded, sweatshirt"
          />
        </div>

        <div className="field">
          <label>Exclude keywords (comma-separated, optional)</label>
          <input
            value={form.excludeKeywords}
            onChange={(e) => set('excludeKeywords', e.target.value)}
            placeholder="e.g. new era, tee"
          />
        </div>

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

        <div className="fieldset-legend">Product variants</div>
        <div className="field">
          <label>Variant selection mode</label>
          <select
            value={form.variantMode}
            onChange={(e) => set('variantMode', e.target.value as VariantMode)}
          >
            <option value="auto_available">Checkout with default / available variant</option>
            <option value="override">Override variant options</option>
          </select>
        </div>

        {form.variantMode === 'override' && (
          <>
            <div className="field-row">
              <div className="field">
                <label>Size type</label>
                <select
                  value={form.sizeType}
                  onChange={(e) => set('sizeType', e.target.value as SizeType)}
                >
                  <option value="clothing">Clothing (XS–XXXL)</option>
                  <option value="shoe">Shoe (US sizes)</option>
                </select>
              </div>
              <div className="field">
                <label>Color</label>
                <select value={form.color} onChange={(e) => set('color', e.target.value)}>
                  {COLOR_OPTIONS.map((color) => (
                    <option key={color} value={color}>
                      {color === 'auto' ? 'Auto / default' : color}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="field-row">
              {form.sizeType === 'clothing' ? (
                <div className="field">
                  <label>Clothing size</label>
                  <select value={form.size} onChange={(e) => set('size', e.target.value)}>
                    {SIZE_OPTIONS.map((size) => (
                      <option key={size} value={size}>
                        {size === 'auto' ? 'Auto / default' : size}
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <div className="field">
                  <label>Shoe size (US)</label>
                  <select value={form.shoeSize} onChange={(e) => set('shoeSize', e.target.value)}>
                    {SHOE_SIZE_OPTIONS.map((sz) => (
                      <option key={sz} value={sz}>
                        {sz === 'auto' ? 'Auto / default' : sz}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div className="field">
                <label>Custom color</label>
                <input value={form.customColor} onChange={(e) => set('customColor', e.target.value)} />
              </div>
            </div>
            <div className="field">
              <label>
                {form.sizeType === 'clothing' ? 'Custom clothing size' : 'Custom shoe size'}
              </label>
              <input
                value={form.sizeType === 'clothing' ? form.customSize : form.customShoeSize}
                onChange={(e) =>
                  set(form.sizeType === 'clothing' ? 'customSize' : 'customShoeSize', e.target.value)
                }
                placeholder={form.sizeType === 'shoe' ? 'e.g. 9W, 10.5M, EU 43' : ''}
              />
            </div>
          </>
        )}

        <div className="fieldset-legend">Payment / Full Checkout Simulation</div>
        <label className="check-row">
          <input
            type="checkbox"
            checked={form.paymentMode === 'test_simulation'}
            onChange={(e) => set('paymentMode', e.target.checked ? 'test_simulation' : 'none')}
          />
          <span>Simulate full checkout with test card</span>
        </label>
        {form.paymentMode === 'test_simulation' && (
          <>
            <div className="guardrail-note">
              Use test/sandbox card numbers only. Do not enter real card data.
              Whether the worker submits the order depends on the "Complete
              entire checkout" checkbox above.
            </div>
            <div className="field">
              <label>Card number *</label>
              <input
                value={form.cardNumber}
                onChange={(e) => set('cardNumber', e.target.value)}
                placeholder={DEFAULT_TEST_PAYMENT_PROFILE.cardNumber}
              />
            </div>
            <div className="field">
              <label>Name on card *</label>
              <input value={form.nameOnCard} onChange={(e) => set('nameOnCard', e.target.value)} />
            </div>
            <div className="field-row">
              <div className="field">
                <label>Expiration month *</label>
                <input
                  value={form.expMonth}
                  maxLength={2}
                  placeholder="12"
                  onChange={(e) => set('expMonth', e.target.value.replace(/\D/g, '').slice(0, 2))}
                />
              </div>
              <div className="field">
                <label>Expiration year (YY) *</label>
                <input
                  value={form.expYear}
                  maxLength={2}
                  placeholder="30"
                  onChange={(e) => set('expYear', e.target.value.replace(/\D/g, '').slice(0, 2))}
                />
              </div>
            </div>
            <div className="field">
              <label>CVV *</label>
              <input value={form.cvv} onChange={(e) => set('cvv', e.target.value)} />
            </div>
          </>
        )}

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

        <div className="fieldset-legend">Run options</div>
        <label className="check-row">
          <input
            type="checkbox"
            checked={form.visibleBrowser}
            onChange={(e) => set('visibleBrowser', e.target.checked)}
          />
          <span>Open visible browser</span>
        </label>
        <div className="guardrail-note">
          Shows the Chromium browser while the job runs. Turn off for normal
          headless runs. Requires the worker host to have a display; ignored
          when the worker is configured to run only headless.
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
