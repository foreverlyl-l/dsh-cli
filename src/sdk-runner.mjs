// One SDK process per job. Host requests remain live during every outbound RPC.
import { spawn } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { credentialEnv, dshCommand, modelSelection, readDshSettings } from './dsh.mjs'
import { fold, initialState } from './events.mjs'
import { createInteraction, readInteraction, validateResponse, withdraw } from './interactions.mjs'
import { extractEntries } from './profile.mjs'
import { jobDir, profileDir } from './paths.mjs'
import { TERMINAL, updateJob } from './store.mjs'
import { nowIso, readJson } from './util.mjs'
import { translate } from './web.mjs'

function sdkSpec(job) {
  const spec = dshCommand(['--profile', 'sdk'])
  const bin = spec.dsh.prefix.at(-1) ?? spec.cmd
  const pkg = existsSync(bin) && readJson(join(dirname(realpathSync(bin)), '..', 'package.json'), null)
  const legacy = pkg?.name === '@deepseek-ai/dsh' && pkg.version === '0.2.0-rc.2'
  if (legacy) {
    if (job.resume) throw new Error('SDK resume requires a newer Harness (tested with 0.3.0-rc.5 and 0.4.0-rc.1)')
    const patch = join(jobDir(job.id), 'sdk.patch.yml')
    writeFileSync(patch, JSON.stringify([{ insert: [
      { id: 'dsho-legacy', name: fileURLToPath(new URL('./legacy-bridge.mjs', import.meta.url)) },
      { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
    ] }]))
    spec.args.push('--patch', patch)
  }
  const env = { ...credentialEnv(), ...spec.env, DSHO_JOB: '1', DSH_PERMISSION_MODE: job.access ?? 'workspace-write' }
  // The SDK requires an explicit route even when the profile has a default.
  const settings = readDshSettings()
  const patch = join(profileDir('sdk'), 'cordis.patch.yml')
  if (!settings['agent-default-model'] && existsSync(patch)) {
    const route = extractEntries(readFileSync(patch, 'utf8'), ['agent-default-model']).at(-1)?.config
    if (typeof route?.provider === 'string' && typeof route.model === 'string') {
      settings['agent-default-model'] = { provider: route.provider, model: route.model }
    }
  }
  return { ...spec, env, legacy, selection: modelSelection(job, settings) }
}

export async function runSdk(job, { activeChildren, killGroup, cancelMarker, readTask, writeResult }) {
  const { id, cwd } = job
  const dir = jobDir(id)
  const cancelled = () => existsSync(cancelMarker(id))
  if (TERMINAL.has(job.status)) return job
  if (cancelled()) return updateJob(id, { status: 'cancelled', endedAt: nowIso() })
  let spec, child
  try {
    mkdirSync(cwd, { recursive: true })
    spec = sdkSpec(job)
    const fd = openSync(join(dir, 'stderr.log'), 'a', 0o600)
    try {
      child = spawn(spec.cmd, spec.args, { cwd, env: spec.env, detached: true, windowsHide: true,
        stdio: ['pipe', 'pipe', fd, ...(spec.legacy ? ['ipc'] : [])] })
    } finally { closeSync(fd) }
  } catch (err) {
    return updateJob(id, { status: 'failed', error: err.message, endedAt: nowIso() })
  }
  activeChildren.set(id, child)
  updateJob(id, { status: 'running', ownerPid: process.pid, dshPid: child.pid ?? null, profile: 'sdk', startedAt: nowIso(),
    approvalMode: spec.legacy ? 'legacy-bridge' : 'sdk-requested' })
  const sessionId = job.resume ?? 'session-' + id
  const state = initialState()
  const ctx = {}
  const sessions = new Set([sessionId])
  const calls = new Map()
  const interactions = new Map()
  const pending = new Map()
  const idle = Promise.withResolvers()
  const ready = Promise.withResolvers()
  const closed = Promise.withResolvers()
  let seq = 0, lastWrite = 0
  let timedOut = false, prompting = false, closing = false, failure = null
  const progress = () => ({ progress: { steps: state.steps, toolCalls: state.toolCalls, lastTool: state.lastTool, lastActivityAt: nowIso() }, usage: state.usage })
  function record(event) {
    appendFileSync(join(dir, 'events.jsonl'), JSON.stringify(event) + '\n', { mode: 0o600 })
    fold(state, event)
  }
  function send(frame) {
    if (!child.stdin.writable) throw new Error('SDK input closed')
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  }
  function request(method, params) {
    if (failure) throw failure
    const rpc = Promise.withResolvers()
    send({ id: ++seq, method, params })
    pending.set(seq, rpc)
    return rpc.promise
  }
  function fail(err) {
    failure ??= err
    for (const rpc of pending.values()) rpc.reject(failure)
    pending.clear()
    idle.resolve()
    ready.resolve()
  }
  function discard(key) {
    const item = interactions.get(key)
    if (item) withdraw(item)
    interactions.delete(key)
  }
  function handle({ id: key, method, params: p, result, error }, ipc = false) {
    if (failure || closing) return
    if (ipc && method === 'ready') return ready.resolve()
    if (ipc && method === 'withdraw') return discard(key)
    if (!method) {
      const rpc = pending.get(key)
      if (!rpc) return
      pending.delete(key)
      if (error) rpc.reject(Object.assign(new Error(error.message), { code: error.code }))
      else rpc.resolve(result)
      return
    }
    if (key !== undefined) {
      const type = method === 'approval/request' ? 'approval' : method === 'user-question/ask' ? 'question' : null
      if (!type) return send({ id: key, error: { code: -32601, message: 'Unsupported request' } })
      if (!sessions.has(p?.sessionId) || interactions.has(key) || (type === 'approval' ? !p.toolName : !p.questions?.length)) {
        throw new Error('Invalid or unrelated SDK interaction')
      }
      const call = calls.get(JSON.stringify([p.sessionId, p.callId]))
      const input = call && call.tool === p.toolName ? call.input : p.input
      const item = createInteraction(id, type, { ...p, input })
      interactions.set(key, item)
      updateJob(id, { ...progress(), approvalMode: ipc ? 'legacy-bridge' : 'sdk' })
      return
    }
    if (method === 'subagent.started' && sessions.has(p.parentSessionId)) sessions.add(p.childSessionId)
    if (method === 'subagent.finished') {
      sessions.delete(p.childSessionId)
      for (const [key, item] of interactions) if (item.request.sessionId === p.childSessionId) discard(key)
    }
    if (method === 'user-question.cancelled') {
      for (const [key, item] of interactions) {
        if (item.type === 'question' && item.request.sessionId === p.sessionId && item.request.requestId === p.requestId) discard(key)
      }
    }
    if (!sessions.has(p?.sessionId) || !prompting) return
    if (method === 'session.status' && p.sessionId === sessionId && p.status === 'idle' && state.turnEnd) idle.resolve()
    if (method !== 'session.event' || !p.event) return
    const root = p.sessionId === sessionId
    if (!root && !['tool/call', 'tool/result'].includes(p.event.type)) return
    for (const event of translate(p.event, ctx)) {
      const callKey = JSON.stringify([p.sessionId, event.callId])
      if (event.type === 'tool_call' && event.callId) calls.set(callKey, event)
      if (event.type === 'tool_result' && event.callId) {
        calls.delete(callKey)
        for (const [key, item] of interactions) {
          if (item.request.sessionId === p.sessionId && item.request.callId === event.callId) discard(key)
        }
      }
      if (root) record(event)
    }
    if (Date.now() - lastWrite >= 1000) {
      lastWrite = Date.now()
      updateJob(id, progress())
    }
  }
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    let frame
    try { frame = JSON.parse(line) } catch { return }
    try { if (frame?.jsonrpc === '2.0') handle(frame) } catch (err) { fail(err) }
  })
  if (spec.legacy) child.on('message', frame => {
    try { handle(frame, true) } catch (err) { fail(err) }
  })
  child.stdin.on('error', fail)
  child.on('error', fail)
  child.on('close', code => {
    closed.resolve()
    fail(new Error('SDK exited (' + code + '). Check the sdk profile and dsho logs ' + id + ' --stderr'))
  })
  const timeout = setTimeout(() => {
    timedOut = true
    fail(new Error('timed out after ' + job.timeoutSec + 's'))
  }, job.timeoutSec * 1000)
  const poll = setInterval(() => {
    try {
      if (cancelled()) return fail(new Error('cancelled'))
      for (const [key, item] of interactions) {
        const current = readInteraction(id, item.id)
        if (current?.status === 'pending') continue
        if (current?.status !== 'answered') throw new Error('Lost SDK interaction')
        const result = validateResponse(item, current.response)
        if (spec.legacy) child.send({ id: key, result })
        else send({ id: key, result })
        interactions.delete(key)
      }
    } catch (err) { fail(err) }
  }, 100)
  let error = null
  try {
    const init = await request('initialize', { cwd, ...spec.selection, approvalRequests: true, capabilities: { userQuestions: true } })
    if (init?.serverInfo?.name !== 'deepseek-harness-sdk-runtime') throw new Error('Unexpected SDK runtime identity')
    if (spec.legacy) {
      const limit = setTimeout(() => fail(new Error('SDK did not load the legacy answerers')), 5000)
      await ready.promise
      clearTimeout(limit)
    }
    if (job.resume) await request('session/resume', { sessionId, permissionMode: spec.env.DSH_PERMISSION_MODE })
    if (cancelled()) throw new Error('cancelled')
    prompting = true
    record({ type: 'session', sessionId, cwd })
    const receipt = await request('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text: readTask(id) }] })
    if (!receipt?.messageId) throw new Error('SDK did not acknowledge the prompt')
    updateJob(id, { sessionId })
    try { await request('session/wait', { sessionId }) } catch (err) {
      if (err.code !== -32601 && !/unknown (?:DeepSeek Harness SDK runtime )?method: session\/wait/i.test(err.message)) throw err
      await idle.promise
      if (failure) throw failure
    }
    if (state.turnEnd !== 'completed') throw new Error(state.error || 'No completed SDK turn')
  } catch (err) {
    error = err.message || 'SDK failed'
  } finally {
    clearTimeout(timeout)
    clearInterval(poll)
    closing = true
    for (const key of interactions.keys()) {
      try { discard(key) } catch (err) { error ??= err.message }
    }
    const kill = signal => {
      if (child.exitCode === null && child.signalCode === null) killGroup(child.pid, signal)
    }
    if (failure || cancelled()) kill('SIGTERM')
    else {
      try { send({ id: ++seq, method: 'shutdown' }) } catch {}
      child.stdin.end()
    }
    const force = setTimeout(() => kill('SIGKILL'), 3000)
    await closed.promise
    clearTimeout(force)
    activeChildren.delete(id)
  }
  const status = cancelled() ? 'cancelled' : timedOut ? 'timeout' : error ? 'failed' : 'done'
  writeResult(dir, state, status)
  return updateJob(id, { status, error: status === 'cancelled' ? null : error, exitCode: status === 'done' ? 0 : 1,
    dshPid: null, turnEnd: state.turnEnd, endedAt: nowIso(), ...progress() })
}
