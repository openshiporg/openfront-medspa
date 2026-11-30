'use client';

import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { pillClass } from '@/features/platform/components/pill';
import { createClientFromGuestVisitAction } from '../actions/treatment';

/** One press: makes the guest a client (or finds the client with that email) and attaches this visit. */
export function GuestClientButton({ appointmentId, label = 'Create client record' }: { appointmentId: string; label?: string }) {
  const router = useRouter();
  const key = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function create() {
    if (busy) return;
    key.current ||= crypto.randomUUID();
    setBusy(true);
    setError(null);
    const result = await createClientFromGuestVisitAction(appointmentId, key.current);
    setBusy(false);
    if (result.success) { router.refresh(); return; }
    setError(result.error || 'The client record could not be created. Nothing was changed.');
  }
  return (
    <div className="grid gap-2">
      <button type="button" onClick={create} disabled={busy} className={pillClass('primary')}>{busy ? 'Creating…' : label}</button>
      {error ? <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p> : null}
    </div>
  );
}
