# AGENTS.md

NEVER build outbox/texting/email notification machinery or cron/worker services. External events = Openfront Commerce webhooks (features/webhooks) only.

Time-based state is computed on read or advanced on the request that touches it, or by a staff button. No setInterval/setTimeout loops in `instrumentation.ts`, no lifecycle-hook event log (the DomainEvent table was dropped 2026-11-11).

## Where things live

- Models: `features/keystone/models/` (registry in `index.ts`). Roles and permissions: `features/keystone/access.ts` (`canManageFinance`, `canManageClinical`, `canSchedule`, ...). Every list is scoped to a Practice (`tenantFilter`).
- Workflows (writes): `features/keystone/mutations/`, registered in `mutations/index.ts`. Each runs in `serializableWorkflow` with an idempotency key; audit rows go to `AuditEvent`.
- Money: booking deposit `depositCheckout.ts`; desk card, online gift card `hostedCheckouts.ts`; membership dues `membershipDues.ts`; refunds `refunds.ts`; Stripe webhook `payment-webhook.ts`. All card flows settle the same way (return page and webhook, both idempotent) and refund a card that cannot be applied. Card entry is Stripe Checkout only; cash is recorded by staff.
- Staff screens: `features/platform/<area>/{actions,screens,components}`; menu in `features/platform/lib/navigation.ts`. Storefront: `features/storefront/`.
- Add a feature the way dues were added: a mutation file + test in `features/keystone/`, register it in `mutations/index.ts`, a server action in the area's `actions/`, a component in the screen. Reuse the hosted checkout settle path for anything paid by card.
- Run: `npm run build`; tests `npm run test:source` (no database) and `npm run test:runtime` (needs a scratch database). Migrations: use the shared scratch database, never a live one. `keystone build` regenerates `schema.graphql`, `schema.prisma` and `.keystone/`.
