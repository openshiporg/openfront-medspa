import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canOpenPlatformRoute, visiblePlatformItems } from './sidebarAccess'

const front = { role: { canAccessDashboard: true, canSchedule: true } }
const owner = { role: { canAccessDashboard: true, canManageFinance: true, canViewReports: true, canManageIntegrations: true, canManagePractice: true, canManagePeople: true, canManageSensitiveRecords: true } }

  test('404s role-blocked sections and keeps open ones', () => {
    for (const slug of ['payments', 'commissions', 'reports', 'integrations', 'storefront', 'staff', 'privacy']) {
      assert.equal(canOpenPlatformRoute(slug, front), false)
      assert.equal(canOpenPlatformRoute(slug, owner), true)
    }
    assert.equal(canOpenPlatformRoute('appointments', front), true)
    assert.equal(canOpenPlatformRoute('checkout', front), false)
    assert.equal(canOpenPlatformRoute('checkout', owner), true)
    assert.equal(canOpenPlatformRoute('appointments/plans', front), false)
    assert.equal(canOpenPlatformRoute('appointments/plans', { role: { canAccessDashboard: true, canManageClinical: true } }), true)
  })
  test('pages whose data needs another flag follow the server rule', () => {
    const clinical = { role: { canAccessDashboard: true, canSchedule: true, canReadClients: true, canManageClinical: true } }
    const billing = { role: { canAccessDashboard: true, canReadClients: true, canManageFinance: true, canViewReports: true } }
    const manager = { role: { canAccessDashboard: true, canSchedule: true, canManagePractice: true, canManageCommunications: true } }
    assert.equal(canOpenPlatformRoute('reviews', clinical), false)
    assert.equal(canOpenPlatformRoute('reviews', billing), false)
    assert.equal(canOpenPlatformRoute('reviews', manager), true)
    assert.equal(canOpenPlatformRoute('reviews', { role: { canManagePractice: true } }), true)
    assert.equal(canOpenPlatformRoute('engagement', billing), false)
    assert.equal(canOpenPlatformRoute('resources', billing), false)
    assert.equal(canOpenPlatformRoute('engagement', front), true)
    assert.equal(canOpenPlatformRoute('resources', clinical), true)
  })
  test('hides blocked links from the sidebar', () => {
    const items = [{ href: '/dashboard/platform/payments' }, { href: '/dashboard/platform/appointments' }]
    assert.deepEqual(visiblePlatformItems(items, [], front), [items[1]])
    assert.deepEqual(visiblePlatformItems(items, [], owner), items)
  })
