// node --test tests/category-filter.test.cjs (from the repository root)
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
const { buildSchema, parse, validate, valueFromASTUntyped } = require('graphql')
const schema = buildSchema(fs.readFileSync('schema.graphql', 'utf8'))

function load(name, modules = {}) {
  const fileName = `features/storefront/lib/data/${name}.ts`
  const { outputText, diagnostics } = ts.transpileModule(fs.readFileSync(fileName, 'utf8'), {
    fileName, reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  assert.deepEqual(diagnostics, [])
  const exports = {}
  Function('exports', 'require', outputText)(exports, id => modules[id])
  return exports
}
const practice = { slug: 'north', isActive: true, storefrontSetting: { isPublished: true,
  primaryLocation: { isActive: true, practice: { slug: 'north', isActive: true } } } }
const service = (id, extra) => ({ id, name: id, createdAt: '2026-01-01', practice, status: 'active', isPublic: true, ...extra })
const category = (id, services, extra) => ({ id, name: id, practice, services, isVisible: true, ...extra })

// Apply the actual GraphQL predicates to visible rows before the requested limit.
// A practice manager can read empty categories; the public page still needs populated ones.
function matches(row, where) {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'equals') return row === value
    if (key === 'some') return row.some(child => matches(child, value))
    return matches(row[key], value)
  })
}
const args = (node, variables) => Object.fromEntries(node.arguments.map(arg => [arg.name.value, valueFromASTUntyped(arg.value, variables)]))
async function catalog(rows, other = []) {
  const all = rows.flatMap(row => row.services).concat(other)
  const medspaClient = { async request(source, variables) {
    const doc = parse(source)
    assert.deepEqual(validate(schema, doc).map(error => error.message), [])
    const op = doc.definitions.find(def => def.kind === 'OperationDefinition')
    if (op.name.value === 'PublicServicePresentation') {
      return { storefrontServices: variables.ids.map(id => all.find(item => item.id === id)) }
    }
    const parent = op.selectionSet.selections.find(node => node.name.value === 'serviceCategories')
    const child = parent.selectionSet.selections.find(node => node.name.value === 'services')
    const outer = args(parent, variables), inner = args(child, variables)
    assert.equal(outer.take, 50); assert.equal(inner.take, 50)
    return {
      serviceCategories: rows.filter(row => matches(row, outer.where)).slice(0, outer.take).map(row => ({
        ...row, services: row.services.filter(item => matches(item, inner.where)).slice(0, inner.take),
      })),
      uncategorizedServices: other,
    }
  } }
  const api = load('services', {
    'graphql-request': { gql: (parts, ...values) => String.raw({ raw: parts }, ...values) },
    react: { cache: fn => fn }, '../config': { medspaClient }, './practice': { practiceSlug: async () => 'north' },
    './serviceCatalogResult': load('serviceCatalogResult'),
  })
  const result = await api.getServicesGroupedByCategory()
  assert.equal(result.status, 'loaded')
  return result.data.map(group => [group.id, group.services.map(item => item.id)])
}
for (const [label, make] of [
  ['empty', () => []], ['inactive', id => [service(id, { status: 'inactive' })]],
  ['private', id => [service(id, { isPublic: false })]],
  ['other practice', id => [service(id, { practice: { ...practice, slug: 'south' } })]],
]) {
  test(`${label} rows cannot crowd the first populated category out of the page`, async () => {
    const rows = Array.from({ length: 50 }, (_, i) => category(`c${i}`, make(`s${i}`)))
    rows.push(category('visible', [service('listed')]))
    assert.deepEqual(await catalog(rows), [['visible', ['listed']]])
  })
}
test('hidden and foreign categories stay excluded; mixed children retain only public treatments', async () => {
  assert.deepEqual(await catalog([
    category('hidden', [service('one')], { isVisible: false }),
    category('other', [service('two')], { practice: { ...practice, slug: 'south' } }),
    category('mixed', [service('private', { isPublic: false }), service('three')]),
  ]), [['mixed', ['three']]])
})
test('the existing limit still applies to populated categories', async () => {
  const rows = Array.from({ length: 51 }, (_, i) => category(`c${i}`, [service(`s${i}`)]))
  const groups = await catalog(rows)
  assert.equal(groups.length, 50); assert.ok(!groups.some(([id]) => id === 'c50'))
})
test('first-treatment ordering and uncategorized fallback remain intact', async () => {
  assert.deepEqual(await catalog([category('b', [service('B')]), category('a', [service('A')])], [service('Z')]),
    [['a', ['A']], ['b', ['B']], ['published-services', ['Z']]])
})
test('no matching categories is a loaded empty catalog', async () => {
  assert.deepEqual(await catalog([category('empty', [])]), [])
})
