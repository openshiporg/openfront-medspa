import type { Context } from ".keystone/types";
import { GIFT_CARD_REFUSALS, giftCardRefusal, giftCardRestorable, giftCardTender, normalizeGiftCardCode } from "./giftCardTender";

/*
 * The balance writes behind the gift card tender. Both run inside the caller's transaction (checkout or refund),
 * so the card balance and the payment change together or not at all.
 */

type Sudo = ReturnType<Context["sudo"]>;
export type CheckoutGiftCard = { id: string; code: string; last4: string; balance: number };

/** Finds the card a desk typed in and refuses, in plain words, one that cannot be spent. */
export async function findGiftCardForCheckout(sudo: Sudo, practiceId: string, typedCode: string): Promise<CheckoutGiftCard> {
  const code = normalizeGiftCardCode(typedCode);
  const card: any = code ? (await sudo.query.GiftCard.findMany({
    where: { practice: { id: { equals: practiceId } }, code: { equals: code } }, take: 1,
    query: "id code currentBalance isActive expiresAt",
  }))[0] : null;
  const refusal = giftCardRefusal(card, Date.now());
  if (refusal) throw new Error(GIFT_CARD_REFUSALS[refusal]);
  return { id: card.id, code: card.code, last4: card.code.slice(-4), balance: Number(card.currentBalance) };
}

/** Takes `amount` off the card for this visit. The ledger row's key makes a replay a no-op. */
export async function redeemGiftCardAtCheckout(sudo: Sudo, input: { practiceId: string; giftCardId: string; amount: number; appointmentId: string; idempotencyKey: string }) {
  if (input.amount <= 0) return;
  const card: any = await sudo.query.GiftCard.findOne({ where: { id: input.giftCardId }, query: "id currentBalance isActive expiresAt" });
  const refusal = giftCardRefusal(card, Date.now());
  if (refusal) throw new Error(GIFT_CARD_REFUSALS[refusal]);
  const { applied, balanceAfter } = giftCardTender(Number(card.currentBalance), input.amount);
  if (applied !== input.amount) throw new Error(GIFT_CARD_REFUSALS.spent);
  await sudo.query.GiftCardTransaction.createOne({
    data: {
      practice: { connect: { id: input.practiceId } }, giftCard: { connect: { id: card.id } }, type: "redemption", amount: applied, // always positive (database rule); the type says which way it moved
      appointment: { connect: { id: input.appointmentId } }, idempotencyKey: input.idempotencyKey, notes: "Used at checkout",
    },
    query: "id",
  });
  await sudo.query.GiftCard.updateOne({ where: { id: card.id }, data: { currentBalance: balanceAfter, isActive: balanceAfter > 0 }, query: "id" });
}

/**
 * A refund of a visit partly paid by gift card puts that part back on the card.
 * Returns the amount restored (0 when this key already ran).
 */
export async function restoreGiftCardFromRefund(sudo: Sudo, input: { practiceId: string; sessionId: string; amount: number; appointmentId?: string | null; reason?: string | null; idempotencyKey: string }) {
  if (input.amount <= 0) return 0;
  const replay = (await sudo.query.GiftCardTransaction.findMany({ where: { idempotencyKey: { equals: input.idempotencyKey } }, take: 1, query: "id" }))[0];
  if (replay) return 0;
  const session: any = await sudo.query.PaymentSession.findOne({ where: { id: input.sessionId }, query: "id data" });
  const data = session?.data && typeof session.data === "object" ? session.data as Record<string, any> : {};
  if (input.amount > giftCardRestorable(data)) throw new Error("Refund exceeds what is still refundable");
  const card: any = await sudo.query.GiftCard.findOne({ where: { id: data.giftCardId }, query: "id initialValue currentBalance" });
  if (!card) throw new Error("Gift card not found");
  const balance = Number(card.currentBalance) + input.amount;
  if (balance > Number(card.initialValue)) throw new Error("Gift card refund exceeds its original value");
  await sudo.query.GiftCardTransaction.createOne({
    data: {
      practice: { connect: { id: input.practiceId } }, giftCard: { connect: { id: card.id } }, type: "refund", amount: input.amount,
      appointment: input.appointmentId ? { connect: { id: input.appointmentId } } : undefined,
      idempotencyKey: input.idempotencyKey, notes: (input.reason || "").trim().slice(0, 500) || "Refund returned to gift card",
    },
    query: "id",
  });
  await sudo.query.GiftCard.updateOne({ where: { id: card.id }, data: { currentBalance: balance, isActive: true }, query: "id" });
  await sudo.query.PaymentSession.updateOne({ where: { id: session.id }, data: { data: { ...data, giftCardRestored: (Number(data.giftCardRestored) || 0) + input.amount } }, query: "id" });
  return input.amount;
}
