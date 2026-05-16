/**
 * selectors.ts — ranked selector lists for Shopify storefronts and checkouts.
 *
 * Shopify stores vary enormously: different themes, the legacy checkout, and the
 * newer "Checkout Next" flow at /checkouts/cn/. There is no single reliable
 * selector for "the email field". So every target is a RANKED LIST — the
 * findFirstVisible() helper tries each in order and takes the first that
 * resolves to a visible element.
 *
 * When you find a store these miss, add its selector to the relevant list
 * rather than rewriting logic. Order matters: most-specific / most-modern first.
 *
 * TODO: these lists are a starting point. Expand them against real stores and
 * record which themes each entry covers.
 */

/** Storefront: the "add to cart" button on a product page. */
export const ADD_TO_CART: string[] = [
  'form[action*="/cart/add"] button[type="submit"]',
  'button[name="add"]',
  'button[data-add-to-cart]',
  '.product-form__submit',
  'button:has-text("Add to cart")',
  'button:has-text("Add to bag")',
];

/** Storefront: the link/button that opens the cart. */
export const OPEN_CART: string[] = [
  'a[href="/cart"]',
  'a[href$="/cart"]',
  '[data-cart-icon]',
  'a:has-text("Cart")',
];

/** Cart page: the button that proceeds to checkout. */
export const PROCEED_TO_CHECKOUT: string[] = [
  'button[name="checkout"]',
  'input[name="checkout"]',
  'a[href*="/checkouts/"]',
  'button:has-text("Checkout")',
  'a:has-text("Check out")',
];

/**
 * Checkout: contact / shipping fields.
 * Covers both legacy checkout (id="checkout_...") and Checkout Next (name="...").
 */
export const CHECKOUT_FIELDS = {
  email: [
    'input#email',
    'input[name="email"]',
    'input[type="email"]',
    'input[autocomplete="email"]',
  ],
  firstName: [
    'input#TextField0',
    'input[name="firstName"]',
    'input[name="checkout[shipping_address][first_name]"]',
    'input[autocomplete="given-name"]',
  ],
  lastName: [
    'input#TextField1',
    'input[name="lastName"]',
    'input[name="checkout[shipping_address][last_name]"]',
    'input[autocomplete="family-name"]',
  ],
  address1: [
    'input[name="address1"]',
    'input[name="checkout[shipping_address][address1]"]',
    'input[autocomplete="address-line1"]',
    'input#shipping-address1',
  ],
  address2: [
    'input[name="address2"]',
    'input[name="checkout[shipping_address][address2]"]',
    'input[autocomplete="address-line2"]',
  ],
  city: [
    'input[name="city"]',
    'input[name="checkout[shipping_address][city]"]',
    'input[autocomplete="address-level2"]',
  ],
  region: [
    'select[name="zone"]',
    'select[name="checkout[shipping_address][province]"]',
    'select[autocomplete="address-level1"]',
    'input[name="zone"]',
  ],
  postalCode: [
    'input[name="postalCode"]',
    'input[name="checkout[shipping_address][zip]"]',
    'input[autocomplete="postal-code"]',
    'input#shipping-postal-code',
  ],
  country: [
    'select[name="countryCode"]',
    'select[name="checkout[shipping_address][country]"]',
    'select[autocomplete="country"]',
  ],
  phone: [
    'input[name="phone"]',
    'input[name="checkout[shipping_address][phone]"]',
    'input[type="tel"]',
    'input[autocomplete="tel"]',
  ],
} as const;

/** Checkout: the button advancing from contact/shipping to the next step. */
export const CONTINUE_BUTTON: string[] = [
  'button#continue_button',
  'button[type="submit"]:has-text("Continue")',
  'button:has-text("Continue to shipping")',
  'button:has-text("Continue to payment")',
];

/**
 * Checkout: markers that we have reached the FINAL REVIEW page.
 * Used as a stop-signal. If any of these are visible, the worker holds.
 */
export const REVIEW_PAGE_MARKERS: string[] = [
  'text=/review (your )?order/i',
  '[data-step="review"]',
  'button:has-text("Place order")',
  'button:has-text("Pay now")',
  'button:has-text("Complete order")',
];

/**
 * Checkout: the FINAL "place order" button.
 *
 * The worker LOCATES this element (to confirm it reached the end) but does NOT
 * click it unless a human approval has been recorded for the job. See
 * runner.ts and docs/GUARDRAILS.md. It exists here only so the worker can
 * verify the review page rendered correctly.
 */
export const PLACE_ORDER_BUTTON: string[] = [
  'button:has-text("Place order")',
  'button:has-text("Pay now")',
  'button:has-text("Complete order")',
  'button#checkout-pay-button',
];
