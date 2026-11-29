/*
 * A gift card is a way to pay, not a discount: tax and commissions are worked out on the full sale, the card
 * pays first up to its balance, and what is left is taken by cash or card. Same rule as Openfront E-commerce
 * (features/keystone/lib/gift-cards.ts there). Pure helpers only; the writes live in giftCardRedemption.ts.
 */

export const GIFT_CARD_REFUSALS = {
  unknown: "That gift card code was not found. Check the code and try again.",
  spent: "That gift card has no balance left.",
  inactive: "That gift card is not active.",
  expired: "That gift card has expired.",
} as const;
export type GiftCardRefusal = keyof typeof GIFT_CARD_REFUSALS;

/** Codes are 12 hex characters shown in groups of four. Returns "" for anything that is not a code. */
export function normalizeGiftCardCode(input: unknown): string {
  const text = String(input ?? "").toUpperCase().trim();
  if (!text || !/^[0-9A-F\s-]+$/.test(text)) return "";
  const raw = text.replace(/[^0-9A-F]/g, "");
  return raw.length === 12 ? raw.match(/.{4}/g)!.join("-") : "";
}

export type GiftCardFacts = { isActive?: boolean | null; currentBalance?: number | null; expiresAt?: string | Date | null };

/** Why a card cannot be spent right now, or null when it can. */
export function giftCardRefusal(card: GiftCardFacts | null | undefined, nowMs: number): GiftCardRefusal | null {
  if (!card) return "unknown";
  if (card.expiresAt && new Date(card.expiresAt).getTime() <= nowMs) return "expired";
  if (!(Number(card.currentBalance) > 0)) return "spent";
  if (!card.isActive) return "inactive";
  return null;
}

/** The card pays up to its balance; the rest is collected by cash or card. */
export function giftCardTender(balanceMinor: number, dueMinor: number) {
  const applied = Math.max(0, Math.min(Math.trunc(balanceMinor) || 0, Math.trunc(dueMinor) || 0));
  return { applied, remaining: Math.max(0, dueMinor - applied), balanceAfter: Math.max(0, balanceMinor - applied) };
}

/** What a refund can still put back on the card a checkout was partly paid with. */
export function giftCardRestorable(sessionData: unknown): number {
  const data = sessionData && typeof sessionData === "object" ? sessionData as Record<string, unknown> : {};
  if (typeof data.giftCardId !== "string" || !data.giftCardId) return 0;
  const applied = Number(data.giftCardApplied) || 0, restored = Number(data.giftCardRestored) || 0;
  return Math.max(0, applied - restored);
}

/** A refund goes back to the money tenders first, then to the gift card. */
export function splitRefund(amountMinor: number, moneyRefundableMinor: number) {
  const money = Math.max(0, Math.min(amountMinor, moneyRefundableMinor));
  return { money, giftCard: amountMinor - money };
}

export function refusalCode(message: string | null | undefined): GiftCardRefusal | null {
  const hit = (Object.keys(GIFT_CARD_REFUSALS) as GiftCardRefusal[]).find(key => GIFT_CARD_REFUSALS[key] === message);
  return hit || null;
}
