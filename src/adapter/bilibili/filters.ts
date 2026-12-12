/**
 * 弹幕过滤器。
 *
 * 能力对齐 pakku.js 里真正有用的那几项：
 * - 屏蔽词（字符串 / 正则），对应 pakku 的 blacklist 与「读播放器屏蔽设定」
 * - 按弹幕类型过滤（滚动 / 顶部 / 底部），对应 PROC_TYPE4 / PROC_TYPE7
 * - 合并时间窗内内容相近的重复弹幕，对应 THRESHOLD / MAX_DIST / DANMU_MARK
 * - 每分钟条数上限，对应 SHRINK_THRESHOLD 一类密度控制
 *
 * 过滤发生在注入管线里（hook.ts 的 pickComments），第三方弹幕与 B 站原生
 * 弹幕走的是同一套规则：原生弹幕在重建响应时按同样的条件被剔除，
 * 所以「屏蔽词」「屏蔽顶部」这类开关对画面上的所有弹幕一视同仁。
 */
import { gm } from './lib/storage'

const FILTER_KEY = 'bilibili-danmaku-filter-v1'

export interface FilterConfig {
  /** 关闭后只做时间窗筛选，不做任何过滤 */
  enabled: boolean
  /** 屏蔽词，一行一条；`/pattern/flags` 或 `re:pattern` 视为正则 */
  keywords: string[]
  hideScroll: boolean
  hideTop: boolean
  hideBottom: boolean
  /** 合并内容相近的重复弹幕（pakku 的默认行为） */
  mergeSimilar: boolean
  /** 合并的时间窗口，单位秒；pakku 默认 30 */
  mergeWindowSec: number
  /** 每分钟最多注入多少条，0 表示不限 */
  perMinute: number
}

export const DEFAULT_FILTER: FilterConfig = {
  enabled: true,
  keywords: [],
  hideScroll: false,
  hideTop: false,
  hideBottom: false,
  mergeSimilar: true,
  mergeWindowSec: 30,
  perMinute: 0,
}

export function loadFilter(): FilterConfig {
  const raw = gm.getItem<any>(FILTER_KEY, {})
  const base = raw && typeof raw === 'object' ? raw : {}
  const config: FilterConfig = { ...DEFAULT_FILTER, ...base }
  config.keywords = Array.isArray(config.keywords)
    ? config.keywords.filter((o) => typeof o === 'string')
    : []
  if (!Number.isFinite(config.mergeWindowSec)) {
    config.mergeWindowSec = DEFAULT_FILTER.mergeWindowSec
  }
  if (!Number.isFinite(config.perMinute)) {
    config.perMinute = DEFAULT_FILTER.perMinute
  }
  return config
}

export function saveFilter(config: FilterConfig) {
  gm.setItem(FILTER_KEY, config)
}

export interface FilterTarget {
  timeMs: number
  /** B 站的 mode：1-3 滚动、4 底部、5 顶部、6 逆向、7 高级、8 代码、9 BAS */
  mode: number
  text: string
}

export type ModeKind = 'scroll' | 'top' | 'bottom' | 'other'

/** 把 B 站的 mode 归到面板上的三类开关 */
export function modeKind(mode: number): ModeKind {
  if (mode === 5) return 'top'
  if (mode === 4) return 'bottom'
  // 1-3 普通滚动、6 逆向滚动、7 高级、8 代码弹幕都跟着视频滚，算滚动类
  if (mode >= 1 && mode <= 3) return 'scroll'
  if (mode === 6) return 'scroll'
  return 'other'
}

/** 一条已经编译好的屏蔽规则 */
interface Rule {
  test(text: string): boolean
}

function compileRule(raw: string): Rule | null {
  const rule = raw.trim()
  if (!rule) return null

  // `/pattern/flags` 或 `re:pattern` 用正则，其余按子串（不区分大小写）
  const regex =
    /^\/(.+)\/([a-z]*)$/.exec(rule) ||
    (/^re:/i.test(rule) ? ([rule, rule.slice(3), ''] as any) : null)

  if (regex) {
    try {
      const re = new RegExp(regex[1], regex[2] || 'i')
      return { test: (text) => re.test(text) }
    } catch (error) {
      console.warn('[danmaku-enhance] 屏蔽词正则无效，按子串处理', rule)
    }
  }

  const needle = rule.toLowerCase()
  return { test: (text) => text.toLowerCase().includes(needle) }
}

export function compileRules(keywords: string[]): Rule[] {
  const rules: Rule[] = []
  for (const keyword of keywords) {
    const rule = compileRule(keyword)
    if (rule) rules.push(rule)
  }
  return rules
}

/** 去掉不参与比较的字符：空白、常见标点、全角转半角、统一小写 */
export function normalizeForCompare(text: string) {
  return text
    .replace(/[\uff01-\uff5e]/g, (c) =>
      String.fromCharCode(c.charCodeAt(0) - 0xfee0)
    )
    .replace(/[\s\u3000]+/g, '')
    .replace(/[~!@#$%^&*()\-_=+[\]{}\\|;:'",.<>/?、。，！？；：""''《》【】「」『』…—·]/g, '')
    .toLowerCase()
}

/** 相似判定的编辑距离上限（对应 pakku 的 MAX_DIST） */
export const MAX_SIMILAR_DIST = 5

/**
 * 字符集合草图：每条文本用 64 个比特记录「出现过哪些字符」（哈希落位）。
 *
 * 依据：编辑距离 >= |A 的字符集 \ B 的字符集|。A 里有而 B 里没有的每个字符，
 * 都必须在某次插入/替换/删除里被消掉，每次编辑最多消掉一个。所以集合差超过
 * maxDist 时距离必然超限——**严格下界，不会误杀**。
 *
 * 为什么用 64 位集合而不是字符计数直方图：直方图的下界更紧（能排除更多），
 * 但每次比较要循环 32 个桶；而热循环里一次分段合并要做几十万次比较，
 * 比较本身的耗时才是瓶颈。64 位集合用两次 popcount 就得到结论，
 * 实测快 2 倍以上，排除率 99.7%（直方图 98.8%），足够。
 *
 * 哈希落位碰撞只会让两个集合都变大、差变小 → 判定更宽松，方向是安全的。
 */
/** 每条文本的草图占几个 Uint32（64 位 = 2 个） */
const SKETCH_STRIDE = 2

/**
 * 一整批文本的草图：每条占 `SKETCH_STRIDE` 个 Uint32，按下标偏移读写。
 *
 * 为什么不用「每条一个对象」：10,000 条就是 10,000 个小对象，分配与 GC 的
 * 开销比重建草图本身还大。一整块连续内存没有这个问题。
 */
export function createSketchBatch(count: number): Uint32Array {
  return new Uint32Array(count * SKETCH_STRIDE)
}

/** 把一条文本的字符集合写进草图批次的第 index 格，返回它的起始下标 */
export function fillSketchAt(
  batch: Uint32Array,
  index: number,
  text: string
): number {
  const base = index * SKETCH_STRIDE
  let lo = 0
  let hi = 0
  for (let i = 0; i < text.length; i++) {
    // 乘一个奇数把字符码打散到 0..63，避免常用汉字集中落到同几位
    const bit = (Math.imul(text.charCodeAt(i), 0x9e3779b1) >>> 26) & 63
    if (bit < 32) lo |= 1 << bit
    else hi |= 1 << (bit - 32)
  }
  batch[base] = lo >>> 0
  batch[base + 1] = hi >>> 0
  return base
}

/** 32 位整数里 1 的个数 */
function popcount(x: number) {
  let v = x - ((x >>> 1) & 0x55555555)
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333)
  v = (v + (v >>> 4)) & 0x0f0f0f0f
  return (Math.imul(v, 0x01010101) >>> 24) & 0x3f
}

/**
 * 依据两张草图，判断是否「一定不相似」。
 *
 * `batch` 是 `createSketchBatch()` 的产物，`a` / `b` 是各自的起始下标
 * （即 `fillSketchAt` 的返回值）。
 */
export function sketchRulesOut(
  batch: Uint32Array,
  a: number,
  b: number,
  maxDist = MAX_SIMILAR_DIST
) {
  const aLo = batch[a]
  const aHi = batch[a + 1]
  const bLo = batch[b]
  const bHi = batch[b + 1]
  // 只有 A 有的位数（下界）。超过阈值就不必再比另一侧了。
  const onlyA =
    popcount((aLo & ~bLo) >>> 0) + popcount((aHi & ~bHi) >>> 0)
  if (onlyA > maxDist) return true
  const onlyB =
    popcount((bLo & ~aLo) >>> 0) + popcount((bHi & ~aHi) >>> 0)
  return onlyB > maxDist
}

/**
 * 带状 DP 复用的两条行缓冲。
 *
 * 热循环里一次分段合并会调用几十万次相似判定，旧实现每次 `new Array` 两条
 * 缓冲区，实测单段 10,000 条弹幕能产生上百万次数组分配——GC 本身就是
 * 主线程卡死的另一半原因。这里只增不减地复用，不在循环里分配。
 *
 * 只在 levenshtein() 内部同步使用：没有回调、没有 await，不存在重入。
 */
let rowPrev = new Int32Array(0)
let rowNext = new Int32Array(0)

function ensureRows(width: number) {
  if (rowPrev.length >= width) return
  const size = Math.max(64, width)
  rowPrev = new Int32Array(size)
  rowNext = new Int32Array(size)
}

/**
 * 带上限的编辑距离（带状 DP）。
 *
 * 与朴素实现的三点差别：
 * 1. 只算主对角线 ±maxDist 的格子。距离必然 >= |i - j|，所以带宽之外的格子
 *    不可能给出 <= maxDist 的结果，对判定没有任何意义；
 * 2. 行缓冲复用，循环内零分配；
 * 3. 某一行的最小值已经超过 maxDist 就立刻返回——后续行只会更大，不用算完。
 *
 * 返回值超过 maxDist 时饱和成 maxDist + 1，调用方只需比较大小。
 */
function levenshtein(a: string, b: string, maxDist = MAX_SIMILAR_DIST): number {
  const over = maxDist + 1
  if (a === b) return 0
  const la = a.length
  const lb = b.length
  if (!la) return lb > maxDist ? over : lb
  if (!lb) return la > maxDist ? over : la
  // 长度差本身就超过阈值：无论怎么编辑都不可能更近
  if (la - lb > maxDist || lb - la > maxDist) return over

  ensureRows(lb + 1)
  let prev = rowPrev
  let next = rowNext

  // 第 0 行：只有 [0, min(lb, maxDist)] 落在带内
  let prevHi = Math.min(lb, maxDist)
  for (let j = 0; j <= prevHi; j++) prev[j] = j

  for (let i = 1; i <= la; i++) {
    const lo = Math.max(1, i - maxDist)
    const hi = Math.min(lb, i + maxDist)
    next[0] = i <= maxDist ? i : over
    let rowMin = next[0]
    // (i, lo-1) 在带外时不能去读上一行残留的值，这里直接用 over 当左邻
    let left = lo === 1 ? next[0] : over
    const ca = a.charCodeAt(i - 1)

    for (let j = lo; j <= hi; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1
      // j 超出上一行的带宽（j > prevHi）时 up / diag 都是带外格子
      const up = j <= prevHi ? prev[j] : over
      const diag = j - 1 <= prevHi ? prev[j - 1] : over
      let value = up + 1
      const sub = diag + cost
      if (sub < value) value = sub
      const ins = left + 1
      if (ins < value) value = ins
      if (value > over) value = over
      next[j] = value
      left = value
      if (value < rowMin) rowMin = value
    }

    // 这一行全部超限：最终距离不可能再回落
    if (rowMin > maxDist) return over

    const swap = prev
    prev = next
    next = swap
    prevHi = hi
  }

  return prev[lb] ?? over
}

/**
 * 已归一化字符串的相似判定。
 *
 * 热循环（hook.ts 的相似合并）必须用它：调用方每条弹幕只归一化一次，
 * 比对阶段不再重跑 6 次正则替换。
 */
export function isSimilarNormalized(left: string, right: string) {
  if (!left || !right) return false
  if (left === right) return true

  const short = Math.min(left.length, right.length)
  const long = Math.max(left.length, right.length)
  // 太短的句子只认完全相同，否则「好」「好耶」会被误合并
  if (short < 3) return false
  // 长度差太多的直接排除，省掉一次动态规划
  if (long - short > Math.max(4, long * 0.5)) return false
  // 长句只比较前缀区域，避免编辑距离失效
  if (long > 64) return left.includes(right) || right.includes(left)

  const dist = levenshtein(left, right)
  return dist <= MAX_SIMILAR_DIST && dist / long <= 0.45
}

/**
 * 两条弹幕是否算「同一句」。pakku 用编辑距离 + 余弦相似度两路判断，
 * 这里用归一化后的编辑距离近似，够覆盖「哈哈哈」「哈哈哈哈哈」这类刷屏。
 *
 * 保留原签名兼容外部调用；批量比对请走 isSimilarNormalized()。
 */
export function isSimilar(a: string, b: string) {
  return isSimilarNormalized(normalizeForCompare(a), normalizeForCompare(b))
}

export type BlockReason = 'mode' | 'keyword' | null

/**
 * 编译成「这一条该不该拦」的判定函数。
 *
 * 用判定函数而不是批量过滤，是因为原生弹幕要按下标剔除 —— 它们的原始字节
 * 需要按位置对应回 protobuf 记录。
 */
export function createBlockChecker(
  config: FilterConfig
): (item: FilterTarget) => BlockReason {
  if (!config.enabled) return () => null

  const rules = compileRules(config.keywords)
  const { hideScroll, hideTop, hideBottom } = config

  return (item) => {
    const kind = modeKind(item.mode)
    if (kind === 'scroll' && hideScroll) return 'mode'
    if (kind === 'top' && hideTop) return 'mode'
    if (kind === 'bottom' && hideBottom) return 'mode'
    if (rules.length && rules.some((rule) => rule.test(item.text))) {
      return 'keyword'
    }
    return null
  }
}

export interface RuleOutcome<T> {
  kept: T[]
  /** 被屏蔽词拦下的条数 */
  blockedKeyword: number
  /** 被类型开关拦下的条数 */
  blockedMode: number
}

/**
 * 屏蔽词 + 类型两道过滤。输入可以是第三方候选弹幕，也可以是解出来的原生
 * 弹幕 —— 两边的 mode 都是 B 站的编号，对「屏蔽顶部/底部」的判定一致。
 */
export function applyRules<T extends FilterTarget>(
  items: T[],
  config: FilterConfig
): RuleOutcome<T> {
  if (!config.enabled) {
    return { kept: items, blockedKeyword: 0, blockedMode: 0 }
  }

  const check = createBlockChecker(config)
  const kept: RuleOutcome<T>['kept'] = []
  let blockedKeyword = 0
  let blockedMode = 0

  for (const item of items) {
    const reason = check(item)
    if (reason === 'mode') blockedMode++
    else if (reason === 'keyword') blockedKeyword++
    else kept.push(item)
  }

  return { kept, blockedKeyword, blockedMode }
}

export interface DensityOutcome<T> {
  kept: T[]
  blocked: number
}

/**
 * 每分钟条数上限。输入应当是「同一分段里已经合并好的全部弹幕」（原生 + 第三方），
 * 这样画面上的密度才真的受控，而不是只限第三方那一半。
 * 超出时按等间距抽样，保留分布而不是砍掉尾巴。
 */
export function applyDensity<T extends FilterTarget>(
  items: T[],
  perMinute: number
): DensityOutcome<T> {
  const limit = Math.max(0, Math.round(perMinute))
  if (!limit || items.length <= limit) {
    return { kept: items, blocked: 0 }
  }

  const byMinute = new Map<number, T[]>()
  for (const item of items) {
    const bucket = Math.floor(item.timeMs / 60000)
    const list = byMinute.get(bucket)
    if (list) list.push(item)
    else byMinute.set(bucket, [item])
  }

  const result: DensityOutcome<T>['kept'] = []
  let blocked = 0
  for (const list of byMinute.values()) {
    if (list.length <= limit) {
      result.push(...list)
      continue
    }
    const step = list.length / limit
    for (let i = 0; i < limit; i++) {
      // 取每个区间的中点，避免抽样整体偏向开头
      const idx = Math.min(list.length - 1, Math.floor((i + 0.5) * step))
      result.push(list[idx])
    }
    blocked += list.length - limit
  }

  result.sort((a, b) => a.timeMs - b.timeMs)
  return { kept: result, blocked }
}

export interface FilterOutcome<T> {
  kept: T[]
  blockedKeyword: number
  blockedMode: number
  blockedDensity: number
}

/** 对单独一组弹幕跑完整的三道过滤，主要给测试与简单场景用 */
export function applyFilter<T extends FilterTarget>(
  items: T[],
  config: FilterConfig
): FilterOutcome<T> {
  if (!config.enabled) {
    return { kept: items, blockedKeyword: 0, blockedMode: 0, blockedDensity: 0 }
  }
  const rules = applyRules(items, config)
  const density = applyDensity(rules.kept, config.perMinute)
  return {
    kept: density.kept,
    blockedKeyword: rules.blockedKeyword,
    blockedMode: rules.blockedMode,
    blockedDensity: density.blocked,
  }
}
