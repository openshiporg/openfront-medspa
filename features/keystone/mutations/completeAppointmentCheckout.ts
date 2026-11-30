import { randomUUID } from "node:crypto";
import { graphql } from "@keystone-6/core";
import type { Context } from ".keystone/types";
import { permissions } from "../access";
import { aggregateIdempotencyKey } from "../aggregateIdempotencyKey";
import { confirmProviderPayment, createProviderPaymentSession, paymentProviderFromRecord } from "../utils/paymentProviderAdapter";
import { serializableWorkflow } from "./serializableWorkflow";
import { recordInventoryMovement } from "./inventoryWorkflows";
import { getRuntimeLocation } from "../scheduling/availability";
import { assertPracticeRecord, evidenceHash, requireActorPractice } from "../workflowAuth";

import { configuredTaxRate, parseRetail, type RetailInput } from "../checkoutInput";
import { commissionMinor } from "../commissionAmount";
import { amountDueAfterDeposit, netDepositMinor } from "../depositCheckoutCore";
import { GIFT_CARD_REFUSALS, giftCardTender, normalizeGiftCardCode } from "../giftCardTender";
import { findGiftCardForCheckout, redeemGiftCardAtCheckout, type CheckoutGiftCard } from "../giftCardRedemption";

type CheckoutResult = { success: boolean; transactionId: string | null; paymentId: string | null; error: string | null };

export type CheckoutArgs = {
  appointmentId: string; paymentMethod: string; tipAmount: number; discountAmount: number; discountReason?: string | null;
  retailItems?: unknown; clientPackageId?: string | null; clientMembershipId?: string | null; idempotencyKey: string;
  /** A gift card pays first, up to its balance; the rest is taken by the chosen method. */
  giftCardCode?: string | null;
};
export type CheckoutActor = { actorId: string; practiceId: string; canManagePractice: boolean };
/**
 * cash: operator-recorded tender through the manual provider.
 * quote: compute what is due and stop before any sale write (the card flow charges exactly this).
 * card: settle a paid Stripe Checkout; the amount Stripe collected must equal the recomputed total.
 */
export type CheckoutMode = { kind: "cash" } | { kind: "quote" } | { kind: "card"; sessionId: string; paymentIntentId: string };
/** `total` is what is still to collect by cash or card, after any deposit and gift card. */
export class CheckoutQuote extends Error {
  constructor(readonly total: number, readonly description: string, readonly email: string | null, readonly giftCard: { last4: string; applied: number; balanceAfter: number } | null = null) { super("checkout-quote"); }
}

export async function completeAppointmentCheckoutTransaction(context: Context, args: CheckoutArgs): Promise<CheckoutResult> {
  let actor: CheckoutActor;
  try {
    actor = { ...requireActorPractice(context, permissions.canManageFinance, "Authorized finance access is required"), canManagePractice: permissions.canManagePractice({ session: context.session as any }) };
    await assertPracticeRecord(context, "Appointment", args.appointmentId);
  } catch (error) {
    return { success: false, transactionId: null, paymentId: null, error: error instanceof Error ? error.message : "Appointment not found" };
  }
  if (args.paymentMethod !== "cash") return { success: false, transactionId: null, paymentId: null, error: "Card payments are taken with Charge card" };
  if (args.giftCardCode?.trim() && !normalizeGiftCardCode(args.giftCardCode)) return { success: false, transactionId: null, paymentId: null, error: GIFT_CARD_REFUSALS.unknown };
  return runControlledCheckout(context, actor, args, { kind: "cash" });
}

export async function runControlledCheckout(context: Context, actor: CheckoutActor, args: CheckoutArgs, mode: CheckoutMode): Promise<CheckoutResult> {
  if (!args.idempotencyKey?.trim() || args.idempotencyKey.length < 12) {
    return { success: false, transactionId: null, paymentId: null, error: "A valid idempotency key is required" };
  }
  let retail: RetailInput[];
  try {
    retail = parseRetail(args.retailItems);
    if (mode.kind === "cash" && args.paymentMethod !== "cash") throw new Error("Cash checkout records cash only");
    if (args.discountAmount > 0 && (!actor.canManagePractice || !args.discountReason?.trim() || args.discountReason.length > 1_000)) throw new Error("Discretionary discounts require current practice-manager authority and a reason");
    if (!Number.isInteger(args.tipAmount) || !Number.isInteger(args.discountAmount)
      || args.tipAmount < 0 || args.discountAmount < 0 || args.tipAmount > 10_000_000 || args.discountAmount > 10_000_000) {
      throw new Error("Checkout amounts must be nonnegative integer cents");
    }
  } catch (error) {
    return { success: false, transactionId: null, paymentId: null, error: error instanceof Error ? error.message : "Invalid checkout input" };
  }

  const scopedCheckoutKey = aggregateIdempotencyKey(actor.practiceId, `checkout:${evidenceHash(args.idempotencyKey)}`);
  const tender = mode.kind === "cash" ? "cash" : "credit_card";
  const giftCardCode = normalizeGiftCardCode(args.giftCardCode);
  const checkoutRequestHash = evidenceHash({ practiceId: actor.practiceId, appointmentId: args.appointmentId, paymentMethod: tender, tipAmount: args.tipAmount, discountAmount: args.discountAmount, discountReason: args.discountReason?.trim() || null, retail, clientPackageId: args.clientPackageId || null, clientMembershipId: args.clientMembershipId || null, ...(giftCardCode ? { giftCardCode } : {}) });
  try {
    return await serializableWorkflow(context, "medspa-domain-resource", [
      `appointment:${args.appointmentId}`,
      scopedCheckoutKey,
      ...(giftCardCode ? [`gift-card:${giftCardCode}`] : []),
      ...(args.clientPackageId ? [`package:${args.clientPackageId}`] : []),
      ...(args.clientMembershipId ? [`membership:${args.clientMembershipId}`] : []),
      ...retail.map((item) => `product:${item.productId}`),
    ], async (transactionContext) => {
      const sudo = transactionContext.sudo();
      const existing = (await sudo.query.PaymentSession.findMany({
        where: { practice: { id: { equals: actor.practiceId } }, idempotencyKey: { equals: scopedCheckoutKey } }, take: 1,
        query: "id data payment { id appointment { id transaction { id } } }",
      }))[0];
      if (existing?.payment?.id) {
        if (existing.payment.appointment?.id !== args.appointmentId || existing.data?.checkoutRequestHash !== checkoutRequestHash) throw new Error("Idempotency key was already used for another checkout request");
        return { success: true, transactionId: existing.payment.appointment?.transaction?.id || null, paymentId: existing.payment.id, error: null };
      }

      const appointment = await sudo.query.Appointment.findOne({
        where: { id: args.appointmentId },
        query: `
          id status depositAmount depositPaid payment { id } transaction { id } practice { id taxRate } location { id name isActive }
          paymentSessions(where: { status: { in: [completed, partially_refunded] } }, take: 50) { id status amount data payment { id refundedAmount refunds(where: { status: { equals: pending } }, take: 1) { id } } }
          client { id lifetimeValue totalVisits user { id email } }
          provider { id baseCommissionRate user { id } }
          consultation { id status staffDecisionRecorded service { id } }
          treatmentSessions { id status staffAuthorizationConfirmed service { id } order { id } consent { id } administrations { id status evidenceHash lotsCount service { id } treatmentSession { id } consent { id } order { id } } }
          lineItems {
            id serviceTitle serviceImagePath price quantity duration metadata
            service { id }
            staff { id baseCommissionRate }
          }
        `,
      });
      if (!appointment) throw new Error("Appointment not found");
      const checkoutLocationId = appointment.location?.id && appointment.location.isActive !== false
        ? appointment.location.id
        : (await getRuntimeLocation(sudo)).locationId;
      if (!appointment.location?.id && checkoutLocationId) {
        await sudo.query.Appointment.updateOne({ where: { id: appointment.id }, data: { location: { connect: { id: checkoutLocationId } } }, query: "id" });
      }
      if (!checkoutLocationId) throw new Error("Appointment location is unavailable");
      if (!['confirmed', 'in_progress'].includes(appointment.status || '')) throw new Error("Appointment is not eligible for checkout");
      if (appointment.payment?.id || appointment.transaction?.id) throw new Error("Appointment is already checked out");
      if (!appointment.lineItems.length) throw new Error("Appointment has no payable line items");

      const requirementsByLine = appointment.lineItems.map((line: any) => {
        const requirements = line.metadata?.requirements;
        if (!requirements || requirements.snapshotVersion !== 1 || !requirements.serviceId || requirements.serviceId !== line.service?.id) {
          throw new Error("Immutable service requirement snapshot is missing or inconsistent; checkout is blocked");
        }
        return { line, requirements };
      });
      const restrictedLines = requirementsByLine.filter(({ requirements }: any) => requirements.staffAuthorizationRequired === true || requirements.requiresConsultation === true || requirements.requiresIntakeReview === true || requirements.requiresLotTraceability === true);
      if (restrictedLines.length) {
        if (appointment.consultation?.status !== "completed" || appointment.consultation.staffDecisionRecorded !== true) throw new Error("Clinical services require a completed authorized consultation before checkout");
        for (const { line, requirements } of restrictedLines as any[]) {
          const serviceId = requirements.serviceId;
          if (appointment.consultation.service?.id !== serviceId) throw new Error("Each restricted service requires matching consultation evidence");
          const completedAuthorizedSessions = appointment.treatmentSessions?.filter((session: any) => session.service?.id === serviceId && session.status === "completed" && session.staffAuthorizationConfirmed === true && session.administrations?.some((administration: any) => administration.service?.id === serviceId && administration.status === "completed" && administration.evidenceHash && administration.treatmentSession?.id === session.id && administration.order?.id === session.order?.id && administration.consent?.id === session.consent?.id)) || [];
          if (completedAuthorizedSessions.length < Number(line.quantity || 1)) throw new Error("Each restricted service requires matching completed treatment evidence before checkout");
        }
      }

      const products = retail.length ? await sudo.query.Product.findMany({
        where: { practice: { id: { equals: actor.practiceId } }, id: { in: retail.map((item) => item.productId) }, isActive: { equals: true }, kind: { in: ["retail", "both"] }, price: { gt: 0 } },
        query: "id name sku price quantity trackLots image { imagePath image { url } }",
      }) : [];
      const retailLines = retail.map((requested) => {
        const product = products.find((item: any) => item.id === requested.productId);
        if (!product || (product.quantity || 0) < requested.quantity) throw new Error("Retail product is unavailable");
        return { ...requested, product, unitPrice: product.price || 0 };
      });

      const lineAmounts = new Map<string, number>(appointment.lineItems.map((item: any) => [item.id, Math.max(0, Number(item.price || 0) * Number(item.quantity || 1))]));
      const serviceSubtotal = [...lineAmounts.values()].reduce((sum, amount) => sum + amount, 0);
      const retailSubtotal = retailLines.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
      const membershipDiscountByLine = new Map<string, number>();
      let membershipDiscount = 0;
      if (args.clientMembershipId && appointment.client?.user?.id) {
        const membership = (await sudo.query.ClientMembership.findMany({
          where: { id: { equals: args.clientMembershipId }, practice: { id: { equals: actor.practiceId } } }, take: 1,
          query: "id status pausedUntil client { id } agreements(orderBy: { acceptedAt: desc }, take: 1) { id effectiveUntil termsHash evidenceHash benefitSnapshot membership { id discountPercent includedServices { id } } }",
        }))[0];
        const paused = membership?.pausedUntil && new Date(membership.pausedUntil).getTime() > Date.now();
        if (!membership || membership.status !== "active" || paused || membership.client?.id !== appointment.client.user.id) throw new Error("Membership is not available for this client");
        const agreement = membership.agreements?.[0];
        if (!agreement || !agreement.evidenceHash || !agreement.termsHash || (agreement.effectiveUntil && new Date(agreement.effectiveUntil) <= new Date())) throw new Error("Membership agreement is not effective");
        const benefits = agreement.benefitSnapshot && typeof agreement.benefitSnapshot === "object" ? agreement.benefitSnapshot as Record<string, any> : {};
        // Agreement snapshots are bounded by the merchant-published plan so stored terms never grant more than the offer.
        const publishedServiceIds = new Set<string>((agreement.membership?.includedServices || []).map((service: { id: string }) => service.id));
        const includedServiceIds = Array.isArray(benefits.includedServiceIds) ? benefits.includedServiceIds.filter((id: unknown): id is string => typeof id === "string" && publishedServiceIds.has(id)) : [];
        const discountPercent = Math.min(Number(benefits.discountPercent), Number(agreement.membership?.discountPercent ?? 0));
        if (!includedServiceIds.length || !Number.isFinite(discountPercent) || discountPercent <= 0 || discountPercent > 100) throw new Error("Immutable membership benefit evidence is unavailable");
        const included = new Set(includedServiceIds);
        const eligibleLines = appointment.lineItems.filter((line: any) => included.has(line.service?.id));
        if (!eligibleLines.length) throw new Error("Membership does not cover any service line in this appointment");
        for (const line of eligibleLines) {
          const amount = lineAmounts.get(line.id) || 0;
          const lineDiscount = Math.min(amount, Math.round(amount * discountPercent / 100));
          membershipDiscountByLine.set(line.id, lineDiscount);
          membershipDiscount += lineDiscount;
        }
      }
      let packageCredit = 0;
      let packageServiceLine: any = null;
      let clientPackage: any = null;
      const packageDiscountByLine = new Map<string, number>();
      if (args.clientPackageId && appointment.client?.user?.id) {
        clientPackage = (await sudo.query.ClientPackage.findMany({
          where: { id: { equals: args.clientPackageId }, practice: { id: { equals: actor.practiceId } } }, take: 1,
          query: "id status expiresAt totalValue usedValue metadata client { id }",
        }))[0];
        if (!clientPackage || clientPackage.status !== "active" || clientPackage.client?.id !== appointment.client.user.id
          || (clientPackage.expiresAt && new Date(clientPackage.expiresAt) <= new Date())) throw new Error("Package is unavailable, expired, or assigned to another client");
        const entitlement = clientPackage.metadata?.entitlementSnapshot;
        const packageServiceIds = Array.isArray(entitlement?.serviceIds) ? entitlement.serviceIds.filter((id: unknown): id is string => typeof id === "string") : [];
        if (entitlement?.snapshotVersion !== 1 || !packageServiceIds.length) throw new Error("Immutable package entitlement snapshot is unavailable");
        const included = new Set(packageServiceIds);
        packageServiceLine = appointment.lineItems.find((line: any) => included.has(line.service?.id)) || null;
        if (!packageServiceLine) throw new Error("Package does not cover any service line in this appointment");
        const remaining = Math.max(0, Number(clientPackage.totalValue || 0) - Number(clientPackage.usedValue || 0));
        const eligibleLineRemainder = Math.max(0, (lineAmounts.get(packageServiceLine.id) || 0) - (membershipDiscountByLine.get(packageServiceLine.id) || 0));
        packageCredit = Math.min(remaining, eligibleLineRemainder);
        packageDiscountByLine.set(packageServiceLine.id, packageCredit);
      }
      const manualDiscount = Math.max(0, args.discountAmount || 0);
      const lineDiscounts = new Map<string, number>();
      const lineDiscountComponents = new Map<string, { manual: number; membership: number; package: number }>();
      let remainingManualDiscount = manualDiscount;
      for (const line of appointment.lineItems) {
        const amount = lineAmounts.get(line.id) || 0;
        const membership = membershipDiscountByLine.get(line.id) || 0;
        const packageAmount = packageDiscountByLine.get(line.id) || 0;
        const manual = Math.min(Math.max(0, amount - membership - packageAmount), remainingManualDiscount);
        remainingManualDiscount -= manual;
        lineDiscounts.set(line.id, manual + membership + packageAmount);
        lineDiscountComponents.set(line.id, { manual, membership, package: packageAmount });
      }
      if (remainingManualDiscount > 0) throw new Error("Discounts and benefits cannot exceed eligible service-line value");
      const discount = manualDiscount + membershipDiscount + packageCredit;
      const subtotal = serviceSubtotal + retailSubtotal;
      const taxable = Math.max(0, subtotal - discount);
      if (discount > serviceSubtotal) throw new Error("Discounts and benefits cannot exceed the service subtotal");
      const tax = Math.round(taxable * configuredTaxRate(process.env.TAX_RATE, appointment.practice?.taxRate));
      const tip = Math.max(0, args.tipAmount || 0);
      // A held online deposit is credited against what is due. Only deposits not yet applied count, and they are
      // marked applied below in this same transaction so they can be neither credited nor refunded a second time.
      const heldDeposits = ((appointment.paymentSessions || []) as any[]).filter(session => {
        const data = session.data && typeof session.data === "object" ? session.data : {};
        return data.purpose === "appointment_deposit" && !data.appliedToCheckout;
      });
      if (heldDeposits.some(session => session.payment?.refunds?.length)) throw new Error("A deposit refund for this visit is still processing. Check out once it finishes");
      const depositCredit = netDepositMinor(heldDeposits.map(session => ({ amount: session.amount, status: session.status, purpose: "appointment_deposit", refundedAmount: session.payment?.refundedAmount })));
      if (appointment.depositPaid && depositCredit === 0 && !heldDeposits.length && Number(appointment.depositAmount || 0) > 0) {
        throw new Error("The recorded deposit has no settled payment to credit. Reconcile it from Payments first");
      }
      const dueBeforeGiftCard = amountDueAfterDeposit(taxable + tax + tip, depositCredit);
      // A gift card is a way to pay, not a discount: tax, tip and commission are unchanged, the card pays first
      // and `total` is what is left to collect by cash or card.
      let giftCard: CheckoutGiftCard | null = null;
      if (args.giftCardCode?.trim()) {
        if (!giftCardCode) throw new Error(GIFT_CARD_REFUSALS.unknown);
        giftCard = await findGiftCardForCheckout(sudo, actor.practiceId, giftCardCode);
      }
      const giftCardApplied = giftCard ? giftCardTender(giftCard.balance, dueBeforeGiftCard).applied : 0;
      const total = dueBeforeGiftCard - giftCardApplied;
      if (mode.kind === "quote") {
        const description = appointment.lineItems.map((line: any) => line.serviceTitle).filter(Boolean).join(", ") || "Appointment";
        throw new CheckoutQuote(total, description, appointment.client?.user?.email || null, giftCard ? { last4: giftCard.last4, applied: giftCardApplied, balanceAfter: giftCard.balance - giftCardApplied } : null);
      }
      const giftCardFacts: Record<string, string | number> = giftCard && giftCardApplied > 0 ? { giftCardId: giftCard.id, giftCardLast4: giftCard.last4, giftCardApplied, giftCardRestored: 0 } : {};
      const now = new Date().toISOString();

      const transaction = await sudo.query.MedSpaTransaction.createOne({
        data: {
          idempotencyKey: aggregateIdempotencyKey(scopedCheckoutKey, "transaction"),
          practice: { connect: { id: actor.practiceId } }, type: "appointment", location: { connect: { id: checkoutLocationId } },
          client: appointment.client?.id ? { connect: { id: appointment.client.id } } : undefined,
          appointment: { connect: { id: appointment.id } }, staff: appointment.provider?.id ? { connect: { id: appointment.provider.id } } : undefined,
          tip, paymentMethod: giftCardApplied > 0 ? (total > 0 || packageCredit ? "split" : "gift_card") : packageCredit ? "split" : mode.kind === "card" ? "card" : "cash",
          paymentStatus: "paid", status: "completed", completedAt: now,
          metadata: { source: "controlled_checkout", tender, serviceSubtotal, retailSubtotal, discount, discountReason: args.discountReason?.trim() || null, membershipDiscount, packageCredit, discountAllocations: appointment.lineItems.map((line: any) => ({ lineItemId: line.id, serviceId: line.service?.id || null, ...(lineDiscountComponents.get(line.id) || { manual: 0, membership: 0, package: 0 }) })), tax, depositCredit, giftCardApplied, total },
        }, query: "id",
      });

      for (const item of appointment.lineItems) {
        await sudo.query.MedSpaTransactionLineItem.createOne({
          data: {
            practice: { connect: { id: actor.practiceId } }, transaction: { connect: { id: transaction.id } }, itemType: "service",
            service: item.service?.id ? { connect: { id: item.service.id } } : undefined,
            staff: item.staff?.id ? { connect: { id: item.staff.id } } : appointment.provider?.id ? { connect: { id: appointment.provider.id } } : undefined,
            quantity: item.quantity || 1, unitPrice: item.price || 0,
            discount: lineDiscounts.get(item.id) || 0,
            commissionRate: item.staff?.baseCommissionRate ?? appointment.provider?.baseCommissionRate ?? 0,
            metadata: { snapshotType: "settled_service", title: item.serviceTitle, imagePath: item.serviceImagePath, duration: item.duration, discountComponents: lineDiscountComponents.get(item.id) || { manual: 0, membership: 0, package: 0 } },
          }, query: "id",
        });
      }
      for (const item of retailLines) {
        const imagePath = item.product.image?.image?.url || item.product.image?.imagePath || "";
        const transactionLine = await sudo.query.MedSpaTransactionLineItem.createOne({
          data: {
            practice: { connect: { id: actor.practiceId } }, transaction: { connect: { id: transaction.id } }, itemType: "product",
            product: { connect: { id: item.product.id } }, staff: appointment.provider?.id ? { connect: { id: appointment.provider.id } } : undefined,
            quantity: item.quantity, unitPrice: item.unitPrice, discount: 0, commissionRate: 0,
            metadata: { snapshotType: "settled_product", title: item.product.name, sku: item.product.sku, imagePath },
          }, query: "id",
        });
        if (item.product.trackLots) {
          const lots = await sudo.query.InventoryLot.findMany({ where: { practice: { id: { equals: actor.practiceId } }, location: { id: { equals: checkoutLocationId } }, product: { id: { equals: item.product.id } }, status: { equals: "available" }, expiresAt: { gt: now }, remainingQuantity: { gt: 0 } }, take: 100, orderBy: { expiresAt: "asc" }, query: "id lotNumber remainingQuantity expiresAt" });
          let required = item.quantity;
          for (const lot of lots) {
            if (required <= 0) break;
            const used = Math.min(required, Number(lot.remainingQuantity || 0)); if (used <= 0) continue;
            const after = Number(lot.remainingQuantity) - used;
            await sudo.query.InventoryLot.updateOne({ where: { id: lot.id }, data: { remainingQuantity: after, status: after === 0 ? "depleted" : "available" }, query: "id" });
            await sudo.query.StockMovement.createOne({ data: { practice: { connect: { id: actor.practiceId } }, location: { connect: { id: checkoutLocationId } }, lot: { connect: { id: lot.id } }, product: { connect: { id: item.product.id } }, type: "retail_sale", delta: -used, balanceBefore: lot.remainingQuantity, balanceAfter: after, idempotencyKey: `${scopedCheckoutKey}:retail-lot:${item.product.id}:${lot.id}`, reason: `Retail sale ${transaction.id}`, actor: { connect: { id: actor.actorId } }, transactionLine: { connect: { id: transactionLine.id } }, metadata: { appointmentId: appointment.id, lotNumber: lot.lotNumber, expiration: lot.expiresAt } }, query: "id" });
            required -= used;
          }
          if (required > 0) throw new Error("Released unexpired retail lot inventory is insufficient");
        }
        const movement = await recordInventoryMovement(transactionContext, {
          productId: item.product.id,
          locationId: checkoutLocationId,
          practiceId: actor.practiceId,
          appointmentId: appointment.id,
          type: "sale",
          delta: -item.quantity,
          reason: `Retail sale at appointment checkout ${appointment.id}`,
          idempotencyKey: `${scopedCheckoutKey}:inventory:${item.product.id}`,
          metadata: { source: "controlled_checkout", transactionId: transaction.id, lotTracked: item.product.trackLots === true },
        });
        if (!movement.success) throw new Error(movement.error || "Inventory movement failed");
      }

      let payment: { id: string };
      if (mode.kind === "card") {
        // The card was charged on Stripe Checkout before this transaction; it must match what is due now.
        const card: any = await sudo.query.PaymentSession.findOne({ where: { id: mode.sessionId }, query: "id status amount data practice { id } appointment { id } payment { id }" });
        const cardData = card?.data && typeof card.data === "object" ? card.data : {};
        if (!card || cardData.purpose !== "checkout_card" || card.practice?.id !== actor.practiceId || card.appointment?.id !== appointment.id) throw new Error("Card payment session not found");
        if (!card.payment?.id || !["pending", "requires_action"].includes(card.status)) throw new Error("Card payment was already settled");
        if (Number(card.amount) !== total) throw new CardAmountMismatch(Number(card.amount), total);
        payment = await sudo.query.Payment.updateOne({
          where: { id: card.payment.id },
          data: {
            appointment: { connect: { id: appointment.id } }, subtotal, tax, tip, discount, totalAmount: total,
            status: "completed", processedAt: now, stripePaymentIntentId: mode.paymentIntentId,
            processedBy: { connect: { id: actor.actorId } }, receiptEmail: appointment.client?.user?.email || "", notes: "Card payment taken at checkout (Stripe)",
          },
          query: "id",
        }) as { id: string };
        await sudo.query.PaymentSession.updateOne({ where: { id: card.id }, data: { status: "completed", completedAt: now, providerReference: mode.paymentIntentId, data: { ...cardData, ...giftCardFacts, checkoutRequestHash, paymentIntentId: mode.paymentIntentId, checkoutUrl: null, settledAt: now, transactionId: transaction.id } }, query: "id" });
      } else {
        const providers = await sudo.query.PaymentProvider.findMany({
          where: { practice: { id: { equals: actor.practiceId } }, adapter: { equals: "manual" }, isInstalled: { equals: true } }, take: 1,
          query: "id code adapter config",
        });
        const provider = providers[0];
        if (!provider) throw new Error("Operator payment provider is unavailable");
        const providerConfig = paymentProviderFromRecord(provider as any);
        const initiated = await createProviderPaymentSession({ provider: providerConfig, amount: total, currency: "usd", idempotencyKey: scopedCheckoutKey, metadata: { appointmentId: appointment.id, operatorId: actor.actorId } });
        const confirmed = await confirmProviderPayment({ provider: providerConfig, providerReference: initiated.providerReference, amount: total, idempotencyKey: `${scopedCheckoutKey}:confirm` });
        if (confirmed.status !== "completed") throw new Error("Operator payment was not completed");
        const session = await sudo.query.PaymentSession.createOne({
          data: { practice: { connect: { id: actor.practiceId } }, appointment: { connect: { id: appointment.id } }, provider: { connect: { id: provider.id } }, idempotencyKey: scopedCheckoutKey, amount: total, currency: "usd", status: "completed", providerReference: initiated.providerReference, completedAt: now, data: { source: "controlled_checkout", purpose: "controlled_checkout", settlementMethod: "operator_recorded_cash", checkoutRequestHash, discountReason: args.discountReason?.trim() || null, ...giftCardFacts, ...(initiated.data || {}), ...(confirmed.data || {}) } },
          query: "id",
        });
        payment = await sudo.query.Payment.createOne({
          data: { idempotencyKey: aggregateIdempotencyKey(scopedCheckoutKey, "payment"), practice: { connect: { id: actor.practiceId } }, appointment: { connect: { id: appointment.id } }, session: { connect: { id: session.id } }, subtotal, tax, tip, discount, totalAmount: total, paymentMethod: giftCardApplied > 0 && total === 0 ? "gift_card" : args.paymentMethod, status: "completed", processedAt: now, processedBy: { connect: { id: actor.actorId } }, receiptEmail: appointment.client?.user?.email || "", notes: giftCardApplied > 0 && total === 0 ? "Paid by gift card at checkout" : "Recorded by controlled appointment checkout" },
          query: "id",
        }) as { id: string };
        await sudo.query.PaymentSession.updateOne({ where: { id: session.id }, data: { payment: { connect: { id: payment.id } } }, query: "id" });
      }
      if (giftCard && giftCardApplied > 0) {
        // Same transaction as the payment above: the card balance and the sale commit together or not at all.
        await redeemGiftCardAtCheckout(sudo, { practiceId: actor.practiceId, giftCardId: giftCard.id, amount: giftCardApplied, appointmentId: appointment.id, idempotencyKey: `${scopedCheckoutKey}:gift-card` });
      }
      for (const deposit of heldDeposits) {
        const depositData = deposit.data && typeof deposit.data === "object" ? deposit.data : {};
        await sudo.query.PaymentSession.updateOne({ where: { id: deposit.id }, data: { data: { ...depositData, appliedToCheckout: true, appliedCheckoutPaymentId: payment.id, appliedAt: now } }, query: "id" });
      }

      if (retailLines.length) {
        await sudo.query.ProductSale.createOne({
          data: { practice: { connect: { id: actor.practiceId } }, appointment: { connect: { id: appointment.id } }, products: retailLines.map((item) => ({ productId: item.product.id, name: item.product.name, sku: item.product.sku, quantity: item.quantity, price: item.unitPrice, subtotal: item.unitPrice * item.quantity })), total: retailSubtotal, soldBy: appointment.provider?.user?.id ? { connect: { id: appointment.provider.user.id } } : undefined },
          query: "id",
        });
      }
      for (const item of appointment.lineItems) {
        const providerId = item.staff?.id || appointment.provider?.id;
        const rate = item.staff?.baseCommissionRate ?? appointment.provider?.baseCommissionRate ?? 0;
        if (!providerId || !item.service?.id || rate <= 0) continue;
        const grossSaleAmount = (item.price || 0) * (item.quantity || 1);
        const saleAmount = Math.max(0, grossSaleAmount - (lineDiscounts.get(item.id) || 0));
        await sudo.query.Commission.createOne({ data: { practice: { connect: { id: actor.practiceId } }, provider: { connect: { id: providerId } }, service: { connect: { id: item.service.id } }, payment: { connect: { id: payment.id } }, saleAmount, commissionRate: rate, commissionAmount: commissionMinor(saleAmount, rate), isPaid: false, notes: "Generated by controlled checkout" }, query: "id" });
      }
      if (args.clientMembershipId && membershipDiscount > 0) {
        const membership = (await sudo.query.ClientMembership.findMany({ where: { id: { equals: args.clientMembershipId }, practice: { id: { equals: actor.practiceId } } }, take: 1, query: "id agreements(orderBy: { acceptedAt: desc }, take: 1) { id }" }))[0];
        await sudo.query.MembershipLedgerEntry.createOne({ data: { practice: { connect: { id: actor.practiceId } }, clientMembership: { connect: { id: args.clientMembershipId } }, agreement: membership?.agreements?.[0]?.id ? { connect: { id: membership.agreements[0].id } } : undefined, actor: { connect: { id: actor.actorId } }, type: "benefit_use", amountMinor: -membershipDiscount, benefitDelta: -1, reason: "Controlled checkout membership benefit", evidence: { appointmentId: appointment.id, transactionId: transaction.id }, occurredAt: now, evidenceHash: evidenceHash({ membershipId: args.clientMembershipId, membershipDiscount, transactionId: transaction.id }), idempotencyKey: `${scopedCheckoutKey}:membership-benefit` }, query: "id" });
      }
      if (clientPackage && packageCredit > 0 && packageServiceLine?.service?.id) {
        const usedValue = (clientPackage.usedValue || 0) + packageCredit;
        await sudo.query.ClientPackage.updateOne({ where: { id: clientPackage.id }, data: { usedValue, status: usedValue >= (clientPackage.totalValue || 0) ? "fully-used" : "active" }, query: "id" });
        const usage = await sudo.query.ClientPackageUsage.createOne({ data: { practice: { connect: { id: actor.practiceId } }, clientPackage: { connect: { id: clientPackage.id } }, appointment: { connect: { id: appointment.id } }, service: { connect: { id: packageServiceLine.service.id } }, quantityUsed: 1, valueUsed: packageCredit, idempotencyKey: `${scopedCheckoutKey}:package` }, query: "id" });
        await sudo.query.ClientPackageAdjustment.createOne({ data: { practice: { connect: { id: actor.practiceId } }, clientPackage: { connect: { id: clientPackage.id } }, usage: { connect: { id: usage.id } }, actor: { connect: { id: actor.actorId } }, type: "consume", valueDelta: -packageCredit, reason: "Controlled checkout package consumption", evidence: { appointmentId: appointment.id, transactionId: transaction.id }, occurredAt: now, evidenceHash: evidenceHash({ usageId: usage.id, packageCredit, transactionId: transaction.id }), idempotencyKey: `${scopedCheckoutKey}:package-adjustment` }, query: "id" });
      }
      if (appointment.client?.id) {
        await sudo.query.Client.updateOne({ where: { id: appointment.client.id }, data: { lifetimeValue: (appointment.client.lifetimeValue || 0) + dueBeforeGiftCard, totalVisits: (appointment.client.totalVisits || 0) + 1, lastVisit: now }, query: "id" });
      }
      await sudo.query.Appointment.updateOne({ where: { id: appointment.id }, data: { status: "completed" }, query: "id" });
      return { success: true, transactionId: transaction.id, paymentId: payment.id, error: null };
    });
  } catch (error) {
    if (error instanceof CheckoutQuote || error instanceof CardAmountMismatch) throw error;
    console.error("Controlled appointment checkout failed", error);
    return { success: false, transactionId: null, paymentId: null, error: error instanceof Error ? error.message : "Checkout failed" };
  }
}

export class CardAmountMismatch extends Error {
  constructor(readonly paid: number, readonly due: number) { super(`Card payment of ${paid} does not match the ${due} now due`); }
}

const resultType = graphql.object<CheckoutResult>()({
  name: "CompleteAppointmentCheckoutResult",
  fields: {
    success: graphql.field({ type: graphql.nonNull(graphql.Boolean) }),
    transactionId: graphql.field({ type: graphql.ID }), paymentId: graphql.field({ type: graphql.ID }),
    error: graphql.field({ type: graphql.String }),
  },
});

type TenderQuote = { success: boolean; error: string | null; amountDue: number | null; giftCardLast4: string | null; giftCardApplied: number | null; giftCardBalanceAfter: number | null };

/** What a gift card would pay on this visit and what is left to collect. Reads only; nothing is spent. */
export const quoteCheckoutTender = graphql.field({
  type: graphql.nonNull(graphql.object<TenderQuote>()({
    name: "CheckoutTenderQuote",
    fields: {
      success: graphql.field({ type: graphql.nonNull(graphql.Boolean) }), error: graphql.field({ type: graphql.String }),
      amountDue: graphql.field({ type: graphql.Int }), giftCardLast4: graphql.field({ type: graphql.String }),
      giftCardApplied: graphql.field({ type: graphql.Int }), giftCardBalanceAfter: graphql.field({ type: graphql.Int }),
    },
  })),
  args: {
    appointmentId: graphql.arg({ type: graphql.nonNull(graphql.ID) }), tipAmount: graphql.arg({ type: graphql.nonNull(graphql.Int) }),
    discountAmount: graphql.arg({ type: graphql.nonNull(graphql.Int) }), discountReason: graphql.arg({ type: graphql.String }),
    retailItems: graphql.arg({ type: graphql.JSON }), clientPackageId: graphql.arg({ type: graphql.ID }), clientMembershipId: graphql.arg({ type: graphql.ID }),
    giftCardCode: graphql.arg({ type: graphql.String }),
  },
  async resolve(_source, args, context: Context): Promise<TenderQuote> {
    const none = { success: false, error: null, amountDue: null, giftCardLast4: null, giftCardApplied: null, giftCardBalanceAfter: null };
    let actor: CheckoutActor;
    try {
      actor = { ...requireActorPractice(context, permissions.canManageFinance, "Authorized finance access is required"), canManagePractice: permissions.canManagePractice({ session: context.session as any }) };
      await assertPracticeRecord(context, "Appointment", args.appointmentId);
    } catch (error) { return { ...none, error: error instanceof Error ? error.message : "Appointment not found" }; }
    if (args.giftCardCode?.trim() && !normalizeGiftCardCode(args.giftCardCode)) return { ...none, error: GIFT_CARD_REFUSALS.unknown };
    try {
      const result = await runControlledCheckout(context, actor, { ...args, paymentMethod: "cash", idempotencyKey: `tender-quote:${randomUUID()}` }, { kind: "quote" });
      return { ...none, error: result.error || "Checkout is unavailable" };
    } catch (error) {
      if (!(error instanceof CheckoutQuote)) return { ...none, error: "Checkout is unavailable" };
      return { success: true, error: null, amountDue: error.total, giftCardLast4: error.giftCard?.last4 ?? null, giftCardApplied: error.giftCard?.applied ?? null, giftCardBalanceAfter: error.giftCard?.balanceAfter ?? null };
    }
  },
});

export const completeAppointmentCheckout = graphql.field({
  type: resultType,
  args: {
    appointmentId: graphql.arg({ type: graphql.nonNull(graphql.ID) }), paymentMethod: graphql.arg({ type: graphql.nonNull(graphql.String) }),
    tipAmount: graphql.arg({ type: graphql.nonNull(graphql.Int) }), discountAmount: graphql.arg({ type: graphql.nonNull(graphql.Int) }), discountReason: graphql.arg({ type: graphql.String }),
    retailItems: graphql.arg({ type: graphql.JSON }), clientPackageId: graphql.arg({ type: graphql.ID }), clientMembershipId: graphql.arg({ type: graphql.ID }),
    idempotencyKey: graphql.arg({ type: graphql.nonNull(graphql.String) }), giftCardCode: graphql.arg({ type: graphql.String }),
  },
  resolve(_source, args, context: Context) { return completeAppointmentCheckoutTransaction(context, args); },
});
