// dsh-memory-spark · 缸中之脑交互/全览/聚焦回归（无浏览器；假 canvas 记录绘制调用）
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

function makeCanvas() {
  const listeners = {}
  const draw = { arcs: 0, texts: [], strokes: 0, fills: 0, alphaSum: 0, haloAlpha: 0, haloFills: 0 }
  const gradient = () => ({ addColorStop() {} })
  const ctx = new Proxy({
    createLinearGradient: gradient,
    createRadialGradient: gradient,
    measureText: () => ({ width: 8 })
  }, {
    get(t, p) {
      if (p in t) return t[p]
      return (...args) => {
        if (p === 'arc') draw.arcs++
        if (p === 'stroke') draw.strokes++
        if (p === 'fill') {
          draw.fills++
          // 亮度通道只能靠 globalAlpha 量：把每次填充时的透明度累加，作为「这张图有多亮」的读数
          draw.alphaSum += Number(t.globalAlpha) || 0
          // 外晕是唯一用 'lighter' 叠色的阶段（暗底），单看这一段才是纯亮度通道，不掺背景与连线
          if (t.globalCompositeOperation === 'lighter') {
            draw.haloAlpha += Number(t.globalAlpha) || 0
            draw.haloFills++
          }
        }
        if (p === 'fillText') draw.texts.push(String(args[0]))
        return undefined
      }
    },
    set(t, p, v) { t[p] = v; return true }
  })
  const host = {}
  const canvas = {
    width: 0, height: 0, dataset: {}, style: {},
    getContext: (kind) => (kind === '2d' ? ctx : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1200, height: 620 }),
    addEventListener: (type, fn) => { listeners[type] = fn },
    removeEventListener: (type) => { delete listeners[type] },
    closest: () => host,
    ownerDocument: { defaultView: { getComputedStyle: (el) => el === host
      ? { backgroundColor: 'rgb(23,25,29)' }
      : { color: 'rgb(226,231,240)', backgroundColor: 'rgba(0, 0, 0, 0)', getPropertyValue: (name) => (name === '--dml-accent' ? '#ff7500' : '') } } }
  }
  return { canvas, listeners, draw }
}

function loadClient(reactImpl = {}) {
  let loadedMod = null
  const win = {
    __ModuleLoader__: { load: ({ factory }) => { loadedMod = factory((name) => (name === 'react' ? reactImpl : {})) } },
    devicePixelRatio: 1
  }
  const fakeDoc = {
    head: { appendChild() {} },
    createElement: () => ({ tag: '', dataset: {}, style: {} }),
    getElementById: () => null,
    addEventListener() {}, removeEventListener() {}
  }
  new Function('window', 'document', 'fetch', 'Intl', src)(win, fakeDoc, () => Promise.reject(new Error('no fetch')), Intl)
  return loadedMod
}

function makeGraph() {
  const kinds = ['episode', 'episode', 'episode', 'topic', 'pref', 'habit', 'cap', 'cap', 'kn']
  const zones = ['cortex', 'cortex', 'limbic', 'limbic', 'nucleus', 'nucleus', 'engine', 'engine', 'archive']
  const nodes = []
  const edges = []
  for (let i = 0; i < 36; i++) {
    const kind = kinds[i % kinds.length]
    const weight = kind === 'episode' ? 3.6 - (i % 5) * 0.32 : 1.5
    nodes.push({ id: `n${i}`, kind, label: `示例光点 ${i} · ${kind}`, weight, zone: zones[i % zones.length], degree: 0, triggers: [] })
  }
  for (let i = 1; i < nodes.length; i++) {
    for (let step = 1; step <= 2; step++) {
      const j = (i * 7 + step * 5) % i
      edges.push({ a: nodes[i].id, b: nodes[j].id, kind: step === 1 ? 'derived' : 'trigger', w: 1 + ((i + j) % 3) })
      nodes[i].degree++
      nodes[j].degree++
    }
  }
  const byKind = {}
  for (const n of nodes) byKind[n.kind] = (byKind[n.kind] || 0) + 1
  return { revision: 'test-r1', nodes, edges, counts: { nodes: nodes.length, edges: edges.length, byKind, byEdge: { derived: 35, trigger: 35, domain: 0 }, isolated: 0, truncated: 0 } }
}

// 与真实记忆图同量级（两百来个节点、每点两条边）的压力图：全对斥力在慢帧下发散会直接炸成 NaN。
function makeStressGraph(count = 210) {
  const kinds = ['episode', 'episode', 'episode', 'topic', 'pref', 'habit', 'cap', 'cap', 'kn']
  const zones = ['cortex', 'cortex', 'limbic', 'limbic', 'nucleus', 'nucleus', 'engine', 'engine', 'archive']
  const nodes = []
  const edges = []
  for (let i = 0; i < count; i++) {
    const kind = kinds[i % kinds.length]
    nodes.push({ id: `s${i}`, kind, label: `压力光点 ${i}`, weight: kind === 'episode' ? 3.6 - (i % 5) * 0.32 : 1.5, zone: zones[i % zones.length], degree: 2, triggers: [] })
  }
  for (let i = 1; i < nodes.length; i++) {
    for (let step = 1; step <= 2; step++) {
      const j = step === 1 ? i - 1 : (i * 7 + 5) % i
      edges.push({ a: nodes[i].id, b: nodes[j].id, kind: step === 1 ? 'derived' : 'trigger', w: 1 + ((i + j) % 3) })
    }
  }
  return { revision: 'stress-r1', nodes, edges, counts: { nodes: nodes.length, edges: edges.length } }
}

const mod = loadClient()
assert.ok(mod && mod.__internals, 'client module loaded')
const { createBrainEngine, BrainView, edgeFlowSlices, labelBudget, labelChars, fitLabel, planLabels } = mod.__internals

let rafCb = null
globalThis.requestAnimationFrame = (cb) => { rafCb = cb; return 1 }
globalThis.cancelAnimationFrame = () => { rafCb = null }
let sharedClock = 0
function tick(n = 1) {
  for (let i = 0; i < n; i++) {
    const cb = rafCb
    assert.equal(typeof cb, 'function', '动画帧应已排期')
    rafCb = null
    sharedClock += 16.67
    cb(sharedClock)
  }
}
function newEngine(onPick) {
  const { canvas, listeners, draw } = makeCanvas()
  const eng = createBrainEngine(canvas, { onPick })
  assert.ok(eng, '引擎应创建成功')
  const graph = makeGraph()
  eng.setGraph(graph)
  return { eng, canvas, listeners, draw, graph }
}

const W = 1200, H = 620
const targetX = W * 0.5 - 90
const targetY = H * 0.5 - 40

test('默认全览：量真实投影轮廓，整张图装得下且铺满画布', () => {
  sharedClock = 0
  const { eng, draw } = newEngine()
  tick(180)
  const v = eng.getView()
  assert.ok(v.fitZoom > 1.05, `基准缩放应放大（实际 ${v.fitZoom}）`)
  assert.ok(v.fitExtentX <= targetX + 1.5, `横向不越界：${v.fitExtentX} <= ${targetX}`)
  assert.ok(v.fitExtentY <= targetY + 1.5, `纵向不越界：${v.fitExtentY} <= ${targetY}`)
  assert.ok(Math.max(v.fitExtentX / targetX, v.fitExtentY / targetY) > 0.97, '至少一个方向应贴到目标边界')
  assert.ok(v.fitZoom <= 4.5, '缩放有上限，不会被单个离群点撑爆')
  assert.ok(v.fitRadius > 0 && Number.isFinite(v.dist), '相机状态有效')
  assert.ok(draw.arcs > 100, '确实画出了光点')
  draw.texts.length = 0
  tick(1)
  assert.ok(draw.texts.length > 0, '默认只标少量重点节点（非空）')
  assert.ok(draw.texts.length <= 6, `默认标签不应糊成一片（实际 ${draw.texts.length} 条）`)
  eng.destroy()
})

test('连续慢帧（后台节流）：物理积分不发散，节点不出画布', () => {
  sharedClock = 0
  const { canvas } = makeCanvas()
  const eng = createBrainEngine(canvas, {})
  const graph = makeStressGraph()
  eng.setGraph(graph)
  tick(120) // 先按正常 60fps 走到稳定布局
  let worstOff = 0
  let worstFrame = -1
  for (let f = 0; f < 300; f++) {
    const cb = rafCb
    assert.equal(typeof cb, 'function', '动画帧应已排期')
    rafCb = null
    sharedClock += 50 // 每帧 50ms：相当于切到后台后长期只有 20fps 的慢帧
    cb(sharedClock)
    for (const n of graph.nodes) {
      const s = eng.getScreen(n.id)
      assert.ok(s && Number.isFinite(s.x) && Number.isFinite(s.y) && Number.isFinite(s.scale), `第 ${f} 帧节点 ${n.id} 的投影必须有限（实际 ${JSON.stringify(s)}）`)
      const out = Math.max(-s.x, s.x - W, -s.y, s.y - H)
      if (out > worstOff) { worstOff = out; worstFrame = f }
    }
    const v = eng.getView()
    assert.ok(Number.isFinite(v.fitRadius) && v.fitRadius < 30, `第 ${f} 帧布局半径应保持有界（实际 ${v.fitRadius}）`)
  }
  assert.equal(worstOff <= 0, true, `节点/连线不应跑出画布（最差第 ${worstFrame} 帧越界 ${worstOff.toFixed(1)}px）`)
  eng.destroy()
})

// 「有的显示有的不显示、放大也还是那几个」的根因是标签集合被写死成「权重 ≥3.5 的前 14 个」。
// 现在改成两层：条数由缩放倍数决定（远处少、放大后全放出来），密度由碰撞剔除兜底。
test('标签预算：全览时少、放大后递增，且始终有下限', () => {
  const fit = labelBudget(1)
  assert.ok(fit >= 3 && fit <= 6, `全览只留少量（实际 ${fit}）`)
  assert.ok(labelBudget(1.6) > fit, '放大 1.6 倍应多给一些')
  assert.ok(labelBudget(3) > labelBudget(1.6), '继续放大应继续增加')
  assert.ok(labelBudget(3) >= 30, `放到 3 倍时应接近「每个点都有名字」（实际 ${labelBudget(3)}）`)
  assert.equal(labelBudget(0.2), 3, '极度缩小时不低于下限 3')
  assert.ok(labelBudget(999) <= 4 * 16 * 16, '有上限，不会无限增长')
  assert.ok(labelChars(3) > labelChars(1), '放大后每个标签允许更长')
  assert.ok(labelChars(1) >= 12 && labelChars(99) <= 40, '字符上限被钳住')
})

test('标签截断：短名原样、长名补省略号', () => {
  assert.equal(fitLabel('短', 15), '短')
  assert.equal(fitLabel('一二三四五六七八九十一二三四五六', 10), '一二三四五六七八九…')
  assert.equal(fitLabel('', 15), '', '空标签不炸')
})

test('标签排布：不超预算、重叠就让位、选中/悬停不受限', () => {
  const measure = (t) => t.length * 7
  const cands = Array.from({ length: 8 }, (_, i) => ({
    text: `节点 ${i}`, fade: 1, sel: false, hov: false, fontPx: 11,
    score: 10 - i, lx: 10 + i * 90, ly: 40,
  }))
  const few = planLabels(cands, { budget: 2, charCap: 15, measure })
  assert.equal(few.length, 2, `预算 2 就只放 2 条（实际 ${few.length}）`)
  assert.equal(few[0].text, '节点 0', '按重要性取，先放权重最高的')

  const crowded = [0, 1, 2].map((i) => ({ text: `重合 ${i}`, fade: 1, fontPx: 11, score: 9 - i, lx: 20, ly: 60 + i * 2 }))
  const dedup = planLabels(crowded, { budget: 99, charCap: 15, measure })
  assert.equal(dedup.length, 1, `同一位置只留一条，其余跳过（实际 ${dedup.length}）`)

  const forced = planLabels(crowded.concat([{ text: '选中的', fade: 1, sel: true, force: true, fontPx: 12, score: 1, lx: 20, ly: 61 }]), { budget: 0, charCap: 15, measure, selected: 'n1' })
  assert.equal(forced.length, 1, '有选中项时只剩选中标签')
  assert.equal(forced[0].text, '选中的', '选中标签即使 budget=0 与位置重叠也照画')

  const long = planLabels([{ text: '一二三四五六七八九十', fade: 1, fontPx: 11, score: 1, lx: 5, ly: 30 }], { budget: 1, charCap: 6, measure })
  assert.equal(long[0].text, '一二三四五…', '按 charCap 截断')
})

test('标签只在屏幕内：锚点出画布的候选直接跳过（放大后不再排到画布外白占名额）', () => {
  const measure = (t) => t.length * 7
  const cands = [
    { text: '屏幕内', fade: 1, fontPx: 11, score: 9, lx: 300, ly: 200 },
    { text: '右边外', fade: 1, fontPx: 11, score: 99, lx: 5000, ly: 200 },
    { text: '上方外', fade: 1, fontPx: 11, score: 98, lx: 300, ly: -900 },
  ]
  const placed = planLabels(cands, { budget: 10, charCap: 15, measure, viewport: { w: 1200, h: 620 } })
  assert.deepEqual(placed.map((p) => p.text), ['屏幕内'], '只有画布内的点上名')
  const noViewport = planLabels(cands, { budget: 10, charCap: 15, measure })
  assert.equal(noViewport.length, 3, '不传视口时行为不变（纯函数默认不裁剪）')
})

test('标签重排有粘性：上一批留在 keep 里的点优先保留，避免每轮换一批名字（抖动来源）', () => {
  const measure = (t) => t.length * 7
  const cands = Array.from({ length: 6 }, (_, i) => ({
    text: `n${i}`, fade: 1, fontPx: 11, score: i === 5 ? 100 : i, lx: 10 + i * 120, ly: 80, id: `n${i}`,
  }))
  const first = planLabels(cands, { budget: 2, charCap: 15, measure })
  assert.deepEqual(first.map((p) => p.id), ['n5', 'n4'], '首次按重要性')
  const keep = new Set(first.map((p) => p.id))
  const second = planLabels(cands.filter((c) => c.id !== 'n5'), { budget: 2, charCap: 15, measure, keep })
  assert.deepEqual(second.map((p) => p.id), ['n4', 'n3'], 'keep 里的点有稳定加成，只补一个空位')
})

test('放大后挂名字的点确实变多（端到端：全览 → 滚到最大）', () => {
  sharedClock = 0
  const { eng, draw, listeners } = newEngine()
  tick(180)
  draw.texts.length = 0
  tick(1)
  const atFit = draw.texts.length
  for (let i = 0; i < 100; i++) listeners.wheel({ deltaY: -1200, deltaMode: 0, preventDefault() {} })
  tick(30)
  draw.texts.length = 0
  tick(1)
  const zoomed = draw.texts.length
  assert.ok(zoomed > atFit, `放大后应增加（全览 ${atFit} → 放大 ${zoomed}）`)
  assert.ok(zoomed <= 40, `即便放到最大也不会糊满屏（实际 ${zoomed}）`)
  eng.destroy()
})

// 视觉质量的第一性原理：一条边如果自己会亮，就不该再长出一个新形状。
// 旧实现每条突触挂一颗奔跑光点，383 条边 = 383 个高对比小圆，图必然"又多又密"。
test('突触流光：亮带首尾相接、头亮尾暗、全部落在连线内', () => {
  const segs = edgeFlowSlices(0.6)
  assert.equal(segs.length, 5, '默认切成 5 段')
  assert.ok(segs[0].t0 >= 0, '起点不越界')
  assert.ok(segs[segs.length - 1].t1 <= 1, '终点不越界')
  for (let i = 1; i < segs.length; i++) {
    assert.ok(Math.abs(segs[i].t0 - segs[i - 1].t1) < 1e-9, `第 ${i} 段应与前一段首尾相接`)
    assert.ok(segs[i].alpha > segs[i - 1].alpha, '越靠近头部越亮')
  }
  assert.ok(segs[segs.length - 1].alpha > 0.9, '头部亮度接近满值')
  assert.ok(segs[0].alpha < 0.45, '尾巴必须暗，否则又变成一条整亮线')
  // 贴边走：裁到画布内而不是绕回另一端（连线不闭环）
  const head = edgeFlowSlices(0.05)
  assert.equal(head[0].t0, 0, '头部贴边时尾巴裁到 0')
  assert.ok(head.every((s) => s.t1 <= 1 && s.t0 >= 0), '贴边时区间仍在 [0,1]')
  assert.deepEqual(edgeFlowSlices(1), edgeFlowSlices(0), '参数取模：1 与 0 是同一位置')
})

test('突触不再撒光点：同一张图，会流动的边与不动的边填充数一致', () => {
  // 对照组与实验组只差边的 kind：'domain' 的边从不流动，'derived' 的边要流动。
  // 节点位置、条数、粗细全都相同，所以「填充」只要多出来，就一定来自那条边自己新添的形状。
  const countFills = (kind) => {
    sharedClock = 0
    const { canvas, draw } = makeCanvas()
    const eng = createBrainEngine(canvas, { onPick: () => {} })
    const g = makeGraph()
    for (const e of g.edges) e.kind = kind
    eng.setGraph(g)
    draw.fills = 0
    tick(24)
    const n = draw.fills
    eng.destroy()
    return n
  }
  const domain = countFills('domain')
  const derived = countFills('derived')
  assert.ok(domain > 0, '节点本身仍有填充')
  assert.ok(Math.abs(derived - domain) <= 2, `流光边不该多出填充（不动 ${domain} / 流动 ${derived}）`)
})

test('空闲自动旋转很慢；鼠标移入画布再降一档', () => {
  sharedClock = 0
  const { eng, listeners } = newEngine()
  tick(180)
  const free = eng.getView().rotateY
  assert.ok(free - 0.42 > 0.03 && free - 0.42 < 0.08, `空闲转速应约 0.0003 rad/帧（实际 ${free - 0.42}）`)
  listeners.pointermove({ clientX: 500, clientY: 300 })
  const before = eng.getView().rotateY
  tick(60)
  const after = eng.getView().rotateY
  const delta = after - before
  assert.ok(delta > 0 && delta < 180 * 0.0003, `鼠标在图上时应更慢（实际 60 帧 ${delta} rad）`)
  eng.destroy()
})

test('聚焦：自动转向镜头、居中、放大且永远最后绘制（在最前面）', () => {
  sharedClock = 0
  const { eng } = newEngine()
  tick(120)
  const targetId = 'n1'
  assert.equal(eng.focusNode(targetId), true)
  tick(220)
  const v = eng.getView()
  assert.equal(v.focusId, targetId)
  assert.equal(v.selected, targetId)
  assert.ok(Math.abs(v.zoom - 3.6) < 0.06, `聚焦应放大到 3.6 倍（实际 ${v.zoom}）`)
  const sp = eng.getScreen(targetId)
  // 节点物理落位与相机自适应会互相追赶，允许 1% 画布内的微小残差。
  assert.ok(Math.abs(sp.x - W / 2) < W * 0.01, `横向应居中（x=${sp.x}，中心 ${W / 2}）`)
  assert.ok(Math.abs(sp.y - H / 2) < H * 0.01, `纵向应居中（y=${sp.y}，中心 ${H / 2}）`)
  const order = eng.getDrawOrder()
  assert.equal(order.length, 36)
  assert.equal(order[order.length - 1], targetId, '选中目标必须排在绘制顺序最后（最上层）')
  assert.ok(order[0] !== targetId)
  eng.destroy()
})

test('清空聚焦/双击：回到全览朝向与 1 倍缩放，并重新铺满', () => {
  sharedClock = 0
  const picked = []
  const { eng, listeners } = newEngine((id) => picked.push(id))
  tick(120)
  eng.focusNode('n2')
  tick(90)
  assert.ok(eng.getView().zoom > 3)
  listeners.dblclick({ preventDefault() {} })
  tick(200)
  const v = eng.getView()
  assert.equal(v.focusId, null)
  assert.equal(v.selected, null)
  assert.equal(v.hovered, null)
  assert.ok(Math.abs(v.zoom - 1) < 0.02, `双击应回到 1 倍缩放（实际 ${v.zoom}）`)
  // 回到默认朝向之后空闲自动旋转会立即恢复，所以允许从 0.42 起的缓慢正向漂移。
  assert.ok(v.rotateY >= 0.42 - 0.01 && v.rotateY < 0.42 + 0.06, `双击应回到默认朝向（实际 ${v.rotateY}）`)
  assert.ok(v.fitExtentY <= targetY + 2, '回到全览后仍完整可见')
  assert.ok(picked.includes(null), '双击应通知组件清除选中详情')
  eng.destroy()
})

test('拖拽：先过 4px 抖动阈值，转得慢，拖后不误触点击', () => {
  sharedClock = 0
  const picked = []
  const { eng, listeners, canvas } = newEngine((id) => picked.push(id))
  tick(180)
  const start = eng.getView().rotateY
  listeners.pointerdown({ clientX: 100, clientY: 100, pointerType: 'mouse', button: 0 })
  listeners.pointermove({ clientX: 102, clientY: 100 })
  assert.equal(eng.getView().rotateY, start, '2px 的抖动不应旋转画面')
  assert.equal(canvas.dataset.dragging, 'false')
  listeners.pointermove({ clientX: 200, clientY: 100 })
  assert.equal(canvas.dataset.dragging, 'true')
  const delta = eng.getView().rotateY - start
  assert.ok(delta > 0.35 && delta < 0.5, `100px 拖拽应只转约 0.42 rad（实际 ${delta}）`)
  listeners.pointermove({ clientX: 210, clientY: 100 })
  assert.ok(Math.abs(eng.getView().rotateY - start - 0.462) < 0.03)
  listeners.pointerup({ clientX: 210, clientY: 100 })
  assert.equal(canvas.dataset.dragging, 'false')
  assert.equal(picked.length, 0, '拖拽松手不应当成点击')
  eng.destroy()
})

test('点击光点：命中即聚焦并通知组件；点空白处取消选中回全览', () => {
  sharedClock = 0
  const picked = []
  const { eng, listeners } = newEngine((id) => picked.push(id))
  tick(180)
  const sp = eng.getScreen('n0')
  assert.ok(sp && sp.x > 0 && sp.x < W && sp.y > 0 && sp.y < H)
  listeners.pointerdown({ clientX: sp.x, clientY: sp.y, pointerType: 'mouse', button: 0 })
  listeners.pointerup({ clientX: sp.x, clientY: sp.y })
  assert.equal(picked.length, 1)
  assert.ok(picked[0])
  assert.equal(eng.getView().focusId, picked[0])
  assert.equal(eng.getView().selected, picked[0])
  // 点画布角落空白处（远离任何光点）
  eng.focusNode(null)
  tick(2)
  listeners.pointerdown({ clientX: 5, clientY: 5, pointerType: 'mouse', button: 0 })
  listeners.pointerup({ clientX: 5, clientY: 5 })
  eng.focusNode(picked[1] || 'n0')
  tick(1)
  listeners.pointerdown({ clientX: 5, clientY: 5, pointerType: 'mouse', button: 0 })
  listeners.pointerup({ clientX: 5, clientY: 5 })
  assert.equal(picked[picked.length - 1], null, '点空白应通知组件清除选中')
  assert.equal(eng.getView().selected, null)
  eng.destroy()
})

test('滚轮：缩放连续且被钳制；聚焦态接管时清掉聚焦目标', () => {
  sharedClock = 0
  const { eng, listeners } = newEngine()
  tick(120)
  listeners.wheel({ deltaY: -120, deltaMode: 0, preventDefault() {} })
  const up = eng.getView().zoom
  assert.ok(up > 1.1 && up < 1.2, `滚一格应放大到约 1.14（实际 ${up}）`)
  for (let i = 0; i < 100; i++) listeners.wheel({ deltaY: -1200, deltaMode: 0, preventDefault() {} })
  assert.equal(eng.getView().zoom, 5.5, '放大有上限 5.5')
  for (let i = 0; i < 200; i++) listeners.wheel({ deltaY: 1200, deltaMode: 0, preventDefault() {} })
  assert.equal(eng.getView().zoom, 0.6, '缩小有下限 0.6')
  eng.focusNode('n3')
  tick(20)
  assert.equal(eng.getView().focusId, 'n3')
  listeners.wheel({ deltaY: 120, deltaMode: 0, preventDefault() {} })
  assert.equal(eng.getView().focusId, null, '手动缩放后交还控制权给用户')
  eng.destroy()
})

// ---- BrainView 真实组件树（无浏览器；React 替身保留可读的 state 与事件）----
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) }),
  useEffect: () => {},
  useRef: (init) => ({ current: init ?? null }),
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
  useState: () => [null, () => {}]
}
function renderTree(node, depth = 0) {
  if (depth > 40) throw new Error('组件树过深')
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map((n) => renderTree(n, depth + 1))
  if (typeof node.type === 'function') return renderTree(node.type({ ...(node.props || {}) }), depth + 1)
  return { tag: node.type, props: node.props, children: node.children.map((c) => renderTree(c, depth + 1)) }
}
function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const n of node) findAll(n, pred, out); return out }
  if (pred(node)) out.push(node)
  for (const c of node.children || []) findAll(c, pred, out)
  return out
}
const brainT = (k) => ({
  'brain.needQuery': '再输入 1 个字就开始查找',
  'brain.searching': '正在查找“{q}”…',
  'brain.noMatch': '没有找到与“{q}”对应的光点',
  'brain.match': '找到 {n} 个相关光点 · 正在展示第 {i} 个',
  'brain.prev': '上一个', 'brain.next': '下一个', 'brain.legend': '光点图例', 'brain.hint': 'hint'
}[k] || k)
function renderBrain(props, hitIndex = 0) {
  const graph = makeGraph()
  const initial = [graph, null, null, null, hitIndex]
  let cursor = 0
  const pending = {}
  const react = {
    ...fakeReact,
    useState: (init) => {
      const i = cursor++
      const v = i < initial.length ? initial[i] : (typeof init === 'function' ? init() : init)
      return [v, (next) => { pending[i] = typeof next === 'function' ? next(v) : next }]
    }
  }
  const m = loadClient(react)
  const tree = renderTree(fakeReact.createElement(m.__internals.BrainView, { t: brainT, ...props }))
  return { tree, pending }
}
const statusOf = (tree) => findAll(tree, (n) => n.props && n.props['data-testid'] === 'brain-search-status')[0]

test('BrainView 搜索状态：提示 / 查找中 / 无命中 / 多命中（去重、上一个/下一个循环）', () => {
  assert.equal(typeof BrainView, 'function')
  // 1 个字：提示继续输入
  let r = renderBrain({ query: '记' })
  let st = statusOf(r.tree)
  assert.equal(st.props['data-state'], 'hint')
  assert.ok(JSON.stringify(st.children).includes('再输入 1 个字就开始查找'), JSON.stringify(st.children))
  // 请求进行中：显示查找中，旧画面不动（不显示 found/none）
  r = renderBrain({ query: '记忆', hits: [{ id: 'n0' }], searching: true })
  st = statusOf(r.tree)
  assert.equal(st.props['data-state'], 'searching')
  assert.ok(JSON.stringify(st.children).includes('正在查找“记忆”…'))
  // 有命中：去重、过滤图中不存在的 id，并带上一个/下一个
  r = renderBrain({ query: '记忆', hits: [{ id: 'n0' }, { id: 'n0' }, { id: 'n1' }, { id: 'missing' }] })
  st = statusOf(r.tree)
  assert.equal(st.props['data-state'], 'found')
  assert.ok(JSON.stringify(st.children).includes('找到 2 个相关光点 · 正在展示第 1 个'))
  let buttons = findAll(st, (n) => n.tag === 'button')
  assert.deepEqual(buttons.map((b) => b.props['aria-label']), ['上一个', '下一个'])
  assert.equal(buttons[0].props.type, 'button')
  // 下一个：0 → 1；再下一个：1 → 0（循环）
  buttons[1].props.onClick()
  assert.equal(r.pending[4], 1)
  r = renderBrain({ query: '记忆', hits: [{ id: 'n0' }, { id: 'n1' }] }, 1)
  st = statusOf(r.tree)
  assert.ok(JSON.stringify(st.children).includes('正在展示第 2 个'))
  buttons = findAll(st, (n) => n.tag === 'button')
  buttons[1].props.onClick()
  assert.equal(r.pending[4], 0, '下一个在末尾应回到第一个')
  r = renderBrain({ query: '记忆', hits: [{ id: 'n0' }, { id: 'n1' }] }, 0)
  st = statusOf(r.tree)
  buttons = findAll(st, (n) => n.tag === 'button')
  buttons[0].props.onClick()
  assert.equal(r.pending[4], 1, '上一个在开头应回到最后一个')
  // 单命中：不渲染翻页按钮
  r = renderBrain({ query: '唯一', hits: [{ id: 'n0' }, { id: 'n0' }] })
  st = statusOf(r.tree)
  assert.equal(st.props['data-state'], 'found')
  assert.ok(JSON.stringify(st.children).includes('找到 1 个相关光点'))
  assert.equal(findAll(st, (n) => n.tag === 'button').length, 0)
  // 两个及以上字符但零命中：明确无结果
  r = renderBrain({ query: '不存在', hits: [] })
  st = statusOf(r.tree)
  assert.equal(st.props['data-state'], 'none')
  assert.ok(JSON.stringify(st.children).includes('没有找到与“不存在”对应的光点'))
  // 清空输入：没有搜索状态胶囊，图例仍完整
  r = renderBrain({ query: '' })
  assert.equal(statusOf(r.tree), undefined)
  const legend = findAll(r.tree, (n) => n.props && n.props.className === 'dml-brain-legend')[0]
  assert.ok(legend, '图例存在')
  assert.equal(findAll(legend, (n) => n.tag === 'svg').length, 6, '六类各有一个手绘 SVG 图例符号')
  assert.equal(findAll(legend, (n) => n.tag === 'circle').length > 0 && findAll(legend, (n) => n.tag === 'path').length > 0, true, '圆与菱形都用上了')
  const html = JSON.stringify(legend)
  for (const color of ['#58bdf7', '#35d8a2', '#ff9d45']) assert.ok(html.toLowerCase().includes(color), `图例缺颜色 ${color}`)
})

test('使用度 · 亮度：heat 决定明暗（布局与尺寸不变），缺字段按中性处理', () => {
  const build = (heat) => {
    const { canvas, draw } = makeCanvas()
    const eng = createBrainEngine(canvas, {})
    const g = makeGraph()
    if (heat !== undefined) for (const n of g.nodes) n.heat = heat
    eng.setGraph(g)
    sharedClock = 0
    tick(4)
    const sum = draw.haloAlpha
    const radii = draw.arcs
    assert.ok(draw.haloFills > 0, '外晕阶段必须真的画到了（否则这个读数没意义）')
    eng.destroy()
    return { sum, radii }
  }
  const hot = build(1)
  const cold = build(0)
  const neutral = build(undefined)
  assert.ok(cold.sum > 0, 'heat=0 也要画出来（暗，不等于消失）')
  assert.ok(hot.sum > cold.sum * 1.8, `heat=1 必须明显更亮：${hot.sum.toFixed(1)} vs ${cold.sum.toFixed(1)}`)
  assert.ok(neutral.sum > cold.sum && neutral.sum < hot.sum, '缺字段应落在两端之间：旧图外观不变')
  assert.equal(hot.radii, cold.radii, '亮度不改变几何：圆的数量必须一致')
})

test('使用度 · 图例：尺寸/亮度两条说明在场，且不多塞 SVG', () => {
  const r = renderBrain({ query: '' })
  const legend = findAll(r.tree, (n) => n.props && n.props.className === 'dml-brain-legend')[0]
  assert.ok(legend, '图例存在')
  const subs = findAll(legend, (n) => n.props && n.props.className === 'dml-brain-legend-sub')
  assert.equal(subs.length, 2, '两条刻度说明：尺寸与亮度')
  for (const s of subs) assert.ok(JSON.stringify(s.children).length > 2, '说明不能是空行')
  assert.equal(findAll(legend, (n) => n.tag === 'svg').length, 6, '六类图例符号数量不变')
})

for (const [status, name, detail] of results) {
  console.log(`${status}  ${name}${detail ? `\n${detail}` : ''}`)
}
console.log(`\n${passed}/${results.length} PASS`)
if (passed !== results.length) process.exitCode = 1
