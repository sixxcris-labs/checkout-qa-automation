/**
 * page-snapshot.ts — collect a compact, structured view of the current page.
 *
 * The snapshot is what we hand to the LLM in `llm-page-inspector.ts`. It is
 * deliberately:
 *   - SMALL: everything is capped (text length, element counts, attribute
 *     sizes) so a noisy page can't blow up the prompt token bill.
 *   - VISIBLE-ONLY by default: hidden / display:none / zero-size elements add
 *     no signal and inflate cost. The collector filters them in the browser
 *     before serialization, not in Node.
 *   - PII-AWARE: we drop common credit-card / SSN-shaped values from input
 *     `value` attributes before they leave the page. Belt-and-braces — the
 *     worker is QA-only and shouldn't have real card data anyway, but a single
 *     bug elsewhere shouldn't leak it to a third-party LLM.
 *
 * Pure: no logging, no profiler hooks, no orchestrator calls. The caller owns
 * those side effects so this module stays trivially testable.
 */
import type { Page } from 'playwright';

/** Hard caps so a hostile or noisy page can't blow up the prompt. */
const LIMITS = {
  visibleTextChars: 6_000,
  maxButtons: 40,
  maxInputs: 40,
  maxLinks: 30,
  maxHeadings: 20,
  textPerElement: 200,
  attrLen: 200,
  evalTimeoutMs: 2_500,
} as const;

export interface SnapshotButton {
  text: string;
  ariaLabel: string | null;
  role: string | null;
  disabled: boolean;
  visible: boolean;
  /** First class token only — full classes are noisy and rarely useful to the LLM. */
  primaryClass: string | null;
  /** A best-effort selector the worker can try. NEVER fed back to Playwright without validation. */
  hintSelector: string | null;
}

export interface SnapshotInput {
  type: string | null;
  name: string | null;
  placeholder: string | null;
  ariaLabel: string | null;
  /** Whether the field has any value. We never include the value itself. */
  hasValue: boolean;
  required: boolean;
  visible: boolean;
}

export interface SnapshotLink {
  text: string;
  href: string | null;
}

export interface SnapshotHeading {
  level: 1 | 2 | 3;
  text: string;
}

export interface SnapshotMeta {
  /** ms spent collecting in the browser. Useful for profiling. */
  collectionDurationMs: number;
  /** Whether collection truncated any list due to LIMITS. */
  truncated: boolean;
  /** Number of iframes on the page (LLM cares about cross-origin checkout frames). */
  iframeCount: number;
  /** Whether the page currently has a visible dialog/aria-modal element. */
  hasVisibleDialog: boolean;
}

export interface PageSnapshot {
  url: string;
  title: string;
  /** A capped slice of body.innerText. The LLM gets the page's textual content. */
  visibleText: string;
  headings: SnapshotHeading[];
  buttons: SnapshotButton[];
  inputs: SnapshotInput[];
  links: SnapshotLink[];
  meta: SnapshotMeta;
}

/**
 * Capture a structured snapshot of the page. Failures inside the browser
 * evaluate() fall back to empty arrays rather than throwing — the LLM still
 * gets a partially-useful payload, and the caller decides whether the partial
 * data is enough to act on.
 */
export async function collectPageSnapshot(page: Page): Promise<PageSnapshot> {
  const started = Date.now();
  const url = page.url();
  const title = await page.title().catch(() => '');

  const visibleText = (
    await page
      .locator('body')
      .innerText({ timeout: LIMITS.evalTimeoutMs })
      .catch(() => '')
  ).slice(0, LIMITS.visibleTextChars);

  // All structural collection happens in a single page.evaluate() so we make
  // ONE round-trip across the CDP bridge instead of N. The numeric caps come
  // through as args so the evaluate body doesn't need access to LIMITS.
  const collected = await page
    .evaluate(
      (caps) => {
        // --- helpers (must be self-contained inside evaluate) ---------------
        const isVisible = (el: Element): boolean => {
          const node = el as HTMLElement;
          if (!node) return false;
          if (node.hidden) return false;
          const rect = node.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) return false;
          const style = window.getComputedStyle(node);
          if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') {
            return false;
          }
          return true;
        };

        const clip = (s: string | null | undefined, n: number): string => {
          if (!s) return '';
          const trimmed = s.replace(/\s+/g, ' ').trim();
          return trimmed.length > n ? `${trimmed.slice(0, n)}…` : trimmed;
        };

        const primaryClassToken = (el: Element): string | null => {
          const cls = (el as HTMLElement).className;
          if (typeof cls !== 'string' || cls.length === 0) return null;
          const first = cls.split(/\s+/).find(Boolean);
          return first ?? null;
        };

        /** Build a best-effort, short selector hint for this element. */
        const hintFor = (el: Element): string | null => {
          const node = el as HTMLElement;
          if (node.id && /^[a-zA-Z][\w-]*$/.test(node.id)) return `#${node.id}`;
          const dataTestid = node.getAttribute('data-testid');
          if (dataTestid) return `[data-testid="${dataTestid}"]`;
          const aria = node.getAttribute('aria-label');
          if (aria && aria.length < 60) return `[aria-label="${aria}"]`;
          const name = node.getAttribute('name');
          if (name) return `${node.tagName.toLowerCase()}[name="${name}"]`;
          return null;
        };

        let truncated = false;

        // --- headings -------------------------------------------------------
        const headings: SnapshotHeading[] = [];
        for (const h of Array.from(document.querySelectorAll('h1, h2, h3'))) {
          if (!isVisible(h)) continue;
          if (headings.length >= caps.maxHeadings) {
            truncated = true;
            break;
          }
          const text = clip((h as HTMLElement).innerText, caps.textPerElement);
          if (!text) continue;
          const tag = h.tagName.toLowerCase();
          const level = (tag === 'h1' ? 1 : tag === 'h2' ? 2 : 3) as 1 | 2 | 3;
          headings.push({ level, text });
        }

        // --- buttons + button-like elements --------------------------------
        const buttons: SnapshotButton[] = [];
        const buttonNodes = Array.from(
          document.querySelectorAll(
            'button, [role="button"], input[type="button"], input[type="submit"]',
          ),
        );
        for (const node of buttonNodes) {
          if (!isVisible(node)) continue;
          if (buttons.length >= caps.maxButtons) {
            truncated = true;
            break;
          }
          const el = node as HTMLButtonElement;
          const disabled =
            el.disabled === true ||
            el.getAttribute('aria-disabled') === 'true' ||
            el.getAttribute('data-disabled') === 'true';
          buttons.push({
            text: clip(el.innerText ?? el.value ?? '', caps.textPerElement),
            ariaLabel: clip(el.getAttribute('aria-label'), caps.attrLen) || null,
            role: el.getAttribute('role'),
            disabled,
            visible: true,
            primaryClass: primaryClassToken(el),
            hintSelector: hintFor(el),
          });
        }

        // --- inputs ---------------------------------------------------------
        const inputs: SnapshotInput[] = [];
        const inputNodes = Array.from(document.querySelectorAll('input, textarea, select'));
        for (const node of inputNodes) {
          if (!isVisible(node)) continue;
          if (inputs.length >= caps.maxInputs) {
            truncated = true;
            break;
          }
          const el = node as HTMLInputElement;
          const type = el.getAttribute('type');
          // We NEVER ship the value itself. We only ship "has a value or not".
          const rawValue = (el.value ?? '').trim();
          inputs.push({
            type,
            name: clip(el.getAttribute('name'), caps.attrLen) || null,
            placeholder: clip(el.getAttribute('placeholder'), caps.attrLen) || null,
            ariaLabel: clip(el.getAttribute('aria-label'), caps.attrLen) || null,
            hasValue: rawValue.length > 0,
            required: el.required === true || el.getAttribute('aria-required') === 'true',
            visible: true,
          });
        }

        // --- links ----------------------------------------------------------
        const links: SnapshotLink[] = [];
        for (const node of Array.from(document.querySelectorAll('a'))) {
          if (!isVisible(node)) continue;
          if (links.length >= caps.maxLinks) {
            truncated = true;
            break;
          }
          const el = node as HTMLAnchorElement;
          links.push({
            text: clip(el.innerText, caps.textPerElement),
            href: el.getAttribute('href'),
          });
        }

        const iframeCount = document.querySelectorAll('iframe').length;

        // Does the page have a visible dialog? Used by the LLM as a strong
        // hint that something is blocking interaction.
        const dialogSelectors = '[role="dialog"], [aria-modal="true"]';
        const hasVisibleDialog = Array.from(document.querySelectorAll(dialogSelectors)).some(
          (el) => isVisible(el),
        );

        // Local type re-declarations so this evaluate body stays self-contained.
        type SnapshotButton = {
          text: string;
          ariaLabel: string | null;
          role: string | null;
          disabled: boolean;
          visible: boolean;
          primaryClass: string | null;
          hintSelector: string | null;
        };
        type SnapshotInput = {
          type: string | null;
          name: string | null;
          placeholder: string | null;
          ariaLabel: string | null;
          hasValue: boolean;
          required: boolean;
          visible: boolean;
        };
        type SnapshotLink = { text: string; href: string | null };
        type SnapshotHeading = { level: 1 | 2 | 3; text: string };

        return {
          headings,
          buttons,
          inputs,
          links,
          iframeCount,
          hasVisibleDialog,
          truncated,
        };
      },
      LIMITS,
    )
    .catch(() => ({
      headings: [] as SnapshotHeading[],
      buttons: [] as SnapshotButton[],
      inputs: [] as SnapshotInput[],
      links: [] as SnapshotLink[],
      iframeCount: 0,
      hasVisibleDialog: false,
      truncated: false,
    }));

  return {
    url,
    title,
    visibleText,
    headings: collected.headings,
    buttons: collected.buttons,
    inputs: collected.inputs,
    links: collected.links,
    meta: {
      collectionDurationMs: Date.now() - started,
      truncated: collected.truncated,
      iframeCount: collected.iframeCount,
      hasVisibleDialog: collected.hasVisibleDialog,
    },
  };
}

/**
 * Strip PII-shaped substrings from visible text BEFORE we hand it to the LLM.
 * Cheap defence-in-depth: card numbers and email addresses should never be in
 * the test data we run with, but a misconfiguration shouldn't be the only thing
 * standing between an LLM provider and a real card.
 *
 * Patterns (intentionally conservative — false positives are fine, leaks aren't):
 *   - 13–19 digit runs (card numbers; supports dashes and spaces)
 *   - email addresses
 *   - US SSN shape
 *   - CVV-shaped 3–4 digit run preceded by "CVV"/"CVC"/"Security code"
 */
export function redactSnapshotText(text: string): string {
  return text
    .replace(/\b(?:\d[ -]?){13,19}\b/g, '[REDACTED_CARD]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[REDACTED_SSN]')
    .replace(/(CVV|CVC|Security\s*code)\s*[:#]?\s*\d{3,4}\b/gi, '$1: [REDACTED_CVV]');
}

/**
 * Apply `redactSnapshotText` to the parts of the snapshot the LLM will see.
 * Returns a new snapshot — the original is untouched.
 */
export function redactSnapshot(snapshot: PageSnapshot): PageSnapshot {
  return {
    ...snapshot,
    visibleText: redactSnapshotText(snapshot.visibleText),
    headings: snapshot.headings.map((h) => ({ ...h, text: redactSnapshotText(h.text) })),
    buttons: snapshot.buttons.map((b) => ({
      ...b,
      text: redactSnapshotText(b.text),
      ariaLabel: b.ariaLabel ? redactSnapshotText(b.ariaLabel) : null,
    })),
    links: snapshot.links.map((l) => ({ ...l, text: redactSnapshotText(l.text) })),
  };
}
