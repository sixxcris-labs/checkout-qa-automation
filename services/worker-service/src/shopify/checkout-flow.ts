/**
 * checkout-flow.ts — the Shopify checkout-QA flow.
 *
 * Orchestrates the full journey using ONLY the safe-action primitive:
 *
 *   storefront/product → add to cart → detect cart drawer/cart state
 *     → enter checkout with fallbacks → fill contact + shipping fields
 *     → continue → reach FINAL REVIEW page → STOP
 *
 * Storefront and checkout form interactions use the safe-action primitive where
 * possible, and adaptive checkout entry records the fallback path used. The flow
 * NEVER clicks "Place Order". When it detects the review page it returns control
 * to the runner, which decides (based on the job target and whether a human
 * approval exists) whether to stop as `success` or hold as `awaiting_approval`.
 *
 * Returns the outcome so the runner can set the final job status.
 */
import type { Page } from "playwright";
import type { CheckoutJobInput, JobEvent } from "@checkout-qa/shared";
import { shouldSimulateFullCheckout } from "@checkout-qa/shared";
import {
  findFirstVisible,
  safeClick,
  verify,
  makeEvent as ev,
} from "../automation/safe-action.js";
import type { InteractionProfile } from "../automation/interaction-profile.js";
import type { JobProfiler } from "../automation/action-profiler.js";
import type { ClickMetricsRecorder } from "../analytics/click-metrics.js";
import { resilientFill } from "../automation/resilient-fill.js";
import { detectPaymentFrame } from "./payment-iframe.js";
import {
  ADD_TO_CART,
  CHECKOUT_FIELDS,
  CONTINUE_BUTTON,
  REVIEW_PAGE_MARKERS,
  PLACE_ORDER_BUTTON,
} from "./selectors.js";
import {
  confirmAddToCart,
  enterCheckout,
  getCartCount,
  type NikeEntryOutcome,
} from "./adaptive-checkout.js";
import { resolveStoreAdapter } from "../automation/store-adapters/index.js";
import { captureFinalStopScreenshot } from "./final-stop-artifact.js";
import {
  ensureAvailableVariant,
  waitForAddToCartReady,
  radioVariantState,
} from "./variant-selection.js";
import { runPaymentSimulation } from "./payment-simulation.js";
import { handlePasswordGate } from "./password-gate.js";
import { dismissCheckoutOverlays } from "./overlay-dismiss.js";
import { installShopPayBlock, hideShopPayUI } from "./shop-pay-block.js";
import {
  captureCheckoutDiagnostics,
  detectAndEmitState,
} from "./checkout-state-detector.js";
import {
  resolveShopifyProduct,
  ProductResolverError,
  type ResolverResult,
} from "./product-resolver.js";
import {
  recoverWithAi,
  AiRecoveryBudget,
  aiRecoveryConfig,
  type RecoveryContext,
  type RecoveryOutcome,
} from "../ai/index.js";

type EventSink = (event: JobEvent) => void;

/** Resolver outcome surfaced into the run metrics. */
export type ProductResolverOutcome =
  | (ResolverResult & { resolved: true })
  | {
      enabled: true;
      storeUrl: string;
      keywords: string[];
      resolved: false;
      failureReason: string;
      message: string;
      diagnostics: Record<string, unknown>;
    };

/** What the flow reports back to the runner. */
export interface CheckoutFlowResult {
  /** True if the flow reached the final review page. */
  reachedReview: boolean;
  /** True if a payment iframe was detected (a checkout-step checkpoint). */
  paymentStepReached: boolean;
  /** Legacy compatibility field; always false in the current flow. */
  orderPlaced: boolean;
  /** Legacy compatibility field; always false in the current flow. */
  confirmationReached: boolean;
  /** Set if the flow stopped early because something could not be verified. */
  stoppedReason?: string;
  /** Resolver telemetry, populated only when keywords-based resolution ran. */
  productResolver?: ProductResolverOutcome;
  /** True if AI recovery was invoked during this flow (regardless of outcome). */
  aiRecoveryUsed?: boolean;
  /** The last AI recovery outcome, when invoked. */
  aiRecoveryOutcome?: RecoveryOutcome;
}

/** A signal the runner can flip to ask the flow to abort at the next checkpoint. */
export interface CancellationToken {
  cancelled: boolean;
}

function checkCancelled(token: CancellationToken, emit: EventSink): void {
  if (token.cancelled) {
    emit(
      ev(
        "flow.cancelled",
        "Cancellation observed — stopping at safe checkpoint.",
        "warn",
      ),
    );
    throw new FlowAbort("cancelled");
  }
}

/** Thrown to unwind the flow cleanly when stopping early. */
export class FlowAbort extends Error {
  constructor(public readonly reason: string) {
    super(`Flow aborted: ${reason}`);
    this.name = "FlowAbort";
  }
}

export interface RunCheckoutFlowDeps {
  page: Page;
  input: CheckoutJobInput;
  emit: EventSink;
  /** Called at each checkpoint so the runner can snapshot the page. */
  checkpoint: (name: string) => Promise<void>;
  /** Whether screenshot artifacts are enabled for this run. */
  shouldCaptureScreenshots: boolean;
  cancellation: CancellationToken;
  /** Active interaction profile (governs adaptive fallbacks). */
  profile?: InteractionProfile;
  /** Per-job profiler — receives counter increments + stage timings. */
  profiler?: JobProfiler;
  /** Per-job click telemetry recorder. */
  clickMetrics?: ClickMetricsRecorder;
}

/**
 * Run the Shopify checkout-QA flow.
 *
 * Throws FlowAbort for an expected early stop (cancellation, verification gate);
 * the runner translates that into a failed/cancelled job. Returns normally with
 * `reachedReview: true` when the review page is reached.
 */
export async function runShopifyCheckoutFlow(
  deps: RunCheckoutFlowDeps,
): Promise<CheckoutFlowResult> {
  const {
    page,
    input,
    emit,
    checkpoint,
    shouldCaptureScreenshots,
    cancellation,
    profile,
    profiler,
    clickMetrics,
  } = deps;
  const result: CheckoutFlowResult = {
    reachedReview: false,
    paymentStepReached: false,
    orderPlaced: false,
    confirmationReached: false,
  };

  const aiBudget = new AiRecoveryBudget({
    maxAttempts: aiRecoveryConfig.maxAttemptsPerJob,
    maxElapsedMs:
      aiRecoveryConfig.perCallBudgetMs * aiRecoveryConfig.maxAttemptsPerJob,
  });
  const tryAiRecovery = (context: RecoveryContext) =>
    recoverWithAi({
      page,
      emit,
      context,
      config: aiRecoveryConfig,
      budget: aiBudget,
      profiler,
      clickMetrics,
    });

  // Install the Shop Pay block BEFORE the first navigation so the accelerator
  // JS never loads — the "Confirm it's you" modal then cannot pop after email
  // entry. Safe for guest-checkout QA; never blocks payment processing.
  await installShopPayBlock(page, emit);

  // --- 0. Resolve productUrl from keywords (Shopify products.json) -------
  // Skip when productUrl was provided directly. Failure → fail-fast with
  // structured diagnostics; runner surfaces it in the metrics JSON.
  let resolvedProductUrl: string | undefined = input.productUrl;
  if (!resolvedProductUrl && input.keywords && input.keywords.length > 0) {
    profiler?.mark("product.resolve");
    try {
      const resolved = await resolveShopifyProduct({
        storeUrl: input.storeUrl,
        keywords: input.keywords,
        productMatch: input.productMatch,
        emit,
      });
      resolvedProductUrl = resolved.productUrl;
      result.productResolver = resolved;
      profiler?.finish("product.resolve", true);
    } catch (err) {
      profiler?.finish("product.resolve", false);
      if (err instanceof ProductResolverError) {
        result.productResolver = {
          enabled: true,
          storeUrl: input.storeUrl,
          keywords: input.keywords,
          resolved: false,
          failureReason: err.reason,
          message: err.message,
          diagnostics: err.diagnostics,
        };
        result.stoppedReason = err.message;
        profiler?.setFinalStopReason(err.message);
        throw new FlowAbort(err.message);
      }
      throw err;
    }
  }

  // --- 0b. Strip ad/click tracking params from the product URL -----------
  // Hygienic regardless; also a diagnostic — if the silent add-to-bag
  // failure goes away, the tracking params were the cause. Bare product
  // path is kept; meaningful params (e.g. ?variant=) are preserved.
  if (resolvedProductUrl) {
    const sanitized = stripTrackingParams(resolvedProductUrl);
    if (sanitized.removed.length > 0) {
      emit(
        ev(
          "product.url.sanitized",
          `Stripped ${sanitized.removed.length} tracking param(s) from productUrl.`,
          "info",
          {
            removed: sanitized.removed,
            before: resolvedProductUrl,
            after: sanitized.url,
          },
        ),
      );
      resolvedProductUrl = sanitized.url;
    }
  }

  // --- 1. Navigate to the product / store --------------------------------
  profiler?.mark("product.nav");
  const startUrl = withCacheBust(resolvedProductUrl ?? input.storeUrl);
  emit(ev("product.nav.start", `Navigating to ${startUrl}.`));
  await page.goto(startUrl, { waitUntil: "domcontentloaded" });
  await checkpoint("landing");
  emit(
    ev("product.nav.ok", "Product/store page loaded.", "info", {
      url: page.url(),
    }),
  );
  profiler?.finish("product.nav");
  // Clear cookie/consent banners that load with the storefront before any
  // verify() gate can fail on a "covered" target downstream.
  await dismissCheckoutOverlays(page, emit, profiler, clickMetrics);
  await detectAndEmitState(page, emit, "after-product-nav");
  checkCancelled(cancellation, emit);

  // Shopify dev/staging stores may sit behind a password gate. Clear it before
  // attempting the product/checkout flow; this is a no-op for public stores.
  profiler?.mark("password.unlock");
  const gateCleared = await handlePasswordGate(
    page,
    emit,
    undefined,
    clickMetrics,
  );
  if (gateCleared) {
    await checkpoint("after-password-gate");
    if (
      resolvedProductUrl &&
      !sameOriginAndPath(page.url(), resolvedProductUrl)
    ) {
      emit(
        ev(
          "product.nav.retry",
          `Re-navigating to product URL after password gate.`,
        ),
      );
      await page.goto(withCacheBust(resolvedProductUrl), {
        waitUntil: "domcontentloaded",
      });
      await checkpoint("landing-after-gate");
    }
  }
  profiler?.finish("password.unlock", gateCleared);
  checkCancelled(cancellation, emit);

  profiler?.mark("variant.select");
  // Second pass — banners frequently slide in after first paint.
  await dismissCheckoutOverlays(page, emit, profiler, clickMetrics);
  // If the saved productUrl carries a stale `?variant=<id>` (the variant has
  // since been deleted/renumbered), Shopify renders "Cannot find variant"
  // and Add to Cart won't work. Detect that and re-navigate without the
  // stale param so Shopify auto-selects the first available variant.
  if (resolvedProductUrl && (await pageHasVariantError(page))) {
    const stripped = stripVariantParam(withCacheBust(resolvedProductUrl));
    emit(
      ev(
        "variant.url_stale",
        'Detected "Cannot find variant" — re-navigating without the stale variant param.',
        "warn",
        { original: resolvedProductUrl, stripped },
      ),
    );
    await page
      .goto(stripped, { waitUntil: "domcontentloaded" })
      .catch(() => undefined);
    await checkpoint("landing-stripped-variant");
  }
  try {
    await ensureAvailableVariant(page, input, emit, checkpoint, clickMetrics);
  } catch (err) {
    if (err instanceof FlowAbort && aiRecoveryConfig.enabled) {
      emit(
        ev(
          "ai.recovery.invoked",
          "AI recovery invoked for variant selection failure.",
          "info",
          {
            context: "variant_required",
          },
        ),
      );
      const variantOutcome = await tryAiRecovery("variant_required");
      emitAiRecoveryOutcome(emit, variantOutcome, "variant_required");
      result.aiRecoveryUsed = true;
      result.aiRecoveryOutcome = variantOutcome;
      if (variantOutcome.recovered) {
        await ensureAvailableVariant(
          page,
          input,
          emit,
          checkpoint,
          clickMetrics,
        );
      } else {
        throw err;
      }
    } else {
      throw err;
    }
  }
  await setQuantity(page, input.quantity, emit);
  // `variant.select.complete` is emitted once inside ensureAvailableVariant at
  // whichever return path succeeded — do NOT re-emit it here (was a duplicate).
  profiler?.finish("variant.select");
  checkCancelled(cancellation, emit);

  // --- 2. Add to cart ----------------------------------------------------
  profiler?.mark("add_to_cart");
  // Final clear right before the click. Any banner that survived earlier
  // passes (lazy-loaded CMP, deferred newsletter) gets one more chance.
  await dismissCheckoutOverlays(page, emit, profiler, clickMetrics);
  // Wait for ATC to be fully clickable (visible+enabled+boxed+uncovered+no
  // blocking modal). 20s budget covers slow stores like Kith/Nike.
  await waitForAddToCartReady(page, emit, { profiler });
  await detectAndEmitState(page, emit, "before-add-to-cart");
  const previousCartCount = await getCartCount(page);
  emit(ev("add_to_cart.find.start", "Looking for an add-to-cart button."));
  let addBtn = await findFirstVisible(
    page,
    ADD_TO_CART,
    emit,
    "add-to-cart button",
  );

  if (!addBtn && aiRecoveryConfig.enabled) {
    const outcome = await tryAiRecovery("add_to_cart_not_found");
    if (outcome.recovered) {
      await dismissCheckoutOverlays(page, emit, profiler, clickMetrics);
      await waitForAddToCartReady(page, emit, {
        profiler,
        timeoutMs: 8_000,
      }).catch(() => undefined);
      addBtn = await findFirstVisible(
        page,
        ADD_TO_CART,
        emit,
        "add-to-cart button",
      );
    }
    result.aiRecoveryUsed = true;
    result.aiRecoveryOutcome = outcome;
  }

  if (!addBtn) {
    profiler?.count("failedSelectors");
    profiler?.finish("add_to_cart", false);
    result.stoppedReason = "add-to-cart button not found";
    throw new FlowAbort(result.stoppedReason);
  }
  emit(ev("add_to_cart.find.hit", "Add-to-cart button found."));
  // Re-detect state with the ATC button as the target so coverage flips the
  // state to blocked_by_overlay instead of unknown when something's on top.
  await detectAndEmitState(page, emit, "before-add-to-cart-click", addBtn);

  let safeClickConfirmResult: Awaited<
    ReturnType<typeof confirmAddToCart>
  > | null = null;

  try {
    await safeClick(page, addBtn, emit, {
      label: "add-to-cart button",
      purpose: "add_to_cart",
      profile,
      profiler,
      clickMetrics,
      confirm: async (p) => {
        safeClickConfirmResult = await confirmAddToCart(
          p,
          emit,
          previousCartCount,
          input.storeUrl,
        );

        if (
          !safeClickConfirmResult.success &&
          safeClickConfirmResult.signals?.includes(
            "nike_add_to_bag_error_modal",
          )
        ) {
          result.stoppedReason = "nike_add_to_bag_error_modal";
          profiler?.setFinalStopReason("nike_add_to_bag_error_modal");
          throw new FlowAbort("nike_add_to_bag_error_modal");
        }

        return safeClickConfirmResult.success;
      },
      confirmLabel: "item added to cart",
      // If a banner slips in between detect+click, clear it and retry verify.
      onCovered: async () => {
        await dismissCheckoutOverlays(page, emit, profiler, clickMetrics);
      },
      // Layout on product pages keeps shifting after first paint (images load,
      // sticky bars settle). Don't click on stale coordinates.
      waitForStable: true,
    });
  } catch (err) {
    if (
      err instanceof FlowAbort &&
      err.reason === "nike_add_to_bag_error_modal"
    ) {
      result.stoppedReason = "nike_add_to_bag_error_modal";
      profiler?.setFinalStopReason("nike_add_to_bag_error_modal");
    }

    throw err;
  }
  emit(ev("add_to_cart.click", "Add-to-cart click completed."));
  // Check whether the cart count actually changed. If safeClick's confirm
  // returned false but didn't throw, the item may not have been added.
  const postAddCartCount = await getCartCount(page).catch(
    () => previousCartCount,
  );
  if (postAddCartCount === previousCartCount && aiRecoveryConfig.enabled) {
    emit(
      ev(
        "ai.recovery.invoked",
        "AI recovery invoked: cart empty after add-to-cart.",
        "info",
        {
          context: "cart_empty_after_add",
        },
      ),
    );
    const cartEmptyOutcome = await tryAiRecovery("cart_empty_after_add");
    emitAiRecoveryOutcome(emit, cartEmptyOutcome, "cart_empty_after_add");
    result.aiRecoveryUsed = true;
    result.aiRecoveryOutcome = cartEmptyOutcome;
  }
  await checkpoint("after-add-to-cart-click");
  await checkpoint("cart-drawer-or-cart-state");
  profiler?.finish("add_to_cart");
  await detectAndEmitState(page, emit, "after-add-to-cart");
  checkCancelled(cancellation, emit);

  // Store-adapter post-add-to-cart handling. For Nike, safeClick's confirm
  // may have returned uncertain (checkout chrome but no item); re-inspect
  // explicitly and retry Add to Bag exactly once.
  const storeAdapter =
    resolveStoreAdapter(input.storeUrl) ?? resolveStoreAdapter(page.url());
  const nikeOutcome: NikeEntryOutcome = {};
  if (storeAdapter?.name === "nike") {
    const confirmResult = await confirmAddToCart(
      page,
      emit,
      previousCartCount,
      input.storeUrl,
    );

    if (
      !confirmResult.success &&
      confirmResult.signals.includes("checkout_text_only")
    ) {
      // Verify-only (per design): if Nike cleared the size selection, don't
      // retry — that's the same uncertain-persistence outcome.
      const radio = await radioVariantState(page);
      const sizeReset = radio.availableCount > 0 && radio.checkedCount === 0;
      if (sizeReset) {
        nikeOutcome.cartEmpty = true;
        emit(
          ev(
            "nike.cart.confirm.cart_empty",
            "Nike size selection was reset after add-to-bag — not retrying.",
            "error",
            { availableRadios: radio.availableCount },
          ),
        );
      } else {
        emit(
          ev(
            "nike.cart.confirm.retry_add_to_bag",
            "Retrying Add to Bag once.",
            "warn",
            {
              reason: "checkout_text_only",
            },
          ),
        );
        await addBtn.scrollIntoViewIfNeeded().catch(() => undefined);
        await page
          .waitForLoadState("networkidle", { timeout: 2_000 })
          .catch(() => undefined);
        await safeClick(page, addBtn, emit, {
          label: "add-to-cart button (retry)",
          purpose: "add_to_cart",
          profile,
          profiler,
          clickMetrics,
          confirm: async (p) =>
            (await confirmAddToCart(p, emit, previousCartCount, input.storeUrl))
              .success,
          confirmLabel: "item added to cart (retry)",
          onCovered: async () => {
            await dismissCheckoutOverlays(page, emit, profiler, clickMetrics);
          },
          waitForStable: true,
        }).catch(() => undefined);
        await detectAndEmitState(page, emit, "after-add-to-cart-retry");
      }
    }
  }

  // --- 3. Enter checkout -------------------------------------------------
  profiler?.mark("checkout.entry");
  let checkoutEntered = await enterCheckout(
    page,
    input.storeUrl,
    emit,
    checkpoint,
    clickMetrics,
    nikeOutcome,
  );
  await checkpoint("checkout-entry");

  if (!checkoutEntered && aiRecoveryConfig.enabled) {
    const outcome = await tryAiRecovery("checkout_entry_failed");
    result.aiRecoveryUsed = true;
    result.aiRecoveryOutcome = outcome;
    if (outcome.recovered) {
      await page.waitForTimeout(500);
      checkoutEntered = await enterCheckout(
        page,
        input.storeUrl,
        emit,
        checkpoint,
        clickMetrics,
        nikeOutcome,
      );
      await checkpoint("checkout-entry-after-ai");
    }
  }

  if (!checkoutEntered) {
    profiler?.finish("checkout.entry", false);
    result.stoppedReason = nikeOutcome.cartEmpty
      ? "Nike add-to-cart did not persist item in cart"
      : "checkout entry failed";
    throw new FlowAbort(result.stoppedReason);
  }
  profiler?.finish("checkout.entry");
  checkCancelled(cancellation, emit);
  // Don't claim "Shopify checkout" for non-Shopify storefronts (e.g. Nike).
  // The /checkout path is generic; the page may be a custom checkout.
  const onNike = storeAdapter?.name === "nike";
  emit(
    ev(
      "checkout.detected",
      onNike ? "On the Nike checkout page." : "On a Shopify checkout page.",
      "info",
      {
        url: page.url(),
        platform: onNike ? "nike" : "shopify",
        isCheckoutNext: !onNike && page.url().includes("/checkouts/cn/"),
      },
    ),
  );
  emit(
    ev("checkout.entered", "Checkout page reached.", "info", {
      url: page.url(),
    }),
  );
  await detectAndEmitState(page, emit, "after-checkout-entry");

  // --- Hydration wait -------------------------------------------------------
  // Shopify Checkout Next renders a loading shell (skeleton) before the real
  // form hydrates. Do not assume checkout is ready just because the URL
  // contains /checkout. Wait for the skeleton to clear and a real field to
  // appear. Same helper also covers Nike-style /checkout pages.
  profiler?.mark("checkout.hydration");
  let hydrated = await waitForCheckoutHydration(page, emit);
  if (!hydrated) {
    const queueDetected = await detectQueueOrThrottle(page);
    const loadingShell = await isCheckoutLoadingShell(page);
    if (queueDetected) {
      emit(
        ev(
          "queue_or_throttle.detected",
          "Queue/throttle/waiting room detected.",
          "warn",
          {
            url: page.url(),
          },
        ),
      );
    }
    if (loadingShell) {
      emit(
        ev(
          "checkout.loading_shell_detected",
          "Checkout loading shell still visible.",
          "warn",
          {
            url: page.url(),
          },
        ),
      );
    }
    await checkpoint("checkout-hydration-timeout");
  }
  profiler?.finish("checkout.hydration", hydrated);

  // Dismiss any pre-fill overlays (cookie banners, region selectors, residual
  // marketing modals). The Shop "Confirm it's you" modal usually appears only
  // after the email is entered — handled inside fillCheckoutFields below.
  await hideShopPayUI(page, emit);
  const dismissed = await dismissCheckoutOverlays(
    page,
    emit,
    profiler,
    clickMetrics,
  );
  // Generic post-dismiss recovery: when dismissing on /checkout actually
  // closed something, the page may need a beat to settle and re-paint fields.
  // Rerun hydration + state detection rather than immediately failing.
  if (dismissed.dismissed > 0 && /\/checkout/i.test(page.url())) {
    profiler?.count("checkoutOverlayDismissals");
    emit(
      ev(
        "checkout.overlay.dismissed",
        "Dismissed an overlay on the checkout page.",
        "info",
        {
          url: page.url(),
          dismissed: dismissed.dismissed,
        },
      ),
    );
    emit(
      ev(
        "checkout.hydration.retryAfterOverlay",
        "Re-running hydration after overlay dismissal.",
        "info",
      ),
    );
    profiler?.count("checkoutHydrationRetries");
    if (!hydrated) {
      hydrated = await waitForCheckoutHydration(page, emit, {
        timeoutMs: 10_000,
      });
    }
    await detectAndEmitState(page, emit, "after-checkout-overlay-dismiss");
    profiler?.count("checkoutStateDetections");
  }

  // --- 5. Fill contact + shipping fields --------------------------------
  profiler?.mark("contact.fill");
  const fillSummary = await fillCheckoutFields(
    page,
    input,
    emit,
    checkpoint,
    clickMetrics,
  );
  await checkpoint("checkout-filled");
  if (fillSummary.filledCount > 0) {
    emit(
      ev(
        "checkout.fields_ready",
        "Checkout contact/shipping fields filled.",
        "info",
        {
          url: page.url(),
          filledCount: fillSummary.filledCount,
          attemptedCount: fillSummary.attemptedCount,
        },
      ),
    );
  } else {
    emit(
      ev(
        "checkout.fields_empty",
        "Checkout reached but no fillable fields were visible.",
        "warn",
        {
          url: page.url(),
          attemptedCount: fillSummary.attemptedCount,
          missingFields: fillSummary.missingFields,
        },
      ),
    );
  }
  profiler?.finish("contact.fill", fillSummary.filledCount > 0);
  checkCancelled(cancellation, emit);

  // Fail fast: checkout was reached but no expected field was present. Continue/
  // review loops can't recover from this — better to classify and stop.
  if (fillSummary.filledCount === 0) {
    const diag = await captureCheckoutDiagnostics(page).catch(() => null);
    const detectedState = diag?.lastDetectedState ?? "unknown";
    result.stoppedReason = onNike
      ? "Nike checkout blocked or empty after real checkout entry."
      : `Checkout reached but no fillable fields were visible; state=${detectedState}`;
    const diagnostics = {
      url: page.url(),
      lastDetectedState: detectedState,
      visibleFieldCount: diag?.visibleFieldCount ?? 0,
      visibleButtonLabels: diag?.visibleButtonLabels ?? [],
      visibleLinkLabels: diag?.visibleLinkLabels ?? [],
      hasBlockingOverlay: diag?.hasBlockingOverlay ?? false,
      hasContactMarkers: diag?.hasContactMarkers ?? false,
      hasShippingMarkers: diag?.hasShippingMarkers ?? false,
      hasDeliveryMarkers: diag?.hasDeliveryMarkers ?? false,
      hasPaymentMarkers: diag?.hasPaymentMarkers ?? false,
      hasOrderSummaryMarkers: diag?.hasOrderSummaryMarkers ?? false,
      documentTitle: diag?.documentTitle ?? "",
      bodyTextSample: diag?.bodyTextSample ?? "",
      visibleInputCount: diag?.visibleInputCount ?? 0,
      iframeCount: diag?.iframeCount ?? 0,
      iframeSources: diag?.iframeSources ?? [],
      formCount: diag?.formCount ?? 0,
      modalCount: diag?.modalCount ?? 0,
      hasLoadingIndicators: diag?.hasLoadingIndicators ?? false,
      hasSigninOrMemberKeywords: diag?.hasSigninOrMemberKeywords ?? false,
      hasCartOrSummaryKeywords: diag?.hasCartOrSummaryKeywords ?? false,
      attemptedFields: fillSummary.attemptedCount,
      missingFields: fillSummary.missingFields,
    };
    emit(ev("review.not_reached", result.stoppedReason, "warn", diagnostics));
    emit(
      ev(
        "checkout.finalDetection.failedWithDiagnostics",
        "Checkout reached but no fillable fields were visible.",
        "warn",
        diagnostics,
      ),
    );
    profiler?.setFinalStopReason(result.stoppedReason);
    await checkpoint("flow-end-no-fields");
    return result;
  }

  // --- 6. Continue toward the review page -------------------------------
  profiler?.mark("continue.steps");
  // Shopify may have one or several intermediate steps. We advance up to a few
  // times, stopping as soon as the review-page markers appear.
  const MAX_CONTINUE_STEPS = 4;
  for (let step = 0; step < MAX_CONTINUE_STEPS; step++) {
    if (await isReviewPage(page, emit)) break;

    let continueBtn = await findFirstVisible(
      page,
      CONTINUE_BUTTON,
      emit,
      "continue button",
      1_500,
    );
    if (!continueBtn) {
      if (aiRecoveryConfig.enabled) {
        emit(
          ev(
            "ai.recovery.invoked",
            "AI recovery invoked: continue button not found.",
            "info",
            { context: "continue_button_not_found", step },
          ),
        );
        const continueOutcome = await tryAiRecovery(
          "continue_button_not_found",
        );
        emitAiRecoveryOutcome(
          emit,
          continueOutcome,
          "continue_button_not_found",
        );
        result.aiRecoveryUsed = true;
        result.aiRecoveryOutcome = continueOutcome;
        if (continueOutcome.recovered) {
          continueBtn = await findFirstVisible(
            page,
            CONTINUE_BUTTON,
            emit,
            "continue button",
            1_500,
          );
        }
      }
      if (!continueBtn) {
        emit(
          ev(
            "checkout.no_continue",
            "No further continue button — checking for review page.",
          ),
        );
        break;
      }
    }
    await safeClick(page, continueBtn, emit, {
      label: "continue button",
      purpose: "checkout_continue",
      profile,
      profiler,
      clickMetrics,
      confirm: async (p) => {
        await p.waitForLoadState("domcontentloaded").catch(() => undefined);
        return true;
      },
      confirmLabel: "advanced to next checkout step",
      onCovered: async () => {
        await dismissCheckoutOverlays(page, emit, profiler, clickMetrics);
      },
      waitForStable: true,
    });
    await checkpoint(`checkout-step-${step + 1}`);
    checkCancelled(cancellation, emit);
  }
  profiler?.finish("continue.steps");

  // --- 7. Are we at the final review page? ------------------------------
  profiler?.mark("review.detect");
  emit(
    ev(
      "checkout.finalDetection.started",
      "Final-review detection starting.",
      "info",
    ),
  );
  await detectAndEmitState(page, emit, "before-review-detect");
  // Detecting a payment iframe is a useful checkpoint signal but is not itself
  // the review page.
  const paymentFrame = await detectPaymentFrame(page, emit);
  result.paymentStepReached = paymentFrame !== null;

  // Retry loop: payment frame / review marker / state-based readiness. Non-
  // Shopify checkouts (Nike) may not expose either signal but reach a page
  // where the form is filled and a final CTA is visible. Up to 10s.
  let reviewPageDetected =
    paymentFrame !== null || (await isReviewPage(page, emit));
  let finalDetectAttempts = 0;
  if (!reviewPageDetected) {
    const finalDetectStart = Date.now();
    while (Date.now() - finalDetectStart < 10_000) {
      finalDetectAttempts += 1;
      profiler?.count("checkoutFinalDetectionRetries");
      // Generic clear in case a late modal popped between continue clicks and
      // here (Nike often shows a "your order is being prepared" overlay).
      const cleared = await dismissCheckoutOverlays(
        page,
        emit,
        profiler,
        clickMetrics,
      );
      if (cleared.dismissed > 0 && /\/checkout/i.test(page.url())) {
        profiler?.count("checkoutOverlayDismissals");
      }
      const state = await detectAndEmitState(
        page,
        emit,
        `final-detect-retry-${finalDetectAttempts}`,
      );
      profiler?.count("checkoutStateDetections");
      if (state === "unknown") profiler?.count("checkoutUnknownStateCount");
      emit(
        ev(
          "checkout.finalDetection.retry",
          `Final detection retry ${finalDetectAttempts}.`,
          "info",
          {
            state,
            attempt: finalDetectAttempts,
            url: page.url(),
          },
        ),
      );
      if (
        state === "review_ready" ||
        state === "checkout_payment" ||
        state === "checkout_review_or_payment_ready"
      ) {
        reviewPageDetected = true;
        break;
      }
      if (await isReviewPage(page, emit)) {
        reviewPageDetected = true;
        break;
      }
      await page.waitForTimeout(500).catch(() => undefined);
    }
  }

  if (!reviewPageDetected && aiRecoveryConfig.enabled) {
    emit(
      ev(
        "ai.recovery.invoked",
        "AI recovery invoked: unknown state after final review detection.",
        "info",
        { context: "unknown" },
      ),
    );
    const unknownOutcome = await tryAiRecovery("unknown");
    emitAiRecoveryOutcome(emit, unknownOutcome, "unknown");
    result.aiRecoveryUsed = true;
    result.aiRecoveryOutcome = unknownOutcome;
    if (unknownOutcome.recovered) {
      await page.waitForTimeout(1_000).catch(() => undefined);
      const stateAfterAi = await detectAndEmitState(
        page,
        emit,
        "after-ai-unknown-recovery",
      );
      reviewPageDetected =
        stateAfterAi === "review_ready" ||
        stateAfterAi === "checkout_payment" ||
        stateAfterAi === "checkout_review_or_payment_ready" ||
        (await isReviewPage(page, emit));
    }
  }

  // --- Payment iframe detected → fill test card, wait for submit button ---
  // Many Shopify stores surface the payment iframe directly without a
  // separate review page. When detected we:
  //   1. Fill test card fields when payment simulation is active
  //   2. Wait for the final submit/payment button to become visible
  //   3. Stop successfully WITHOUT clicking it
  if (reviewPageDetected) {
    if (result.paymentStepReached) {
      emit(
        ev(
          "payment.frame_detected",
          "Payment iframe detected — checkout reached payment step.",
          "info",
          { url: page.url() },
        ),
      );
    }
    result.reachedReview = true;
    await checkpoint(
      result.paymentStepReached ? "payment-step" : "review-page",
    );

    if (shouldSimulateFullCheckout(input)) {
      emit(
        ev("payment.test_fill.start", "Filling test payment fields.", "info"),
      );
      await runPaymentSimulation(
        page,
        input,
        emit,
        checkpoint,
        profiler,
        clickMetrics,
      );
      emit(
        ev("payment.test_fill.complete", "Test payment fields filled.", "info"),
      );

      await page.waitForTimeout(1_500);

      const submitPaymentButton = await findFirstVisible(
        page,
        PLACE_ORDER_BUTTON,
        emit,
        "submit-payment button",
        8_000,
      );

      if (submitPaymentButton) {
        result.stoppedReason =
          "Test payment details filled and submit payment button is visible. Stopped before payment submission.";

        emit(
          ev(
            "payment.submit_button_visible",
            "Submit payment button is visible. Stopping before click.",
            "info",
            { url: page.url() },
          ),
        );

        emit(
          ev("checkout.final_payment_ready", result.stoppedReason, "info", {
            url: page.url(),
          }),
        );

        await checkpoint("final-payment-ready");
        await captureFinalStopScreenshot(
          checkpoint,
          emit,
          shouldCaptureScreenshots,
        );
        profiler?.finish("review.detect", true);
        return result;
      }

      result.stoppedReason =
        "Test payment fields were filled, but submit payment button was not visible.";
      emit(
        ev("payment.submit_button_missing", result.stoppedReason, "warn", {
          url: page.url(),
        }),
      );
      await checkpoint("payment-filled-submit-missing");
      await captureFinalStopScreenshot(
        checkpoint,
        emit,
        shouldCaptureScreenshots,
      );
      profiler?.finish("review.detect", true);
      return result;
    }

    await captureFinalStopScreenshot(
      checkpoint,
      emit,
      shouldCaptureScreenshots,
    );
    emit(
      ev(
        "review.reached",
        "Reached the final review page. STOPPING — will not place the order without explicit human approval.",
        "warn",
      ),
    );
  } else {
    // Diagnostics-rich failure. Even if we couldn't classify cleanly, collect
    // what's visible so the metrics JSON tells operators where the run stopped.
    const diag = await captureCheckoutDiagnostics(page).catch(() => null);
    const isCheckoutUrl = /\/checkout/i.test(page.url());
    const fieldsLook = diag?.visibleFieldCount ?? 0;
    const finalCtaVisible = !!diag?.visibleButtonLabels.some((label) =>
      /(place order|complete order|pay now|complete purchase|review order|review and pay|continue to (payment|review))/i.test(
        label,
      ),
    );

    // For `await_approval`, accept a checkout-with-fields-and-final-CTA as
    // "ready to be approved by a human" on non-Shopify storefronts where
    // neither a payment iframe nor a Shopify review marker exists.
    if (
      input.target === "await_approval" &&
      isCheckoutUrl &&
      fieldsLook > 0 &&
      finalCtaVisible
    ) {
      result.reachedReview = true;
      result.stoppedReason =
        "Checkout reached with fields filled and a final order/payment CTA visible. Stopped before submission.";
      emit(
        ev("checkout.final_payment_ready", result.stoppedReason, "info", {
          url: page.url(),
          lastDetectedState: diag?.lastDetectedState ?? "unknown",
          visibleFieldCount: fieldsLook,
          visibleButtonLabels: diag?.visibleButtonLabels ?? [],
        }),
      );
      await checkpoint("final-ctas-visible-non-shopify");
      await captureFinalStopScreenshot(
        checkpoint,
        emit,
        shouldCaptureScreenshots,
      );
    } else {
      const diagnostics = {
        url: page.url(),
        lastDetectedState: diag?.lastDetectedState ?? "unknown",
        visibleFieldCount: fieldsLook,
        visibleButtonLabels: diag?.visibleButtonLabels ?? [],
        visibleLinkLabels: diag?.visibleLinkLabels ?? [],
        hasBlockingOverlay: diag?.hasBlockingOverlay ?? false,
        hasContactMarkers: diag?.hasContactMarkers ?? false,
        hasShippingMarkers: diag?.hasShippingMarkers ?? false,
        hasDeliveryMarkers: diag?.hasDeliveryMarkers ?? false,
        hasPaymentMarkers: diag?.hasPaymentMarkers ?? false,
        hasOrderSummaryMarkers: diag?.hasOrderSummaryMarkers ?? false,
        documentTitle: diag?.documentTitle ?? "",
        bodyTextSample: diag?.bodyTextSample ?? "",
        visibleInputCount: diag?.visibleInputCount ?? 0,
        iframeCount: diag?.iframeCount ?? 0,
        iframeSources: diag?.iframeSources ?? [],
        formCount: diag?.formCount ?? 0,
        modalCount: diag?.modalCount ?? 0,
        hasLoadingIndicators: diag?.hasLoadingIndicators ?? false,
        hasSigninOrMemberKeywords: diag?.hasSigninOrMemberKeywords ?? false,
        hasCartOrSummaryKeywords: diag?.hasCartOrSummaryKeywords ?? false,
        finalDetectionAttempts: finalDetectAttempts,
      };
      result.stoppedReason = `did not reach a recognisable review page; state=${diagnostics.lastDetectedState}, fields=${diagnostics.visibleFieldCount}, finalCtaVisible=${finalCtaVisible}, overlay=${diagnostics.hasBlockingOverlay}`;
      emit(ev("review.not_reached", result.stoppedReason, "warn", diagnostics));
      emit(
        ev(
          "checkout.finalDetection.failedWithDiagnostics",
          "Final-review detection exhausted retries.",
          "warn",
          diagnostics,
        ),
      );
      profiler?.setFinalStopReason(result.stoppedReason);
      await checkpoint("flow-end-no-review");
    }
  }
  profiler?.finish("review.detect", result.reachedReview);

  return result;
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

/**
 * Append a unique query parameter so Shopify's CDN edge cache never serves a
 * stale variant list. The browser's own cache is disabled at the CDP layer
 * (see browser.ts); this defeats the upstream Fastly/Cloudflare layer that
 * keys cache entries on the full URL.
 */
/** True if Shopify's "Cannot find variant" / similar inline error is on the page. */
async function pageHasVariantError(page: Page): Promise<boolean> {
  return page
    .evaluate(() => {
      const text = (document.body.innerText ?? "").toLowerCase();
      return (
        text.includes("cannot find variant") ||
        text.includes("no variant selected") ||
        text.includes("this variant is unavailable")
      );
    })
    .catch(() => false);
}

/** Remove `variant=<id>` from a URL while preserving everything else. */
function stripVariantParam(url: string): string {
  try {
    const u = new URL(url);
    u.searchParams.delete("variant");
    return u.toString();
  } catch {
    return url.replace(/([?&])variant=[^&#]*(&|$)/, (_, pre, post) =>
      post === "&" ? pre : "",
    );
  }
}

function sameOriginAndPath(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.origin === ub.origin && ua.pathname === ub.pathname;
  } catch {
    return false;
  }
}

/**
 * Ad/click tracking params that ride along on shared product links. They are
 * never required to render the product and Nike in particular treats some of
 * them (e.g. `dplnk`, `nikemt`) as deep-link/marketing hints that can change
 * behaviour. Stripping them is hygienic and isolates whether they caused a
 * silent add-to-bag failure. Everything else (e.g. Shopify `?variant=`) is
 * preserved.
 */
const TRACKING_PARAMS: readonly string[] = [
  'gclid',
  'gbraid',
  'gclsrc',
  'gad_source',
  'gad_campaignid',
  'dplnk',
  'cp',
  'nikemt',
  '_cb',
  '_gl',
  '_gs',
];

function stripTrackingParams(url: string): { url: string; removed: string[] } {
  try {
    const u = new URL(url);
    const removed: string[] = [];
    for (const key of TRACKING_PARAMS) {
      if (u.searchParams.has(key)) {
        u.searchParams.delete(key);
        removed.push(key);
      }
    }
    return { url: u.toString(), removed };
  } catch {
    return { url, removed: [] };
  }
}

function withCacheBust(url: string): string {
  const cb = `_cb=${Date.now()}`;
  if (url.includes("?")) return `${url}&${cb}`;
  // Preserve any hash fragment.
  const hashIdx = url.indexOf("#");
  if (hashIdx === -1) return `${url}?${cb}`;
  return `${url.slice(0, hashIdx)}?${cb}${url.slice(hashIdx)}`;
}

export interface CheckoutFieldFillSummary {
  attemptedCount: number;
  filledCount: number;
  missingFields: string[];
}

/** Fill the contact + shipping fields, each via the safe-action primitive. */
async function fillCheckoutFields(
  page: Page,
  input: CheckoutJobInput,
  emit: EventSink,
  checkpoint: (name: string) => Promise<void>,
  clickMetrics?: ClickMetricsRecorder,
): Promise<CheckoutFieldFillSummary> {
  const c = input.contact;
  const summary: CheckoutFieldFillSummary = {
    attemptedCount: 0,
    filledCount: 0,
    missingFields: [],
  };

  // (selectorList, value, label, isSelect?)
  const fields: Array<
    [readonly string[], string | undefined, string, boolean]
  > = [
    [CHECKOUT_FIELDS.email, c.email, "email field", false],
    [CHECKOUT_FIELDS.firstName, c.firstName, "first-name field", false],
    [CHECKOUT_FIELDS.lastName, c.lastName, "last-name field", false],
    [CHECKOUT_FIELDS.address1, c.address1, "address line 1 field", false],
    [CHECKOUT_FIELDS.address2, c.address2, "address line 2 field", false],
    [CHECKOUT_FIELDS.city, c.city, "city field", false],
    [CHECKOUT_FIELDS.postalCode, c.postalCode, "postal-code field", false],
    [CHECKOUT_FIELDS.phone, c.phone, "phone field", false],
    [CHECKOUT_FIELDS.region, c.region, "region/state field", false],
    // Country remains select-first because Shopify country values often differ
    // from their visible labels.
    [CHECKOUT_FIELDS.country, c.country, "country select", true],
  ];

  for (const [selectors, value, label, isSelect] of fields) {
    if (value === undefined || value === "") {
      emit(ev("fill.skip", `Skipping "${label}" — no value provided.`));
      continue;
    }
    summary.attemptedCount += 1;
    const locator = await findFirstVisible(
      page,
      [...selectors],
      emit,
      label,
      1_500,
    );
    if (!locator) {
      // A missing optional field is a warning, not a failure. The runner decides
      // overall success; a checkout missing the email field would fail later
      // anyway when it can't reach review.
      emit(
        ev(
          "fill.field_missing",
          `"${label}" not present on this checkout.`,
          "warn",
        ),
      );
      summary.missingFields.push(label);
      continue;
    }

    if (isSelect) {
      // For <select>, Verify the element then selectOption. We try by value and
      // by label since Shopify uses ISO codes for country but full names vary.
      await verify(page, locator, emit, { label });
      emit(ev("act.select", `Selecting "${value}" in "${label}".`));
      const selected = await locator
        .first()
        .selectOption([{ value }, { label: value }])
        .then(() => true)
        .catch(() => false);
      if (selected) {
        emit(ev("confirm.ok", `Confirmed "${label}" selection.`));
        summary.filledCount += 1;
      } else {
        emit(
          ev(
            "confirm.failed",
            `Could not select "${value}" in "${label}".`,
            "warn",
          ),
        );
      }
    } else {
      await resilientFill(page, locator, emit, {
        label,
        value,
        covered: () => checkpoint(`field-covered-${fieldSlug(label)}`),
      });
      summary.filledCount += 1;
    }

    // The Shop Pay "Confirm it's you" modal triggers immediately after the
    // email field is filled (when the email matches a known Shop account).
    // The JS bundle is blocked at the network layer so it virtually never
    // renders — only run hide/dismiss if a dialog actually appears.
    if (label === "email field") {
      const shopPayModal = page
        .locator('[role="dialog"], [aria-modal="true"]')
        .filter({ hasText: /confirm|shop pay|verification/i });
      if (
        await shopPayModal
          .first()
          .isVisible({ timeout: 300 })
          .catch(() => false)
      ) {
        await hideShopPayUI(page, emit);
        await dismissCheckoutOverlays(page, emit, undefined, clickMetrics);
      }
      // Second pass for late-mount (post-email-validation roundtrip).
      if (
        await shopPayModal
          .first()
          .isVisible({ timeout: 500 })
          .catch(() => false)
      ) {
        await hideShopPayUI(page, emit);
        await dismissCheckoutOverlays(page, emit, undefined, clickMetrics);
      }
    }
  }
  return summary;
}

function fieldSlug(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-field$/, "")
    .replace(/^-|-$/g, "");
}

async function setQuantity(
  page: Page,
  quantity: number,
  emit: EventSink,
): Promise<void> {
  if (quantity <= 1) return;
  const selectors = [
    'form[action*="/cart/add"] input[name="quantity"]',
    'input[name="quantity"]',
    'input[type="number"][min="1"]',
  ];
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    if (!(await locator.isVisible().catch(() => false))) continue;
    await locator.fill(String(quantity)).catch(() => undefined);
    emit(ev("quantity.set", `Set product quantity to ${quantity}.`, "info"));
    return;
  }
  emit(
    ev(
      "quantity.unavailable",
      `Quantity ${quantity} requested but no quantity input was found.`,
      "warn",
    ),
  );
}

function emitAiRecoveryOutcome(
  emit: EventSink,
  outcome: RecoveryOutcome,
  context: RecoveryContext,
): void {
  if (outcome.recovered) {
    emit(
      ev(
        "ai.recovery.accepted",
        `AI recovery accepted at ${context}.`,
        "info",
        {
          context,
          action: outcome.action,
          pageState: outcome.pageState,
          confidence: outcome.confidence,
        },
      ),
    );
  } else if ((outcome.reason ?? "").startsWith("budget_exhausted")) {
    emit(
      ev(
        "ai.recovery.exhausted",
        `AI recovery budget exhausted at ${context}.`,
        "warn",
        {
          context,
          reason: outcome.reason,
        },
      ),
    );
  } else {
    emit(
      ev(
        "ai.recovery.rejected",
        `AI recovery rejected at ${context}.`,
        "warn",
        {
          context,
          reason: outcome.reason,
        },
      ),
    );
  }
}

/** True if any review-page marker is currently visible. */
async function isReviewPage(page: Page, emit: EventSink): Promise<boolean> {
  for (const marker of REVIEW_PAGE_MARKERS) {
    const visible = await page
      .locator(marker)
      .first()
      .isVisible()
      .catch(() => false);
    if (visible) {
      emit(
        ev("review.marker_found", "Review-page marker detected.", "info", {
          marker,
        }),
      );
      return true;
    }
  }
  return false;
}

/**
 * True if the Shopify checkout is still in a loading-shell / skeleton state.
 * This is the pre-hydration placeholder that Checkout Next renders while the
 * real React UI loads.
 */
async function isCheckoutLoadingShell(page: Page): Promise<boolean> {
  return page
    .evaluate(() => {
      const bodyClass = document.body?.className || "";
      const text = document.body?.innerText || "";

      return (
        bodyClass.includes("Loading") ||
        document.querySelector(".LoadingShell") !== null ||
        document.querySelector(".SkeletonButton") !== null ||
        document.querySelector(".SkeletonText") !== null ||
        /loading|please wait/i.test(text)
      );
    })
    .catch(() => false);
}

export type CheckoutHydrationExitReason =
  | "fields_visible"
  | "payment_frame_visible"
  | "final_cta_visible"
  | "order_summary_visible"
  | "continue_cta_visible"
  | "queue_detected"
  | "timeout";

/**
 * Generic checkout-hydration wait. Polls fast (~300ms) and exits as soon as any
 * useful actionability signal appears:
 *   - visible form fields, payment iframe, order summary, continue/final CTA
 * Default budget is 5s; escalates to 15s only when an active queue/throttle or
 * loading shell is observed on the first probe (those need real time to clear).
 * Returns true for every useful exit reason; only `timeout` returns false.
 */
export async function waitForCheckoutHydration(
  page: Page,
  emit: EventSink,
  opts: { timeoutMs?: number; stableForMs?: number } = {},
): Promise<boolean> {
  type HydrationProbe = {
    urlContainsCheckout: boolean;
    fieldCount: number;
    sectionCount: number;
    blocking: boolean;
    nodeCount: number;
    loadingShell: boolean;
    paymentFrame: boolean;
    orderSummary: boolean;
    finalCta: boolean;
    continueCta: boolean;
    queueOrThrottle: boolean;
  };

  const runProbe = (): Promise<HydrationProbe | null> =>
    page
      .evaluate(() => {
        const visible = (el: Element | null) => {
          if (!el) return false;
          const rect = (el as HTMLElement).getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) return false;
          const style = window.getComputedStyle(el as HTMLElement);
          return (
            style.visibility !== "hidden" &&
            style.display !== "none" &&
            style.opacity !== "0"
          );
        };
        const anyVisible = (selector: string) =>
          Array.from(document.querySelectorAll(selector)).some((el) =>
            visible(el),
          );
        const urlContainsCheckout = /\/checkout/i.test(location.href);
        const fieldCount = Array.from(
          document.querySelectorAll("input, select, textarea"),
        ).filter(
          (el) => visible(el) && (el as HTMLInputElement).type !== "hidden",
        ).length;
        const sectionCount = Array.from(
          document.querySelectorAll(
            '[data-section], section, fieldset, [role="region"]',
          ),
        ).filter((el) => visible(el)).length;
        const blocking = anyVisible(
          '[role="dialog"],[aria-modal="true"],#onetrust-banner-sdk,#CybotCookiebotDialog,.osano-cm-window,[class*="cookie-banner" i],[class*="cookie-consent" i]',
        );
        const nodeCount = document.querySelectorAll("*").length;
        const loadingShell =
          document.querySelector(".LoadingShell") !== null ||
          document.querySelector(".SkeletonButton") !== null ||
          document.querySelector(".SkeletonText") !== null;
        const paymentFrame =
          document.querySelector(
            'iframe[name^="card-fields-number"],iframe[id^="card-fields-number"],iframe[name^="__privateStripeFrame"]',
          ) !== null;
        const bodyText = (document.body?.innerText || "").toLowerCase();
        const orderSummary =
          /\b(order summary|order total|subtotal|review (your )?order)\b/.test(
            bodyText,
          ) ||
          anyVisible(
            '[data-section="review"],[data-section="summary"],[class*="order-summary" i],[class*="OrderSummary" i]',
          );
        const buttonLabels = Array.from(
          document.querySelectorAll('button,[role="button"]'),
        )
          .filter((el) => visible(el))
          .map((el) =>
            (
              (el as HTMLElement).innerText ||
              el.getAttribute("aria-label") ||
              el.textContent ||
              ""
            )
              .toLowerCase()
              .trim(),
          );
        const finalCta = buttonLabels.some((l) =>
          /(place (your )?order|complete (your )?order|complete purchase|pay now|review and pay)/.test(
            l,
          ),
        );
        const continueCta = buttonLabels.some((l) =>
          /(continue to (shipping|payment|review)|continue to checkout|next|continue)\b/.test(
            l,
          ),
        );
        const title = (document.title || "").toLowerCase();
        const queueOrThrottle =
          /queue|waiting room|throttle|too many requests|please wait|you are in line/.test(
            `${title} ${bodyText} ${location.href.toLowerCase()}`,
          );
        return {
          urlContainsCheckout,
          fieldCount,
          sectionCount,
          blocking,
          nodeCount,
          loadingShell,
          paymentFrame,
          orderSummary,
          finalCta,
          continueCta,
          queueOrThrottle,
        };
      })
      .catch(() => null);

  // First probe sets the timeout budget: 15s when actively queued/skeleton,
  // 5s otherwise. An explicit opts.timeoutMs override always wins.
  const initialProbe = await runProbe();
  const needsLongBudget =
    !!initialProbe &&
    (initialProbe.loadingShell || initialProbe.queueOrThrottle);
  const timeoutMs = opts.timeoutMs ?? (needsLongBudget ? 15_000 : 5_000);
  const stableForMs = opts.stableForMs ?? 400;

  emit(
    ev(
      "checkout.hydration.started",
      "Waiting for checkout to hydrate.",
      "info",
      {
        timeoutMs,
        adaptiveBudget: opts.timeoutMs === undefined,
        reasonForLongBudget: needsLongBudget
          ? initialProbe?.queueOrThrottle
            ? "queue_or_throttle"
            : "loading_shell"
          : undefined,
      },
    ),
  );
  emit(
    ev(
      "checkout.hydration_wait.start",
      "Waiting for checkout to hydrate.",
      "info",
    ),
  );

  const finish = (
    reason: CheckoutHydrationExitReason,
    probe?: HydrationProbe | null,
  ): boolean => {
    if (reason === "timeout") {
      emit(
        ev(
          "checkout.hydration_wait.timeout",
          "Checkout did not hydrate before timeout.",
          "warn",
          {
            url: page.url(),
            reason,
          },
        ),
      );
      return false;
    }
    emit(
      ev(
        "checkout.hydration_wait.success",
        "Checkout hydrated and is actionable.",
        "info",
        {
          reason,
          fieldCount: probe?.fieldCount ?? 0,
          paymentFrame: probe?.paymentFrame ?? false,
          finalCta: probe?.finalCta ?? false,
          orderSummary: probe?.orderSummary ?? false,
        },
      ),
    );
    return true;
  };

  const exitReasonFor = (
    p: HydrationProbe,
  ): CheckoutHydrationExitReason | null => {
    if (!p.urlContainsCheckout || p.blocking) return null;
    if (p.paymentFrame) return "payment_frame_visible";
    if (p.finalCta) return "final_cta_visible";
    if (p.orderSummary) return "order_summary_visible";
    if (p.fieldCount > 0) return "fields_visible";
    if (p.continueCta) return "continue_cta_visible";
    return null;
  };

  // Evaluate the initial probe before entering the loop — usable checkouts can
  // exit immediately without paying a single poll interval.
  if (initialProbe) {
    const reason = exitReasonFor(initialProbe);
    if (reason && !initialProbe.loadingShell)
      return finish(reason, initialProbe);
    if (initialProbe.fieldCount > 0) {
      emit(
        ev(
          "checkout.hydration.fieldsVisible",
          "Checkout fields are visible.",
          "info",
          {
            fieldCount: initialProbe.fieldCount,
          },
        ),
      );
    }
  }

  let lastNodeCount = initialProbe?.nodeCount ?? -1;
  let stableSince = 0;
  let lastFieldEmit = (initialProbe?.fieldCount ?? 0) > 0;
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    await page.waitForTimeout(300).catch(() => undefined);
    const probe = await runProbe();
    if (!probe) continue;

    if (probe.fieldCount > 0 && !lastFieldEmit) {
      emit(
        ev(
          "checkout.hydration.fieldsVisible",
          "Checkout fields are visible.",
          "info",
          {
            fieldCount: probe.fieldCount,
          },
        ),
      );
      lastFieldEmit = true;
    }

    // Fast-exit on any actionability signal — skip skeletons (they imply the
    // real UI hasn't replaced the placeholder yet).
    if (!probe.loadingShell) {
      const reason = exitReasonFor(probe);
      if (reason) return finish(reason, probe);
    }

    // DOM stability fallback — covers the "checkout sections visible but no
    // specific signal" case (preserves prior behaviour).
    if (probe.nodeCount === lastNodeCount) {
      if (stableSince === 0) stableSince = Date.now();
    } else {
      stableSince = 0;
      lastNodeCount = probe.nodeCount;
    }
    const stable = stableSince > 0 && Date.now() - stableSince >= stableForMs;
    if (
      stable &&
      probe.urlContainsCheckout &&
      !probe.loadingShell &&
      !probe.blocking &&
      probe.sectionCount > 0
    ) {
      emit(
        ev("checkout.hydration.domStable", "Checkout DOM has settled.", "info"),
      );
      return finish("order_summary_visible", probe);
    }
  }

  return finish("timeout");
}

/**
 * True if the current page appears to be a queue, waiting room, or throttle
 * page. This is observational only — the flow does NOT attempt to bypass or
 * evade these systems.
 */
async function detectQueueOrThrottle(page: Page): Promise<boolean> {
  return page
    .evaluate(() => {
      const text = document.body?.innerText || "";
      const title = document.title || "";
      const url = location.href || "";

      return /queue|waiting room|throttle|too many requests|please wait|you are in line/i.test(
        `${title} ${url} ${text}`,
      );
    })
    .catch(() => false);
}
