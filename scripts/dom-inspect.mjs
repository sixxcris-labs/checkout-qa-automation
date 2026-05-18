/**
 * dom-inspect.mjs — one-shot DOM diagnostic for Nike, Supreme, Kith.
 *
 * Usage:
 *   node scripts/dom-inspect.mjs
 *
 * Outputs to artifacts/dom-inspect/<site>/:
 *   screenshot-full.png
 *   page.html
 *   selectors.json
 *   console-errors.json
 */
import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(REPO_ROOT, 'artifacts', 'dom-inspect');

const TARGETS = [
  {
    name: 'Nike',
    url: 'https://www.nike.com/t/alphafly-3-glam-mens-road-racing-shoes-5gZBgL/IO9573-800',
  },
  {
    name: 'Supreme',
    url: 'https://us.supreme.com/products/whetddkr-4imkcui?all=1',
  },
  {
    name: 'Kith',
    url: 'https://kith.com/products/khm035029-3073',
  },
];

// Selector candidates to probe for each site.
const SELECTOR_MATRIX = {
  productTitle: [
    'h1',
    '[data-testid="product-title"]',
    '[data-testid="product-name"]',
    '.product__title',
    '.product-title',
    '.product-single__title',
    '[class*="headline" i]',
    '[class*="product-name" i]',
  ],
  productContainer: [
    'form[action*="/cart/add"]',
    '[data-testid="size-selector-container"]',
    '.product-form',
    '[class*="product-form"]',
    '[data-product-form]',
    '.product__info',
    '.product-detail',
    'main section',
  ],
  colorSelector: [
    '[data-testid="colorChip"]',
    '[data-testid*="color" i]',
    '[class*="color-swatch" i]',
    '[class*="colorway" i]',
    'input[name*="color" i][type="radio"]',
    '.color-options label',
    'fieldset[data-option-name*="color" i]',
  ],
  sizeSelector: [
    '[data-testid="pdp-grid-selector-item"]',
    '[data-testid="size-selector"]',
    '#size-selector',
    'fieldset[data-option-name*="size" i]',
    '.size-options',
    'select[name="id"]',
    'select[id*="size" i]',
    'ul.sizes',
    '[class*="size-selector" i]',
    'input[type="radio"][name*="size" i]',
  ],
  variantButtons: [
    '[data-testid="pdp-grid-selector-item"] label',
    'label[for*="size" i]',
    'ul.sizes li label',
    'ul.sizes li button',
    '.swatch-item label',
    '[class*="variant" i] button',
    '[class*="option-value" i]',
    'fieldset input[type="radio"] + label',
    '.size-options label',
    '[data-value]',
  ],
  selectedVariant: [
    'input[type="radio"]:checked',
    'input[type="radio"]:checked + label',
    '[aria-checked="true"]',
    '[aria-selected="true"]',
    '[class*="selected" i][class*="size" i]',
    '[class*="active" i][class*="size" i]',
    '.is-selected',
    '.is-active',
    '[data-selected="true"]',
  ],
  unavailableVariant: [
    '[aria-disabled="true"]',
    '[data-disabled="true"]',
    '.sold-out',
    '[class*="sold-out" i]',
    '[class*="unavailable" i]',
    'input[disabled][type="radio"] + label',
    '[class*="disabled" i][class*="size" i]',
    'li[class*="not-available" i]',
  ],
  addToCartButton: [
    'button[name="add"]',
    'button[data-testid="atb-button-floating"]',
    'button[data-testid*="add-to" i]',
    '[data-testid="standout-cta-btn"]',
    '.product-form__submit',
    'button:has-text("Add to Cart")',
    'button:has-text("Add to Bag")',
    'button:has-text("Add to cart")',
    'button:has-text("Add to bag")',
    'form[action*="/cart/add"] button[type="submit"]',
    'input[name="add"]',
  ],
  disabledAddToCart: [
    'button[name="add"][disabled]',
    'button[name="add"][aria-disabled="true"]',
    '.product-form__submit[disabled]',
    'button[type="submit"]:disabled',
    '[data-testid*="add-to" i][disabled]',
  ],
  cartConfirmation: [
    '[data-testid="cart-drawer"]',
    '[aria-label*="bag" i][role="dialog"]',
    '[aria-label*="cart" i][role="dialog"]',
    '.cart-drawer',
    '#CartDrawer',
    'text=/Added to/i',
    'text=/Item added/i',
    '[class*="cart-notification" i]',
    '[class*="mini-cart" i]',
  ],
  checkoutButton: [
    'a[href*="/checkout"]',
    'button[name="checkout"]',
    '[data-testid*="checkout" i]',
    'button:has-text("Checkout")',
    'a:has-text("Checkout")',
    'input[name="checkout"]',
  ],
  errorMessage: [
    '[data-testid*="error" i]',
    '[class*="error" i]:visible',
    '[role="alert"]',
    '[class*="sold-out-message" i]',
    '[class*="atc-error" i]',
    'text=/Cannot find variant/i',
    'text=/Unavailable/i',
    'text=/Sold out/i',
  ],
  blockedPageIndicators: [
    'text=/Access Denied/i',
    'text=/unusual traffic/i',
    'text=/Pardon Our Interruption/i',
    'text=/are you a human/i',
    'text=/queue/i',
    'text=/waiting room/i',
    '[id*="challenge" i]',
    '[class*="cf-challenge" i]',
    '#cf-challenge-running',
    'text=/verify you are human/i',
  ],
};

/** Probe a single CSS selector and return visibility/state info. */
async function probeSelector(page, selector) {
  try {
    const locator = page.locator(selector);
    const count = await locator.count();
    if (count === 0) {
      return { selector, count: 0, visible: false, enabled: null, offscreen: null, covered: null, text: null };
    }

    const first = locator.first();
    const visible = await first.isVisible().catch(() => false);
    const enabled = await first.isEnabled().catch(() => null);
    const box = await first.boundingBox().catch(() => null);

    let offscreen = null;
    let covered = null;
    let text = null;

    if (box) {
      const vp = page.viewportSize();
      offscreen = box.y > (vp?.height ?? 900) || box.y + box.height < 0;
    }

    if (visible && box && !offscreen) {
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      const handle = await first.elementHandle().catch(() => null);
      if (handle) {
        covered = await page.evaluate(({ el, px, py }) => {
          const top = document.elementFromPoint(px, py);
          if (!top) return false;
          return !(el === top || el.contains(top) || top.contains(el));
        }, { el: handle, px: cx, py: cy }).catch(() => null);
        await handle.dispose().catch(() => {});
      }
    }

    if (visible) {
      text = await first.textContent().catch(() => null);
      if (text) text = text.trim().slice(0, 120);
    }

    return { selector, count, visible, enabled, offscreen, covered, text };
  } catch {
    return { selector, count: 0, visible: false, enabled: null, offscreen: null, covered: null, text: null, error: true };
  }
}

/** Try to dismiss simple cookie banners / overlays. */
async function dismissOverlays(page) {
  const quickDismiss = [
    '#onetrust-accept-btn-handler',
    '#CybotCookiebotDialogBodyButtonAccept',
    '.osano-cm-accept-all',
    'button[aria-label*="accept all cookies" i]',
    '[role="dialog"] button[aria-label*="close" i]',
    'button:has-text("Accept All")',
    'button:has-text("Accept")',
    'button:has-text("Got it")',
    'button:has-text("No thanks")',
    'button:has-text("Close")',
  ];
  for (const sel of quickDismiss) {
    try {
      const loc = page.locator(sel).first();
      if (await loc.isVisible({ timeout: 500 })) {
        await loc.click({ timeout: 1_500 }).catch(() => {});
        await page.waitForTimeout(400);
      }
    } catch { /* no-op */ }
  }
}

async function inspectSite(browser, target, outBase) {
  const outDir = path.join(outBase, target.name.toLowerCase());
  await fs.mkdir(outDir, { recursive: true });

  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();

  const consoleErrors = [];
  const networkFails = [];

  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push({ text: msg.text(), url: msg.location()?.url });
  });
  page.on('requestfailed', (req) => {
    networkFails.push({ url: req.url(), failure: req.failure()?.errorText });
  });

  let finalUrl = target.url;
  let pageTitle = '';
  let navError = null;

  console.log(`\n[${target.name}] Navigating to ${target.url}`);
  try {
    await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForTimeout(3_000); // let SPA hydrate
    await dismissOverlays(page);
    await page.waitForTimeout(1_000);
    // Scroll enough to reveal product actions
    await page.evaluate(() => window.scrollBy(0, 400));
    await page.waitForTimeout(1_000);
    await dismissOverlays(page); // second pass after scroll
    finalUrl = page.url();
    pageTitle = await page.title();
  } catch (err) {
    navError = err.message;
    console.error(`[${target.name}] Navigation error: ${err.message}`);
  }

  // Full-page screenshot
  const screenshotPath = path.join(outDir, 'screenshot-full.png');
  await page.screenshot({ path: screenshotPath, fullPage: true }).catch((e) =>
    console.warn(`[${target.name}] Screenshot failed: ${e.message}`),
  );

  // HTML snapshot
  const htmlPath = path.join(outDir, 'page.html');
  const html = await page.content().catch(() => '');
  await fs.writeFile(htmlPath, html, 'utf8');

  // Probe all selectors
  const results = {};
  for (const [category, selectors] of Object.entries(SELECTOR_MATRIX)) {
    console.log(`  [${target.name}] Probing: ${category}`);
    results[category] = [];
    for (const sel of selectors) {
      const probe = await probeSelector(page, sel);
      results[category].push(probe);
    }
  }

  // Find best match per category (first visible, or first with count > 0)
  const best = {};
  for (const [cat, probes] of Object.entries(results)) {
    const visible = probes.find((p) => p.visible && p.count > 0);
    const any = probes.find((p) => p.count > 0);
    best[cat] = visible ?? any ?? { selector: 'none', count: 0, visible: false };
  }

  // Save JSON report
  const report = {
    site: target.name,
    url: target.url,
    finalUrl,
    pageTitle,
    navError,
    screenshotPath: path.relative(REPO_ROOT, screenshotPath),
    htmlSnapshotPath: path.relative(REPO_ROOT, htmlPath),
    consoleErrors: consoleErrors.slice(0, 20),
    networkFails: networkFails.filter((f) => !f.url.includes('analytics') && !f.url.includes('tracking')).slice(0, 20),
    selectorResults: results,
    bestSelectors: best,
  };

  const jsonPath = path.join(outDir, 'selectors.json');
  await fs.writeFile(jsonPath, JSON.stringify(report, null, 2), 'utf8');

  await context.close();
  return { report, outDir, jsonPath, screenshotPath };
}

async function run() {
  await fs.mkdir(OUT_DIR, { recursive: true });

  // Use system Chrome when available, fall back to Playwright's Chromium.
  let browser;
  try {
    browser = await chromium.launch({
      channel: 'chrome',
      headless: false,
      slowMo: 100,
    });
    console.log('Using system Chrome.');
  } catch {
    browser = await chromium.launch({ headless: false, slowMo: 100 });
    console.log('System Chrome not found — using Playwright Chromium.');
  }

  const summaries = [];

  for (const target of TARGETS) {
    const { report } = await inspectSite(browser, target, OUT_DIR);
    summaries.push(report);
  }

  await browser.close();

  // Print human-readable summary
  for (const r of summaries) {
    console.log('\n' + '='.repeat(60));
    console.log(`SITE: ${r.site}`);
    console.log(`URL: ${r.url}`);
    console.log(`Final URL: ${r.finalUrl}`);
    console.log(`Page title: ${r.pageTitle}`);
    console.log(`Nav error: ${r.navError ?? 'none'}`);
    console.log(`Screenshot: ${r.screenshotPath}`);
    console.log(`HTML snapshot: ${r.htmlSnapshotPath}`);
    console.log(`Console errors: ${r.consoleErrors.length}`);

    const blocked = r.bestSelectors.blockedPageIndicators;
    console.log(`Blocked/challenge detected: ${blocked?.count > 0 ? 'YES — ' + blocked.selector : 'no'}`);

    console.log('\nBest selectors:');
    for (const [cat, probe] of Object.entries(r.bestSelectors)) {
      const state = probe.count === 0
        ? 'NOT FOUND'
        : [
            probe.visible ? 'visible' : 'hidden',
            probe.enabled === false ? 'disabled' : probe.enabled ? 'enabled' : '',
            probe.offscreen ? 'offscreen' : '',
            probe.covered ? 'covered' : '',
          ].filter(Boolean).join(', ');
      console.log(`  ${cat.padEnd(22)} ${probe.selector.slice(0, 60).padEnd(60)} [${state}] ${probe.text ? `"${probe.text.slice(0,40)}"` : ''}`);
    }
  }

  console.log(`\nFull JSON reports saved to: ${OUT_DIR}`);
}

run().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
