/**
 * store-adapters/index.ts — adapter registry.
 *
 * `resolveStoreAdapter(url)` returns the first adapter that claims the URL,
 * or null (→ the generic Shopify-style flow handles it). Add new store
 * families by appending to ADAPTERS.
 */
import type { StoreAdapter } from './types.js';
import { nikeAdapter } from './nike.js';

export type {
  StoreAdapter,
  AddToCartConfirmation,
  CheckoutEntryResult,
  EventSink,
} from './types.js';
export { nikeAdapter, isNikeStore } from './nike.js';

const ADAPTERS: readonly StoreAdapter[] = [nikeAdapter];

export function resolveStoreAdapter(url: string | undefined | null): StoreAdapter | null {
  if (!url) return null;
  return ADAPTERS.find((a) => a.matches(url)) ?? null;
}
