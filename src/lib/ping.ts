import { computed, onBeforeUnmount, onMounted, reactive, ref, watch, type Ref } from 'vue'
import type { PingNetwork, PingRow } from '../types'
import { ApiError, api } from './api'
import { finite, record } from './data'
import { mean, networkLatency } from './ping-display'

export function parsePing(value: unknown): PingNetwork[] {
  const data = record(value), probes = record(data.probes)
  const hasLoss = data.loss !== undefined && typeof data.loss === 'object' && data.loss !== null && !Array.isArray(data.loss)
  const rows: PingRow[] = Array.isArray(data.ping) ? data.ping.flatMap((entry) => {
    const r = record(entry)
    if (!finite(r.ts) || !Number.isSafeInteger(r.task_id) || !finite(r.task_id) || (r.latency !== null && !finite(r.latency))) return []
    const band = Array.isArray(r.band) && r.band.length === 2 && finite(r.band[0]) && finite(r.band[1])
      ? [Math.min(r.band[0], r.band[1]), Math.max(r.band[0], r.band[1])] as [number, number] : undefined
    return [{ ts: r.ts, task_id: r.task_id, latency: r.latency,
      ...(band ? { band } : {}),
      ...(finite(r.loss) ? { loss: Math.min(100, r.loss) } : hasLoss && r.loss === undefined ? { loss: r.latency === null ? 100 : 0 } : {}) }]
  }) : []
  const ids = [...new Set([...rows.map((r) => r.task_id), ...Object.keys(probes).map(Number).filter(finite)])]
  const loss = record(data.loss)
  return ids.map((id) => {
    const samples = rows.filter((r) => r.task_id === id).sort((a, b) => a.ts - b.ts)
    const windowLoss = loss[String(id)]
    return { id, name: typeof probes[String(id)] === 'string' ? probes[String(id)] as string : `监控 ${id}`, rows: samples, latest: samples.at(-1) ?? null,
      loss: finite(windowLoss) ? Math.min(100, windowLoss) : hasLoss && windowLoss === undefined && samples.length ? 0 : null }
  })
}

export function selectPingNetworks(networks: PingNetwork[], tasks: string, maxLines: number): PingNetwork[] {
  const selected = tasks.split(/[,，\n]+/).map((task) => task.trim()).filter(Boolean)
  const ordered = selected.length ? selected.flatMap((task) => networks.filter((network) => network.name === task || String(network.id) === task)) : networks
  const ids = new Set<number>()
  return ordered.filter((network) => {
    if (ids.has(network.id)) return false
    ids.add(network.id)
    return true
  }).slice(0, Math.floor(maxLines))
}

type Priority = 'high' | 'low'

interface Snapshot {
  networks: PingNetwork[]
  at: number
  state: 'loading' | 'ready' | 'error'
  settled: boolean
  error: string
}

interface QueueTask {
  id: number
  priority: Priority
  valid: () => boolean
  run: () => Promise<void>
  resolve: () => void
}

interface PendingEntry {
  promise: Promise<void>
  task: QueueTask | null
}

const MAX_CONCURRENT = 3
const MAX_PREFETCH_CONCURRENT = 1
const ERROR_RETRY_MS = 10_000
const RATE_LIMIT_COOLDOWN_MS = 120_000

const cache = reactive(new Map<number, Snapshot>())
const pending = new Map<number, PendingEntry>()
const highQueue: QueueTask[] = []
const lowQueue: QueueTask[] = []
let active = 0
let prefetchActive = 0
let rateLimitedUntil = 0
let cooldownTimer: ReturnType<typeof setTimeout> | null = null

function isPageHidden(): boolean {
  return typeof document !== 'undefined' && Boolean(document.hidden)
}

function clearCooldownTimer() {
  if (cooldownTimer !== null) {
    clearTimeout(cooldownTimer)
    cooldownTimer = null
  }
}

function resolveDroppedTask(task: QueueTask) {
  const entry = pending.get(task.id)
  if (entry && entry.task === task) {
    entry.task = null
    pending.delete(task.id)
  }
  task.resolve()
}

function pruneInvalidLowQueue() {
  for (let i = lowQueue.length - 1; i >= 0; i--) {
    const task = lowQueue[i]!
    if (!task.valid()) {
      lowQueue.splice(i, 1)
      resolveDroppedTask(task)
    }
  }
}

function dropLowQueue() {
  while (lowQueue.length) {
    const task = lowQueue.shift()!
    resolveDroppedTask(task)
  }
}

function scheduleRateLimitResume() {
  if (cooldownTimer !== null || !highQueue.length || isPageHidden()) return
  const delay = Math.max(100, rateLimitedUntil - Date.now())
  cooldownTimer = setTimeout(() => {
    cooldownTimer = null
    drain()
  }, delay)
}

function takeNextTask(): QueueTask | null {
  while (highQueue.length) {
    const task = highQueue.shift()!
    if (!task.valid()) {
      resolveDroppedTask(task)
      continue
    }
    return task
  }
  while (lowQueue.length && prefetchActive < MAX_PREFETCH_CONCURRENT) {
    const task = lowQueue.shift()!
    if (!task.valid()) {
      resolveDroppedTask(task)
      continue
    }
    return task
  }
  return null
}

function drain() {
  if (isPageHidden()) return
  if (Date.now() < rateLimitedUntil) {
    dropLowQueue()
    scheduleRateLimitResume()
    return
  }
  while (active < MAX_CONCURRENT) {
    const task = takeNextTask()
    if (!task) break
    const startedPriority = task.priority
    active++
    if (startedPriority === 'low') prefetchActive++
    const entry = pending.get(task.id)
    if (entry && entry.task === task) entry.task = null
    void task.run().finally(() => {
      active--
      if (startedPriority === 'low') prefetchActive--
      task.resolve()
      drain()
    })
  }
}

function fetchPing(id: number, valid: () => boolean, interval: number, priority: Priority = 'high'): Promise<void> {
  const existing = cache.get(id)
  if (existing?.state === 'loading') {
    return pending.get(id)?.promise ?? Promise.resolve()
  }
  // Low-priority prefetch runs only once per unsettled node so off-screen nodes are never polled.
  if (priority === 'low' && existing?.settled) {
    return Promise.resolve()
  }
  if (priority === 'high' && existing) {
    const ttl = existing.state === 'error' ? Math.min(interval, ERROR_RETRY_MS) : interval
    if (Date.now() - existing.at < ttl) return Promise.resolve()
  }
  if (pending.has(id)) {
    const entry = pending.get(id)!
    if (priority === 'high' && entry.task && entry.task.priority === 'low') {
      const idx = lowQueue.indexOf(entry.task)
      if (idx >= 0) lowQueue.splice(idx, 1)
      entry.task.priority = 'high'
      entry.task.valid = valid
      highQueue.push(entry.task)
      drain()
    }
    return entry.promise
  }
  if (priority === 'low' && Date.now() < rateLimitedUntil) {
    return Promise.resolve()
  }

  let task!: QueueTask
  const entry: PendingEntry = {
    promise: Promise.resolve(),
    task: null,
  }
  entry.promise = new Promise<void>((resolve) => {
    task = {
      id,
      priority,
      valid,
      resolve,
      run: async () => {
        const prev = cache.get(id)
        cache.set(id, {
          networks: prev?.networks ?? [],
          at: prev?.at ?? 0,
          state: 'loading',
          settled: prev?.settled ?? false,
          error: '',
        })
        try {
          const result = await api<unknown>(`/nodes/${id}/metrics?hours=1&points=60&series=ping`)
          cache.set(id, { networks: parsePing(result), at: Date.now(), state: 'ready', settled: true, error: '' })
        } catch (error) {
          if (error instanceof ApiError && error.status === 429) {
            rateLimitedUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS
            dropLowQueue()
            scheduleRateLimitResume()
            if (prev?.state === 'ready') {
              cache.set(id, prev)
              return
            }
          }
          if (isPageHidden()) {
            if (prev?.state === 'ready') cache.set(id, prev)
            else cache.delete(id)
            return
          }
          cache.set(id, {
            networks: [],
            at: Date.now(),
            state: 'error',
            settled: true,
            error: error instanceof Error ? error.message : '延迟数据暂时不可用',
          })
        }
      },
    }
    entry.task = task
    if (priority === 'high') highQueue.push(task)
    else lowQueue.push(task)
  }).finally(() => {
    if (pending.get(id) === entry) pending.delete(id)
  })
  pending.set(id, entry)
  drain()
  return entry.promise
}

export function useNodePing(element: Ref<HTMLElement | null>, id: () => number, enabled: () => boolean, refreshInterval: () => number = () => 60) {
  const visible = ref(false)
  const foreground = ref(!isPageHidden())
  let observer: IntersectionObserver | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let generation = 0
  const snapshot = computed(() => cache.get(id()))
  const canRead = () => visible.value && foreground.value && enabled()
  function refresh() {
    const current = ++generation
    if (timer) clearTimeout(timer)
    if (!canRead()) return
    const nodeId = id()
    const interval = refreshInterval() * 1000
    void fetchPing(nodeId, () => canRead() && nodeId === id(), interval, 'high').finally(() => {
      if (current === generation && canRead()) {
        const now = Date.now()
        const snap = cache.get(nodeId)
        const ttl = snap?.state === 'error' ? Math.min(interval, ERROR_RETRY_MS) : interval
        const at = snap?.at ?? now
        const baseDelay = Math.max(1000, ttl - (now - at))
        const delay = now < rateLimitedUntil ? Math.max(baseDelay, rateLimitedUntil - now) : baseDelay
        timer = setTimeout(refresh, delay)
      }
    })
  }
  const onVisibility = () => {
    foreground.value = !isPageHidden()
    if (foreground.value) drain()
  }
  onMounted(() => {
    if (typeof IntersectionObserver === 'function' && element.value) {
      observer = new IntersectionObserver(([entry]) => { visible.value = entry.isIntersecting }, { rootMargin: '40px' })
      observer.observe(element.value)
    } else visible.value = true
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
  })
  watch([visible, foreground, enabled, id, refreshInterval], refresh, { immediate: true })
  onBeforeUnmount(() => {
    generation++
    observer?.disconnect()
    if (timer) clearTimeout(timer)
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
  })
  return snapshot
}

export function isNodePingSettled(id: number): boolean {
  return Boolean(cache.get(id)?.settled)
}

export function orderPrefetchNodeIds(groups: readonly (readonly number[])[]): number[] {
  const remaining = groups
    .map((ids, index) => ({
      index,
      ids: ids.filter((id) => !isNodePingSettled(id)),
    }))
    .filter((group) => group.ids.length > 0)
    .sort((a, b) => a.ids.length - b.ids.length || a.index - b.index)

  const seen = new Set<number>()
  const ordered: number[] = []
  for (const group of remaining) {
    for (const id of group.ids) {
      if (seen.has(id)) continue
      seen.add(id)
      ordered.push(id)
    }
  }
  return ordered
}

export function usePingPrefetch(groups: () => readonly (readonly number[])[], enabled: () => boolean) {
  const mounted = ref(false)
  const foreground = ref(!isPageHidden())
  const groupKey = computed(() => groups().map((ids) => ids.join(',')).join('|'))
  let generation = 0

  function schedule() {
    const current = ++generation
    pruneInvalidLowQueue()
    if (!mounted.value || !enabled() || !foreground.value || Date.now() < rateLimitedUntil) return
    for (const id of orderPrefetchNodeIds(groups())) {
      void fetchPing(id, () => current === generation && mounted.value && enabled() && foreground.value, 0, 'low')
    }
  }

  const onVisibility = () => {
    foreground.value = !isPageHidden()
    if (foreground.value) drain()
  }

  onMounted(() => {
    mounted.value = true
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
  })
  watch([mounted, foreground, enabled, groupKey], schedule, { immediate: true })
  onBeforeUnmount(() => {
    generation++
    mounted.value = false
    pruneInvalidLowQueue()
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
  })
}

export function nodePingLatency(id: number, tasks = '', maxLines = 3): number | null {
  const snapshot = cache.get(id)
  if (!snapshot || snapshot.state === 'error') return null
  const selected = selectPingNetworks(snapshot.networks, tasks, maxLines)
  return mean(selected.map(networkLatency))
}

export interface NodesLatencySummary {
  avg: number | null
  sampled: number
  settled: number
  total: number
  complete: boolean
}

export function summarizeNodesLatency(nodeIds: number[], tasks = '', maxLines = 3): NodesLatencySummary {
  const valid: number[] = []
  let settled = 0
  for (const id of nodeIds) {
    if (isNodePingSettled(id)) settled++
    const value = nodePingLatency(id, tasks, maxLines)
    if (value !== null && Number.isFinite(value)) valid.push(value)
  }
  const total = nodeIds.length
  const complete = total > 0 && settled === total
  return {
    avg: complete && valid.length ? valid.reduce((sum, value) => sum + value, 0) / valid.length : null,
    sampled: valid.length,
    settled,
    total,
    complete,
  }
}

export function averageNodesLatency(nodeIds: number[], tasks = '', maxLines = 3): number | null {
  return summarizeNodesLatency(nodeIds, tasks, maxLines).avg
}

export function seedPingCacheForTest(id: number, networks: PingNetwork[]) {
  cache.set(id, { networks, at: Date.now(), state: 'ready', settled: true, error: '' })
}

export function clearPingCacheForTest() {
  clearCooldownTimer()
  rateLimitedUntil = 0
  active = 0
  prefetchActive = 0
  highQueue.length = 0
  lowQueue.length = 0
  pending.clear()
  cache.clear()
}
