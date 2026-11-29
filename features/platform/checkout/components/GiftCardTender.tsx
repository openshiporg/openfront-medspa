'use client';

import { startTransition, useActionState } from 'react';
import { Gift } from 'lucide-react';
import { fieldLabelClass, inputClass, pillClass } from '@/features/platform/components/pill';
import { quoteGiftCardAction, type GiftCardQuoteState } from '../actions/cardCheckout';

const initial: GiftCardQuoteState = { code: null, last4: null, applied: null, amountDue: null, balanceAfter: null, error: null };

function money(cents: number | null) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format((cents || 0) / 100);
}

/**
 * Gift card as a way to pay. "Check gift card" reads the balance and shows what the card covers; nothing is
 * spent until the visit is checked out. When the card covers everything, the desk finishes with "Pay with gift card".
 */
export function GiftCardTender({ disabled }: { disabled: boolean }) {
  const [state, action, pending] = useActionState(quoteGiftCardAction, initial);
  const covered = state.applied != null && state.applied > 0 && state.amountDue === 0;
  const check = (form: HTMLFormElement | null) => { if (form && !disabled && !pending) startTransition(() => action(new FormData(form))); };

  return (
    <div className="grid min-w-0 gap-2">
      <label className={fieldLabelClass}>
        Gift card code
        <span className="flex min-w-0 gap-2">
          <input name="giftCardCode" autoComplete="off" autoCapitalize="characters" spellCheck={false} maxLength={20} placeholder="XXXX-XXXX-XXXX" onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); check(event.currentTarget.form); } }} className={`${inputClass} min-w-0 flex-1 uppercase placeholder:normal-case`} />
          <button type="button" disabled={disabled || pending} className={pillClass('quiet')} onClick={(event) => check(event.currentTarget.form)}>
            <Gift className="size-4" aria-hidden="true" />
            {pending ? 'Checking' : 'Check gift card'}
          </button>
        </span>
      </label>
      {state.error ? <p role="alert" className="text-xs text-red-700 dark:text-red-300">{state.error}</p> : null}
      {state.applied != null && !state.error ? (
        <div role="status" className="grid gap-2 rounded-[6px] border bg-background p-3 text-sm">
          <p className="font-medium">Gift card ending {state.last4} pays {money(state.applied)}</p>
          <p className="text-xs text-muted-foreground">
            {covered ? 'Nothing is left to collect.' : `${money(state.amountDue)} is left to collect by cash or card.`} {money(state.balanceAfter)} stays on the card.
          </p>
          {covered ? <button type="submit" disabled={disabled} className={`${pillClass('primary')} w-fit`}>Pay with gift card</button> : null}
        </div>
      ) : null}
    </div>
  );
}
