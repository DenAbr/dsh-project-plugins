import assert from 'node:assert/strict'
import { sep } from 'node:path'
import { trustQueue } from './lib/trust.js'
const root = process.platform === 'win32' ? 'D:/project' : '/tmp/project'
const variant = process.platform === 'win32' ? 'd:\\project\\' : '/tmp/project/'
let state={trustedRoots:['other', variant],untrustedRoots:[variant],extra:1}, fail=false
const queue=trustQueue(async change=>{if(fail) throw Error();state=change(state)})
const send=(choice,id)=>queue.fetch(new Request('http://localhost/api/project-plugins/trust',{method:'POST',headers:{'content-type':'application/json','x-project-plugins-ui':'1'},body:JSON.stringify({id,choice,root:'forged'})}))
for(const choice of ['deny','allow','skip']) {
  const before = structuredClone(state)
  const first=queue.ask(root), second=queue.ask(variant)
  const {id}=await (await send('poll')).json()
  assert.equal((await send(choice,'unknown')).status,409)
  fail=true
  if(choice!=='skip')assert.equal((await send(choice,id)).status,503)
  fail=false
  assert.equal((await send(choice,id)).status,200)
  assert.equal(await first,choice==='allow'); assert.equal(await second,choice==='allow')
  assert.equal((await send('poll')).status,200)
  assert.deepEqual(await (await send('poll')).json(),{})
  assert.equal((await send(choice,id)).status,409)
  const expected = choice === 'skip'
    ? before
    : {trustedRoots:choice==='deny'?['other']:['other',root],untrustedRoots:choice==='deny'?[root]:[],extra:1}
  assert.deepEqual(state, expected)
  state={trustedRoots:['other', root + sep],untrustedRoots:[variant],extra:1}
}
const pending=queue.ask(root); queue.close();assert.equal(await pending,false)
console.log('PASS profile decisions and stale requests')
