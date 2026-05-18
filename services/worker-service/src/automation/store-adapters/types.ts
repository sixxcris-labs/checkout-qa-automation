/**
 * store-adapters/types.ts — the StoreAdapter contract.
 *
 * The generic checkout runner stays the default. Store-specific quirks (Nike
 * isn't a Shopify store, its `/checkout` is an empty shell, its bag/cart DOM
 * is bespoke) are isolated behind this interface so they don't leak into the
 * generic flow. One adapter per store family; `resolveStoreAdapter()` picks
 * one by URL or returns null (→ generic behavior).
 */
import type { Page } from 'playwright';
import type { CheckoutJobInput, JobEvent } from '@checkout-qa/shared';
import type { ClickMetricsRecorder } from '../../analytics/click-metrics.js';

export type EventSink = (event: JobEvent) => void;

/** The slice of job input a variant selector needs. */
export type VariantSelectionInput = Pick<
  CheckoutJobInput,
  'variantMode' | 'variantOptions'
>;

export interface AddToCartConfirmation {
  success: boolean;
  /** Which signal(s) decided the outcome — surfaced in logs for debugging. */
  signals: string[];
}

export interface CheckoutEntryResult {
  reached: boolean;
  /**
   * True when entry failed specifically because the cart/bag is empty (the
   * add-to-cart never persisted) — lets the caller emit a precise error
   * instead of a generic "checkout entry failed".
   */
  cartEmpty?: boolean;
}

export interface StoreAdapter {
  /** Stable identifier, e.g. "nike". Used for logs + branch decisions. */
  readonly name: string;

  /** True if this adapter should handle the given store / page URL. */
  matches(url: string): boolean;

  /**
   * Read a numeric bag/cart count if the store exposes one, else null.
   * Used to capture a baseline before add-to-cart and to detect increments.
   */
  readCartCount(page: Page): Promise<number | null>;

  /**
   * Confirm the item actually persisted in the bag/cart using
   * store-specific signals. Must NOT treat generic "checkout" chrome as
   * proof on stores where that chrome is always present.
   */
  confirmAddToCart(
    page: Page,
    emit: EventSink,
    previousCartCount?: number | null,
  ): Promise<AddToCartConfirmation>;

  /**
   * Drive entry into the checkout from a post-add-to-cart state. Returns
   * `cartEmpty: true` when the failure is a non-persisted cart.
   */
  enterCheckout(
    page: Page,
    storeUrl: string,
    emit: EventSink,
    clickMetrics?: ClickMetricsRecorder,
  ): Promise<CheckoutEntryResult>;

  /**
   * Optional: store-specific product variant (size/color) selection. Return
   * true if a buyable variant ended up selected. When absent, the generic
   * variant-selection flow handles the store. Nike needs this because its
   * sizes are hidden radio inputs with paired labels, not buttons.
   */
  selectVariant?(
    page: Page,
    input: VariantSelectionInput,
    emit: EventSink,
    clickMetrics?: ClickMetricsRecorder,
  ): Promise<boolean>;

  /**
   * Optional: detect a store-specific blocked / throttled / bot-wall state.
   * Returns `{ blocked: true, reason }` when the store is gating the run.
   */
  detectBlocked?(page: Page): Promise<{ blocked: boolean; reason?: string }>;
}
