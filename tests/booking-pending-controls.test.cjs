const test = require('node:test')
const assert = require('node:assert/strict')
const ts = require('typescript')
const page = require('node:fs').readFileSync('features/storefront/screens/BookingPage.tsx', 'utf8')
// Compile only the Time button and four controls, never the booking action.
const lines = page.split('\n').filter(line => line.includes('<ArrowLeft />Time</button>') || /<(input|textarea) id="booking-(name|email|phone|notes)"/.test(line))
assert.equal(lines.length, 5)
const parsed = ts.transpileModule('export const controls = (submitting, clientInfo, setClientInfo, setStep) => [' + lines.join(',\n') + ']', {
  fileName: 'controls.tsx', reportDiagnostics: true,
  compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX},
})
assert.deepEqual(parsed.diagnostics, [])
const out = {}
Function('exports', 'require', 'ArrowLeft', parsed.outputText)(out, require, 'span')
function view(pending) {
  const state = {step:4, fields:{name:'A', email:'B', phone:'C', notes:'D'}}
  const [track,...inputs] = out.controls(pending, state.fields, fields=>state.fields=fields, step=>state.step=step)
  return {state, back:track.props.children.props, inputs:inputs.map(i=>i.props)}
}
test('time navigation waits for the pending request', () => {
  assert.equal(view(true).back.disabled, true)
})
test('all four submitted values stay visible and read-only while pending', () => {
  const {state,inputs} = view(true)
  assert.deepEqual(inputs.map(f=>f.value),Object.values(state.fields))
  assert.deepEqual(inputs.map(f=>f.readOnly),[true,true,true,true])
})
test('idle fields are editable and Time returns to step three', () => {
  const {state,back,inputs} = view(false)
  assert.ok(!back.disabled && inputs.every(f=>!f.readOnly))
  inputs[0].onChange({target:{value:'edited'}})
  assert.equal(state.fields.name,'edited')
  back.onClick()
  assert.equal(state.step,3)
})
