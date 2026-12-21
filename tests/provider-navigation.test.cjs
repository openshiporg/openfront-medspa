const test = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const service = { id: 'facial+1&2', name: 'Facial' };
const provider = { id: 'lee', user: { name: 'Lee' }, specializations: [service] };
const modules = {
  'react/jsx-runtime': require('react/jsx-runtime'), 'next/link': { default: 'a' },
  '../lib/data/services': { getServiceById: async () => ({ status: 'loaded', data: service }), getAllServices: async () => ({ status: 'loaded', data: [] }) },
  '../lib/data/providers': { getProvidersForService: async () => ({ status: 'loaded', data: [provider] }), getProviderById: async () => ({ status: 'loaded', data: provider }) },
  '../lib/data/storefrontReviews': { getStorefrontReviews: async () => [] },
  '../lib/format': { formatDuration: () => '', formatPrice: () => '', pad2: String },
  '../lib/images': { getStorefrontImageSrc: () => null, storefrontPhoto: () => ({}) },
};
function load(path) {
  const fileName = `features/storefront/${path}.tsx`;
  const { outputText, diagnostics } = ts.transpileModule(require('node:fs').readFileSync(fileName, 'utf8'), {
    fileName, reportDiagnostics: true,
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  assert.deepEqual(diagnostics.map(d => d.code), []);
  const out = {};
  Function('exports', 'require', outputText)(out, id => modules[id] || {});
  return out;
}
const { ProviderCard } = modules['../components/ProviderCard'] = load('components/ProviderCard');
const { ServiceDetailPage } = load('screens/ServiceDetailPage');
const { ProviderDetailPage } = load('screens/ProviderDetailPage');
function find(node, type) {
  if (Array.isArray(node)) return node.flatMap(child => find(child, type));
  if (!node?.props) return [];
  return node.type === type ? [node.props] : find(node.props.children, type);
}
async function back(search) {
  const page = await ProviderDetailPage({ params: Promise.resolve({ id: provider.id }), searchParams: Promise.resolve(search) });
  return find(page, 'a')[0];
}
test('Performed by → profile → original treatment', async () => {
  const page = await ServiceDetailPage({ params: Promise.resolve({ id: service.id }) });
  const [props] = find(page, ProviderCard);
  const url = new URL(ProviderCard(props).props.href, 'https://example.org');
  assert.equal(url.pathname, '/team/lee');
  const link = await back(Object.fromEntries(url.searchParams));
  assert.equal(link.href, '/services/facial%2B1%262');
  assert.match(link.children.join(''), /Facial/);
});
test('direct provider links return to directory', async () => {
  assert.equal((await back()).href, '/team');
  assert.equal(ProviderCard({ provider }).props.href, '/team/lee');
});
test('stale, repeated and external values never override directory fallback', async () => {
  for (const fromService of ['missing', [service.id, 'other'], '//example.org']) {
    assert.equal((await back({ fromService })).href, '/team');
  }
});
test('both card styles encode provider identifiers as one path segment', () => {
  for (const variant of ['default', 'compact']) {
    assert.equal(ProviderCard({ provider: { ...provider, id: 'lee?1#2' }, variant }).props.href, '/team/lee%3F1%232');
  }
});
test('unlinked cards stay unlinked', () => {
  assert.equal(ProviderCard({ provider, linked: false, fromService: service.id }).props.href, undefined);
});
