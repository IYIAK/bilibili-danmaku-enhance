import type { Comment } from './match'
import {
  applyDensity,
  createBlockChecker,
  createSketchBatch,
  fillSketchAt,
  isSimilarNormalized,
  loadFilter,
  MAX_SIMILAR_DIST,
  normalizeForCompare,
  sketchRulesOut,
} from './filters'
import type { FilterConfig, FilterTarget } from './filters'
import { decodeReply, rebuildReply, replaceElemText } from './proto'
import type { InjectElem } from './proto'
import { collectItems, hasLoadingUrlSource } from './sources/state'
import { errorMessage } from './error'

/**
 * B 站播放器通过 XHR 请求 /x/v2/dm/(wbi/)web/seg.so 获取弹幕分段，
 * 响应是 DmSegMobileReply 的 protobuf 字节。这里在网络层拦截响应，
 * 把第三方弹幕追加成 protobuf 记录后再交给播放器，
 * 这样 B 站的弹幕渲染、过滤、设置都保持原样。
 */

const SEG_PATH = /\/x\/v2\/dm\/(?:wbi\/)?(?:web|list)\/seg\.so/

const SEGMENT_MS = 6 * 60 * 1000
/** 每个分段最多追加多少条，避免异常数据拖慢解码 */
const MAX_PER_SEGMENT = 3000
/** 等待弹幕匹配完成的最长时间（毫秒）。超过就放行，宁可这一段没三方弹幕也不能卡住播放器 */
const LOAD_WAIT_MS = 8000
/** 与原生弹幕去重的时间窗口（毫秒） */
const NATIVE_DEDUPE_MS = 1500
/** 第三方来源之间的去重窗口（巴哈姆特时间只精确到秒，放宽一点） */
const INJECT_DEDUPE_MS = 1800
/**
 * 每条弹幕在窗口内最多向前打量多少条代表。
 *
 * 30 秒窗口里上千条弹幕时，不设上限就是 O(N²)：单段 10,000 条实测约 800 万次
 * 相似判定。加上限后仍然是「只跟最近的同类型弹幕比」这个语义：正常密度的
 * 视频（窗口内一两百条）根本碰不到上限，合并效果与不限完全一致；只有真正
 * 的极端分段才会被截断，而那些分段本来就不可能全量比完。
 *
 * 150 是实测的折中点。按「单个 6 分钟分段」分档实测（刷屏占比 30%）：
 *
 *   500 条/段（冷门）   → 合并量与不限量一致（损失 0%）
 *   1,500 条/段（普通） → 合并量与不限量一致（损失 0%）
 *   3,000 条/段（热门） → 损失约 16%
 *   6,000 条/段（电影） → 损失约 38%
 *  10,000 条/段（上界） → 损失约 47%
 *
 * 也就是说普通视频的合并效果**完全不受影响**，只有本来就刷不完的热门分段
 * 才会被截断——而在那些分段上，全量比对的代价是主线程卡死十几秒。
 */
const MERGE_FUZZY_LIMIT = 150
/** 合并阶段每处理多少条检查一次耗时熔断 */
const MERGE_BUDGET_EVERY = 128
/**
 * 单段合并的耗时预算（毫秒）；超出后本段后续条目只做 O(1) 精确合并。
 *
 * 定 50 而不是更大：pickComments 里除了这个合并循环，还有 protobuf 解码与
 * 重建（实测 6,000 条原生 + 3,000 条注入约 12 ms），以及候选切片、排序缓存
 * 与落盘的零碎开销——合计约 20 ms 是合并循环之外的固定成本。预算要给它留出来，
 * 否则极端分段会顶到 100 ms 以上。50 ms 预算下实测单段端到端 80～96 ms。
 *
 * 检查间隔取 128 条而不是 256：熔断是「自查一次就晚了一次」的结构，间隔越大
 * 越过预算的幅度越大（实测 256 条间隔时 mergeMs 峰值能冲到 75 ms）。
 */
const MERGE_BUDGET_MS = 50

interface SegRequest {
  oid?: number
  startMs: number
  endMs: number
  /** 分段序号，只用于诊断显示 */
  index?: number
}

interface HookStats {
  /** 拦截到的弹幕分段请求数（不管开关是否开启都统计） */
  requests: number
  /** 开关已开启时发出的分段请求数（这些才会走注入逻辑） */
  armed: number
  /** 播放器真正读取响应的次数（证明影子 getter 被走到了） */
  reads: number
  /** 走 XHR 通道的分段请求数 */
  xhrs: number
  /** 走 fetch 通道的分段请求数 */
  fetches: number
  /** 实际合并过的分段数 */
  segments: number
  /** 实际注入的弹幕条数 */
  injected: number
  /** 最近一次合并被丢弃的原因，用于面板上直接显示 */
  lastDetail: string
  /** 最近一次处理的分段序号（null 表示没有序号） */
  lastSeg: number | null
  /** 最近一次处理的分段秒数区间（如 0-120s），ps/pe 请求没有段号时也能看清窗口 */
  lastWindow: string
  /** 最近一次真正合并成功的分段序号 */
  lastMergedSeg: number | null
  /** 当前来源总共可用的弹幕条数（不受分段窗口限制） */
  available: number
  /** 被过滤器拦下的条数（屏蔽词 + 类型 + 密度） */
  filtered: number
  /** 从原生响应里剔除掉的条数（过滤器对原生弹幕生效） */
  droppedNative: number
  /** 被合并掉的重复弹幕条数 */
  merged: number
  /**
   * 最近一次合并（pickComments）自身的耗时，毫秒。
   *
   * 单独记这一项而不是「分段请求总耗时」：总耗时里还含网络往返、protobuf
   * 解码与重建，混在一起看不出过滤器的真实开销。合并阶段是整条管线里唯一
   * 会在高弹幕分段上退化到 O(N²) 的地方，值得单列出来观察。
   */
  mergeMs: number
  /**
   * 请求到达时我们手上一条候选都没有的次数（匹配还没跑完 / 根本没匹配上）。
   *
   * 为什么要单独计数：播放器按 cid 把分段缓存在内存里，错过了就不会重发。
   * 之前面板用 `armed === 0` 判断这种情况，但开关是持久化的，刷新页面后
   * 一开始就是开的，所有请求都算 armed，那个条件永远不成立。
   */
  missed: number
  /** 白名单页面上被扣住过的分段请求数（扣住 = 暂时不回响应） */
  held: number
  /**
   * 已经交回给播放器的分段请求数（不管有没有改动内容）。
   *
   * 用途：识别「这一段已经被播放器取走过」。之前只靠 segments / missed
   * 判断缓存，但当前集前 6 分钟既没有可注入弹幕、也没有候选时两者都是 0，
   * 播放器其实早就缓存了这一段，面板却以为还能补上。
   */
  delivered: number
  /** 最近一次分段请求的生命周期（readyState/status/是否被中止/是否读了 response） */
  lastState: string
  /** response getter 的安装结果，装不上时这里写原因 */
  hook: string
}

interface HookState {
  enabled: boolean
  cid?: number
  /** 弹弹play 的弹幕 */
  comments: Comment[] | null
  loading: Promise<void> | null
  /**
   * 「马上会有一次匹配」的预登记。
   *
   * 页面加载时播放器发出第一段请求，几乎总是早于 panel 的 ensureMatch 真正开始
   * （中间隔着 readPageInfo、restoreSources、一次网络往返）。如果只认 loading，
   * 这个窗口里到达的请求就只能被告知「没有匹配」而放行——偏偏它就是首段。
   * panel 在决定要匹配的那一刻就把这里置真，匹配结束（成功/失败）才清掉。
   */
  expecting: boolean
  /**
   * 当前页面是否走「强制匹配」（UP 主在白名单里）。
   *
   * 置真后，分段请求不会在 LOAD_WAIT_MS 就放行，而是一直扣到
   * 匹配出结果 / 用户手动点播放 二者之一——**没有时间兜底**。
   * 扣住的只是弹幕那一路，视频照常能放，所以挂着不会让播放器转圈。
   */
  hold: boolean
  /** 用户手动播放了（或主动放弃等待），立刻放行所有扣住的响应 */
  holdReleased: boolean
  /**
   * URL 来源正在从持久化恢复（restoreSources 在跑）。
   *
   * 恢复期间 collectItems() 还是空的，但马上就会有——普通页面的首段请求
   * 如果在这时候被判「没有候选」放行，播放器按 cid 缓存后不会重发。
   */
  urlRestoring: boolean
  stats: HookStats
}

type LoadCallback = [string, (...args: any[]) => any]

type XHRWithContext = XMLHttpRequest & {
  __kdCtx?: SegRequest
  __kdUrl?: string
  __kdCallbacks?: LoadCallback[]
  __kdAborted?: boolean
  __kdMerged?: { result: ArrayBuffer | null }
  __kdRead?: boolean
}

const state: HookState = {
  enabled: false,
  comments: null,
  loading: null,
  expecting: false,
  hold: false,
  holdReleased: false,
  urlRestoring: false,
  stats: emptyStats(),
}

let installed = false

export function getEnabled() {
  return state.enabled
}

export function setEnabled(enabled: boolean) {
  state.enabled = enabled
}

export function setCid(cid?: number) {
  state.cid = cid
}

/**
 * 整集候选弹幕的排序缓存。
 *
 * 每次分段请求都要按 `[startMs, endMs)` 切一段候选。整部电影 6 千到上万条，
 * 若每个分段都重新 `map` + `sort` 一遍，播放器预取全部分段时会连续做几十次
 * 全量转换——这部分开销完全是重复的。候选只随 `setComments` 变化，所以在
 * 那一步排好序缓存起来，分段请求只做二分切片。
 */
let commentCandidates: Candidate[] | null = null

function rebuildCommentCandidates(comments: Comment[] | null) {
  if (!comments || !comments.length) {
    commentCandidates = null
    return
  }
  const list = candidatesFromComments(comments)
  // 二分切片要求按时间有序；弹弹play 的返回本身不保证顺序
  list.sort((a, b) => a.timeMs - b.timeMs)
  commentCandidates = list
}

export function setComments(comments: Comment[] | null) {
  state.comments = comments
  rebuildCommentCandidates(comments)
  // 候选换了一版 = 已注入分段用的还是上一版候选。面板靠这个「候选代数」
  // 判断当前段的弹幕是不是旧集数的：用户在弹弹play匹配区重选集数时
  // 视频与 cid 都不变，唯一的信号就是这里的版本号变了。
  commentsEpoch++
}

export function getComments() {
  return state.comments
}

export function setLoading(loading: Promise<void> | null) {
  state.loading = loading
}

/**
 * 预登记「马上要去匹配」。
 *
 * 必须在真正开始匹配**之前**调用：页面加载时首段请求往往比 ensureMatch 早
 * 一到两百毫秒到达，中间这段时间是唯一会丢首段的窗口。
 */
export function setExpecting(expecting: boolean) {
  state.expecting = expecting
}

/**
 * 切换「强制匹配」模式：置真后分段请求会被扣住不放行。
 *
 * 只给白名单 UP 主用。扣住期间播放器画面里没有弹幕，用户要么等匹配
 * 出结果，要么自己点播放——一点播放就 `releaseHold()`。
 */
export function setHold(hold: boolean) {
  traceEvent(`setHold(${hold})`)
  state.hold = hold
  // 进、出扣留模式都把「用户已经放弃等待」这个标志清掉：
  // - 退出时它没有意义了；
  // - 进入时这是一次**新**的判定（换页，或刚把当前 UP 主加进白名单），
  //   上一轮在这个页面上点过的播放不该让这一次扣留直接失效。
  // 早先只在 `!hold` 时清，于是「先播着 → 把 UP 主加进白名单」这条路上，
  // holdReleased 还停在 false→release 的旧值上，扣留一次都没生效过。
  state.holdReleased = false
}

export function getHold() {
  return state.hold
}

/** URL 来源正在从持久化恢复：分段请求值得再多等一会儿 */
export function setUrlRestoring(restoring: boolean) {
  state.urlRestoring = restoring
}

/** 立刻放行所有扣住的响应（用户手动播放 / 主动放弃等待时调用） */
export function releaseHold() {
  traceEvent(`releaseHold（此前 holdReleased=${state.holdReleased}）`)
  state.holdReleased = true
  // 扣留一旦放行过，说明至少有一段响应已经按当时的候选合并并交给了播放器。
  // 之后重选集数时：新候选只对「之后到达的分段请求」生效，已经合并进
  // 播放器的那一段不会变——面板据此区分「正常注入」和「已缓存需刷新」。
  holdEverReleased = true
  // 还有可能正卡在 waitForLoading 的 100ms 睡眠里，最多再等一轮就放行；
  // 这里不改 hold，让调用方决定这次扣留是「放行一次」还是「彻底退出」
  // ——两者语义不同，混在一起会出现「退出扣留以后再也不扣」的错。
}

/** 本页面上是否已经有扣留放行过（即已有分段按当时的候选合并进播放器） */
export function hasHoldEverReleased() {
  return holdEverReleased
}

/** 诊断用：记录关键事件的时序（只保留最近若干条） */
const timeline: string[] = []
export function traceEvent(msg: string) {
  const t = performance.now()
  timeline.push(`${t.toFixed(0)}ms ${msg}`)
  if (timeline.length > 40) timeline.shift()
}
export function getTimeline() {
  return [...timeline]
}

export function getStats(): HookStats {
  return { ...state.stats }
}

/**
 * 统计变化后的轻量通知。
 *
 * 用途：自动放行（扣留释放、URL 源就绪后放行）发生在网络回调里，面板
 * 没有机会重绘，状态行会一直停在「等待…」。这里用微任务通知一次，
 * 让面板按新的 stats 刷新，而不必轮询。
 */
const statsListeners = new Set<() => void>()

export function onStatsChange(fn: () => void) {
  statsListeners.add(fn)
  return () => {
    statsListeners.delete(fn)
  }
}

function notifyStats() {
  if (!statsListeners.size) return
  queueMicrotask(() => {
    for (const fn of statsListeners) {
      try {
        fn()
      } catch (error) {
        console.warn('[danmaku-enhance] 统计回调出错', error)
      }
    }
  })
}

/**
 * 诊断快照：给面板「详情」和浏览器控制台验证用。
 *
 * 只读，不改任何状态。设计目的是让「到底有没有缓存、扣留释放了没有、
 * 这一段是错过还是正常注入」这些判断可以被直接观察，而不是靠推理。
 *
 * 用法：在页面控制台执行
 *   window.__kdDebug()
 */
export function debugSnapshot() {
  const stats = { ...state.stats }
  return {
    // 开关与页面
    enabled: state.enabled,
    cid: state.cid ?? null,
    // 扣留状态（白名单）
    hold: state.hold,
    holdReleased: state.holdReleased,
    // 匹配状态
    expecting: state.expecting,
    loading: state.loading !== null,
    commentsCount: state.comments ? state.comments.length : null,
    // 计数
    stats,
    // 关键判断：下面这两个布尔值是「要不要提示刷新」的真实依据
    judgement: {
      /** 播放器发过请求没有（注意：不代表拿到过数据） */
      everRequested: stats.requests > 0,
      /** 有段落是在我们没准备好时被取走的（真正需要刷新） */
      everMissed: stats.missed > 0,
      /** 扣住了多少段（>0 说明放行后会重新走合并流程，不存在缓存） */
      everHeld: stats.held > 0,
      /** 到底有没有注入过带有第三方弹幕的分段 */
      everInjected: stats.injected > 0,
    },
    /** 关键事件时序，用来判断「请求到达」与「候选就绪」谁先谁后 */
    timeline: getTimeline(),
  }
}

/** 切集/换页面时重置，保留开关状态 */
export function resetPageState() {
  state.comments = null
  commentCandidates = null
  state.loading = null
  state.expecting = false
  state.holdReleased = false
  state.urlRestoring = false
  state.cid = undefined
  state.stats = emptyStats()
  lastRequestOid = null
  // 换页/换集是新的一轮：上一页放行过扣留不代表这一页也有已合并的旧段
  holdEverReleased = false
  lastInjectedOid = null
  // 候选代数从 0 重新数（setComments 会把它推到 1），
  // lastInjectedEpoch 置 -1 表示「还没注入过任何段」
  commentsEpoch = 0
  lastInjectedEpoch = -1
}

function emptyStats(): HookStats {
  return {
    requests: 0,
    armed: 0,
    reads: 0,
    xhrs: 0,
    fetches: 0,
    segments: 0,
    injected: 0,
    lastDetail: '',
    lastSeg: null,
    lastWindow: '',
    lastMergedSeg: null,
    available: 0,
    filtered: 0,
    droppedNative: 0,
    merged: 0,
    mergeMs: 0,
    missed: 0,
    held: 0,
    delivered: 0,
    lastState: '',
    hook: '',
  }
}

function toNumber(value: string | null): number | undefined {
  if (!value) return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

function parseSegRequest(rawUrl: string): SegRequest | undefined {
  if (!SEG_PATH.test(rawUrl)) return undefined

  let url: URL
  try {
    url = new URL(rawUrl, location.href)
  } catch (error) {
    return undefined
  }

  const params = url.searchParams
  const oid = toNumber(params.get('oid'))
  const segment = toNumber(params.get('segment_index'))
  const ps = toNumber(params.get('ps'))
  const pe = toNumber(params.get('pe'))

  // ps/pe 正常情况下是毫秒，但也见过按秒传的（窗口只有 360），
  // 用「跨度至少 30 秒」来区分，避免把整段弹幕都过滤掉
  if (
    ps !== undefined &&
    pe !== undefined &&
    pe > ps &&
    pe - ps >= 30 * 1000
  ) {
    return { oid, startMs: ps, endMs: pe }
  }

  const index = segment && segment > 0 ? segment : 1
  return {
    oid,
    startMs: (index - 1) * SEGMENT_MS,
    endMs: index * SEGMENT_MS,
    index,
  }
}

/**
 * 判重用的「显示类型」分组。
 *
 * 这里不能用 filters 的 modeKind：它把 6（逆向滚动）也并成 scroll，那是给
 * 过滤器的「隐藏滚动弹幕」等三类开关用的。判重比的是「这条会不会渲染在
 * 同一块区域」，所以只把 1-3 并成一组——它们本来就是同一种滚动，而且三方
 * 来源的 mode 一律记成 1（见 toBiliMode），不并组会让绝大多数原生滚动
 * 弹幕都对不上。其余类型各按原值，只跟同值判重。
 */
function dedupeKind(mode: number) {
  if (mode >= 1 && mode <= 3) return 1
  return mode
}

/**
 * 判重键：显示类型 + 文本。
 *
 * 文本先 trim：候选入库时已经 trim 过（见 candidatesFromComments），原生
 * 是 protobuf 原样解出来的，两侧不统一就会因为首尾空白永远对不上。首尾
 * 空白不是弹幕本身的差异，抹平它是对的。
 *
 * 除此之外一律逐字符相等——标点、全角半角、大小写、内部空白任何一处不同
 * 都算两条不同的弹幕。去重删的是注入侧、删掉就回不来，所以这里宁可漏删，
 * 不可误删。
 */
function dedupeKey(mode: number, text: string) {
  return `${dedupeKind(mode)}|${text.trim()}`
}

function addTime(map: Map<string, number[]>, key: string, timeMs: number) {
  const list = map.get(key)
  if (list) list.push(timeMs)
  else map.set(key, [timeMs])
}

function hasNear(
  map: Map<string, number[]>,
  key: string,
  timeMs: number,
  tolerance: number
) {
  const list = map.get(key)
  if (!list) return false
  for (const t of list) {
    if (Math.abs(t - timeMs) <= tolerance) return true
  }
  return false
}

function toBiliMode(mode?: string): 1 | 4 | 5 {
  if (mode === 'top') return 5
  if (mode === 'bottom') return 4
  return 1
}

function parseColor(color?: string) {
  if (typeof color === 'string' && color.startsWith('#')) {
    const hex = color.slice(1)
    if (/^[0-9a-f]{3,6}$/i.test(hex)) {
      const full =
        hex.length === 3
          ? hex
              .split('')
              .map((c) => c + c)
              .join('')
          : hex
      return parseInt(full, 16) & 0xffffff
    }
  }
  return 0xffffff
}

/** 生成稳定、数字形态的 dmid，避免和 B 站真实 id 冲突 */
function makeDmid(text: string, timeMs: number) {
  let hash = 2166136261
  const source = `${text}@${timeMs}`
  for (let i = 0; i < source.length; i++) {
    hash ^= source.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return String(1000000000000000 + (Math.abs(hash) % 900000000000000))
}

/** 统一成内部的候选弹幕形态 */
interface Candidate {
  timeMs: number
  mode: 1 | 4 | 5
  color: number
  text: string
}

function candidatesFromComments(comments: Comment[]): Candidate[] {
  return comments.map((comment) => ({
    timeMs: Math.round((comment.time || 0) * 1000),
    mode: toBiliMode(comment.mode),
    color: parseColor((comment.style as any)?.color),
    text: String(comment.text || '').trim(),
  }))
}

/**
 * 在按 `timeMs` 升序排好的数组里，用二分找第一个 `timeMs >= target` 的下标。
 *
 * 分段请求只关心自己那 6 分钟，整集上万个候选里 95% 是窗外——逐个比较既慢
 * 又白费，二分定位后直接切片。
 */
function lowerBound(items: Candidate[], target: number): number {
  let lo = 0
  let hi = items.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (items[mid].timeMs < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** 二分切出 `[startMs, endMs)` 的候选，并统计窗外条数 */
function sliceByWindow(
  items: Candidate[],
  startMs: number,
  endMs: number
): { items: Candidate[]; outside: number } {
  if (!items.length) return EMPTY_SLICE
  const from = lowerBound(items, startMs)
  const to = Math.max(from, lowerBound(items, endMs))
  if (from === 0 && to === items.length) return { items, outside: 0 }
  return {
    items: items.slice(from, to),
    outside: items.length - (to - from),
  }
}

const EMPTY_SLICE: { items: Candidate[]; outside: number } = {
  items: [],
  outside: 0,
}

/** 归并两个各自有序的候选数组（时间升序） */
function mergeSorted(left: Candidate[], right: Candidate[]): Candidate[] {
  if (!left.length) return right
  if (!right.length) return left
  const out: Candidate[] = []
  let i = 0
  let j = 0
  while (i < left.length && j < right.length) {
    if (left[i].timeMs <= right[j].timeMs) out.push(left[i++])
    else out.push(right[j++])
  }
  while (i < left.length) out.push(left[i++])
  while (j < right.length) out.push(right[j++])
  return out
}

/** 两路候选合起来的整集时间范围（各自有序，首尾即极值） */
function timeRange(a: Candidate[] | null, b: Candidate[] | null) {
  let min = Infinity
  let max = -Infinity
  for (const list of [a, b]) {
    if (!list || !list.length) continue
    if (list[0].timeMs < min) min = list[0].timeMs
    const last = list[list.length - 1].timeMs
    if (last > max) max = last
  }
  if (min === Infinity) return { min: 0, max: 0 }
  return { min, max }
}

interface PickResult {
  /** 最终要写进响应的字节；null 表示无需改写 */
  bytes: Uint8Array | null
  /** 注入的第三方弹幕条数 */
  injected: number
  /** 从原生弹幕里删掉的条数（过滤器对原生生效） */
  droppedNative: number
  /** 因不在本段时间窗内被丢掉的候选条数 */
  outOfWindow: number
  /** 候选被屏蔽词 / 类型开关 / 密度上限丢掉的条数 */
  filtered: number
  /** 候选与相同时段内其他弹幕合并掉的条数 */
  merged: number
  /** 候选因与原生弹幕重复被丢掉的条数 */
  dupNative: number
  /** 候选因与已注入弹幕重复被丢掉的条数 */
  dupInjected: number
  /** 候选空文本 */
  empty: number
}

/** 统一时间线上的一条弹幕：可能来自原生响应，也可能来自第三方候选 */
interface Entry {
  timeMs: number
  mode: number
  text: string
  /** >=0：原生记录下标；-1：第三方候选 */
  nativeIndex: number
  candidate?: Candidate
  /** 被后面的近似弹幕合并到时，指向保留下来代表它的那条 */
  absorbedBy?: Entry
  count: number
  /** 归一化文本；只在开启相似合并时算一次（见 pickComments 第 4 步） */
  norm?: string
  /** 在草图批次里的起始下标；只在开启相似合并时有效 */
  sketchOffset?: number
}

/**
 * 一次分段合并的全部工作。
 *
 * 过滤器对「画面上的所有弹幕」生效，所以原生记录也走同一条管线：屏蔽词和类型
 * 开关命中就从响应里剔掉，合并相似弹幕会把它的文字改成带计数的样子，每分钟上限
 * 则是在原生 + 第三方合起来之后统一抽样。只有真的要改写时才重建响应。
 */
function pickComments(
  candidates: Candidate[],
  request: SegRequest,
  raw: Uint8Array,
  filter: FilterConfig,
  /** 调用方已经用二分切好窗口，窗外条数（诊断用）在外面数好了传进来 */
  outOfWindowBase = 0
): PickResult {
  const decoded = decodeReply(raw)
  const blocked = createBlockChecker(filter)

  // ── 1. 原生弹幕过屏蔽词 / 类型 ──────────────────────────
  let blockedNative = 0
  const entries: Entry[] = []
  decoded.records.forEach((record, index) => {
    if (blocked(record.elem)) {
      blockedNative++
      return
    }
    entries.push({
      timeMs: record.elem.timeMs,
      mode: record.elem.mode,
      text: record.elem.text,
      nativeIndex: index,
      count: 1,
    })
  })

  // ── 2. 候选弹幕：时间窗 + 空文本 + 屏蔽词 / 类型 ────────
  let outOfWindow = outOfWindowBase
  let empty = 0
  let blockedCandidate = 0
  for (const item of candidates) {
    // 调用方传入的已是切好的窗口，这里留一道窄区间判断兜底
    if (item.timeMs < request.startMs || item.timeMs >= request.endMs) {
      outOfWindow++
      continue
    }
    if (!item.text) {
      empty++
      continue
    }
    if (blocked(item)) {
      blockedCandidate++
      continue
    }
    entries.push({
      timeMs: item.timeMs,
      mode: item.mode,
      text: item.text,
      nativeIndex: -1,
      candidate: item,
      count: 1,
    })
  }

  // ── 3. 去重：候选撞原生、以及多个来源之间互相撞 ──────────
  //
  // 无条件执行，没有开关：三方弹幕往往本身就包含当前视频的弹幕，不去重
  // 就是每条都显示两遍。判定用 dedupeKey（显示类型 + trim 后的原文），
  // 只做「确认是同一条」这种强断言，不做模糊匹配。
  //
  // 先按时间正序排一次：合并阶段要求正序（只朝后看固定窗口），来源间去重
  // 也要求正序（先来的保留）。旧实现在最后又排了一遍，排两次没有意义。
  entries.sort((a, b) => a.timeMs - b.timeMs)

  const nativeTimes = new Map<string, number[]>()
  for (const entry of entries) {
    if (entry.nativeIndex < 0) continue
    addTime(nativeTimes, dedupeKey(entry.mode, entry.text), entry.timeMs)
  }

  // 顺序遍历、往新数组 push：旧实现在循环里 `entries.splice(i, 1)`，大数组
  // 下每次删除都要搬移后面全部元素，整段退化成 O(N²) 的内存搬运。
  let dupNative = 0
  let dupInjected = 0
  const injectedTimes = new Map<string, number[]>()
  const kept: Entry[] = []
  for (const entry of entries) {
    if (entry.nativeIndex >= 0) {
      kept.push(entry)
      continue
    }
    const key = dedupeKey(entry.mode, entry.text)
    if (hasNear(nativeTimes, key, entry.timeMs, NATIVE_DEDUPE_MS)) {
      dupNative++
      continue
    }
    if (hasNear(injectedTimes, key, entry.timeMs, INJECT_DEDUPE_MS)) {
      dupInjected++
      continue
    }
    addTime(injectedTimes, key, entry.timeMs)
    kept.push(entry)
  }

  // ── 4. 合并相似弹幕（原生与第三方放在同一时间线上）──────
  // kept 已经是时间正序，合并只需朝后看固定窗口
  const windowMs = Math.max(0, filter.mergeWindowSec) * 1000
  const mergeOn = filter.enabled && filter.mergeSimilar && windowMs > 0
  const reps: Entry[] = []
  let merged = 0

  if (!mergeOn) {
    for (const entry of kept) reps.push(entry)
  } else {
    // 归一化与字符计数草图都只在进循环前算一次。旧实现把归一化埋在
    // isSimilar() 里，每次比对都要对两条文本各跑 6 次正则替换：
    // 单段 10,000 条弹幕就是上千万次。
    //
    // 草图放在一整块连续内存里（而不是每条一个 Uint8Array）：
    // 上万个小对象光分配和 GC 就比生成草图本身更贵。
    const sketches = createSketchBatch(kept.length)
    for (let i = 0; i < kept.length; i++) {
      const entry = kept[i]
      const norm = normalizeForCompare(entry.text)
      entry.norm = norm
      if (norm) entry.sketchOffset = fillSketchAt(sketches, i, norm)
    }

    // 精确命中表：mode → (归一化文本 → 该文本在窗口内最近一次出现的代表)。
    // 命中即 O(1) 合并，「哈哈哈哈」「泪目」这类刷屏根本不用进模糊比对。
    //
    // 分成两层而不是用 `${mode}|${norm}` 拼一个键：拼键会给每条弹幕都新建
    // 一个字符串，单段上万条就是上万个临时对象，GC 压力最后都记在合并这段
    // 的耗时上。`norm` 本来就已经在 Entry 上，直接拿它当内层键，零分配。
    const exact = new Map<number, Map<string, Entry>>()
    const startedAt = performance.now()
    // 熔断后整段只做 O(1) 精确合并：宁可少合并几条，也不能卡住主线程
    let fuzzyOn = true
    let processed = 0

    for (const entry of kept) {
      // 单段耗时熔断：超过预算后本段剩余条目只走精确合并。
      //
      // 这段必须放在循环最顶上，不能放在「成功保留下来」之后：被精确表
      // 接住、被模糊比对吸收的条目都会 continue 跳过后面，而高密度分段里
      // 绝大多数条目正是这两种结局——放在后面等于熔断永远不触发（实测
      // 单段 10,000 条时熔断一次都没响过）。
      if (fuzzyOn && ++processed % MERGE_BUDGET_EVERY === 0) {
        if (performance.now() - startedAt > MERGE_BUDGET_MS) {
          fuzzyOn = false
          traceEvent(
            `合并熔断：第 ${processed} 条时超过 ${MERGE_BUDGET_MS}ms，本段后续只做精确合并`
          )
        }
      }

      const norm = entry.norm || ''
      if (norm) {
        const bucket = exact.get(entry.mode)
        const rep = bucket?.get(norm)
        if (rep && entry.timeMs - rep.timeMs <= windowMs) {
          rep.count++
          entry.absorbedBy = rep
          merged++
          continue
        }
      }

      // 模糊比对只在「归一化后至少 3 个字」时才有意义（太短的只认真全等）
      if (fuzzyOn && norm.length >= 3) {
        const entryLen = norm.length
        // 每条弹幕在窗口内最多向前打量这么多条代表，密度再高也不会退化成
        // O(N²)。配额按「打量过的条数」计，而不是按「通过的条数」计：
        // 30 秒窗口里有上千条时，只按通过数计等于没有上限（长度与类型过滤
        // 掉的条目同样消耗 CPU）。
        //
        // 注意到 reps 本身是时间升序的，所以「朝前打量」第 k 条就是
        // reps[reps.length - 1 - k]，把起点与边界一次性算好，省掉循环里的减法。
        const from = Math.max(0, reps.length - MERGE_FUZZY_LIMIT)
        for (let i = reps.length - 1; i >= from; i--) {
          const rep = reps[i]
          if (entry.timeMs - rep.timeMs > windowMs) break
          if (rep.mode !== entry.mode) continue
          const repNorm = rep.norm || ''
          // 编辑距离至少是长度差，差超过阈值时结果必然超限，不用算
          const diff = entryLen - repNorm.length
          if (diff > MAX_SIMILAR_DIST || -diff > MAX_SIMILAR_DIST) continue
          // 字符集合草图给出编辑距离的严格下界：下界已超限就一定不相似。
          // 这一步把进 DP 的候选砍掉 98% 以上，判定结果与不做前筛完全相同。
          if (
            entry.sketchOffset !== undefined &&
            rep.sketchOffset !== undefined &&
            sketchRulesOut(sketches, rep.sketchOffset, entry.sketchOffset)
          ) {
            continue
          }
          if (!isSimilarNormalized(repNorm, norm)) continue
          rep.count++
          entry.absorbedBy = rep
          merged++
          break
        }
        if (entry.absorbedBy) continue
      }

      reps.push(entry)
      if (norm) {
        let bucket = exact.get(entry.mode)
        if (!bucket) {
          bucket = new Map<string, Entry>()
          exact.set(entry.mode, bucket)
        }
        // 只登记「最近一次」：同一句更早的代表已被它取代（窗口判断仍靠
        // timeMs 差，这里存最新那条才能让窗口内的后续条目正确合并）。
        bucket.set(norm, entry)
      }
    }
  }

  // ── 5. 每分钟上限：原生 + 第三方放在一起抽样 ────────────
  const slots: (FilterTarget & { entry: Entry })[] = reps.map((entry) => ({
    timeMs: entry.timeMs,
    mode: entry.mode,
    text: entry.count > 1 ? `${entry.text} (${entry.count})` : entry.text,
    entry,
  }))
  // 密度上限属于过滤器的一部分：「已启用」关掉时整条过滤管线都该停手，
  // 否则用户看到「原生弹幕与注入弹幕都原样显示」的说明，实际却还在被抽稀。
  // 面板文案（panel.ts 的 filterTip）与 filters.ts 的 applyFilter 都是这个口径。
  const survived = new Set(
    applyDensity(slots, filter.enabled ? filter.perMinute : 0).kept
  )

  // ── 6. 落成最终的响应 ──────────────────────────────────
  const finalBodies = new Array<Uint8Array | null>(decoded.records.length).fill(null)
  const finalInjected: InjectElem[] = []
  let injected = 0
  let droppedNative = 0
  // 原生是否被改写过（被屏蔽的、被密度抽掉的、合并后改文字的），
  // 只要有一条就算改写，否则原样返回这次响应
  let nativeChanged = blockedNative > 0

  for (const slot of slots) {
    if (!survived.has(slot)) {
      if (slot.entry.nativeIndex >= 0) {
        droppedNative++
        nativeChanged = true
      }
      continue
    }
    const { entry } = slot
    if (entry.nativeIndex >= 0) {
      // 计数大于 1 时要改文字，其余字段按原字节保留
      if (entry.count > 1) {
        finalBodies[entry.nativeIndex] = replaceElemText(
          decoded.records[entry.nativeIndex].body,
          `${entry.text} (${entry.count})`
        )
        nativeChanged = true
      } else {
        finalBodies[entry.nativeIndex] = decoded.records[entry.nativeIndex].body
      }
      continue
    }
    if (injected >= MAX_PER_SEGMENT) continue
    injected++
    finalInjected.push({
      timeMs: entry.timeMs,
      mode: entry.mode,
      color: entry.candidate?.color ?? 0xffffff,
      text: slot.text,
      dmid: makeDmid(entry.text, entry.timeMs),
      oid: request.oid,
    })
  }

  const changed = nativeChanged || finalInjected.length > 0

  return {
    bytes: changed ? rebuildReply(decoded, (_elem, index) => finalBodies[index], finalInjected) : null,
    injected: finalInjected.length,
    droppedNative,
    outOfWindow,
    filtered: blockedNative + blockedCandidate,
    merged,
    dupNative,
    dupInjected,
    empty,
  }
}

/** 当前播放位置（毫秒），拿不到返回 -1 */
function playbackMs() {
  try {
    const video = document.querySelector('video') as HTMLVideoElement | null
    return video && isFinite(video.currentTime)
      ? Math.round(video.currentTime * 1000)
      : -1
  } catch (error) {
    return -1
  }
}

/** 记录本次合并被丢弃的原因，面板上直接展示，方便一轮定位 */
function detail(reason: string) {
  state.stats.lastDetail = reason
  notifyStats()
  return null
}

function buildInjections(
  request: SegRequest,
  bytes: Uint8Array
): Uint8Array | null {
  state.stats.lastSeg = request.index ?? null
  state.stats.lastWindow = `${Math.round(request.startMs / 1000)}-${Math.round(request.endMs / 1000)}s`
  if (!state.enabled) return detail('开关未开启')
  // 请求的 cid 和当前页面不一致（比如预加载下一集）时不合并
  if (state.cid && request.oid && state.cid !== request.oid) {
    return detail(`cid 不匹配：页面 ${state.cid} / 请求 ${request.oid}`)
  }

  // 弹弹play 和 URL 来源可以同时生效。
  // 两路都已经是按时间升序的数组（见 setComments / collectItems），
  // 这里只按本段窗口二分切出需要的部分，不再对整集重新 map + sort。
  const fromComments = state.comments ? commentCandidates : null
  let allUrls: Candidate[] = []
  try {
    allUrls = collectItems()
  } catch (error) {
    return detail(`读取 URL 源失败：${errorMessage(error)}`)
  }

  const commentSlice = fromComments
    ? sliceByWindow(fromComments, request.startMs, request.endMs)
    : EMPTY_SLICE
  const urlSlice = sliceByWindow(allUrls, request.startMs, request.endMs)
  // 两路各自有序，归并即可（O(n)，不必再排一次）
  const candidates = mergeSorted(commentSlice.items, urlSlice.items)
  const outOfWindow = commentSlice.outside + urlSlice.outside
  // 「有条目」的判据要看整集，而不是本段窗口：窗口外有候选时这一段没命中
  // 不代表我们没准备好数据，不能算 missed。
  const totalCandidates = (fromComments ? fromComments.length : 0) + allUrls.length

  traceEvent(
    `build seg=${request.index} comments=${commentSlice.items.length}/${fromComments?.length ?? 0}` +
      ` urls=${urlSlice.items.length}/${allUrls.length}` +
      ` 候选=${candidates.length} startMs=${Math.round(request.startMs)}` +
      ` endMs=${Math.round(request.endMs)}`
  )

  // 没有候选时只把当前播放窗口记为 missed。播放器打开弹幕列表时会预取
  // 其它分段，那些分段没有第三方弹幕并不代表当前播放段已经被缓存；如果
  // 也计入 missed，面板会误报「当前段已缓存，刷新生效」。
  //
  // missed 的语义 = 「这一段在我们拿到候选之前就被取走了，播放器不会再重发」。
  // 它才是「需要刷新页面」的真实判据；`requests` 只表示请求发出过。
  const now = playbackMs()
  const ahead = now >= 0 && request.startMs > now + 30 * 1000
  const behind = now >= 0 && request.endMs < now - 60 * 1000

  // 即使一个候选都没有也要继续：过滤器要作用在原生弹幕上，
  // 「没有第三方弹幕」不等于「这段响应不用改」。
  state.stats.available = totalCandidates
  // 整集一条候选都没有 = 这一段是在我们准备好之前就被取走的，
  // 播放器不会重发，只能刷新页面。面板据此提示「本段已缓存，刷新生效」。
  if (!totalCandidates && !ahead && !behind) {
    state.stats.missed++
    traceEvent(`MISS seg=${request.index} now=${now} ahead=${ahead} behind=${behind}`)
  } else if (!totalCandidates) {
    traceEvent(`skip-miss seg=${request.index} now=${now} ahead=${ahead} behind=${behind}`)
  }
  const mergeStart = performance.now()
  const result = pickComments(candidates, request, bytes, loadFilter(), outOfWindow)
  state.stats.mergeMs = performance.now() - mergeStart
  if (result.filtered) state.stats.filtered += result.filtered
  if (result.merged) state.stats.merged += result.merged
  if (result.droppedNative) state.stats.droppedNative += result.droppedNative

  if (!result.bytes) {
    const nativeTotal = decodeReply(bytes).records.length
    if (!totalCandidates) {
      return detail(`没有候选弹幕，原生 ${nativeTotal} 条也不需要过滤，本段原样放行`)
    }
    // 打开右侧弹幕列表会一次性预取全部分段，那些段落在播放位置之外，
    // 本来就没有候选弹幕，不该显示成「全被丢弃」。
    if (ahead || behind) {
      return detail(
        `预取段（当前播放 ${Math.round(now / 1000)}s，本段 ${Math.round(
          request.startMs / 1000
        )}-${Math.round(request.endMs / 1000)}s），无需注入`
      )
    }

    // 候选时间范围能一眼看出「这一段本来就没弹幕」还是「时间轴整体错位」。
    // 用整集范围（有序数组首尾即极值），窗口内的切片区段说明不了错位。
    const { min, max } = timeRange(fromComments, allUrls)
    return detail(
      `候选 ${totalCandidates} 条全被丢弃（窗外 ${result.outOfWindow}／过滤 ${result.filtered}／合并 ${result.merged}／撞原生 ${result.dupNative}／自撞 ${result.dupInjected}／空 ${result.empty}；本段 ${Math.round(
        request.startMs / 1000
      )}-${Math.round(request.endMs / 1000)}s，原生 ${nativeTotal} 条，候选 ${(
        min / 1000
      ).toFixed(1)}-${(max / 1000).toFixed(1)}s）`
    )
  }

  state.stats.segments++
  state.stats.injected += result.injected
  // 记下最近一次成功注入时的 cid 与候选代数：面板用它们判断「当前段的
  // 弹幕是按哪次候选合并的」。重选集数后 commentsEpoch 已前进，这段注入
  // 追平代数之前，isStaleSegment() 都算 stale；换集（cid 变）后新段一旦
  // 注入成功，两条记录立刻追上，stale 状态自动解除。
  lastInjectedOid = request.oid ?? null
  lastInjectedEpoch = commentsEpoch
  state.stats.lastMergedSeg = request.index ?? null
  const touches = [
    result.droppedNative ? `密度裁剪原生 ${result.droppedNative}` : '',
    result.filtered ? `过滤 ${result.filtered}` : '',
    result.merged ? `合并 ${result.merged}` : '',
    result.dupNative ? `原生去重 ${result.dupNative}` : '',
  ]
    .filter(Boolean)
    .join('，')
  state.stats.lastDetail = result.injected
    ? `本段注入 ${result.injected} 条${touches ? `，${touches}` : ''}`
    : `本段未注入${touches ? `，只做了${touches}` : ''}`
  notifyStats()
  return result.bytes
}

/**
 * 播放器实际请求的 cid 变了（切了分P / 切了集）。
 *
 * 为什么需要这个：切分P 时 URL 上的 `?p=` 不一定更新，`__INITIAL_STATE__`
 * 更是只在首屏写过一次，于是面板那边靠读页面信息压根发现不了换集；
 * 但播放器每次换集都必须用新 cid 去请求弹幕。所以这里把「拦截到的 cid」
 * 当成换集的最可靠信号，让面板据此重新匹配集数。
 */
const cidListeners = new Set<(cid: number) => void>()

export function onCidChange(listener: (cid: number) => void) {
  cidListeners.add(listener)
  return () => {
    cidListeners.delete(listener)
  }
}

function notifyCid(cid: number) {
  if (!cidListeners.size) return
  for (const listener of cidListeners) {
    try {
      listener(cid)
    } catch (error) {
      console.warn('[danmaku-enhance] cid 变化回调出错', error)
    }
  }
}

/** 上一次见到的请求 cid，用来发现「换集了」 */
let lastRequestOid: number | null = null
/** 本页面上是否放行过扣留（releaseHold 置位，resetPageState 清零） */
let holdEverReleased = false
/** 最近一次成功注入分段时的 oid；面板用它判断「当前段合并自哪次候选」 */
let lastInjectedOid: number | null = null
/** 候选代数：setComments 每换一版候选就 +1（重选集数/换番剧都会变） */
let commentsEpoch = 0
/** 最近一次成功注入分段时用的候选代数 */
let lastInjectedEpoch = -1

/**
 * 当前段是否仍按旧候选合并（stale）。
 *
 * 两个触发场景，判据合一：
 * 1. 弹弹play匹配区**重选集数/换番剧**——视频与 cid 都不变，唯一信号是
 *    setComments 换了候选代数，而已注入分段还停留在旧代数上；
 * 2. **切分P/换集**（cid 变）——旧 cid 的分段还挂在播放器里，新 cid 的
 *    分段尚未注入成功（lastInjectedOid 停在旧 cid 上）。
 */
export function isStaleSegment() {
  // 从没注入过任何段：谈不上新旧
  if (lastInjectedEpoch < 0) return false
  // 当前候选代数更新：重选过集数，但还没注入过任何一段用新候选的弹幕
  if (commentsEpoch !== lastInjectedEpoch) return true
  // 注入过的段属于别的 cid（换集后新段还没到）：当前段不属于本集
  if (state.cid && lastInjectedOid !== state.cid) return true
  return false
}

/**
 * 换集/切分P 时把「本集的分段统计」清零。
 *
 * 只在 countRequest 发现播放器请求的 cid 变了时调用 —— 这是唯一可靠的换集
 * 信号（切分P 时 URL 的 p 与 __INITIAL_STATE__ 都可能不更新）。**不能**放到
 * 面板的 onCidChange / resetForPage 里做：notifyCid 是 countRequest 同步发出
 * 的，而面板还要先 await 一次网络往返才 setCid，等它动手时新集首段早已计过
 * 数、甚至已经注入成功，再清零会把它们一起抹掉，状态行反而退回「等待播放器
 * 请求弹幕…」。
 *
 * 刻意**不动** commentsEpoch / lastInjectedEpoch / lastInjectedOid：
 * isStaleSegment() 靠它们判断「画面上还是上一集的弹幕」，清了就再也没法
 * 提示用户刷新。
 */
function resetSegmentStats() {
  const hook = state.stats.hook
  state.stats = emptyStats()
  state.stats.hook = hook
}

/** 记一次弹幕分段请求（不管开关是否开启都记，方便诊断） */
function countRequest(request: SegRequest | undefined) {
  if (!request) return
  const oid = request.oid
  // 播放器请求的 cid 变了 = 真的换集了。这条信号比读页面信息可靠得多：
  // 切分P 时 URL 上的 p 不一定更新、__INITIAL_STATE__ 也不会重写。
  // 首帧（lastRequestOid 还是 null）不算换集，否则会把首段统计抹掉。
  const switched = !!oid && oid !== lastRequestOid
  if (switched) {
    if (lastRequestOid !== null) {
      resetSegmentStats()
      // 新集首段会立刻看 state.comments / state.cid：面板要等一次网络往返
      // 才反查到新 cid 并重新匹配，这段时间里旧候选会让首段提前放行，
      // 而 buildInjections 又会因为 cid 不匹配把它整段丢掉（连 missed
      // 都不计）。这里同步清掉候选并预登记 expecting，把首段留住。
      state.comments = null
      commentCandidates = null
      state.cid = oid!
      if (state.enabled) state.expecting = true
    }
    lastRequestOid = oid!
  }
  state.stats.requests++
  if (state.enabled) state.stats.armed++
  if (switched) notifyCid(oid!)
}

/**
 * 让播放器重新拉一遍弹幕。
 *
 * 播放器按 cid 把分段缓存在内存里，开关是在视频已经在播之后才打开的，
 * 这时当前分段早已请求过、不会再发请求，hook 也就没机会合并。
 * 这里挨个试常见的重新加载手段，每种都等一会儿看请求计数有没有涨。
 */
const RELOAD_WAIT_MS = 800

function requestTicks() {
  return state.stats.requests
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

/** 播放器控制器（不同版本挂在不同的全局变量上） */
function playerController(): any {
  const win = window as any
  return (
    win.player ||
    win.bilibiliPlayer ||
    win.__BILI_PLAYER__ ||
    win.playerConfig?.player
  )
}

export async function forceReloadDanmaku(): Promise<string> {
  const player = playerController()

  // 运行时强制重发弹幕的方案全部试过并被否掉：
  // reloadDanmaku/setDanmaku/弹幕开关在播放器 bundle 里不存在或只是渲染
  // 开关；player.reload 会整集重载把进度跳走；跨段 seek 会把播放位置挪走。
  // 现在唯一的用途是换集后探测播放器是否自行重发了请求——不再主动
  // 触发任何跳转，只观察 800ms 内 requests 计数有没有自然增长。
  const before = requestTicks()
  await sleep(RELOAD_WAIT_MS)
  return requestTicks() > before ? '播放器自行重载' : ''
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer
}

/** 记下模块加载时的构造器，换成页面 realm 之前也能用 */
const XmlHttpRequestCtor = XMLHttpRequest

/**
 * 跨 realm 时 `x instanceof ArrayBuffer` 会失效（页面那份 ArrayBuffer
 * 和油猴沙箱的构造器不是同一个），所以按鸭子类型判断。
 */
function asBytes(raw: unknown): Uint8Array | null {
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  if (Object.prototype.toString.call(raw) !== '[object ArrayBuffer]') {
    return null
  }
  try {
    return new Uint8Array(raw as ArrayBuffer)
  } catch (error) {
    return null
  }
}


/**
 * 合并逻辑本身。raw 由调用方从「原始 getter」取出，保证不会递归。
 * 同一个 xhr 只合并一次，后续读取复用结果。
 */
function mergeResponse(
  xhr: XHRWithContext,
  request: SegRequest,
  raw: unknown
): unknown {
  const cached = xhr.__kdMerged
  if (cached) return cached.result ?? raw

  if (xhr.readyState !== 4) return raw
  if (xhr.status !== 200) {
    // 304 = 该分段没有弹幕，属于正常情况
    if (xhr.status !== 304) state.stats.lastDetail = `响应状态 ${xhr.status}`
    return raw
  }

  const bytes = asBytes(raw)
  if (!bytes) {
    state.stats.lastDetail = `响应不是 ArrayBuffer（responseType=${JSON.stringify(
      (xhr as any).responseType
    )}，实际 ${Object.prototype.toString.call(raw)}）`
    return raw
  }

  let result: ArrayBuffer | null = null
  try {
    const merged = buildInjections(request, bytes)
    if (merged) result = toArrayBuffer(merged)
  } catch (error) {
    const msg = errorMessage(error)
    state.stats.lastDetail = `合并异常：${msg}`
    console.warn('[danmaku-enhance] 合并弹幕失败', error)
  }
  // 只在真的合并出内容时缓存：否则等弹弹play 数据到位后，
  // 播放器再读一次同一个响应还能补上。
  if (result) xhr.__kdMerged = { result }
  return result ?? raw
}

/**
 * 在原型上替换 response getter。之前用实例上的 defineProperty，
 * 但只要页面某处缓存了原型 getter 再 .call(xhr)，实例属性就被绕过，
 * 表现为「请求发出去了、播放器一次都没读」。
 */
/**
 * 沿原型链找 `response` 的访问器。油猴沙箱里它未必是 prototype 的自有属性，
 * 直接 getOwnPropertyDescriptor 会拿到 undefined，补丁就静默失效了。
 */
function findResponseAccessor(
  proto: unknown
): { holder: any; desc: PropertyDescriptor } | null {
  let obj: any = proto
  let depth = 0
  while (obj && depth < 8) {
    try {
      const desc = Object.getOwnPropertyDescriptor(obj, 'response')
      if (desc && typeof desc.get === 'function') return { holder: obj, desc }
    } catch (error) {
      // 跨 realm 的代理对象取描述符可能抛错，继续往上找
    }
    obj = Object.getPrototypeOf(obj)
    depth++
  }
  return null
}

function installResponseGetter(target?: any): boolean {
  const Ctor = target?.XMLHttpRequest || XmlHttpRequestCtor
  const proto = Ctor?.prototype
  if (!proto) {
    state.stats.hook = '找不到 XMLHttpRequest.prototype'
    return false
  }

  const found = findResponseAccessor(proto)
  if (!found) {
    state.stats.hook = '原型链上找不到 response 访问器'
    return false
  }
  const { holder, desc } = found
  if ((holder as any).__kdResponsePatched) {
    state.stats.hook = 'ok'
    return true
  }

  const originalGet = desc.get as (this: XMLHttpRequest) => unknown
  try {
    Object.defineProperty(holder, 'response', {
      configurable: true,
      enumerable: desc.enumerable,
      get(this: XHRWithContext) {
        const raw = originalGet.call(this)
        const ctx = this.__kdCtx
        if (!ctx) return raw
        this.__kdRead = true
        if (!state.enabled) return raw
        state.stats.reads++
        return mergeResponse(this, ctx, raw)
      },
    })
  } catch (error) {
    state.stats.hook = `替换 response 失败：${(error as Error).message}`
    return false
  }

  ;(holder as any).__kdResponsePatched = true
  state.stats.hook = 'ok'
  return true
}

/**
 * 记录一个分段请求的完整生命周期。播放器不读 response 时，靠这些字段区分
 * 「请求被取消了」「请求还在路上」「请求完成了但没人读」三种情况。
 */
function trackRequest(xhr: XHRWithContext, request: SegRequest) {
  const describe = (why: string) => {
    const seg = request.index ? `第${request.index}段` : '分段'
    state.stats.lastState = `${seg} ${why} readyState=${xhr.readyState} status=${
      (xhr as any).status
    } responseType=${JSON.stringify((xhr as any).responseType)} read=${
      xhr.__kdRead ? 'yes' : 'no'
    }`
  }

  describe('发出')
  try {
    xhr.addEventListener('load', () => describe('load'))
    xhr.addEventListener('error', () => describe('error'))
    xhr.addEventListener('abort', () => describe('abort'))
    xhr.addEventListener('timeout', () => describe('timeout'))
    xhr.addEventListener('readystatechange', () => {
      if (xhr.readyState >= 2) describe(`rs${xhr.readyState}`)
    })
  } catch (error) {
    // 个别实现不允许加监听，忽略
  }
}

/**
 * 等匹配出结果。播放器往往在弹弹play 返回之前就请求了第一段，
 * 现在请求由我们接管，可以放心地等数据到齐再回填回调。
 *
 * 两种模式：
 *
 * **普通页面**：判据是 `expecting || loading`，上界 LOAD_WAIT_MS。
 *   - `expecting` 由 panel 在决定匹配的那一刻置真，覆盖「请求比匹配更早到」
 *     这个首段必踩的窗口；
 *   - `loading` 是匹配真的在跑。
 *   两者都没有 = 这次页面压根不打算匹配（开关关着、或匹配已失败收场），
 *   立刻放行，不要让播放器等一个永远不来的结果。
 *
 * **白名单页面（hold）**：**没有超时**，一直扣到有结果 / 用户手动点播放。
 *   匹配失败也照样扣住——用户要的就是「没匹配上就先别浪费这一段」，
 *   只有他自己点播放（`releaseHold()`）才放行。
 *   扣住的只是弹幕那一路请求，视频本身照常能放，所以无限期挂着不会
 *   让播放器转圈；页面换了（`state.hold` 变假）也会立刻收手，避免旧页面
 *   上残留的请求把内存吊死。
 */
async function waitForLoading() {
  // ⚠️ 这里不能写成 `if (state.comments) return`：弹弹play 明确返回 0 条时
  // 面板会 `setComments([])`，而 **空数组在 JS 里是真值**，那一行会把
  // 「这一集没有弹弹play弹幕」当成「弹幕已就绪」直接放行，白名单扣留被
  // 整段绕过。此时的 URL 来源往往还没拉完，那一段就在没有任何第三方
  // 弹幕的情况下被交给播放器，播放器按 cid 缓存后不会重发——表现为
  // 「该集没有弹幕 + 手动加了 URL 源，首段仍丢，要刷新才生效」。
  //
  // 真正「有候选可用」的判据是 length > 0。空数组代表「弹弹play 这条路
  // 已经走到头，但结果为空」，此时该继续扣住，等 URL 来源出结果。
  const commentsReady = () => !!state.comments && state.comments.length > 0
  // 弹弹play 这一路已经确认过（匹配失败 = null 不算），且 URL 源已经有条目：
  // 一样算「有候选」，可以直接放行。白名单未匹配时 comments 仍是 null，
  // 继续扣留。
  const urlItemsReady = () => state.comments !== null && collectItems().length > 0
  // URL 来源还没恢复完 / 还在拉：普通页面值得多等一会儿，否则首段
  // 会在 URL 弹幕到位之前就被取走并缓存。
  const urlPending = () => state.urlRestoring || hasLoadingUrlSource()

  if (commentsReady() || urlItemsReady()) return

  // 注意：hold 不能在入口快照。白名单判定（syncForced）可能比首段请求
  // 晚到几十毫秒，快照成 false 就再也切不进扣留了。
  let countedHold = false
  traceEvent(
    `waitForLoading 进入 hold=${state.hold} released=${state.holdReleased}` +
      ` expecting=${state.expecting} loading=${state.loading !== null}` +
      ` comments=${state.comments ? state.comments.length : 'null'}`
  )
  const deadline = Date.now() + LOAD_WAIT_MS

  while (true) {
    const hold = state.hold
    if (hold && !countedHold) {
      countedHold = true
      state.stats.held++
    }

    if (commentsReady() || urlItemsReady()) {
      traceEvent('waitForLoading 退出：已有候选')
      return
    }

    if (hold) {
      // 用户手动播放 / 主动放弃等待：立刻放行
      if (state.holdReleased) {
        traceEvent('waitForLoading 退出：holdReleased')
        return
      }
      // 页面已经不归白名单管了（换视频、换集、开关关掉），没有理由再扣
      if (!state.hold) {
        traceEvent('waitForLoading 退出：hold 已关闭')
        return
      }
      // 这里**不要**因为「弹弹play 已确认该集没有弹幕」就 return。
      // 白名单的语义是「匹配出结果之前一直扣住，只有用户点播放才放行」
      // （见 settleForced → giveUpHold 里 `if (forced) return`）。
      // 提前 return 会把这一段在「还没有任何候选」的状态下交给播放器，
      // 播放器按 cid 缓存后不会重发——用户随后手动加 URL 源也追不回来，
      // 只能刷新页面。曾在这里加过 `comments 为空 && 无 URL 源` 的早退，
      // 表现就是「手动选集 + 手动加 URL 源，仍提示刷新」。
      // 一直扣着是安全的：视频本身就是暂停的，播放器不会等这段弹幕。
      // 先睡一下再取 loading，避免 loading 已 resolve 时空转
      await new Promise<void>((resolve) => setTimeout(resolve, 100))
      const loading = state.loading
      if (loading) {
        await loading.then(
          () => undefined,
          () => undefined
        )
      }
      continue
    }

    // 普通页面只有有限等待，超时就不等了
    if (Date.now() >= deadline) {
      traceEvent('waitForLoading 退出：普通页面超时')
      return
    }

    // 判据是「有匹配在路上」或者「马上会有一次匹配」：
    // loading 在跑就等它，只有 expecting 就先小睡再取一次。
    // 两者都没有时，如果 URL 源还在恢复/拉取，也再等等它。
    const loading = state.loading
    if (!loading) {
      if (!state.expecting) {
        if (urlPending()) {
          traceEvent('waitForLoading 等待 URL 源')
          await sleep(50)
          continue
        }
        traceEvent('waitForLoading 退出：无 loading 也无 expecting')
        return
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50))
      continue
    }
    await loading.then(
      () => undefined,
      () => undefined
    )
    // 这一轮匹配已经结束却没有候选：
    // - `null` = 没匹配上。若 URL 源还在恢复/拉取，再等等；否则收手。
    // - `[]` = 弹弹play 明确说这集没有弹幕。同理，URL 源还在拉就继续等。
    if (!state.comments || state.comments.length === 0) {
      if (urlPending()) {
        traceEvent('waitForLoading 等待 URL 源（匹配已结束）')
        await sleep(50)
        continue
      }
      traceEvent('waitForLoading 退出：匹配结束但无候选')
      return
    }
  }
}

// ── 接手整个 XHR（思路来自 pakku.js）────────────────────────
//
// 只读写时拦截不可靠：播放器可能把 load 回调注册在别处、或者根本不读
// 我们挂的 getter。pakku.js 的办法是干脆不调用原生 send —— 自己把字节
// 取回来，把 response/status/readyState 变成可写属性后手动回填，
// 再直接调用播放器注册过的回调。这样播放器拿到的一定是合并后的数据。

const LOAD_EVENTS = ['load', 'readystatechange', 'loadend']

/** 自己把分段字节取回来（GM 请求，绕过页面 CORS 与缓存） */
function fetchSegBytes(url: string): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    GM_xmlhttpRequest({
      url,
      method: 'GET',
      responseType: 'arraybuffer',
      timeout: 8000,
      onload: (res: any) => {
        // 304 = 这一段没有原生弹幕，按空处理（第三方弹幕照样注入）
        if (res.status === 304) {
          resolve(new Uint8Array(0))
          return
        }
        if (res.status >= 200 && res.status < 400) {
          resolve(new Uint8Array(res.response || new ArrayBuffer(0)))
          return
        }
        reject(new Error(`HTTP ${res.status}`))
      },
      onerror: () => reject(new Error('网络错误')),
      ontimeout: () => reject(new Error('请求超时')),
    })
  })
}

/** 把合并后的字节写成这个 xhr 自己的响应 */
function writeResponse(xhr: XHRWithContext, bytes: Uint8Array, url: string) {
  const fields = [
    'response',
    'responseText',
    'responseURL',
    'readyState',
    'status',
    'statusText',
    'getAllResponseHeaders',
    'getResponseHeader',
  ]
  for (const key of fields) {
    try {
      Object.defineProperty(xhr, key, { configurable: true, writable: true })
    } catch (error) {
      // 个别环境不让改，忽略
    }
  }

  const type = (xhr as any).responseType
  const buffer = toArrayBuffer(bytes)
  if (type === 'arraybuffer' || type === 'blob') {
    ;(xhr as any).response =
      type === 'blob'
        ? new Blob([buffer], { type: 'application/octet-stream' })
        : buffer
    ;(xhr as any).responseText = ''
  } else {
    const text = new TextDecoder('utf-8').decode(bytes)
    ;(xhr as any).response = text
    ;(xhr as any).responseText = text
  }

  ;(xhr as any).responseURL = url
  ;(xhr as any).readyState = 4
  ;(xhr as any).status = 200
  ;(xhr as any).statusText = 'OK'
  ;(xhr as any).getAllResponseHeaders = () =>
    'Content-Type: application/octet-stream\r\n'
  ;(xhr as any).getResponseHeader = (name: string) =>
    String(name).toLowerCase() === 'content-type'
      ? 'application/octet-stream'
      : null
}

/** 按注册顺序调用播放器自己的回调，事件对象照着 LoadEvent 伪造 */
function fireCallbacks(xhr: XHRWithContext, callbacks: LoadCallback[]) {
  for (const [type, cb] of callbacks) {
    const event = {
      type,
      target: xhr,
      currentTarget: xhr,
      srcElement: xhr,
      isTrusted: true,
      bubbles: false,
      cancelable: false,
      composed: false,
      defaultPrevented: false,
      eventPhase: 2,
      timeStamp: 0,
      lengthComputable: false,
      loaded: 1,
      total: 1,
    }
    try {
      cb.call(xhr, event)
    } catch (error) {
      console.warn('[danmaku-enhance] 播放器回调执行失败', type, error)
    }
  }
}

function patchXHR(target?: any): boolean {
  const Ctor = target?.XMLHttpRequest || XmlHttpRequestCtor
  const proto = Ctor?.prototype as XHRWithContext
  if (!proto) return false
  if ((proto as any).__kdPatched) return true

  const originalOpen = proto.open
  const originalSend = proto.send
  const originalAddEventListener = proto.addEventListener

  ;(proto as any).open = function (
    this: XHRWithContext,
    method: string,
    url: string | URL,
    ...rest: unknown[]
  ) {
    // 播放器可能复用同一个 XHR 实例；每次 open 都必须丢掉上一次请求的
    // 回调、合并结果和 aborted/read 标记，否则会把旧响应带到新分段。
    this.__kdCallbacks = undefined
    this.__kdAborted = false
    this.__kdMerged = undefined
    this.__kdRead = false
    try {
      const href = typeof url === 'string' ? url : url.href
      this.__kdUrl = new URL(href, location.href).href
      this.__kdCtx = parseSegRequest(href)
    } catch (error) {
      this.__kdCtx = undefined
      this.__kdUrl = undefined
    }
    return (originalOpen as any).apply(this, [method, url, ...rest])
  }

  // 播放器普遍用 addEventListener 注册 load，先把这些回调截下来
  ;(proto as any).addEventListener = function (
    this: XHRWithContext,
    name: string,
    cb: any,
    options?: any
  ) {
    if (LOAD_EVENTS.indexOf(name) >= 0 && typeof cb === 'function') {
      if (!this.__kdCallbacks) this.__kdCallbacks = []
      this.__kdCallbacks.push([name, cb])
    }
    if (name === 'abort') {
      const mark = () => {
        this.__kdAborted = true
      }
      try {
        originalAddEventListener.call(this, 'abort', mark, options)
      } catch (error) {
        // 忽略
      }
      // 挂完自己的标记继续转发：播放器自己的 abort 监听也要照常注册，
      // 否则它以为请求被取消了却收不到事件（早先这里 return 掉了）
    }
    return originalAddEventListener.call(this, name, cb, options)
  }

  ;(proto as any).send = function (
    this: XHRWithContext,
    body?: Document | XMLHttpRequestBodyInit | null
  ) {
    const request = this.__kdCtx
    countRequest(request)
    if (!request || !state.enabled) {
      return originalSend.call(this, body as any)
    }

    const xhr = this
    state.stats.xhrs++
    trackRequest(xhr, request)

    const callbacks: LoadCallback[] = (xhr.__kdCallbacks || []).slice()
    const onReadyState = (xhr as any).onreadystatechange
    const onLoad = (xhr as any).onload
    const onLoadEnd = (xhr as any).onloadend
    if (typeof onReadyState === 'function') {
      callbacks.push(['readystatechange', onReadyState])
    }
    if (typeof onLoad === 'function') callbacks.push(['load', onLoad])
    if (typeof onLoadEnd === 'function') callbacks.push(['loadend', onLoadEnd])

    const url = xhr.__kdUrl
    // 没有回调、或者连 URL 都没记下来，就老老实实走原生
    if (!callbacks.length || !url) {
      state.stats.lastDetail = callbacks.length
        ? '没拿到请求 URL，退回原生请求'
        : '播放器没注册 load 回调，退回原生请求'
      return originalSend.call(this, body as any)
    }

    void (async () => {
      let bytes: Uint8Array | null = null
      try {
        bytes = await fetchSegBytes(url)
      } catch (error) {
        state.stats.lastDetail = `自行拉取失败退回原生：${errorMessage(error)}`
      }

      if (xhr.__kdAborted) {
        state.stats.lastDetail = '接管期间播放器取消了请求'
        return
      }

      if (!bytes) {
        try {
          originalSend.call(xhr, body as any)
        } catch (error) {
          state.stats.lastDetail = `退回原生发送失败：${errorMessage(error)}`
        }
        return
      }

      // 字节已经到手，可以安心等匹配结果——播放器不拿到回调就不会走
      await waitForLoading()

      // 等待期间播放器可能已经取消这次请求（切集、销毁播放器）；
      // 这时再回填响应会把字节塞进一个已经废弃的 XHR。
      if (xhr.__kdAborted) {
        state.stats.lastDetail = '接管期间播放器取消了请求'
        return
      }

      // 等待期间用户把开关关掉了：按原样放行，别做任何合并
      if (!state.enabled) {
        state.stats.lastDetail = '等待结束时开关已关闭，原样放行'
        writeResponse(xhr, bytes, url)
        state.stats.reads++
        state.stats.delivered++
        fireCallbacks(xhr, callbacks)
        return
      }

      let merged = bytes
      try {
        const injected = buildInjections(request, bytes)
        if (injected) merged = injected
      } catch (error) {
        state.stats.lastDetail = `合并异常：${errorMessage(error)}`
      }

      writeResponse(xhr, merged, url)
      state.stats.reads++
      state.stats.delivered++
      fireCallbacks(xhr, callbacks)
      notifyStats()
    })()
  }

  ;(proto as any).__kdPatched = true
  return true
}

function patchFetch(target: any) {
  const originalFetch = target.fetch
  if (typeof originalFetch !== 'function') return
  // 跨 realm 时用页面自己的 Response，否则页面的 instanceof 判断会失败
  const ResponseCtor: typeof Response = target.Response || Response

  target.fetch = function (
    this: Window,
    input: RequestInfo | URL,
    init?: RequestInit
  ) {
    let request: SegRequest | undefined
    try {
      const href =
        typeof input === 'string'
          ? input
          : input instanceof URL
          ? input.href
          : input.url
      request = parseSegRequest(href)
    } catch (error) {
      request = undefined
    }

    countRequest(request)
    if (!request || !state.enabled) {
      return originalFetch.call(this, input, init)
    }

    state.stats.fetches++

    const ctx = request
    return (async () => {
      await waitForLoading()

      const response = await originalFetch.call(this, input, init)
      if (!state.enabled) {
        state.stats.lastDetail = '响应返回时开关已关闭'
        state.stats.delivered++
        notifyStats()
        return response
      }

      // 304 = 该分段没有原生弹幕。播放器看到 304 会当作「无弹幕」，
      // 但第三方弹幕仍要注入，所以合成为 200 空体 + 注入内容。
      if (response.status === 304) {
        state.stats.reads++
        const merged = buildInjections(ctx, new Uint8Array(0))
        state.stats.delivered++
        notifyStats()
        if (!merged) return response
        return new ResponseCtor(toArrayBuffer(merged), {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/octet-stream' },
        })
      }

      if (!response.ok) {
        state.stats.lastDetail = `fetch 响应状态 ${response.status}`
        state.stats.delivered++
        notifyStats()
        return response
      }

      state.stats.reads++
      try {
        const bytes = new Uint8Array(await response.clone().arrayBuffer())
        const merged = buildInjections(ctx, bytes)
        state.stats.delivered++
        notifyStats()
        if (!merged) return response

        const headers = new Headers(response.headers)
        headers.delete('content-length')
        headers.delete('content-encoding')

        return new ResponseCtor(toArrayBuffer(merged), {
          status: response.status,
          statusText: response.statusText,
          headers,
        })
      } catch (error) {
        const msg = errorMessage(error)
        state.stats.lastDetail = `合并 fetch 弹幕异常：${msg}`
        console.warn('[danmaku-enhance] 合并 fetch 弹幕失败', error)
        state.stats.delivered++
        notifyStats()
        return response
      }
    })()
  } as any
}

/**
 * 油猴沙箱里的 window 是代理对象，直接改 window.fetch / 全局变量
 * 常常打不到页面自己的那份。优先拿到页面真实的 window。
 */
function pageWindow(): any {
  const win = window as any
  return win.unsafeWindow || win.wrappedJSObject || win
}

export function installHook() {
  if (installed) return
  installed = true

  const page = pageWindow()

  patchXHR(window)
  patchFetch(window)

  // 沙箱模式下页面用的是自己那份构造器/fetch，得单独打
  if (page !== window) {
    try {
      patchXHR(page)
    } catch (error) {
      console.warn('[danmaku-enhance] 无法拦截页面 XHR', error)
    }
    try {
      patchFetch(page)
    } catch (error) {
      console.warn('[danmaku-enhance] 无法拦截页面 fetch', error)
    }
  }

  // 诊断入口：页面控制台执行 window.__kdDebug() 可看到完整状态快照。
  // 挂到页面 window 上（而不只是油猴沙箱），方便直接按 F12 查看。
  try {
    ;(page as any).__kdDebug = debugSnapshot
    if (page !== window) (window as any).__kdDebug = debugSnapshot
  } catch (error) {
    console.warn('[danmaku-enhance] 挂载诊断入口失败', error)
  }

  console.info('[danmaku-enhance] 已安装弹幕拦截', {
    version:
      typeof GM_info !== 'undefined'
        ? ((GM_info as { script?: { version?: string } })?.script?.version ?? '')
        : '',
    sameWindow: page === window,
    hookUrl: SEG_PATH.source,
    mode: '接管 XHR',
    hasGM: typeof GM_xmlhttpRequest !== 'undefined',
  })
}
