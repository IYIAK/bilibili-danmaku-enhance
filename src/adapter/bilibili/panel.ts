/**
 * B 站播放器的弹幕增强面板。
 *
 * 入口是控制条右侧的一个图标按钮，点开才显示面板（点面板外面自动收起），
 * 找不到控制条时退化成一个右下角的小胶囊。
 */
import {
  readOwner,
  readBvid,
  readEpisodeId,
  readPageInfo,
  readVideoInfoByBvidAsync,
  readVideoInfoByCidAsync,
  resolveOwner,
  fetchUserName,
} from './info'
import type { BiliPageInfo } from './info'
import {
  forceReloadDanmaku,
  getComments,
  getStats,
  isStaleSegment,
  onCidChange,
  onStatsChange,
  releaseHold,
  setCid,
  setComments,
  setEnabled,
  setExpecting,
  setHold,
  setLoading,
  setUrlRestoring,
  traceEvent,
} from './hook'
import {
  MatchError,
  chooseAnime,
  chooseEpisode,
  cleanTitle,
  commentsOf,
  episodeList,
  findAnime,
  manualSearch,
  rememberMatch,
  rememberedAnime,
  rememberedAnimeFor,
  squash,
} from './match'
import type { AnimeItem, EpisodeItem } from './match'
import { loadFilter, saveFilter } from './filters'
import type { FilterConfig } from './filters'
import { loadConfig, loadOnboarded, loadSources, loadWhitelist, saveConfig, saveOnboarded, saveWhitelist } from './store'
import type { BiliConfig, WhitelistEntry } from './store'
import {
  addSource,
  getEntries,
  getTotalCount,
  migratePageKey,
  removeSource,
  resetUrlSources,
  restoreSources,
  setOffset,
  setPageKey,
  subscribe,
} from './sources/state'
import type { UrlSourceEntry } from './sources/state'
import { findSource } from './sources/index'
import { clearToast, disposeToast, showToast } from './toast'
import { errorMessage } from './error'
import { mountOverlay, onFullscreenChange } from './overlay'

const ROOT_CLASS = 'k-bili-dm'

/**
 * 当前运行的脚本版本。
 *
 * 之前 @version 一直停在 1.60.3，改了多少轮都不变，结果就是：Tampermonkey
 * 判断不出版本更新，用户重装后也没法确认跑的是不是新脚本，只能靠肉眼比对
 * 界面差异，非常容易误判成「改了没生效」。把版本显示在面板标题旁边，
 * 一眼就能确认。
 */
function runningVersion(): string {
  try {
    const info = (typeof GM_info !== 'undefined' ? GM_info : undefined) as
      | { script?: { version?: string } }
      | undefined
    return info?.script?.version || ''
  } catch {
    return ''
  }
}

/**
 * 优先插到「清晰度」左边。这里只认清晰的单个节点，找不到再退回控制条右侧容器。
 * 注意不能拿控制条里任意按钮当兜底——兜底会命中左边的音量之类，
 * 图标就一会在左一会在右。
 */
const ICON_BEFORE_SELECTORS = [
  '.bpx-player-ctrl-quality',
  '.bpx-player-ctrl-quality-result',
  '.bpx-player-ctrl-btn[aria-label*="清晰度"]',
  '.bilibili-player-video-btn-quality',
]

const CONTROL_BAR_SELECTORS = [
  '.bpx-player-control-bottom-right',
  '.bilibili-player-video-control-bottom-right',
  '.bilibili-player-video-control .bilibili-player-video-btn-widescreen',
]

/** 播放器根节点，用来给面板定位 */
const PLAYER_SELECTORS = [
  '#bilibili-player',
  '.bpx-player-container',
  '#playerWrap',
  '#player',
]

const ANCHOR_RETRY = 12
const ANCHOR_RETRY_MS = 500

export interface PanelHandle {
  dispose(): void
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function findOne<T extends Element = HTMLElement>(selectors: string[]) {
  for (const selector of selectors) {
    const node = document.querySelector(selector)
    if (node) return node as T
  }
  return null
}

function formatOffset(offsetMs: number) {
  const value = Math.round(offsetMs / 100) / 10
  return String(value)
}

/**
 * 从用户输入里抠出 mid。
 *
 * 支持的写法：纯数字 UID、`space.bilibili.com/123`、
 * `space.bilibili.com/123/video`、带 `?mid=123` 的链接。
 * 不支持按名字：搜人的接口实测 412（要 cookie + wbi 签名），
 * 存名字既校验不了也没法用来比对，白名单只认 mid。
 */
function parseMid(input: string): number | undefined {
  const text = input.trim()
  if (!text) return undefined
  if (/^\d+$/.test(text)) {
    const n = Number(text)
    return Number.isFinite(n) && n > 0 ? n : undefined
  }
  const fromQuery = text.match(/[?&]mid=(\d+)/)
  if (fromQuery) {
    const n = Number(fromQuery[1])
    return Number.isFinite(n) && n > 0 ? n : undefined
  }
  // space.bilibili.com/3493112693394137 这类主页链接
  const fromPath = text.match(/(\d{3,})/)
  if (fromPath) {
    const n = Number(fromPath[1])
    return Number.isFinite(n) && n > 0 ? n : undefined
  }
  return undefined
}

/**
 * URL 来源的页面标识。优先用 cid（同一集的不同分P、不同线路都能区分开），
 * 拿不到 cid 时用「当前 URL 上的 bvid + 集数」。
 *
 * 不能只用「番名 + 集数」：点相关推荐软跳转到另一个视频时，页面标题和
 * `__INITIAL_STATE__` 都可能还是上一个视频的，两条视频又都没读到 cid，
 * key 就一模一样，于是「换了视频还是上一个视频的匹配结果」。
 * bvid 是 URL 里唯一不会骗人的东西。
 */
function pageKeyOf(info: BiliPageInfo) {
  if (info.cid) return `cid:${info.cid}`
  const vid = readBvid()
  if (vid) return `vid:${vid}#${info.episode ?? ''}`
  return `${info.seriesName || ''}#${info.episode ?? ''}`
}

/** 页面尚未拿到 cid 时使用的持久化 key；用于恢复旧 key 下的 URL 来源。 */
function vidPageKeyOf(info: BiliPageInfo, bvid = readBvid()) {
  return bvid ? `vid:${bvid}#${info.episode ?? ''}` : ''
}

export function mountPanel(info: BiliPageInfo): PanelHandle {
  const config: BiliConfig = loadConfig()

  // 页面信息不能只在挂载时取一次。B 站换视频/切分P 有时并不重新执行
  // runtime 的 run()（相关推荐是局部重渲染，甚至不走 pushState），
  // 闭包里留着旧快照就会出现「用上一个视频的标题在匹配」。
  // 这里保留一个可变引用，另加一个轻量轮询发现变化后整体重置。
  let currentInfo: BiliPageInfo = info
  let currentPageKey = pageKeyOf(info)
  // URL 上的 bvid / ep_id。换视频、换集时它们是唯一立刻变化又不会撒谎的信号
  let currentVid = readBvid()
  let currentEp = readEpisodeId()

  // ── 控制条按钮 ───────────────────────────────────────────
  //
  // 结构照 BilibiliSponsorBlock（hanydd）的做法：按钮自己带上原生类名
  // `bpx-player-ctrl-btn`，让播放器的内联样式决定盒模型，我们只往里塞图标。
  //
  // 之前是自己造一个 26×26 的 div，靠 `transform: translateY(-1px)` 手动微调，
  // 常规窗口看着还行，一进全屏就偏高——因为原生按钮在全屏/宽屏下有
  // media query 长到 54×43、图标 28px（见播放器内联样式），我们的尺寸写死了，
  // 高度跟不上邻居，视觉中线就错位。复用原生类名后这些尺寸自动跟随。
  // 用 div 而不是 button：Chrome 会给 <button> 套一层「内容垂直居中」的匿名盒，
  // 原生那套 line-height + vertical-align:middle 的对齐就失效了，全屏下实测
  // 图标比邻居低 5.5px。BilibiliSponsorBlock 用的也是 div。
  // 可访问性用 role/tabindex 补回来（键盘 Enter/Space 在下面绑定）。
  const button = el('div', `${ROOT_CLASS}__btn bpx-player-ctrl-btn`)
  button.setAttribute('role', 'button')
  button.tabIndex = 0
  button.title = '第三方弹幕'
  // 结构照抄原生按钮：.bpx-player-ctrl-btn > .bpx-player-ctrl-btn-icon >
  // .bpx-common-svg-icon > svg。播放器那套 line-height + vertical-align:middle
  // 的对齐只在这个结构下才对得上，自己省掉任何一层都会差半行
  // （实测全屏图标偏低 5.5px）。BilibiliSponsorBlock 也是这么复用的。
  button.innerHTML =
    '<div class="bpx-player-ctrl-btn-icon">' +
    '<span class="bpx-common-svg-icon">' +
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M4 4h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-7l-4.6 3.5A1 1 0 0 1 7 19.6V17H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm2 4v2h2V8H6Zm4 0v2h8V8h-8Zm-4 4v2h8v-2H6Zm10 0v2h2v-2h-2Z"/></svg>' +
    '</span>' +
    '</div>'

  // ── 面板骨架 ────────────────────────────────────────────
  const panel = el('div', `${ROOT_CLASS}__panel`)
  panel.hidden = true

  const header = el('div', `${ROOT_CLASS}__header`)
  const titleText = el('span', `${ROOT_CLASS}__title`, '第三方弹幕')
  const version = runningVersion()
  const versionText = el('span', `${ROOT_CLASS}__version`, version ? `v${version}` : '')
  versionText.title = '当前运行的脚本版本，用来确认装的是不是最新的'
  const closeBtn = el('button', `${ROOT_CLASS}__close`, '×')
  closeBtn.title = '收起'
  const debugToggle = el('button', `${ROOT_CLASS}__debug-toggle`, '日志')
  debugToggle.type = 'button'
  debugToggle.title = '展开或收起运行日志'
  header.append(titleText, versionText, debugToggle, closeBtn)

  const switchRow = el('label', `${ROOT_CLASS}__row`)
  const switchLabel = el('span', `${ROOT_CLASS}__label`, '启用注入')
  const switchBox = el('span', `${ROOT_CLASS}__switch`)
  const switchInput = el('input') as HTMLInputElement
  switchInput.type = 'checkbox'
  switchInput.checked = config.enabled
  switchBox.append(switchInput, el('span', `${ROOT_CLASS}__slider`))
  switchRow.append(switchLabel, switchBox)

  const status = el('div', `${ROOT_CLASS}__status`)
  const statusMain = el('div', `${ROOT_CLASS}__status-main`)
  const statusSub = el('div', `${ROOT_CLASS}__status-sub`)
  const statusActions = el('div', `${ROOT_CLASS}__status-actions`)
  const debugBox = el('div', `${ROOT_CLASS}__debug`)
  debugBox.hidden = true
  debugToggle.addEventListener('click', () => {
    debugBox.hidden = !debugBox.hidden
    debugToggle.textContent = debugBox.hidden ? '日志' : '收起'
    debugToggle.classList.toggle('is-open', !debugBox.hidden)
  })
  // 播放器把每一段弹幕的 Promise 按段号存在自己的内存里（DanmakuStore.allSegment），
  // 已经取过的那一段不会再请求第二次；bundle 里唯一能清这块缓存的 loadDmPbAll(reset)
  // 是死代码，也没有对外句柄。所以「这一段在我打开开关/选好集之前就取走了」这种情况，
  // 除了刷新页面没有别的补救办法。好在匹配结果按番名记着，刷新后第一段请求就能赶上。
  const pageReloadBtn = el('button', `${ROOT_CLASS}__status-reload`)
  pageReloadBtn.type = 'button'
  pageReloadBtn.hidden = true
  pageReloadBtn.title = '本段弹幕已按之前的结果缓存，播放器不会重发；点这里刷新页面'
  pageReloadBtn.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/>' +
    '<path d="M21 3v6h-6"/></svg><span>刷新生效</span>'
  pageReloadBtn.addEventListener('click', () => location.reload())

  // 普通非番剧、非白名单视频默认跳过自动匹配，直接放行原生弹幕；
  // 在状态卡内提供一键「立即匹配」和「加入名单」，不用再翻开下方折叠区。
  const matchNowBtn = el('button', `${ROOT_CLASS}__status-btn`, '立即匹配')
  matchNowBtn.type = 'button'
  matchNowBtn.hidden = true
  matchNowBtn.addEventListener('click', () => {
    autoMatchSkipped = false
    void ensureMatch()
  })

  const addWhitelistNowBtn = el('button', `${ROOT_CLASS}__status-btn`, '加入名单')
  addWhitelistNowBtn.type = 'button'
  addWhitelistNowBtn.hidden = true
  addWhitelistNowBtn.addEventListener('click', () => {
    const owner = readOwner()
    if (owner) {
      addWhitelistByMid(owner.mid)
      autoMatchSkipped = false
      void ensureMatch()
      return
    }
    addWhitelistNowBtn.disabled = true
    void resolveOwner()
      .then((resolved) => {
        if (detached) return
        if (resolved) {
          addWhitelistByMid(resolved.mid)
          autoMatchSkipped = false
          void ensureMatch()
        } else {
          whitelistTip.textContent = '拿不到当前视频的 UP 主'
          statusSub.textContent = '拿不到当前视频的 UP 主，可点「立即匹配」或手动搜索'
        }
      })
      .finally(() => {
        addWhitelistNowBtn.disabled = false
      })
  })

  statusActions.append(matchNowBtn, addWhitelistNowBtn, pageReloadBtn)
  statusActions.hidden = true
  status.append(statusMain, statusSub, statusActions, debugBox)

  // URL 源
  // ── URL 弹幕源 ──────────────────────────────────────────
  //
  // 也是低频且占地方的区块（输入行 + 最多 3 条来源卡片 + 提示），
  // 和「强制匹配UP主名单」「过滤器」一样默认收起，标题右侧给条数徽标。
  const urlTitle = el(
    'div',
    `${ROOT_CLASS}__section ${ROOT_CLASS}__section--row`
  )
  urlTitle.append(el('span', undefined, 'URL 弹幕源'))
  const urlCount = el('span', `${ROOT_CLASS}__fold-badge`)
  urlTitle.append(urlCount)
  const urlFold = el('button', `${ROOT_CLASS}__fold-btn`)
  urlFold.type = 'button'
  urlFold.title = '展开 URL 弹幕源'
  urlFold.setAttribute('aria-expanded', 'false')
  urlFold.innerHTML =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m6 9 6 6 6-6"/></svg>'
  urlTitle.append(urlFold)

  const urlInputRow = el('div', `${ROOT_CLASS}__row ${ROOT_CLASS}__row--input`)
  const urlInput = el('input', `${ROOT_CLASS}__input`) as HTMLInputElement
  urlInput.type = 'text'
  urlInput.placeholder = '粘贴 B站 / 巴哈姆特 视频链接'
  const urlPasteBtn = el('button', `${ROOT_CLASS}__mini`, '粘贴')
  const urlAddBtn = el('button', `${ROOT_CLASS}__mini`, '添加')
  urlInputRow.append(urlInput, urlPasteBtn, urlAddBtn)

  const urlList = el('div', `${ROOT_CLASS}__list`)
  const urlTip = el('div', `${ROOT_CLASS}__tip`)

  // 折叠体：输入行 / 来源列表 / 提示
  const urlBody = el('div', `${ROOT_CLASS}__fold`)
  urlBody.append(urlInputRow, urlList, urlTip)
  urlBody.hidden = true
  urlFold.addEventListener('click', () => {
    urlBody.hidden = !urlBody.hidden
    urlFold.classList.toggle('is-expanded', !urlBody.hidden)
    urlFold.setAttribute('aria-expanded', String(!urlBody.hidden))
    urlFold.title = urlBody.hidden ? '展开 URL 弹幕源' : '收起 URL 弹幕源'
  })
  urlTitle.addEventListener('click', (event) => {
    if ((event.target as Element | null)?.closest?.('button')) return
    urlFold.click()
  })

  // ── UP 主白名单 ─────────────────────────────────────────
  //
  // 为什么要有：B 站视频一加载完就发第一段弹幕请求，播放器把它缓存在
  // DanmakuStore.allSegment 里，之后再选集也不会重发。于是「先播几秒才选集」
  // 这种情况，前 6 分钟永远没有第三方弹幕，而且没有任何运行时手段能补救
  // （player.reload 跳进度、seek 挪位置，都被否决过）。
  //
  // 白名单给出的答案是「一开始就别让它播」：这些 UP 主的视频，匹配没出结果
  // 之前把弹幕响应扣住不回，同时暂停播放；用户自己点播放就立刻放行。
  const whitelistTitle = el(
    'div',
    `${ROOT_CLASS}__section ${ROOT_CLASS}__section--row`
  )
  whitelistTitle.append(el('span', undefined, '自动匹配 UP 主'))
  const whitelistCount = el('span', `${ROOT_CLASS}__fold-badge`)
  whitelistTitle.append(whitelistCount)
  // 折叠箭头与过滤器同款：白名单是低频操作（加一两个 UP 主就再也不动），
  // 常驻展开只会把「弹弹play匹配」和「URL 弹幕源」挤到很深的滚动区里。
  // 标题右侧的计数徽标（__fold-badge）在折叠时仍然可见，条数一目了然。
  const whitelistFold = el('button', `${ROOT_CLASS}__fold-btn`)
  whitelistFold.type = 'button'
  whitelistFold.title = '展开名单管理'
  whitelistFold.setAttribute('aria-expanded', 'false')
  whitelistFold.innerHTML =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m6 9 6 6 6-6"/></svg>'
  whitelistTitle.append(whitelistFold)

  const whitelistRow = el('div', `${ROOT_CLASS}__row ${ROOT_CLASS}__row--input`)
  const whitelistInput = el('input', `${ROOT_CLASS}__input`) as HTMLInputElement
  whitelistInput.type = 'text'
  whitelistInput.placeholder = 'UP 主 UID 或主页链接'
  const whitelistPasteBtn = el('button', `${ROOT_CLASS}__mini`, '粘贴')
  const whitelistAddBtn = el('button', `${ROOT_CLASS}__mini`, '添加')
  whitelistRow.append(whitelistInput, whitelistPasteBtn, whitelistAddBtn)

  const whitelistSelfBtn = el('button', `${ROOT_CLASS}__minor`)
  whitelistSelfBtn.type = 'button'
  whitelistSelfBtn.title = '把当前视频的 UP 主加入自动匹配名单'
  // 前面加个加号图标：让「这一整行是个按钮」一眼能看出来，
  // 纯文字虚线框容易被当成提示文案而不是可点的东西。
  whitelistSelfBtn.innerHTML =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M12 5v14M5 12h14"/></svg>' +
    '<span>添加当前视频up主</span>'

  const whitelistList = el('div', `${ROOT_CLASS}__list`)
  const whitelistTip = el('div', `${ROOT_CLASS}__tip`)

  // 白名单默认收起，整块内容（输入行 / 添加当前 UP 主 / 名单 / 提示）都在折叠体里
  const whitelistBody = el('div', `${ROOT_CLASS}__fold`)
  whitelistBody.append(whitelistRow, whitelistSelfBtn, whitelistList, whitelistTip)
  whitelistBody.hidden = true
  whitelistFold.addEventListener('click', () => {
    whitelistBody.hidden = !whitelistBody.hidden
    whitelistFold.classList.toggle('is-expanded', !whitelistBody.hidden)
    whitelistFold.setAttribute('aria-expanded', String(!whitelistBody.hidden))
    whitelistFold.title = whitelistBody.hidden ? '展开名单管理' : '收起名单管理'
  })
  whitelistTitle.addEventListener('click', (event) => {
    if ((event.target as Element | null)?.closest?.('button')) return
    whitelistFold.click()
  })

  // 弹弹play
  // 这里原来有「重新匹配」「换番剧」两个按钮，语义和下面这排搜索完全重叠：
  // 点候选就是重新匹配，输入框里打字再按搜索就是换番剧。按钮只会让人猜
  // 它们和搜索的区别，所以去掉，只留搜索这一条路。
  const ddpTitle = el('div', `${ROOT_CLASS}__section`, '弹弹play匹配')

  const searchRow = el('div', `${ROOT_CLASS}__row ${ROOT_CLASS}__row--input`)
  const searchInput = el('input', `${ROOT_CLASS}__input`) as HTMLInputElement
  searchInput.type = 'text'
  searchInput.placeholder = '番剧名（子串匹配）'
  searchInput.value = cleanTitle(currentInfo.seriesName)
  const searchBtn = el('button', `${ROOT_CLASS}__mini`, '搜索')
  searchRow.append(searchInput, searchBtn)

  const candidates = el('div', `${ROOT_CLASS}__list`)
  const candidatesTip = el('div', `${ROOT_CLASS}__tip`)
  const episodeSelect = el('select', `${ROOT_CLASS}__select`) as HTMLSelectElement
  const matchTip = el('div', `${ROOT_CLASS}__tip`)

  // 过滤器（对齐 pakku 的核心能力）
  let filterConfig: FilterConfig = loadFilter()

  const filterTitle = el(
    'div',
    `${ROOT_CLASS}__section ${ROOT_CLASS}__section--row`
  )
  // 折叠按钮做成纯箭头图标：标题栏已经被「已启用」「立即生效」两个文字按钮占满，
  // 再塞一个「展开」两个字就会把「过滤器」挤得只剩一半宽度。
  // 箭头本身是通用隐喻（朝下=有内容被收起），比文字省地方。
  const filterFold = el('button', `${ROOT_CLASS}__fold-btn`)
  filterFold.type = 'button'
  filterFold.title = '展开过滤设置'
  filterFold.setAttribute('aria-expanded', 'false')
  filterFold.innerHTML =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m6 9 6 6 6-6"/></svg>'
  const filterLabel = el('span', undefined, '过滤器')
  filterTitle.append(filterLabel)
  const filterToggle = el(
    'button',
    `${ROOT_CLASS}__icon-text`,
    filterConfig.enabled ? '已启用' : '已关闭'
  )
  filterToggle.type = 'button'
  filterToggle.title = '过滤对原生与第三方弹幕一起生效'
  // 运行时重载都试过了：player.reload 会让视频重新缓冲并把进度跳走，
  // 跨段 seek 会把播放位置挪到别的段——都被用户否掉。过滤器改动本来就
  // 即时保存、对之后的段生效，真要全部重取就老实刷新页面。
  const filterReload = el('button', `${ROOT_CLASS}__icon-text`, '刷新生效')
  filterReload.type = 'button'
  filterReload.title = '改动已保存；刷新页面后重新拉取弹幕'
  filterReload.addEventListener('click', () => location.reload())
  // 折叠按钮放最右：它管的是整块内容的显示，和「已启用」「刷新生效」
  // 这两个作用在弹幕上的开关不是一类，夹在中间会让人以为它也改配置。
  filterTitle.append(filterToggle, filterReload, filterFold)

  const keywordBox = el('textarea', `${ROOT_CLASS}__textarea`)
  keywordBox.rows = 3
  keywordBox.placeholder = '屏蔽词，一行一个；/正则/i 也行'
  keywordBox.value = filterConfig.keywords.join('\n')

  const modeRow = el('div', `${ROOT_CLASS}__checks`)
  const modeItems: { key: 'hideScroll' | 'hideTop' | 'hideBottom'; label: string }[] =
    [
      { key: 'hideScroll', label: '滚动' },
      { key: 'hideTop', label: '顶部' },
      { key: 'hideBottom', label: '底部' },
    ]
  const modeInputs: Partial<
    Record<'hideScroll' | 'hideTop' | 'hideBottom', HTMLInputElement>
  > = {}
  for (const item of modeItems) {
    const label = el('label', `${ROOT_CLASS}__check`)
    const input = el('input') as HTMLInputElement
    input.type = 'checkbox'
    // 勾上表示「屏蔽这类」
    input.checked = filterConfig[item.key]
    modeInputs[item.key] = input
    label.append(input, el('span', undefined, `屏蔽${item.label}`))
    modeRow.append(label)
  }

  const mergeRow = el('div', `${ROOT_CLASS}__row ${ROOT_CLASS}__row--input`)
  const mergeLabel = el('label', `${ROOT_CLASS}__check`)
  const mergeInput = el('input') as HTMLInputElement
  mergeInput.type = 'checkbox'
  mergeInput.checked = filterConfig.mergeSimilar
  mergeLabel.append(mergeInput, el('span', undefined, '合并相似弹幕'))
  const mergeWindow = el('input', `${ROOT_CLASS}__offset`) as HTMLInputElement
  mergeWindow.type = 'number'
  mergeWindow.min = '0'
  mergeWindow.step = '5'
  mergeWindow.value = String(filterConfig.mergeWindowSec)
  mergeRow.append(mergeLabel, mergeWindow, el('span', undefined, '秒内'))

  const densityRow = el('div', `${ROOT_CLASS}__row ${ROOT_CLASS}__row--input`)
  densityRow.append(el('span', undefined, '每分钟最多'))
  const densityInput = el('input', `${ROOT_CLASS}__offset`) as HTMLInputElement
  densityInput.type = 'number'
  densityInput.min = '0'
  densityInput.step = '10'
  densityInput.value = String(filterConfig.perMinute)
  densityRow.append(densityInput, el('span', undefined, '条（0 = 不限）'))

  const filterTip = el(
    'div',
    `${ROOT_CLASS}__tip`,
    '改动即时保存，对之后的弹幕生效；点「刷新生效」全部重取'
  )

  // 过滤器默认收起：它是最少改的一块，展开后要把面板撑得很长
  const filterBody = el('div', `${ROOT_CLASS}__fold`)
  filterBody.append(keywordBox, modeRow, mergeRow, densityRow, filterTip)
  filterBody.hidden = true
  filterFold.addEventListener('click', () => {
    filterBody.hidden = !filterBody.hidden
    filterFold.classList.toggle('is-expanded', !filterBody.hidden)
    filterFold.setAttribute('aria-expanded', String(!filterBody.hidden))
    filterFold.title = filterBody.hidden ? '展开过滤设置' : '收起过滤设置'
  })
  filterTitle.addEventListener('click', (event) => {
    if ((event.target as Element | null)?.closest?.('button')) return
    filterFold.click()
  })

  function readFilterFromDom(): FilterConfig {
    const next: FilterConfig = {
      ...filterConfig,
      keywords: keywordBox.value
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
      hideScroll: !!modeInputs.hideScroll?.checked,
      hideTop: !!modeInputs.hideTop?.checked,
      hideBottom: !!modeInputs.hideBottom?.checked,
      mergeSimilar: mergeInput.checked,
      mergeWindowSec: Number(mergeWindow.value),
      perMinute: Number(densityInput.value),
    }
    if (!Number.isFinite(next.mergeWindowSec) || next.mergeWindowSec < 0) {
      next.mergeWindowSec = 0
    }
    if (!Number.isFinite(next.perMinute) || next.perMinute < 0) {
      next.perMinute = 0
    }
    return next
  }

  function onFilterChange() {
    filterConfig = readFilterFromDom()
    saveFilter(filterConfig)
    filterTip.textContent = '已保存，点「刷新生效」全部重取'
    render()
  }

  keywordBox.addEventListener('change', onFilterChange)
  for (const item of modeItems) {
    modeInputs[item.key]?.addEventListener('change', onFilterChange)
  }
  mergeInput.addEventListener('change', onFilterChange)
  mergeWindow.addEventListener('change', onFilterChange)
  densityInput.addEventListener('change', onFilterChange)

  filterToggle.addEventListener('click', () => {
    filterConfig = { ...readFilterFromDom(), enabled: !filterConfig.enabled }
    saveFilter(filterConfig)
    filterToggle.textContent = filterConfig.enabled ? '已启用' : '已关闭'
    filterTip.textContent = filterConfig.enabled
      ? '已启用：屏蔽词 / 类型 / 合并 / 密度对原生和第三方弹幕一起生效'
      : '已关闭：原生弹幕与注入弹幕都原样显示'
    render()
  })

  const body = el('div', `${ROOT_CLASS}__body`)
  body.append(
    switchRow,
    status,
    ddpTitle,
    searchRow,
    candidatesTip,
    candidates,
    episodeSelect,
    matchTip,
    urlTitle,
    urlBody,
    whitelistTitle,
    whitelistBody,
    filterTitle,
    filterBody
  )
  panel.append(header, body)

  // ── 挂载 ────────────────────────────────────────────────
  // 不能固定挂 body：B 站进全屏用的是元素全屏，全屏元素成为顶层后
  // 只有它的后代才被绘制，挂 body 的面板在全屏下会整个消失。
  mountOverlay(panel)
  panel.classList.add('is-floating')

  let anchorRetry = 0
  let anchorTimer: number | undefined
  let detached = false
  let anchorEl: HTMLElement | null = null

  /**
   * 把按钮挂回控制条。优先插在「清晰度」左边（用户指定），插不进去就退回
   * 控制条右侧容器的末尾。B 站切全屏/宽屏时会重建控制条，原来的节点被丢掉，
   * 所以这事不能只做一次——挂丢了就重新挂。
   */
  function placeButton() {
    if (detached) return

    const before = findOne(ICON_BEFORE_SELECTORS)
    if (before && before.parentElement) {
      const target = before.parentElement
      anchorEl = target as HTMLElement
      if (button.parentElement !== target || button.nextElementSibling !== before) {
        target.insertBefore(button, before)
        button.classList.remove('is-floating')
      }
      // is-placed 控制 visibility：没进控制条之前按钮是隐藏的，
      // 免得播放器还没渲染完时那个脱离上下文的图标在页面里闪一下。
      button.classList.add('is-placed')
      return
    }

    const anchor = findOne(CONTROL_BAR_SELECTORS)
    if (anchor) {
      anchorEl = anchor as HTMLElement
      if (button.parentElement !== anchorEl) {
        anchorEl.append(button)
        button.classList.remove('is-floating')
      }
      button.classList.add('is-placed')
      return
    }
    if (button.parentElement) return
    if (anchorRetry++ >= ANCHOR_RETRY) {
      button.classList.add('is-floating')
      mountOverlay(button)
      return
    }
    anchorTimer = window.setTimeout(placeButton, ANCHOR_RETRY_MS)
  }
  placeButton()

  // ── 面板开关与定位 ──────────────────────────────────────
  let opened = false

  /**
   * 控制条的位置。面板要贴着它的上沿浮起来——用播放器 rect.bottom 算不准，
   * 页面滚动或播放器比视口高的时候 bottom 会跑到屏幕外面去。
   */
  function controlBarRect(): DOMRect | null {
    const selectors = [
      '.bpx-player-control-wrap',
      '.bpx-player-control-bottom',
      '.bpx-player-control',
      '.bilibili-player-video-control',
    ]
    for (const selector of selectors) {
      const node = document.querySelector(selector)
      if (!node) continue
      const rect = node.getBoundingClientRect()
      if (rect.height > 0) return rect
    }
    return null
  }

  /**
   * 面板高度。只在打开、窗口尺寸变化、进出全屏时重算。
   *
   * 位置跟着滚动走（用户要求「面板要跟着页面滚动」），但高度钉住不动——
   * 滚动时播放器在动，跟着重算高度就会把面板越压越矮，那是上一版的毛病。
   */
  let pinnedMaxHeight = 0

  function placePanel(refit = false) {
    // 位置每次都算：面板是 position:fixed，不跟着滚动重算就会脱离播放器
    // 停在原地。高度只有在 refit 时才重算，避免越滚越矮。
    const recalcHeight = refit || !pinnedMaxHeight

    const bar = controlBarRect()
    const player = findOne(PLAYER_SELECTORS)
    if (!bar && !player) {
      panel.style.left = 'auto'
      panel.style.right = '16px'
      panel.style.bottom = '96px'
      if (recalcHeight) {
        pinnedMaxHeight = Math.round(window.innerHeight * 0.7)
      }
      panel.style.maxHeight = `${pinnedMaxHeight}px`
      return
    }

    const playerRect = player ? player.getBoundingClientRect() : null
    // 右侧对齐播放器；控制条一般比播放器窄，用两者外沿里更靠内的那个
    const right = Math.min(
      playerRect ? playerRect.right : window.innerWidth,
      bar ? bar.right : window.innerWidth
    )
    const width = Math.min(320, Math.max(280, (playerRect?.width || 640) * 0.32))

    // 底线 = 控制条上沿再往上一丢丢，和原生设置浮层同一层
    const barTop = bar ? bar.top : (playerRect?.bottom ?? window.innerHeight)
    const bottom = Math.max(8, window.innerHeight - barTop + 10)

    panel.style.width = `${width}px`
    panel.style.left = `${Math.max(8, right - width - 8)}px`
    panel.style.right = 'auto'
    panel.style.bottom = `${bottom}px`

    if (recalcHeight) {
      const room =
        playerRect && playerRect.height > 240
          ? playerRect.height - 56
          : window.innerHeight * 0.7
      pinnedMaxHeight = Math.round(
        Math.max(220, Math.min(room, window.innerHeight * 0.86))
      )
    }
    panel.style.maxHeight = `${pinnedMaxHeight}px`
  }

  function open(next: boolean) {
    opened = next
    panel.hidden = !next
    button.classList.toggle('is-active', next)
    if (next) {
      markOnboarded()
      // 打开时重算一次高度；之后只有窗口尺寸变了才重算
      placeButton()
      placePanel(true)
      render()
    }
  }

  // 面板里可能长时间输入/拖选文字：只有「在面板外按下并在面板外松开」
  // 才算点外面，否则从输入框往外拖一下就误关了。
  let pressedInside = false

  function onDocumentMouseDown(e: MouseEvent) {
    const target = e.target as Node
    if (panel.contains(target) || button.contains(target)) {
      pressedInside = true
      return
    }
    pressedInside = false
  }

  function onDocumentClick(e: MouseEvent) {
    if (!opened) return
    const target = e.target as Node
    if (panel.contains(target) || button.contains(target)) return
    if (pressedInside) {
      pressedInside = false
      return
    }
    // 有选中文本时优先认为是拖选，不关面板
    if ((window.getSelection()?.toString() || '').length > 0) return
    open(false)
  }

  function onResize() {
    if (!opened) return
    // 窗口尺寸/全屏变了，可用空间才真的变了，这时候重算高度是对的
    pinnedMaxHeight = 0
    placeButton()
    placePanel(true)
  }

  /**
   * 面板是 position:fixed，不重算就会在页面滚动后脱离播放器停在原地。
   * 这里只重算位置、不动高度（高度跟着重算会越滚越矮，那是上一版的毛病）。
   * 用捕获阶段监听，播放器内部滚动容器的滚动也能收到；再用 rAF 合并成每帧一次。
   */
  let scrollRaf = 0

  function onScroll() {
    if (!opened || scrollRaf) return
    scrollRaf = window.requestAnimationFrame(() => {
      scrollRaf = 0
      if (opened) placePanel(false)
    })
  }

  button.addEventListener('click', (e) => {
    e.stopPropagation()
    open(!opened)
  })
  // div 不会像 button 那样把 Enter/Space 当点击，补回来
  button.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return
    e.preventDefault()
    e.stopPropagation()
    open(!opened)
  })
  closeBtn.addEventListener('click', () => open(false))
  panel.addEventListener('click', (e) => e.stopPropagation())
  // 用捕获阶段：B 站播放器在 click 上 stopPropagation（点画面=播放/暂停），
  // 冒泡到 document 的监听收不到，面板就永远关不上。
  document.addEventListener('mousedown', onDocumentMouseDown, true)
  document.addEventListener('click', onDocumentClick, true)
  window.addEventListener('resize', onResize)
  // scroll 不冒泡，只能在捕获阶段拿到；这样播放器内部那几个滚动容器
  // （宽屏模式的推荐列表、番剧选集区）滚动时也能跟着重算
  window.addEventListener('scroll', onScroll, true)

  /**
   * 进出全屏时搬家。
   *
   * 全屏元素只绘制自己的后代，浮层必须跟着进/出全屏元素，否则全屏下面板
   * 和提示都看不见。搬完还要重新定位：fixed 的参照系从视口变成了全屏元素，
   * 高度也该按新的可用空间重算。
   */
  function onFullscreen() {
    if (detached) return
    mountOverlay(panel)
    if (!button.parentElement) mountOverlay(button)
    pinnedMaxHeight = 0
    placeButton()
    if (opened) placePanel(true)
  }
  const unbindFullscreen = onFullscreenChange(onFullscreen)

  // ── 开关 ────────────────────────────────────────────────
  switchInput.addEventListener('change', () => {
    config.enabled = switchInput.checked
    saveConfig(config)
    setEnabled(config.enabled)
    render()
    if (config.enabled) {
      const keys = currentRestoreKeys()
      if (shouldAutoMatchNow(keys)) {
        autoMatchSkipped = false
        void ensureMatch()
      } else {
        autoMatchSkipped = true
        setExpecting(false)
        render()
      }
    } else {
      autoMatchSkipped = false
      setComments(null)
      setLoading(null)
      setExpecting(false)
      clearToast()
      render()
    }
  })

  // ── UP 主白名单 ─────────────────────────────────────────
  let whitelist: WhitelistEntry[] = loadWhitelist()
  /** 当前页面是否命中白名单（命中就走强制匹配） */
  let forced = false
  /** 是我们把视频按住的（用户自己暂停的不算，也就不能替他恢复） */
  let pausedByUs = false
  /** 用户自己动过播放器：强制匹配让位，别再暂停他 */
  let userStarted = false
  /** 播放是我们自己发起的那一次 play（别把它当成用户想绕过匹配） */
  let selfResuming = false
  /**
   * 最近一次「真的由人做出来」的操作时刻。
   *
   * `play` 事件本身分不清是谁让它播的：用户点播放、播放器自动播放、
   * 我们自己调 `video.play()` 都会触发，`isTrusted` 也全是 true。
   * 只有输入事件（pointerdown / keydown）能标出人的动作，所以用它给
   * play 定性。窗口取 1.5 秒：点了到真正开播之间会隔一会儿。
   */
  let userGestureAt = 0
  /** `beginForced()` 这次是按哪个页面做的，避免同一页被重做两遍 */
  let forcedPageKey = ''
  let resumeTimer: number | undefined

  function isWhitelisted(mid?: number) {
    if (!mid) return false
    return whitelist.some((o) => o.mid === mid)
  }

  function persistWhitelist() {
    saveWhitelist(whitelist)
    renderWhitelist()
  }

  function renderWhitelist() {
    whitelistCount.textContent = whitelist.length ? String(whitelist.length) : ''
    whitelistList.textContent = ''
    if (!whitelist.length) {
      whitelistList.append(
        el('div', `${ROOT_CLASS}__tip`, '还没有自动匹配的 UP 主')
      )
    } else {
      for (const item of whitelist) {
        const row = el('div', `${ROOT_CLASS}__url`)
        const head = el('div', `${ROOT_CLASS}__url-head`)
        // 名字做成链接：名单是拿来核对「这个 UP 主是谁」的，光有名字和一个
        // UID 提示不够用，点开主页最快。新标签页打开，不打断正在看的视频。
        const name = el(
          'a',
          `${ROOT_CLASS}__url-name ${ROOT_CLASS}__url-name--link`,
          item.name || `UID ${item.mid}`
        )
        name.href = `https://space.bilibili.com/${item.mid}`
        name.target = '_blank'
        name.rel = 'noopener noreferrer'
        name.title = `UID ${item.mid}（点击打开主页）`
        const remove = el('button', `${ROOT_CLASS}__icon`, '×')
        remove.title = '移出名单'
        remove.addEventListener('click', (e) => {
          e.stopPropagation()
          whitelist = whitelist.filter((o) => o.mid !== item.mid)
          persistWhitelist()
          void syncForced()
        })
        head.append(name, remove)
        row.append(head)
        whitelistList.append(row)
      }
    }
    whitelistTip.textContent = forced
      ? '当前视频的 UP 主在名单中：自动匹配出结果前先暂停播放'
      : '名单内 UP 主的视频会自动匹配，并在结果出来前先暂停播放'
  }

  /**
   * 判定当前页面要不要走强制匹配，并把结论同步给 hook。
   *
   * 只认 mid：按名字搜人的接口实测 412（要 cookie + wbi 签名），
   * 名字既无法校验也没法比对。
   *
   * 拿不到 UP 主时要重试：`resolveOwner()` 在软跳转刚发生时可能既读不到
   * `__INITIAL_STATE__.videoData.owner`（还是上一个视频的，被 bvid 校验挡掉），
   * 接口也可能正好抖一下。只判一次的话结论就永久停在「不在白名单」——
   * 用户看到的正是「有的白名单视频不暂停，也不匹配」。
   */
  let forcedSeq = 0

  /**
   * 真正「开始按住」这件事的全部动作。
   *
   * 抽出来是因为结论和动作必须一起重做：换集、切分P、点相关推荐之后，
   * 上一页的扣留、暂停监视、提示态全部作废了，而白名单结论往往**没变**
   * （还是同一个 UP 主）。早先 `syncForced()` 把「结论没变」当成
   * 「什么都不用做」直接 return，于是换页之后一次都没重新按住——
   * 用户看到的就是「白名单 UP 主切分P / 点相关推荐不暂停」。
   */
  function beginForced() {
    if (detached) return
    // setHold 会把上一轮的 holdReleased 清掉。不清的话，上一集匹配成功时
    // 放行过一次，新的这一集一进来就直接放行，扣留等于没配。
    setHold(true)
    // 这些都是上一集/上一个视频的残留：
    // - userStarted 还留着 true，新页面一进来就 releaseHold，扣留等于没配。
    //   lastHoldReason 不在这里清：同页重入（syncForced 的早退分支会反复跑
    //   这里）时把理由清空，会让 tickPause 下一次判定把它当成「原因变了」
    //   重弹一条，把候选/失败分支刚弹的结论顶掉——这正是「toast 说要人选，
    //   隔几秒自己变成未匹配到番剧」的来源。清空动作放在 resetForPage /
    //   onCidChange（真换页）里做。
    userStarted = false
    forcedPageKey = currentPageKey
    // 白名单只提示这一次，后面「正在匹配番剧」「正在匹配集数」这些进度文案
    // 都不再带「白名单」前缀。每换一页重新说一遍，是为了让用户知道
    // 「这次暂停是名单造成的」，而不是以为播放器坏了。
    showToast('当前 UP 主在自动匹配名单：匹配完成前暂停播放', {
      key: 'hold-tip',
      duration: 8000,
    })
    // 注意不要动 pausedByUs：同一个视频切分P 时我们可能正按着它，
    // 清成 false 会让匹配成功后 `resumeIfWePaused()` 直接早退，视频永远停着。
    // startPauseWatch 里会立刻跑一次 tickPause，「一秒都不播」靠的就是这一下
    startPauseWatch()
  }

  async function syncForced(): Promise<void> {
    if (detached) return
    const seq = ++forcedSeq

    let owner = await resolveOwner().catch(() => undefined)
    for (let attempt = 0; !owner && attempt < 3 && !detached; attempt++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 800))
      if (detached || seq !== forcedSeq) return
      owner = await resolveOwner().catch(() => undefined)
    }
    if (detached || seq !== forcedSeq) return

    const nextForced = isWhitelisted(owner?.mid)
    if (nextForced === forced) {
      // 白名单本身变了（加了/删了），即使当前页面结论没变也要重绘。
      // 结论还是「要按住」时不能只重绘就完事：换页已经把上一页的扣留和
      // 暂停监视作废了（见 beginForced 的注释），必须重新建立一遍。
      renderWhitelist()
      if (forced) {
        beginForced()
        if (config.enabled && autoMatchSkipped && !busy && !matchedAnime()) {
          autoMatchSkipped = false
          void ensureMatch()
        }
      }
      return
    }
    forced = nextForced
    setHold(forced)
    renderWhitelist()
    if (forced) {
      beginForced()
      if (config.enabled && autoMatchSkipped && !busy && !matchedAnime()) {
        autoMatchSkipped = false
        void ensureMatch()
      }
    } else {
      // 退出强制匹配：把我们按住的视频放开，别留着用户一个暂停的画面
      stopPauseWatch()
      releaseHold()
      resumeIfWePaused()
    }
  }

  /**
   * 白名单页面上「匹配没出结果就先暂停」。
   *
   * 要求是「一秒都不播」：一进页面就按住，匹配出结果才放。所以这里是
   * 每 200ms 的持续观察，而不是「等一会儿再检查一次」——播放器可能在
   * 任何时候自己开始播（自动播放、续播），按得不及时就等于没按。
   */
  let pauseWatch: number | undefined
  /** 上一次弹出的「为什么停住」，避免每 200ms 重弹把提示永久钉在屏幕上 */
  let lastHoldReason = ''

  function startPauseWatch() {
    stopPauseWatch()
    pauseWatch = window.setInterval(tickPause, 200)
    tickPause()
  }

  function stopPauseWatch() {
    if (pauseWatch === undefined) return
    window.clearInterval(pauseWatch)
    pauseWatch = undefined
  }

  /** 能不能放弹幕了：番名和集数都定下来才叫定下来 */
  function matchReady() {
    return !!anime && !!episode
  }

  function pauseVideoIfNeeded() {
    if (!forced || userStarted) return
    const video = findOne<HTMLVideoElement>(['video'])
    if (!video || video.paused) return
    pausedByUs = true
    try {
      video.pause()
    } catch {
      pausedByUs = false
    }
  }

  function tickPause() {
    if (!forced || detached) return
    // 匹配已经有结论（成功/失败/要人选都算）：文案由 settleForced、
    // 候选分支负责，监视别再插话——不然 beginForced 同页重入后监视会把
    // 候选分支的「请手动选择番剧名」改写成「未匹配到番剧，请手动选择」，
    // 用户看到 toast 自己变来变去。
    // 失败结论也必须继续按住；之前这里直接 return，导致白名单视频在
    // 「未匹配到番剧」toast 出现后又自动播放。
    if (matchSettled) {
      pauseVideoIfNeeded()
      return
    }
    // 能放弹幕了就别按了：成功由 pickEpisode 的 resumeIfWePaused 负责恢复播放
    if (matchReady()) return
    // 用户自己动过播放器 = 他不想等，让位
    if (userStarted) {
      releaseHold()
      return
    }
    // 暂停和提示一起做，每一轮都跑：文案随匹配进展变化（同 key 会就地更新，
    // 不会堆成一片），这样「为什么停住」始终是屏幕上最新的那一句。
    pauseVideoIfNeeded()
    const reason = matchSettled
      ? anime
        ? `已匹配「${anime.name}」，请手动选择集数`
        : '未匹配到番剧，请手动选择'
      : anime
        ? '正在匹配集数'
        : '正在匹配番剧'
    // 同一条原因只在变化时弹一次：每 200ms 重弹会把 duration 一直往后推，
    // 提示就永远挂在屏幕上了。
    if (reason !== lastHoldReason) {
      lastHoldReason = reason
      showToast(reason, { key: 'hold', duration: 8000 })
    }
  }

  /** 匹配成功后把我们自己按下的视频放开 */
  function resumeIfWePaused() {
    stopPauseWatch()
    clearToast('hold')
    clearToast('hold-tip')
    if (!pausedByUs) return
    pausedByUs = false
    if (resumeTimer !== undefined) window.clearTimeout(resumeTimer)
    // 稍等一下：匹配成功那一刻弹幕还在注入，立刻播放会先闪一段空的
    resumeTimer = window.setTimeout(() => {
      resumeTimer = undefined
      if (detached) return
      const video = findOne<HTMLVideoElement>(['video'])
      if (!video || !video.paused) return
      // 这一下是我们自己按的播放键，onVideoPlay 里别把它当成用户想绕过匹配
      selfResuming = true
      try {
        const played = video.play()
        if (played && typeof played.catch === 'function') {
          played.catch(() => undefined)
        }
      } finally {
        // play() 是同步返回 Promise，play 事件可能在之后才到；留一帧给它
        window.setTimeout(() => {
          selfResuming = false
        }, 0)
      }
    }, 300)
  }

  /**
   * 这一轮匹配确定拿不到能注入的弹幕了（这集真没弹幕、番剧没有集数列表、
   * 搜索彻底失败、或者要人来选）。
   *
   * 白名单页面**什么都不放**：扣留没有超时，只有用户手动点播放才放行
   * （`onVideoPlay()` 里的 `releaseHold()`）。这里要是放掉，播放器就会
   * 把「只有原生弹幕」的那一段缓存进内存，之后再选对集也救不回来——
   * 那正是白名单要防的事。
   *
   * 非白名单没有扣留这回事，调一下 `releaseHold()` 只是把标志位归位。
   */
  function giveUpHold() {
    matchSettled = true
    if (forced) return
    releaseHold()
  }

  /**
   * 白名单页面上「匹配这条路走到头了」的收尾：放开扣住的响应 + 保持暂停 +
   * 用 toast 把结论说清楚。
   *
   * 非白名单页面**不弹**：那里没有强制暂停，匹配失败只是面板里一句话，
   * 突然在屏幕上弹一条失败提示反而打扰。
   */
  function settleForced(reason: string) {
    giveUpHold()
    if (!forced) return
    pauseVideoIfNeeded()
    // 同一条原因不重复弹（下拉框点几次就会走几次这里）
    if (reason === lastHoldReason) return
    lastHoldReason = reason
    showToast(reason, { key: 'hold', duration: 8000 })
  }

  /**
   * 用户自己点了播放 = 他不想等匹配了。
   *
   * 立刻放行所有扣住的响应（否则播放器会一直等我们那一段），
   * 并把 pausedByUs 清掉——之后匹配成功也不要再去暂停/恢复他的视频。
   */
  function onVideoPlay() {
    if (!forced) return
    // 我们自己恢复播放的那一次，别当成用户想绕过匹配
    if (selfResuming) return
    // `play` 事件分不清是谁让它播的：用户点播放、播放器自动续播、我们刚
    // 暂停它又自己起来，全都长一个样（`isTrusted` 也全是 true）。
    // 之前用 `pausedByUs` 当判据是错的——只要是我们按下的，播放器随后
    // 自己重试一次播放就会被记成「用户想播」，于是立刻 releaseHold，
    // 白名单彻底失效（用户报的「toast 闪几下就没了、视频照播」）。
    // 现在只认真正的输入动作：play 之前 1.5 秒内有过 pointerdown/keydown。
    if (Date.now() - userGestureAt > 1500) return
    userStarted = true
    pausedByUs = false
    releaseHold()
    stopPauseWatch()
    clearToast('hold')
    clearToast('hold-tip')
  }

  function addWhitelistByMid(mid: number) {
    if (whitelist.some((o) => o.mid === mid)) return
    // 先用 UID 占位，名字异步补上（拿不到就一直显示 UID）
    whitelist = [...whitelist, { mid, name: '' }]
    persistWhitelist()
    void syncForced()
    void fetchUserName(mid).then((name) => {
      if (detached || !name) return
      whitelist = whitelist.map((o) => (o.mid === mid ? { ...o, name } : o))
      persistWhitelist()
    })
  }

  whitelistAddBtn.addEventListener('click', () => {
    const mid = parseMid(whitelistInput.value)
    if (!mid) {
      whitelistTip.textContent = '填 UID（纯数字）或 space.bilibili.com/123 这样的主页链接'
      return
    }
    addWhitelistByMid(mid)
    whitelistInput.value = ''
  })
  whitelistPasteBtn.addEventListener('click', async () => {
    whitelistTip.classList.remove('is-error')
    try {
      if (!navigator.clipboard?.readText) throw new Error('clipboard-unavailable')
      const text = (await navigator.clipboard.readText()).trim()
      if (!text) {
        whitelistTip.textContent = '剪贴板为空'
        return
      }
      whitelistInput.value = text
      whitelistInput.focus()
    } catch {
      whitelistTip.textContent = '浏览器未授予剪贴板权限，请使用 Ctrl+V'
      whitelistTip.classList.add('is-error')
    }
  })
  whitelistInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') whitelistAddBtn.click()
  })

  whitelistSelfBtn.addEventListener('click', () => {
    const owner = readOwner()
    if (owner) {
      addWhitelistByMid(owner.mid)
      return
    }
    whitelistSelfBtn.disabled = true
    void resolveOwner()
      .then((resolved) => {
        if (detached) return
        if (resolved) addWhitelistByMid(resolved.mid)
        else whitelistTip.textContent = '拿不到当前视频的 UP 主'
      })
      .finally(() => {
        whitelistSelfBtn.disabled = false
      })
  })

  // 用户点播放就放行。用捕获阶段，且只关心真正的 play（不是 seek 引起的）。
  //
  // 光靠 play 事件判不出「是不是人点的」，所以额外记下最近的输入事件
  // 当证据（见 `onVideoPlay` 与 `userGestureAt` 的注释）。
  function markGesture() {
    userGestureAt = Date.now()
  }
  document.addEventListener('pointerdown', markGesture, true)
  document.addEventListener('keydown', markGesture, true)
  document.addEventListener('play', onVideoPlay, true)

  // ── 匹配状态 ────────────────────────────────────────────
  let anime: AnimeItem | undefined
  let episode: EpisodeItem | undefined
  let candidateList: AnimeItem[] = []
  let episodeOptions: EpisodeItem[] = []
  let tried: string[] = []
  let notice = ''
  let busy = false
  /** 这一轮匹配已经有结论了（成功或失败都算），白名单的暂停监视靠它收手 */
  let matchSettled = false
  /** 非番剧、非白名单且无历史记忆/已存 URL 源的普通视频：跳过自动匹配，直接放行原生弹幕 */
  let autoMatchSkipped = false
  let onboarded = loadOnboarded() || whitelist.length > 0

  function markOnboarded() {
    if (onboarded) return
    onboarded = true
    saveOnboarded(true)
  }

  function maybeShowOnboarding() {
    if (onboarded || opened || detached || !config.enabled) return
    markOnboarded()
    showToast('普通视频默认跳过自动匹配，如需加载弹幕请点右下角弹幕图标', {
      key: 'onboarding',
      duration: 9000,
      action: {
        label: '打开面板',
        onClick: () => {
          if (detached) return
          clearToast('onboarding')
          open(true)
        },
      },
    })
  }

  function isBangumiPage() {
    return (
      currentInfo.source === 'bangumi' ||
      /^\/bangumi\/play\b/.test(location.pathname)
    )
  }

  function currentRestoreKeys(infoSnapshot = currentInfo, vid = currentVid) {
    const keys = new Set<string>()
    if (currentPageKey) keys.add(currentPageKey)
    const vidKey = vidPageKeyOf(infoSnapshot, vid)
    if (vidKey) keys.add(vidKey)
    return [...keys]
  }

  function hasSavedUrlSources(keys: string[]) {
    return keys.some((key) => Boolean(key) && loadSources(key).length > 0)
  }

  /**
   * 确定性自动匹配门槛：只对以下四类页面自动触发匹配并预登记 setExpecting(true)，
   * 普通非番剧、非白名单视频直接放行原生弹幕，避免无谓等待。
   *   1. 番剧/电影页（bangumi）
   *   2. 白名单 UP 主的视频
   *   3. 曾手动或自动确认过映射的视频（rememberedAnimeFor）
   *   4. 已保存过 URL 弹幕源的页面
   */
  function shouldAutoMatchNow(keys: string[]) {
    if (isBangumiPage()) return true
    if (forced || isWhitelisted(readOwner()?.mid)) return true
    if (currentInfo.seriesName && rememberedAnimeFor(currentInfo.seriesName)) {
      return true
    }
    if (hasSavedUrlSources(keys)) return true
    return false
  }
  /**
   * 番剧与集数都匹配成功，但这一集弹弹play 没有弹幕。
   *
   * 不能塞进 `notice`：那个字段渲染成**主标题**，会把「番名 · 集名」
   * 顶掉，用户看到的是「该集没有弹幕」，看不出匹配其实成功了。
   * 这里是副标题的一行补充说明。
   */
  let emptyEpisodeHint = ''
  /** 当前集弹弹play无弹幕时，已经用 URL 来源接管到的条数 */
  let urlFallbackCount = 0
  /** URL 来源加入时播放器已经请求过弹幕，需要提醒刷新当前分段 */
  let urlFallbackNeedsRefresh = false
  /** 播放已经开始后手动加入 URL 来源，需要提醒当前分段刷新 */
  let urlSourceNotice = ''
  let urlSourceNeedsRefresh = false
  /**
   * 记录「加来源那一刻」的 segments 计数。
   *
   * `segmentNeedsRefresh()` 是全会话累加的粘性量，一旦为真就永远为真；
   * 只靠它判断的话，「加来源 -> 播放器重取 -> 成功注入新来源」之后提示
   * 还会整页常驻。拿注入分段数和这个快照比，就能知道新来源是否已经吃进
   * 某个分段。
   */
  let urlSourceNoticeSegments = -1
  /**
   * URL 输入框的**错误**文案。
   *
   * 之前直接把错误写进 urlTip.textContent，但 render() 末尾会无条件把
   * urlTip 复位成默认提示，而所有 `onAddUrl`/`onPasteUrl` 的 finally 里
   * 都要 render() —— 错误刚写上去就被自己抹掉，用户只看到一闪。
   * 所以把错误单独存一份，由 render() 统一决定显示错误还是默认提示，
   * 下一次成功操作时清空。
   */
  let urlError = ''
  /** urlError 是不是「错误」（红字）；普通提示（如「已添加，请打开开关」）不标红 */
  let urlErrorIsError = false
  let announcedMatch: { name: string; episodeName: string; count: number } | null = null
  let reloadHint = ''
  let reloading = false

  function showReloadToast(text: string, key = 'segment-refresh') {
    showToast(text, {
      key,
      duration: 6000,
      autoHide: true,
      action: { label: '刷新', onClick: () => location.reload() },
    })
  }

  /**
   * 播放器手里那一段是否真的缺了刚加载的弹幕。
   *
   * 不能用 `requests > 0` 判断：那只说明播放器**发出过**弹幕请求，
   * 不代表它**拿到过**响应。白名单页面会把请求扣住（`stats.held`），
   * 播放器一直拿不到数据，也就不存在任何缓存——放行后照样会走合并
   * 流程，弹幕正常注入，提示刷新就是虚警。
   *
   * 真正需要刷新只有两种：
   * 1. `segments > 0`：已经注入过分段，播放器手里那一段是按**旧候选**
   *    合并的，后来才加进来的 URL 弹幕不在里面；
   * 2. `missed > 0`：有分段在我们拿到候选之前就被取走，播放器不会重发。
   *
   * 判断发生在 `releaseHold()` 之前，所以被扣住的页面此时 `segments`
   * 仍是 0，能与「已匹配完成后再加来源」那种真缓存区分开。
   */
  function segmentNeedsRefresh() {
    const stats = getStats()
    return stats.segments > 0 || stats.missed > 0 || stats.delivered > 0
  }

  /**
   * 清掉所有「URL 来源」相关的提示状态。
   *
   * 这些字段都是**上一轮匹配**的结论：换了番剧/集数、重新搜索、把来源删光
   * 之后，旧的「已加载 N 条」「当前分段可能已缓存」都不再成立。之前只有
   * urlSourceNotice/urlSourceNeedsRefresh 在 pickAnime/pickEpisode 里清过，
   * urlFallbackCount 与 urlSourceNoticeSegments 没人复位，于是删光来源后
   * 状态行还会停在「共 N 条」上。
   */
  function clearUrlNotices() {
    urlFallbackCount = 0
    urlFallbackNeedsRefresh = false
    urlSourceNotice = ''
    urlSourceNeedsRefresh = false
    urlSourceNoticeSegments = -1
  }
  // 匹配序号：每重置一次就 +1，异步链路在每个 await 之后核对。
  // 换视频/换集时上一轮的网络请求可能晚一步才回来，不拦住它就会把
  // 上一个视频的番名、集数、弹幕写进新页面——表现就是「换了视频还是
  // 上一个视频的匹配结果」。
  let matchSeq = 0
  /** 当前页面已保存的 URL 来源恢复任务；匹配结果要等它完成后再确定。 */
  let urlRestorePromise: Promise<void> = Promise.resolve()

  function resetMatch(nextNotice = '') {
    matchSeq++
    matchSettled = false
    anime = undefined
    episode = undefined
    candidateList = []
    episodeOptions = []
    tried = []
    notice = nextNotice
    emptyEpisodeHint = ''
    urlFallbackCount = 0
    urlFallbackNeedsRefresh = false
    urlSourceNotice = ''
    urlSourceNeedsRefresh = false
    urlSourceNoticeSegments = -1
    announcedMatch = null
    // reloadHint 是「上一次探测到本段已缓存」的结论，属于旧的匹配轮次；
    // 不清的话新一轮会先显示上一轮的刷新提示。
    reloadHint = ''
    autoMatchSkipped = false
    setComments(null)
  }

  /** 异步链路里每个 await 之后都要问一句：我还是当前这一轮吗？ */
  function isCurrentMatch(seq: number) {
    return !detached && seq === matchSeq
  }

  /**
   * 恢复本页已保存的 URL 来源。
   *
   * 恢复是异步的（要连网络解析第三方 XML），而 `waitForLoading()` 只看
   * `state.comments`：匹配那边先结束、来源这边还在路上时，首段会被提前
   * 放行，于是丢一整段。用 `setUrlRestoring` 把「来源正在恢复」这个事实
   * 告诉 Hook，让它按「还有东西要来」处理。
   */
  function startUrlRestore(keys: string[]) {
    setUrlRestoring(true)
    const task = restoreSources(keys)
      .then(() => render())
      .catch((error) => {
        console.warn('[danmaku-enhance] 恢复 URL 来源失败', error)
      })
      .finally(() => {
        setUrlRestoring(false)
      })
    urlRestorePromise = task
    return task
  }

  function render() {
    if (opened) placePanel()
    renderStatus()
    renderCandidates()
    renderEpisodes()
    renderUrls()
    renderWhitelist()

    // 错误优先：上一次添加/粘贴失败时把原因留在输入框下面，直到下次操作
    if (urlError) {
      urlTip.classList.toggle('is-error', urlErrorIsError)
      urlTip.textContent = urlError
    } else {
      urlTip.classList.remove('is-error')
      urlTip.textContent = config.enabled
        ? 'URL来源和弹弹play可同时生效；支持时间轴偏移'
        : '先打开上面的开关'
    }
  }

  /**
   * 「选了集但这一段没注入」的提示统一带上整集弹幕总数：
   * 弹弹play 已加载的集数弹幕 + 各 URL 来源的全部条目，
   * 口径与成功时的 announceMatch 一致。数据没就绪时不加尾巴。
   * 括号内容放第二行：状态行宽度有限，连着排会折成难看的三行。
   */
  function availableTotal() {
    return (getComments()?.length ?? 0) + getTotalCount()
  }

  function withTotal(base: string) {
    const total = availableTotal()
    return total ? `${base}\n弹幕已就绪：共 ${total} 条` : base
  }

  /** 「详情」里展开的技术细节 */
  function debugLine(stats: ReturnType<typeof getStats>) {
    const parts = [
      `请求 ${stats.requests}`,
      `开闸 ${stats.armed}`,
      `接管 ${stats.reads}`,
      `通道 xhr${stats.xhrs}/fetch${stats.fetches}`,
      `合并 ${stats.segments} 段/${stats.injected} 条`,
      `错失 ${stats.missed} 段`,
      ...(stats.delivered ? [`交付 ${stats.delivered} 段`] : []),
      ...(stats.held ? [`扣住 ${stats.held} 段`] : []),
      `过滤 ${stats.filtered} 条／合并重复 ${stats.merged} 条` +
        (stats.droppedNative ? `／密度裁剪 ${stats.droppedNative} 条` : '') +
        (stats.mergeMs ? `／本段合并 ${stats.mergeMs.toFixed(0)} ms` : ''),
      `段 ${stats.lastSeg ?? '-'}${stats.lastWindow ? `（${stats.lastWindow}）` : ''}／合至 ${stats.lastMergedSeg ?? '-'}`,
    ]
    let line = parts.join(' · ')
    // 把「要不要提示刷新」的真实判据摆出来，方便对照面板上的提示是否合理
    line +=
      `\n判据：注入过分段=${stats.segments > 0} 错过=${stats.missed > 0}` +
      ` 已交付=${stats.delivered > 0}` +
      ` → 需刷新=${stats.segments > 0 || stats.missed > 0 || stats.delivered > 0}` +
      `（扣住=${stats.held > 0} 请求过=${stats.requests > 0}，均不参与判断）`
    if (stats.lastDetail) line += `\n${stats.lastDetail}`
    if (stats.lastState) line += `\n${stats.lastState}`
    if (stats.hook && stats.hook !== 'ok') line += `\nhook：${stats.hook}`
    return line
  }

  /** 控制条图标的极简小圆点与动态悬停提示 */
  function updateMatchedIcon() {
    const hasMatched =
      config.enabled &&
      ((matchedAnime() && (!emptyEpisodeHint || getTotalCount() > 0)) ||
        getTotalCount() > 0)
    button.classList.toggle('is-matched', hasMatched)
    if (!config.enabled) {
      button.title = '第三方弹幕（未开启）'
    } else if (hasMatched && matchedAnime()) {
      button.title = `第三方弹幕（已匹配：${anime!.name} · ${episode!.name}）`
    } else if (hasMatched) {
      button.title = '第三方弹幕（已加载 URL 弹幕）'
    } else if (autoMatchSkipped) {
      button.title = '第三方弹幕（未自动匹配，点击可立即匹配或加入名单）'
    } else {
      button.title = '第三方弹幕'
    }
  }

  function renderStatus() {
    const stats = getStats()
    pageReloadBtn.hidden = true
    matchNowBtn.hidden = true
    addWhitelistNowBtn.hidden = true
    updateMatchedIcon()
    renderStatusBody(stats)
    statusActions.hidden =
      matchNowBtn.hidden && addWhitelistNowBtn.hidden && pageReloadBtn.hidden
  }

  function renderStatusBody(stats: ReturnType<typeof getStats>) {

    if (!config.enabled) {
      statusMain.textContent = '未开启'
      statusSub.textContent = '打开开关后才会向播放器注入弹幕'
      debugBox.textContent = ''
      return
    }
    // 「手动加了 URL 来源、但当前分段可能已被播放器取走」的提示。
    //
    // 两个边界：
    // 1. 匹配成功时主文案必须还是「番名 · 集名」，不能因为加了个来源就把
    //    身份信息挤掉，所以只在未匹配成功时用 urlSourceNotice 当主文案；
    // 2. urlSourceNeedsRefresh 是添加那一刻的快照，之后播放器若重新取过
    //    分段并成功注入（segments 涨了），这段已经用上新来源，提示必须退场
    //    ——否则它会整页常驻，一直让人以为需要刷新。
    const urlSourceStale = stats.segments <= urlSourceNoticeSegments
    if (urlSourceNotice && urlSourceNeedsRefresh && urlSourceStale) {
      const total = availableTotal()
      if (matchedAnime()) {
        statusMain.textContent = `${anime!.name} · ${episode!.name}`
        statusSub.textContent = total
          ? `${urlSourceNotice}，当前分段可能已缓存，刷新后生效\n弹幕已就绪：共 ${total} 条`
          : `${urlSourceNotice}，当前分段可能已缓存，刷新后生效`
      } else {
        statusMain.textContent = urlSourceNotice
        statusSub.textContent = total
          ? `共 ${total} 条，当前分段可能已缓存，刷新后生效`
          : '当前分段可能已缓存，刷新后生效'
      }
      pageReloadBtn.hidden = false
      debugBox.textContent = debugLine(stats)
      return
    }
    if (urlFallbackCount > 0 && notice) {
      statusMain.textContent = notice
      const total = availableTotal()
      if (urlFallbackNeedsRefresh) {
        statusSub.textContent = total
          ? `共 ${total} 条，当前分段可能已缓存，刷新后生效`
          : '当前分段可能已缓存，刷新后生效'
        pageReloadBtn.hidden = false
      } else {
        // 与普通情况统一句式：即便当前段命中 0 条也照实写「已注入 0 条」，
        // 比「后续分段会自动生效」更明确——用户能看出数据是有的，
        // 只是这一段没赶上，而不是「哪儿出了错」。
        statusSub.textContent = `共 ${total} 条，当前分段已注入 ${stats.injected} 条`
        pageReloadBtn.hidden = true
      }
      debugBox.textContent = debugLine(stats)
      return
    }
    if (busy && notice) {
      statusMain.textContent = notice
      statusSub.textContent = ''
      return
    }
    // 没匹配上番剧、但 URL 来源已经有弹幕：这时的状态行只能靠 URL 来源说明
    // 情况。之前所有分支都以 `notice` / `anime && episode` 为准，未匹配场景
    // 直接落到最后的「等待匹配」，用户明明加载了 URL 弹幕却看不到任何反馈。
    if (!busy && !matchedAnime() && getTotalCount() > 0) {
      const total = getTotalCount()
      // 加来源那一刻的快照：segments 没涨过就说明当前段还没吃进新来源
      const urlSourceStale = stats.segments <= urlSourceNoticeSegments
      const stale = urlSourceNeedsRefresh && urlSourceStale
      if (anime) {
        // 番名对上了、集数没选/没得选：身份信息优先，把 URL 条数放副标题
        statusMain.textContent = `${anime.name} · 未选集`
        if (stale) {
          statusSub.textContent = `URL来源已加载 ${total} 条，当前分段可能已缓存，刷新后生效`
          pageReloadBtn.hidden = false
        } else {
          statusSub.textContent = `请手动选择集数（URL来源已就绪 ${total} 条）`
        }
      } else {
        statusMain.textContent = `URL来源已加载 ${total} 条弹幕`
        if (stale) {
          statusSub.textContent = '当前分段可能已缓存，刷新后生效'
          pageReloadBtn.hidden = false
        } else if (stats.requests === 0) {
          statusSub.textContent = '等待播放器请求弹幕…'
        } else {
          statusSub.textContent = `共 ${total} 条，当前分段已注入 ${stats.injected} 条`
        }
      }
      debugBox.textContent = debugLine(stats)
      return
    }
    if (autoMatchSkipped && !busy && !matchedAnime() && !notice) {
      statusMain.textContent = '未自动匹配'
      statusSub.textContent = '非番剧页且 UP 主不在名单中，已直接放行原生弹幕'
      matchNowBtn.hidden = false
      addWhitelistNowBtn.hidden = false
      debugBox.textContent = debugLine(stats)
      return
    }
    if (notice) {
      statusMain.textContent = notice
      // 候选关键词最多有 12 个，全铺在状态行里会糊成一片，只露前几个
      const shown = tried.slice(0, 5)
      const more = tried.length > shown.length ? ` …（共 ${tried.length} 个）` : ''
      statusSub.textContent = shown.length
        ? `试过：${shown.join(' / ')}${more}`
        : ''
      debugBox.textContent = debugLine(stats)
      return
    }
    if (anime && episode) {
      statusMain.textContent = `${anime.name} · ${episode.name}`
      // 平时只给人看得懂的一句话，技术细节收进「详情」
      const extra = [
        stats.filtered ? `过滤 ${stats.filtered}` : '',
        stats.merged ? `合并 ${stats.merged}` : '',
      ]
        .filter(Boolean)
        .join(' · ')
      const staleSeg = isStaleSegment()
      if (emptyEpisodeHint) {
        // 匹配成功但这一集弹弹play 没有弹幕：主标题已经是「番名 · 集名」，
        // 这里补一句原因，并带上 URL 来源（若有）的条数，让用户知道
        // 第三方弹幕其实拿到了，只是不来自弹弹play。
        //
        // 但若同时还是 stale（画面上那几段是按**上一集**的候选合并进去的），
        // 就**不能**只说「该集没有弹幕」：那既盖住了「旧弹幕还在放」的事实，
        // 又把唯一的出口藏了。两句必须同屏，且刷新按钮必须亮 —— 这是硬约定。
        const urlTotal = getTotalCount()
        const reason = urlTotal
          ? `${emptyEpisodeHint}，已使用 URL 来源的 ${urlTotal} 条`
          : emptyEpisodeHint
        if (staleSeg) {
          statusSub.textContent = `${reason}\n画面上仍是切换前那一集的弹幕，刷新后生效`
          pageReloadBtn.hidden = false
        } else {
          statusSub.textContent = reason
          pageReloadBtn.hidden = true
        }
      } else if (staleSeg) {
        // 重选集数：已注入的分段是按旧候选合并进播放器的（候选代数已前进、
        // 注入还没追平），新候选只对之后的分段生效——明说刷新生效，
        // 别让用户以为重选没成功。必须排在「已注入 N 条」前面：
        // 旧集数的注入计数还在 stats 里，不抢先判断的话状态行会一直
        // 显示旧数据，看起来像重选没生效（toast 却说了切换集数，自相矛盾）。
        statusSub.textContent = withTotal('本段为切换集数前的弹幕，刷新后生效')
        pageReloadBtn.hidden = false
      } else if (reloadHint) {
        // reloadDanmaku 已确认播放器没有重发当前分段。这个结果优先于
        // requests===0 的兜底提示，否则播放中重新匹配后会一直显示「等待
        // 播放器请求弹幕」，用户看不出弹幕其实已经准备好了。
        statusSub.textContent = withTotal(reloadHint)
        pageReloadBtn.hidden = false
      } else if (stats.injected > 0) {
        const total = availableTotal()
        statusSub.textContent = total
          ? `共 ${total} 条，当前分段已注入 ${stats.injected} 条${
              extra ? `（${extra}）` : ''
            }`
          : `已注入 ${stats.injected} 条（${stats.segments} 段）${
              extra ? `（${extra}）` : ''
            }`
      } else if (
        stats.requests > 0 &&
        stats.segments === 0 &&
        stats.missed > 0
      ) {
        // 有几段请求是在我们手上还没有候选弹幕的时候到的（匹配还没跑完，
        // 或者这一段在开关打开前就被取走了），播放器把它们缓存在内存里
        // 不会重发，只能刷新页面。
        //
        // 这个判断必须排在 filtered 之前、也不能依赖 reads。之前这里用的是
        // `armed === 0`，但开关是持久化的——刷新页面后一开始就是开的，
        // 所有请求都算 armed，条件永远不成立，于是滑到最后那个「已接管请求」
        // 的兜底分支上。
        //
        // 弹幕本身是拿到了的（状态行主文案就是番名·集名），所以把整集的
        // 第三方弹幕总数也带上一句：用户不会误以为「一条弹幕都没找到」。
        // 总数 = 弹弹play 已加载的集数弹幕 + 各 URL 来源的全部条目，
        // 与成功时的 announceMatch 口径一致。
        const total = (getComments()?.length ?? 0) + getTotalCount()
        statusSub.textContent = total
          ? `本段已缓存，刷新生效\n弹幕已就绪：共 ${total} 条`
          : '本段已缓存，刷新生效'
        pageReloadBtn.hidden = false
      } else if (stats.filtered > 0 || stats.droppedNative > 0) {
        const total = availableTotal()
        const zeroExtra = [
          stats.filtered ? `过滤 ${stats.filtered}` : '',
          stats.merged ? `合并 ${stats.merged}` : '',
          stats.droppedNative ? `密度裁剪 ${stats.droppedNative}` : '',
        ]
          .filter(Boolean)
          .join(' · ')
        statusSub.textContent = total
          ? `共 ${total} 条，当前分段已注入 0 条${zeroExtra ? `（${zeroExtra}）` : ''}`
          : `当前分段没有可注入的弹幕，过滤器已作用在原生弹幕上（${zeroExtra}）`
      } else if (stats.requests === 0) {
        statusSub.textContent = '等待播放器请求弹幕…'
      } else if (stats.reads === 0) {
        statusSub.textContent = withTotal('已拦截请求，但还没有接管到响应')
      } else {
        // 与「已注入 N 条」保持同一句式：有总数就照实写「已注入 0 条」。
        // 「当前分段没有可注入的弹幕」听起来像出错，实际只是这一段没命中。
        const total = availableTotal()
        statusSub.textContent = total
          ? `共 ${total} 条，当前分段已注入 0 条`
          : '已接管请求，当前分段已注入 0 条'
      }
      debugBox.textContent = debugLine(stats)
      return
    }
    if (anime) {
      statusMain.textContent = anime.name
      statusSub.textContent = '请手动选择集数'
      return
    }
    statusMain.textContent = '等待匹配'
    statusSub.textContent = ''
  }

  function renderCandidates() {
    candidates.textContent = ''
    if (!candidateList.length) {
      candidates.hidden = true
      // 说明文字跟着列表一起藏：没有候选时那句「请选择」没有意义
      candidatesTip.hidden = true
      return
    }
    candidates.hidden = false
    candidatesTip.hidden = false
    // 说明文字放在滚动列表外面：它不该占列表的 200px 高度（8 条候选时
    // 里面的可视行数会因此少一行），也不用跟着滚。
    candidatesTip.textContent = anime
      ? '换一部：'
      : '找到多部可能匹配的番剧，请选择：'
    for (const item of candidateList) {
      const row = el('button', `${ROOT_CLASS}__item`, item.name)
      row.title = item.name
      row.classList.toggle('is-active', !!anime && anime.id === item.id)
      row.addEventListener('click', () => void pickAnime(item))
      candidates.append(row)
    }
  }

  function renderEpisodes() {
    episodeSelect.textContent = ''
    if (anime && episodeOptions.length) {
      episodeSelect.hidden = false
      const placeholder = el('option') as HTMLOptionElement
      placeholder.value = ''
      placeholder.textContent = '选择集数…'
      episodeSelect.append(placeholder)
      for (const ep of episodeOptions) {
        const opt = el('option') as HTMLOptionElement
        opt.value = String(ep.id)
        opt.textContent = ep.name
        opt.selected = !!episode && episode.id === ep.id
        episodeSelect.append(opt)
      }
      // 已经选过的集数要能在下拉里看到，否则用户以为改不了
      episodeSelect.value = episode ? String(episode.id) : ''
      return
    }
    episodeSelect.hidden = true
  }

  episodeSelect.addEventListener('change', () => {
    const id = episodeSelect.value
    if (!id) return
    const ep = episodeOptions.find((o) => String(o.id) === id)
    if (ep) void pickEpisode(ep)
  })

  function renderUrls() {
    const entries = getEntries()
    // 折叠时也要看得出有几条来源：徽标和「强制匹配UP主名单」同款
    urlCount.textContent = entries.length ? String(entries.length) : ''
    urlCount.hidden = !entries.length
    urlList.textContent = ''
    if (!entries.length) {
      urlList.append(el('div', `${ROOT_CLASS}__tip`, '还没有 URL 来源（最多 3 条）'))
      return
    }
    for (const entry of entries) urlList.append(renderUrlEntry(entry))
  }

  function renderUrlEntry(entry: UrlSourceEntry) {
    const box = el('div', `${ROOT_CLASS}__url`)

    const head = el('div', `${ROOT_CLASS}__url-head`)
    const name = el(
      'span',
      `${ROOT_CLASS}__url-name`,
      `${entry.sourceLabel} · ${entry.seriesTitle || '未命名'}`
    )
    name.title = `${entry.url}\n${entry.seriesTitle}`
    const remove = el('button', `${ROOT_CLASS}__icon`, '×')
    remove.title = '移除这条来源'
    remove.addEventListener('click', (e) => {
      e.stopPropagation()
      removeSource(entry.key)
      // 删光最后一条来源：之前「URL 弹幕接管了这一集 / 共 N 条」的结论必须
      // 一起撤销，否则状态行会停在一条不存在的来源上。
      if (getTotalCount() === 0) clearUrlNotices()
      // subscribe 会跑到 applyUrlFallback()，但它返回 false 时不会重画整块
      // 面板（比如删掉最后一条来源 → total 归零 → 只复位标志）。这里补一次
      // 渲染，让「共 N 条 / 可能已缓存」的结论立刻跟着来源一起消失。
      render()
    })
    head.append(name, remove)

    const epLine = el('div', `${ROOT_CLASS}__url-ep`)
    epLine.textContent =
      entry.episode.title + (entry.items.length ? ` · ${entry.items.length} 条` : '')

    const offsetRow = el('div', `${ROOT_CLASS}__url-offset`)
    offsetRow.append(el('span', undefined, '偏移'))
    const offsetInput = el('input', `${ROOT_CLASS}__offset`) as HTMLInputElement
    offsetInput.type = 'number'
    offsetInput.step = '0.5'
    offsetInput.value = formatOffset(entry.offsetMs)
    offsetInput.addEventListener('change', () => {
      const sec = Number(offsetInput.value)
      setOffset(entry.key, Number.isFinite(sec) ? sec : 0)
    })
    offsetRow.append(offsetInput, el('span', undefined, '秒'))

    const progress = el(
      'div',
      `${ROOT_CLASS}__url-progress`,
      entry.error
        ? `失败：${entry.error}`
        : entry.progress || (entry.loading ? '拉取中…' : '')
    )
    if (entry.error) progress.classList.add('is-error')

    box.append(head, epLine, offsetRow, progress)
    return box
  }

  // ── 匹配动作 ────────────────────────────────────────────

  /**
   * 换集后给播放器 800ms 自己重发弹幕请求（它换 cid 时本来就会重拉），
   * 看到了就清掉缓存提示。不再主动触发任何 seek/重载——那些方案都会
   * 把播放位置挪走，用户明确要求删干净。
   */
  function reloadDanmaku(showCachedHint = false) {
    if (reloading) return
    // 先记下这次匹配前播放器是否已经取过弹幕。匹配完成后播放器可能
    // 不会重发同一分段；这种情况应该明确告诉用户「本段已缓存」，而不是
    // 让状态栏落到「等待播放器请求」的兜底分支。
    const before = getStats()
    const hadCachedRequest =
      showCachedHint &&
      before.requests > 0 &&
      before.missed > 0
    reloading = true
    // 等待探测期间沿用现有状态；只有确认播放器没有重发时才切换到
    // 「本段已缓存」，避免短暂显示一个无法说明结果的中间态。
    reloadHint = ''
    render()

    void forceReloadDanmaku().then((method) => {
      reloading = false
      if (method) {
        reloadHint = ''
      } else if (hadCachedRequest && !isStaleSegment()) {
        reloadHint = '本段已缓存，刷新生效'
        showReloadToast('当前分段已缓存，刷新页面后生效')
      } else {
        reloadHint = ''
      }
      if (method) {
        console.info('[danmaku-enhance]', method, '弹幕已重新加载')
      }
      render()
    })
  }

  /**
   * 弹弹play明确返回空集时，URL来源可以作为本集的弹幕结果。
   *
   * URL来源的加载是异步的，可能早于或晚于 pickEpisode() 得到空结果，
   * 所以这个函数既在两条路径上调用，也按总条数去重。白名单视频原本会
   * 因为「该集没有弹幕」保持暂停；URL源有数据后应按匹配成功处理，放行
   * 已扣留的响应、恢复播放，并让当前分段重新探测。
   */
  /**
   * URL 兜底这条路这次会不会真的接管。
   *
   * 只在「弹弹play 明确返回空集」时接管（comments 是空数组）；如果弹弹play
   * 本身有弹幕，URL 弹幕是并进去的，不需要兜底。判定抽出来是为了让
   * `onAddUrl` 能提前知道「兜底会不会替我弹条数 toast」，避免两条重复。
   */
  function canUrlFallback() {
    if (detached || !config.enabled) return false
    const comments = getComments()
    const total = getTotalCount()
    return !!comments && comments.length === 0 && total > 0
  }

  function applyUrlFallback(): boolean {
    if (detached || !config.enabled) return false
    const comments = getComments()
    const total = getTotalCount()
    if (total <= 0) {
      // 来源被删光了：之前「URL 弹幕接管了这一集」的结论必须撤销，否则状态行
      // 会停在「共 N 条 + 可能已缓存」上，一条 URL 弹幕都没有还在劝人刷新。
      // 这里只复位状态，**不**动 hold、不触发重载 —— 删来源不该顺带改变播放
      // 或白名单的扣留。
      if (urlFallbackCount > 0) {
        urlFallbackCount = 0
        urlFallbackNeedsRefresh = false
        if (notice && matchedAnime()) notice = ''
        if (matchedAnime() && (comments?.length ?? 0) === 0) {
          emptyEpisodeHint = '该集没有弹幕'
        }
      }
      // 来源真的被删光了：连「加来源那刻」的快照一起复位，否则
      // renderStatus 里 `segments <= urlSourceNoticeSegments` 还会拿旧快照
      // 判出 stale，界面继续劝人刷新。
      if (getTotalCount() === 0) clearUrlNotices()
      return false
    }
    if (!comments || comments.length > 0) return false
    if (total === urlFallbackCount) return true
    // 来源变少（用户删了一条）但没删光：结论仍成立，只是条数变小。只更新计数，
    // 不再走一遍接管流程 —— 否则会重新 releaseHold 并再弹一条「URL来源已加载」，
    // 看上去像刚加过来源。
    if (total < urlFallbackCount) {
      urlFallbackCount = total
      return true
    }
    urlFallbackCount = total
    // 只有真的存在「播放器手里那段缺弹幕」时才提示刷新，见 segmentNeedsRefresh()。
    // 注意：必须在下面 releaseHold() **之前**取值，否则被扣住的请求放行后会
    // 立刻注入，segments 变成非 0，就分不清是虚警还是真缓存了。
    const statsForJudge = getStats()
    urlFallbackNeedsRefresh = segmentNeedsRefresh()
    traceEvent(
      `applyUrlFallback total=${total} segments=${statsForJudge.segments}` +
        ` missed=${statsForJudge.missed} held=${statsForJudge.held}` +
        ` → 需刷新=${urlFallbackNeedsRefresh}`
    )
    busy = false
    matchSettled = true
    // URL 兜底有两种来源，可以靠 `anime/episode` 区分：
    // - 匹配成功但那部番的这一集没有弹幕（`pickEpisode` 走到「该集没有弹幕」）：
    //   此时 anime/episode 都已确定，主文案应当与普通情况一致，用番名·集名，
    //   让用户知道匹配是成功的，只是这集弹弹play 没有数据。
    // - 匹配失败（压根没匹配上番剧/集数）：anime/episode 为空，主文案只能
    //   告诉用户「URL 来源加载了多少条」。
    // 两种情况的副文案都对齐普通情况：共 N 条，当前分段已注入 M 条。
    notice = matchedAnime()
      ? `${anime!.name} · ${episode!.name}`
      : `URL来源已加载 ${total} 条弹幕`
    // URL 来源已接管这一集：不再需要「该集没有弹幕」的说明，
    // 副标题交给 urlFallbackCount 那个分支写「共 N 条，当前分段已注入 M 条」。
    emptyEpisodeHint = ''
    // 白名单页面不走 `pickEpisode`，`giveUpHold()` 那边也刻意不放行：只要匹配
    // 没成，扣留就继续，让用户自己挑番剧/集数。URL 来源拿到弹幕不代表匹配完成，
    // 这里若顺手 releaseHold()，等于替白名单破例放行——用户报过「加了 URL 来源
    // 视频就自己播了」。所以只有「匹配成功、只是这集弹弹play 没弹幕」才接管扣留。
    const keepHolding = forced && !matchedAnime()
    if (!keepHolding) {
      releaseHold()
      clearToast('hold')
      clearToast('hold-tip')
    }
    // 匹配成功却没有弹弹play 弹幕时，「已加载 N 条」这条 toast 仍然有用：
    // 状态行此刻显示的是番名，条数信息不能丢。
    showToast(`URL来源已加载 ${total} 条弹幕`, { key: 'count', duration: 4000 })
    if (!keepHolding) {
      resumeIfWePaused()
      reloadDanmaku(announcedMatch !== null || getStats().missed > 0)
    }
    return true
  }

  /** 是否已经确定「哪部番的哪一集」（匹配成功，只是可能没弹幕） */
  function matchedAnime() {
    return !!(anime && episode)
  }

  async function ensureMatch() {
    if (!config.enabled) return
    autoMatchSkipped = false
    // 先登记「马上要匹配」，再去干那些耗时的事（读页面信息、恢复 URL 源、一次网络往返）。
    // 播放器的首段请求几乎总是落在这段空档里，没这个预登记它就只能被告知
    // 「没有匹配」而放行——首段于是永久丢掉，到第二段才开始有第三方弹幕。
    setExpecting(true)
    busy = true
    resetMatch('匹配中…')
    const seq = matchSeq
    render()

    const task = (async () => {
      try {
        // URL 来源恢复与弹弹play匹配并行进行；两者在 pickEpisode() 汇合，
        // 这样总耗时取较慢的一路，而不是两路相加。
        const keyword = cleanTitle(currentInfo.seriesName)
        if (!keyword) throw new MatchError('未识别到当前视频的标题')

        // 用户手动确认过的映射优先于重新搜索。搜索接口最多返回 25 条，
        // 旧标题还可能因为清洗差异直接搜不到；这两种情况都不该让已确认
        // 的番剧记忆失效。
        const remembered = rememberedAnimeFor(currentInfo.seriesName)
        if (remembered) {
          tried = []
          await pickAnime(remembered, { silent: true })
          return
        }

        // 走 6 候选关键词流程：命中即停，比整串搜索更容易命中
        const found = await findAnime(keyword, (msg) => {
          if (!isCurrentMatch(seq)) return
          notice = msg
          if (opened) renderStatus()
        })
        if (!isCurrentMatch(seq)) return
        tried = found.tried

        // 优先用记住的映射与精确同名，其次单条候选
        const picked = autoPick(found.animes)
        if (picked) {
          await pickAnime(picked, { silent: true })
          return
        }
        candidateList = found.animes.slice(0, 8)
        busy = false
        // 唯一命中但相似度低（别名收录的番剧）：不自动选中，把决定权交给
        // 用户，但确认动作直接放在左下角 toast 上，不用打开面板。
        // 只有一条候选时面板列表就没必要再铺一遍。
        if (found.needsConfirm && candidateList.length === 1) {
          const item = candidateList[0]
          notice = `找到唯一匹配「${item.name}」，请确认`
          matchSettled = true
          render()
          showToast(`找到唯一匹配「${item.name}」，请确认是否正确`, {
            key: 'hold',
            duration: 8000,
            action: {
              label: '确认',
              onClick: () => {
                if (detached) return
                clearToast('hold')
                void pickAnime(item, { silent: true })
              },
            },
          })
          return
        }
        // 有候选但要人来选：这一轮匹配到头了。把 settled 置上，白名单的
        // 暂停监视（tickPause）就不再抢话筒——之前这里弹完「请手动选择番剧名」，
        // 200ms 后 tickPause 又用「正在匹配番剧」把这条 toast 顶掉，等它
        // 8 秒超时消失，屏幕上就什么都不剩了（用户报的「没匹配成功没有 toast」）。
        // 扣留不放开：选完集数才由 pickEpisode 放行。
        matchSettled = true
        notice = '请手动选择番剧名'
        render()
        if (forced) {
          lastHoldReason = '请手动选择番剧名'
          showToast(lastHoldReason, { key: 'hold', duration: 8000 })
        }
      } catch (error) {
        if (!isCurrentMatch(seq)) return
        busy = false
        notice =
          error instanceof MatchError
            ? error.message
            : `匹配失败：${errorMessage(error)}`
        if (error instanceof MatchError) {
          tried = error.context.tried
          candidateList = error.context.animes.slice(0, 8)
          matchTip.textContent =
            '搜索结果由弹弹play返回，未搜到可尝试更换关键词。'
        }
        // 这一轮匹配彻底失败：白名单的暂停监视收手，否则用户会一直瞪着
        // 暂停画面等一个永远不会来的结果。白名单页面还要说清楚为什么
        // 没自动播起来——否则画面停着、一句话都没有，看不出是脚本干的。
        settleForced('未匹配到番剧，请手动选择')
        render()
      }
    })()

    setLoading(task.then(() => undefined, () => undefined))
    await task
    if (isCurrentMatch(seq)) {
      setLoading(null)
      // 匹配收场（成功或失败）。失败也要清掉预登记，否则之后到达的分段请求
      // 会白白等到 LOAD_WAIT_MS 才放行，每段弹幕都晚 8 秒。
      setExpecting(false)
    }
  }

  function autoPick(list: AnimeItem[]) {
    if (!list.length) return undefined

    // 记住的映射优先
    const remembered = rememberedAnime(list, currentInfo.seriesName)
    if (remembered) return remembered

    const target = squash(currentInfo.seriesName).toLowerCase()
    const exact = list.find((o) => squash(o.name).toLowerCase() === target)
    if (exact) return exact

    // 剩下的交给 chooseAnime，包括「页面写第五季、库里只有第四季
    // 时不要自动选」这条 —— 面板这里别自己再实现一遍兜底逻辑。
    return chooseAnime(list, currentInfo)
  }

  async function pickAnime(item: AnimeItem, opts: { silent?: boolean } = {}) {
    const seq = matchSeq
    autoMatchSkipped = false
    busy = true
    notice = '读取集数…'
    anime = item
    candidateList = []
    episode = undefined
    // 上一轮的 URL 来源结论只对上一轮成立
    clearUrlNotices()
    render()

    try {
      const list = await episodeList(item.id)
      if (!isCurrentMatch(seq)) return
      if (!list.length) {
        busy = false
        notice = '该番剧没有可用集数'
        anime = undefined
        settleForced('该番剧没有可用集数')
        // 这一轮不会再自动选集了，别让 waitForLoading 继续挂着等
        setExpecting(false)
        render()
        return
      }
      episodeOptions = list
      const guess = chooseEpisode(list, currentInfo)
      if (guess) {
        await pickEpisode(guess, opts)
        return
      }
      busy = false
      notice = ''
      // 番名对上了、集数没对上：这就到终点了，等用户自己选。
      // 白名单页面靠这个标记把提示从「正在匹配集数」改成「请手动选择集数」，
      // 否则用户看到的是永远在转圈的一句话。
      matchSettled = true
      // 等到用户选集才需要再扣住，这里还挂着会让分段请求白等 8 秒
      setExpecting(false)
      render()
      if (forced) {
        // 保持暂停：白名单的约定是没对上集数就先别播，让用户自己挑一集
        settleForced(`已匹配「${item.name}」，请手动选择集数`)
      }
    } catch (error) {
      if (!isCurrentMatch(seq)) return
      busy = false
      notice = `读取集数失败：${errorMessage(error)}`
      anime = undefined
      settleForced(`读取集数失败：${errorMessage(error)}`)
      setExpecting(false)
      render()
    }
  }

  async function pickEpisode(ep: EpisodeItem, opts: { silent?: boolean } = {}) {
    const current = anime
    if (!current) return
    const seq = matchSeq
    busy = true
    notice = `加载「${ep.name}」弹幕…`
    // 先把选集结果记下来：下拉框要立刻显示这一集，用户才看得出自动选了哪集、
    // 也才改得回去。之前这行在「没有弹幕」的 return 之后，于是那一集永远显示
    // 成「选择集数…」，看起来像没选。
    episode = ep
    // 上一轮的 URL 来源结论只对上一轮成立
    clearUrlNotices()
    render()

    try {
      const comments = await commentsOf(ep.id)
      // 用户在这期间换了视频/换了集：这批弹幕属于上一页，丢掉
      if (!isCurrentMatch(seq)) return
      if (!comments.length) {
        // 即使弹弹play先返回空集，也要等 URL 来源恢复完成后再判断是否
        // 能用 URL 弹幕接管，不能提前把这一集定成「没有弹幕」。
        await urlRestorePromise
        if (!isCurrentMatch(seq)) return
        busy = false
        // 番剧和集数都匹配成功了，主标题要保留「番名 · 集名」。
        // 进入这个函数时 notice 被设成「加载「第N话」弹幕…」，那只是
        // 进度提示；这里必须清掉，否则它会一直霸占主标题（notice 的
        // 渲染优先级高于 anime/episode 分支），用户看到的就是
        // 「加载…」而不是匹配结果。
        notice = ''
        // 「没有弹幕」是这一集的情况，写在副标题里。
        emptyEpisodeHint = '该集没有弹幕'
        setComments([])
        // URL 来源可能已经先加载完成；有数据就把它当作本集的弹幕结果，
        // 否则才保留「该集没有弹幕」的白名单暂停结论。
        if (!applyUrlFallback()) settleForced('该集没有弹幕')
        // URL 来源恢复已经结算（上面 await 过），这一轮不会再自动选集，
        // 别让 waitForLoading 继续挂着等。
        setExpecting(false)
        render()
        return
      }
      // 保留 episodeOptions：用户选错了要能再改回来
      // 弹弹play和 URL 来源并行请求；在写入候选集、释放扣留前等待两路汇合，
      // 防止 Hook 看到 comments 后先用一份还没有 URL 弹幕的候选集处理首段。
      await urlRestorePromise
      if (!isCurrentMatch(seq)) return
      notice = ''
      // 这一集有弹弹play 弹幕：清掉上一集可能留下的「该集没有弹幕」
      emptyEpisodeHint = ''
      busy = false
      setComments(comments)
      // 候选已就位，分段请求可以正常合成了
      setExpecting(false)
      // 候选换了一版（重选集数/换番剧都会走 setComments）：已注入的分段
      // 还停留在旧候选代数上，isStaleSegment() 就能判定。此时不能报
      // 「加载成功」误导用户，要明说「当前段还是旧的，刷新生效」，
      // 并把状态行右上角的刷新按钮亮出来。
      const staleSeg = isStaleSegment()
      // 首次匹配成功后也会探测播放器是否自然重发请求，但这不代表
      // 当前段一定是缓存。只有切换/重新匹配已有结果，或明确错过首段时，
      // 探测失败才应该显示「本段已缓存，刷新生效」。
      const rematching = announcedMatch !== null || staleSeg || getStats().missed > 0
      releaseHold()
      rememberMatch(currentInfo, current, ep)
      render()
      if (staleSeg) {
        // 重选成功但已注入的分段还按旧集数合并：整集的新数据其实已经就绪，
        // 状态行会显示总数，刷新页面后全部按新集数生效。
        clearToast('hold')
        showToast(`已切换到「${current.name}」${ep.name}`, {
          key: 'title',
          duration: 4000,
        })
        showReloadToast('已注入的分段仍是原集数，刷新页面后生效', 'hold')
      } else {
        // 匹配成功：左下角弹番剧名 + 条数，不用开面板也知道选对了哪部、有多少条。
        // 条数把已挂上的 URL 来源也算进去，那才是「整集一共有多少条三方弹幕」。
        announceMatch(current.name, ep.name, comments.length + getTotalCount())
        // 白名单页面是我们按住的，现在弹幕有了，替他把播放恢复上
        resumeIfWePaused()
      }
      // 弹幕就绪：让播放器把当前分段重新取一遍，否则已缓存的分段不会经过 hook
      reloadDanmaku(rematching)
    } catch (error) {
      if (!isCurrentMatch(seq)) return
      busy = false
      notice = `加载弹幕失败：${errorMessage(error)}`
      render()
    }
  }

  async function doSearch() {
    const keyword = searchInput.value.trim()
    if (keyword.length < 2) {
      notice = '关键词至少 2 个字'
      render()
      return
    }
    // 手动搜索也算一次新的匹配：先把序号推进，让在途的自动匹配作废，
    // 否则它晚一步回来会把用户刚搜出来的候选列表盖掉。
    matchSeq++
    const seq = matchSeq
    autoMatchSkipped = false
    busy = true
    notice = '搜索中…'
    candidateList = []
    anime = undefined
    episode = undefined
    episodeOptions = []
    // 手搜是一次新的匹配：上一轮的 URL 来源结论作废。
    //
    // 这里**不**登记 `setExpecting(true)`：手搜只是把候选列表摆出来，用户
    // 还要自己点一部番、再点一集，之后才有弹幕可注入。登记了却没人注销，
    // 每一段请求都要白等满 LOAD_WAIT_MS（8 秒）才放行——播放器整个卡住。
    // 真正需要「等一下」的时刻是 pickEpisode，那里有对应的 setComments。
    clearUrlNotices()
    setExpecting(false)
    setComments(null)
    render()

    try {
      const found = await manualSearch(keyword)
      if (!isCurrentMatch(seq)) return
      busy = false
      if (!found.length) {
        setExpecting(false)
        notice = '未找到匹配番剧'
        matchTip.textContent =
          '搜索结果由弹弹play返回，未搜到可尝试更换关键词。'
        render()
        return
      }
      tried = [keyword]
      notice = ''
      candidateList = found.slice(0, 8)
      matchTip.textContent = `「${keyword}」共 ${found.length} 条`
      // 候选列表已经摆出来了，到此这一步就结束了：用户还没选集，没有可注入
      // 的候选。**不能**在这里重新 setExpecting(true)**：它没有对应的注销点，
      // 用户不点候选时每个分段请求都要白等满 LOAD_WAIT_MS（8 秒）。
      setExpecting(false)
      render()
    } catch (error) {
      if (!isCurrentMatch(seq)) return
      busy = false
      setExpecting(false)
      notice = `搜索失败：${errorMessage(error)}`
      render()
    }
  }

  searchBtn.addEventListener('click', () => void doSearch())
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void doSearch()
  })

  // ── URL 来源 ────────────────────────────────────────────
  let adding = false

  async function onAddUrl() {
    const url = urlInput.value.trim()
    if (!url || adding) return
    adding = true
    urlAddBtn.textContent = '…'
    urlError = ''
    try {
      const entry = await addSource(url)
      autoMatchSkipped = false
      urlInput.value = ''
      if (!config.enabled) {
        // 开关关着的时候注入根本不会发生，弹「已加载 N 条」只会让人以为
        // 弹幕已经生效。只在输入框下面说明一句，不弹 Toast。
        urlError = '已添加，打开「启用注入」开关后生效'
        urlErrorIsError = false
        return
      }
      if (entry.items.length > 0) {
        // 多条 URL 来源并存时，这里必须用**汇总**条数：之前用的是本条
        // entry.items.length，而状态行/副标题用的是总数，两边对不上。
        const total = getTotalCount()
        urlSourceNotice = `URL来源已加载 ${total} 条弹幕`
        urlSourceNeedsRefresh = segmentNeedsRefresh()
        // 记下此刻已注入的分段数：之后播放器若重取并吃进新来源，
        // 这个快照能让状态行的「需刷新」及时退场。
        urlSourceNoticeSegments = getStats().segments
        // 兜底分支会弹一次；它能接管时这里就不弹，避免两条一样的
        if (!canUrlFallback()) {
          if (urlSourceNeedsRefresh) {
            // 播放器手里已经有一段按旧数据合成的弹幕，光弹条数不足以让人
            // 知道「得刷新才生效」，这里给带刷新按钮的提示（与面板同口径）。
            showReloadToast('URL来源已加载，当前分段可能已缓存，刷新后生效')
          } else {
            showToast(urlSourceNotice, { key: 'url-source-count', duration: 4000 })
          }
        }
      }
      applyUrlFallback()
    } catch (error) {
      urlError = `添加失败：${errorMessage(error)}`
      urlErrorIsError = true
    } finally {
      adding = false
      urlAddBtn.textContent = '添加'
      render()
    }
  }

  function isSupportedSourceUrl(raw: string): boolean {
    try {
      return Boolean(findSource(new URL(raw)))
    } catch {
      return false
    }
  }

  async function onPasteUrl() {
    urlError = ''
    let autoAdd = false
    try {
      if (!navigator.clipboard?.readText) throw new Error('clipboard-unavailable')
      const text = (await navigator.clipboard.readText()).trim()
      if (!text) {
        urlError = '剪贴板为空'
        urlErrorIsError = false
        return
      }
      urlInput.value = text
      if (isSupportedSourceUrl(text)) {
        autoAdd = true
      } else {
        urlInput.focus()
      }
    } catch {
      urlError = '浏览器未授予剪贴板权限，请使用 Ctrl+V'
      urlErrorIsError = true
    } finally {
      render()
    }
    if (autoAdd) await onAddUrl()
  }

  urlAddBtn.addEventListener('click', () => void onAddUrl())
  urlPasteBtn.addEventListener('click', () => void onPasteUrl())
  urlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void onAddUrl()
  })

  const unsubscribe = subscribe(() => {
    // 加载进度只在面板打开时重绘
    if (opened) renderUrls()
    applyUrlFallback()
    refreshAnnouncedCount()
    renderStatus()
  })

  // Hook 在自动放行/注入后没有任何面板入口可以回调（扣留释放、URL 源就绪
  // 放行都发生在网络回调里），状态行会一直停在「等待…」。这里订阅一次
  // 轻量通知，按新的 stats 重绘状态行。
  const unsubscribeStats = onStatsChange(() => {
    if (detached || !opened) return
    renderStatus()
  })

  /**
   * 匹配成功时在播放器左下角弹两条提示，像第三方站点播放器进场那样：
   * 一条番剧名 + 集名，一条「已加载 N 条第三方弹幕」。
   *
   * 触发点是「匹配成功」而不是「这一分段注入了」——
   * 当前分段命中 0 条不代表整集没有弹幕，按分段算会让人以为没生效。
   * 条数也用整集的总数。
   */
  function announceMatch(name: string, episodeName: string, count: number) {
    if (detached) return
    announcedMatch = { name, episodeName, count }
    const title = [name, episodeName].filter(Boolean).join(' · ')
    if (title) showToast(title, { key: 'title', duration: 4000 })
    if (count > 0) {
      showToast(`匹配成功，已加载 ${count} 条第三方弹幕`, {
        key: 'count',
        duration: 4000,
      })
    }
  }

  /** URL 来源是后台恢复的，晚于弹弹play匹配时补发一次完整总数。 */
  function refreshAnnouncedCount() {
    if (detached || !announcedMatch) return
    const count = availableTotal()
    if (count <= announcedMatch.count) return
    announcedMatch.count = count
  }
  // 播放器切全屏/宽屏会重建控制条，按钮被丢掉就重新挂回去。
  // 面板本身的位置不再跟着 DOM 变动走——那会让它在滚动时乱跳。
  //
  // B 站页面的 DOM 变动极其频繁（弹幕列表、评论、推荐位都在动），
  // 所以这里不能每次变动都跑一遍 querySelector：
  //   1. 按钮还挂在文档里就直接返回，一次 parentElement 判断，零查询；
  //   2. 真的掉了才用 rAF 合并，一帧最多修一次。
  let replaceRaf = 0
  const onBodyMutation = new MutationObserver(() => {
    if (detached || replaceRaf) return
    if (button.isConnected && button.parentElement) return
    replaceRaf = window.requestAnimationFrame(() => {
      replaceRaf = 0
      placeButton()
    })
  })
  onBodyMutation.observe(document.body, { childList: true, subtree: true })

  // ── 初始化 ──────────────────────────────────────────────
  // URL 来源是按页面存的：换视频就不该看到上一个视频的来源
  setPageKey(currentPageKey)
  setEnabled(config.enabled)
  resetUrlSources()
  render()
  // 先把上个视频的扣留状态清掉：新页面的第一段请求不该被上一页的白名单结论拖住，
  // 真正的结论由 syncForced 异步下发。
  setHold(false)
  const initialRestoreKeys = currentRestoreKeys(info, currentVid)
  // 仅在满足自动匹配门槛的页面预登记「马上要匹配」；普通非番剧、非白名单
  // 视频直接放行首段原生弹幕，不做无谓扣留。
  if (config.enabled && shouldAutoMatchNow(initialRestoreKeys)) {
    setExpecting(true)
  } else {
    setExpecting(false)
  }
  // 白名单结论要在第一段弹幕请求到达之前就定下来（hook 靠 setHold 决定扣不扣），
  // 所以这里不 await，和其他初始化并行跑。
  void syncForced()

  void (async () => {
    // 来源可能是在更早一轮用另一种 key 保存的（cid 与 vid key 都保留作
    // fallback），恢复成功后会自动迁移到当前 canonical key。
    const restoreKeys = new Set<string>(initialRestoreKeys)

    // 挂载时先把「这真的属于当前 URL 的那条视频吗」验一遍。
    //
    // runtime 的 run() 在软跳转（点相关推荐）之后可能立刻执行，此时
    // `__INITIAL_STATE__` 还是上一个视频的、DOM 标题也没刷，readPageInfo()
    // 只能退回 readDomInfo() 拿到旧番名。老代码直接拿它去匹配，于是
    // 「换视频仍然显示上一个视频的结果」——而且因为 currentVid 是在挂载时
    // 读的（已经是新 bvid），checkPage 后面也发现不了差异。
    // 这里在开始匹配之前先按 URL 上的 bvid 问一次接口。
    // 即使 source 已经是 video，只要 key 还是 vid:*，也要继续补 cid；
    // 否则标题相同的刷新会跳过校正，导致 URL 来源留在旧 key 下。
    if (currentVid && currentPageKey.startsWith('vid:')) {
      const fresh = await readVideoInfoByBvidAsync(currentVid).catch(() => undefined)
      if (detached) return
      const freshKey = fresh ? pageKeyOf(fresh) : ''
      if (
        fresh &&
        fresh.seriesName &&
        (freshKey !== currentPageKey ||
          fresh.seriesName !== currentInfo.seriesName ||
          fresh.episode !== currentInfo.episode)
      ) {
        console.info('[danmaku-enhance] 挂载时按 bvid 校正标题', {
          bvid: currentVid,
          from: currentInfo.seriesName,
          to: fresh.seriesName,
        })
        restoreKeys.add(currentPageKey)
        const freshVidKey = vidPageKeyOf(fresh, currentVid)
        if (freshVidKey) restoreKeys.add(freshVidKey)
        currentInfo = fresh
        currentPageKey = freshKey
        searchInput.value = cleanTitle(fresh.seriesName)
        setCid(fresh.cid)
        setPageKey(currentPageKey)
        render()
      }
    }
    const keys = [...restoreKeys]
    // 只有当前页确实存过 URL 源时才启动恢复，避免普通视频上触发无谓的 urlRestoring 等待。
    if (hasSavedUrlSources(keys)) void startUrlRestore(keys)
    if (config.enabled) {
      if (shouldAutoMatchNow(keys)) {
        autoMatchSkipped = false
        void ensureMatch()
      } else {
        autoMatchSkipped = true
        setExpecting(false)
        render()
        maybeShowOnboarding()
      }
    }
  })()

  /**
   * 页面换了（换视频、切分P、切集）就整体重置一遍。
   *
   * 触发源（都不靠定时轮询）：
   *   1. `<title>` 的 MutationObserver —— B 站换视频/切分P 一定会改标题；
   *   2. runtime 派发的 `routechange` —— 走 pushState 的那部分跳转；
   *   3. 用户点开面板时再核对一次 —— 少数软跳转可能连标题都没改。
   *
   * 只比 cid / 番名+集数这一组 key，key 没变就直接返回，
   * 所以误报的代价只是几次属性读取。
   */
  function checkPage() {
    if (detached) return
    const next = readPageInfo()
    if (next.live) return

    // 换视频要最先判断，而且只认 URL 上的 bvid。
    // 点相关推荐是软跳转：URL 立刻变成新的 bvid，但 `__INITIAL_STATE__`
    // 还是上一个视频的、`document.title` 也可能慢半拍。这时读到的
    // seriesName/episode 全是旧的，靠它们比 key 会「看起来没变」。
    const nextVid = readBvid()
    if (nextVid && currentVid && nextVid !== currentVid) {
      console.info('[danmaku-enhance] 检测到换视频', { from: currentVid, to: nextVid })
      // key 必须走 pageKeyOf(next) 而不是手工拼 `vid:` 前缀：
      // next 有 cid 时（videoData 读到了）就应该是 `cid:xxx`。
      // 之前硬编码 vid: 前缀，合集页上 pageKey 会在 `vid:...#N` 与
      // `cid:xxx` 之间来回摇摆——cid 回调刚把状态确定下来，下一轮
      // checkPage 又把它拉回 vid: 形态，再触发一次 cid 回调整套重置
      // （用户日志里「检测到换集」连刷两次就是这么来的）。
      resetForPage(next, pageKeyOf(next), nextVid)
      return
    }

    // 番剧页同理：URL 上变的是 ep_id，换集时标题和 `__playinfo__`
    // 都可能还是上一集的。不单独比这一路，番剧切集永远发现不了。
    const nextEp = readEpisodeId()
    if (nextEp && currentEp && nextEp !== currentEp) {
      console.info('[danmaku-enhance] 检测到换集（URL ep_id 路径）', {
        from: currentEp,
        to: nextEp,
      })
      resetForPage(next, pageKeyOf(next), nextVid)
      return
    }
    if (nextEp !== currentEp) currentEp = nextEp

    // cid 路径已经确认过换集（pageKey 是 `cid:xxx`，这是最可靠的信号）。
    // 而 title/url 路径在运行时经常读不到分P（`__INITIAL_STATE__` 被 SPA
    // 改写，cid 是空，episode 还可能停在上一个视频的值）。
    // 拿这种退化信息覆盖会把正确状态冲掉 —— 实测表现有两个：
    // ①「toast 是第19话，面板却匹配成第18话」；
    // ② 换视频后 title 路径反复把手上的 cid 状态重置回 `vid:...#1`，
    //    面板/匹配/暂停被连续推倒重来（用户日志里「检测到页面变化」
    //    连刷三次就是这么来的）。
    // 所以：手上已经是 cid 状态、而这一路连 cid 都读不到时，直接跳过。
    // 真正的换集/换视频自有 bvid、ep_id、cid 三条路径负责。
    if (currentPageKey.startsWith('cid:') && !next.cid) return
    const nextKey = pageKeyOf(next)
    if (nextKey === currentPageKey) {
      // 初次挂载时标题可能还没渲染，或 DOM 兜底先读到残缺标题；这时
      // pageKey 不变，原来的早退会让面板永远停在「未识别标题」/旧番名。
      // 只在当前信息还不是 video/bangumi 可靠来源时接纳这次补全，避免
      // 用短暂的旧 DOM 标题覆盖已经确认的页面状态。
      const currentReliable =
        currentInfo.source === 'video' || currentInfo.source === 'bangumi'
      if (
        !currentReliable &&
        next.seriesName &&
        next.seriesName !== currentInfo.seriesName
      ) {
        console.info('[danmaku-enhance] 标题信息已补全', {
          from: currentInfo.seriesName,
          to: next.seriesName,
        })
        currentInfo = next
        searchInput.value = cleanTitle(next.seriesName)
        resetMatch('')
        setCid(next.cid)
        if (config.enabled) {
          const keys = currentRestoreKeys()
          if (shouldAutoMatchNow(keys)) {
            autoMatchSkipped = false
            render()
            void ensureMatch()
          } else {
            autoMatchSkipped = true
            setExpecting(false)
            render()
            maybeShowOnboarding()
          }
        } else {
          render()
        }
      }
      return
    }

    console.info('[danmaku-enhance] 检测到页面变化（title/url 路径）', {
      href: location.href,
      from: currentPageKey,
      to: nextKey,
      episode: next.episode,
      cid: next.cid,
    })
    resetForPage(next, nextKey, nextVid)
  }

  /** 换页面后的统一重置：面板状态、URL 源、播放器 cid 全部重新来一遍。 */
  function resetForPage(next: BiliPageInfo, nextKey: string, nextVid: string | undefined) {
    currentInfo = next
    currentPageKey = nextKey
    currentVid = nextVid
    currentEp = readEpisodeId()
    // 换视频了，上一条视频的轻提示没意义了，清掉
    clearToast()
    searchInput.value = cleanTitle(next.seriesName)
    matchTip.textContent = ''
    resetMatch('')
    // 真换页才清「上次弹过的理由」：新页面要重新说一遍为什么按住。
    // 同页重入（beginForced 被 syncForced 反复调用）不清，见 beginForced 注释。
    lastHoldReason = ''
    setCid(next.cid)
    setPageKey(nextKey)
    resetUrlSources()
    render()
    // 换了页面就要重新判一次白名单：`forced` 和 hook 里的 hold 都是上一个
    // 视频留下的，不重判就会出现两种反向错误——上一个视频在白名单里，
    // 新视频也被按住；新视频在白名单里，却因为 forced 还是 false 而
    // 既不暂停也不弹提示（用户报的「有的白名单视频不暂停也不匹配」）。
    //
    // 结论出来之前先把上一页的判定沿用上：`syncForced()` 要等
    // `resolveOwner()`，软跳转时还可能重试三次（2.4 秒），这段时间里新页面
    // 的第一段请求已经在路上了，等结论出来再按就晚了。代价是 UP 主刚好
    // 被移出白名单时会多按一小会儿——这个取舍用户已确认。
    if (forced) beginForced()
    void syncForced()
    void (async () => {
      const restoreKeys = new Set<string>()
      if (nextKey) restoreKeys.add(nextKey)
      const nextVidKey = vidPageKeyOf(next, nextVid)
      if (nextVidKey) restoreKeys.add(nextVidKey)

      // 软跳转到新视频时 `readPageInfo()` 给回的很可能是旧视频的标题
      // （`__INITIAL_STATE__` 没重写、DOM 还没刷）。按 URL 上的 bvid
      // 重新问一次接口，拿到真标题再匹配，否则会一直拿上一个视频去搜。
      if (nextVid && currentPageKey.startsWith('vid:')) {
        const fresh = await readVideoInfoByBvidAsync(nextVid).catch(() => undefined)
        if (detached) return
        if (fresh && fresh.seriesName) {
          console.info('[danmaku-enhance] 按 bvid 重新取到标题', {
            bvid: nextVid,
            title: fresh.seriesName,
            episode: fresh.episode,
          })
          const freshKey = pageKeyOf(fresh)
          restoreKeys.add(currentPageKey)
          const freshVidKey = vidPageKeyOf(fresh, nextVid)
          if (freshVidKey) restoreKeys.add(freshVidKey)
          currentInfo = fresh
          currentPageKey = freshKey
          searchInput.value = cleanTitle(fresh.seriesName)
          setCid(fresh.cid)
          setPageKey(currentPageKey)
          render()
        }
      }
      const keys = [...restoreKeys]
      if (hasSavedUrlSources(keys)) void startUrlRestore(keys)
      if (config.enabled) {
        if (shouldAutoMatchNow(keys)) {
          autoMatchSkipped = false
          void ensureMatch()
        } else {
          autoMatchSkipped = true
          setExpecting(false)
          render()
          maybeShowOnboarding()
        }
      }
    })()
  }

  /**
   * 播放器请求的 cid 变了 = 真的换集了（切分P / 切集）。
   *
   * 这条路和 checkPage() 互补：checkPage 靠读页面信息，切分P 时
   * `?p=` 不一定更新、`__INITIAL_STATE__` 也不会重写，于是它发现不了；
   * 但播放器换集必须用新 cid 去请求弹幕，这个 cid 我们拦得到。
   */
  // 同一个 cid 只处理一次。播放器在合集页初始化后，同一 cid 的分段请求
  // 可能分几批到达（切清晰度、预取、重试都会再拦一次）；没有这层去重时，
  // 每一批都会把刚匹配好的状态整套推倒重来 —— 用户日志里「挂载即匹配成功，
  // 几十秒后两次『检测到换集』+ 白名单重新按住」就是这么来的。
  let lastCidHandled: number | null = null
  let cidInFlight: number | null = null
  let cidGeneration = 0
  const unsubscribeCid = onCidChange((cid) => {
    if (detached) return
    // 同一个 cid 的分段请求可能连续到达；请求已成功应用时跳过，
    // 但失败过的 cid 必须允许下一次请求重试。
    if (cid === cidInFlight) return
    if (cid === lastCidHandled && currentInfo.cid === cid) return
    cidInFlight = cid
    const attempt = ++cidGeneration
    void readVideoInfoByCidAsync(cid)
      .then((next) => {
        if (cidInFlight === cid) cidInFlight = null
        if (detached) return
        // 新 cid 已经开始处理时，旧 cid 的慢查询结果不能回头覆盖页面。
        if (attempt !== cidGeneration) return
        if (!next) {
          console.info('[danmaku-enhance] 播放器换了 cid，但 pages/接口都没找到', { cid })
          return
        }
        lastCidHandled = cid
        const nextKey = pageKeyOf(next)
        if (nextKey === currentPageKey) return

        // 初次挂载时页面信息可能只有 URL/DOM 兜底，暂时拿不到 cid，
        // 所以 currentPageKey 还不是 `cid:*`。播放器发出
        // 第一条分段请求后，hook 才能拿到真实 cid；这只是给当前页面补全
        // 身份，不是用户切了集。这里不能走下面的 resetForPage 逻辑，
        // 否则已经匹配成功并开始播放的视频会被误判成换集，再次暂停并匹配。
        const isInitialCidHydration =
          !currentPageKey.startsWith('cid:') &&
          !currentInfo.cid &&
          currentVid === readBvid() &&
          currentEp === readEpisodeId()
        if (isInitialCidHydration) {
          console.info('[danmaku-enhance] 用首个 cid 补全当前页面', {
            cid,
            pageKey: currentPageKey,
            to: nextKey,
          })
          // 保留已经从 DOM/标题匹配出的名称与集数；cid 反查结果的 episode
          // 在分P名缺失时可能为空，不能用它覆盖已有的页面信息。
          currentInfo = {
            ...currentInfo,
            cid,
            aid: next.aid ?? currentInfo.aid,
          }
          currentPageKey = nextKey
          setCid(cid)
          // 这里只是给当前页面补全身份，不是换页：用 migratePageKey 而不是
          // setPageKey —— 后者会递增 pageGeneration 并清空 entries/loadSeq，
          // 把正在恢复或已加载的 URL 来源一起抹掉（表现为首屏加过的来源
          // 在播放器发出首个分段请求后凭空消失）。
          migratePageKey(nextKey)
          render()
          return
        }

        console.info('[danmaku-enhance] 检测到换集（cid 路径）', {
          cid,
          from: currentPageKey,
          to: nextKey,
          episode: next.episode,
        })
        currentInfo = next
        currentPageKey = nextKey
        // 换集也可能伴着换视频（合集里点下一集跳到别的 bvid），
        // 这里顺手同步一次，避免 checkPage 拿旧的 bvid 再重置一遍
        currentVid = readBvid()
        currentEp = readEpisodeId()
        clearToast()
        searchInput.value = cleanTitle(next.seriesName)
        matchTip.textContent = ''
        resetMatch('')
        // 换集/切分P 也是真换页：新的一集要重新说明「为什么按住」。
        lastHoldReason = ''
        setCid(cid)
        setPageKey(nextKey)
        // URL 源是挂在 cid 上的，换集后要跟着换
        resetUrlSources()
        render()
        // 同一个 UP 主换了集/换了分P：白名单待遇不变，不用等接口确认就能
        // 重新按住。上一集匹配成功时 releaseHold() 过、pauseWatch 也停了，
        // 不重做这一遍就会出现「切集之后既不暂停也不扣留」。
        if (forced) beginForced()
        void (async () => {
          const keys = [nextKey, vidPageKeyOf(next, currentVid)].filter(Boolean)
          if (hasSavedUrlSources(keys)) void startUrlRestore(keys)
          if (config.enabled) {
            if (shouldAutoMatchNow(keys)) {
              autoMatchSkipped = false
              void ensureMatch()
            } else {
              autoMatchSkipped = true
              setExpecting(false)
              render()
              maybeShowOnboarding()
            }
          }
        })()
      })
      .catch((error) => {
        if (cidInFlight === cid) cidInFlight = null
        console.warn('[danmaku-enhance] cid 反查失败', { cid, error })
      })
  })

  let checkTimer: number | undefined
  function scheduleCheck() {
    if (detached) return
    if (checkTimer !== undefined) window.clearTimeout(checkTimer)
    // 300ms 防抖：换视频时会连着改好几次标题和 DOM，等它稳定下来再判定
    checkTimer = window.setTimeout(() => {
      checkTimer = undefined
      checkPage()
    }, 300)
  }

  // 标题节点可能被整个替换掉，所以要观察 head 的子树而不是 title 元素本身
  const titleWatch = new MutationObserver(scheduleCheck)
  titleWatch.observe(document.head, {
    childList: true,
    subtree: true,
    characterData: true,
  })
  window.addEventListener('routechange', scheduleCheck)
  window.addEventListener('popstate', scheduleCheck)

  /**
   * 直接盯 location.href。
   *
   * 前面几条路都可能哑火：站内切分P 时 title 不见得会改，而 B 站自己的
   * router 如果在我们打补丁之前就把原生 pushState 存进了闭包，那
   * runtime 包装出来的 routechange 也收不到。只有 location.href 一定会变
   * ——切分P 的 URL 上带着 `?p=N`。
   *
   * 每 500ms 比一次字符串，代价可以忽略；发现变化再走 300ms 防抖那套完整流程。
   */
  let watchedHref = location.href
  const urlWatch = window.setInterval(() => {
    if (detached) return
    if (location.href === watchedHref) return
    watchedHref = location.href
    scheduleCheck()
  }, 500)

  // 打开面板时再核对一次：万一换视频时标题正好没变（少数软跳转），
  // 用户点开面板这个动作本身就是最好的检查时机。
  button.addEventListener('click', scheduleCheck)

  return {
    dispose() {
      detached = true
      // 白名单的扣留没有超时，页面卸载时必须把它撤掉：
      // 否则旧页面上还挂着的分段请求会一直等，谁也不来放行。
      setHold(false)
      if (anchorTimer !== undefined) window.clearTimeout(anchorTimer)
      if (checkTimer !== undefined) window.clearTimeout(checkTimer)
      stopPauseWatch()
      if (resumeTimer !== undefined) window.clearTimeout(resumeTimer)
      window.clearInterval(urlWatch)
      titleWatch.disconnect()
      window.removeEventListener('routechange', scheduleCheck)
      window.removeEventListener('popstate', scheduleCheck)
      document.removeEventListener('click', onDocumentClick, true)
      document.removeEventListener('mousedown', onDocumentMouseDown, true)
      document.removeEventListener('pointerdown', markGesture, true)
      document.removeEventListener('keydown', markGesture, true)
      document.removeEventListener('play', onVideoPlay, true)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', onScroll, true)
      unbindFullscreen()
      if (scrollRaf) window.cancelAnimationFrame(scrollRaf)
      if (replaceRaf) window.cancelAnimationFrame(replaceRaf)
      onBodyMutation.disconnect()
      unsubscribe()
      unsubscribeCid()
      unsubscribeStats()
      disposeToast()
      button.remove()
      panel.remove()
    },
  }
}
