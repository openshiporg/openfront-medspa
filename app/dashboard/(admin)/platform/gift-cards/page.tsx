import { redirect } from 'next/navigation';

/** Gift cards live under Memberships & packages; this short address leads there. */
export default function GiftCardsRoute() {
  redirect('/dashboard/platform/benefits?tab=gift-cards');
}
