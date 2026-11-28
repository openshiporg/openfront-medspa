import type { Context } from '.keystone/types'

// Adapted from E-commerce's allowlisted public identity creation, without
// opening raw User CRUD or accepting roles/tenant/old-record claims. The
// capability lives only on this command's native transaction client.
type Scope = { practiceId: string; email: string; name: string }
const scopes = new WeakMap<object, Scope>()

export async function withinCustomerCreation<T>(context: Context, scope: Scope, work: () => Promise<T>): Promise<T> {
  if (context.session?.itemId || scopes.has(context.prisma)) throw new Error('Invalid customer creation context')
  scopes.set(context.prisma, scope)
  try { return await work() } finally { scopes.delete(context.prisma) }
}

export function isCustomerCreation(context: { prisma: object; session?: { itemId?: string } }, data: Record<string, unknown>): boolean {
  const scope = scopes.get(context.prisma)
  const practice = data.practice as { connect?: { id?: string } } | undefined
  return Boolean(scope && !context.session?.itemId && data.email === scope.email && data.name === scope.name
    && practice?.connect?.id === scope.practiceId && !data.role && !data.locations
    && data.status === 'active' && data.onboardingStatus === 'dismissed')
}

// A staff member who may schedule books a walk-in or phone client who has no account yet.
// The booking command opens this scope on its own transaction client for that one person:
// same practice as the staff member, no role, no locations. Nothing else can be created through it.
type ClientScope = { practiceId: string; email: string; name: string }
const clientScopes = new WeakMap<object, ClientScope>()

export async function withinBookedClientCreation<T>(context: Context, scope: ClientScope, work: () => Promise<T>): Promise<T> {
  const session = context.session as { itemId?: string; data?: { practice?: { id?: string } | null; role?: { canSchedule?: boolean } | null } } | undefined
  if (!session?.itemId || session.data?.role?.canSchedule !== true || session.data?.practice?.id !== scope.practiceId || clientScopes.has(context.prisma)) throw new Error('Invalid client creation context')
  clientScopes.set(context.prisma, scope)
  try { return await work() } finally { clientScopes.delete(context.prisma) }
}

export function isBookedClientCreation(context: { prisma: object; session?: { itemId?: string } }, data: Record<string, unknown>): boolean {
  const scope = clientScopes.get(context.prisma)
  const practice = data.practice as { connect?: { id?: string } } | undefined
  return Boolean(scope && context.session?.itemId && data.email === scope.email && data.name === scope.name
    && practice?.connect?.id === scope.practiceId && !data.role && !data.locations)
}
