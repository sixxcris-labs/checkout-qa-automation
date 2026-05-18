/**
 * product-resolver.ts — resolve a Shopify product URL from keyword tokens.
 *
 * Strategy: fetch the storefront's public `/products.json?limit=250`, validate
 * the response shape (queue/throttle HTML caught BEFORE JSON.parse), normalize
 * + tokenize each candidate's title/tags/vendor/handle, score against the
 * caller's keywords, and return the single highest-confidence match. Ambiguous
 * top-2 ties fail the job rather than guess.
 *
 * Out of scope: proxy rotation, queue bypass, captcha solving, drop monitoring,
 * cross-job caching. One fresh fetch per job; one network retry on 5xx/timeout.
 */
import type { JobEvent } from '@checkout-qa/shared';
import { makeEvent as ev } from '../automation/safe-action.js';

type EventSink = (event: JobEvent) => void;

export interface ProductMatchFilters {
  include?: string[];
  exclude?: string[];
  preferredVendor?: string;
  preferredTags?: string[];
  minScore?: number;
  maxCandidates?: number;
}

export interface ResolverInput {
  storeUrl: string;
  keywords: string[];
  productMatch?: ProductMatchFilters;
  emit?: EventSink;
}

export interface ProductCandidate {
  title: string;
  handle: string;
  vendor?: string;
  tags: string[];
  productUrl: string;
  score: number;
  matchedTerms: string[];
}

export interface ResolverResult {
  enabled: true;
  storeUrl: string;
  source: string;
  keywords: string[];
  resolved: true;
  productUrl: string;
  handle: string;
  title: string;
  vendor?: string;
  tags: string[];
  matchScore: number;
  matchedTerms: string[];
  topCandidates: ProductCandidate[];
}

export type ResolverFailureReason =
  | 'queue_or_throttle'
  | 'invalid_payload'
  | 'no_match'
  | 'ambiguous'
  | 'network'
  | 'fetch_status';

export class ProductResolverError extends Error {
  readonly reason: ResolverFailureReason;
  readonly diagnostics: Record<string, unknown>;
  constructor(reason: ResolverFailureReason, message: string, diagnostics: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ProductResolverError';
    this.reason = reason;
    this.diagnostics = diagnostics;
  }
}

const DEFAULT_MIN_SCORE = 0.65;
const AMBIGUITY_GAP = 0.08;
const DEFAULT_MAX_CANDIDATES = 5;
const FETCH_TIMEOUT_MS = 8_000;
const RETRY_COUNT = 1;

interface ShopifyProductsJson {
  products: ShopifyProduct[];
}
interface ShopifyProduct {
  id: number;
  title: string;
  handle: string;
  vendor?: string;
  tags?: string[] | string;
  variants?: Array<{ id: number; available?: boolean; sku?: string; price?: string }>;
}

/* ---------------------------------------------------------------------- */
/* Normalization + tokenization                                           */
/* ---------------------------------------------------------------------- */

export function normalize(input: string): string {
  return input
    .toLowerCase()
    .replace(/[®™©]/g, ' ')
    .replace(/[/\\,_]/g, ' ')
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(input: string): string[] {
  const normalized = normalize(input);
  if (!normalized) return [];
  const tokens = normalized.split(/[\s-]+/).filter(Boolean);
  // Light singular/plural collapse — "shirts" → "shirt", "boxes" → "box".
  return tokens.map((t) => {
    if (t.length > 4 && t.endsWith('ies')) return `${t.slice(0, -3)}y`;
    if (t.length > 3 && t.endsWith('es') && !t.endsWith('ses')) return t.slice(0, -2);
    if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) return t.slice(0, -1);
    return t;
  });
}

/* ---------------------------------------------------------------------- */
/* Scoring                                                                */
/* ---------------------------------------------------------------------- */

interface ScoreInputs {
  keywordTokens: string[];
  titleTokens: string[];
  handleTokens: string[];
  tagTokens: string[];
  vendorTokens: string[];
  normalizedTitle: string;
  normalizedKeywordPhrase: string;
}

function scoreCandidate(i: ScoreInputs): { score: number; matchedTerms: string[] } {
  const matched = new Set<string>();
  let score = 0;

  // Strongest: exact full-phrase appearance in the title.
  if (
    i.normalizedKeywordPhrase.length > 0 &&
    i.normalizedTitle.includes(i.normalizedKeywordPhrase)
  ) {
    score += 0.55;
  }

  // Per-token contributions, weighted by field.
  const titleSet = new Set(i.titleTokens);
  const handleSet = new Set(i.handleTokens);
  const tagSet = new Set(i.tagTokens);
  const vendorSet = new Set(i.vendorTokens);

  let titleHits = 0;
  for (const t of i.keywordTokens) {
    if (titleSet.has(t)) {
      score += 0.18;
      titleHits += 1;
      matched.add(t);
    } else if (handleSet.has(t)) {
      score += 0.1;
      matched.add(t);
    } else if (tagSet.has(t)) {
      score += 0.07;
      matched.add(t);
    } else if (vendorSet.has(t)) {
      score += 0.05;
      matched.add(t);
    }
  }

  // Bonus: ALL keyword tokens present in the title.
  if (i.keywordTokens.length > 0 && titleHits === i.keywordTokens.length) {
    score += 0.15;
  }

  // Cap.
  return { score: Math.min(score, 1), matchedTerms: [...matched] };
}

/* ---------------------------------------------------------------------- */
/* Fetch with queue/throttle detection                                    */
/* ---------------------------------------------------------------------- */

function looksLikeQueueOrChallenge(bodySample: string): boolean {
  const lower = bodySample.toLowerCase();
  return (
    /<\s*html|<!doctype/.test(lower) ||
    /cf[-_]?challenge|cloudflare|just a moment|waiting room|queue|throttle|captcha|attention required|access denied/.test(
      lower,
    )
  );
}

async function fetchProductsJson(
  storeUrl: string,
): Promise<{ payload: ShopifyProductsJson; source: string }> {
  const base = new URL(storeUrl).origin;
  const source = `${base}/products.json?limit=250`;

  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_COUNT; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(source, {
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'Cache-Control': 'no-cache',
        },
      });
      clearTimeout(timer);

      if (res.status >= 500) {
        lastError = new ProductResolverError(
          'fetch_status',
          `products.json returned HTTP ${res.status}`,
          { status: res.status, source },
        );
        continue;
      }
      if (!res.ok) {
        throw new ProductResolverError(
          'fetch_status',
          `products.json returned HTTP ${res.status}`,
          { status: res.status, source },
        );
      }

      const contentType = res.headers.get('content-type') ?? '';
      const text = await res.text();
      const sample = text.slice(0, 300);
      if (!contentType.includes('json') || looksLikeQueueOrChallenge(sample)) {
        throw new ProductResolverError(
          'queue_or_throttle',
          'products.json returned non-JSON / challenge HTML',
          { contentType, bodySample: sample, source },
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        throw new ProductResolverError(
          'invalid_payload',
          'products.json body was not valid JSON',
          { parseError: (err as Error).message, bodySample: sample, source },
        );
      }
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        !Array.isArray((parsed as ShopifyProductsJson).products)
      ) {
        throw new ProductResolverError(
          'invalid_payload',
          'products.json missing "products" array',
          { bodySample: sample, source },
        );
      }
      return { payload: parsed as ShopifyProductsJson, source };
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof ProductResolverError && err.reason !== 'fetch_status') throw err;
      lastError = err;
    }
  }
  if (lastError instanceof ProductResolverError) throw lastError;
  throw new ProductResolverError(
    'network',
    `Could not fetch products.json: ${(lastError as Error)?.message ?? 'unknown error'}`,
    { source },
  );
}

/* ---------------------------------------------------------------------- */
/* Resolver entrypoint                                                    */
/* ---------------------------------------------------------------------- */

function tagList(raw: ShopifyProduct['tags']): string[] {
  if (Array.isArray(raw)) return raw.map((t) => String(t));
  if (typeof raw === 'string') return raw.split(',').map((t) => t.trim()).filter(Boolean);
  return [];
}

export async function resolveShopifyProduct(input: ResolverInput): Promise<ResolverResult> {
  const emit = input.emit ?? (() => undefined);
  const keywords = (input.keywords ?? []).filter((k) => k.trim().length > 0);
  if (keywords.length === 0) {
    throw new ProductResolverError('no_match', 'keywords are required for resolver', {
      keywords,
    });
  }
  const minScore = input.productMatch?.minScore ?? DEFAULT_MIN_SCORE;
  const maxCandidates = input.productMatch?.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
  const includeTokens = (input.productMatch?.include ?? []).flatMap(tokenize);
  const excludeTokens = (input.productMatch?.exclude ?? []).flatMap(tokenize);
  const preferredVendor = input.productMatch?.preferredVendor
    ? normalize(input.productMatch.preferredVendor)
    : undefined;
  const preferredTagTokens = (input.productMatch?.preferredTags ?? []).flatMap(tokenize);

  emit(
    ev('product.resolve.started', 'Resolving product from keywords.', 'info', {
      storeUrl: input.storeUrl,
      keywords,
      minScore,
    }),
  );

  const { payload, source } = await fetchProductsJson(input.storeUrl);
  emit(
    ev(
      'product.resolve.fetch.completed',
      `Fetched ${payload.products.length} products from products.json.`,
      'info',
      { source, productCount: payload.products.length },
    ),
  );

  const keywordTokens = keywords.flatMap(tokenize);
  const normalizedKeywordPhrase = normalize(keywords.join(' '));
  const base = input.storeUrl.replace(/\/$/, '');

  const scored: ProductCandidate[] = [];
  for (const product of payload.products) {
    const title = product.title ?? '';
    const handle = product.handle ?? '';
    const vendor = product.vendor;
    const tags = tagList(product.tags);
    const titleTokens = tokenize(title);
    const handleTokens = tokenize(handle.replace(/-/g, ' '));
    const tagTokens = tags.flatMap(tokenize);
    const vendorTokens = vendor ? tokenize(vendor) : [];
    const normalizedTitle = normalize(title);

    // Hard reject on excludes (any exclude token present in title/tags/handle).
    const allCandidateTokens = new Set([
      ...titleTokens,
      ...handleTokens,
      ...tagTokens,
      ...vendorTokens,
    ]);
    if (excludeTokens.some((t) => allCandidateTokens.has(t))) continue;
    // Required include tokens — every include must be present somewhere.
    if (includeTokens.length > 0 && !includeTokens.every((t) => allCandidateTokens.has(t))) continue;

    const { score: baseScore, matchedTerms } = scoreCandidate({
      keywordTokens,
      titleTokens,
      handleTokens,
      tagTokens,
      vendorTokens,
      normalizedTitle,
      normalizedKeywordPhrase,
    });

    let score = baseScore;
    if (preferredVendor && vendor && normalize(vendor) === preferredVendor) score += 0.05;
    if (preferredTagTokens.length > 0 && preferredTagTokens.some((t) => tagTokens.includes(t))) {
      score += 0.05;
    }
    score = Math.min(score, 1);

    if (score <= 0) continue;
    scored.push({
      title,
      handle,
      vendor,
      tags,
      productUrl: `${base}/products/${handle}`,
      score: Number(score.toFixed(4)),
      matchedTerms,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  const topCandidates = scored.slice(0, maxCandidates);

  if (topCandidates.length === 0 || topCandidates[0]!.score < minScore) {
    emit(
      ev('product.resolve.no_match', 'No product cleared the match threshold.', 'warn', {
        keywords,
        minScore,
        topCandidates,
      }),
    );
    throw new ProductResolverError(
      'no_match',
      `no product matched keywords; topCandidates=${JSON.stringify(
        topCandidates.map((c) => ({ title: c.title, score: c.score })),
      )}`,
      { keywords, minScore, topCandidates },
    );
  }
  const winner = topCandidates[0]!;
  const runnerUp = topCandidates[1];
  if (runnerUp && winner.score - runnerUp.score < AMBIGUITY_GAP) {
    emit(
      ev(
        'product.resolve.ambiguous',
        'Top candidates are too close — refusing to guess.',
        'warn',
        { keywords, topCandidates, gap: winner.score - runnerUp.score, requiredGap: AMBIGUITY_GAP },
      ),
    );
    throw new ProductResolverError(
      'ambiguous',
      `ambiguous product match; topCandidates=${JSON.stringify(
        topCandidates.map((c) => ({ title: c.title, score: c.score })),
      )}`,
      { keywords, topCandidates, gap: winner.score - runnerUp.score },
    );
  }

  const result: ResolverResult = {
    enabled: true,
    storeUrl: input.storeUrl,
    source,
    keywords,
    resolved: true,
    productUrl: winner.productUrl,
    handle: winner.handle,
    title: winner.title,
    vendor: winner.vendor,
    tags: winner.tags,
    matchScore: winner.score,
    matchedTerms: winner.matchedTerms,
    topCandidates,
  };
  emit(
    ev('product.resolved', `Resolved product "${winner.title}" (score ${winner.score}).`, 'info', {
      productUrl: winner.productUrl,
      matchScore: winner.score,
      matchedTerms: winner.matchedTerms,
      topCandidates,
    }),
  );
  return result;
}
