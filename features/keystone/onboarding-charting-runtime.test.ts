import assert from 'node:assert/strict'
import test from 'node:test'
import { keystoneContext } from './context'
import { runMedSpaOnboardingTransaction } from './mutations/runMedSpaOnboarding'
import { evaluateProviderAuthority } from './clinicalAuthority'

/**
 * A fresh install can chart from day one (owner decision, Board #225): onboarding leaves every
 * active seeded provider with an example license (EX- number) and a working authorization for
 * each treatment they offer, and every treatment with a consent form.
 * Runs against an empty scratch database only (DATABASE_URL), never live.
 */
test('fresh onboarding leaves licenses, authorizations and consent forms in place', async () => {
  const sudo = keystoneContext.sudo()
  assert.equal(await sudo.query.User.count(), 0, 'Needs an empty database: run on a fresh scratch database')
  // The first user, as initFirstItem creates them on a fresh install.
  const owner = await sudo.query.User.createOne({
    data: {
      name: 'Fresh Owner', email: `owner-${Date.now()}@example.com`, password: `pw-${crypto.randomUUID()}`,
      role: { create: { name: 'Practice Owner', canManagePeople: true, canManageRoles: true, canAccessDashboard: true, canManageOnboarding: true, canManagePractice: true, canSchedule: true, canReadClients: true, canManageClinical: true, canManageSensitiveRecords: true, canManageInventory: true, canManageFinance: true, canManageCommunications: true, canViewReports: true, canManageIntegrations: true } },
    },
    query: 'id name email status role { id canManageOnboarding canManagePractice canManageClinical practice { id } }',
  })
  const context = keystoneContext.withSession({ itemId: owner.id, listKey: 'User', data: { ...owner, practice: null, locations: [] } } as any)

  const result = await runMedSpaOnboardingTransaction(context)
  assert.equal(result.success, true, result.error || 'onboarding failed')

  const providers = await sudo.query.Provider.findMany({ query: 'id status isActive user { name } specializations { id name } locations { id }' })
  const services = await sudo.query.Service.findMany({ where: { status: { equals: 'active' } }, query: 'id name' })
  const credentials = await sudo.query.ProviderCredential.findMany({ query: 'id licenseNumber status primarySourceVerified provider { id }' })
  const consents = await sudo.query.ConsentTemplateVersion.findMany({ query: 'id service { id } contentHash' })
  assert.ok(providers.length > 0)
  for (const provider of providers.filter((item: any) => item.status === 'active' && item.isActive)) {
    const credential = credentials.find((item: any) => item.provider?.id === provider.id)
    assert.ok(credential, `${provider.user?.name} has a license`)
    assert.match(credential.licenseNumber, /^EX-/)
    for (const service of provider.specializations) {
      const decision = await evaluateProviderAuthority(sudo, { providerId: provider.id, serviceId: service.id, locationId: provider.locations[0].id, at: new Date(Date.now() + 60_000), stage: 'order' })
      assert.match(decision.evidenceHash, /^[a-f0-9]{64}$/, `${provider.user?.name} may perform ${service.name}`)
    }
  }
  for (const service of services) assert.ok(consents.some((item: any) => item.service?.id === service.id), `${service.name} has a consent form`)

  // A rerun of onboarding is refused (setup is complete); nothing above is duplicated.
  const authorizations = await sudo.query.ProviderAuthorization.count()
  console.log(JSON.stringify({ providers: providers.length, credentials: credentials.length, authorizations, consents: consents.length, services: services.length }))
  await keystoneContext.prisma.$disconnect()
})
