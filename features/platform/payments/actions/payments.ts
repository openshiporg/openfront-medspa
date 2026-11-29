'use server';

import { revalidatePath } from 'next/cache';
import { keystoneClient } from '@/features/dashboard/lib/keystoneClient';
import { giftCardRestorable } from '@/features/keystone/giftCardTender';
import { PAYMENT_STATUSES, paymentNoteLabel, type PaymentDetailRead, type PaymentFilters, type PaymentList, type RefundRoute } from '../types';

const ROW_FIELDS = `
  id totalAmount refundedAmount tip status paymentMethod processedAt createdAt notes
  appointment { id startTime metadata client { id user { name } } }
  linked: session { appointment { id startTime metadata client { id user { name } } } }
`;

/** Online deposits stay off Appointment.payment (that slot means "checked out"), so they reach their visit through the session. */
function withVisit(row: any) {
  const { linked, ...rest } = row;
  return { ...rest, appointment: row.appointment || linked?.appointment || null };
}

function dateWhere(from: string, to: string) {
  const createdAt: Record<string, string> = {};
  if (/^\d{4}-\d{2}-\d{2}$/.test(from)) createdAt.gte = new Date(`${from}T00:00:00`).toISOString();
  if (/^\d{4}-\d{2}-\d{2}$/.test(to)) createdAt.lte = new Date(`${to}T23:59:59.999`).toISOString();
  return Object.keys(createdAt).length ? { createdAt } : {};
}

export async function getPayments(filters: PaymentFilters): Promise<PaymentList> {
  const range = dateWhere(filters.from, filters.to);
  const where = filters.status === 'all' ? range : { ...range, status: { equals: filters.status } };
  const countFields = PAYMENT_STATUSES.map((status) => `${status}: paymentsCount(where: { AND: [$range, { status: { equals: "${status}" } }] })`).join('\n');
  const response = await keystoneClient<any>(`
    query PlatformPayments($where: PaymentWhereInput!, $range: PaymentWhereInput!) {
      payments(where: $where, orderBy: { createdAt: desc }, take: 200) { ${ROW_FIELDS} }
      totals: payments(where: $range, take: 2000) { totalAmount refundedAmount tip status }
      ${countFields}
    }
  `, { where, range }, { cache: 'no-store' }).catch(() => null);
  if (!response?.success) return { status: 'unavailable' };
  const data = response.data;
  const counts = Object.fromEntries(PAYMENT_STATUSES.map((status) => [status, Number(data[status] || 0)]));
  const settledRows = (data.totals || []).filter((row: any) => ['completed', 'partially_refunded', 'refunded'].includes(row.status));
  return {
    status: 'loaded',
    payments: (data.payments || []).map(withVisit),
    counts,
    total: Object.values(counts).reduce((sum, value) => sum + value, 0),
    settled: settledRows.reduce((sum: number, row: any) => sum + Number(row.totalAmount || 0), 0),
    refunded: settledRows.reduce((sum: number, row: any) => sum + Number(row.refundedAmount || 0), 0),
    tips: settledRows.reduce((sum: number, row: any) => sum + Number(row.tip || 0), 0),
  };
}

/** Which workflow can refund this payment: card deposits, card checkouts and online gift cards refund at the processor. A cash sale has no refund in the dashboard yet. */
function refundRouteFor(session: any): RefundRoute {
  const purpose = session?.data && typeof session.data === 'object' ? session.data.purpose : null;
  if (!session) return null;
  if (purpose === 'appointment_deposit' || purpose === 'checkout_card') return 'deposit';
  if (purpose === 'gift_card' && session.data?.channel === 'online') return 'deposit';
  // A cash checkout partly paid by gift card: the gift card part can be put back from here.
  if (purpose === 'controlled_checkout' && giftCardRestorable(session.data) > 0) return 'deposit';
  return null;
}

export async function getPayment(id: string): Promise<PaymentDetailRead> {
  const response = await keystoneClient<any>(`
    query PlatformPayment($id: ID!) {
      payment(where: { id: $id }) {
        ${ROW_FIELDS}
        subtotal tax discount receiptEmail refundReason refundedAt currencyCode
        refunds(orderBy: { createdAt: desc }) { id amountMinor reason status processedAt attempt { status needsReview lastError providerRefundId } }
        cardBrand cardLast4
        session { id status amount data provider { name adapter } }
        appointment {
          lineItems { id serviceTitle price quantity }
          paymentSessions { id status amount data payment { refundedAmount } }
          transaction { lineItems { id itemType quantity unitPrice discount service { name } product { name } } }
        }
      }
    }
  `, { id }, { cache: 'no-store' }).catch(() => null);
  if (!response?.success) return { status: 'unavailable' };
  const raw = response.data.payment;
  if (!raw) return { status: 'missing' };
  const payment = withVisit(raw);
  const saleLines = (payment.appointment as any)?.transaction?.lineItems || [];
  const lines = saleLines.length
    ? saleLines.map((line: any) => ({ id: line.id, kind: line.itemType || 'service', title: line.service?.name || line.product?.name || 'Item', quantity: Number(line.quantity || 1), amount: Number(line.quantity || 1) * Number(line.unitPrice || 0) - Number(line.discount || 0) }))
    : !raw.appointment && payment.appointment
      // A deposit is part of the visit's price, not the visit's lines.
      ? [{ id: payment.id, kind: 'deposit', title: paymentNoteLabel(payment.notes).replace(/^Online deposit( · )?/, '').split(' · ')[0] || 'Visit', quantity: 1, amount: Number(payment.totalAmount || 0) }]
      : ((payment.appointment as any)?.lineItems || []).map((line: any) => ({ id: line.id, kind: 'service', title: line.serviceTitle || 'Treatment', quantity: Number(line.quantity || 1), amount: Number(line.quantity || 1) * Number(line.price || 0) }));
  // A checkout also returns the deposit applied to it (refunded against the deposit's own charge).
  const appliedDeposit = payment.session?.data?.purpose === 'checkout_card'
    ? ((payment.appointment as any)?.paymentSessions || []).filter((d: any) => d.data?.purpose === 'appointment_deposit' && d.data?.appliedCheckoutPaymentId === payment.id && ['completed', 'partially_refunded'].includes(d.status)).reduce((sum: number, d: any) => sum + Math.max(0, Number(d.amount || 0) - Number(d.payment?.refundedAmount || 0)), 0)
    : 0;
  const giftCard = payment.session?.data?.giftCardId ? { last4: String(payment.session.data.giftCardLast4 || ''), applied: Number(payment.session.data.giftCardApplied || 0), restorable: giftCardRestorable(payment.session.data) } : null;
  return { status: 'loaded', payment: { ...payment, appliedDeposit, giftCard, lines }, refundRoute: refundRouteFor(payment.session) };
}

export async function refundPaymentAction(input: { paymentId: string; paymentSessionId: string; route: 'deposit' | 'settlement'; amount: number; reason: string; idempotencyKey: string }) {
  const response = input.route === 'deposit'
    ? await keystoneClient<{ result: { success: boolean; error: string | null } }>(`mutation RefundDeposit($paymentSessionId: ID!, $amount: Int, $reason: String, $idempotencyKey: String) {
        result: refundPayment(paymentSessionId: $paymentSessionId, amount: $amount, reason: $reason, idempotencyKey: $idempotencyKey) { success error status }
      }`, { paymentSessionId: input.paymentSessionId, amount: input.amount, reason: input.reason, idempotencyKey: input.idempotencyKey }).catch(() => null)
    : await keystoneClient<{ result: { success: boolean; error: string | null } }>(`mutation ReverseSettlement($paymentSessionId: ID!, $amount: Int!, $reason: String!, $idempotencyKey: String!) {
        result: reverseAppointmentSettlement(paymentSessionId: $paymentSessionId, amount: $amount, reason: $reason, idempotencyKey: $idempotencyKey) { success error }
      }`, { paymentSessionId: input.paymentSessionId, amount: input.amount, reason: input.reason, idempotencyKey: input.idempotencyKey }).catch(() => null);
  if (!response?.success) return { success: false, error: 'Refund not confirmed. Reload the payment before retrying.' };
  const result = response.data.result;
  if (result.success) {
    revalidatePath('/dashboard/platform/payments');
    revalidatePath(`/dashboard/platform/payments/${input.paymentId}`);
  }
  return { success: result.success, recordId: input.paymentId, error: result.error };
}

/** Dashboard "Retry refunds": re-queries every open refund with the processor, then submits only what is confirmed missing. */
export async function retryRefundsAction(): Promise<{ success: boolean; error: string | null; message: string | null }> {
  const response = await keystoneClient<{ result: { success: boolean; error: string | null; claimed: number; succeeded: number; needsReview: number } }>(`mutation RetryRefunds {
    result: retryRefunds { success error claimed succeeded needsReview }
  }`, {}).catch(() => null);
  if (!response?.success) return { success: false, error: 'Retry was not confirmed. Reload before retrying again.', message: null };
  const result = response.data.result;
  revalidatePath('/dashboard/platform/payments');
  if (!result.success) return { success: false, error: result.error, message: null };
  const message = result.claimed === 0 ? 'No refunds are waiting.' : `Checked ${result.claimed} refund${result.claimed === 1 ? '' : 's'}: ${result.succeeded} completed${result.needsReview ? `, ${result.needsReview} need review` : ''}.`;
  return { success: true, error: null, message };
}
