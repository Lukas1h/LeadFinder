// Tests for the pure Titus modules (config, eligibility, checkout, webhook).
// Run: npx tsx --test scripts/test-titus.mts
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  TITUS_WEBHOOK_PATH,
  TITUS_WEBHOOK_URL,
  normalizePayLink,
  payLinkUrl,
  titusStatusFrom,
} from "../src/lib/titus/config";
import {
  paymentActions,
  titusMarketAllowed,
  titusStateAllowed,
  type PaymentActionsInput,
} from "../src/lib/titus/eligibility";
import {
  TitusApiError,
  buildCheckoutRequest,
  cancelTitusCheckout,
  checkoutIdempotencyKey,
  createTitusCheckout,
  getTitusCheckout,
  nextAttempt,
  toPhoneDigits,
  toZip5,
} from "../src/lib/titus/checkout";
import {
  applyCheckoutState,
  applyTitusEvent,
  parseTitusEvent,
  verifyTitusSignature,
  type TitusBookingRef,
  type TitusEvent,
  type TitusStore,
} from "../src/lib/titus/webhook";
import type {
  PaymentActions,
  TitusApplicationState,
  TitusCheckoutStatus,
  TitusStatus,
} from "../src/lib/titus/types";

const PAY_LINK = "https://www.gotitus.com/pay/hahnmedia";
const OTHER_PAY_LINK = "https://www.gotitus.com/pay/otherlink";
const API_KEY = "tk_test_fake_key_123";
const WEBHOOK_SECRET = "whsec_test_only_not_real";

function status(overrides: Partial<TitusStatus> = {}): TitusStatus {
  return {
    mode: "off",
    apiKeySet: false,
    webhookSecretSet: false,
    baseUrl: null,
    environment: null,
    payLink: null,
    payLinkSource: null,
    shortCode: null,
    missing: ["TITUS_API_KEY", "TITUS_WEBHOOK_SECRET", "TITUS_API_BASE_URL"],
    ...overrides,
  };
}

test("config: modes, link precedence, environments and missing list", () => {
  const off = titusStatusFrom({}, null);
  assert.equal(off.mode, "off");
  assert.equal(off.apiKeySet, false);
  assert.equal(off.webhookSecretSet, false);
  assert.equal(off.baseUrl, null);
  assert.equal(off.environment, null);
  assert.equal(off.payLink, null);
  assert.equal(off.payLinkSource, null);
  assert.equal(off.shortCode, null);
  assert.deepEqual(off.missing, [
    "TITUS_API_KEY",
    "TITUS_WEBHOOK_SECRET",
    "TITUS_API_BASE_URL",
  ]);

  const link = titusStatusFrom(
    { TITUS_PAY_LINK: ` ${PAY_LINK}/?ref=x#y ` },
    null,
  );
  assert.equal(link.mode, "link");
  assert.equal(link.payLink, PAY_LINK);
  assert.equal(link.payLinkSource, "env");
  assert.equal(link.shortCode, "hahnmedia");

  const linkFromSettings = titusStatusFrom({}, `${OTHER_PAY_LINK}/`);
  assert.equal(linkFromSettings.mode, "link");
  assert.equal(linkFromSettings.payLink, OTHER_PAY_LINK);
  assert.equal(linkFromSettings.payLinkSource, "settings");
  assert.equal(linkFromSettings.shortCode, "otherlink");

  // Env pay link wins over settings.
  const envWins = titusStatusFrom(
    { TITUS_PAY_LINK: PAY_LINK },
    OTHER_PAY_LINK,
  );
  assert.equal(envWins.payLink, PAY_LINK);
  assert.equal(envWins.payLinkSource, "env");

  // Invalid env link is ignored (settings still used if valid).
  const invalidEnv = titusStatusFrom(
    { TITUS_PAY_LINK: "https://evil.example/pay/abc" },
    OTHER_PAY_LINK,
  );
  assert.equal(invalidEnv.payLink, OTHER_PAY_LINK);
  assert.equal(invalidEnv.payLinkSource, "settings");
  const allInvalid = titusStatusFrom(
    { TITUS_PAY_LINK: "http://www.gotitus.com/pay/abc" },
    "not a link",
  );
  assert.equal(allInvalid.mode, "off");
  assert.equal(allInvalid.payLink, null);
  assert.equal(allInvalid.payLinkSource, null);

  const prodEnv = {
    TITUS_API_KEY: API_KEY,
    TITUS_WEBHOOK_SECRET: WEBHOOK_SECRET,
    TITUS_API_BASE_URL: "https://api.gotitus.com/",
  };
  const api = titusStatusFrom(prodEnv, null);
  assert.equal(api.mode, "api");
  assert.equal(api.environment, "production");
  assert.equal(api.baseUrl, "https://api.gotitus.com");
  assert.deepEqual(api.missing, []);
  assert.equal(api.apiKeySet, true);
  assert.equal(api.webhookSecretSet, true);

  const staging = titusStatusFrom(
    { ...prodEnv, TITUS_API_BASE_URL: "https://api.gotitus.dev" },
    null,
  );
  assert.equal(staging.environment, "staging");
  assert.equal(staging.mode, "api");

  const custom = titusStatusFrom(
    { ...prodEnv, TITUS_API_BASE_URL: "https://api.example.com///" },
    null,
  );
  assert.equal(custom.environment, "custom");
  assert.equal(custom.baseUrl, "https://api.example.com");

  const nonHttps = titusStatusFrom(
    { ...prodEnv, TITUS_API_BASE_URL: "http://api.gotitus.com" },
    null,
  );
  assert.equal(nonHttps.baseUrl, null);
  assert.equal(nonHttps.environment, null);
  assert.equal(nonHttps.mode, "off");
  assert.ok(nonHttps.missing.includes("TITUS_API_BASE_URL"));

  // Missing names never include secret values.
  const partial = titusStatusFrom(
    { TITUS_API_KEY: API_KEY, TITUS_API_BASE_URL: "https://api.gotitus.com" },
    null,
  );
  assert.deepEqual(partial.missing, ["TITUS_WEBHOOK_SECRET"]);
  assert.equal(partial.mode, "off");
  const serialized = JSON.stringify(partial);
  assert.equal(serialized.includes(API_KEY), false);
  assert.equal(serialized.includes(WEBHOOK_SECRET), false);

  const shortCodeEnv = titusStatusFrom(
    { TITUS_PAY_LINK: PAY_LINK, TITUS_BUSINESS_SHORT_CODE: "  override " },
    null,
  );
  assert.equal(shortCodeEnv.shortCode, "override");

  assert.equal(TITUS_WEBHOOK_PATH, "/api/webhooks/titus");
  assert.equal(
    TITUS_WEBHOOK_URL,
    "https://realestate.lukashahn.art/api/webhooks/titus",
  );
});

test("config: normalizePayLink and payLinkUrl", () => {
  assert.equal(normalizePayLink(` ${PAY_LINK}/ `), PAY_LINK);
  assert.equal(normalizePayLink(`${PAY_LINK}?amount=10#x`), PAY_LINK);
  assert.equal(normalizePayLink(OTHER_PAY_LINK), OTHER_PAY_LINK);
  assert.equal(normalizePayLink("https://gotitus.com/pay/abc"), null);
  assert.equal(normalizePayLink("http://www.gotitus.com/pay/abc"), null);
  assert.equal(normalizePayLink("https://www.gotitus.com/pay/abc/def"), null);
  assert.equal(normalizePayLink("https://www.gotitus.com/pay/"), null);
  assert.equal(normalizePayLink(""), null);
  assert.equal(normalizePayLink(null), null);
  assert.equal(normalizePayLink(undefined), null);

  assert.equal(payLinkUrl(PAY_LINK, 1500), `${PAY_LINK}?amount=1500`);
  assert.equal(payLinkUrl(PAY_LINK, 1499.5), `${PAY_LINK}?amount=1499.50`);
  assert.equal(payLinkUrl(PAY_LINK, 10.25), `${PAY_LINK}?amount=10.25`);
});

test("eligibility: state and market rules", () => {
  assert.equal(titusStateAllowed("OR"), true);
  assert.equal(titusStateAllowed(" wa "), true);
  assert.equal(titusStateAllowed("nd"), false);
  assert.equal(titusStateAllowed("RI"), false);
  assert.equal(titusStateAllowed("SD"), false);
  assert.equal(titusStateAllowed("VT"), false);
  assert.equal(titusStateAllowed("CA"), false);
  assert.equal(titusStateAllowed(" ca "), false);
  assert.equal(titusStateAllowed(""), false);
  assert.equal(titusStateAllowed(null), false);
  assert.equal(titusStateAllowed(undefined), false);

  assert.equal(titusMarketAllowed(null), false);
  assert.equal(titusMarketAllowed(undefined), false);
  assert.equal(titusMarketAllowed({ state: "OR" }), true);
  assert.equal(titusMarketAllowed({ state: "OR", states: ["WA"] }), true);
  assert.equal(titusMarketAllowed({ state: "WA", states: ["OR"] }), true);
  assert.equal(titusMarketAllowed({ state: "OR", states: ["ND"] }), true);
  assert.equal(titusMarketAllowed({ state: "CA" }), false);
  assert.equal(titusMarketAllowed({ state: "CA", states: ["OR"] }), false);
  assert.equal(titusMarketAllowed({ state: "OR", states: ["CA"] }), false);
  assert.equal(titusMarketAllowed({ state: "ND" }), false);
});

function baseActionsInput(overrides: Partial<PaymentActionsInput> = {}): PaymentActionsInput {
  return {
    paid: false,
    paidVia: null,
    total: 1500,
    invoiced: true,
    hidePayOnline: false,
    squarePayUrl: "https://squareup.com/pay/abc",
    invoiceUrl: "https://realestate.lukashahn.art/invoice/1",
    titus: {
      status: status({
        mode: "api",
        payLink: PAY_LINK,
        shortCode: "hahnmedia",
        apiKeySet: true,
        webhookSecretSet: true,
        baseUrl: "https://api.gotitus.com",
        environment: "production",
        missing: [],
      }),
      stateAllowed: true,
      checkoutStatus: null,
      application: null,
      returned: false,
    },
    ...overrides,
  };
}

test("paymentActions: unpaid buttons, hide switch, modes, totals", () => {
  const base = paymentActions(baseActionsInput());
  assert.equal(base.paid, false);
  assert.equal(base.paidVia, null);
  assert.deepEqual(base.payNow, { href: "https://squareup.com/pay/abc" });
  assert.equal(base.payNowMissing, null);
  assert.deepEqual(base.payAtClose, { kind: "api" });
  assert.equal(base.viewInvoice, "https://realestate.lukashahn.art/invoice/1");
  assert.equal(base.notice, null);
  assert.deepEqual(base.estimate, { shortCode: "hahnmedia", amount: 1500 });

  const link = paymentActions(
    baseActionsInput({
      total: 1499.5,
      titus: {
        ...baseActionsInput().titus,
        status: status({ mode: "link", payLink: PAY_LINK }),
      },
    }),
  );
  assert.deepEqual(link.payAtClose, {
    kind: "link",
    href: `${PAY_LINK}?amount=1499.50`,
  });
  // No short code -> no estimate prompt.
  assert.equal(link.estimate, null);

  const off = paymentActions(
    baseActionsInput({
      titus: {
        ...baseActionsInput().titus,
        status: status({ mode: "off" }),
      },
    }),
  );
  assert.equal(off.payAtClose, null);
  assert.equal(off.estimate, null);
  assert.deepEqual(off.payNow, { href: "https://squareup.com/pay/abc" });

  const hidden = paymentActions(baseActionsInput({ hidePayOnline: true }));
  assert.equal(hidden.payNow, null);
  assert.equal(hidden.payNowMissing, "hidden_by_lukas");
  assert.equal(hidden.payAtClose, null);
  assert.equal(hidden.estimate, null);

  const zero = paymentActions(baseActionsInput({ total: 0 }));
  assert.equal(zero.payNow, null);
  assert.equal(zero.payNowMissing, "zero_total");
  assert.equal(zero.payAtClose, null);
  assert.equal(zero.estimate, null);

  const noSquare = paymentActions(baseActionsInput({ squarePayUrl: null }));
  assert.equal(noSquare.payNow, null);
  assert.equal(noSquare.payNowMissing, "no_square_link");
  assert.deepEqual(noSquare.payAtClose, { kind: "api" });

  const tooBig = paymentActions(baseActionsInput({ total: 50000.01 }));
  assert.equal(tooBig.payAtClose, null);
  assert.equal(tooBig.estimate, null);
  assert.ok(tooBig.payNow);
  assert.equal(paymentActions(baseActionsInput({ total: 50000 })).payAtClose?.kind, "api");
  assert.equal(paymentActions(baseActionsInput({ total: 0.5 })).payAtClose, null);
  assert.equal(paymentActions(baseActionsInput({ total: 1 })).payAtClose?.kind, "api");

  const stateBlocked = paymentActions(
    baseActionsInput({
      titus: { ...baseActionsInput().titus, stateAllowed: false },
    }),
  );
  assert.equal(stateBlocked.payAtClose, null);
  assert.ok(stateBlocked.payNow);
});

test("paymentActions: paid, processing, applications, returned", () => {
  const paidSquare = paymentActions(
    baseActionsInput({ paid: true, paidVia: "square" }),
  );
  assert.equal(paidSquare.paid, true);
  assert.equal(paidSquare.paidVia, "square");
  assert.equal(paidSquare.payNow, null);
  assert.equal(paidSquare.payAtClose, null);
  assert.equal(paidSquare.notice, null);
  assert.equal(paidSquare.estimate, null);
  assert.equal(paidSquare.viewInvoice, "https://realestate.lukashahn.art/invoice/1");
  assert.equal(paidSquare.payNowMissing, null);

  const paidTitus = paymentActions(
    baseActionsInput({ paid: true, paidVia: "titus" }),
  );
  assert.equal(paidTitus.paidVia, "titus");
  assert.equal(paidTitus.payAtClose, null);

  const succeededNotYetPaid = paymentActions(
    baseActionsInput({
      paid: false,
      paidVia: null,
      titus: { ...baseActionsInput().titus, checkoutStatus: "succeeded" },
    }),
  );
  assert.equal(succeededNotYetPaid.paid, true);
  assert.equal(succeededNotYetPaid.paidVia, "titus");
  assert.equal(succeededNotYetPaid.payNow, null);
  assert.equal(succeededNotYetPaid.payAtClose, null);
  assert.equal(succeededNotYetPaid.notice, null);
  assert.equal(succeededNotYetPaid.estimate, null);

  const processing = paymentActions(
    baseActionsInput({
      titus: { ...baseActionsInput().titus, checkoutStatus: "processing" },
    }),
  );
  assert.equal(processing.paid, false);
  assert.equal(processing.payNow, null);
  assert.equal(processing.payNowMissing, "titus_pending");
  assert.equal(processing.payAtClose, null);
  assert.equal(processing.notice, "processing");
  assert.equal(processing.estimate, null);
  assert.equal(processing.viewInvoice, "https://realestate.lukashahn.art/invoice/1");

  const underReview = paymentActions(
    baseActionsInput({
      titus: { ...baseActionsInput().titus, application: "under_review" },
    }),
  );
  assert.equal(underReview.payAtClose, null);
  assert.equal(underReview.notice, "under_review");
  assert.equal(underReview.estimate, null);
  assert.ok(underReview.payNow);

  const denied = paymentActions(
    baseActionsInput({
      titus: { ...baseActionsInput().titus, application: "denied" },
    }),
  );
  assert.equal(denied.payAtClose, null);
  assert.equal(denied.notice, "denied");

  const returned = paymentActions(
    baseActionsInput({
      titus: { ...baseActionsInput().titus, returned: true },
    }),
  );
  assert.equal(returned.notice, "returned");
  assert.deepEqual(returned.payAtClose, { kind: "api" });

  const returnedReview = paymentActions(
    baseActionsInput({
      titus: {
        ...baseActionsInput().titus,
        returned: true,
        application: "under_review",
      },
    }),
  );
  assert.equal(returnedReview.notice, "under_review");

  const actions: PaymentActions = paymentActions(baseActionsInput());
  assert.ok(actions.viewInvoice);

  // Not invoiced yet (still editing, no invoice number): no Pay at close, no prompt.
  const notInvoiced = paymentActions(baseActionsInput({ invoiced: false }));
  assert.equal(notInvoiced.payAtClose, null);
  assert.equal(notInvoiced.estimate, null);
  assert.deepEqual(notInvoiced.payNow, { href: "https://squareup.com/pay/abc" });
});

test("checkout: idempotency keys, attempts, zip and phone normalization", () => {
  assert.equal(checkoutIdempotencyKey("b1", 1499.5), "booking-b1-149950");
  assert.equal(checkoutIdempotencyKey("b1", 1500, 1), "booking-b1-150000");
  assert.equal(checkoutIdempotencyKey("b1", 1500, 2), "booking-b1-150000-2");
  assert.equal(checkoutIdempotencyKey("b1", 1500, 4), "booking-b1-150000-4");

  assert.equal(nextAttempt(null, "b1", 1500), 1);
  assert.equal(nextAttempt("booking-b1-150000", "b1", 1500), 2);
  assert.equal(nextAttempt("booking-b1-150000-2", "b1", 1500), 3);
  assert.equal(nextAttempt("booking-b1-150000-9", "b1", 1500), 10);
  assert.equal(nextAttempt("booking-b2-150000-2", "b1", 1500), 1);
  assert.equal(nextAttempt("booking-b1-149900-2", "b1", 1500), 1);
  assert.equal(nextAttempt("booking-b1-150000-xyz", "b1", 1500), 1);
  assert.equal(nextAttempt("booking-b1-1500000-2", "b1", 1500), 1);

  assert.equal(toZip5("97201-1234"), "97201");
  assert.equal(toZip5(" 97201 "), "97201");
  assert.equal(toZip5("9720"), null);
  assert.equal(toZip5("abcde"), null);
  assert.equal(toZip5(null), null);
  assert.equal(toZip5(undefined), null);

  assert.equal(toPhoneDigits("(503) 555-1234"), "5035551234");
  assert.equal(toPhoneDigits("1-503-555-1234"), "5035551234");
  assert.equal(toPhoneDigits("+1 (503) 555-1234"), "5035551234");
  assert.equal(toPhoneDigits("2-503-555-1234"), null);
  assert.equal(toPhoneDigits("555-1234"), null);
  assert.equal(toPhoneDigits(""), null);
  assert.equal(toPhoneDigits(null), null);
});

test("checkout: buildCheckoutRequest shape and validation", () => {
  const body = buildCheckoutRequest({
    bookingId: "b-123",
    total: 1499.5,
    description: "Hahn Media: listing media for 123 Main St",
    idempotencyKey: "booking-b-123-149950",
    successUrl: "https://realestate.lukashahn.art/a/tok/b-123?titus=done",
    cancelUrl: "https://realestate.lukashahn.art/a/tok/b-123?titus=back",
    address: {
      line1: " 123 Main St ",
      city: " Portland ",
      state: "or",
      zip: "97201-1234",
    },
    contact: {
      firstName: " Jane ",
      lastName: "Doe",
      phone: "+1 (503) 555-1234",
    },
  });
  assert.equal(body.orderId, "b-123");
  assert.equal(body.idempotencyKey, "booking-b-123-149950");
  assert.equal(body.amount, 1499.5);
  assert.equal(body.payNowEnabled, false);
  assert.deepEqual(body.prefillData, { preferredPaymentMethod: "pay-at-close" });
  assert.deepEqual(body.metadata, { bookingId: "b-123" });
  assert.deepEqual(body.project, {
    address: {
      addressLine1: "123 Main St",
      city: "Portland",
      state: "OR",
      zip: "97201",
    },
    contact: { firstName: "Jane", lastName: "Doe", phone: "5035551234" },
  });

  const contactOnly = buildCheckoutRequest({
    bookingId: "b-123",
    total: 10,
    description: "x",
    idempotencyKey: "k",
    successUrl: "https://example.com/s",
    cancelUrl: "https://example.com/c",
    address: { line1: "123 Main St", city: "Portland", state: "OR", zip: "bad" },
    contact: { firstName: "Jane", lastName: null, phone: null },
  });
  assert.deepEqual(contactOnly.project, { contact: { firstName: "Jane" } });

  const addressOnly = buildCheckoutRequest({
    bookingId: "b-123",
    total: 10,
    description: "x",
    idempotencyKey: "k",
    successUrl: "https://example.com/s",
    cancelUrl: "https://example.com/c",
    address: { line1: "1 A St", city: "Portland", state: "OR", zip: "97201" },
    contact: { firstName: " ", lastName: "", phone: "123" },
  });
  assert.deepEqual(addressOnly.project, {
    address: { addressLine1: "1 A St", city: "Portland", state: "OR", zip: "97201" },
  });

  const noProject = buildCheckoutRequest({
    bookingId: "b-123",
    total: 10,
    description: "x",
    idempotencyKey: "k",
    successUrl: "https://example.com/s",
    cancelUrl: "https://example.com/c",
    address: null,
    contact: null,
  });
  assert.equal("project" in noProject, false);

  const incompleteAddress = buildCheckoutRequest({
    bookingId: "b-123",
    total: 10,
    description: "x",
    idempotencyKey: "k",
    successUrl: "https://example.com/s",
    cancelUrl: "https://example.com/c",
    address: { line1: "123 Main St", city: "Portland", state: "Oregon", zip: "97201" },
    contact: null,
  });
  assert.equal("project" in incompleteAddress, false);

  assert.throws(() =>
    buildCheckoutRequest({
      bookingId: "b",
      total: 0.99,
      description: "x",
      idempotencyKey: "k",
      successUrl: "https://e.com/s",
      cancelUrl: "https://e.com/c",
      address: null,
      contact: null,
    }),
  );
  assert.throws(() =>
    buildCheckoutRequest({
      bookingId: "b",
      total: 50000.01,
      description: "x",
      idempotencyKey: "k",
      successUrl: "https://e.com/s",
      cancelUrl: "https://e.com/c",
      address: null,
      contact: null,
    }),
  );
  assert.doesNotThrow(() =>
    buildCheckoutRequest({
      bookingId: "b",
      total: 1,
      description: "x",
      idempotencyKey: "k",
      successUrl: "https://e.com/s",
      cancelUrl: "https://e.com/c",
      address: null,
      contact: null,
    }),
  );
  assert.doesNotThrow(() =>
    buildCheckoutRequest({
      bookingId: "b",
      total: 50000,
      description: "x",
      idempotencyKey: "k",
      successUrl: "https://e.com/s",
      cancelUrl: "https://e.com/c",
      address: null,
      contact: null,
    }),
  );
});

function jsonResponse(body: unknown, statusCode = 200): Response {
  return new Response(JSON.stringify(body), {
    status: statusCode,
    headers: { "Content-Type": "application/json" },
  });
}

test("checkout: create/get/cancel with fake fetch", async () => {
  const cfg = { baseUrl: "https://api.gotitus.com/", apiKey: API_KEY };
  const body = buildCheckoutRequest({
    bookingId: "b-123",
    total: 1500,
    description: "Listing media",
    idempotencyKey: "booking-b-123-150000",
    successUrl: "https://e.com/s",
    cancelUrl: "https://e.com/c",
    address: null,
    contact: null,
  });

  let seenUrl = "";
  let seenInit: RequestInit | undefined;
  const fakeFetch = ((input: unknown, init?: RequestInit) => {
    seenUrl = String(input);
    seenInit = init;
    return Promise.resolve(
      jsonResponse({
        data: {
          id: "chk_123",
          checkoutUrl: "https://checkout.gotitus.com/chk_123",
          status: "requires-payment",
        },
      }),
    );
  }) as unknown as typeof fetch;

  const created = await createTitusCheckout(cfg, body, fakeFetch);
  assert.equal(seenUrl, "https://api.gotitus.com/v1/checkouts");
  assert.equal(seenInit?.method, "POST");
  const headers = seenInit?.headers as Record<string, string>;
  assert.equal(headers["x-api-key"], API_KEY);
  assert.equal(headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(String(seenInit?.body)), body);
  assert.deepEqual(created, {
    id: "chk_123",
    checkoutUrl: "https://checkout.gotitus.com/chk_123",
    status: "requires-payment",
  });

  // Error body -> TitusApiError with message/status and never the key.
  const errorFetch = (() =>
    Promise.resolve(
      jsonResponse(
        { error: "Bad Request", message: `Invalid key ${API_KEY}` },
        400,
      ),
    )) as unknown as typeof fetch;
  await assert.rejects(
    () => createTitusCheckout(cfg, body, errorFetch),
    (err: unknown) => {
      assert.ok(err instanceof TitusApiError);
      assert.equal(err.status, 400);
      assert.equal(err.message.includes(API_KEY), false);
      assert.ok(err.message.includes("Invalid key"));
      return true;
    },
  );

  const errorFieldFetch = (() =>
    Promise.resolve(jsonResponse({ error: "Server exploded" }, 500))) as unknown as typeof fetch;
  await assert.rejects(
    () => createTitusCheckout(cfg, body, errorFieldFetch),
    (err: unknown) => {
      assert.ok(err instanceof TitusApiError);
      assert.equal(err.status, 500);
      assert.equal(err.message, "Server exploded");
      return true;
    },
  );

  const missingIdFetch = (() =>
    Promise.resolve(jsonResponse({ data: { checkoutUrl: "https://x" } }))) as unknown as typeof fetch;
  await assert.rejects(
    () => createTitusCheckout(cfg, body, missingIdFetch),
    (err: unknown) => {
      assert.ok(err instanceof TitusApiError);
      assert.equal(err.status, 502);
      return true;
    },
  );

  let getUrl = "";
  let getInit: RequestInit | undefined;
  const getFetch = ((input: unknown, init?: RequestInit) => {
    getUrl = String(input);
    getInit = init;
    return Promise.resolve(
      jsonResponse({
        data: {
          id: "chk/123",
          orderId: "b-123",
          status: "succeeded",
          amount: 1500,
          refundedAmount: 0,
          paymentMethod: "pay-at-close",
          checkoutUrl: "https://checkout.gotitus.com/chk_123",
        },
      }),
    );
  }) as unknown as typeof fetch;
  const fetched = await getTitusCheckout(cfg, "chk/123", getFetch);
  assert.equal(getUrl, "https://api.gotitus.com/v1/checkouts/chk%2F123");
  assert.equal(getInit?.method, "GET");
  assert.equal((getInit?.headers as Record<string, string>)["x-api-key"], API_KEY);
  assert.equal(fetched.status, "succeeded");
  assert.equal(fetched.amount, 1500);

  let cancelUrl = "";
  let cancelInit: RequestInit | undefined;
  const cancelOk = ((input: unknown, init?: RequestInit) => {
    cancelUrl = String(input);
    cancelInit = init;
    return Promise.resolve(jsonResponse({ data: { id: "chk_123" } }));
  }) as unknown as typeof fetch;
  assert.equal(await cancelTitusCheckout(cfg, "chk_123", cancelOk), true);
  assert.equal(cancelUrl, "https://api.gotitus.com/v1/checkouts/chk_123/cancel");
  assert.equal(cancelInit?.method, "POST");
  assert.equal(
    (cancelInit?.headers as Record<string, string>)["Idempotency-Key"],
    "cancel-chk_123",
  );

  const cancelConflict = (() =>
    Promise.resolve(jsonResponse({ error: "already canceled" }, 409))) as unknown as typeof fetch;
  assert.equal(await cancelTitusCheckout(cfg, "chk_123", cancelConflict), false);

  const cancelBoom = (() =>
    Promise.resolve(jsonResponse({ error: "boom" }, 500))) as unknown as typeof fetch;
  await assert.rejects(() => cancelTitusCheckout(cfg, "chk_123", cancelBoom), TitusApiError);
});

function sign(secret: string, timestamp: string, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

test("webhook: verifyTitusSignature", () => {
  const now = Date.parse("2026-12-30T12:00:00.000Z");
  const rawBody = '{"id":"evt_1","type":"checkout.updated","payload":{"id":"chk_1"}}';
  const ts = String(now);
  const validSig = sign(WEBHOOK_SECRET, ts, rawBody);

  assert.deepEqual(
    verifyTitusSignature({
      secret: WEBHOOK_SECRET,
      rawBody,
      signature: validSig,
      timestamp: ts,
      now,
    }),
    { ok: true },
  );

  // Re-serialized (minified) body signature, as in the docs example.
  const prettyBody = JSON.stringify(
    { id: "evt_2", type: "checkout.updated", payload: { id: "chk_2", amount: 500 } },
    null,
    2,
  );
  const reserialized = JSON.stringify(JSON.parse(prettyBody));
  const prettySig = sign(WEBHOOK_SECRET, ts, reserialized);
  assert.deepEqual(
    verifyTitusSignature({
      secret: WEBHOOK_SECRET,
      rawBody: prettyBody,
      signature: prettySig,
      timestamp: ts,
      now,
    }),
    { ok: true },
  );

  // Wrong secret.
  assert.deepEqual(
    verifyTitusSignature({
      secret: "wrong_secret",
      rawBody,
      signature: validSig,
      timestamp: ts,
      now,
    }),
    { ok: false, reason: "bad_signature" },
  );

  // Stale and future timestamps.
  const oldTs = String(now - 5 * 60 * 1000 - 1);
  assert.deepEqual(
    verifyTitusSignature({
      secret: WEBHOOK_SECRET,
      rawBody,
      signature: sign(WEBHOOK_SECRET, oldTs, rawBody),
      timestamp: oldTs,
      now,
    }),
    { ok: false, reason: "stale" },
  );
  const futureTs = String(now + 5 * 60 * 1000 + 1);
  assert.deepEqual(
    verifyTitusSignature({
      secret: WEBHOOK_SECRET,
      rawBody,
      signature: sign(WEBHOOK_SECRET, futureTs, rawBody),
      timestamp: futureTs,
      now,
    }),
    { ok: false, reason: "stale" },
  );
  const edgeTs = String(now + 5 * 60 * 1000);
  assert.deepEqual(
    verifyTitusSignature({
      secret: WEBHOOK_SECRET,
      rawBody,
      signature: sign(WEBHOOK_SECRET, edgeTs, rawBody),
      timestamp: edgeTs,
      now,
    }),
    { ok: true },
  );

  // Missing pieces and bad timestamp.
  assert.deepEqual(
    verifyTitusSignature({
      secret: WEBHOOK_SECRET,
      rawBody,
      signature: null,
      timestamp: ts,
      now,
    }),
    { ok: false, reason: "missing" },
  );
  assert.deepEqual(
    verifyTitusSignature({
      secret: WEBHOOK_SECRET,
      rawBody,
      signature: validSig,
      timestamp: undefined,
      now,
    }),
    { ok: false, reason: "missing" },
  );
  assert.deepEqual(
    verifyTitusSignature({
      secret: WEBHOOK_SECRET,
      rawBody,
      signature: validSig,
      timestamp: "not-a-number",
      now,
    }),
    { ok: false, reason: "bad_timestamp" },
  );

  // Length mismatch and same-length mismatch.
  assert.deepEqual(
    verifyTitusSignature({
      secret: WEBHOOK_SECRET,
      rawBody,
      signature: "abcd",
      timestamp: ts,
      now,
    }),
    { ok: false, reason: "bad_signature" },
  );
  const wrongSameLength = "0".repeat(64);
  assert.deepEqual(
    verifyTitusSignature({
      secret: WEBHOOK_SECRET,
      rawBody,
      signature: wrongSameLength,
      timestamp: ts,
      now,
    }),
    { ok: false, reason: "bad_signature" },
  );
});

test("webhook: parseTitusEvent", () => {
  const event = parseTitusEvent(
    JSON.stringify({
      id: "evt_1",
      type: "checkout.updated",
      createdAt: "2026-12-30T12:00:00.000Z",
      payload: { id: "chk_1" },
    }),
  );
  assert.deepEqual(event, {
    id: "evt_1",
    type: "checkout.updated",
    createdAt: "2026-12-30T12:00:00.000Z",
    payload: { id: "chk_1" },
  });
  assert.equal(parseTitusEvent("not json"), null);
  assert.equal(parseTitusEvent("[]"), null);
  assert.equal(parseTitusEvent(JSON.stringify({ type: "x" })), null);
  assert.equal(parseTitusEvent(JSON.stringify({ id: "evt_1" })), null);
  assert.equal(parseTitusEvent(JSON.stringify({ id: 1, type: "x" })), null);
});

const BOOKING_ID = "11111111-1111-4111-8111-111111111111";

function bookingSeed(overrides: Partial<TitusBookingRef> = {}): TitusBookingRef {
  return {
    id: BOOKING_ID,
    paidAt: null,
    paidVia: null,
    address: "123 Main St, Portland, OR",
    titusCheckoutId: null,
    titusStatus: null,
    titusRefundedAmount: null,
    ...overrides,
  };
}

class MemoryStore implements TitusStore {
  bookings = new Map<string, TitusBookingRef>();
  events = new Map<string, { event: TitusEvent; bookingId: string | null }>();
  notifications: Array<{
    kind: string;
    bookingId: string;
    detail: { amount?: number; refundedAmount?: number };
  }> = [];
  recordCalls = 0;

  constructor(seed: TitusBookingRef) {
    this.bookings.set(seed.id, { ...seed });
  }

  get booking(): TitusBookingRef {
    const b = this.bookings.get(BOOKING_ID);
    if (!b) throw new Error("missing booking");
    return b;
  }

  async hasEvent(eventId: string): Promise<boolean> {
    return this.events.has(eventId);
  }

  async recordEvent(event: TitusEvent, bookingId: string | null): Promise<void> {
    this.recordCalls++;
    this.events.set(event.id, { event, bookingId });
  }

  async findBookingById(id: string): Promise<TitusBookingRef | null> {
    return this.bookings.get(id) ?? null;
  }

  async findBookingByCheckoutId(checkoutId: string): Promise<TitusBookingRef | null> {
    for (const b of this.bookings.values()) {
      if (b.titusCheckoutId === checkoutId) return b;
    }
    return null;
  }

  async updateTitus(
    bookingId: string,
    patch: {
      titusCheckoutId?: string;
      titusStatus?: TitusCheckoutStatus;
      titusApplication?: TitusApplicationState;
      titusRefundedAmount?: number;
    },
  ): Promise<void> {
    const b = this.bookings.get(bookingId);
    if (!b) throw new Error("missing booking");
    if (patch.titusCheckoutId !== undefined) b.titusCheckoutId = patch.titusCheckoutId;
    if (patch.titusStatus !== undefined) b.titusStatus = patch.titusStatus;
    if (patch.titusRefundedAmount !== undefined) b.titusRefundedAmount = patch.titusRefundedAmount;
    if (patch.titusApplication !== undefined) {
      this.applications.set(bookingId, patch.titusApplication);
    }
  }

  applications = new Map<string, TitusApplicationState>();

  async markPaidViaTitus(bookingId: string): Promise<"paid" | "already_paid"> {
    const b = this.bookings.get(bookingId);
    if (!b) throw new Error("missing booking");
    if (b.paidAt == null) {
      b.paidAt = new Date("2026-12-30T12:00:00.000Z");
      b.paidVia = "titus";
      return "paid";
    }
    return "already_paid";
  }

  async notify(
    kind:
      | "paid"
      | "double_payment"
      | "under_review"
      | "approved"
      | "denied"
      | "refund"
      | "canceled",
    booking: TitusBookingRef,
    detail: { amount?: number; refundedAmount?: number },
  ): Promise<void> {
    this.notifications.push({ kind, bookingId: booking.id, detail });
  }
}

function event(
  id: string,
  type: string,
  payload: Record<string, unknown>,
): TitusEvent {
  return { id, type, createdAt: "2026-12-30T12:00:00.000Z", payload };
}

test("webhook: succeeded marks paid once and duplicate event is skipped", async () => {
  const store = new MemoryStore(bookingSeed());
  const evt = event("evt_paid_1", "checkout.updated", {
    id: "chk_1",
    orderId: BOOKING_ID,
    status: "succeeded",
    amount: 1500,
    refundedAmount: 0,
  });

  const first = await applyTitusEvent(evt, store);
  assert.equal(first.action, "paid");
  assert.equal(first.bookingId, BOOKING_ID);
  assert.ok(store.booking.paidAt instanceof Date);
  assert.equal(store.booking.paidVia, "titus");
  assert.equal(store.booking.titusStatus, "succeeded");
  assert.equal(store.booking.titusCheckoutId, "chk_1");
  assert.equal(store.notifications.length, 1);
  assert.equal(store.notifications[0].kind, "paid");
  assert.deepEqual(store.notifications[0].detail, { amount: 1500 });
  assert.equal(store.recordCalls, 1);
  assert.equal(store.events.get("evt_paid_1")?.bookingId, BOOKING_ID);

  const paidAt = store.booking.paidAt;
  const second = await applyTitusEvent(evt, store);
  assert.deepEqual(second, { action: "duplicate", bookingId: null });
  assert.equal(store.booking.paidAt, paidAt);
  assert.equal(store.notifications.length, 1);
  assert.equal(store.recordCalls, 1);

  // A distinct event carrying the same succeeded state is idempotent too.
  const again = await applyTitusEvent(
    event("evt_paid_2", "checkout.updated", {
      id: "chk_1",
      orderId: BOOKING_ID,
      status: "succeeded",
      amount: 1500,
    }),
    store,
  );
  assert.equal(again.action, "noop");
  assert.equal(again.bookingId, BOOKING_ID);
  assert.equal(store.notifications.length, 1);
  assert.equal(store.booking.paidVia, "titus");
});

test("webhook: late processing does not regress a succeeded booking", async () => {
  const store = new MemoryStore(bookingSeed());
  await applyTitusEvent(
    event("evt_paid", "checkout.updated", {
      id: "chk_1",
      orderId: BOOKING_ID,
      status: "succeeded",
      amount: 1500,
    }),
    store,
  );
  assert.equal(store.notifications.length, 1);

  const late = await applyTitusEvent(
    event("evt_late", "checkout.updated", {
      id: "chk_1",
      orderId: BOOKING_ID,
      status: "processing",
    }),
    store,
  );
  assert.equal(late.action, "noop");
  assert.equal(store.booking.titusStatus, "succeeded");
  assert.ok(store.booking.paidAt);
  assert.equal(store.notifications.length, 1);
  assert.equal(store.events.has("evt_late"), true);
});

test("webhook: stale checkout id ignored unless succeeded", async () => {
  const store = new MemoryStore(bookingSeed({ titusCheckoutId: "chk_current" }));
  const stale = await applyTitusEvent(
    event("evt_stale", "checkout.updated", {
      id: "chk_old",
      orderId: BOOKING_ID,
      status: "processing",
    }),
    store,
  );
  assert.equal(stale.action, "stale");
  assert.equal(stale.bookingId, BOOKING_ID);
  assert.equal(store.booking.titusCheckoutId, "chk_current");
  assert.equal(store.booking.titusStatus, null);
  assert.equal(store.booking.paidAt, null);
  assert.equal(store.notifications.length, 0);
  assert.equal(store.events.get("evt_stale")?.bookingId, BOOKING_ID);

  const staleSuccess = await applyTitusEvent(
    event("evt_old_paid", "checkout.updated", {
      id: "chk_old",
      orderId: BOOKING_ID,
      status: "succeeded",
      amount: 1500,
    }),
    store,
  );
  assert.equal(staleSuccess.action, "paid");
  assert.equal(store.booking.titusCheckoutId, "chk_old");
  assert.equal(store.booking.titusStatus, "succeeded");
  assert.ok(store.booking.paidAt);
  assert.equal(store.booking.paidVia, "titus");
});

test("webhook: loan application events set application and do not pay", async () => {
  const store = new MemoryStore(
    bookingSeed({ titusCheckoutId: "chk_1", titusStatus: "requires-payment" }),
  );
  const review = await applyTitusEvent(
    event("evt_review", "checkout.loan_application_under_review", { id: "chk_1" }),
    store,
  );
  assert.equal(review.action, "under_review");
  assert.equal(review.bookingId, BOOKING_ID);
  assert.equal(store.applications.get(BOOKING_ID), "under_review");
  assert.equal(store.booking.paidAt, null);
  assert.equal(store.notifications.length, 1);
  assert.equal(store.notifications[0].kind, "under_review");

  const denied = await applyTitusEvent(
    event("evt_denied", "checkout.loan_application_denied", { checkoutId: "chk_1" }),
    store,
  );
  assert.equal(denied.action, "denied");
  assert.equal(store.applications.get(BOOKING_ID), "denied");
  assert.equal(store.booking.paidAt, null);
  assert.equal(store.notifications.length, 2);
  assert.equal(store.notifications[1].kind, "denied");

  const approved = await applyTitusEvent(
    event("evt_approved", "checkout.loan_application_approved", { id: "chk_1" }),
    store,
  );
  assert.equal(approved.action, "approved");
  assert.equal(store.applications.get(BOOKING_ID), "approved");
  assert.equal(store.booking.paidAt, null);
  assert.equal(store.notifications.length, 3);
  assert.equal(store.notifications[2].kind, "approved");
  assert.equal(store.recordCalls, 3);

  // Paid bookings aren't touched by application events.
  const paidStore = new MemoryStore(
    bookingSeed({
      titusCheckoutId: "chk_1",
      paidAt: new Date("2026-12-30T11:00:00.000Z"),
      paidVia: "titus",
    }),
  );
  const onPaid = await applyTitusEvent(
    event("evt_denied_paid", "checkout.loan_application_denied", { id: "chk_1" }),
    paidStore,
  );
  assert.equal(onPaid.action, "noop");
  assert.equal(paidStore.applications.has(BOOKING_ID), false);
  assert.equal(paidStore.notifications.length, 0);
});

test("webhook: refund raises refundedAmount and never lowers it", async () => {
  const store = new MemoryStore(bookingSeed());
  await applyTitusEvent(
    event("evt_paid", "checkout.updated", {
      id: "chk_1",
      orderId: BOOKING_ID,
      status: "succeeded",
      amount: 1000,
      refundedAmount: 0,
    }),
    store,
  );
  assert.equal(store.notifications.length, 1);
  const paidAt = store.booking.paidAt;
  assert.ok(paidAt);

  const partial = await applyTitusEvent(
    event("evt_refund_1", "checkout.updated", {
      id: "chk_1",
      orderId: BOOKING_ID,
      status: "succeeded",
      amount: 1000,
      refundedAmount: 200,
    }),
    store,
  );
  assert.equal(partial.action, "refund");
  assert.equal(store.booking.titusRefundedAmount, 200);
  assert.ok(store.booking.paidAt);
  assert.equal(store.booking.paidVia, "titus");
  const refundNotice = store.notifications[1];
  assert.equal(refundNotice.kind, "refund");
  assert.deepEqual(refundNotice.detail, { amount: 1000, refundedAmount: 200 });

  const lower = await applyTitusEvent(
    event("evt_refund_lower", "checkout.updated", {
      id: "chk_1",
      orderId: BOOKING_ID,
      status: "succeeded",
      amount: 1000,
      refundedAmount: 100,
    }),
    store,
  );
  assert.equal(lower.action, "noop");
  assert.equal(store.booking.titusRefundedAmount, 200);
  assert.equal(store.notifications.length, 2);

  const more = await applyTitusEvent(
    event("evt_refund_2", "checkout.updated", {
      id: "chk_1",
      orderId: BOOKING_ID,
      status: "succeeded",
      amount: 1000,
      refundedAmount: 350,
    }),
    store,
  );
  assert.equal(more.action, "refund");
  assert.equal(store.booking.titusRefundedAmount, 350);
  assert.equal(store.notifications.length, 3);
  assert.deepEqual(store.notifications[2].detail, {
    amount: 1000,
    refundedAmount: 350,
  });
  // Refunds never un-pay the booking.
  assert.ok(store.booking.paidAt);
  assert.equal(store.booking.paidVia, "titus");
});

test("webhook: succeeded on a Square-paid booking is a double payment", async () => {
  const paidAt = new Date("2026-12-30T10:00:00.000Z");
  const store = new MemoryStore(
    bookingSeed({ paidAt, paidVia: "square", titusStatus: "processing" }),
  );
  const result = await applyTitusEvent(
    event("evt_double", "checkout.updated", {
      id: "chk_1",
      orderId: BOOKING_ID,
      status: "succeeded",
      amount: 1500,
    }),
    store,
  );
  assert.equal(result.action, "double_payment");
  assert.equal(store.booking.paidVia, "square");
  assert.equal(store.booking.paidAt, paidAt);
  assert.equal(store.booking.titusStatus, "succeeded");
  assert.equal(store.booking.titusCheckoutId, "chk_1");
  assert.equal(store.notifications.length, 1);
  assert.equal(store.notifications[0].kind, "double_payment");
  assert.deepEqual(store.notifications[0].detail, { amount: 1500 });
});

test("webhook: unmatched events and refund events record without throwing", async () => {
  const store = new MemoryStore(bookingSeed());
  const unmatched = await applyTitusEvent(
    event("evt_unknown", "checkout.updated", {
      id: "chk_missing",
      orderId: "22222222-2222-4222-8222-222222222222",
      status: "succeeded",
      amount: 1500,
    }),
    store,
  );
  assert.equal(unmatched.action, "noop");
  assert.equal(unmatched.bookingId, null);
  assert.equal(store.notifications.length, 0);
  assert.equal(store.events.get("evt_unknown")?.bookingId, null);
  assert.equal(store.recordCalls, 1);

  // Non-UUID orderId falls back to matching by checkout id.
  const linkedStore = new MemoryStore(
    bookingSeed({ titusCheckoutId: "chk_linked" }),
  );
  const linked = await applyTitusEvent(
    event("evt_linked", "checkout.updated", {
      id: "chk_linked",
      orderId: "order_123",
      status: "processing",
    }),
    linkedStore,
  );
  assert.equal(linked.action, "status:processing");
  assert.equal(linked.bookingId, BOOKING_ID);
  assert.equal(linkedStore.booking.titusStatus, "processing");

  const refundEvent = await applyTitusEvent(
    event("evt_refund_created", "refund.created", {
      checkoutId: "chk_linked",
      amount: 100,
      status: "completed",
    }),
    linkedStore,
  );
  assert.equal(refundEvent.action, "recorded");
  assert.equal(refundEvent.bookingId, BOOKING_ID);
  assert.equal(linkedStore.booking.titusRefundedAmount, null);

  const other = await applyTitusEvent(
    event("evt_other", "business_connection.updated", { id: "biz_1" }),
    linkedStore,
  );
  assert.equal(other.action, "recorded");
  assert.equal(other.bookingId, null);
});

test("webhook: canceled notifies once and processing updates unpaid status", async () => {
  const store = new MemoryStore(
    bookingSeed({ titusCheckoutId: "chk_1", titusStatus: "requires-payment" }),
  );
  const processing = await applyTitusEvent(
    event("evt_proc", "checkout.updated", {
      id: "chk_1",
      orderId: BOOKING_ID,
      status: "processing",
    }),
    store,
  );
  assert.equal(processing.action, "status:processing");
  assert.equal(store.booking.titusStatus, "processing");
  assert.equal(store.notifications.length, 0);

  const canceled = await applyTitusEvent(
    event("evt_cancel", "checkout.updated", {
      id: "chk_1",
      orderId: BOOKING_ID,
      status: "canceled",
    }),
    store,
  );
  assert.equal(canceled.action, "status:canceled");
  assert.equal(store.booking.titusStatus, "canceled");
  assert.equal(store.notifications.length, 1);
  assert.equal(store.notifications[0].kind, "canceled");

  const canceledAgain = await applyTitusEvent(
    event("evt_cancel_2", "checkout.updated", {
      id: "chk_1",
      orderId: BOOKING_ID,
      status: "canceled",
    }),
    store,
  );
  assert.equal(canceledAgain.action, "status:canceled");
  assert.equal(store.notifications.length, 1);
});

test("webhook: applyCheckoutState directly on stale/noop paths", async () => {
  const store = new MemoryStore(bookingSeed({ titusCheckoutId: "chk_a" }));
  const stale = await applyCheckoutState(
    { id: "chk_b", status: "requires-payment" },
    store.booking,
    store,
  );
  assert.equal(stale, "stale");
  assert.equal(store.booking.titusStatus, null);

  const noop = await applyCheckoutState(
    { id: "chk_a", status: "requires-payment" },
    store.booking,
    store,
  );
  assert.equal(noop, "status:requires-payment");
  assert.equal(store.booking.titusStatus, "requires-payment");
});

test("e2e (mock Titus over HTTP): create checkout, signed webhooks, paid once", async () => {
  const { createServer } = await import("node:http");
  const received: { url?: string; key?: string; body?: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      received.push({ url: req.url, key: req.headers["x-api-key"] as string, body: raw ? JSON.parse(raw) : undefined });
      res.setHeader("Content-Type", "application/json");
      if (req.method === "POST" && req.url === "/v1/checkouts") {
        res.end(JSON.stringify({ data: { id: "chk_mock_1", checkoutUrl: "https://www.gotitus.dev/checkout/chk_mock_1", status: "requires-payment" } }));
      } else if (req.method === "GET" && req.url === "/v1/checkouts/chk_mock_1") {
        res.end(JSON.stringify({ data: { id: "chk_mock_1", orderId: BOOKING_ID, status: "succeeded", amount: 474, refundedAmount: 0, paymentMethod: "pay-at-close", checkoutUrl: "x" } }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "Not Found", message: "Checkout not found" }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const cfg = { baseUrl: `http://127.0.0.1:${port}`, apiKey: API_KEY };
  try {
    // 1. Dashboard click → server creates the checkout (real fetch, mock Titus).
    const body = buildCheckoutRequest({
      bookingId: BOOKING_ID,
      total: 474,
      description: "Hahn Media: listing media for 1 Main St",
      idempotencyKey: checkoutIdempotencyKey(BOOKING_ID, 474),
      successUrl: `https://gallery.lukashahn.media/a/tok/${BOOKING_ID}?titus=done`,
      cancelUrl: `https://gallery.lukashahn.media/a/tok/${BOOKING_ID}?titus=back`,
      address: { line1: "1 Main St", city: "Roseburg", state: "or", zip: "97470-1234" },
      contact: { firstName: "Jane", lastName: "Agent", phone: "+1 (541) 555-0100" },
    });
    const created = await createTitusCheckout(cfg, body);
    assert.equal(created.id, "chk_mock_1");
    const sent = received[0];
    assert.equal(sent.url, "/v1/checkouts");
    assert.equal(sent.key, API_KEY);
    assert.equal(sent.body?.payNowEnabled, false);
    assert.deepEqual(sent.body?.prefillData, { preferredPaymentMethod: "pay-at-close" });
    assert.equal(sent.body?.orderId, BOOKING_ID);
    assert.deepEqual((sent.body?.project as { address: unknown }).address, { addressLine1: "1 Main St", city: "Roseburg", state: "OR", zip: "97470" });

    const store = new MemoryStore(bookingSeed({ titusCheckoutId: created.id, titusStatus: created.status }));

    // 2. Titus delivers signed webhooks: processing, then succeeded (twice: a retry).
    const deliver = async (id: string, status: string) => {
      const raw = JSON.stringify({ id, type: "checkout.updated", createdAt: "2026-12-30T12:00:00.000Z", payload: { id: "chk_mock_1", orderId: BOOKING_ID, status, amount: 474, refundedAmount: 0, paymentMethod: "pay-at-close" } });
      const ts = String(Date.now());
      const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${raw}`).digest("hex");
      assert.deepEqual(verifyTitusSignature({ secret: WEBHOOK_SECRET, rawBody: raw, signature: sig, timestamp: ts }), { ok: true });
      // A forged copy (wrong secret) is rejected before anything is applied.
      const forged = createHmac("sha256", "not-the-secret").update(`${ts}.${raw}`).digest("hex");
      assert.equal(verifyTitusSignature({ secret: WEBHOOK_SECRET, rawBody: raw, signature: forged, timestamp: ts }).ok, false);
      return applyTitusEvent(parseTitusEvent(raw)!, store);
    };
    assert.equal((await deliver("evt_1", "processing")).action, "status:processing");
    assert.equal(store.booking.paidAt, null);
    assert.equal((await deliver("evt_2", "succeeded")).action, "paid");
    assert.equal((await deliver("evt_2", "succeeded")).action, "duplicate");
    assert.equal(store.booking.paidVia, "titus");
    assert.equal(store.notifications.filter((n) => n.kind === "paid").length, 1);

    // 3. successUrl return: the verified API read agrees and changes nothing more.
    const fetched = await getTitusCheckout(cfg, "chk_mock_1");
    assert.equal(await applyCheckoutState(fetched, store.booking, store), "noop");
    assert.equal(store.notifications.filter((n) => n.kind === "paid").length, 1);
  } finally {
    server.close();
  }
});
