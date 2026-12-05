import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRenderer, createSSRApp, defineComponent, h, nextTick, ref } from 'vue'
import { renderToString } from '@vue/server-renderer'
import {
  clearPingCacheForTest,
  isNodePingSettled,
  orderPrefetchNodeIds,
  parsePing,
  seedPingCacheForTest,
  summarizeNodesLatency,
  useNodePing,
  usePingPrefetch,
} from './ping'

const noop = () => {}
const { createApp: createTestApp } = createRenderer<object, object>({
  patchProp: noop,
  insert: noop,
  remove: noop,
  createElement: () => ({}),
  createText: () => ({}),
  createComment: () => ({}),
  setText: noop,
  setElementText: noop,
  parentNode: () => null,
  nextSibling: () => null,
})

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function pingResponse(latency: number | null, status = 200) {
  if (status !== 200) {
    return new Response(status === 429 ? 'rate limited' : 'error', {
      status,
      headers: { 'content-type': 'text/plain' },
    })
  }
  return new Response(JSON.stringify({
    probes: { 1: '电信' },
    ping: [{ task_id: 1, ts: 60, latency }],
    loss: { 1: latency === null ? 100 : 0 },
  }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function nodeIdFromUrl(input: RequestInfo | URL): number {
  const match = String(input).match(/\/nodes\/(\d+)\/metrics/)
  if (!match) throw new Error(`Unexpected URL: ${String(input)}`)
  return Number(match[1])
}

let page: EventTarget & { hidden: boolean }
const mountedApps: ReturnType<typeof createTestApp>[] = []

function mountNodePing(id: number, interval = 60) {
  const el = ref<HTMLElement | null>(null)
  let snapshot!: ReturnType<typeof useNodePing>
  const app = createTestApp(defineComponent({
    setup() {
      snapshot = useNodePing(el, () => id, () => true, () => interval)
      return () => h('div')
    },
  }))
  app.mount({})
  mountedApps.push(app)
  return snapshot
}

function mountPrefetch(initialGroups: number[][], initialEnabled = true) {
  const groups = ref(initialGroups)
  const enabled = ref(initialEnabled)
  const app = createTestApp(defineComponent({
    setup() {
      usePingPrefetch(() => groups.value, () => enabled.value)
      return () => h('div')
    },
  }))
  app.mount({})
  mountedApps.push(app)
  return { groups, enabled, app }
}

const flush = async () => {
  await nextTick()
  await vi.advanceTimersByTimeAsync(0)
  await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers()
  clearPingCacheForTest()
  page = Object.assign(new EventTarget(), { hidden: false })
  vi.stubGlobal('document', page)
})

afterEach(() => {
  while (mountedApps.length) mountedApps.pop()!.unmount()
  clearPingCacheForTest()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('延迟采集队列、地区预热与完整汇总', () => {
  it('地区与分组均值在全部节点完成前返回 null，全部完成（含超时与报错）后输出真实均值，二次刷新不回退占位', async () => {
    seedPingCacheForTest(1, parsePing({ ping: [{ task_id: 1, ts: 60, latency: 40 }] }))
    expect(summarizeNodesLatency([1, 2, 3])).toEqual({
      avg: null,
      sampled: 1,
      settled: 1,
      total: 3,
      complete: false,
    })

    seedPingCacheForTest(2, parsePing({ ping: [{ task_id: 1, ts: 60, latency: null, loss: 100 }], loss: { 1: 100 } }))
    const inflight = deferred<Response>()
    vi.stubGlobal('fetch', vi.fn(() => inflight.promise))
    const snap3 = mountNodePing(3, 60)
    await flush()
    expect(snap3.value?.state).toBe('loading')
    expect(summarizeNodesLatency([1, 2, 3])).toMatchObject({ avg: null, settled: 2, total: 3, complete: false })

    inflight.resolve(pingResponse(80))
    await flush()
    expect(summarizeNodesLatency([1, 2, 3])).toEqual({
      avg: 60,
      sampled: 2,
      settled: 3,
      total: 3,
      complete: true,
    })

    // 60 秒后节点 3 进入新一轮 loading 刷新时，settled 与历史均值保持不回退成 —
    const refreshDeferred = deferred<Response>()
    vi.mocked(fetch).mockImplementationOnce(() => refreshDeferred.promise)
    await vi.advanceTimersByTimeAsync(60_000)
    await nextTick()
    expect(snap3.value?.state).toBe('loading')
    expect(isNodePingSettled(3)).toBe(true)
    expect(summarizeNodesLatency([1, 2, 3])).toEqual({
      avg: 60,
      sampled: 2,
      settled: 3,
      total: 3,
      complete: true,
    })

    refreshDeferred.resolve(pingResponse(null, 500))
    await flush()
    expect(snap3.value?.state).toBe('error')
    expect(summarizeNodesLatency([1, 2, 3])).toEqual({
      avg: 40,
      sampled: 1,
      settled: 3,
      total: 3,
      complete: true,
    })
  })

  it('orderPrefetchNodeIds 按剩余未采集节点数从少到多排序，跳过已完成节点并去重', () => {
    seedPingCacheForTest(1, parsePing({ ping: [{ task_id: 1, ts: 60, latency: 20 }] }))
    seedPingCacheForTest(2, parsePing({ ping: [{ task_id: 1, ts: 60, latency: 30 }] }))

    const ordered = orderPrefetchNodeIds([
      [1, 2, 10, 11, 12], // 剩余 3
      [20],               // 剩余 1
      [1, 2],             // 剩余 0（跳过）
      [30, 31],           // 剩余 2
      [31, 40, 41],       // 剩余 3（同为 3 排在第一组后面，且 31 去重）
    ])
    expect(ordered).toEqual([20, 30, 31, 10, 11, 12, 40, 41])
  })

  it('低优预热最多占用 1 并发，高优可视卡片并发上限 3 且可抢占并提升已排队的低优节点而不重复请求', async () => {
    const started: number[] = []
    const resolvers = new Map<number, Deferred<Response>>()
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL) => {
      const id = nodeIdFromUrl(url)
      started.push(id)
      const d = deferred<Response>()
      resolvers.set(id, d)
      return d.promise
    }))

    // 先挂载地图预热：节点 1, 2, 3, 4（应当仅立刻启动 1 个低优请求）
    mountPrefetch([[1, 2, 3, 4]])
    await flush()
    expect(started).toEqual([1])

    // 紧接着可视卡片 3、5、6 挂载（3 已在低优队列等待）：
    // 3 应从低优队列被提升，与 5 一起补齐总并发到 3（不会重复请求 3，也不会让低优 2 抢先）
    mountNodePing(3)
    mountNodePing(5)
    mountNodePing(6)
    await flush()
    expect(started).toEqual([1, 3, 5])

    // 释放节点 1（低优槽位空闲，但 highQueue 里还有高优 6，必须先发高优 6 再发低优 2）
    resolvers.get(1)!.resolve(pingResponse(25))
    await flush()
    expect(started).toEqual([1, 3, 5, 6])

    resolvers.get(3)!.resolve(pingResponse(35))
    resolvers.get(5)!.resolve(pingResponse(45))
    resolvers.get(6)!.resolve(pingResponse(55))
    await flush()
    expect(started).toEqual([1, 3, 5, 6, 2])

    resolvers.get(2)!.resolve(pingResponse(65))
    await flush()
    expect(started).toEqual([1, 3, 5, 6, 2, 4])

    resolvers.get(4)!.resolve(pingResponse(75))
    await flush()
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(6)
  })

  it('SSR 不触发预热，预热只补齐 1 轮，切分组/切后台取消旧队列，切回前台继续补完未采节点，后台返回不丢弃', async () => {
    const fetchMock = vi.fn((url: RequestInfo | URL) => Promise.resolve(pingResponse(30 + nodeIdFromUrl(url))))
    vi.stubGlobal('fetch', fetchMock)

    // 1. SSR 阶段不会触发预热
    const SsrPrefetch = defineComponent({
      setup() {
        usePingPrefetch(() => [[1, 2]], () => true)
        return () => h('div')
      },
    })
    await renderToString(createSSRApp(SsrPrefetch))
    expect(fetchMock).not.toHaveBeenCalled()

    // 2. 控制异步响应：切分组时旧队列中的节点不该继续发起；在途成功响应即使期间切后台也应保留缓存
    const resolvers = new Map<number, Deferred<Response>>()
    fetchMock.mockImplementation((url: RequestInfo | URL) => {
      const id = nodeIdFromUrl(url)
      const d = deferred<Response>()
      resolvers.set(id, d)
      return d.promise
    })

    const { groups } = mountPrefetch([[1, 2, 3]])
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(nodeIdFromUrl(fetchMock.mock.calls[0]![0]!)).toBe(1)

    // 切换分组为 [10]，旧队列 [2, 3] 被剪枝取消，仅保留在途 1；1 完成后进入新分组 10
    groups.value = [[10]]
    await flush()
    page.hidden = true
    page.dispatchEvent(new Event('visibilitychange'))
    resolvers.get(1)!.resolve(pingResponse(44))
    await flush()
    // 后台返回的成功响应仍然保留在缓存中，不浪费请求；且页面隐藏时不会触发 10
    expect(isNodePingSettled(1)).toBe(true)
    expect(summarizeNodesLatency([1]).avg).toBe(44)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 切回前台，自动补采新分组的节点 10
    page.hidden = false
    page.dispatchEvent(new Event('visibilitychange'))
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(nodeIdFromUrl(fetchMock.mock.calls[1]![0]!)).toBe(10)
    resolvers.get(10)!.resolve(pingResponse(55))
    await flush()

    // 预热已完成 1 轮，即使经过多个 60s 周期也绝不后台轮询
    await vi.advanceTimersByTimeAsync(180_000)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('HTTP 429 触发 120 秒全局冷却并丢弃低优预热队列，保留已有缓存；普通报错可视卡片 10 秒后重试', async () => {
    seedPingCacheForTest(1, parsePing({ ping: [{ task_id: 1, ts: 60, latency: 50 }] }))
    const resolvers = new Map<number, Deferred<Response>>()
    const fetchMock = vi.fn((url: RequestInfo | URL) => {
      const id = nodeIdFromUrl(url)
      const d = deferred<Response>()
      resolvers.set(id, d)
      return d.promise
    })
    vi.stubGlobal('fetch', fetchMock)

    // 1. 普通 500 错误：可视卡片 10 秒后自动重试（无需等 60 秒）
    const snap2 = mountNodePing(2, 60)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    resolvers.get(2)!.resolve(pingResponse(null, 500))
    await flush()
    expect(snap2.value?.state).toBe('error')

    await vi.advanceTimersByTimeAsync(9_999)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    resolvers.get(2)!.resolve(pingResponse(62))
    await flush()
    expect(snap2.value?.state).toBe('ready')

    // 2. 触发 429：节点 1 刷新到 60s 遇 429，应保留原有 50ms 缓存，同时丢弃排队中的低优预热 [10, 11, 12]
    const snap1 = mountNodePing(1, 60)
    mountPrefetch([[10, 11, 12]])
    await flush()
    // 刚挂载时预热先启动 10
    expect(nodeIdFromUrl(fetchMock.mock.calls.at(-1)![0]!)).toBe(10)
    resolvers.get(10)!.resolve(pingResponse(null, 429))
    await flush()

    // 队列里剩下的 11、12 应已被直接丢弃，且冷却期内不会启动新请求
    const countAt429 = fetchMock.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(countAt429)
    expect(summarizeNodesLatency([1]).avg).toBe(50)
    expect(snap1.value?.state).toBe('ready')

    // 冷却 120s 结束后恢复可视卡片刷新（如节点 1、2）
    await vi.advanceTimersByTimeAsync(60_000)
    await flush()
    expect(fetchMock.mock.calls.length).toBeGreaterThan(countAt429)
  })
})
