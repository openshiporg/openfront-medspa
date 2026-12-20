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

// Exercise local calendar state only. No booking, provider, or availability calls.
function section(start, end) {
  const from = page.indexOf(start), to = page.indexOf(end, from + start.length)
  assert.ok(from >= 0 && to > from)
  return page.slice(from, to)
}
const pickerCode = [
  section('function localDateKey', 'const STEPS'),
  section('  const [selectedProvider,', '  const [clientInfo,'),
  section('  const [availableSlots,', '  const [submitting,'),
  section('  const provider = providers.find', '  const orderedProviders'),
  section('  function handleDateSelect', '  const handleSubmit ='),
  'return { selectedDate, selectedTime, availableSlots, handleDateSelect, handleDateTimeConfirm, button: (',
  section('<button type="button" onClick={handleDateTimeConfirm}', '</button>') + '</button>) }',
].join('\n')
const picker = ts.transpileModule('export function render() {\n' + pickerCode + '\n}', {
  fileName: 'calendar.tsx', reportDiagnostics: true,
  compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX},
})
assert.deepEqual(picker.diagnostics, [])
const instant = '2032-02-29T17:00:00.000Z'
const opening = {startTime: instant, label: '11:00 AM'}
function calendar({date='2032-02-29', time=instant, slots=[opening], loading=false} = {}) {
  const exports = {}, steps = [], state = [], names = ['provider','date','time','slots','loading']
  let index = 0
  function useState(initial) {
    const i = index++
    if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial
    return [state[i], update => { state[i] = typeof update === 'function' ? update(state[i]) : update }]
  }
  const ports = { ArrowRight:'span', useState, preselectedProvider:'p', providers:[{id:'p'}],
    providerLoadStatus:'loaded', searchParams:{get:name=>({date,time})[name]},
    setStep:value=>steps.push(value), setError:()=>{} }
  Function('exports','require',...Object.keys(ports),picker.outputText)(exports,require,...Object.values(ports))
  function read() { index=0;const model=exports.render();assert.equal(index,names.length);return model }
  read(); state[names.indexOf('slots')]=slots; state[names.indexOf('loading')]=loading
  return {read,steps}
}
test('same-day press retains openings and exact selected time',()=>{
  const {read}=calendar(); const first=read()
  first.handleDateSelect(new Date(2032,1,29))
  assert.equal(read().selectedDate,first.selectedDate)
  assert.deepEqual(read().availableSlots,[opening]);assert.equal(read().selectedTime,instant)
})
test('same calendar day with a different clock does not wipe unpicked times',()=>{
  const {read}=calendar({time:null});read().handleDateSelect(new Date(2032,1,29,12))
  assert.deepEqual(read().availableSlots,[opening]);assert.equal(read().selectedTime,null)
})
test('new day clears the old selection and blocks Continue',()=>{
  const {read,steps}=calendar();read().handleDateSelect(new Date(2032,2,1))
  const next=read();assert.equal(next.selectedDate.getDate(),1);assert.equal(next.selectedTime,null)
  assert.deepEqual(next.availableSlots,[]);assert.equal(next.button.props.disabled,true)
  next.handleDateTimeConfirm();assert.deepEqual(steps,[])
})
for (const date of ['2031-02-29','2032-02-30','2032-04-31','2032-13-01','2032-01-00']) {
  test('impossible link does not roll to another day: '+date,()=>{
    const {read}=calendar({date});assert.equal(read().selectedDate,undefined);assert.equal(read().selectedTime,null)
  })
}
for (const [name,opts] of Object.entries({
  loading:{loading:true}, unverified:{slots:[]}, 'same label but different instant':{slots:[{...opening,startTime:'2032-02-29T18:00:00.000Z'}]},
})) test(name+' cannot advance a handoff',()=>{
  const {read,steps}=calendar(opts), model=read();model.handleDateTimeConfirm()
  assert.deepEqual(steps,[]);assert.equal(model.button.props.disabled,true)
})
test('verified leap-day handoff still advances',()=>{
  const {read,steps}=calendar(), model=read();assert.equal(model.selectedDate.getDate(),29)
  assert.equal(model.button.props.disabled,false);model.button.props.onClick();assert.deepEqual(steps,[4])
})
