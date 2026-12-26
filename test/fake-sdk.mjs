import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'

assert.deepEqual(process.argv.slice(2), ['--profile', 'sdk'])
const emit = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
let sessionId, waitId, task, resume
const event = (type, data, session = sessionId) => emit({ method: 'session.event', params: { sessionId: session, event: { type, data } } })
const question = { id: 'color', question: 'Choose', options: [{ label: 'Red' }, { label: 'Blue' }] }
function finish(text) {
  event('assistant/message', { message: { content: [{ type: 'text', text }] } })
  event('step/end', { step: 1 })
  event('turn/end', { reason: { kind: 'completed' } })
  emit({ method: 'session.status', params: { sessionId, status: 'idle' } })
  if (waitId) emit({ id: waitId, result: {} })
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line)
  if (method === 'initialize') {
    assert.equal(params.approvalRequests, true)
    assert.equal(params.capabilities.userQuestions, true)
    if (process.env.FAKE_DSH_HANG) continue
    if (process.env.FAKE_DSH_DIE) process.exit(3)
    emit({ id, result: { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } } })
  } else if (method === 'session/resume') {
    resume = params
    emit({ id, result: {} })
  } else if (method === 'session/prompt') {
    sessionId = params.sessionId
    task = params.contentBlocks[0].text.trim().split('\n').at(-1)
    event('turn/start', { turn: 1 })
    if (task === 'legacy') finish('early idle')
    emit({ id, result: { messageId: 'message' } })
  } else if (method === 'session/wait') {
    if (task === 'legacy') {
      emit({ id, error: { code: -32603, message: 'unknown DeepSeek Harness SDK runtime method: session/wait' } })
      continue
    }
    waitId = id
    if (task === 'resume') {
      assert.equal(resume.sessionId, sessionId)
      finish(resume.permissionMode)
    } else if (task === 'question' || task === 'withdraw') {
      emit({ id: 'q', method: 'user-question/ask', params: { sessionId, requestId: 'r', questions: [question] } })
      if (task === 'withdraw') {
        emit({ method: 'user-question.cancelled', params: { requestId: 'r', sessionId } })
        finish('withdrawn')
      }
    } else if (task === 'approval') {
      emit({ method: 'subagent.started', params: { parentSessionId: sessionId, childSessionId: 'child' } })
      event('tool/call', { name: 'write', arguments: '{"file_path":"local.txt"}', callId: 'call' }, 'child')
      emit({ id: 2, method: 'approval/request', params: { sessionId: 'child', toolName: 'write', callId: 'call', reason: 'save' } })
    } else finish(process.env.DSH_PERMISSION_MODE)
  } else if (method === 'shutdown') {
    emit({ id, result: {} })
    break
  } else if (id === 'q') finish(result.cancelled ? 'dismissed' : result.answers[0].selected.join(','))
  else if (id === 2) finish(result.outcome)
}
