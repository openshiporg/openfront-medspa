import { notFound } from 'next/navigation';
import { ReceiptText } from 'lucide-react';
import { ErrorState, Notice, PageHeader, PillLink, PlatformPage, Track } from '@/features/platform/components/medspa-ui';
import { getAppointmentWorkflowDetail } from '@/features/platform/appointments/actions/appointmentWorkflow';
import { getCheckoutAppointment } from '../actions/checkout';
import { CheckoutCard } from './CheckoutQueuePage';
import { CardPaymentStatus } from '../components/CardCheckoutControls';
import { GIFT_CARD_REFUSALS, type GiftCardRefusal } from '@/features/keystone/giftCardTender';

export async function AppointmentCheckoutWorkflowPage({ appointmentId, checkoutNotice, cardNotice, giftCardNotice }: { appointmentId: string; giftCardNotice?: string | null; checkoutNotice?: 'completed' | 'failed' | null; cardNotice?: 'return' | 'cancelled' | null }) {
  const workflow = await getAppointmentWorkflowDetail(appointmentId);
  if (!workflow.appointment) notFound();
  const checkout = await getCheckoutAppointment(appointmentId);

  const title = workflow.appointment.lineItems.map((item) => item.serviceTitle).filter(Boolean).join(', ')
    || workflow.appointment.services.map((service) => service.name).filter(Boolean).join(', ')
    || 'Appointment';
  const giftCardRefusal = giftCardNotice && giftCardNotice in GIFT_CARD_REFUSALS ? GIFT_CARD_REFUSALS[giftCardNotice as GiftCardRefusal] : null;
  const settled = checkout.status === 'loaded' && checkout.appointment.payment?.status === 'completed';

  return (
    <PlatformPage breadcrumbs={[
      { label: 'Appointments', href: '/dashboard/platform/appointments' },
      { label: title, href: `/dashboard/platform/appointments/${appointmentId}` },
      { label: 'Checkout' },
    ]}>
      <PageHeader
        eyebrow="Checkout"
        title={title}
        icon={ReceiptText}
        actions={<Track><PillLink href="/dashboard/platform/checkout" variant="quiet">Queue</PillLink><PillLink href={`/dashboard/platform/appointments/${appointmentId}`}>Appointment</PillLink></Track>}
      />

      {checkoutNotice === 'failed' && <Notice role="alert" tone="amber" title={giftCardRefusal ? 'Gift card was not accepted' : 'Checkout was not completed'}>{giftCardRefusal || 'Review the appointment and payment state before retrying.'} {giftCardRefusal ? 'Nothing was charged.' : null}</Notice>}
      {checkoutNotice !== 'failed' && settled && <Notice tone="emerald" title="Payment recorded" />}
      {!settled && cardNotice === 'cancelled' && <Notice tone="amber" title="Card payment was not completed">Charge the card again or record cash.</Notice>}
      {!settled && cardNotice === 'return' && <CardPaymentStatus appointmentId={appointmentId} auto />}

      {checkout.status === 'loaded' ? (
        <CheckoutCard appointment={checkout.appointment} products={checkout.products} />
      ) : checkout.status === 'request-failed' ? (
        <ErrorState id="checkout-load-failed" title="Checkout could not be loaded" action={<Track><PillLink href={`/dashboard/platform/checkout/${encodeURIComponent(appointmentId)}`}>Retry</PillLink><PillLink href="/dashboard/platform/checkout" variant="quiet">Checkout queue</PillLink></Track>} />
      ) : (
        <section role="status" className="rounded-[6px] border bg-background p-5 md:p-6">
          <h2 className="text-base font-semibold">Checkout unavailable</h2>
          <div className="mt-4"><Track><PillLink href="/dashboard/platform/checkout">Checkout queue</PillLink></Track></div>
        </section>
      )}
    </PlatformPage>
  );
}

export default AppointmentCheckoutWorkflowPage;
