import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { GIFT_CARD_REFUSALS, giftCardRefusal, giftCardRestorable, giftCardTender, normalizeGiftCardCode, refusalCode, splitRefund } from "./giftCardTender";

test("gift card codes are read however the desk types them", () => {
  assert.equal(normalizeGiftCardCode("ab12-cd34-ef56"), "AB12-CD34-EF56");
  assert.equal(normalizeGiftCardCode(" AB12CD34EF56 "), "AB12-CD34-EF56");
  assert.equal(normalizeGiftCardCode("ab12 cd34 ef56"), "AB12-CD34-EF56");
  assert.equal(normalizeGiftCardCode("AB12-CD34"), "");
  assert.equal(normalizeGiftCardCode("ZZZZ-ZZZZ-ZZZZ"), "");
  assert.equal(normalizeGiftCardCode(null), "");
});

test("a spent, void, expired or unknown card is refused with a plain message", () => {
  const now = Date.parse("2026-11-28T12:00:00Z");
  assert.equal(giftCardRefusal(null, now), "unknown");
  assert.equal(giftCardRefusal({ isActive: false, currentBalance: 0 }, now), "spent");
  assert.equal(giftCardRefusal({ isActive: false, currentBalance: 5000 }, now), "inactive");
  assert.equal(giftCardRefusal({ isActive: true, currentBalance: 5000, expiresAt: "2026-11-01T00:00:00Z" }, now), "expired");
  assert.equal(giftCardRefusal({ isActive: true, currentBalance: 5000, expiresAt: null }, now), null);
  for (const text of Object.values(GIFT_CARD_REFUSALS)) assert.doesNotMatch(text, /idempot|prisma|null|undefined/i);
  assert.equal(refusalCode(GIFT_CARD_REFUSALS.spent), "spent");
  assert.equal(refusalCode("Something else"), null);
});

test("the card pays up to its balance and never more than is due", () => {
  assert.deepEqual(giftCardTender(5000, 12000), { applied: 5000, remaining: 7000, balanceAfter: 0 });
  assert.deepEqual(giftCardTender(5000, 3000), { applied: 3000, remaining: 0, balanceAfter: 2000 });
  assert.deepEqual(giftCardTender(0, 3000), { applied: 0, remaining: 3000, balanceAfter: 0 });
});

test("a refund returns money first and the rest to the gift card, never more than was spent from it", () => {
  assert.deepEqual(splitRefund(9000, 7000), { money: 7000, giftCard: 2000 });
  assert.deepEqual(splitRefund(3000, 7000), { money: 3000, giftCard: 0 });
  assert.equal(giftCardRestorable({ giftCardId: "g1", giftCardApplied: 5000, giftCardRestored: 2000 }), 3000);
  assert.equal(giftCardRestorable({ giftCardId: "g1", giftCardApplied: 5000, giftCardRestored: 5000 }), 0);
  assert.equal(giftCardRestorable({ giftCardApplied: 5000 }), 0);
  assert.equal(giftCardRestorable(null), 0);
});

test("checkout spends the card in the same transaction as the payment, and refunds restore it", () => {
  const checkout = readFileSync(new URL("./mutations/completeAppointmentCheckout.ts", import.meta.url), "utf8");
  const workflow = checkout.slice(checkout.indexOf("serializableWorkflow(context"));
  assert.match(workflow, /redeemGiftCardAtCheckout\(sudo/, "the balance change must use the checkout's own transaction");
  assert.ok(workflow.indexOf("throw new CheckoutQuote") < workflow.indexOf("redeemGiftCardAtCheckout(sudo"), "a quote must not spend the card");
  const refunds = readFileSync(new URL("./mutations/processPayment.ts", import.meta.url), "utf8");
  assert.match(refunds, /restoreGiftCardFromRefund\(sudo/);
});

test("gift card ledger rows are always positive, as the database requires", () => {
  const rule = readFileSync(new URL("../../migrations/20261107170000_medspa_money_time_and_payment_reference/migration.sql", import.meta.url), "utf8");
  assert.match(rule, /"GiftCardTransaction_amount_positive_check" CHECK \("amount" > 0\)/);
  for (const file of ["./giftCardRedemption.ts", "./mutations/purchaseGiftCard.ts"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /amount: -|\? -args\.amount/, `${file} must not write a negative ledger amount`);
  }
});
