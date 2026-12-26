// One immutable request and one atomic decision per interaction. Multiple CLI
// processes can race to answer while the runner is handling a withdrawal.
import { existsSync, mkdirSync, readdirSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { jobDir } from './paths.mjs'
import { readJob } from './store.mjs'
import { DshoError, newId, nowIso, readJson, writeJsonAtomic } from './util.mjs'

const directory = (jobId) => join(jobDir(jobId), 'interactions')
const file = (jobId, id) => join(directory(jobId), id + '.json')
export const readInteraction = (jobId, id) => readJson(file(jobId, id), null)

export function createInteraction(jobId, type, request) {
  const item = { id: newId('i'), jobId, type, status: 'pending', request, response: null, createdAt: nowIso(), resolvedAt: null }
  mkdirSync(directory(jobId), { recursive: true, mode: 0o700 })
  writeJsonAtomic(file(jobId, item.id), item)
  return item
}

function live(jobId) {
  return !existsSync(join(jobDir(jobId), 'cancel')) && readJob(jobId)?.status === 'running'
}

export function listInteractions(jobId, { pendingOnly = false } = {}) {
  if (!existsSync(directory(jobId))) return []
  const running = live(jobId)
  return readdirSync(directory(jobId)).filter(name => /^i-[a-z0-9]+.json$/.test(name))
    .map(name => readJson(join(directory(jobId), name)))
    .map(item => !running && item.status === 'pending' ? { ...item, status: 'cancelled' } : item)
    .filter(item => !pendingOnly || item.status === 'pending')
    .sort((a, b) => a.id.localeCompare(b.id))
}

export const pendingInteractionCount = jobId => listInteractions(jobId, { pendingOnly: true }).length

function requireValid(condition, message) {
  if (!condition) throw new DshoError(message, 2)
}

// Validate before consuming the request and again at the transport boundary.
export function validateResponse(item, response) {
  if (item.type === 'approval') {
    requireValid(['allowed-once', 'rejected', 'cancelled'].includes(response?.outcome), 'Invalid approval decision')
    return { outcome: response.outcome }
  }
  if (response?.cancelled === true && Object.keys(response).length === 1) return { cancelled: true }
  const questions = new Map(item.request.questions.map(q => [q.id, q]))
  requireValid(Array.isArray(response?.answers) && !('cancelled' in response) && response.answers.length === questions.size, 'Answer every question exactly once or send {"cancelled":true}')
  const answers = response.answers.map(answer => {
    const q = questions.get(answer?.id)
    requireValid(q, 'Unknown or duplicate question id')
    questions.delete(q.id)
    const { selected, custom } = answer
    requireValid(Array.isArray(selected) && selected.every(s => typeof s === 'string') && new Set(selected).size === selected.length, 'selected must be an array of distinct labels')
    requireValid(q.multiSelect || selected.length <= 1, 'Choose at most one label for ' + q.id)
    requireValid(selected.every(s => q.options?.some(option => option.label === s)), 'Unknown option for ' + q.id + '. Use custom for free text.')
    requireValid(custom === undefined || typeof custom === 'string', 'custom must be a string')
    return { id: q.id, selected, ...(custom === undefined ? {} : { custom }) }
  })
  return { answers }
}

function settle(jobId, id, type, response) {
  requireValid(/^i-[a-z0-9]+$/.test(id), 'Use the full interaction id')
  const path = file(jobId, id)
  if (!existsSync(path)) throw new DshoError('Interaction not found', 3)
  const lock = path + '.lock'
  try { mkdirSync(lock) } catch (err) {
    if (err.code !== 'EEXIST') throw err
    if (!type) return
    throw new DshoError('Another process is resolving this interaction', 3)
  }
  try {
    const item = readInteraction(jobId, id)
    if (item.status !== 'pending' || (type && !live(jobId))) {
      if (!type) return
      throw new DshoError('Interaction is no longer pending', 3)
    }
    requireValid(!type || type === item.type, 'Expected a ' + type + ' request')
    const next = { ...item, status: type ? 'answered' : 'cancelled', response: type ? validateResponse(item, response) : null, resolvedAt: nowIso() }
    writeJsonAtomic(path, next)
    return next
  } finally { rmdirSync(lock) }
}

export function resolveInteraction(jobId, id, type, response) {
  if (process.env.DSHO_JOB === '1') throw new DshoError('Workers cannot resolve supervisor requests', 2)
  return settle(jobId, id, type, response)
}

export const withdraw = item => settle(item.jobId, item.id, null, null)
