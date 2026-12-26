// Cordis answerers for 0.2.0-rc.2. Keep the SDK's stdin/stdout exclusively for JSON-RPC.
import { randomUUID } from 'node:crypto'

export const name = 'dsho-legacy-bridge'
export function apply(ctx) {
  if (!process.send) throw new Error('dsho legacy bridge requires a supervising process')
  const callbacks = new Map()
  const receive = ({ id, result }) => callbacks.get(id)?.(result)
  process.on('message', receive)
  ctx.on('dispose', () => {
    process.off('message', receive)
    for (const finish of callbacks.values()) finish(null)
  })
  function ask(method, request, params) {
    const id = randomUUID()
    const sessionId = request.agent.session.id
    return new Promise((resolve) => {
      const cancel = () => {
        callbacks.get(id)?.(null)
        if (process.connected) process.send({ method: 'withdraw', id })
      }
      callbacks.set(id, (result) => {
        callbacks.delete(id)
        request.signal?.removeEventListener('abort', cancel)
        resolve(result)
      })
      if (request.signal?.aborted) return cancel()
      request.signal?.addEventListener('abort', cancel, { once: true })
      process.send({ id, method, params: { sessionId, ...params } }, (err) => {
        if (err) callbacks.get(id)?.(null)
      })
    })
  }
  ctx.on('approval/request', async (request) => {
    const { toolName, callId, reason } = request
    const response = await ask('approval/request', request, { toolName, callId, reason })
    return response?.outcome ?? 'cancelled'
  })
  ctx.on('user-questions/request', async (request) => {
    const response = await ask('user-question/ask', request, { requestId: randomUUID(), questions: request.questions })
    if (!response?.answers) throw new Error('Question cancelled by supervisor')
    return response
  })
  process.send({ method: 'ready' })
}
