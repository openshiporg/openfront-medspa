import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// Runs the real page function with a fixed clock; only its imports are doubles.
const { outputText } = ts.transpileModule(readFileSync(new URL('./AppointmentOperationsPage.tsx', import.meta.url), 'utf8'), {
  fileName: 'AppointmentOperationsPage.tsx',
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
});

const NEW_YORK = 'America/New_York';
const visit = (id, startTime, timezone = NEW_YORK) => ({ id, startTime, location: { timezone }, status: 'completed', services: [], lineItems: [] });

async function sections(appointments, now = '2026-12-26T17:00:00Z') {
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
  }
  const jsx = (type, props) => ({ type, props });
  const doubles = {
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'next/link': { __esModule: true, default: 'Link' },
    '@/features/platform/lib/queryParams': { statusFilter: (value) => value },
    '@/features/platform/components/medspa-ui': { pillClass: () => '' },
    '../actions/appointments': { getAppointmentOperations: async () => ({ appointments, counts: {}, availability: 'loaded', todayDate: '2026-12-26' }) },
    '@/features/dashboard/actions/auth': { getAuthenticatedUser: async () => ({ success: false }) },
    '@/features/dashboard/lib/sidebarAccess': { canOpenPlatformRoute: () => false },
    'lucide-react': {},
  };
  const exports = {};
  vm.runInNewContext(outputText, { exports, Date: Clock, require(name) {
    assert.ok(Object.hasOwn(doubles, name), name);
    return doubles[name];
  } });
  const found = [];
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node?.props) return;
    if (node.type === 'section') found.push([node.props['aria-label'], node.props.children[1].props.children.map((row) => row.props.appointment.id)]);
    else walk(node.props.children);
  };
  walk(await exports.AppointmentOperationsPage({ searchParams: Promise.resolve({ status: 'completed' }) }));
  return JSON.parse(JSON.stringify(found));
}

test('a visit from another year names its year', async () => {
  assert.deepEqual(await sections([visit('last-year', '2025-12-04T15:00:00Z'), visit('this-year', '2026-12-04T15:00:00Z')]), [
    ['Thursday, Dec 4, 2025', ['last-year']],
    ['Friday, Dec 4', ['this-year']],
  ]);
});

test('the same weekday and date in different years stay separate days', async () => {
  assert.deepEqual(await sections([visit('old', '2020-12-04T15:00:00Z'), visit('new', '2026-12-04T15:00:00Z')]), [
    ['Friday, Dec 4, 2020', ['old']],
    ['Friday, Dec 4', ['new']],
  ]);
});

test("this year's days keep the short heading and group in order", async () => {
  assert.deepEqual(await sections([visit('a', '2026-12-04T15:00:00Z'), visit('b', '2026-12-04T19:00:00Z'), visit('c', '2026-12-05T15:00:00Z')]), [
    ['Friday, Dec 4', ['a', 'b']],
    ['Saturday, Dec 5', ['c']],
  ]);
});

test("the year follows the practice's own midnight", async () => {
  const late = [visit('nye', '2027-01-01T02:00:00Z'), visit('new-year', '2027-01-01T15:00:00Z')];
  assert.deepEqual(await sections(late, '2027-01-01T03:00:00Z'), [['Thursday, Dec 31', ['nye']], ['Friday, Jan 1, 2027', ['new-year']]]);
  assert.deepEqual(await sections(late, '2027-01-01T06:00:00Z'), [['Thursday, Dec 31, 2026', ['nye']], ['Friday, Jan 1', ['new-year']]]);
});
