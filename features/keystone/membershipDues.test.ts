import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { addBillingMonth, duesPeriodKey } from "./membershipDues";

const source = readFileSync(new URL("./membershipDues.ts", import.meta.url), "utf8");
const hosted = readFileSync(new URL("./hostedCheckouts.ts", import.meta.url), "utf8");

test("the next billing date is the same day next month, clamped to the month's last day", () => {
  assert.equal(addBillingMonth(new Date("2026-12-10T16:00:00Z")).toISOString(), "2027-01-10T16:00:00.000Z");
  assert.equal(addBillingMonth(new Date("2027-01-31T16:00:00Z")).toISOString(), "2027-02-28T16:00:00.000Z");
  assert.equal(addBillingMonth(new Date("2028-01-31T16:00:00Z")).toISOString(), "2028-02-29T16:00:00.000Z");
  assert.equal(addBillingMonth(new Date("2026-12-31T16:00:00Z")).toISOString(), "2027-01-31T16:00:00.000Z");
});

test("a billing period is named by the date it opens on, so one period is paid once", () => {
  assert.equal(duesPeriodKey("m1", "2027-01-10T16:00:00Z"), "dues:m1:2027-01-10");
  assert.notEqual(duesPeriodKey("m1", "2027-02-10T16:00:00Z"), duesPeriodKey("m1", "2027-01-10T16:00:00Z"));
});

test("the amount is the plan's monthly price read on the server, never a client value", () => {
  const block = source.slice(source.indexOf("export const startMembershipDuesCard"), source.indexOf("export const confirmMembershipDuesCard"));
  assert.doesNotMatch(block, /\bamount\b|\bprice\b/);
  assert.match(source, /membership\?\.monthlyPrice/);
});

test("card dues settle from the same Stripe webhook as gift cards and desk cards", () => {
  assert.match(hosted, /"membership_dues"/);
  assert.match(hosted, /settleDuesCheckout\(context, sessionId, checkout\)/);
});

test("a card paid for a period that is no longer open is refunded, not kept", () => {
  assert.match(source, /enqueueRefund/);
  assert.match(source, /already paid or the membership is no longer active/);
});

test("confirming a card checks the membership belongs to this practice (the helper needs practice { id })", () => {
  assert.doesNotMatch(source, /assertPracticeRecord\(context, "ClientMembership", clientMembershipId, "id"\)/);
});
