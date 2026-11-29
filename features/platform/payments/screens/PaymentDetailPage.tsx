import { notFound } from 'next/navigation';
import { ViewerTime } from '@/features/dashboard/components/ViewerTime';
import Link from 'next/link';
import { Banknote, ReceiptText } from 'lucide-react';
import { EmptyState, ErrorState, Fact, PageHeader, Panel, PillLink, PlatformPage, StatusDot, TitleStatus, Track, usd } from '@/features/platform/components/medspa-ui';
import { getPayment } from '../actions/payments';
import { getPracticeTimeZone } from '@/features/platform/lib/practiceDay';
import { paymentMethodLabel, paymentNoteLabel, paymentStatusLabel } from '../types';
import { RefundSheet } from '../components/RefundSheet';
import { paymentTone } from './PaymentsPage';

function stamp(value?: string | null) {
  return <ViewerTime value={value} style="datetime" />;
}

/** A visit happens at the practice, so its time reads in the practice's zone, not the viewer's. */
function visitTime(value: string | null | undefined, timeZone: string) {
  if (!value) return '—';
  return new Date(value).toLocaleString('en-US', { timeZone, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
}

export async function PaymentDetailPage({ paymentId }: { paymentId: string }) {
  const [result, practiceZone] = await Promise.all([getPayment(paymentId), getPracticeTimeZone()]);
  if (result.status === 'missing') notFound();
  const breadcrumbs = [{ label: 'Payments', href: '/dashboard/platform/payments' }, { label: 'Payment' }];
  if (result.status !== 'loaded') {
    return (
      <PlatformPage breadcrumbs={breadcrumbs} width="narrow">
        <ErrorState id="payment-unavailable" title="Payment unavailable" message="This payment could not be loaded." action={<Track><PillLink href={`/dashboard/platform/payments/${paymentId}`}>Retry</PillLink></Track>} />
      </PlatformPage>
    );
  }
  const { payment, refundRoute } = result;
  const total = Number(payment.totalAmount || 0);
  const refunded = Number(payment.refundedAmount || 0);
  const giftCard = (payment as any).giftCard as { last4: string; applied: number; restorable: number } | null;
  // Cash is handed back at the desk; from here a cash checkout can only return its gift card part.
  const cashCheckout = payment.session?.data?.purpose === 'controlled_checkout';
  const moneyRefundable = cashCheckout ? 0 : Math.max(0, total - refunded) + Number((payment as any).appliedDeposit || 0);
  const refundable = moneyRefundable + Number(giftCard?.restorable || 0);
  const refundNote = !giftCard?.restorable ? null : cashCheckout ? `This returns up to ${usd(giftCard.restorable)} to the gift card ending ${giftCard.last4}. Hand cash back at the desk.` : `The card charge is refunded first; up to ${usd(giftCard.restorable)} goes back on the gift card ending ${giftCard.last4}.`;
  const client = payment.appointment?.client;
  const guestName = payment.appointment?.metadata?.guest?.name || null;
  const canRefund = refundRoute && payment.session && refundable > 0 && (['completed', 'partially_refunded'].includes(payment.status || '') || (payment.status === 'refunded' && Number(giftCard?.restorable || 0) > 0));

  return (
    <PlatformPage breadcrumbs={breadcrumbs} width="narrow">
      <PageHeader
        title={<span className="tabular-nums">{usd(total)}</span>}
        icon={Banknote}
        status={<TitleStatus tone={paymentTone[payment.status || ''] || 'zinc'}>{paymentStatusLabel[payment.status || ''] || payment.status}</TitleStatus>}
        meta={<><span>{stamp(payment.processedAt || payment.createdAt)}</span><span>{paymentMethodLabel[payment.paymentMethod || ''] || payment.paymentMethod || '—'}</span>{payment.session?.provider?.name ? <span>{payment.session.provider.name}</span> : null}</>}
        actions={canRefund && payment.session ? <Track><RefundSheet paymentId={payment.id} paymentSessionId={payment.session.id} route={refundRoute} refundable={refundable} note={refundNote} /></Track> : null}
      />

      {(!canRefund && refundable > 0 || cashCheckout && total - refunded > 0) && ['completed', 'partially_refunded'].includes(payment.status || '') ? (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><StatusDot tone="zinc" />Refunds for this payment are recorded outside the dashboard</p>
      ) : null}

      <Panel title="Summary" icon={ReceiptText}>
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
          <Fact label="Subtotal">{usd(payment.subtotal)}</Fact>
          <Fact label="Discount">{payment.discount ? `−${usd(payment.discount)}` : '—'}</Fact>
          <Fact label="Tax">{usd(payment.tax)}</Fact>
          <Fact label="Tip">{usd(payment.tip)}</Fact>
          <Fact label="Refunded">{refunded ? `−${usd(refunded)}` : '—'}</Fact>
          <Fact label="Net">{usd(total - refunded)}</Fact>
          <Fact label="Client">{client ? <Link className="underline underline-offset-4" href={`/dashboard/platform/clients/${client.id}`}>{client.user?.name || 'Client'}</Link> : guestName ? `${guestName} (guest)` : '—'}</Fact>
          <Fact label="Appointment">{payment.appointment ? <Link className="underline underline-offset-4" href={`/dashboard/platform/appointments/${payment.appointment.id}`}>{visitTime(payment.appointment.startTime, practiceZone)}</Link> : '—'}</Fact>
          <Fact label="Receipt" wrap>{payment.receiptEmail || '—'}</Fact>
          {giftCard?.applied ? <Fact label="Paid by gift card">{usd(giftCard.applied)} · ending {giftCard.last4}</Fact> : null}
          {giftCard && giftCard.applied > giftCard.restorable ? <Fact label="Returned to gift card">{usd(giftCard.applied - giftCard.restorable)}</Fact> : null}
          {payment.cardLast4 ? <Fact label="Card">{payment.cardBrand || 'Card'} ···· {payment.cardLast4}</Fact> : null}
        </dl>
        {paymentNoteLabel(payment.notes) ? <p className="mt-4 text-sm text-muted-foreground">{paymentNoteLabel(payment.notes)}</p> : null}
      </Panel>

      <Panel title="Lines" padded={false}>
        {payment.lines.length ? (
          <ul className="divide-y">
            {payment.lines.map((line) => (
              <li key={line.id} className="flex items-center justify-between gap-3 px-4 py-3 text-sm md:px-5">
                <span className="min-w-0 truncate">{line.title}{line.quantity > 1 ? <span className="text-muted-foreground"> × {line.quantity}</span> : null}<span className="ml-2 text-xs capitalize text-muted-foreground">{line.kind}</span></span>
                <span className="shrink-0 tabular-nums">{usd(line.amount)}</span>
              </li>
            ))}
          </ul>
        ) : <p className="px-4 py-4 text-sm text-muted-foreground md:px-5">No line items</p>}
      </Panel>

      <Panel title="Refunds" padded={false}>
        {payment.refunds.length ? (
          <ul className="divide-y">
            {payment.refunds.map((refund) => (
              <li key={refund.id} className="grid gap-0.5 px-4 py-3 text-sm md:px-5">
                <div className="flex items-center justify-between gap-3">
                  <span className="inline-flex items-center gap-1.5 font-medium"><StatusDot tone={refund.status === 'completed' ? 'emerald' : refund.status === 'failed' || refund.attempt?.needsReview ? 'rose' : 'amber'} /><span className="capitalize">{refund.attempt?.needsReview ? 'Needs review' : refund.status === 'pending' && refund.attempt?.status === 'unknown' ? 'Confirming with processor' : refund.status}</span></span>
                  <span className="tabular-nums">−{usd(refund.amountMinor)}</span>
                </div>
                <span className="text-xs text-muted-foreground">{stamp(refund.processedAt)}{refund.reason ? ` · ${refund.reason}` : ''}{refund.attempt?.providerRefundId ? ` · ${refund.attempt.providerRefundId}` : ''}{refund.attempt?.needsReview && refund.attempt.lastError ? ` · ${refund.attempt.lastError}` : ''}</span>
              </li>
            ))}
          </ul>
        ) : <p className="px-4 py-4 text-sm text-muted-foreground md:px-5">{payment.refundReason ? `Refunded · ${payment.refundReason}` : 'No refunds'}</p>}
      </Panel>
    </PlatformPage>
  );
}
