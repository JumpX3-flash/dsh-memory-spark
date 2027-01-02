// dsh-memory-spark · 客户端模块冒烟自测（无浏览器）
// 验证：loader 形态、exports 契约、apply 副作用（样式/locale×2/槽）、组件树可执行、i18n 键完整、FX/reduced-motion 规则在场。
// 运行：node test/client-selftest.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const src = fs.readFileSync(path.join(here, '..', 'lib', 'client.js'), 'utf8')

let passed = 0
const results = []
function test(name, fn) {
  try { fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.stack || err?.message || err)]) }
}

// ---- 最小 React 替身：h() 只记录，hooks 返回稳定值 ----
const elements = []
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) }),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => {},
  useRef: (init) => ({ current: init ?? null }),
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn
}

function makeClient(reactImpl = fakeReact, winExtra = {}) {
  let loadedMod = null
  const win = {
    __ModuleLoader__: { load: ({ id, factory }) => { win.loadedId = id; loadedMod = factory((name) => (name === 'react' ? reactImpl : {})) } },
    ...winExtra
  }
  const styleTags = []
  const fakeDoc = {
    head: { appendChild: (el) => styleTags.push(el) },
    createElement: (tag) => ({ tag, id: '', dataset: {}, textContent: '', remove() {} }),
    getElementById: () => null,
    addEventListener() {}, removeEventListener() {}
  }
  const fn = new Function('window', 'document', 'fetch', 'Intl', src)
  fn(win, fakeDoc, () => Promise.reject(new Error('no fetch in test')), Intl)
  return { mod: loadedMod, styleTags, win }
}

/** localStorage 替身（t37：折叠态持久化的真实读写） */
function makeStorage(init = {}) {
  const map = new Map(Object.entries(init).map(([k, v]) => [k, String(v)]))
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: (k) => { map.delete(k) },
    clear: () => map.clear()
  }
}

/** 有状态的最小 React 替身：useState 会真的保存并在 re-render 时生效（t37 交互测试用） */
function makeInteractive(storageInit = {}) {
  const store = []
  const pending = new Map()
  let cursor = 0
  const reactImpl = {
    createElement: fakeReact.createElement,
    useState: (init) => {
      const i = cursor++
      if (!(i in store)) store[i] = typeof init === 'function' ? init() : init
      return [store[i], (v) => { pending.set(i, typeof v === 'function' ? v(store[i]) : v) }]
    },
    useEffect: () => {},
    useRef: (init) => ({ current: init ?? null }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn
  }
  const storage = makeStorage(storageInit)
  const { mod: m } = makeClient(reactImpl, { localStorage: storage })
  const render = (comp, props) => { cursor = 0; return renderTree(fakeReact.createElement(comp, props)) }
  const act = (fn) => { cursor = 0; fn(); for (const [i, v] of pending) store[i] = v; pending.clear() }
  return { mod: m, render, act, storage }
}

const { mod, styleTags, win } = makeClient()

test('loader: 以 dsh-memory-spark 注册并导出模块', () => {
  assert.equal(win.loadedId, 'dsh-memory-spark')
  assert.ok(mod && typeof mod === 'object')
  assert.equal(mod.name, 'dsh-memory-spark')
  assert.deepEqual(mod.inject, ['slots', 'locale'])
  assert.equal(typeof mod.apply, 'function')
})

test('react 只经 require 获得（无裸 import）', () => {
  assert.ok(!/^\s*import\s/m.test(src), '不得出现 ESM import')
  assert.ok(!/dsh-client-/.test(src), '不得 import Harness 客户端包')
})

const localeCalls = []
const registrations = new Map()
let registered = null
const dicts = {}
const fakeT = (k) => dicts.zh?.[k] ?? k
const ctx = {
  effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
  get: () => undefined,
  locale: {
    register: (ns, lang, dict) => { dicts[lang] = dict; localeCalls.push([ns, lang, Object.keys(dict).length]); return () => {} },
    bind: () => fakeT,
    getLocale: () => ({ active: 'zh-CN' })
  },
  slots: {
    inject: (name, cb) => { cb(); return () => {} },
    // 按 name 记账：设置 / 侧栏图标 / 整页浏览三个座位各司其职。
    register: (spec, comp) => { registrations.set(spec.name, { spec, comp }); registered = { spec, comp }; return () => {} }
  }
}
mod.apply(ctx)

test('apply: 注入样式标签且含根类与主题 token', () => {
  assert.equal(styleTags.length, 1)
  assert.equal(styleTags[0].id, 'dsh-memory-spark-style')
  const css = styleTags[0].textContent
  for (const needle of ['.dsh-memory-spark-root', '--dsw-alias-label-primary', '--dml-accent', 'prefers-reduced-motion', '.dml-fx-scanlines', '.dml-fx-grid', '.dml-hud', '@media (max-width: 860px)']) {
    assert.ok(css.includes(needle), `CSS 缺 ${needle}`)
  }
  assert.ok(!css.includes('--dml-speed'), '不得用 --dml-speed 除以 0 的写法')
})

test('apply: locale 注册 zh 与 en 两份', () => {
  assert.deepEqual(localeCalls.map(([ns, lang]) => `${ns}:${lang}`), ['dsh-memory-spark:zh', 'dsh-memory-spark:en'])
  assert.ok(localeCalls[0][2] > 30, 'zh 字典键过少')
  assert.equal(localeCalls[0][2], localeCalls[1][2], 'zh/en 键数应一致')
})

test('apply: 注册到 settings.section，order=24，id=NS', () => {
  const seat = registrations.get('settings.section')
  assert.ok(seat, '未注册 settings.section')
  assert.equal(seat.spec.id, 'dsh-memory-spark')
  assert.equal(seat.spec.order, 24)
  assert.equal(seat.spec.label(), '记忆')
  assert.equal(typeof seat.comp, 'function')
})

// ---- 递归执行组件树：hooks 用替身，任何组件抛错都会暴露 ----
function renderTree(node, depth = 0) {
  if (depth > 40) throw new Error('组件树过深（疑似无限递归）')
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map((n) => renderTree(n, depth + 1))
  if (typeof node.type === 'function') {
    const out = node.type({ ...(node.props || {}) })
    return renderTree(out, depth + 1)
  }
  return { tag: node.type, props: node.props, children: node.children.map((c) => renderTree(c, depth + 1)) }
}

test('渲染树：设置只留配置维护，侧栏页面只负责记忆浏览', () => {
  assert.deepEqual([...registrations.keys()], ['settings.section', 'sidebar.panellist', 'main'], '设置、侧栏图标与整页浏览各有一个座位')
  assert.equal(registrations.get('sidebar.panellist').spec.id, 'dsh-memory-spark')
  assert.equal(registrations.get('main').spec.key, 'dsh-memory-spark')

  const settings = renderTree(fakeReact.createElement(registrations.get('settings.section').comp, {}))
  const settingsHtml = JSON.stringify(settings)
  assert.ok(settingsHtml.includes('dsh-memory-spark-root') && settingsHtml.includes('dml-fx-scanlines') && settingsHtml.includes('dml-fx-grid'), '缺根节点/装饰层')
  assert.ok(settingsHtml.includes('dml-settings'), '设置入口渲染精简设置页')
  for (const testId of ['dml-history-read', 'dml-guide-replay', 'open-root', 'adv-toggle']) assert.ok(findByTestId(settings, testId), `设置页缺 ${testId}`)
  assert.ok(!settingsHtml.includes('dml-search') && !settingsHtml.includes('dml-brain-canvas') && !settingsHtml.includes('dml-tabs'), '设置页不渲染检索/全览/浏览标签')

  const pageTree = renderTree(fakeReact.createElement(registrations.get('main').comp, {}))
  const pageHtml = JSON.stringify(pageTree)
  assert.ok(pageHtml.includes('dsh-memory-spark-root') && pageHtml.includes('dml-page'), '侧栏仍提供完整浏览页')
  assert.ok(pageHtml.includes('brain-view') && pageHtml.includes('dml-brain-canvas'), '侧栏加载态即显示全览画布')
  assert.ok(pageHtml.includes('dml-search') && pageHtml.includes('hud-counts'), '侧栏保留检索与记忆统计')
  for (const forbidden of ['dml-settings', 'dml-foot', 'adv-toggle', 'open-root', 'dml-switch', 'move-root', 'dml-rootpath', 'dml-pkg', 'dml-vault', 'dml-history-read', 'dml-guide-replay']) {
    assert.ok(!pageHtml.includes(forbidden), `侧栏页面不应出现配置/维护项 ${forbidden}`)
  }
})

test('渲染树：空态/错误态/行组件独立可执行', () => {
  const internals = mod.__internals
  assert.equal(typeof internals.truncateWidth, 'function')
  assert.equal(internals.truncateWidth('一二三四五六七八九十', 8), '一二三四…')
  assert.ok(internals.relTime('2026-12-13T09:00:00Z', 'zh-CN', Date.parse('2026-12-13T10:00:00Z')).length > 0, 'relTime 输出为空')
  const hl = internals.highlight('记忆库放哪儿', '记忆')
  assert.equal(Array.isArray(hl), true)
  assert.equal(hl[1].children[0], '记忆')
})

test('i18n：源码中静态 t(\'x\') 键全部存在于 zh/en 字典', () => {
  const dictSrc = src.slice(src.indexOf('const zh = {'), src.indexOf('const en = {'))
  const keys = [...dictSrc.matchAll(/'([a-z][a-zA-Z.]*\.[a-zA-Z.]+)':/g)].map((m) => m[1])
  const used = [...new Set([...src.matchAll(/\bt\('([a-zA-Z.]+\.[a-zA-Z.]+)'\)/g)].map((m) => m[1]))]
  const missing = used.filter((k) => !keys.includes(k))
  assert.deepEqual(missing, [], `缺键: ${missing.join(', ')}`)
  assert.ok(used.length >= 20, `t() 使用点过少: ${used.length}`)
})

test('危险操作：硬重建需勾选 + 两段式确认（源码断言）', () => {
  assert.ok(/hard, confirm: true/.test(src), '硬重建须带 confirm:true')
  assert.ok(/confirming/.test(src) && /3000/.test(src), '两段式确认需要 3s 窗口')
  assert.ok(/setHard/.test(src), '需要硬重建勾选态')
})

test('无障碍：行 role=button + Esc 关抽屉 + aria-label', () => {
  assert.ok(/role: 'button'/.test(src))
  assert.ok(/e\.key === 'Escape'/.test(src))
  assert.ok(/aria-label/.test(src))
  assert.ok(/tabIndex: 0/.test(src))
})

test('t14 主开关：默认开、关闭即 POST /config、免重启恢复', () => {
  assert.ok(/switch\.on/.test(src) && /switch\.off/.test(src), '需要开关文案键')
  assert.ok(/switch\.aria/.test(src), '开关需要无障碍标签')
  assert.ok(/const API = '\/memory-api'/.test(src), 'API 前缀必须是 /memory-api')
  assert.ok(/api\('\/config', \{ method: 'POST', body: \{ enabled: next \} \}\)/.test(src), '开关必须打 POST /config')
  assert.ok(/method: 'POST'/.test(src), '配置写入必须是 POST')
  assert.ok(/aria-pressed/.test(src), '开关需要 aria-pressed 状态')
  assert.ok(/await loadState\(\)/.test(src), '开关后须重新拉 state（免刷新）')
  assert.ok(!/location\.reload/.test(src), '开关不得依赖刷新/重启')
})

test('t14 暂停态：面板显示「已暂停」且手动工具提示仍可用', () => {
  assert.ok(/state\?\.enabled === false/.test(src), '暂停判定读 state.enabled===false')
  assert.ok(/paused\.title/.test(src) && /paused\.desc/.test(src), '暂停条需要标题与说明')
  assert.ok(/memory_search \/ memory_read \/ memory_correct \/ memory_rebuild/.test(src), '暂停条须说明手动工具仍可用')
})

test('v2 §9：根来源/根路径行 + 旧根提示', () => {
  assert.ok(/state\?\.rootSource/.test(src), '须读 state.rootSource')
  assert.ok(/hud\.root\.custom/.test(src) && /hud\.root\.default/.test(src), '根来源双语标签在')
  assert.ok(/dml-rootpath/.test(src), '根路径行样式类在')
  assert.ok(/stale\.warn/.test(src) && /staleRoots/.test(src), '旧根提示读 introspection.staleRoots')
})

test('v2 §9：能力分栏 + CAP 徽标 + 脚本查看器', () => {
  assert.ok(/\['cap', t\('seg\.cap'\)\]/.test(src), '搜索分栏含 cap')
  // t8：徽标改由 BADGE_KEY 映射（cap → badge.cap），字面量 t('badge.cap') 已不成立
  assert.ok(/BADGE_KEY = \{ pref: 'badge\.pref', cap: 'badge\.cap'/.test(src) && /'badge\.cap': 'CAP'/.test(src), '行徽标区分 CAP')
  assert.ok(/\/script\?id=/.test(src), '脚本查看走 /script')
  assert.ok(/drawer\.howto/.test(src), '能力详情显示使用方法')
})

test('v2 §9：自省开关（免重启）+ 能力计数', () => {
  assert.ok(/api\('\/introspection'\)/.test(src), '挂载时读自省状态')
  assert.ok(/method: 'POST', body: \{ enabled/.test(src), '切换走 POST /introspection')
  assert.ok(/footer\.caps/.test(src) && /state\?\.capabilities\?\.count/.test(src), '页脚显示能力数')
})

test('v2 §5 + t30：更换位置 = 输入→校验→确认→迁移（无 window.prompt）', () => {
  assert.ok(!/window\.prompt/.test(src), '不再用 window.prompt（Electron 渲染进程不支持，点了没反应）')
  assert.ok(!/window\.confirm/.test(src), '不再用 window.confirm（同上）')
  assert.ok(/function MoveRootPanel/.test(src), '面板内迁移向导组件')
  assert.ok(/\/root\/validate/.test(src) && /\/root\/migrate/.test(src), '先 validate 再 migrate')
  assert.ok(/confirm: true/.test(src), '迁移必须带 confirm')
  assert.ok(/root\.panel\.keep/.test(src), '确认前说明旧根保留')
  assert.ok(/root\.panel\.restart/.test(src), '完成后提示需重启才完全生效')
  assert.ok(/onDone\?\.\(/.test(src) && /await loadState\(\)/.test(src), '迁移后回调重拉 state')
})

test('t30：更换位置按钮在顶部根路径行（底栏只剩重建/打开目录/自省）', () => {
  assert.ok(/className: 'dml-rootgroup'/.test(src), '根路径与按钮同组容器')
  assert.ok(/className: 'dml-btn dml-btn-sm'/.test(src) && /onClick: \(\) => onMoveRoot\?\.\(\)/.test(src), '顶部根路径行有「更换位置」')
  assert.ok(/onMoveRoot: openMove/.test(src), 'HudHeader 接上 openMove')
  const foot = src.slice(src.indexOf('function FooterBar'), src.indexOf('function EmptyState'))
  assert.ok(!/root\.move/.test(foot), '底栏不再有更换位置')
  assert.ok(/footer\.rebuild/.test(foot) && /footer\.reveal/.test(foot) && /intro\.on/.test(foot), '底栏保留重建/打开目录/自省')
  assert.ok(/\.dml-rootgroup \{[\s\S]*?flex-wrap: wrap/.test(src), '窄窗换行但成组')
})

test('t30：无响应修复 —— 失败必可见（toast/内联）+ 打开目录回传成败', () => {
  assert.ok(/setNotice\(\{ kind: 'err'/.test(src) && /setNotice\(\{ kind: 'ok'/.test(src), 'reveal/migrate 结果进 notice')
  assert.ok(/className: 'dml-toast'/.test(src) && /role: notice\.kind === 'err' \? 'alert' : 'status'/.test(src), 'toast 有 role')
  assert.ok(/\.dml-toast \{/.test(src) && /\.dml-toast\[data-kind="err"\]/.test(src), 'toast 样式（成功/失败）')
  assert.ok(/if \(!opened\.ok\)/.test(fs.readFileSync(path.join(here, '..', 'lib', 'http.js'), 'utf8')), '/reveal 失败返回 E_OPEN_FAILED')
  assert.ok(/E_OPEN_FAILED/.test(fs.readFileSync(path.join(here, '..', 'lib', 'http.js'), 'utf8')), '错误码 E_OPEN_FAILED 存在')
})

test('t30：迁移向导 校验→确认→进度→结果 四态', () => {
  assert.ok(/const \[check, setCheck\]/.test(src) && /const \[busy, setBusy\]/.test(src) && /const \[result, setResult\]/.test(src), 'check/busy/result 三态')
  assert.ok(/root\.panel\.checking/.test(src) && /root\.panel\.migrating/.test(src), '校验中/迁移中可见')
  assert.ok(/data-ok': check\.ok \? 'true' : 'false'/.test(src), '校验结果内联（成功/失败）')
  assert.ok(/data-ok': result\.ok \? 'true' : 'false'/.test(src), '迁移结果内联')
  assert.ok(/role: 'group', 'aria-label': t\('root\.panel\.title'\)/.test(src), '向导有可访问名')
})

test('t30：MoveRootPanel 可渲染（输入/校验/取消 + 文案键齐全）', () => {
  const { MoveRootPanel } = mod.__internals
  assert.equal(typeof MoveRootPanel, 'function', '__internals 暴露 MoveRootPanel 便于渲染测试')
  const el = MoveRootPanel({ root: 'C:/data/memory', t: (k) => k, onClose() {}, onDone() {} })
  assert.equal(el.props.className, 'dml-move', '根节点 .dml-move')
  const row = el.children.find((c) => c.props?.className === 'dml-move-row')
  assert.ok(row && row.children.some((c) => c.type === 'input'), '含路径输入框')
  assert.ok(row.children.some((c) => c.type === 'button'), '含校验/取消按钮')
})

test('v2 §9：能力详情显示版本/脚本数；字体统一 token', () => {
  assert.ok(/drawer\.capmeta/.test(src) && /v\$\{meta\.version/.test(src), '能力详情显示 vN')
  assert.ok(/--dml-font-sans/.test(src), 'CJK 无衬线主栈 token 在')
  assert.ok(/font-family: var\(--dml-font-sans\)/.test(src), '根节点用主栈')
  assert.ok(/--dml-font-mono/.test(src), '等宽仅用于数字/英文标签')
})

test('t27：底栏结构 + 按钮统一 36×≥96 + 禁竖排 + 8px 网格（t35 起为「打开目录 + 高级⌄」）', () => {
  assert.ok(/className: 'dml-foot-row'/.test(src) && /className: 'dml-foot-actions'/.test(src), '底栏行/按钮组')
  assert.ok(/data-testid': 'open-root'/.test(src) && /data-testid': 'adv-toggle'/.test(src), '底栏只留打开目录 + 高级入口')
  assert.ok(/\.dml-foot \{[\s\S]*?flex-direction: column/.test(src), '底栏纵向布局')
  assert.ok(/\.dml-foot-row \{[\s\S]*?min-height: 36px/.test(src), '第一行 36px 基准高')
  assert.ok(/\.dml-btn \{[\s\S]*?height: 36px/.test(src), '按钮高 36px')
  assert.ok(/\.dml-btn \{[\s\S]*?min-width: 96px/.test(src), '按钮最小宽 96px')
  assert.ok(/\.dml-btn \{[\s\S]*?padding: 0 12px/.test(src), '按钮内边距 0 12px')
  assert.ok(/\.dml-btn \{[\s\S]*?white-space: nowrap/.test(src), '按钮文字不换行（禁竖排）')
  assert.ok(/\.dml-btn \{[\s\S]*?border-radius: 8px/.test(src), '按钮圆角统一 8px')
  assert.ok(/\.dml-check \{[\s\S]*?align-items: center/.test(src) && /\.dml-check \{[\s\S]*?gap: var\(--dml-gap\)/.test(src), 'checkbox 垂直居中 + 8px 间距')
  assert.ok(/\.dml-check-label \{[\s\S]*?white-space: nowrap/.test(src) && /text-overflow: ellipsis/.test(src), '说明单行省略，不竖排')
  assert.ok(/@media \(max-width: 560px\)/.test(src) && /\.dml-foot-actions \{[\s\S]*?flex-wrap: wrap/.test(src), '窄窗按钮换行不竖排')
  assert.ok(/\.dml-adv-stats \{[\s\S]*?font-family: var\(--dml-font-mono\)/.test(src), '统计行在高级区内（等宽 10px）')
  assert.ok(/\.dml-input \{[\s\S]*?height: 36px/.test(src), '搜索框 36px 基准高')
  assert.ok(/aria-pressed/.test(src) && /'data-on': intro\?\.enabled/.test(src), '自省开关仍带 aria-pressed/data-on')
  assert.ok(/\.dml-btn\[data-confirm="true"\], \.dml-btn\[data-on="true"\]/.test(src), '确认态/开启态样式一致')
})

test('t35：六 tab（缸中之脑/统计/概览/技能/知识/已遗忘）+ 默认缸中之脑 + roving tabindex', () => {
  assert.ok(/const TAB_IDS = \['brain', 'stats', 'overview', 'skills', 'knowledge', 'forgotten'\]/.test(src), '六个 tab id（缸中之脑第一、统计第二、已遗忘最后）')
  assert.ok(/role: 'tablist'/.test(src) && /role: 'tab'/.test(src), 'tablist/tab 语义')
  assert.ok(/aria-selected': tab === id/.test(src), 'aria-selected 跟随')
  assert.ok(/tabIndex: tab === id \? 0 : -1/.test(src), 'roving tabindex')
  assert.ok(/setTab\(next\)/.test(src), 'tab 可切换')
  assert.ok(/const \[tab, setTab\] = useState\('brain'\)/.test(src), '默认缸中之脑')
  assert.ok(/'tab\.stats': '统计'/.test(src), '中文「统计」文案')
  assert.ok(/'tab\.overview': '概览'/.test(src) && /'tab\.skills': '技能'/.test(src) && /'tab\.knowledge': '知识'/.test(src) && /'tab\.forgotten': '已遗忘'/.test(src), '中文 tab 文案')
  assert.ok(/'tab\.overview': 'Overview'/.test(src), '英文 tab 文案')
  assert.ok(/\.dml-tab:focus-visible \{[\s\S]*?outline: 2px solid var\(--dml-accent\)/.test(src), 'focus-visible 可见')
})

test('t35：知识 tab 左侧 domain 分组 + 技能列表 + 抽屉复用', () => {
  assert.ok(/data-testid': 'kn-domains'/.test(src) && /data-testid': 'kn-domain-all'/.test(src), 'domain 分组栏（含全部）')
  assert.ok(/knDomains = \(\(\) => \{/.test(src) && /map\.set\(d, \(map\.get\(d\) \|\| 0\) \+ 1\)/.test(src), '按 domain 计数')
  assert.ok(/aria-pressed': domain === d\.name/.test(src), 'domain 选中态')
  assert.ok(/api\('\/capabilities'\)/.test(src) && /api\('\/knowledge'\)/.test(src), '两个浏览端点')
  assert.ok(/data-testid': 'skills-view'/.test(src) && /data-testid': 'kn-view'/.test(src), 'tab 视图 testid')
  assert.ok(/onSelect: openDrawer/.test(src), '技能/知识点击复用抽屉')
  assert.ok(/\.dml-kn-domains \{[\s\S]*?flex: 0 0 118px/.test(src), '左栏定宽 118px')
  assert.ok(/\.dml-kn-domain \{[\s\S]*?flex: 0 0 auto/.test(src), '领域按钮不压缩，长列表逐项可滚动查看')
  assert.ok(/@media \(max-width: 520px\)[\s\S]*?\.dml-kn-wrap \{ flex-direction: column; \}/.test(src), '窄窗转竖排')
})

test('t35：高级折叠默认收起 + localStorage 记忆 + 危险二次确认 + reduced-motion', () => {
  assert.ok(/localStorage\.getItem\('dml\.advanced'\) === '1'/.test(src), '读取记忆态')
  assert.ok(/localStorage\.setItem\('dml\.advanced'/.test(src), '写入记忆态')
  assert.ok(/data-open': open \? 'true' : 'false'/.test(src), '展开态由 data-open 驱动')
  assert.ok(/'aria-expanded': open \? 'true' : 'false'/.test(src), 'aria-expanded')
  assert.ok(/data-testid': 'adv-rebuild'/.test(src) && /data-testid': 'adv-hard'/.test(src) && /data-testid': 'adv-intro'/.test(src), '高级区四项入口齐全')
  assert.ok(/data-confirm': confirming \? 'true' : 'false'/.test(src), '重建仍需二次确认')
  assert.ok(/if \(!confirming\) \{[\s\S]*?setTimeout\(\(\) => setConfirming\(false\), 3000\)/.test(src), '确认 3s 自动回退')
  assert.ok(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.dml-adv-body, \.dml-tab \{ transition: none; \}/.test(src), 'respect reduced-motion')
  assert.ok(/\.dml-adv-body \{[\s\S]*?max-height: 0/.test(src), '默认收起（max-height:0）')
})

test('t35：TabBar/FooterBar 实际渲染结构（默认收起、aria 齐）', () => {
  const { TabBar, FooterBar } = mod.__internals
  assert.equal(typeof TabBar, 'function')
  assert.equal(typeof FooterBar, 'function')
  const tabs = renderTree(fakeReact.createElement(TabBar, { tab: 'skills', onTab: () => {}, t: (k) => k }))
  const tabJson = JSON.stringify(tabs)
  assert.ok(tabJson.includes('dml-tabs') && tabJson.includes('tab-skills'), 'tab 容器与 testid')
  const selected = tabs.children.filter((n) => n && n.props && n.props['aria-selected'] === 'true')
  assert.equal(selected.length, 1, '恰一个 aria-selected')
  assert.equal(selected[0].props['data-testid'], 'tab-skills', '选中态跟随 tab')
  const foot = renderTree(fakeReact.createElement(FooterBar, {
    state: { lastRebuild: { at: '2026-12-13T09:00:00Z' }, queue: { pending: 2 }, lastArchive: null, capabilities: { count: 1 } },
    rebuilding: false, onRebuild: () => {}, onReveal: () => {}, intro: { enabled: false }, onToggleIntro: () => {},
    t: (k) => k, open: false, onToggleAdv: () => {}
  }))
  const footJson = JSON.stringify(foot)
  assert.ok(footJson.includes('open-root') && footJson.includes('adv-toggle'), '底栏两个入口')
  assert.ok(footJson.includes('"data-open":"false"'), '高级默认收起')
  assert.ok(footJson.includes('adv-stats'), '统计在高级区内')
})

test('t32：记忆包分区 —— 导出 POST /export、导入 POST /import（预检带 dryRun）', () => {
  assert.ok(/api\('\/export', \{ method: 'POST'/.test(src), '导出调用 POST /export')
  assert.ok(/api\('\/import', \{ method: 'POST', body: \{ path: pkgPath\.trim\(\), dryRun: true \} \}\)/.test(src), '预检调用 POST /import + dryRun')
  // v7.5 起导入请求体是变量 body（带 path，必要时附 vaultPassphrase）——断言要跟上实现
  assert.ok(/const body = \{ path: pkgPath\.trim\(\) \}/.test(src), '导入请求体带 path')
  assert.ok(/api\('\/import', \{ method: 'POST', body \}\)/.test(src), '导入调用 POST /import')
  assert.ok(/data-testid': 'dml-pkg'/.test(src), '分区有稳定 testid')
  assert.ok(/data-testid': 'dml-pkg-preview'/.test(src), '预检结果有 testid')
  assert.ok(/\.dml-pkg \{[\s\S]*?border: 1px solid var\(--dml-hair\)/.test(src), '分区样式存在且用 token')
  assert.ok(/pkgFail\(err\)/.test(src) && /result\.kind === 'err' \? 'alert' : 'status'/.test(src), '失败可见（alert/status role）')
  assert.ok(/'pkg\.(title|hint|export|preview|import|added|skipped|conflicts|untitled|path\.placeholder)'/.test(src), '文案键齐全')
})

test('t32：记忆包按钮在 busy/空路径时禁用（防重复提交）', () => {
  assert.ok(/const disabled = busy \|\| !String\(pkgPath \|\| ''\)\.trim\(\)/.test(src), '空路径禁用')
  assert.ok(/busy: pkgBusy \|\| rebuilding/.test(src), '重建期间同样禁用')
})

test('V2-10：无 9px 字号、无硬编码 ~/.dsh/memory 兜底', () => {
  assert.ok(!/font-size:\s*9px/.test(src), '§9.4 禁 9px（最小 10px）')
  assert.ok(!/['"]~\/\.dsh\/memory['"]/.test(src), 'U20 兜底文案不得硬编码路径')
  assert.ok(/（未设置）/.test(src), 'root 为空时显示中性文案')
})

test('U79/U80：知识分段 + KN 徽标 + 抽屉（权重条/复盘/版本）', () => {
  assert.ok(/\['kn', t\('seg\.kn'\)\]/.test(src), '搜索分段含「知识」')
  assert.ok(/'seg\.kn': '知识'/.test(src) && /'seg\.kn': 'Knowledge'/.test(src), '中英文案齐全')
  assert.ok(/kn: 'badge\.kn'/.test(src) && /'badge\.kn': 'KN'/.test(src), 'KN 徽标')
  assert.ok(/hit\.kind === 'kn' && hit\.weightSummary/.test(src), '行内 vN chip 依赖 weightSummary')
  assert.ok(/hit\.kind === 'kn' && hit\.openReviews/.test(src), '待复盘角标')
  assert.ok(/hit\.kind === 'kn'\)/.test(src) && /'drawer\.knWeights'/.test(src), '抽屉有知识分支')
  assert.ok(/\.dml-knbar > i[\s\S]*?var\(--dml-accent\)/.test(src), '权重条用 accent token')
  assert.ok(/\.dml-knrev/.test(src) && /reviews\.slice\(-5\)\.reverse\(\)/.test(src), '复盘时间线')
  assert.ok(/versions\.map\(\(v\) => h\('span'/.test(src), '版本列表')
  assert.ok(/\.dml-knrow \{[\s\S]*?grid-template-columns/.test(src), '权重行网格')
})

test('U80c-UI：索引过期提示与一键重建入口', () => {
  assert.ok(/indexes\?\.stale/.test(src), 'stale 为真才显示')
  assert.ok(/data-testid': 'index-stale'/.test(src), '稳定 testid')
  assert.ok(/'indexes\.staleHint'/.test(src) && /'indexes\.stale': '索引过期 · 重建'/.test(src), '中英文案')
  assert.ok(/onRebuildStale: \(\) => doRebuild\(false\)/.test(src), '点击走 memory_rebuild（非 hard）')
  assert.ok(/counts\.knowledge \?\? 0/.test(src) && /stat\('kn', 'hud\.kn'/.test(src), 'HUD 显示知识计数')
})

// ---- t37：高级折叠可交互（真实 useState + localStorage 替身）----
function findByTestId(node, id) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const n of node) { const r = findByTestId(n, id); if (r) return r } return null }
  if (node.props?.['data-testid'] === id) return node
  for (const c of node.children || []) { const r = findByTestId(c, id); if (r) return r }
  return null
}
function findAdvContainer(tree) {
  const walk = (n) => {
    if (!n || typeof n !== 'object') return null
    if (Array.isArray(n)) { for (const x of n) { const r = walk(x); if (r) return r } return null }
    if (n.props?.className === 'dml-adv') return n
    for (const c of n.children || []) { const r = walk(c); if (r) return r }
    return null
  }
  return walk(tree)
}
const renderPanel = (it) => it.render(it.mod.__internals.MemoryPanel, { t: (k) => k, locale: {} })

test('t37：高级折叠点击展开→收起、aria-expanded 同步、localStorage 持久、刷新恢复', () => {
  // ① 首屏默认收起
  let it = makeInteractive()
  let tree = renderPanel(it)
  assert.equal(findAdvContainer(tree).props['data-open'], 'false', '默认 data-open=false')
  assert.equal(findByTestId(tree, 'adv-toggle').props['aria-expanded'], 'false', '默认 aria-expanded=false')
  assert.ok(findByTestId(tree, 'adv-body'), '折叠区 DOM 存在')
  assert.equal(findByTestId(tree, 'adv-body').props.id, 'dml-adv-body', '折叠区 id 与 aria-controls 对齐')
  assert.equal(findByTestId(tree, 'adv-toggle').props['aria-controls'], 'dml-adv-body', 'aria-controls 指向折叠区')
  assert.equal(findByTestId(tree, 'adv-body').props.className, 'dml-adv-body', '折叠区必须带 .dml-adv-body（CSS 目标类，t37 根因）')

  // ② 点一次 → 展开（真实 state 变更后重渲染）
  it.act(() => findByTestId(tree, 'adv-toggle').props.onClick())
  tree = renderPanel(it)
  assert.equal(findAdvContainer(tree).props['data-open'], 'true', '点击后 data-open=true')
  assert.equal(findByTestId(tree, 'adv-toggle').props['aria-expanded'], 'true', 'aria-expanded 同步 true')
  assert.equal(it.storage.getItem('dml.advanced'), '1', '展开写入 localStorage')
  assert.ok(findByTestId(tree, 'adv-rebuild') && findByTestId(tree, 'adv-stats'), '展开后高级区可见（重建/统计）')

  // ③ 再点一次 → 收起
  it.act(() => findByTestId(tree, 'adv-toggle').props.onClick())
  tree = renderPanel(it)
  assert.equal(findAdvContainer(tree).props['data-open'], 'false', '再点后收起')
  assert.equal(findByTestId(tree, 'adv-toggle').props['aria-expanded'], 'false', 'aria-expanded 同步 false')
  assert.equal(it.storage.getItem('dml.advanced'), '0', '收起写入 localStorage')

  // ④ 刷新恢复：新的模块实例读 localStorage
  const reopened = makeInteractive({ 'dml.advanced': '1' })
  assert.equal(findAdvContainer(renderPanel(reopened)).props['data-open'], 'true', '刷新后按记忆态展开')
  assert.equal(findByTestId(renderPanel(reopened), 'adv-toggle').props['aria-expanded'], 'true', '刷新后 aria 同步')
  const closed = makeInteractive({ 'dml.advanced': '0' })
  assert.equal(findAdvContainer(renderPanel(closed)).props['data-open'], 'false', '记忆态为 0 时仍收起')
})

test('t37：折叠动画只作用于 .dml-adv-body，展开高度有上限、可 reduced-motion 关闭', () => {
  assert.ok(/\.dml-adv-body \{[\s\S]*?max-height: 0;[\s\S]*?overflow: hidden/.test(src), '默认收起态（max-height:0 + overflow:hidden）')
  assert.ok(/\.dml-adv\[data-open="true"\] \.dml-adv-body \{ max-height: 420px; opacity: 1/.test(src), '展开态上限 420px 且不写死内容高度')
  assert.ok(/\.dml-adv-body, \.dml-tab \{ transition: none; \}/.test(src), 'reduced-motion 关动效')
})

test('t37：HUD 计数条 —— 一行紧凑指标、live 高亮、不被标题挤压', () => {
  assert.ok(/\.dml-stats \{[\s\S]*?display: flex; flex-wrap: wrap; justify-content: flex-end/.test(src), '计数条右对齐可折行')
  assert.ok(/\.dml-stat \{ display: inline-flex; align-items: baseline; gap: 5px; white-space: nowrap; \}/.test(src), '单元内联不换行')
  assert.ok(/\.dml-stat-k \{ font-size: 11px/.test(src) && /\.dml-stat-v \{ font-family: var\(--dml-font-mono\); font-size: 13px; font-weight: 600/.test(src), '标签 11px / 数值 mono 13 600')
  assert.ok(/\.dml-stat\[data-live="true"\] \.dml-stat-v \{ color: var\(--dml-accent\); \}/.test(src), 'live 高亮走 accent')
  assert.ok(/\.dml-stat-btn .dml-stat-v \{ text-decoration: underline dotted/.test(src), '可点指标有下划线暗示')
  assert.ok(/\.dml-headright \{[\s\S]*?flex: 0 0 auto/.test(src), '计数区不被标题挤压')
})

test('t42/t40：tab 容器无底色/无上 padding，与 HUD 之间 ≥16px 纯面板背景', () => {
  assert.ok(/\.dml-tabs \{[\s\S]*?margin: 16px 14px 8px/.test(src), 'HUD→tab 16px、tab→检索条 8px')
  assert.ok(/\.dml-tabs \{[\s\S]*?padding: 0;/.test(src), 'tab 容器不再有向上延伸的内边距')
  assert.ok(/\.dml-tabs \{[\s\S]*?border: 0;[\s\S]*?background: none;/.test(src), 'tab 容器无边框/无底色')
  assert.ok(/\.dml-tab \{[\s\S]*?padding: 6px 12px/.test(src), 'tab 高度收紧到内容（上下 6px）')
  assert.ok(/\.dml-head \{[\s\S]*?padding: 16px 18px 14px/.test(src), 'HUD 区底部留白 14px')
})

test('t42：筛选行减淡——28px 高/12px 字/8px 网格/淡描边/底部线激活/键盘可达', () => {
  assert.ok(/--dml-weak:/.test(src), '弱描边 token 存在')
  assert.ok(/\.dml-seg \{[\s\S]*?gap: 8px/.test(src), '胶囊 8px 网格')
  assert.ok(/\.dml-seg button \{[\s\S]*?height: 28px/.test(src), '胶囊统一 28px 高')
  assert.ok(/\.dml-seg button \{[\s\S]*?font-size: 12px/.test(src), '胶囊字号 12px')
  assert.ok(/\.dml-seg button \{[\s\S]*?border: 1px solid var\(--dml-weak\)/.test(src), '淡边框（--dml-weak）')
  assert.ok(/\.dml-seg button\[data-on="true"\] \{[\s\S]*?box-shadow: inset 0 -2px 0 var\(--dml-accent\)/.test(src), '激活态用底部线而非整框高亮')
  assert.ok(/\.dml-seg button:focus-visible \{[\s\S]*?outline: 2px solid var\(--dml-accent\)/.test(src), '键盘焦点可见')
  assert.ok(/@media \(max-width: 560px\)[\s\S]*?\.dml-seg \{ flex: 1 1 100%; overflow-x: auto/.test(src), '窄窗横向滚动、不竖排')
  const { SearchBar } = mod.__internals
  assert.equal(typeof SearchBar, 'function', 'SearchBar 可测')
  const tree = renderTree(fakeReact.createElement(SearchBar, { value: '', seg: 'all', onInput: () => {}, onSeg: () => {}, t: (k) => k }))
  const seg = tree.children.find((c) => c && c.props && c.props['data-testid'] === 'seg')
  assert.ok(seg, '筛选行 testid')
  const pills = seg.children
  assert.equal(pills.length, 6, '六个筛选胶囊')
  assert.equal(pills.filter((p) => p.props['data-on'] === 'true').length, 1, '恰一个激活')
  assert.equal(pills[0].props['aria-selected'], true, '默认「全部」激活')
})

test('t42：TabBar 结构稳定（tabs testid + 六 tab）', () => {
  const { TabBar } = mod.__internals
  const tree = renderTree(fakeReact.createElement(TabBar, { tab: 'overview', onTab: () => {}, t: (k) => k }))
  assert.equal(tree.props['data-testid'], 'tabs', 'tab 容器 testid')
  assert.equal(tree.children.length, 6, '六个 tab（新增手动遗忘恢复页）')
})

test('t40：知识 tab 顶部模式开关（high/draft）与待确认计数徽标', () => {
  const { KnowledgeView } = mod.__internals
  const items = [
    { id: 'kn-a', domain: '金融', problemClass: '方向', title: '已启用方法', status: 'active' },
    { id: 'kn-b', domain: '金融', problemClass: '方向', title: '待确认方法', status: 'draft', confidence: 0.82, sourceEpisodeId: 'ep-1' }
  ]
  const tree = renderTree(fakeReact.createElement(KnowledgeView, {
    items, domains: [{ name: '金融', count: 2 }], domain: '', onDomain: () => {}, activeId: null,
    onSelect: () => {}, loading: false, t: (k) => k, mode: 'high', onMode: () => {}, onConfirm: () => {}, onReject: () => {}
  }))
  const sw = tree.children.find((c) => c && c.props && c.props['data-testid'] === 'kn-mode-switch')
  assert.ok(sw, '模式开关存在')
  assert.equal(sw.children.length, 3, '两个模式按钮 + 待确认徽标')
  assert.equal(sw.children[0].props['aria-pressed'], 'true', 'high 为当前模式')
  assert.equal(sw.children[1].props['aria-pressed'], 'false', 'draft 未选中')
  const badge = sw.children.find((c) => c && c.props && c.props['data-testid'] === 'kn-draft-badge')
  assert.ok(badge, '待确认徽标存在')
  assert.ok(String(badge.children[0]).includes('1'), '徽标显示 1 条待确认')
  const tree2 = renderTree(fakeReact.createElement(KnowledgeView, {
    items, domains: [], domain: '', onDomain: () => {}, activeId: null, onSelect: () => {}, loading: false,
    t: (k) => k, mode: 'draft', onMode: () => {}, onConfirm: () => {}, onReject: () => {}
  }))
  const sw2 = tree2.children.find((c) => c && c.props && c.props['data-testid'] === 'kn-mode-switch')
  assert.equal(sw2.children[1].props['aria-pressed'], 'true', 'draft 模式高亮')
})

test('t40：待确认分组 —— A 徽标 / 来源 ep 链接 / 确认拒绝按钮；active 行不进分组', () => {
  const { KnowledgeView } = mod.__internals
  const items = [
    { id: 'kn-a', domain: '金融', problemClass: '方向', title: '已启用方法', status: 'active' },
    { id: 'kn-b', domain: '金融', problemClass: '方向', title: '待确认方法', status: 'draft', confidence: 0.82, sourceEpisodeId: 'ep-1' },
    { id: 'kn-c', domain: '金融', problemClass: '方向', title: '已拒绝方法', status: 'draft', rejectedAt: '2026-12-13T00:00:00Z' }
  ]
  const tree = renderTree(fakeReact.createElement(KnowledgeView, {
    items, domains: [], domain: '', onDomain: () => {}, activeId: null, onSelect: () => {}, loading: false,
    t: (k) => k, mode: 'high', onMode: () => {}, onConfirm: () => {}, onReject: () => {}
  }))
  const group = tree.children.find((c) => c && c.props && c.props['data-testid'] === 'kn-draft-group')
  assert.ok(group, '待确认分组存在')
  assert.equal(group.children.length, 2, '分组头 + 1 条 draft（已拒绝不进）')
  assert.ok(!JSON.stringify(tree).includes('已拒绝方法'), '已拒绝草案不混入右侧普通知识列表')
  const row = group.children[1]
  const hd = row.children[0]
  const auto = hd.children.find((c) => c.props && c.props.className === 'dml-kn-auto')
  assert.ok(auto, 'A 徽标存在')
  const meta = row.children[1]
  const src = meta.children.find((c) => c && c.props && c.props['data-testid'] === 'kn-src-kn-b')
  assert.ok(src, '来源 ep 链接存在')
  assert.ok(String(src.children[0]).includes('ep-1'), '链接显示来源 id')
  const actions = row.children[2]
  assert.equal(actions.children.length, 2, '确认 + 拒绝')
  assert.ok(actions.children[0].props['data-testid'] === 'kn-confirm-kn-b' && actions.children[1].props['data-testid'] === 'kn-reject-kn-b')
})

test('t47：draft 徽标 ⏳ + spec 文案（⏳ 待确认 / 确认入库 / 丢弃），旧键保留', () => {
  const src = fs.readFileSync(path.join(here, '..', 'lib', 'client.js'), 'utf8')
  assert.ok(src.includes("'kn.draft.group': '⏳ 待确认'"), '分组文案与 spec 16:478 一致')
  assert.ok(src.includes("'kn.draft.badge': '⏳'"), '草稿徽标为 ⏳（spec 16:18/477）')
  assert.ok(src.includes("'kn.confirm': '确认入库'"), '确认按钮文案')
  assert.ok(src.includes("'kn.reject': '丢弃'"), '丢弃按钮文案')
  assert.ok(src.includes("'kn.auto': 'A'"), '保留 A 自动徽标（普通行）')
  // 结构：draft 行头部徽标 = ⏳ + A，且带稳定 testid
  const { KnowledgeView } = mod.__internals
  const tree = renderTree(fakeReact.createElement(KnowledgeView, {
    items: [{ id: 'kn-b', domain: '金融', problemClass: '方向', title: '待确认方法', status: 'draft', confidence: 0.82 }],
    domains: [], domain: '', onDomain: () => {}, activeId: null, onSelect: () => {}, loading: false,
    t: (k) => k, mode: 'high', onMode: () => {}, onConfirm: () => {}, onReject: () => {}
  }))
  const group = tree.children.find((c) => c && c.props && c.props['data-testid'] === 'kn-draft-group')
  const mark = group.children[1].children[0].children.find((c) => c && c.props && c.props['data-testid'] === 'kn-draft-mark')
  assert.ok(mark, 'draft 徽标有 testid')
  assert.ok(String(mark.children[0]).includes('kn.draft.badge'), '徽标用 ⏳ 键')
  assert.ok(String(mark.children[0]).includes('kn.auto'), '徽标同时标注 A')
})

// ---- t48：缸中之脑（三维记忆神经系统）----
test('t48：缸中之脑 tab 与组件在场，文案走 i18n', () => {
  assert.ok(/'tab\.brain': '缸中之脑'/.test(src), '中文 tab 名')
  assert.ok(/'tab\.brain': 'Brain in a Vat'/.test(src), '英文 tab 名')
  assert.ok(/function BrainView\(/.test(src), 'BrainView 组件')
  assert.ok(/function createBrainEngine\(/.test(src), '渲染引擎')
  assert.ok(/api\('\/brain'\)/.test(src), '数据来自 /memory-api/brain')
  // 突触流光（v3.18）：旧实现每条边挂一颗奔跑光点 ctx.arc(px, py…) 已删；
  // 现在亮度只沿连线自己走——视觉质量不随边数增加。
  assert.ok(!/ctx\.arc\(px, py/.test(src), '不再给每条突触单独画一颗光点')
  assert.ok(/function edgeFlowSlices/.test(src), '亮带切段函数在场')
  assert.ok(/for \(const seg of edgeFlowSlices\(head\)\)/.test(src), '连线按子段画明暗（流光）而不新增形状')
  assert.ok(/const env = beat > 0 \? Math\.pow\(beat, 1\.5\) : 0/.test(src), '每条边间歇亮起，同一时刻只有少数边在动')
  assert.ok(/if \(e\.kind === 'derived' && !dim\)/.test(src), '只有有方向的因果突触才流光（共现边是双向的，不编造方向）')
})

test('t48：BrainView 静态结构 —— 画布 / HUD / 图例 / 提示齐全', () => {
  const { BrainView } = mod.__internals
  const tree = renderTree(fakeReact.createElement(BrainView, { t: (k) => k }))
  const s = JSON.stringify(tree)
  assert.ok(s.includes('"tag":"canvas"'), '有一块 canvas')
  assert.ok(s.includes('dml-brain-canvas'), '画布类名')
  assert.ok(s.includes('dml-brain-hud'), 'HUD 层')
  assert.ok(s.includes('dml-brain-legend'), '五类图例')
  assert.ok(s.includes('brain.hint'), '操作提示走 i18n')
  assert.ok(s.includes('brain-view'), 'brain-view testid')
  // 五类神经元颜色必须都在 HUD 里出现，否则图例画了等于没画
  for (const k of ['episode', 'pref', 'habit', 'cap', 'kn']) {
    assert.ok(s.includes(`brain.kind.${k}`), `图例缺 ${k}`)
  }
})

test('t48：没有 2d context 时引擎降级为 null 而不是抛错', () => {
  const { createBrainEngine } = mod.__internals
  const fakeCanvas = {
    getContext: () => null,
    addEventListener() {}, removeEventListener() {},
    getBoundingClientRect: () => ({ width: 320, height: 240 }),
    style: {}, dataset: {}
  }
  assert.equal(createBrainEngine(fakeCanvas, {}), null)
})

// ---- 设置精简 / 首次引导 / 主动读取历史记忆 ----
const findByProp = (node, key, value) => {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const n of node) { const r = findByProp(n, key, value); if (r) return r } return null }
  if (node.props?.[key] === value) return node
  for (const c of node.children || []) { const r = findByProp(c, key, value); if (r) return r }
  return null
}
const allText = (node) => {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(allText).join(' ')
  return allText(node.children || [])
}

test('设置精简：配置/维护/引导都在设置页；侧栏页恢复浏览且不渲染配置', () => {
  assert.ok(/!page \? h\(SettingsView/.test(src), '设置变体只渲染 SettingsView')
  assert.ok(/page \? h\(HudHeader/.test(src) && /page \? h\(TabBar/.test(src) && /page && tab !== 'forgotten' \? h\(SearchBar/.test(src), 'HUD/Tab/搜索仅主页面（恢复页隐藏搜索框）')
  assert.ok(/footer \? h\(FooterBar/.test(src), '高级维护只在设置页')
  assert.ok(/h\(HistoryReadCard, \{ key: 'hr'/.test(src) && /h\(PackageSection, \{ key: 'pkg'/.test(src) && /h\(VaultSection, \{ key: 'vault'/.test(src), '设置页保留主动读取、记忆包与保险箱')
  for (const name of ['settings.section', 'sidebar.panellist', 'main']) assert.ok(registrations.has(name), `缺少槽位 ${name}`)
  let it = makeInteractive()
  let tree = renderPanel(it)
  assert.ok(findByTestId(tree, 'dml-settings'), '设置页有独立容器')
  assert.ok(findByTestId(tree, 'dml-history-read') && findByTestId(tree, 'dml-guide-replay'), '历史读取与重播入口就在设置页')
  assert.ok(findByTestId(tree, 'adv-toggle') && findByTestId(tree, 'open-root'), '维护诊断在设置页')
  assert.equal(findByTestId(tree, 'dml-onboarding'), null, '状态未返回前不弹引导')

  const browsed = renderTree(fakeReact.createElement(it.mod.__internals.MemoryPanel, { t: (k) => k, locale: {}, variant: 'page' }))
  assert.ok(findByTestId(browsed, 'hud-counts') && findByTestId(browsed, 'tabs') && findByTestId(browsed, 'brain-view'), '侧栏页面显示统计、标签与全览')
  for (const id of ['dml-settings', 'dml-history-read', 'dml-guide-replay', 'adv-toggle', 'open-root', 'move-root', 'dml-pkg', 'dml-vault']) {
    assert.equal(findByTestId(browsed, id), null, `侧栏浏览页不应出现配置/维护项 ${id}`)
  }
})

test('首次引导：首次打开记忆面板自动弹一次，关闭即持久完成', () => {
  assert.ok(/if \(ob\.seen === false\) setOnboard\(\{ mode: 'first', step: 0 \}\)/.test(src), '未看过时打开记忆面板即自动弹出')
  assert.ok(/onboardInitRef\.current/.test(src), '同一挂载只自动弹一次')
  assert.ok(/api\('\/onboarding', \{ method: 'POST', body: \{ seen: true, choice \} \}\)/.test(src), '完成选择写回持久状态')
  assert.ok(/if \(choice === 'read'\) await startHistoryRead\(mode === 'first'/.test(src), '首次选择读取后启动任务')
})

test('引导交互：四步可前进/后退，最后一步必须二选一后才可完成', () => {
  const it = makeInteractive()
  const events = []
  const props = { t: (k) => k, mode: 'first', initialStep: 0, busy: false, onClose: () => events.push('close'), onFinish: (c) => events.push(c) }
  const Guide = it.mod.__internals.OnboardingGuide
  let tree = it.render(Guide, props)
  assert.equal(findByTestId(tree, 'dml-onboarding').props['data-mode'], 'first')
  assert.ok(allText(tree).includes('onb.0.title') && allText(tree).includes('onb.0.p3'), '首步展示用途与三条要点')
  // v1.5.14：要点编号是纯数字（01/02/03），不能是空的圆角方块（像空勾选框）
  assert.equal(allText(findByProp(tree, 'className', 'dml-onb-ico')), '01')
  assert.ok(src.includes(".dml-onb-ico { flex: none; min-width: 20px;") && !/\.dml-onb-ico \{[^}]*border-radius/.test(src), '要点编号不再有方块底/圆角')
  for (let i = 0; i < 3; i++) {
    const next = findByProp(it.render(Guide, props), 'className', 'dml-btn primary')
    assert.ok(next, '有下一步/完成按钮')
    it.act(() => next.props.onClick())
  }
  tree = it.render(Guide, props)
  assert.equal(findByTestId(tree, 'dml-onboarding').props['data-step'], 3)
  assert.ok(allText(tree).includes('onb.3.read.t') && allText(tree).includes('onb.3.skip.t'), '末步给出读/不读两个选项')
  const finishBefore = findByProp(tree, 'className', 'dml-btn primary')
  assert.equal(finishBefore.props.disabled, true, '未选择不能完成')
  const read = findByProp(tree, 'data-choice', 'read')
  assert.ok(read && findByProp(tree, 'data-choice', 'skip'))
  // v1.5.14：选项卡不再有方块角标（像勾选框），改为标题行内的纯箭头
  assert.ok(!findByProp(read, 'className', 'dml-onb-choice-mark'), '无方块角标')
  assert.ok(findByProp(read, 'className', 'dml-onb-choice-arrow') && findByProp(read, 'className', 'dml-onb-choice-desc'), '箭头在标题行、说明在下方')
  assert.ok(!/\.dml-onb-choice-mark/.test(src), '旧角标样式已删除')
  it.act(() => read.props.onClick())
  tree = it.render(Guide, props)
  const finish = findByProp(tree, 'className', 'dml-btn primary')
  assert.equal(finish.props.disabled, false, '选择后可完成')
  it.act(() => finish.props.onClick())
  assert.deepEqual(events, ['read'], '只把选择交给上层；是否启动由 onFinish 决定')
})

test('历史读取卡：空闲/运行/成功/失败/中断状态与按钮语义', () => {
  const { HistoryReadCard } = mod.__internals
  const t = (k) => k
  let started = 0
  let idle = renderTree(fakeReact.createElement(HistoryReadCard, { t, history: { status: 'idle', active: false }, busy: false, onStart: () => { started++ }, onCancel: () => {} }))
  assert.ok(allText(idle).includes('set.hr.status.idle'))
  assert.equal(findByProp(idle, 'disabled', false)?.props?.className, 'dml-btn primary', '空闲时开始按钮可用')
  findByProp(idle, 'className', 'dml-btn primary').props.onClick()
  assert.equal(started, 1)

  let running = renderTree(fakeReact.createElement(HistoryReadCard, { t, history: { status: 'running', active: true, total: 10, done: 4 }, busy: false, onStart: () => {}, onCancel: () => { started += 10 } }))
  const bar = findByProp(running, 'role', 'progressbar')
  assert.ok(bar && bar.props['aria-valuenow'] === 40, '进度 4/10 = 40%')
  findByProp(running, 'className', 'dml-btn').props.onClick()
  assert.equal(started, 11, '运行中按钮为停止读取')

  let done = renderTree(fakeReact.createElement(HistoryReadCard, { t, history: { status: 'completed_with_errors', active: false, total: 2, done: 2, summary: { processed: 2, sessionsRead: 1, archivedOnly: 1, capabilitiesCreated: 2, capabilityBumps: 1, capabilitiesUnchanged: 1, capabilityFailures: 1, knowledgeCreated: 2, knowledgeActive: 1, knowledgeDrafts: 1, knowledgeSkipped: 1 } }, busy: false, onStart: () => {}, onCancel: () => {} }))
  const ds = allText(done)
  for (const k of ['set.hr.status.completed_with_errors', 'set.hr.capFailed', 'set.hr.bumped', 'set.hr.knowledgeSkipped', 'set.hr.knSplit']) assert.ok(ds.includes(k), `完成摘要含 ${k}`)
  assert.ok(findByTestId(done, 'dml-history-stats') && findByTestId(done, 'dml-history-knowledge-split'))
  assert.ok(allText(done).includes('set.hr.restart'), '有记录后按钮改为重新读取（可增量补齐）')

  let dead = renderTree(fakeReact.createElement(HistoryReadCard, { t, history: { status: 'running', active: false }, busy: false, onStart: () => {}, onCancel: () => {} }))
  assert.ok(allText(dead).includes('set.hr.status.interrupted') && !findByProp(dead, 'role', 'progressbar'), '无活任务时不转圈，如实报中断')

  // v1.5.14：失败原因明细要出现在卡片上（不再只报「失败 N 条」）
  const t2 = (k, vars) => (vars ? k + ' ' + Object.values(vars).join(' ') : k)
  const withReasons = renderTree(fakeReact.createElement(HistoryReadCard, { t: t2, history: {
    status: 'completed_with_errors', active: false, total: 2, done: 2,
    summary: { processed: 2, knowledgeFailed: 2 },
    knowledgeReasons: { timeout: 1, 'invalid-json': 1, empty: 0 }
  }, busy: false, onStart: () => {}, onCancel: () => {} }))
  const rt = allText(withReasons)
  assert.ok(rt.includes('set.hr.knowledgeWhy'), '有原因明细标题')
  assert.ok(rt.includes('timeout ×1') && rt.includes('invalid-json ×1'), '逐条列出原因与次数（t 不翻译时回退为原因码）')
  assert.ok(!rt.includes('empty'), '次数为 0 的原因不显示')
})

test('v1.5.14：失败原因 i18n 齐全，未知原因码回退原样显示', () => {
  for (const k of ['set.hr.knowledgeWhy', 'set.hr.why.timeout', 'set.hr.why.empty', 'set.hr.why.invalid-json', 'set.hr.why.llm-error', 'set.hr.why.io', 'set.hr.why.internal', 'set.hr.why.no-llm']) {
    assert.ok(dicts.zh[k] && dicts.en[k], `中英文案 ${k}`)
  }
  assert.ok(/reasonLabel\(code\)/.test(src) && /label !== key \? label : code/.test(src), '未知原因码回退为原始码')
})

test('引导重播与主动读取入口都有持久化/i18n；轮询只在任务运行时开启', () => {
  assert.ok(/onReplay: \(\) => setOnboard\(\{ mode: 'replay', step: 0 \}\)/.test(src), '重播只开界面，不重置首次标记')
  assert.ok(/const historyActive = state\?\.historyRead\?\.active === true/.test(src) && /setInterval\(\(\) => \{ loadState\(\) \}, 600\)/.test(src), '运行时快轮询状态')
  for (const k of ['set.hr.status.running', 'set.hr.note', 'onb.3.title', 'onb.finishRead', 'set.guide.replay']) {
    assert.ok(dicts.zh[k] && dicts.en[k], `中英文案 ${k}`)
  }
})

test('本地化插值：页码、进度与统计占位符必须被替换，未知变量保持原样', () => {
  const { interpolateMessage } = mod.__internals
  assert.equal(interpolateMessage('MEMORY · 第 {i} / {n} 步', { i: 1, n: 4 }), 'MEMORY · 第 1 / 4 步')
  assert.equal(interpolateMessage('正在读取 {done} / {total}', { done: 3, total: 12 }), '正在读取 3 / 12')
  assert.equal(interpolateMessage('提升已有能力 {n} 个', { n: 0 }), '提升已有能力 0 个')
  assert.equal(interpolateMessage('keep {unknown}', { n: 1 }), 'keep {unknown}')
  assert.equal(interpolateMessage('plain', null), 'plain')
  assert.ok(src.includes('if (params && typeof text === \'string\') text = interpolateMessage(text, params)'), 'apply 的 t 必须应用插值')
})

test('手动遗忘 UI：详情先确认后调用，仅单条对象开放；恢复页展示条目并回调恢复', async () => {
  const it = makeInteractive()
  const { DetailDrawer, ForgottenView } = it.mod.__internals
  const called = []
  const hit = { id: 'pref-abc123', kind: 'pref', title: '一条偏好' }
  const props = { hit, detail: { title: '一条偏好', content: '待剔除', meta: { triggers: ['x'] } }, loading: false, onClose: () => {}, onReveal: () => {}, t: (k) => k, onForget: async (h) => { called.push(h.id); return true } }
  let tree = it.render(DetailDrawer, props)
  assert.ok(findByTestId(tree, 'drawer-forget-action') && findByTestId(tree, 'forget-item'), '详情底部有手动遗忘入口')
  assert.equal(findByTestId(tree, 'forget-confirm'), null, '未点击前不显示确认')
  it.act(() => findByTestId(tree, 'forget-item').props.onClick())
  tree = it.render(DetailDrawer, props)
  assert.ok(findByTestId(tree, 'forget-confirm') && findByTestId(tree, 'forget-cancel'), '第一下只展开二次确认')
  assert.equal(called.length, 0, '展示确认不能直接遗忘')
  assert.ok(allText(tree).includes('forget.confirmTitle') && allText(tree).includes('forget.confirmDesc'))
  await findByTestId(tree, 'forget-confirm').props.onClick()
  assert.deepEqual(called, ['pref-abc123'])
  // 卷宗导览/话题投影不是单条可遗忘对象，不开放危险按钮
  const grouped = it.render(DetailDrawer, { ...props, hit: { id: 'ds-abcdef', kind: 'ep', title: '卷宗' } })
  assert.equal(findByTestId(grouped, 'drawer-forget-action'), null)
  const topic = it.render(DetailDrawer, { ...props, hit: { id: 'ep-abc123#t0', kind: 'ep', title: '话题' } })
  assert.equal(findByTestId(topic, 'drawer-forget-action'), null)

  let restored = null
  const view = renderTree(fakeReact.createElement(ForgottenView, {
    items: [{ id: 'ep-dirty01', kind: 'ep', title: '待剔情节', forgottenAt: '2026-12-21T06:00:00.000Z' }],
    loading: false, busyId: null, onRestore: (item) => { restored = item.id }, t: (k) => k
  }))
  assert.equal(view.props['data-testid'], 'forgotten-view')
  assert.ok(allText(view).includes('待剔情节') && allText(view).includes('forgotten.note'))
  findByTestId(view, 'restore-ep-dirty01').props.onClick()
  assert.equal(restored, 'ep-dirty01')
  const empty = renderTree(fakeReact.createElement(ForgottenView, { items: [], loading: false, busyId: null, onRestore: () => {}, t: (k) => k }))
  assert.ok(allText(empty).includes('forgotten.empty'))
})

test('手动遗忘 UI：中英文案齐全，六 tab 包含已遗忘，遗忘/恢复都接 /forget 并刷新', () => {
  for (const k of ['tab.forgotten', 'forget.button', 'forget.confirmTitle', 'forget.confirmDesc', 'forget.epScope', 'forget.confirmBtn', 'forget.done', 'forgotten.hint', 'forgotten.empty', 'forgotten.restore', 'forgotten.restored', 'forgotten.note']) {
    assert.ok(dicts.zh[k] && dicts.en[k], `中英文案 ${k}`)
  }
  assert.ok(/api\('\/forget', \{ method: 'POST', body: \{ action: 'forget', id: hit.id, confirm: true \} \}\)/.test(src), 'UI 遗忘带 confirm 调统一端点')
  assert.ok(/api\('\/forget', \{ method: 'POST', body: \{ action: 'restore', id: item.id \} \}\)/.test(src), '恢复走同一端点')
  assert.ok(/setHits\(\(cur\) => cur\.filter\(\(x\) => x\.id !== hit\.id\)\)/.test(src), '成功后立即移出当前检索结果')
  assert.ok(/tab !== 'forgotten' \? h\(SearchBar/.test(src) && /tab === 'forgotten' \? h\(ForgottenView/.test(src), '恢复页用自己的列表与恢复操作')
  const { TabBar } = mod.__internals
  const tabs = renderTree(fakeReact.createElement(TabBar, { tab: 'forgotten', onTab: () => {}, t: (k) => dicts.zh[k] || k }))
  assert.ok(tabs.children.some((x) => allText(x).includes('已遗忘')), 'TabBar 显示已遗忘入口')
})

async function testAsync(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.stack || err?.message || err)]) }
}

await testAsync('知识草稿丢弃：请求失败不会显示已丢弃，条目仍可重试；成功才显示完成', async () => {
  const it = makeInteractive()
  const { KnowledgeView } = it.mod.__internals
  const items = [{ id: 'kn-b', domain: '记忆与检索', problemClass: '检索', title: '待确认方法', status: 'draft', confidence: 0.82 }]
  const base = { items, domains: [{ name: '记忆与检索', count: 1 }], domain: '', onDomain: () => {}, activeId: null, onSelect: () => {}, loading: false, t: (k) => k, mode: 'high', onMode: () => {}, onConfirm: () => true }
  let result = false
  const props = { ...base, onReject: () => Promise.resolve(result) }
  let tree = it.render(KnowledgeView, props)
  // 二次确认后返回失败：不能出现完成提示，原草案仍在待确认区
  it.act(() => findByTestId(tree, 'kn-reject-kn-b').props.onClick())
  tree = it.render(KnowledgeView, props)
  it.act(() => findByTestId(tree, 'kn-arm-yes-kn-b').props.onClick())
  await Promise.resolve()
  it.act(() => {})
  tree = it.render(KnowledgeView, props)
  assert.equal(findByTestId(tree, 'kn-done-kn-b'), null, '失败不得显示已丢弃')
  assert.ok(findByTestId(tree, 'kn-reject-kn-b'), '失败后草案仍在，可重试')
  // 服务端确认成功：才出现「已丢弃」
  result = true
  it.act(() => findByTestId(tree, 'kn-reject-kn-b').props.onClick())
  tree = it.render(KnowledgeView, props)
  it.act(() => findByTestId(tree, 'kn-arm-yes-kn-b').props.onClick())
  await Promise.resolve()
  it.act(() => {})
  tree = it.render(KnowledgeView, props)
  const done = findByTestId(tree, 'kn-done-kn-b')
  assert.ok(done && allText(done).includes('kn.draft.rejected'), '成功后才显示已丢弃')
  // 父层请求封装必须把失败显式返回 false，不能让 runDraft 把吞错的 undefined 当成功。
  assert.ok(/const knAct = async \(id, action\) => \{[\s\S]*?if \(knBusy\) return false[\s\S]*?if \(!r \|\| r\.ok === false\) throw[\s\S]*?return r[\s\S]*?return false/.test(src), 'knAct 成功返回响应、失败返回 false')
})

const failed = results.filter(([s]) => s === 'FAIL')
for (const r of results) console.log(`${r[0]}  ${r[1]}${r[2] ? `\n      ← ${r[2].split('\n')[0]}` : ''}`)
console.log(`\n${passed}/${results.length} PASS`)
if (failed.length) process.exit(1)
