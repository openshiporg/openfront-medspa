import { randomUUID } from "node:crypto";
import { graphql } from "@keystone-6/core";
import type { Context } from ".keystone/types";
import { permissions } from "./access";
import { aggregateIdempotencyKey } from "./aggregateIdempotencyKey";
import { assertActiveActor, assertPracticeRecord, evidenceHash, requireActorPractice, validIdempotencyKey } from "./workflowAuth";
import { trustedOrigin } from "./lib/trustedOrigin";
import { assertPaymentTransition, paymentRecordStatus, type PaymentLifecycleStatus } from "./payment-lifecycle";
import { createProviderCheckout, getProviderCheckoutStatus, paymentProviderFromRecord } from "./utils/paymentProviderAdapter";
import { cardPaymentFields, decideDepositSettlement, type DepositCheckoutFacts } from "./depositCheckoutCore";
import { onlineDepositProvider } from "./depositCheckout";
import { enqueueRefund, paymentLifecycleTransaction, processRefunds } from "./refunds";
import { serializableWorkflow } from "./mutations/serializableWorkflow";

/*
 * Membership dues. A member's monthly price is collected by the front desk, one billing period at a time:
 *  - cash: recorded at the desk (Payment + ledger entry + next billing date moves on, all in one transaction).
 *  - card: Stripe Checkout for exactly the plan's monthly price; the period is marked paid only when Stripe
 *    reports it paid (return page or webhook, both idempotent). A second card paid for a period that is
 *    already paid is refunded.
 * The ledger entry type `charge_settled` and `ClientMembership.nextBillingDate` already existed; nothing
 * charged them until now. No schema change.
 */

type Sudo = ReturnType<Context["sudo"]>;
type Result = { success: boolean; recordId: string | null; url: string | null; outcome: string | null; error: string | null };

const MEMBER_QUERY = "id status nextBillingDate practice { id } client { id name email } membership { id name monthlyPrice isActive } agreements(orderBy: { acceptedAt: desc }, take: 1) { id effectiveUntil }";

/** Same day next month; Jan 31 becomes Feb 28/29, never Mar 3. */
export function addBillingMonth(from: Date): Date {
  const next = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1, from.getUTCHours(), from.getUTCMinutes(), from.getUTCSeconds(), from.getUTCMilliseconds()));
  const lastDay = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
  next.setUTCDate(Math.min(from.getUTCDate(), lastDay));
  return next;
}

/** The billing period is named by the next billing date it opens on, so one period can be paid once. */
export function duesPeriodKey(membershipId: string, nextBillingDate: string | Date) {
  return `dues:${membershipId}:${new Date(nextBillingDate).toISOString().slice(0, 10)}`;
}

async function loadBillable(context: Context, clientMembershipId: string) {
  const actor = requireActorPractice(context, permissions.canManageFinance, "Finance access is required");
  await assertActiveActor(context);
  const row: any = await assertPracticeRecord(context, "ClientMembership", clientMembershipId, MEMBER_QUERY);
  if (row.status !== "active") throw new Error("Only an active membership can be billed");
  if (!row.agreements?.[0]) throw new Error("Record the membership terms before collecting dues");
  const price = Number(row.membership?.monthlyPrice || 0);
  if (!Number.isInteger(price) || price <= 0) throw new Error("This plan has no monthly price to collect");
  if (!row.nextBillingDate) throw new Error("This membership has no billing date");
  return { actor, row, price };
}

async function writeSettledPeriod(sudo: Sudo, row: any, price: number, agreementId: string, actorId: string | null, paymentId: string, reason: string, key: string) {
  const occurredAt = new Date().toISOString();
  const period = new Date(row.nextBillingDate);
  await sudo.query.MembershipLedgerEntry.createOne({
    data: {
      practice: { connect: { id: row.practice.id } }, clientMembership: { connect: { id: row.id } }, agreement: { connect: { id: agreementId } },
      ...(actorId ? { actor: { connect: { id: actorId } } } : {}),
      type: "charge_settled", amountMinor: price, benefitDelta: 0, reason, occurredAt, idempotencyKey: key,
      evidence: { paymentId, periodStart: period.toISOString(), periodEnd: addBillingMonth(period).toISOString() },
      evidenceHash: evidenceHash({ key, paymentId, price, periodStart: period.toISOString() }),
    },
    query: "id",
  });
  await sudo.query.ClientMembership.updateOne({ where: { id: row.id }, data: { nextBillingDate: addBillingMonth(period).toISOString() }, query: "id" });
}

// ---------------------------------------------------------------- cash at the desk

export async function collectDuesCash(context: Context, args: { clientMembershipId: string; idempotencyKey: string }): Promise<Result> {
  const none = { success: false, recordId: null, url: null, outcome: null };
  if (!validIdempotencyKey(args.idempotencyKey)) return { ...none, error: "Request key is invalid" };
  try {
    const { actor, row, price } = await loadBillable(context, args.clientMembershipId);
    const scoped = aggregateIdempotencyKey(actor.practiceId, `membership-dues-cash:${args.idempotencyKey}`);
    return await serializableWorkflow(context, "medspa-membership-dues", [`membership:${row.id}`, `idempotency:${scoped}`], async (tx) => {
      const sudo = tx.sudo();
      const replay = (await sudo.query.Payment.findMany({ where: { idempotencyKey: { equals: `${scoped}:payment` } }, take: 1, query: "id" }))[0];
      if (replay) return { success: true, recordId: replay.id, url: null, outcome: "completed", error: null };
      const current: any = await sudo.query.ClientMembership.findOne({ where: { id: row.id }, query: MEMBER_QUERY });
      if (current.status !== "active" || !current.nextBillingDate) throw new Error("Only an active membership can be billed");
      const now = new Date().toISOString();
      const payment: any = await sudo.query.Payment.createOne({
        data: {
          practice: { connect: { id: actor.practiceId } }, idempotencyKey: `${scoped}:payment`,
          subtotal: price, tax: 0, tip: 0, discount: 0, totalAmount: price, paymentMethod: "cash", status: "completed",
          processedBy: { connect: { id: actor.actorId } }, processedAt: now, receiptEmail: current.client?.email || "",
          notes: `Membership dues: ${current.membership?.name || "Membership"}`,
        },
        query: "id",
      });
      await writeSettledPeriod(sudo, current, price, current.agreements[0].id, actor.actorId, payment.id, "Monthly dues taken in cash", `${duesPeriodKey(current.id, current.nextBillingDate)}:cash:${payment.id}`);
      return { success: true, recordId: payment.id, url: null, outcome: "completed", error: null };
    });
  } catch (error) { return { ...none, error: error instanceof Error ? error.message : "Dues could not be recorded" }; }
}

// ---------------------------------------------------------------- card on Stripe Checkout

export async function startDuesCardCheckout(context: Context, args: { clientMembershipId: string }): Promise<Result> {
  const none = { success: false, recordId: null, url: null, outcome: null };
  try {
    const { actor, row, price } = await loadBillable(context, args.clientMembershipId);
    const sudo = context.sudo();
    const provider = await onlineDepositProvider(sudo, actor.practiceId);
    if (!provider) throw new Error("Card payments need Stripe connected under Payments");
    const periodKey = duesPeriodKey(row.id, row.nextBillingDate);
    const open = (await sudo.query.PaymentSession.findMany({ where: { status: { in: ["pending", "requires_action"] }, practice: { id: { equals: actor.practiceId } }, idempotencyKey: { contains: `:${periodKey}:` } }, orderBy: { createdAt: "desc" }, take: 5, query: "id amount data" }) as any[])
      .find((session) => session.amount === price && session.data?.checkoutUrl && Date.parse(session.data?.checkoutExpiresAt || "") > Date.now() + 5 * 60_000);
    if (open) return { success: true, recordId: open.id, url: open.data.checkoutUrl, outcome: null, error: null };

    const key = `${actor.practiceId}:${periodKey}:${randomUUID()}`;
    const back = `${trustedOrigin()}/dashboard/platform/benefits?tab=memberships`;
    const checkout = await createProviderCheckout({
      provider: paymentProviderFromRecord(provider as { code: string; adapter: string; config?: unknown }),
      amount: price, currency: "usd", idempotencyKey: key, description: `${row.membership?.name || "Membership"} monthly dues`,
      successUrl: `${back}&dues=return&member=${encodeURIComponent(row.id)}`, cancelUrl: `${back}&dues=cancelled`,
      customerEmail: row.client?.email || undefined,
      metadata: { purpose: "membership_dues", clientMembershipId: row.id, practiceId: actor.practiceId },
    });
    const sessionId = await paymentLifecycleTransaction(context, `membership:${row.id}`, async (tx) => {
      const session: any = await tx.query.PaymentSession.createOne({
        data: {
          practice: { connect: { id: actor.practiceId } }, provider: { connect: { id: provider.id } }, idempotencyKey: key,
          amount: price, currency: "usd", status: "pending", providerReference: checkout.providerReference,
          data: { purpose: "membership_dues", clientMembershipId: row.id, periodStart: new Date(row.nextBillingDate).toISOString(), actorId: actor.actorId, checkoutUrl: checkout.url, checkoutExpiresAt: checkout.expiresAt, checkoutSessionId: checkout.providerReference },
        },
        query: "id",
      });
      const payment: any = await tx.query.Payment.createOne({
        data: {
          idempotencyKey: `${key}:payment`, practice: { connect: { id: actor.practiceId } }, session: { connect: { id: session.id } },
          subtotal: price, tax: 0, tip: 0, discount: 0, totalAmount: price, paymentMethod: "credit_card", status: "pending",
          receiptEmail: row.client?.email || "", notes: `Membership dues: ${row.membership?.name || "Membership"}`,
        },
        query: "id",
      });
      await tx.query.PaymentSession.updateOne({ where: { id: session.id }, data: { payment: { connect: { id: payment.id } } }, query: "id" });
      return session.id as string;
    });
    return { success: true, recordId: sessionId, url: checkout.url, outcome: null, error: null };
  } catch (error) { return { ...none, error: duesMessage(error, "The card payment page could not be opened") }; }
}

const duesMessage = (error: unknown, fallback: string) => {
  const text = error instanceof Error ? error.message : "";
  if (!text || /prisma|database|ECONN|stripe/i.test(text)) { console.error(fallback, error); return fallback; }
  return text.slice(0, 300);
};

export type DuesSettleOutcome = "completed" | "expired" | "review" | "refund_queued" | "none";

/** Applies a Checkout fact to a dues session. Paid marks the period; a period already paid is refunded. */
export async function settleDuesCheckout(context: Context, sessionId: string, facts: DepositCheckoutFacts): Promise<{ outcome: DuesSettleOutcome; refundAttemptId: string | null }> {
  const sudo = context.sudo();
  const session: any = await sudo.query.PaymentSession.findOne({ where: { id: sessionId }, query: "id status amount currency providerReference data practice { id } payment { id }" });
  const data = session?.data && typeof session.data === "object" ? session.data as Record<string, any> : {};
  if (!session || data.purpose !== "membership_dues" || !session.practice?.id || !session.payment?.id) return { outcome: "none", refundAttemptId: null };
  const decision = decideDepositSettlement({ status: session.status, amount: session.amount, currency: session.currency, providerReference: data.checkoutSessionId || session.providerReference }, facts);
  if (decision.action === "none") return { outcome: "none", refundAttemptId: null };
  if (decision.action === "review") {
    await sudo.query.PaymentSession.updateOne({ where: { id: session.id }, data: { data: { ...data, needsReview: true, reviewReason: decision.reason } }, query: "id" });
    return { outcome: "review", refundAttemptId: null };
  }
  const refundAttemptId = await paymentLifecycleTransaction(context, `session:${session.id}`, async (tx) => {
    const current: any = await tx.query.PaymentSession.findOne({ where: { id: session.id }, query: "status data" });
    if (!["pending", "requires_action"].includes(current?.status)) return "settled-already" as const;
    const now = new Date().toISOString();
    if (decision.action === "expire") {
      await tx.query.PaymentSession.updateOne({ where: { id: session.id }, data: { status: "cancelled", failedAt: now }, query: "id" });
      await tx.query.Payment.updateOne({ where: { id: session.payment.id }, data: { status: paymentRecordStatus("cancelled") }, query: "id" });
      return "expired" as const;
    }
    assertPaymentTransition(current.status as PaymentLifecycleStatus, "completed");
    await tx.query.PaymentSession.updateOne({ where: { id: session.id }, data: { status: "completed", completedAt: now, providerReference: decision.paymentIntentId, data: { ...data, paymentIntentId: decision.paymentIntentId, checkoutUrl: null } }, query: "id" });
    await tx.query.Payment.updateOne({ where: { id: session.payment.id }, data: { status: "completed", processedAt: now, stripePaymentIntentId: decision.paymentIntentId, ...cardPaymentFields(facts.card) }, query: "id" });
    const membership: any = await tx.query.ClientMembership.findOne({ where: { id: data.clientMembershipId }, query: MEMBER_QUERY });
    const periodStart = data.periodStart as string | undefined;
    const stillThisPeriod = membership && membership.status === "active" && membership.nextBillingDate && periodStart && new Date(membership.nextBillingDate).toISOString() === periodStart && membership.agreements?.[0];
    if (!stillThisPeriod) {
      const queued = await enqueueRefund(tx, {
        practiceId: session.practice.id, paymentId: session.payment.id, sessionId: session.id, amountMinor: session.amount, currencyCode: session.currency,
        reason: "Membership dues paid but the period was already paid or the membership is no longer active", idempotencyKey: `${session.practice.id}:dues-unapplied:${session.id}`,
        providerReference: decision.paymentIntentId, actorId: null,
      });
      return queued.attemptId ? { refund: queued.attemptId } : "completed" as const;
    }
    await writeSettledPeriod(tx, membership, session.amount, membership.agreements[0].id, data.actorId || null, session.payment.id, "Monthly dues paid by card", `${duesPeriodKey(membership.id, membership.nextBillingDate)}:card:${session.id}`);
    return "completed" as const;
  });
  if (typeof refundAttemptId === "object" && refundAttemptId) return { outcome: "refund_queued", refundAttemptId: refundAttemptId.refund };
  if (refundAttemptId === "expired") return { outcome: "expired", refundAttemptId: null };
  if (refundAttemptId === "settled-already") return { outcome: "none", refundAttemptId: null };
  return { outcome: "completed", refundAttemptId: null };
}

/** The desk comes back from Stripe (or presses Check): read each open dues session of this membership from Stripe. */
export async function confirmDuesCheckout(context: Context, clientMembershipId: string): Promise<Result> {
  try {
    requireActorPractice(context, permissions.canManageFinance, "Finance access is required");
    await assertPracticeRecord(context, "ClientMembership", clientMembershipId, "id");
    const sessions = (await context.sudo().query.PaymentSession.findMany({
      where: { status: { in: ["pending", "requires_action"] }, idempotencyKey: { contains: `:dues:${clientMembershipId}:` } }, orderBy: { createdAt: "desc" }, take: 10,
      query: "id providerReference data provider { id code adapter config }",
    })) as any[];
    let outcome: DuesSettleOutcome = "none";
    for (const session of sessions) {
      if (session.data?.purpose !== "membership_dues" || !session.provider) continue;
      const facts = await getProviderCheckoutStatus({ provider: paymentProviderFromRecord(session.provider), providerReference: session.data?.checkoutSessionId || session.providerReference });
      const settled = await settleDuesCheckout(context, session.id, facts);
      if (settled.refundAttemptId) await processRefunds(context, [settled.refundAttemptId]).catch(() => undefined);
      if (settled.outcome !== "none" && outcome !== "completed") outcome = settled.outcome;
    }
    return { success: true, recordId: clientMembershipId, url: null, outcome, error: null };
  } catch (error) { return { success: false, recordId: null, url: null, outcome: null, error: duesMessage(error, "The card payment could not be checked") }; }
}

// ---------------------------------------------------------------- GraphQL

const DuesResult = graphql.object<Result>()({
  name: "MembershipDuesResult",
  fields: {
    success: graphql.field({ type: graphql.nonNull(graphql.Boolean) }), recordId: graphql.field({ type: graphql.ID }),
    url: graphql.field({ type: graphql.String }), outcome: graphql.field({ type: graphql.String }), error: graphql.field({ type: graphql.String }),
  },
});

export const collectMembershipDuesCash = graphql.field({
  type: graphql.nonNull(DuesResult),
  args: { clientMembershipId: graphql.arg({ type: graphql.nonNull(graphql.ID) }), idempotencyKey: graphql.arg({ type: graphql.nonNull(graphql.String) }) },
  resolve(_source, args, context: Context) { return collectDuesCash(context, args); },
});

export const startMembershipDuesCard = graphql.field({
  type: graphql.nonNull(DuesResult),
  args: { clientMembershipId: graphql.arg({ type: graphql.nonNull(graphql.ID) }) },
  resolve(_source, args, context: Context) { return startDuesCardCheckout(context, args); },
});

export const confirmMembershipDuesCard = graphql.field({
  type: graphql.nonNull(DuesResult),
  args: { clientMembershipId: graphql.arg({ type: graphql.nonNull(graphql.ID) }) },
  resolve(_source, args, context: Context) { return confirmDuesCheckout(context, args.clientMembershipId); },
});
