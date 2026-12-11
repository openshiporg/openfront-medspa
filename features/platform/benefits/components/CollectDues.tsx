'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { pillClass, trackClass } from '@/features/platform/components/pill';
import { collectDuesCash, confirmDuesCard, startDuesCard } from '../actions/benefits';

/**
 * Collects one month of dues for a member: cash at the desk, or a card on Stripe. A cash press is idempotent
 * (same key until the page refreshes). A card period is paid when Stripe reports it; on return this checks it.
 */
export function CollectDues({ membershipId, price, returning }: { membershipId: string; price: string; returning: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const key = useRef(crypto.randomUUID());
  const checked = useRef(false);

  async function check() {
    setBusy(true);
    const result = await confirmDuesCard(membershipId);
    setBusy(false);
    if (result.outcome === 'completed') { setMessage('Card payment received. Dues are paid for this month.'); router.replace('/dashboard/platform/benefits?tab=memberships'); router.refresh(); return; }
    if (result.outcome === 'refund_queued') { setMessage('This month was already paid, so the extra card charge is being refunded.'); router.refresh(); return; }
    setMessage(result.error || 'No card payment is waiting. If you just paid, the next bill date above already shows it.');
  }
  useEffect(() => { if (returning && !checked.current) { checked.current = true; void check(); } });

  async function cash() {
    if (busy) return;
    setBusy(true); setMessage(null);
    const result = await collectDuesCash({ clientMembershipId: membershipId, idempotencyKey: key.current });
    setBusy(false);
    if (!result.success) { setMessage(result.error || 'Not saved.'); return; }
    key.current = crypto.randomUUID();
    router.refresh();
  }

  async function card() {
    if (busy) return;
    setBusy(true); setMessage(null);
    const result = await startDuesCard(membershipId);
    setBusy(false);
    if (!result.success || !result.url) { setMessage(result.error || 'The card payment page could not be opened.'); return; }
    setUrl(result.url);
  }

  return (
    <div className="grid gap-2">
      <div className={`${trackClass} flex-wrap`}>
        <button type="button" onClick={cash} disabled={busy} className={pillClass('primary', 'sm')}>Take {price} cash</button>
        <button type="button" onClick={card} disabled={busy} className={pillClass('raised', 'sm')}>Charge {price} card</button>
        {returning ? <button type="button" onClick={check} disabled={busy} className={pillClass('quiet', 'sm')}>Check card payment</button> : null}
      </div>
      {url ? <p role="status" className="text-xs text-muted-foreground">Card payment for {price} is ready. <a className="font-medium underline" href={url}>Open card entry</a></p> : null}
      {message ? <p role="status" className="text-xs text-muted-foreground">{message}</p> : null}
    </div>
  );
}
