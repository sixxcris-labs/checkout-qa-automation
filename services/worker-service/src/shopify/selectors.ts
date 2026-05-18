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
  'button[data-testid="atb-button-floating"]',
  'button[name="add"]',
  'form[action*="/cart/add"] button[type="submit"]',
  'form[action*="/cart/add"] button',
  'button[data-add-to-cart]',
  '.product-form__submit',
  'button:has-text("Add to cart")',
  'button:has-text("Add To Cart")',
  'button:has-text("Add to bag")',
  'button:has-text("Add To Bag")',
  'text=/Add to cart/i',
  'text=/Add to bag/i',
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
  'a[href*="/checkout"]',
  'a[href*="/checkouts/"]',
  'button[name="checkout"]',
  'input[name="checkout"]',
  'button[type="submit"][name="checkout"]',
  'form[action*="/cart"] button[name="checkout"]',
  'form[action*="/checkout"] button',
  'button:has-text("Checkout")',
  'button:has-text("Check out")',
  'a:has-text("Checkout")',
  'a:has-text("Check out")',
  'input[value*="Checkout"]',
  'input[value*="Check out"]',
  '[aria-label*="Checkout"]',
  '[aria-label*="Check out"]',
  'text=/^Checkout$/i',
  'text=/^Check out$/i',
];

/**
 * Cart drawer / mini-cart scopes. When searching for a checkout button, prefer
 * to scope inside one of these so we don't accidentally click an unrelated
 * navigation link elsewhere on the storefront.
 */
export const CART_DRAWER_SCOPES: string[] = [
  '[role="dialog"]',
  '[data-cart-drawer]',
  '.cart-drawer',
  '#CartDrawer',
  '[class*="cart-drawer"]',
  '[class*="drawer"]',
  'aside',
  'form[action*="/cart"]',
];

/** Storefront/cart: visible signals that a Shopify AJAX cart drawer opened. */
export const CART_DRAWER: string[] = [
  '[data-cart-drawer]',
  '.cart-drawer',
  '#CartDrawer',
  '[class*="cart-drawer"]',
  '[class*="drawer"]',
  '[role="dialog"]',
  'text=/Items In Your Cart/i',
  'text=/Your cart/i',
  'text=/Shopping cart/i',
  'text=/Subtotal/i',
];

/** Storefront/cart: text markers that commonly appear after a cart mutation. */
export const CART_SUCCESS_TEXT: string[] = [
  'text=/Added to cart/i',
  'text=/Items In Your Cart/i',
  'text=/View cart/i',
  'text=/Your cart/i',
  'text=/Shopping cart/i',
  'text=/Cart/i',
  'text=/Checkout/i',
  'text=/Check out/i',
  'text=/Subtotal/i',
];

/** Storefront: cart count badges used to confirm AJAX cart updates. */
export const CART_COUNT: string[] = [
  '[data-cart-count]',
  '.cart-count',
  '.cart-count-bubble',
  '[class*="cart-count"]',
  '[aria-label*="cart" i]',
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
  'button#checkout-pay-button',
  'button[id*="checkout-pay" i]',
  'button[data-testid="checkout-pay-button"]',
  'button[type="submit"]:has-text("Pay now")',
  'button[type="submit"]:has-text("Place order")',
  'button[type="submit"]:has-text("Complete order")',
  'button[type="submit"]:has-text("Complete purchase")',
  'button:has-text("Place order")',
  'button:has-text("Pay now")',
  'button:has-text("Complete order")',
  'button:has-text("Complete purchase")',
  'button:has-text("Submit payment")',
  'button:has-text("Submit order")',
  'button:has-text("Buy now")',
  'button:has-text("Pay $")',
  'button:has-text("Pay £")',
  'button:has-text("Pay €")',
  'button[aria-label*="Pay" i][aria-label*="now" i]',
  'button[aria-label*="Place order" i]',
  'button[aria-label*="Complete order" i]',
  'text=/^Pay now$/i',
  'text=/^Place order$/i',
  'text=/^Complete order$/i',
];

/**
 * Markers that indicate the order confirmation / "thank you" page has rendered.
 * Kept for legacy compatibility; the current worker stops before clicking the
 * final payment button.
 */
export const ORDER_CONFIRMATION_MARKERS: string[] = [
  'text=/thank you/i',
  'text=/your order is confirmed/i',
  'text=/order confirmed/i',
  'text=/order #/i',
  'text=/order number/i',
  'text=/confirmation email/i',
  '[data-checkout-thank-you]',
];
