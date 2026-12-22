import { randomUUID } from 'node:crypto'
import { samePath } from './paths.js'

export function trustQueue(edit) {
  const pending = []
  let closed = false
  function ask(root, signal) {
    if (closed || signal?.aborted) return Promise.resolve(false)
    let task = pending.find(item => samePath(item.root, root))
    if (!task) {
      const {promise,resolve} = Promise.withResolvers()
      const timer = setTimeout(() => task.finish(false), 90000)
      task = { root, id: randomUUID(), promise, waiting:0, busy:false, finish(value) {
        const idx = pending.indexOf(task)
        if (idx < 0) return
        clearTimeout(timer)
        pending.splice(idx, 1)
        resolve(value)
      }}
      pending.push(task)
    }
    task.waiting++
    const abort = () => { if (--task.waiting === 0) task.finish(false) }
    signal?.addEventListener('abort',abort,{once:true})
    return task.promise.then(ok => ok && !signal?.aborted).finally(() => signal?.removeEventListener('abort',abort))
  }
  function reply(body,status=200) {
    return Response.json(body,{status,headers:{'Cache-Control':'no-store'}})
  }
  async function fetch(request) {
    if (request.headers.get('x-project-plugins-ui') !== '1' || request.method !== 'POST') return reply({},403)
    const message = await request.json().catch(() => null)
    const task = pending[0]
    if (message?.choice === 'poll') return reply(task ? {id:task.id,root:task.root} : {})
    if (!task || task.busy || task.id !== message?.id) return reply({},409)
    const {choice} = message
    if (!['allow','deny','skip'].includes(choice)) return reply({},400)
    const {root} = task
    task.busy = true
    try {
      if (choice !== 'skip') await edit(current => {
        if (!pending.includes(task)) throw Error('Expired')
        const lists = {...current}
        for (const key of ['trustedRoots','untrustedRoots']) {
          lists[key] = (current[key] ?? []).filter(item => !samePath(item, root))
        }
        lists[choice === 'allow' ? 'trustedRoots' : 'untrustedRoots'].push(root)
        return lists
      })
      task.finish(choice === 'allow')
      return reply({ok:true})
    } catch { return reply({},503) }
    finally { task.busy = false }
  }
  return {ask,fetch,close(){ closed=true; for(const t of [...pending]) t.finish(false) }}
}
