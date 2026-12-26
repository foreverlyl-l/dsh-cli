import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { sandbox } from './helpers.mjs'
import { validateResponse } from '../src/interactions.mjs'
import { translate } from '../src/web.mjs'
import { apply } from '../src/plugin.mjs'

const world = (t, env) => sandbox(t, { DSHO_DSH_CMD: fileURLToPath(new URL('./fake-sdk.mjs', import.meta.url)), ...env })
const start = (s, task, ...opts) => s.run(['run', '--supervise', '--wait', '--json', ...opts, task])
const wait = (s, id) => s.run(['wait', id, '--json'])

test('supervised wait yields the question and invalid choices leave it pending', async t => {
  const s = world(t)
  const r = await start(s, 'question')
  assert.equal(r.code, 4, r.out)
  assert.equal(r.json.needsInput, true)
  const { id, jobId } = r.json.interactions[0]
  assert.equal(r.json.job.pendingInteractions, 1)
  assert.equal((await s.run(['approve', jobId, id, '--decision', 'allow-once'])).code, 2)
  for (const selected of [['Green'], ['Red', 'Blue']]) {
    const bad = await s.run(['answer', jobId, id, '--answers', JSON.stringify([{ id: 'color', selected }])])
    assert.equal(bad.code, 2)
  }
  assert.equal((await wait(s, jobId)).json.interactions[0].id, id)
  const answer = await s.run(['answer', jobId, id], { input: '[{"id":"color","selected":["Blue"]}]' })
  assert.equal(answer.code, 0, answer.err)
  const done = (await wait(s, jobId)).json.jobs[0]
  assert.equal(done.result, 'Blue')
  assert.equal(readFileSync(done.resultFile, 'utf8'), 'Blue')
  assert.ok(!existsSync(join(dirname(done.eventsFile), 'sdk-rpc.jsonl')))
})

test('concurrent decisions on a child approval commit once and match the reply received', async t => {
  const s = world(t)
  const { json } = await start(s, 'approval')
  const { id, jobId, request } = json.interactions[0]
  assert.equal(request.input.file_path, 'local.txt')
  assert.equal(request.sessionId, 'child')
  assert.equal((await s.run(['approve', jobId, id])).code, 2)
  assert.equal((await s.run(['answer', jobId, id, '--answers', '{"outcome":"allowed-once"}'])).code, 2)
  const decisions = await Promise.all(['allow-once', 'reject'].map(choice => s.run(['approve', jobId, id, '--decision', choice, '--json'])))
  assert.deepEqual(decisions.map(r => r.code).sort(), [0, 3])
  const result = (await wait(s, jobId)).json.jobs[0].result
  assert.equal(result, decisions[0].code === 0 ? 'allowed-once' : 'rejected')
  assert.equal((await s.run(['approve', jobId, id, '--decision', 'allow-once'])).code, 3)
})

test('batch lists requests, cancellation withdraws them and refuses late decisions', async t => {
  const s = world(t)
  const batch = await s.run(['batch', '-b', 'sdk', '--task', 'approval', '--task', 'question', '--json'])
  const ref = batch.json.batch.id
  const items = await s.until(async () => {
    const list = (await s.run(['interactions', ref, '--pending', '--json'])).json.interactions
    return list.length === 2 && list
  })
  assert.equal((await s.run(['cancel', ref, '--json'])).json.jobs.every(j => j.status === 'cancelled'), true)
  assert.deepEqual((await s.run(['interactions', ref, '--pending', '--json'])).json.interactions, [])
  assert.equal((await s.run(['approve', items[0].jobId, items[0].id, '--decision', 'allow-once'])).code, 3)
})

test('runtime withdrawal and explicit dismissal do not fabricate answers', async t => {
  const s = world(t)
  const r = await start(s, 'withdraw')
  assert.equal(r.json.result, 'withdrawn')
  assert.equal((await s.run(['interactions', r.json.job.id, '--json'])).json.interactions[0].status, 'cancelled')
  const { id, jobId } = (await start(s, 'question')).json.interactions[0]
  await s.run(['answer', jobId, id, '--answers', '{"cancelled":true}'])
  assert.equal((await wait(s, jobId)).json.jobs[0].result, 'dismissed')
})

test('access reaches new and restored SDK sessions and old runtimes may idle before the receipt', async t => {
  const s = world(t)
  const first = await start(s, 'mode', '--access', 'read-only')
  assert.equal(first.json.result, 'read-only')
  const next = await s.run(['continue', first.json.job.id, '--access', 'workspace-write', '-w', '--json', 'resume'])
  assert.equal(next.json.result, 'workspace-write')
  assert.equal(next.json.job.sessionId, first.json.job.sessionId)
  assert.equal((await start(s, 'legacy')).json.result, 'early idle')
})

test('dead or stuck initialization and unanswered approvals terminate without fallback', async t => {
  const s = world(t)
  s.env.FAKE_DSH_DIE = '1'
  assert.equal((await start(s, 'die')).json.job.status, 'failed')
  delete s.env.FAKE_DSH_DIE
  s.env.FAKE_DSH_HANG = '1'
  assert.equal((await start(s, 'hang', '-t', '1s')).json.job.status, 'timeout')
  delete s.env.FAKE_DSH_HANG
  const { job } = (await start(s, 'approval', '-t', '2s')).json
  await s.until(() => s.jobFile(job.id)?.status === 'timeout')
  assert.equal((await wait(s, job.id)).json.jobs[0].pendingInteractions, 0)
})

test('multi-select and custom answers use every id exactly once', () => {
  const item = { type: 'question', request: { questions: [{ id: 'pick', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }, { id: 'name' }] } }
  const response = { answers: [{ id: 'name', selected: [], custom: 'Ink' }, { id: 'pick', selected: ['A', 'B'] }] }
  assert.deepEqual(validateResponse(item, response), response)
  assert.throws(() => validateResponse(item, { answers: [response.answers[0], response.answers[0]] }))
  assert.throws(() => validateResponse(item, { cancelled: true, ...response }))
})

test('DSH bundle points at its own executable and tool errors survive translation', () => {
  let skill
  apply({ skills: { register: value => { skill = value } } })
  assert.equal(skill.name, 'quillos-supervisor')
  assert.match(skill.content, /bin\/dsho\.mjs/)
  const [result] = translate({ type: 'tool/result', data: { message: { isError: true, content: [] } } }, {})
  assert.equal(result.status, 'failed')
})
