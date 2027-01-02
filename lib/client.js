/* dsh-memory-spark 客户端入口（08-ui-spec §3.2）。
 *
 * 两个入口，共用同一个 MemoryPanel：
 *   - settings.section（order 24）：设置页里的卡片形态（variant 'settings'）；
 *   - sidebar.panellist + main（order 40）：侧边栏图标 + 整页面板（variant 'page'）。
 *
 * 纪律：
 *   1) 不 import 任何 Harness Client 包（React 只经 require('react')），组件全自写，类名前缀 dml-/dsh-memory-spark-；
 *   2) 不 body.appendChild / createPortal / iframe；装饰层是根节点绝对定位子元素；
 *   3) 所有副作用（样式、locale ×2、槽注册）都有 disposer；locale.register 用 ctx.effect 包住；
 *   4) 只 fetch 宿主 /memory-api/* 端点，不读 localStorage 存业务数据，不订阅任何 session/event 流。
 */
window.__ModuleLoader__.load({
  id: 'dsh-memory-spark',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useMemo, useCallback } = React
    const NS = 'dsh-memory-spark'
    const CSS_ID = 'dsh-memory-spark-style'
    const API = '/memory-api'
    const CLIENT_HEADER = 'x-dsh-memory-client'
    // v3.4：统计页可见时的快轮询间隔 —— 一次能力复用落盘后，界面数字要在 ≤3s 内自己变，
    // 不能等用户手动切 tab 或重开面板（这是「节省不实时」的直接修复点）。
    const STATS_TICK_MS = 3000
    // 快通道与 8s 主轮询共用一个数据源：刚被任一路拉过就在这个窗口内跳过，避免同秒重复请求。
    const STATS_FRESH_MS = 2000

    /* ------------------------------------------------------------------ 文本工具（§2.6） */

    const WIDE_RE = /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/
    const isWide = (ch) => (WIDE_RE.test(ch) ? 2 : 1)
    function truncateWidth(s, cols = 80) {
      let w = 0
      let out = ''
      for (const ch of String(s ?? '')) {
        w += isWide(ch)
        if (w > cols) return out + '…'
        out += ch
      }
      return out
    }
    function relTime(iso, locale, now = Date.now()) {
      if (!iso) return ''
      const t = Date.parse(iso)
      if (!Number.isFinite(t)) return ''
      const diff = Math.round((t - now) / 1000)
      const abs = Math.abs(diff)
      try {
        const rtf = new Intl.RelativeTimeFormat(locale || 'zh-CN', { numeric: 'auto' })
        if (abs < 60) return rtf.format(diff, 'second')
        if (abs < 3600) return rtf.format(Math.round(diff / 60), 'minute')
        if (abs < 86400) return rtf.format(Math.round(diff / 3600), 'hour')
        if (abs < 604800) return rtf.format(Math.round(diff / 86400), 'day')
      } catch { /* 老引擎 fallback */ }
      try { return new Date(t).toLocaleDateString(locale || 'zh-CN') } catch { return '' }
    }

    /* ------------------------------------------------------------------ 字典（§5.1） */

    const zh = {
      'section.label': '记忆',
      // 侧边栏面板名（sidebar.panellist 的 label）——和设置页同一份记忆，
      // 只是换了个入口：侧栏点开即整页面板，设置里保留原卡片形态。
      'sidebar.label': '记忆',
      'hud.title': 'MEMORY',
      'hud.sub': '长期记忆区',
      // t47c：缩写对新人不可读，HUD 直接用中文标签；缩写留在 title 里备查。
      'hud.ep': '情节',
      'hud.pr': '偏好',
      'hud.kn': '知识',
      'hud.hit': '命中',
      'hud.epHint': '归档沉淀的情节条数（EP）',
      'hud.prHint': '长期偏好条数（PR）',
    'hud.knHint': '领域知识条数（KN）',
    // v1.1.8 ②③：证据闭环与门槛代价 —— 两个「诚实指标」，别只看命中数
    'hud.prov': '可追溯',
    'hud.provHint': '有会话出处的知识 / 知识总条数（点开知识 tab 可看每条的出处）',
    'hud.gate': '拦',
    'hud.gateHint': '最近一次召回被证据门槛拦下的候选条数（只在配置里开了 evidenceMinTokens 才有）',
      'hud.hitHint': '最近一次开场召回注入的条数（HIT）',
      'hud.saved': '累计节省',
      'hud.cny': '¥',
      'hud.reuse': '复用',
      'hud.savingsHint': '按能力脚本重写成本保守估算；人民币按约 4 元/百万 token 折算',
      'switch.on': 'AUTO 开',
      'switch.off': 'AUTO 关',
      'switch.aria': '自动记忆主开关：开启后开场自动召回、归档自动学习',
      'switch.hint': '关闭后不自动召回、不学习新归档；数据保留，手动工具仍可用',
      'paused.title': '已暂停',
      'paused.desc': '自动召回与归档学习已暂停。数据全部保留，memory_search / memory_read / memory_correct / memory_rebuild 手动调用仍可用。',
      'search.placeholder': '搜记忆 / 偏好 / 触发词',
      'search.brain.placeholder': '输入至少 2 个字，自动放大并定位到对应光点',
      'seg.all': '全部',
      'seg.pref': '偏好',
      'seg.ep': '情节',
  'seg.cap': '技能',
  'seg.kn': '知识',
    'seg.recent': '最近',
    'browse.empty': '这一类还没有记录',
      'hud.root.custom': 'ROOT 自定义',
      'hud.root.default': 'ROOT 默认',
      'footer.caps': '技能',
      'intro.on': '自省开',
      'intro.off': '自省关',
      'intro.hint': '开启后检索会扫描记忆正文中出现的 CSS 变量、端点与路径（只读，不改记忆）',
      'stale.warn': '记忆里提到的目录已不存在：',
      'indexes.stale': '索引过期 · 重建',
      'indexes.staleHint': '触发词索引比记忆文件旧，点击重建（检索时也会自动懒修复）',
      'indexes.error': '索引读取失败',
      'indexes.errorHint': '这些索引文件读不到，重建无效；面板每轮刷新会自动重试读取，也可检查文件权限或占用',
      'drawer.howto': '使用方法',
      'drawer.scripts': '脚本',
      'drawer.script.loading': '读取中…',
      'drawer.capmeta': '版本',
  'root.move': '更换位置',
  'root.panel.title': '更换记忆目录',
  'root.panel.placeholder': 'C:\\Users\\你\\memory-new',
  'root.panel.check': '校验路径',
  'root.panel.checking': '校验中…',
  'root.panel.ok': '路径可用（可写、非系统目录、非嵌套）',
  'root.panel.migrate': '确认迁移',
  'root.panel.migrating': '迁移中…',
    'root.panel.keep': '迁移会把全部已有记忆复制到新位置并逐项校验，成功后由新位置接管；旧位置会整体改名为备份文件夹（旧路径不再存在、不再保存记忆数据）。',
  'root.panel.done': '已迁移到：',
    'root.panel.restart': '新位置已接管记忆；刷新面板即可看到新根。',
    'root.panel.backup': '旧位置已改名备份：',
    'root.panel.keepFailed': '提示：旧位置改名失败，旧目录仍留在磁盘上；请手动把它移走或删除，确保只有新位置被使用。',
  'root.panel.cancel': '取消',
  'root.panel.close': '关闭',
  'toast.opened': '已在文件管理器中打开：',
  'toast.failed': '操作失败：',
  'root.moving': '迁移中…',
      'empty.title': '还没有记忆。第一次任务归档后自动生成。',
      'empty.sub': '归档 → 自动摘录 → 开场自动召回',
      'error.retry': '重试',
      'error.details': '详情',
      'drawer.close': '关闭',
      'drawer.value': '当前值',
      'drawer.summary': '摘要',
      'drawer.triggers': '触发词',
'drawer.chain': '覆盖链',
  'drawer.why': '为什么命中',
  'why.score': '得分',
  'why.trigger': '触发词',
  'why.title': '标题',
  'why.tag': '标签',
  'why.scope': '作用域',
  'why.domain': '领域',
  'why.class': '问题类',
  'why.param': '参数',
      'drawer.archivedAt': '归档时间',
      'drawer.openMd': '查看归档 md',
      'drawer.expand': '展开',
      'drawer.collapse': '收起',
      'drawer.hint': '改变主意时直接告诉我，我会用 memory_correct 更新',
      'drawer.knMethod': '方法',
      'drawer.knWeights': '参数权重',
      'drawer.knReviews': '复盘历史',
      'drawer.knVersions': '版本',
      'footer.rebuild': '重建索引',
      'footer.confirm': '确认重建？',
      'footer.reveal': '打开记忆目录',
      'footer.hard': '同时清空派生索引（从 manifest 重建）',
      'footer.status': 'last rebuild',
      'footer.queue': '队列',
      'footer.archived': 'last archive',
  'footer.none': '—',
      'tab.overview': '概览',
      'vg.skipped': '已跳过 {n} 个低价值会话',
      'vg.view': '查看',
      'vg.title': '低价值会话（未写入记忆）',
      'vg.note': '被跳过的会话不写记忆；如需补归档，用 memory_rebuild replay。',
      'vg.reason.social': '纯寒暄/致谢',
      'vg.reason.image-only': '仅图片',
      'vg.reason.no-signal': '无任务/产出/偏好信号',
  'tab.skills': '技能',
  'tab.knowledge': '知识',
  'tab.forgotten': '已遗忘',
  'forgotten.kind.ep': '记忆情节',
  'forgotten.kind.pref': '偏好',
  'forgotten.kind.habit': '习惯',
  'forgotten.kind.cap': '能力',
  'forgotten.kind.kn': '知识',
  'forget.button': '手动遗忘此条',
  'forget.confirmTitle': '确认遗忘这条{type}？',
  'forget.confirmDesc': '它会立即退出检索、自动注入、浏览和统计，并进入「已遗忘」；之后仍可恢复。不是彻底擦除磁盘文件。',
  'forget.epScope': '只遗忘这条情节本身，不会自动遗忘已从它提炼出的能力和知识；如需一并清理，请分别遗忘。',
  'forget.confirmBtn': '确认遗忘',
  'forget.cancel': '先不忘',
  'forget.busy': '正在遗忘…',
  'forget.done': '已遗忘「{title}」，可在「已遗忘」中恢复',
  'forget.failed': '遗忘失败：',
  'forgotten.hint': '这里只列出手动遗忘的条目；它们已退出检索、自动注入和统计，可随时恢复到活跃记忆。',
  'forgotten.empty': '还没有手动遗忘的条目。打开任意记忆、能力或知识的详情，即可逐条清理。',
  'forgotten.at': '遗忘于',
  'forgotten.restore': '恢复',
  'forgotten.restoring': '恢复中…',
  'forgotten.restored': '已恢复「{title}」',
  'forgotten.restoreFailed': '恢复失败：',
  'forgotten.note': '可恢复遗忘 ≠ 安全擦除：原始版本仍保留在本机磁盘，恢复会回到活跃记忆。',
  'tab.brain': '缸中之脑',
  'brain.sub': '记忆神经系统 · 实时投影',
  'brain.nodes': '神经元',
  'brain.edges': '突触',
  'brain.synced': '同步',
  'brain.waiting': '正在连接神经基质…',
  'brain.empty': '记忆区还没有神经元：先聊几轮，或跑一次重建。',
  'brain.fail': '神经基质连接失败',
  'brain.legend': '光点图例',
  'brain.lgAll': '全部',
  'brain.lgFilter': '只看这一类（再点一次回到全部）',
  'brain.lgShowing': '只看 {k}：{n} 个光点',
  'brain.hint': '按住左键慢慢拖动旋转 · 滚轮缩放 · 双击回到全览 · 点击光点看详情 · 点图例只看一类',
  'brain.needQuery': '再输入 1 个字就开始查找',
  'brain.searching': '正在查找“{q}”…',
  'brain.noMatch': '没有找到与“{q}”对应的光点',
  'brain.match': '找到 {n} 个相关光点 · 正在展示第 {i} 个',
  'brain.prev': '上一个',
  'brain.next': '下一个',
  'brain.pick': '选中',
  'brain.degree': '连接',
  'brain.isolated': '尚未连接',
  'brain.edge.derived': '因果',
  'brain.edge.trigger': '共现',
  'brain.edge.domain': '同类',
  'brain.kind.episode': '情节',
  'brain.kind.topic': '话题',
  'brain.kind.pref': '偏好',
  'brain.kind.habit': '习惯',
  'brain.kind.cap': '技能',
  'brain.kind.kn': '知识',
  'brain.legendSize': '越大 · 被用得越多',
  'brain.legendHeat': '越亮 · 最近还在用',
  'brain.tipUse': '被读开 {r} 次 · 被注入 {c} 次',
  'brain.tipSaved': '累计净省 {t} tokens',
  'tabs.label': '记忆视图',
  'adv.toggle': '高级',
  'adv.hint': '维护与诊断（重建索引 / 自省 / 统计）',
  'adv.stats': '统计',
  // v3.3：统计 tab —— 调用流水/门控/节省都从概览前台搬到这里
  'tab.stats': '统计',
  'st.sub': '记忆用得怎么样？先看结论和三个数，细节都在下方明细里。',
  'st.sumLead': '累计 {n} 次调用',
  'st.today': '今日',
  'st.total': '累计调用',
  'st.recall': '自动召回',
  'st.hit': '用上',
  'st.miss': '没找到',
  'st.tool': '记忆工具',
  // v3.14（t3）：「工具」到底指什么，必须写清楚——否则用户只会看到一个莫名的数字
  'st.toolHint': '助手主动翻找记忆的次数：查询、读取、写入、整理都各算一次；它和自动想起是两回事',
  'st.injected': '近 {d} 天注入 {n} tok',
  'st.times': '{n} 次',
  'st.days': '近 {n} 天',
  'st.legendRecall': '用上',
  'st.legendMiss': '没找到',
  'st.legendTool': '工具',
  'st.recallChart': '自动想起（每次带入算一次：用上 / 没找到）',
  'st.toolChart': '助手主动翻找（单独统计，不和上面相加）',
  'st.hitRate': '用上率 {n}%',
  'st.recallNote': '用上 = 这轮真的把记忆带进了对话；没找到 = 系统找过，但没有可用的记忆。两者相加就是自动想起的总次数。',
  'st.toolNote': '助手主动翻找记忆的次数，包括查询、读取、写入和整理；它和自动想起是两回事，所以分开画两条。',
  'st.toolsTitle': '工具调用排行',
  'st.toolsEmpty': '还没有工具调用记录。用一次 memory_search / memory_read 就会出现在这里。',
  'st.toolCount': '次数',
  'st.toolAvg': '均耗时',
  'st.toolFail': '失败',
  'st.missTitle': '未命中查询',
  'st.missEmpty': '没有未命中记录',
  'st.savedNote': '按能力脚本重写成本保守估算（4 字符/token，单价约 4 元/百万 token）',
  // v3.7（t21）：节省卡片；v3.13 三分法账目；v3.14（t3）重写成一张能对上的清单
  'savings.title': '节省',
  'savings.unit': 'tok',
  'savings.range': '口径',
  'savings.byDay': '日',
  'savings.byWeek': '周',
  'savings.byMonth': '月',
  'savings.empty': '暂无分桶数据：能力被复用的次数记下来后，这里会按日/周/月显示',
  'savings.ledger.capHead': '能力账（一次性发生）',
  'savings.ledger.taxHead': '召回账（每轮发生）',
  'savings.ledgerOneOff': '能力复用节省',
  'savings.ledgerLoad': '减：载入能力脚本',
  'savings.ledgerNetCap': '能力账净收益',
  'savings.ledgerTax': '自动召回注入税',
  'savings.ledgerInjected': '注入合计',
  'savings.eqNetCap': '= {a} − {b}',
  'savings.eqInjected': '= {a} + {b}',
  // v3.14：原写法「节省 ÷ 税 = ×10.355」把比值和乘号混在一句里，读起来还是绕。
  // 换成一句能直接读的话：倍数放在句子里，而不是等式右边挂个 ×。
  'savings.payback': '复用节省是召回税的 {x} 倍',
      'savings.paybackHint': '倍数 = 节省 ÷ 税，大于 1 倍才划算',
  'savings.oneOffSub': '{n} 次复用 · {cny}',
  'savings.orphanNote': '另有 {n} 指向已删除能力，未计入',
  'savings.taxSub': '{n} 次召回注入；其中 {e} tok 由 {r} 条未记 token 的召回按字符估算',
  'savings.taxSubExact': '{n} 次召回注入',
  'savings.unrecorded': '{n} 条召回连字符数都没记（未计入）',
  'savings.injectedSub': '召回税 {a} + 能力载入 {b}',
  'savings.colInjected': '注入',
  'savings.colSaved': '节省',
  'savings.colTax': '税',
  'savings.colLoad': '载入',
  'savings.oneOffHelp': '同一个能力脚本第二次用到时，不用再把脚本全文重写一遍，省下的那部分 token',
  'savings.loadHelp': '把能力脚本读进上下文的那一次开销（一次性，不逐轮重复）',
  'savings.taxHelp': '每轮自动注入记忆时，随上下文一起送进模型的 token；只要发生注入就会产生，逐轮重复',
      'savings.injectedHelp': '上下文负担 = 召回税 + 能力载入；载入在两本账里各记一次（这边算负担，上面算成本），所以两个总数不能互相加减',
  'savings.glossary': '术语：召回税 = 每轮注入记忆随上下文送进模型的 token（逐轮重复）；能力载入 = 把脚本读进上下文的一次性开销；能力复用节省 = 同一脚本没再重写而省下的一次性成本。',
  'savings.tableNote': '注入 = 召回税 + 能力载入；节省 = 能力复用的一次性收益。两本账各自成立，不相减。',
  'savings.acc.note': '税每轮都在发生，节省只发生一次：两本账不相减，也不相加成一个「净省」。',
  'savings.fallbackNote': '后端还没给出三分法账目（旧快照）：这里只报总数，不做任何相减。',
  // t27（F9b）：遗忘状态 —— 只做标注、不做删除；措辞里不许出现「建议删除」
  'fog.title': '遗忘状态',
  'fog.hint': '记忆不会自己消失：久未复用的只是降权，更久才归档，归档后内容仍在。',
  'fog.expiring': '即将降权',
  'fog.archived': '已归档',
  'fog.neverUsed': '从未被复用',
  'fog.decayHint': '≥{n} 天没被读过 → 排序分 ×{f}',
  'fog.archiveHint': '≥{n} 天没被用过 → 移出检索（可恢复）',
  'fog.neverUsedHint': '建好后一次都没被读过或召回；可能是你特意留的参考',
  'fog.tier.active': '正常',
  'fog.tier.expiring': '即将降权',
  'fog.tier.archive': '已归档',
  'fog.reason.active': '最近有使用记录',
  'fog.reason.expiring': '{n} 天没被看过，排序权重已打折',
  'fog.reason.archive': '{n} 天没被用过，已移出检索，内容还在',
  'fog.reason.episode': '老会话不归档，只是不再算作近期',
  'fog.lastUsed': '上次使用',
  'fog.rowAge': '{n} 天前',
  'fog.rowNever': '从未使用',
  'fog.restoreHint': '归档条目可单条恢复：把下面的命令贴到 dsh-memory-spark 目录执行（面板没有恢复端点，不做假按钮）',
  'fog.noBulk': '不提供批量删除：这里只标注、不瘦身。',
  // v3.4：节省卡副行 + 按能力拆分（字段缺省时整块隐藏，不显示 undefined）
  'st.savedEmpty': '暂无复用记录',
  'st.savedLast': '最近',
  'st.savedWindow': '近 {n} 天',
  'st.savedById': '按能力拆分',
  'st.savedCollapse': '收起',
  'st.savedCount': '复用 {n} 次',
  // v3.4（需求③）：使用者习惯区
  'st.habitsTitle': '使用者习惯',
  'st.habitsHint': '他通常怎么表达、怎么干活 —— 用来读懂指令背后的真实意图（memory_correct kind=habit 登记）',
  'st.habitsCount': '生效 {a} · 已删除 {d}',
  'st.habitsEmpty': '暂无习惯：还没有登记使用者习惯',
  'st.habitsLast': '最近更新',
  'st.gateTitle': '价值门控',
  'st.gateSkipped': '已跳过',
  'st.gatePassed': '已放行',
  'st.gateRate': '放行率',
  'st.gateEmpty': '还没有门控判定记录',
  'st.gateOpen': '查看跳过会话',
  'st.gateClear': '删除跳过记录',
  'st.gateClearConfirm': '确认删除 {n} 条？',
  'st.gateClearing': '删除中…',
  'st.gateCleared': '已删除 {n} 条跳过记录',
  'st.error': '统计加载失败',
  'st.retry': '重试',
  'st.leadEmpty': '还没有使用记录。当记忆被自动带进对话，或助手主动翻找后，这里就会出现数字。',
  'st.leadTotal': '近 {d} 天，记忆一共被用了 {n} 次。',
  'st.leadNoAuto': '这段时间没有自动想起的记录，{tool} 次都是助手主动翻找的。',
  'st.leadRate': '每 100 次自动想起，大约有 {rate} 次真的派上了用场。',
  'st.kpiRecall': '自动想起',
  'st.kpiRecallHint': '不用你开口，系统自己把记忆带进对话',
    'st.kpiHitRate': '用上率 {n}%',
    'st.kpiAvgHits': '平均 {n} 条/次',
  'st.kpiTool': '主动翻找',
  'st.kpiToolHint': '助手主动查询、读取或整理记忆的次数',
  'st.kpiToday': '今天用了',
  'st.kpiTodayHint': '今天自动想起和主动翻找合在一起算',
  'st.timesUnit': '次',
  'st.details': '查看明细',
  'st.detailsNote': '点一下展开，再点收起',
  'st.dUsage': '用量走势',
  'st.dUsageHint': '按天看：系统自动想起了多少次，助手主动翻找了多少次。',
  'st.dTools': '工具排行与没找到的问题',
  'st.dToolsHint': '助手最常用哪些记忆工具；以及哪些搜索词没有找到合适的内容。',
  'st.dSavings': '省了多少 · 花了多少',
  'st.dSavingsHint': '同一个技能再次使用可以省下多少字；自动想起记忆、随对话带进去的又要花多少字。两本账分开看，不能互相加减。',
  'st.dGate': '哪些对话没有被记住',
  'st.dGateHint': '不是每段对话都值得写进记忆。这里记录被判定为没必要时跳过的对话次数，以及放行的比例。',
  'st.dFog': '记忆会不会慢慢淡掉',
  'st.dFogHint': '很久没被用到的记忆会先降低排序权重，再归档；内容不会删除，归档后仍可恢复。',
  'st.dHabits': '它记住了你的哪些习惯',
  'st.dHabitsHint': '你平时怎么表达、怎么做事，帮助助手读懂你指令背后的真实意思。',
  'vg.empty': '没有跳过记录',
  'vg.clear': '删除这些记录',
  'vg.clearing': '删除中…',
  'vg.cleared': '已删除 {n} 条',
  'vg.clearHint': '只删「跳过」审计行；已放行的判定保留，用来算放行率',
  'skills.empty': '暂无技能。归档会话时自动抽取，或用 memory_capability 登记。',
  'skills.hint': '已归档/已删除会话里沉淀的可复用脚本与用法',
  'skills.version': '版本',
  'skills.scripts': '脚本',
  'skills.howto': '用法',
  'skills.trigger': '触发词',
  'skills.select': '查看脚本',
  'skills.noScript': '该技能没有脚本',
  'kn.empty': '暂无知识。用 memory_knowledge 登记领域方法，复盘后权重自动调整。',
  'kn.hint': '领域 / 问题类的可复用方法与权重',
  'kn.domains': '领域',
  'kn.allDomains': '全部领域',
      'kn.open': '待复盘',
      'kn.mode.aria': '自动知识生效模式',
      'kn.mode.high': '高置信自动',
      'kn.mode.draft': '仅草稿',
      'kn.mode.hint.high': '置信度达标（H1–H5）自动启用并参与召回；其余进待确认',
      'kn.mode.hint.draft': '新抽取的知识全部进入待确认，确认前不参与召回',
  'kn.draft.group': '⏳ 待确认',
  'kn.draft.badge': '⏳',
      'kn.draft.hint': '自动抽取的低置信条目；确认后进入正常召回，拒绝后保留审计但不注入',
      // t48：spec 16:478 清单键名（旧 kn.confirm/reject/source 保留为别名）
      'kn.draft.confirm': '确认入库',
      'kn.draft.reject': '丢弃',
      'kn.draft.source': '来源',
      'kn.draft.empty': '暂无待确认草案',
      'kn.draft.confirmWarn': '确认后将进入正常召回。',
      'kn.draft.rejectWarn': '丢弃后不可恢复（仅保留审计记录）。',
      'kn.draft.confirmed': '✓ 已确认，下次召回即可命中',
      'kn.draft.rejected': '已丢弃，不再列为待确认',
      'kn.arm.yes': '确认执行',
      'kn.arm.no': '取消',
      'kn.auto': 'A',
      'kn.auto.title': '自动抽取',
  'kn.confirm': '确认入库',
  'kn.reject': '丢弃',
      'kn.source': '来源',
      'kn.rejected': '已拒绝',
  'state.rebuilding': '正在重建…',
  'pkg.title': '记忆包 · 导出 / 导入',
  'pkg.hint': '导出为 .zip（包内自动带上加密保险箱）；新电脑导入含保险箱的包时，输入原电脑的恢复口令即可一并接管。包内还带上周期性对话与未归档对话的原始日志（按 16MB 分片，不含已归档的非周期对话），导入时还原到本机会话目录，已存在的同名对话不覆盖。导入前会自动备份当前记忆，失败自动回滚；只合并，不删除本机独有内容。',
  'pkg.export': '导出记忆包',
  'pkg.path.placeholder': '记忆包 .zip 的绝对路径',
  'pkg.preview': '预检',
  'pkg.import': '导入',
  'pkg.lastExport': '上次导出',
  'pkg.lastImport': '上次导入',
  'pkg.busy': '处理中…',
  'pkg.added': '新增',
  'pkg.skipped': '跳过',
  'pkg.conflicts': '冲突',
      'pkg.untitled': '—',
      // v7.5：记忆包 × 保险箱 联动（迁移时随包带走的加密保险箱）
      'pkg.vault.need': '这个包带有加密保险箱（{n} 条）：请在下方输入原电脑设置的恢复口令。校验通过后，导入会自动用这台电脑的 DPAPI 重新加密保险箱。',
      'pkg.vault.ask': '这个记忆包包含加密保险箱：请输入原电脑设置的恢复口令，再点一次「导入」。',
      'pkg.vault.same': '本机已有同一个保险箱（{n} 条），无需再次接管。',
      'pkg.vault.kept': '本机已有不同的保险箱：导入会保留本机保险箱，不使用包里的（包内 {n} 条不会合并进来）。',
      'pkg.vault.noPass': '包里的保险箱没有设置恢复口令，新电脑无法解开：导入会跳过保险箱（其他记忆照常导入）。请在原电脑先设好恢复口令并重新导出。',
      'pkg.vault.invalid': '包里的保险箱文件无法读取：导入会被拒绝，以免破坏数据。',
      'pkg.vault.passLabel': '原电脑的恢复口令',
      'pkg.vault.passPlaceholder': '输入原电脑设置的恢复口令（仅用于本次导入，不保存）',
      'pkg.vault.adopted': '保险箱已接管：{n} 条，已改用本机 DPAPI 加密',
      'pkg.vault.keptShort': '保险箱保留本机的',
      'pkg.vault.skippedShort': '保险箱未导入（包内保险箱无恢复口令）',
      'pkg.export.vaultOn': '含保险箱（已设恢复口令）',
      'pkg.export.vaultOff': '⚠ 含保险箱但未设恢复口令：换电脑后无法解开，请先到下方设置恢复口令再重新导出',
      'pkg.export.vaultBad': '⚠ 包内保险箱无法读取',
      'pkg.conv.export': '含对话日志 {n} 个',
      'pkg.conv.preview': '对话 新增 {n}',
      'pkg.conv.kept': '本机保留 {n}',
      'pkg.conv.restored': '对话还原 {n} 个',
      // v7.4：保险箱 · 迁移恢复口令（概览 tab，记忆包旁）
      'vault.title': '保险箱 · 迁移恢复口令',
      'vault.hint': '敏感信息只存在加密保险箱里（本机 DPAPI）。换电脑时不用复制文件夹：旧电脑「导出记忆包」会带上保险箱，新电脑导入那个包时输入这里设置的恢复口令就会自动接管。口令只在提交时经过内存，不落盘、不回显。',
      'vault.pill.encrypted': '● 已上锁',
      'vault.pill.empty': '未创建',
      'vault.pill.passOn': '恢复口令 ✓',
      'vault.pill.passOff': '未设恢复口令',
      'vault.meta.encrypted': 'AES-256-GCM',
      'vault.meta.count': '{n} 条',
      'vault.state.on': '恢复口令已设置',
      'vault.state.off': '恢复口令未设置（换机前请设置）',
      'vault.state.missing': '保险箱尚未创建：第一次用 memory_vault 保存敏感信息时自动创建。',
      'vault.loading': '正在读取保险箱状态…',
      'vault.loadFail': '读不出保险箱状态：',
      'vault.retry': '重试',
      'vault.newLabel': '新恢复口令（至少 12 个字符）',
      'vault.newPlaceholder': '新恢复口令 · 至少 12 个字符',
      'vault.confirmLabel': '再次输入新恢复口令',
      'vault.confirmPlaceholder': '再输入一次确认',
      'vault.save': '设置恢复口令',
      'vault.saving': '正在加密保存…',
      'vault.changeSave': '保存新口令',
      'vault.cancel': '取消',
      'vault.tooShort': '恢复口令至少 12 个字符。',
      'vault.mismatch': '两次输入的口令不一致。',
      'vault.setOk': '✓ 恢复口令已设置。它不会保存到任何文件，请自己记牢。',
      'vault.setOkChange': '✓ 恢复口令已更新，旧口令失效。请记牢新口令。',
      'vault.fail': '操作失败：',
      'vault.verify': '验证口令',
      'vault.verifyHide': '收起验证',
      'vault.verifyLabel': '输入恢复口令进行验证',
      'vault.verifyPlaceholder': '输入恢复口令验证',
      'vault.verifyBtn': '验证',
      'vault.verifying': '正在验证…',
      'vault.verifyOk': '✓ 口令正确：在新电脑导入记忆包时，输入它即可接管随包带来的保险箱。',
      'vault.verifyBad': '✗ 口令不正确。',
      'vault.change': '修改口令',
      'vault.adoptTitle': '手动接管（备用）：已经单独复制了整个记忆文件夹时',
      'vault.adoptHint': '通常不需要：新电脑用上方「导入记忆包」时，会识别包内保险箱并让你输入恢复口令自动接管。只有当你手动把整个记忆文件夹（含 vault）拷到新电脑、或换 Windows 用户后本机保险箱打不开时，才在这里输入原电脑设置的恢复口令接管。',
      'vault.adoptPlaceholder': '原电脑设置的恢复口令',
      'vault.adopt': '接管保险箱',
      'vault.adopting': '接管中…',
      'vault.adoptOk': '✓ 已用恢复口令接管，保险箱现在由这台电脑保护。',
      // t8：类型徽标走字典（habit 以前落进 else 分支被标成 EP）
      'badge.pref': 'PREF',
      'badge.cap': 'CAP',
      'badge.kn': 'KN',
      'badge.ep': 'EP',
      'badge.habit': 'HABIT',
      // t8：概览分页口径 —— 「显示 N / 共 M」+ 加载更多，绝不静默截断
      'browse.count': '显示 {a} / 共 {b}',
      'browse.more': '加载更多',
      'browse.loading': '加载中…',
      // t8：上次注入明细抽屉
      'recall.title': '上次注入了什么',
      'recall.sub': '{n} 条 · 约 {c} 字符',
      'recall.at': '召回于 {at}',
      'recall.missing': '{n} 条已不存在',
      'recall.hint': '这些是开场自动注入的；点一行看详情',
      'recall.empty': '本轮无召回',
      'recall.open': '打开上次注入明细',
      // 设置页（仅配置与维护）· 历史读取 · 首次使用引导
      'set.title': '记忆设置',
      'set.sub': '配置与维护集中在这里；记忆的浏览、检索与详情请前往「记忆」页面。',
      'set.root': '记忆位置',
      'set.root.move': '更换位置',
      'set.hr.title': '读取历史记忆',
      'set.hr.desc': '主动读取这台电脑上当前及已归档的会话：先提取可复用的能力与技能，再提炼方法、参数口径与知识。已有终稿不重复归档；方法提炼需要模型，结果可能先进入草稿。',
      'set.hr.start': '读取历史会话',
      'set.hr.restart': '重新读取',
      'set.hr.cancel': '停止读取',
      'set.hr.cancelling': '正在停止…',
      'set.hr.busy': '正在启动…',
      'set.hr.started': '已开始读取历史会话，进度会显示在这里。',
      'set.hr.note': '只读取会话与既有记忆；不会读取保险箱。未配置模型时会话与能力仍会处理，方法/知识会如实标为未提炼。',
      'set.rd.title': '重新提炼存量记忆',
      'set.rd.desc': '用模型重写已有情节摘要（需求/做法/结论/事实），并复核技能：把一次性脚本归档，把可复用技能按「动作＋对象」命名并改写描述。失败自动回退规则结果；开始前自动备份，已有 LLM 结果不重复处理。',
      'set.rd.start': '开始重新提炼',
      'set.rd.restart': '再次提炼',
      'set.rd.cancel': '停止',
      'set.rd.cancelling': '正在停止…',
      'set.rd.busy': '正在启动…',
      'set.rd.started': '已开始重新提炼存量记忆，进度会显示在这里。',
      'set.rd.note': '只动情节与自动提取的技能，不改知识库；备份在记忆根 backups/ 下。',
      'set.rd.status.idle': '尚未提炼',
      'set.rd.status.running': '正在重新提炼 {done} / {total}',
      'set.rd.status.completed': '重新提炼完成',
      'set.rd.status.completed_with_errors': '重新提炼完成，部分条目回退为规则结果',
      'set.rd.status.cancelled': '已停止，可再次开始',
      'set.rd.status.interrupted': '上次提炼被中断，可再次开始',
      'set.rd.episodes': '情节：提炼 {refined} · 缓存 {cached} · 跳过 {skipped} · 失败 {failed}',
      'set.rd.skills': '技能：精炼 {refined} · 归档非技能 {archived} · 缓存 {cached} · 跳过 {skipped} · 失败 {failed}',
      'set.rd.backup': '备份：{path}',
      'set.rd.model': '模型：{model}',
      'set.hr.status.idle': '尚未读取',
      'set.hr.status.running': '正在读取 {done} / {total}',
      'set.hr.status.completed': '读取完成',
      'set.hr.status.completed_with_errors': '读取完成，部分条目未成功',
      'set.hr.status.cancelled': '已停止，可重新开始',
      'set.hr.status.interrupted': '上次读取被中断，可重新开始',
      'set.hr.new': '新读取会话',
      'set.hr.reused': '复用已有记忆',
      'set.hr.caps': '新能力 / 技能',
      'set.hr.capFailed': '有 {n} 条能力提取未成功；会话本身仍已读取',
      'set.hr.kn': '新方法 / 知识',
      'set.hr.bumped': '提升已有能力 {n} 个',
      'set.hr.knSplit': '其中自动生效 {a} 条 · 草稿 {d} 条',
      'set.hr.skipped': '跳过 {n} 个（空会话或未通过价值门槛）',
      'set.hr.failed': '有 {n} 个会话读取失败；其余会话已继续处理',
      'set.hr.knowledgeFailed': '有 {n} 条知识提炼失败；可稍后重新读取重试',
      'set.hr.knowledgeSkipped': '有 {n} 个会话未提炼方法/知识（未配置模型，或结果未通过门槛）',
      'set.hr.knowledgeWhy': '原因明细：{list}',
      'set.hr.why.timeout': '模型响应超时',
      'set.hr.why.empty': '模型返回为空',
      'set.hr.why.invalid-json': '模型输出格式无法解析',
      'set.hr.why.llm-error': '模型调用出错',
      'set.hr.why.io': '本地读写异常',
      'set.hr.why.internal': '内部异常',
      'set.hr.why.no-llm': '未配置可用模型',
      'set.hr.why.no-source': '找不到可用的会话文本',
      'set.hr.why.importing': '导入期间跳过',
      'set.hr.why.duplicate': '与已有知识重复',
      'set.hr.why.gate': '未通过质量门槛',
      'set.hr.why.error': '未知错误',
      'set.hr.knowledgeNoop': '{n} 个会话没有新增知识（没有新候选或已存在）',
      'set.hr.listingWarn': '会话列表读取受限，已继续处理能够读取的历史记忆。',
      'set.hr.cancelHint': '已处理的会话已保存；重新读取不会重复创建。',
      'set.guide.title': '使用引导',
      'set.guide.desc': '第一次使用会自动出现；关闭后不再自动弹出，随时可以在这里重播。',
      'set.guide.replay': '重播使用引导',
      'onb.aria': '记忆使用引导',
      'onb.step': '第 {i} / {n} 步',
      'onb.next': '下一步',
      'onb.back': '上一步',
      'onb.skip': '跳过引导',
      'onb.close': '关闭引导',
      'onb.chooseHint': '请选择一个选项',
      'onb.reading': '正在启动读取…',
      'onb.saving': '保存中…',
      'onb.finishRead': '完成并开始读取',
      'onb.finishSkip': '完成',
      'onb.0.title': '记忆，从对话里长出来',
      'onb.0.desc': '不用手动整理。随着对话和任务推进，插件会沉淀可复用的经验；下次遇到相关任务，开场自动带回合适的内容。',
      'onb.0.p1': '对话结束后自动归档情节',
      'onb.0.p2': '跨会话保留偏好、习惯、知识与能力',
      'onb.0.p3': '按相关度召回，不靠用户记关键词',
      'onb.1.title': '它主要记住三类东西',
      'onb.1.desc': '不同记忆有不同用途，也会分别出现在不同入口。',
      'onb.1.a.tag': '情节 EP',
      'onb.1.a': '做过什么：任务上下文、过程与结果',
      'onb.1.b.tag': '偏好 PREF',
      'onb.1.b': '希望以后怎么做：明确偏好与使用习惯',
      'onb.1.c.tag': '能力 CAP · 知识 KN',
      'onb.1.c': '可直接复用的技能，以及方法、参数口径与知识',
      'onb.1.note': '每一条都可以点开看来源与依据，也可以修改、遗忘或恢复。',
      'onb.2.title': '在哪里查看与调整',
      'onb.2.desc': '日常使用与配置维护分开，界面更清爽。',
      'onb.2.p1': '「记忆」页面：全览、统计、技能、知识、搜索与详情',
      'onb.2.p2': '设置 → 记忆：只保留记忆包导入导出、保险箱口令、维护诊断等配置',
      'onb.2.p3': '想再看一次？回到设置 → 记忆，点「重播使用引导」。',
      'onb.3.title': '要现在读取历史会话吗？',
      'onb.3.desc': '可以读取这台电脑上当前存在及已经归档的会话，提取对应的能力与技能，并提炼方法、知识，让长期记忆更快派上用场。',
      'onb.3.read.t': '读取历史记忆',
      'onb.3.read.d': '推荐第一次使用且已有旧会话时选择。会启动读取任务，可能耗时并调用模型；生成的参数化知识可能先进入草稿，确认后才自动注入。',
      'onb.3.skip.t': '先不用，从零开始',
      'onb.3.skip.d': '只记录之后的对话。之后仍可在「设置 → 记忆 → 读取历史记忆」主动开始。',
      'onb.3.note': '选择会保存；已归档的终稿不会重复创建。',
      'err.E_LOOPBACK_ONLY': '只能从本机访问',
      'err.E_GUARD_HEADER': '缺少客户端标识（请刷新页面）',
      'err.E_GUARD_ORIGIN': '跨站请求被拒绝',
      'err.E_BAD_REQUEST': '请求参数不对',
      'err.E_NOT_FOUND': '没找到这条记忆',
      'err.E_CONFIRM_REQUIRED': '硬重建需要二次确认',
      'err.E_BUSY': '正在重建，请稍等',
      'err.E_INTERNAL': '记忆区读写出错',
      'err.E_NO_ROUTE': '面板数据接口不可用（宿主未装载 webServer）',
      'err.E_NO_SESSION_QUERY': '宿主的会话读取服务暂不可用，请稍后重试'
    }
    const en = {
      'section.label': 'Memory',
      'sidebar.label': 'Memory',
      'hud.title': 'MEMORY',
      'hud.sub': 'Long-term memory',
      'hud.ep': 'Episodes',
      'hud.pr': 'Prefs',
      'hud.kn': 'Knowledge',
      'hud.hit': 'Hits',
      'hud.epHint': 'Archived episodes (EP)',
      'hud.prHint': 'Long-term preferences (PR)',
    'hud.knHint': 'Domain knowledge items (KN)',
    'hud.prov': 'traced',
    'hud.provHint': 'Knowledge items with session provenance / total',
    'hud.gate': 'blocked',
    'hud.gateHint': 'Candidates dropped by the evidence gate in the last recall',
      'hud.hitHint': 'Items injected by the most recent recall (HIT)',
      'hud.saved': 'SAVED',
      'hud.cny': '¥',
      'hud.reuse': 'reuses',
      'hud.savingsHint': 'Conservative estimate of rewriting saved capability scripts; CNY at ~4 per 1M tokens',
      'search.placeholder': 'Search memory / preferences / triggers',
      'search.brain.placeholder': 'Type at least 2 characters to zoom to matching nodes',
      'switch.on': 'AUTO ON',
      'switch.off': 'AUTO OFF',
      'switch.aria': 'Auto memory switch: recall at session start and learn from archives',
      'switch.hint': 'Off pauses automatic recall and archive learning; data stays and manual tools still work',
      'paused.title': 'PAUSED',
      'paused.desc': 'Automatic recall and archive learning are paused. Data is kept; memory_search / memory_read / memory_correct / memory_rebuild still work when called explicitly.',
      'seg.all': 'All',
      'seg.pref': 'Prefs',
      'seg.ep': 'Episodes',
  'seg.cap': 'Skills',
  'seg.kn': 'Knowledge',
    'seg.recent': 'Recent',
    'browse.empty': 'Nothing recorded in this kind yet',
      'hud.root.custom': 'ROOT custom',
      'hud.root.default': 'ROOT default',
      'footer.caps': 'skills',
      'intro.on': 'introspect ON',
      'intro.off': 'introspect OFF',
      'intro.hint': 'When on, search scans memory bodies for CSS variables, endpoints and paths (read-only)',
      'stale.warn': 'Paths mentioned in memory no longer exist:',
      'indexes.stale': 'Index stale · rebuild',
      'indexes.staleHint': 'Trigger index is older than memory files; click to rebuild (also self-heals on search)',
      'indexes.error': 'Index read failed',
      'indexes.errorHint': 'These index files cannot be read, so rebuilding will not help; the panel retries on every refresh — check file permissions or locks',
      'drawer.howto': 'How to use',
      'drawer.scripts': 'Scripts',
      'drawer.script.loading': 'loading…',
      'drawer.capmeta': 'version',
  'root.move': 'Move…',
  'root.panel.title': 'Change memory folder',
  'root.panel.placeholder': 'C:\\Users\\you\\memory-new',
  'root.panel.check': 'Check path',
  'root.panel.checking': 'checking…',
  'root.panel.ok': 'Path is usable (writable, not a system dir, not nested)',
  'root.panel.migrate': 'Migrate',
  'root.panel.migrating': 'migrating…',
    'root.panel.keep': 'All existing memory is copied to the new location and verified, then the new location takes over. The old location is renamed to a backup folder (the old path no longer exists and holds no active memory data).',
  'root.panel.done': 'Migrated to: ',
    'root.panel.restart': 'The new location is already active; refresh the panel to see it.',
    'root.panel.backup': 'Old location renamed to backup: ',
    'root.panel.keepFailed': 'Note: the old location could not be renamed and is still on disk. Move or delete it manually so only the new location is used.',
  'root.panel.cancel': 'Cancel',
  'root.panel.close': 'Close',
  'toast.opened': 'Opened in file manager: ',
  'toast.failed': 'Action failed: ',
  'root.moving': 'migrating…',
      'empty.title': 'No memories yet. The first archived task creates them.',
      'empty.sub': 'archive → distill → recall at session start',
      'error.retry': 'Retry',
      'error.details': 'Details',
      'drawer.close': 'Close',
      'drawer.value': 'Current value',
      'drawer.summary': 'Summary',
      'drawer.triggers': 'Triggers',
'drawer.chain': 'Supersedes',
  'drawer.why': 'Why this matched',
  'why.score': 'score',
  'why.trigger': 'triggers',
  'why.title': 'title',
  'why.tag': 'tags',
  'why.scope': 'scope',
  'why.domain': 'domain',
  'why.class': 'problem class',
  'why.param': 'parameters',
      'drawer.archivedAt': 'Archived at',
      'drawer.openMd': 'Open archived md',
      'drawer.expand': 'Expand',
      'drawer.collapse': 'Collapse',
      'drawer.hint': 'Tell me when you change your mind and I will update it with memory_correct',
      'drawer.knMethod': 'Method',
      'drawer.knWeights': 'Parameter weights',
      'drawer.knReviews': 'Review history',
      'drawer.knVersions': 'Versions',
      'footer.rebuild': 'Rebuild index',
      'footer.confirm': 'Confirm rebuild?',
      'footer.reveal': 'Open memory folder',
      'footer.hard': 'Also wipe derived index (rebuild from manifest)',
      'footer.status': 'last rebuild',
      'footer.queue': 'queue',
      'footer.archived': 'last archive',
      'footer.none': '—',
      'tab.overview': 'Overview',
      'vg.skipped': 'Skipped {n} low-value conversations',
      'vg.view': 'View',
      'vg.title': 'Low-value conversations (not memorized)',
      'vg.note': 'Skipped conversations are not memorized; run memory_rebuild replay to archive one manually.',
      'vg.reason.social': 'Small talk / thanks',
      'vg.reason.image-only': 'Images only',
      'vg.reason.no-signal': 'No task/outcome/preference signal',
  'tab.skills': 'Skills',
  'tab.knowledge': 'Knowledge',
  'tab.forgotten': 'Forgotten',
  'forgotten.kind.ep': 'memory episode',
  'forgotten.kind.pref': 'preference',
  'forgotten.kind.habit': 'habit',
  'forgotten.kind.cap': 'capability',
  'forgotten.kind.kn': 'knowledge item',
  'forget.button': 'Forget this item',
  'forget.confirmTitle': 'Forget this {type}?',
  'forget.confirmDesc': 'It leaves search, automatic injection, browsing and statistics immediately and moves to Forgotten. You can still restore it. This is not a secure erase of disk files.',
  'forget.epScope': 'This forgets only the episode. Capabilities and knowledge extracted from it stay active; forget those separately if needed.',
  'forget.confirmBtn': 'Forget',
  'forget.cancel': 'Keep it',
  'forget.busy': 'Forgetting…',
  'forget.done': 'Forgot “{title}”. Restore it from Forgotten if needed.',
  'forget.failed': 'Forget failed: ',
  'forgotten.hint': 'Only manually forgotten items appear here. They no longer participate in search, automatic injection or statistics, and can be restored at any time.',
  'forgotten.empty': 'Nothing has been manually forgotten yet. Open any memory, capability or knowledge item to forget it individually.',
  'forgotten.at': 'Forgotten',
  'forgotten.restore': 'Restore',
  'forgotten.restoring': 'Restoring…',
  'forgotten.restored': 'Restored “{title}”',
  'forgotten.restoreFailed': 'Restore failed: ',
  'forgotten.note': 'Recoverable forget is not a secure erase: original versions stay on this disk and restore returns the item to active memory.',
  'tab.brain': 'Brain in a Vat',
  'brain.sub': 'memory nervous system · live projection',
  'brain.nodes': 'neurons',
  'brain.edges': 'synapses',
  'brain.synced': 'synced',
  'brain.waiting': 'linking to neural substrate…',
  'brain.empty': 'No neurons yet: chat a few turns, or rebuild the derived tables.',
  'brain.fail': 'neural substrate unreachable',
  'brain.legend': 'Node legend',
  'brain.lgAll': 'All',
  'brain.lgFilter': 'Show only this kind (click again for all)',
  'brain.lgShowing': 'Showing only {k}: {n} dots',
  'brain.hint': 'Hold and drag slowly to orbit · wheel to zoom · double-click for overview · click a dot for details · click a legend row to isolate it',
  'brain.needQuery': 'Type 1 more character to search',
  'brain.searching': 'Searching “{q}”…',
  'brain.noMatch': 'No dot matches “{q}”',
  'brain.match': '{n} matching dots · showing {i}',
  'brain.prev': 'previous',
  'brain.next': 'next',
  'brain.pick': 'selected',
  'brain.degree': 'links',
  'brain.isolated': 'not yet connected',
  'brain.edge.derived': 'causal',
  'brain.edge.trigger': 'co-occur',
  'brain.edge.domain': 'domain',
  'brain.kind.episode': 'episode',
  'brain.kind.topic': 'topic',
  'brain.kind.pref': 'preference',
  'brain.kind.habit': 'habit',
  'brain.kind.cap': 'skill',
  'brain.kind.kn': 'knowledge',
  'brain.legendSize': 'bigger = used more',
  'brain.legendHeat': 'brighter = still in use',
  'brain.tipUse': 'opened {r}× · injected {c}×',
  'brain.tipSaved': '{t} tokens saved in total',
      'tabs.label': 'Memory views',
      'adv.toggle': 'Advanced',
      'adv.hint': 'Maintenance & diagnostics (rebuild / introspection / stats)',
      'adv.stats': 'Stats',
      'tab.stats': 'Stats',
      'st.sub': 'How is memory doing? Start with the takeaway and three numbers; details are folded below.',
      'st.sumLead': '{n} calls in total',
      'st.today': 'today',
      'st.total': 'calls total',
      'st.recall': 'auto-recall',
      'st.hit': 'used',
      'st.miss': 'not found',
      'st.tool': 'memory tools',
      'st.toolHint': 'Assistant lookups in memory: search, read, write and tidy each count once; a different thing from auto-recall',
      'st.injected': 'last {d} days: {n} tok injected',
      'st.times': '{n}×',
      'st.days': 'Last {n} days',
      'st.legendRecall': 'used',
      'st.legendMiss': 'not found',
      'st.legendTool': 'tools',
      'st.recallChart': 'Auto-recall (one attempt per injection: used / not found)',
      'st.toolChart': 'Assistant lookups (counted separately, never added to the bar above)',
      'st.hitRate': '{n}% used',
      'st.recallNote': 'used = memory really made it into this turn; not found = memory was searched but nothing usable came up. Together they make all auto-recall attempts.',
      'st.toolNote': 'How many times the assistant actively searched, read, wrote or tidied memory; this is not a recall outcome, so it has its own track.',
      'st.toolsTitle': 'Tool call ranking',
      'st.toolsEmpty': 'No tool calls yet. One memory_search / memory_read will show up here.',
      'st.toolCount': 'calls',
      'st.toolAvg': 'avg',
      'st.toolFail': 'failed',
      'st.missTitle': 'Missed queries',
      'st.missEmpty': 'No misses recorded',
      'st.savedNote': 'Conservative estimate from script rebuild cost (4 chars/token, ~¥4 per 1M tokens)',
      'savings.title': 'Savings',
      'savings.unit': 'tok',
      'savings.range': 'Bucket',
      'savings.byDay': 'Day',
      'savings.byWeek': 'Week',
      'savings.byMonth': 'Month',
      'savings.empty': 'No buckets yet: once a capability reuse is recorded, it shows up here per day/week/month',
      'savings.ledger.capHead': 'Capability ledger (happens once)',
      'savings.ledger.taxHead': 'Recall ledger (happens every turn)',
      'savings.ledgerOneOff': 'Capability reuse savings',
      'savings.ledgerLoad': 'less: capability script load',
      'savings.ledgerNetCap': 'Capability ledger net gain',
      'savings.ledgerTax': 'Auto-recall injection tax',
      'savings.ledgerInjected': 'Total injected',
      'savings.eqNetCap': '= {a} − {b}',
      'savings.eqInjected': '= {a} + {b}',
      'savings.payback': 'reuses save {x}× the recall tax',
      'savings.paybackHint': 'ratio = saved ÷ tax; above 1× is worth it',
      'savings.oneOffSub': '{n} reuses · {cny}',
      'savings.orphanNote': '· {n} from deleted capabilities excluded',
      'savings.taxSub': '{n} recalls injected; {e} tok estimated from {r} recalls without token data',
      'savings.taxSubExact': '{n} recalls injected',
      'savings.unrecorded': '{n} recalls without any char count (not counted)',
      'savings.injectedSub': 'recall tax {a} + capability load {b}',
      'savings.colInjected': 'injected',
      'savings.colSaved': 'saved',
      'savings.colTax': 'tax',
      'savings.colLoad': 'load',
      'savings.oneOffHelp': 'The tokens saved by not rewriting a capability script when the same one is reused',
      'savings.loadHelp': 'The one-time cost of reading a capability script into context',
      'savings.taxHelp': 'Tokens carried into the model by every auto-injected recall; it recurs on every turn',
      'savings.injectedHelp': 'Context burden = recall tax + capability load; the load is counted in each ledger (burden here, cost above), so the two totals are never added or subtracted',
      'savings.glossary': 'Terms: recall tax = tokens carried into the model by each auto-injected recall (repeats every turn); capability load = the one-time cost of reading a script into context; reuse savings = the one-time cost avoided by not rewriting the same script.',
      'savings.tableNote': 'injected = recall tax + capability load; saved = one-off gain from reuse. Two separate ledgers, never subtracted.',
      'savings.acc.note': 'The tax happens every turn, savings happen once: the two ledgers are never subtracted or added into one "net".',
      'savings.fallbackNote': 'The backend has no three-ledger accounting yet (old snapshot): only totals are shown, nothing is subtracted.',
  'fog.title': 'Forgetting state',
  'fog.hint': 'Memories do not evaporate: stale ones only lose rank, much older ones are archived and their content stays.',
  'fog.expiring': 'Losing rank',
  'fog.archived': 'Archived',
  'fog.neverUsed': 'Never reused',
  'fog.decayHint': '{n}+ days unread -> score x{f}',
  'fog.archiveHint': '{n}+ days unused -> out of search (restorable)',
  'fog.neverUsedHint': 'Never read or recalled since it was written; maybe you keep it on purpose',
  'fog.tier.active': 'Normal',
  'fog.tier.expiring': 'Losing rank',
  'fog.tier.archive': 'Archived',
  'fog.reason.active': 'Used recently',
  'fog.reason.expiring': 'Unread for {n} days, ranking weight reduced',
  'fog.reason.archive': 'Unused for {n} days, out of search but content kept',
  'fog.reason.episode': 'Old sessions are not archived, just no longer recent',
  'fog.lastUsed': 'Last used',
  'fog.rowAge': '{n} days ago',
  'fog.rowNever': 'Never used',
  'fog.restoreHint': 'Archived entries restore one at a time: run the command below inside dsh-memory-spark (the panel has no restore endpoint, so no fake button)',
  'fog.noBulk': 'No bulk delete: this view only annotates.',
      'st.savedEmpty': 'No reuses yet',
      'st.savedLast': 'last',
      'st.savedWindow': 'last {n} days',
      'st.savedById': 'By capability',
      'st.savedCollapse': 'Collapse',
      'st.savedCount': '{n} reuses',
      'st.habitsTitle': 'User habits',
      'st.habitsHint': 'How this user usually phrases things and works — used to read the real intent behind an instruction (record with memory_correct kind=habit)',
      'st.habitsCount': '{a} active · {d} deleted',
      'st.habitsEmpty': 'No habits yet: none recorded',
      'st.habitsLast': 'last update',
      'st.gateTitle': 'Value gate',
      'st.gateSkipped': 'skipped',
      'st.gatePassed': 'passed',
      'st.gateRate': 'pass rate',
      'st.gateEmpty': 'No gate decisions yet',
      'st.gateOpen': 'View skipped',
      'st.gateClear': 'Delete skip records',
      'st.gateClearConfirm': 'Delete {n}?',
      'st.gateClearing': 'Deleting…',
      'st.gateCleared': 'Deleted {n} skip records',
      'st.error': 'Failed to load stats',
      'st.retry': 'Retry',
      'st.leadEmpty': 'No usage yet. Once memory is brought into a chat automatically, or the assistant looks it up, numbers will appear here.',
      'st.leadTotal': 'In the last {d} days memory was used {n} times. ',
      'st.leadNoAuto': 'No auto-recall in this period: all {tool} were assistant lookups.',
      'st.leadRate': 'Out of every 100 automatic recalls, about {rate} actually came in useful.',
      'st.kpiRecall': 'Auto-recall',
      'st.kpiRecallHint': 'Memory brought into the chat by the system, before you ask',
    'st.kpiHitRate': '{n}% used',
    'st.kpiAvgHits': 'avg {n} per recall',
      'st.kpiTool': 'Assistant lookups',
      'st.kpiToolHint': 'Times the assistant actively searched, read or tidied memory',
      'st.kpiToday': 'Used today',
      'st.kpiTodayHint': 'Auto-recall and assistant lookups today combined',
      'st.timesUnit': '×',
      'st.details': 'View details',
      'st.detailsNote': 'Click to open, click again to close',
      'st.dUsage': 'Daily usage',
      'st.dUsageHint': 'By day: how often the system recalled memory on its own and how often the assistant looked it up.',
      'st.dTools': 'Tool ranking and unanswered searches',
      'st.dToolsHint': 'Which memory tools the assistant uses most; and which search terms found nothing useful.',
      'st.dSavings': 'Saved vs. spent',
      'st.dSavingsHint': 'How much reusing a skill saves; how much bringing memory into a chat costs. Two separate ledgers that are never added to or subtracted from each other.',
      'st.dGate': 'Conversations that were not remembered',
      'st.dGateHint': 'Not every chat is worth keeping. This shows conversations skipped as low-value, and the share that passed.',
      'st.dFog': 'Do memories fade away?',
      'st.dFogHint': 'Memories unused for a long time first lose ranking weight, then get archived. Nothing is deleted, and archived items can be restored.',
      'st.dHabits': 'Habits it remembers about you',
      'st.dHabitsHint': 'How you usually phrase things and work — used to understand what you really mean.',
      'vg.empty': 'No skipped records',
      'vg.clear': 'Delete these records',
      'vg.clearing': 'Deleting…',
      'vg.cleared': 'Deleted {n}',
      'vg.clearHint': 'Only skip rows are removed; pass rows stay so the pass rate stays correct',
      'skills.empty': 'No skills yet. They are extracted automatically when sessions are archived, or registered with memory_capability.',
      'skills.hint': 'Reusable scripts captured from archived or trashed sessions',
      'skills.version': 'version',
      'skills.scripts': 'Scripts',
      'skills.howto': 'How to use',
      'skills.trigger': 'Triggers',
      'skills.select': 'View scripts',
      'skills.noScript': 'No scripts for this skill',
      'kn.empty': 'No knowledge yet. Register domain methods with memory_knowledge; weights adjust after reviews.',
      'kn.hint': 'Reusable domain methods and weights',
      'kn.domains': 'Domains',
      'kn.allDomains': 'All domains',
      'kn.open': 'open reviews',
      'kn.mode.aria': 'auto knowledge mode',
      'kn.mode.high': 'auto (high conf)',
      'kn.mode.draft': 'drafts only',
      'kn.mode.hint.high': 'Items meeting H1–H5 go live and join recall; the rest wait for review',
      'kn.mode.hint.draft': 'Every extracted item waits for confirmation and never joins recall until confirmed',
  'kn.draft.group': '⏳ Pending review',
  'kn.draft.badge': '⏳',
      'kn.draft.hint': 'Auto-extracted low-confidence items. Confirm to allow recall; reject keeps the audit trail only.',
      'kn.draft.confirm': 'Confirm',
      'kn.draft.reject': 'Discard',
      'kn.draft.source': 'source',
      'kn.draft.empty': 'No drafts pending review',
      'kn.draft.confirmWarn': 'Confirmed items will be recalled normally.',
      'kn.draft.rejectWarn': 'Discarding is irreversible (the audit record is kept).',
      'kn.draft.confirmed': '✓ Confirmed — recallable from now on',
      'kn.draft.rejected': 'Discarded — no longer pending',
      'kn.arm.yes': 'Yes, do it',
      'kn.arm.no': 'Cancel',
      'kn.auto': 'A',
      'kn.auto.title': 'auto-extracted',
  'kn.confirm': 'Confirm',
  'kn.reject': 'Discard',
      'kn.source': 'source',
      'kn.rejected': 'rejected',
      'pkg.title': 'Memory package · export / import',
      'pkg.hint': 'Exports to .zip with the encrypted vault included; the package also carries the raw logs of periodic and unarchived conversations (16 MB chunks; non-periodic archived conversations are excluded) and restores them into this machine’s session store on import, keeping any local conversation of the same id. On a new computer, importing a package that contains a vault asks for the old computer’s recovery passphrase and adopts it automatically. Import backs up current memory first and rolls back on failure; it only merges and never deletes local-only content.',
      'pkg.export': 'Export package',
      'pkg.path.placeholder': 'Absolute path of a package .zip',
      'pkg.preview': 'Preview',
      'pkg.import': 'Import',
      'pkg.lastExport': 'last export',
      'pkg.lastImport': 'last import',
      'pkg.busy': 'working…',
      'pkg.added': 'added',
      'pkg.skipped': 'skipped',
      'pkg.conflicts': 'conflicts',
      'pkg.untitled': '—',
      // v7.5: memory package × vault migration
      'pkg.vault.need': 'This package includes an encrypted vault ({n} items): enter the recovery passphrase set on the old computer below. Once verified, import re-wraps the vault with this computer’s DPAPI automatically.',
      'pkg.vault.ask': 'This package contains an encrypted vault: enter the recovery passphrase set on the old computer, then click Import again.',
      'pkg.vault.same': 'This computer already has the same vault ({n} items); no need to adopt it again.',
      'pkg.vault.kept': 'This computer already has a different vault: import keeps the local vault and ignores the one in the package (its {n} items will not be merged).',
      'pkg.vault.noPass': 'The vault in this package has no recovery passphrase, so a new computer cannot unlock it: import will skip the vault (other memory is imported normally). Set a recovery passphrase on the old computer and export again.',
      'pkg.vault.invalid': 'The vault file in this package cannot be read: import will be refused to protect your data.',
      'pkg.vault.passLabel': 'Recovery passphrase from the old computer',
      'pkg.vault.passPlaceholder': 'Enter the old recovery passphrase (used only for this import, never stored)',
      'pkg.vault.adopted': 'Vault adopted: {n} items, now protected by this computer’s DPAPI',
      'pkg.vault.keptShort': 'kept the local vault',
      'pkg.vault.skippedShort': 'vault skipped (package vault has no recovery passphrase)',
      'pkg.export.vaultOn': 'vault included (recovery passphrase set)',
      'pkg.export.vaultOff': '⚠ vault included but no recovery passphrase: a new computer cannot unlock it — set one below and export again',
      'pkg.export.vaultBad': '⚠ the bundled vault cannot be read',
      'pkg.conv.export': 'conversation logs included: {n}',
      'pkg.conv.preview': 'conversations new {n}',
      'pkg.conv.kept': 'local kept {n}',
      'pkg.conv.restored': 'conversations restored {n}',
      // v7.4: vault · migration recovery passphrase (Overview tab)
      'vault.title': 'Vault · migration recovery passphrase',
      'vault.hint': 'Secrets live only in the encrypted vault (this computer’s DPAPI). To move computers, no folder copying is needed: Export package on the old computer includes the vault, and importing that package on the new one asks for the recovery passphrase set here and adopts it automatically. The passphrase stays in memory for the request only — never stored or shown.',
      'vault.pill.encrypted': '● Locked',
      'vault.pill.empty': 'Not created',
      'vault.pill.passOn': 'Passphrase ✓',
      'vault.pill.passOff': 'No passphrase',
      'vault.meta.encrypted': 'AES-256-GCM',
      'vault.meta.count': '{n} items',
      'vault.state.on': 'Recovery passphrase set',
      'vault.state.off': 'No recovery passphrase (set one before moving)',
      'vault.state.missing': 'Vault not created yet: it is created automatically the first time memory_vault stores a secret.',
      'vault.loading': 'Reading vault status…',
      'vault.loadFail': 'Cannot read vault status: ',
      'vault.retry': 'Retry',
      'vault.newLabel': 'New recovery passphrase (at least 12 characters)',
      'vault.newPlaceholder': 'New passphrase · at least 12 characters',
      'vault.confirmLabel': 'Repeat the new passphrase',
      'vault.confirmPlaceholder': 'Type it again to confirm',
      'vault.save': 'Set recovery passphrase',
      'vault.saving': 'Encrypting…',
      'vault.changeSave': 'Save new passphrase',
      'vault.cancel': 'Cancel',
      'vault.tooShort': 'Use at least 12 characters.',
      'vault.mismatch': 'The two passphrases do not match.',
      'vault.setOk': '✓ Recovery passphrase set. It is not stored in any file — keep it somewhere safe.',
      'vault.setOkChange': '✓ Recovery passphrase updated; the old one no longer works.',
      'vault.fail': 'Failed: ',
      'vault.verify': 'Verify passphrase',
      'vault.verifyHide': 'Hide verification',
      'vault.verifyLabel': 'Enter the recovery passphrase to verify it',
      'vault.verifyPlaceholder': 'Enter recovery passphrase to verify',
      'vault.verifyBtn': 'Verify',
      'vault.verifying': 'Verifying…',
      'vault.verifyOk': '✓ Correct: enter it when importing the package on the new computer to adopt the bundled vault.',
      'vault.verifyBad': '✗ Incorrect passphrase.',
      'vault.change': 'Change passphrase',
      'vault.adoptTitle': 'Manual adopt (fallback): only when you already copied the whole memory folder',
      'vault.adoptHint': 'Usually not needed: on a new computer, Import package detects the bundled vault and adopts it automatically with the recovery passphrase. Use this only if you manually copied the whole memory folder (including vault), or the local vault cannot be opened after switching Windows users.',
      'vault.adoptPlaceholder': 'Recovery passphrase set on the old computer',
      'vault.adopt': 'Adopt vault',
      'vault.adopting': 'Adopting…',
      'vault.adoptOk': '✓ Vault adopted with the recovery passphrase; this computer now protects it.',
      'state.rebuilding': 'Rebuilding…',
      'err.E_LOOPBACK_ONLY': 'Local access only',
      'err.E_GUARD_HEADER': 'Missing client header (refresh the page)',
      'err.E_GUARD_ORIGIN': 'Cross-site request denied',
      'err.E_BAD_REQUEST': 'Bad request',
      'err.E_NOT_FOUND': 'Memory not found',
      'err.E_CONFIRM_REQUIRED': 'Hard rebuild needs confirmation',
      'err.E_BUSY': 'Rebuild in progress',
      'err.E_INTERNAL': 'Memory store error',
      'err.E_NO_ROUTE': 'Panel API unavailable (host webServer not loaded)',
      'badge.pref': 'PREF',
      'badge.cap': 'CAP',
      'badge.kn': 'KN',
      'badge.ep': 'EP',
      'badge.habit': 'HABIT',
      'browse.count': 'Showing {a} of {b}',
      'browse.more': 'Load more',
      'browse.loading': 'Loading…',
      'recall.title': 'Last injection',
      'recall.sub': '{n} items · ~{c} chars',
      'recall.at': 'Recalled {at}',
      'recall.missing': '{n} no longer exist',
      'recall.hint': 'Auto-injected at session start — click a row for details',
      'recall.empty': 'No recall this round',
      'recall.open': 'Open last injection details',
      'set.title': 'Memory settings',
      'set.sub': 'Configuration and maintenance live here. Browse, search and inspect memories on the Memory page.',
      'set.root': 'Memory location',
      'set.root.move': 'Change location',
      'set.hr.title': 'Read historical memory',
      'set.hr.desc': 'Actively read current and archived sessions on this computer: extract reusable capabilities and skills first, then methods, parameter conventions and knowledge. Existing final episodes are not archived again. Method extraction needs a model and may produce drafts first.',
      'set.hr.start': 'Read historical sessions',
      'set.hr.restart': 'Read again',
      'set.hr.cancel': 'Stop reading',
      'set.hr.cancelling': 'Stopping…',
      'set.hr.busy': 'Starting…',
      'set.hr.started': 'Historical sessions are being read; progress appears here.',
      'set.hr.note': 'Reads conversations and existing memories only, never the vault. Without a model, sessions and capabilities are still processed; methods and knowledge are reported as not extracted.',
      'set.rd.title': 'Re-distill existing memories',
      'set.rd.desc': 'Use the model to rewrite existing episode summaries (need / approach / conclusion / facts) and re-check skills: archive one-off scripts, rename reusable skills as action + object and rewrite their descriptions. Failures fall back to rule results; a backup is made first and existing LLM results are not processed twice.',
      'set.rd.start': 'Re-distill memories',
      'set.rd.restart': 'Run again',
      'set.rd.cancel': 'Stop',
      'set.rd.cancelling': 'Stopping…',
      'set.rd.busy': 'Starting…',
      'set.rd.started': 'Re-distilling existing memories; progress appears here.',
      'set.rd.note': 'Only episodes and auto-extracted skills are touched; knowledge is unchanged. Backups live under backups/ in the memory root.',
      'set.rd.status.idle': 'Not run yet',
      'set.rd.status.running': 'Re-distilling {done} / {total}',
      'set.rd.status.completed': 'Re-distill complete',
      'set.rd.status.completed_with_errors': 'Completed; some items fell back to rule results',
      'set.rd.status.cancelled': 'Stopped — you can run again',
      'set.rd.status.interrupted': 'Previous run was interrupted — you can run again',
      'set.rd.episodes': 'Episodes: refined {refined} · cached {cached} · skipped {skipped} · failed {failed}',
      'set.rd.skills': 'Skills: refined {refined} · archived non-skills {archived} · cached {cached} · skipped {skipped} · failed {failed}',
      'set.rd.backup': 'Backup: {path}',
      'set.rd.model': 'Model: {model}',
      'set.hr.status.idle': 'Not run yet',
      'set.hr.status.running': 'Reading {done} / {total}',
      'set.hr.status.completed': 'Reading complete',
      'set.hr.status.completed_with_errors': 'Completed with some unsuccessful items',
      'set.hr.status.cancelled': 'Stopped — you can start again',
      'set.hr.status.interrupted': 'Previous run was interrupted — you can start again',
      'set.hr.new': 'Newly read sessions',
      'set.hr.reused': 'Existing memories reused',
      'set.hr.caps': 'New capabilities / skills',
      'set.hr.capFailed': '{n} capability extractions failed; the sessions themselves were still read',
      'set.hr.kn': 'New methods / knowledge',
      'set.hr.bumped': '{n} existing capabilities updated',
      'set.hr.knSplit': '{a} active automatically · {d} drafts',
      'set.hr.skipped': '{n} skipped (empty or below the value gate)',
      'set.hr.failed': '{n} sessions failed to read; the rest continued',
      'set.hr.knowledgeFailed': '{n} knowledge extractions failed; read again later to retry',
      'set.hr.knowledgeSkipped': '{n} sessions produced no methods/knowledge (no model configured, or rejected by gates)',
      'set.hr.knowledgeWhy': 'Why: {list}',
      'set.hr.why.timeout': 'model timed out',
      'set.hr.why.empty': 'empty model response',
      'set.hr.why.invalid-json': 'unparseable model output',
      'set.hr.why.llm-error': 'model call failed',
      'set.hr.why.io': 'local read/write failed',
      'set.hr.why.internal': 'internal error',
      'set.hr.why.no-llm': 'no model configured',
      'set.hr.why.no-source': 'no readable session text',
      'set.hr.why.importing': 'skipped during import',
      'set.hr.why.duplicate': 'duplicate of existing knowledge',
      'set.hr.why.gate': 'below the quality gate',
      'set.hr.why.error': 'unknown error',
      'set.hr.knowledgeNoop': '{n} sessions added no knowledge (no new candidates or already present)',
      'set.hr.listingWarn': 'The session list was restricted; readable historical memories were still processed.',
      'set.hr.cancelHint': 'Processed sessions are saved; reading again does not create duplicates.',
      'set.guide.title': 'Getting started',
      'set.guide.desc': 'Shown automatically on first use; once closed it will not pop up again. You can replay it here at any time.',
      'set.guide.replay': 'Replay guide',
      'onb.aria': 'Memory getting-started guide',
      'onb.step': 'Step {i} of {n}',
      'onb.next': 'Next',
      'onb.back': 'Back',
      'onb.skip': 'Skip guide',
      'onb.close': 'Close guide',
      'onb.chooseHint': 'Choose one option to continue',
      'onb.reading': 'Starting to read…',
      'onb.saving': 'Saving…',
      'onb.finishRead': 'Finish and start reading',
      'onb.finishSkip': 'Finish',
      'onb.0.title': 'Memory grows from your conversations',
      'onb.0.desc': 'No manual filing. As tasks progress, the plugin distills reusable experience and brings the right pieces back automatically when a related task begins.',
      'onb.0.p1': 'Archive episodes after conversations end',
      'onb.0.p2': 'Keep preferences, habits, knowledge and capabilities across sessions',
      'onb.0.p3': 'Recall by relevance instead of hoping you remember keywords',
      'onb.1.title': 'Three kinds of things it remembers',
      'onb.1.desc': 'Each kind has its own purpose and its own place in the interface.',
      'onb.1.a.tag': 'Episode EP',
      'onb.1.a': 'What happened: task context, process and outcome',
      'onb.1.b.tag': 'Preference PREF',
      'onb.1.b': 'How you want things done: explicit preferences and habits',
      'onb.1.c.tag': 'Capability CAP · Knowledge KN',
      'onb.1.c': 'Reusable skills plus methods, parameter conventions and knowledge',
      'onb.1.note': 'Open any item to inspect its source and evidence; you can also correct, forget or restore it.',
      'onb.2.title': 'Where to view and adjust',
      'onb.2.desc': 'Everyday use and configuration are separated to keep the interface clear.',
      'onb.2.p1': 'Memory page: overview, stats, skills, knowledge, search and details',
      'onb.2.p2': 'Settings → Memory: only package import/export, vault passphrase and maintenance diagnostics',
      'onb.2.p3': 'Want to see this again? Return to Settings → Memory and choose Replay guide.',
      'onb.3.title': 'Read historical sessions now?',
      'onb.3.desc': 'Read current and archived sessions on this computer to extract reusable capabilities and skills, then methods and knowledge, so long-term memory becomes useful sooner.',
      'onb.3.read.t': 'Read historical memory',
      'onb.3.read.d': 'Recommended on first use when old sessions exist. Starts a background read that may take time and call a model; parameterized knowledge may begin as drafts requiring confirmation before injection.',
      'onb.3.skip.t': 'Not now — start fresh',
      'onb.3.skip.d': 'Only record future conversations. You can start the read later in Settings → Memory → Read historical memory.',
      'onb.3.note': 'Your choice is saved; existing final archived episodes are not created again.',
      'err.E_NO_SESSION_QUERY': 'The host session reader is unavailable; try again later'
    }

    /* ------------------------------------------------------------------ 样式（§1.2 + §1.3） */

    const CSS = `
.dsh-memory-spark-root {
  --dml-ink: var(--dsw-alias-label-primary, inherit);
  --dml-ink-soft: var(--dsw-alias-label-secondary, var(--dml-ink));
  --dml-muted: var(--dsw-alias-label-tertiary, var(--dml-ink-soft));
  --dml-hair: var(--dsw-alias-border-l1, rgba(127,127,127,.26));
  /* t42：更淡的描边（筛选胶囊用），独立 token 便于统一调 */
  --dml-weak: var(--dsw-alias-border-l2, rgba(127,127,127,.14));
  --dml-hair-2: var(--dsw-alias-border-l2, var(--dml-hair));
  --dml-surface: var(--dsw-alias-bg-base, transparent);
  --dml-panel: var(--dsw-alias-bg-layer-1, var(--dml-surface));
  --dml-elevated: var(--dsw-alias-bg-layer-2, var(--dml-panel));
  --dml-field: var(--dsw-alias-bg-layer-3, var(--dml-elevated));
  --dml-overlay: var(--dsw-alias-bg-overlay, rgba(0,0,0,.32));
  --dml-hover: var(--dsw-alias-interactive-bg-hover, var(--dml-panel));
  --dml-caption: var(--dsw-alias-label-caption, var(--dml-muted));
  --dml-accent: var(--dsw-alias-brand-primary, #ff7500);
  --dml-fx-cool: rgba(120,200,255,.55);
  --dml-fx-grid: rgba(120,200,255,.12);
  --dml-fx-scan: rgba(255,255,255,.05);
  --dml-font-mono: "Cascadia Mono","SFMono-Regular","Consolas","Menlo",ui-monospace,monospace;
  --dml-font-sans: "Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,-apple-system,sans-serif;
  --dml-track-xl: .34em;
  --dml-track-l: .2em;
  --dml-track-m: .14em;
  --dml-track-s: .08em;
  --dml-hud: 26px;
  --dml-gap: 8px;
  --dml-row: 56px;
  --dml-drawer: 420px;
  --dml-ease: cubic-bezier(.16,.84,.24,1);
  position: relative; display: flex; flex-direction: column; min-height: 420px; max-height: 78vh;
  color: var(--dml-ink); font-family: var(--dml-font-sans); font-size: inherit; line-height: inherit; overflow: hidden; isolation: isolate;
  border: 1px solid var(--dml-hair); border-radius: 12px; background: var(--dml-panel);
}
.dml-fx-scanlines {
  position: absolute; inset: 0; pointer-events: none; border-radius: inherit; z-index: 0;
  background-image: repeating-linear-gradient(180deg, var(--dml-fx-scan) 0 1px, transparent 1px 3px);
  opacity: .25; mix-blend-mode: overlay;
}
.dml-fx-grid {
  position: absolute; left: -20%; right: -20%; bottom: 0; height: 120px; pointer-events: none; z-index: 0;
  background-image:
    repeating-linear-gradient(90deg, var(--dml-fx-grid) 0 1px, transparent 1px 64px),
    repeating-linear-gradient(0deg,  var(--dml-fx-grid) 0 1px, transparent 1px 64px);
  transform: perspective(520px) rotateX(58deg); transform-origin: bottom center;
  -webkit-mask-image: linear-gradient(to top, #000 0%, transparent 100%);
  mask-image: linear-gradient(to top, #000 0%, transparent 100%);
  opacity: .5; will-change: transform;
}
.dml-content { position: relative; z-index: 1; display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; }
.dml-hud { position: relative; }
.dml-hud::before, .dml-hud::after {
  content: ""; position: absolute; width: var(--dml-hud); height: var(--dml-hud);
  border: 1px solid var(--dml-fx-cool); opacity: 0; transition: opacity .18s var(--dml-ease);
  pointer-events: none;
}
.dml-hud::before { top: 0; left: 0; border-right: 0; border-bottom: 0; }
.dml-hud::after  { bottom: 0; right: 0; border-left: 0; border-top: 0; }
.dml-row:hover .dml-hud::before, .dml-row:hover .dml-hud::after,
.dml-row[data-active="true"] .dml-hud::before, .dml-row[data-active="true"] .dml-hud::after { opacity: 1; }

.dml-head {
  display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between;
  gap: var(--dml-gap); row-gap: 10px;
  padding: 16px 18px 14px; border-bottom: 1px solid var(--dml-hair);
}
.dml-title {
  font-family: var(--dml-font-mono); font-size: 15px; letter-spacing: var(--dml-track-xl);
  text-transform: uppercase; color: var(--dml-ink); margin: 0;
}
.dml-sub { margin: 6px 0 0; font-size: 12px; color: var(--dml-muted); }
.dml-savings {
  font-family: var(--dml-font-mono); font-size: 11px; letter-spacing: var(--dml-track-s); line-height: 1.35;
  max-width: 100%; margin: 0; text-align: right; white-space: normal; overflow-wrap: anywhere;
}
/* t47c：计数从 4 张 88px 大卡改成一行紧凑指标（中文标签 + 数字），
   面板宽度占用从 ~254px 降到内容本身，HUD 高度从 ~150px 降到 ~40px。 */
.dml-stats {
  display: flex; flex-wrap: wrap; justify-content: flex-end; align-items: baseline;
  gap: 2px 14px; margin: 0; padding: 0;
}
.dml-stat { display: inline-flex; align-items: baseline; gap: 5px; white-space: nowrap; }
.dml-stat-k { font-size: 11px; letter-spacing: var(--dml-track-s); color: var(--dml-muted); }
.dml-stat-v { font-family: var(--dml-font-mono); font-size: 13px; font-weight: 600; line-height: 1; color: var(--dml-ink); }
    .dml-stat[data-live="true"] .dml-stat-v { color: var(--dml-accent); }
    /* v1.1.8：证据指标用「弱化」样式——它是体检数字，不该跟命中数抢视觉权重 */
    .dml-stat-dim .dml-stat-v { color: var(--dml-muted); font-weight: 500; }
    .dml-stat-tag {
      font-style: normal; font-size: 10px; letter-spacing: var(--dml-track-s);
      color: var(--dml-muted); border: 1px solid var(--dml-line);
      border-radius: 999px; padding: 0 5px; line-height: 1.5;
    }

.dml-headright {
  display: flex; flex-direction: column; align-items: flex-end; gap: 8px;
  flex: 0 1 auto; min-width: 0; max-width: 100%;
  /* 窄面板下整块换到第二行时靠右，与开关/计数卡的位置保持一致 */
  margin-left: auto;
}
.dml-switch {
  display: inline-flex; align-items: center; gap: 8px; padding: 5px 9px; border-radius: 6px;
  border: 1px solid var(--dml-hair); background: var(--dml-elevated); color: var(--dml-muted);
  font-family: var(--dml-font-mono); font-size: 10px; letter-spacing: var(--dml-track-m);
  text-transform: uppercase; cursor: pointer; transition: color .15s ease, border-color .15s ease;
}
.dml-switch[aria-pressed="true"] { border-color: var(--dml-accent); color: var(--dml-accent); }
.dml-switch:hover:not(:disabled) { border-color: var(--dml-accent); }
.dml-switch:focus-visible { outline: 2px solid var(--dml-accent); outline-offset: 2px; }
.dml-switch:disabled { opacity: .55; cursor: progress; }
.dml-switch i {
  width: 26px; height: 12px; border-radius: 999px; background: var(--dml-hair);
  display: inline-block; position: relative; transition: background .15s ease;
}
.dml-switch i::after {
  content: ''; position: absolute; top: 2px; left: 2px; width: 8px; height: 8px;
  border-radius: 50%; background: var(--dml-muted); transition: transform .16s ease, background .16s ease;
}
.dml-switch[aria-pressed="true"] i { background: color-mix(in srgb, var(--dml-accent) 30%, transparent); }
.dml-switch[aria-pressed="true"] i::after { background: var(--dml-accent); transform: translateX(14px); }
.dml-paused {
  display: flex; gap: 10px; align-items: baseline; padding: 9px 18px;
  border-bottom: 1px dashed var(--dml-hair);
}
.dml-paused b {
  font-family: var(--dml-font-mono); font-size: 10px; letter-spacing: var(--dml-track-m);
  color: var(--dml-accent); text-transform: uppercase; white-space: nowrap;
}
  .dml-paused p { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dml-muted); }

  /* v3 t32：记忆包分区（导出/导入） */
  .dml-pkg {
    margin: 8px 10px 4px;
    padding: 10px;
    border: 1px solid var(--dml-hair);
    border-radius: 8px;
    background: var(--dml-elevated);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .dml-pkg-head { display: flex; flex-direction: column; gap: 3px; }
  .dml-pkg-head b { font-size: 11px; letter-spacing: var(--dml-track-m); color: var(--dml-ink); }
  .dml-pkg-hint { font-size: 11px; line-height: 1.5; color: var(--dml-muted); }
  .dml-pkg-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .dml-pkg-row .dml-input { flex: 1 1 260px; min-width: 0; height: 30px; }
  .dml-pkg-preview, .dml-pkg-result {
    font-size: 10px;
    letter-spacing: 0;
    color: var(--dml-caption);
    word-break: break-all;
  }
  .dml-pkg-result[data-kind="err"] { color: #ff7a7a; }
  .dml-pkg-result[data-kind="ok"] { color: var(--dml-accent); }
  /* v7.5：记忆包内的保险箱提示 / 换机恢复口令输入（直接嵌在迁移卡片里） */
  .dml-pkg-vault {
    font-size: 11px; line-height: 1.55; padding: 6px 8px; border-radius: 6px;
    border: 1px solid color-mix(in srgb, var(--dml-accent) 28%, var(--dml-hair));
    color: var(--dml-ink-soft, var(--dml-ink));
    background: color-mix(in srgb, var(--dml-accent) 6%, transparent);
  }
  .dml-pkg-vault[data-kind="warn"] {
    color: #ffb86b; border-color: color-mix(in srgb, #ffb86b 40%, transparent);
    background: color-mix(in srgb, #ffb86b 6%, transparent);
  }
  .dml-pkg-row.dml-pkg-vaultrow .dml-input[type="password"] { font-family: var(--dml-font-mono); }

  /* v7.4：保险箱 · 迁移恢复口令卡片（概览 tab，记忆包旁） */
  .dml-vault { border-color: color-mix(in srgb, var(--dml-accent) 30%, var(--dml-hair)); }
  .dml-vault-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .dml-vault-top .dml-pkg-head { flex: 1 1 240px; min-width: 0; }
  .dml-vault-pills { display: flex; flex-wrap: wrap; gap: 4px; }
  .dml-vault-pill {
    font-family: var(--dml-font-mono); font-size: 10px; line-height: 1.6; letter-spacing: 0;
    padding: 0 8px; border: 1px solid var(--dml-hair); border-radius: 999px;
    color: var(--dml-muted); background: transparent; white-space: nowrap;
  }
  .dml-vault-pill[data-ok="true"] {
    color: var(--dml-ok, #4caf7d); border-color: color-mix(in srgb, var(--dml-ok, #4caf7d) 45%, transparent);
    background: color-mix(in srgb, var(--dml-ok, #4caf7d) 8%, transparent);
  }
  .dml-vault-pill[data-ok="false"] { color: var(--dml-caption); border-style: dashed; }
  .dml-vault-meta {
    font-family: var(--dml-font-mono); font-size: 10px; line-height: 1.6; letter-spacing: 0;
    color: var(--dml-muted); word-break: break-word;
  }
  .dml-vault-form { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .dml-vault-form .dml-input {
    flex: 1 1 200px; min-width: 0; height: 30px; padding: 0 10px; font-size: 12px; font-family: var(--dml-font-mono);
  }
  .dml-vault-actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .dml-vault .dml-btn { height: 30px; min-width: 0; padding: 0 12px; font-size: 12px; }
  .dml-vault .dml-btn.primary {
    border-color: var(--dml-accent); color: var(--dml-accent);
    background: color-mix(in srgb, var(--dml-accent) 12%, var(--dml-elevated));
  }
  .dml-vault .dml-btn.primary:hover:not(:disabled) { background: color-mix(in srgb, var(--dml-accent) 20%, var(--dml-elevated)); }
  .dml-vault-msg { margin: 0; font-size: 11px; line-height: 1.55; color: var(--dml-muted); word-break: break-word; }
  .dml-vault-msg[data-kind="ok"] { color: var(--dml-ok, #4caf7d); }
  .dml-vault-msg[data-kind="err"] { color: var(--dml-danger, #ff6b6b); }
  .dml-vault-more { padding-top: 8px; border-top: 1px dashed var(--dml-weak); }
  .dml-vault-more > summary {
    cursor: pointer; font-size: 11px; line-height: 1.5; color: var(--dml-ink-soft);
    list-style: none; display: flex; align-items: center; gap: 6px;
  }
  .dml-vault-more > summary::-webkit-details-marker { display: none; }
  .dml-vault-more > summary::before { content: "+"; font-family: var(--dml-font-mono); color: var(--dml-accent); }
  .dml-vault-more[open] > summary::before { content: "−"; }
  .dml-vault-more[open] > summary { margin-bottom: 6px; color: var(--dml-ink); }
  .dml-vault-more > .dml-pkg-hint { margin: 0 0 6px; }
  .dml-vault-more > .dml-vault-msg { margin-top: 6px; }

.dml-search { display: flex; gap: var(--dml-gap); padding: 10px 18px 12px; border-bottom: 1px solid var(--dml-hair); align-items: center; flex-wrap: wrap; }
.dml-input {
  flex: 1 1 auto; min-width: 0; height: 36px; padding: 0 12px; border-radius: 8px;
  border: 1px solid var(--dml-hair); background: var(--dml-field); color: var(--dml-ink);
  font: inherit; font-size: 13px; outline: none;
}
.dml-input:focus-visible { border-color: var(--dml-accent); }
/* t42：筛选行视觉减淡——独立胶囊（28px 高、12px 字号、淡描边、8px 网格），激活态用底部线 */
.dml-seg {
  display: flex; gap: 8px; align-items: center; flex: 0 1 auto;
  min-width: 0; overflow-x: auto; overflow-y: hidden; scrollbar-width: none;
}
.dml-seg::-webkit-scrollbar { height: 0; }
.dml-seg button {
  appearance: none; height: 28px; padding: 0 10px; border-radius: 999px;
  border: 1px solid var(--dml-weak); background: transparent; color: var(--dml-muted); cursor: pointer;
  font-family: inherit; font-size: 12px; letter-spacing: 0; white-space: nowrap;
  display: inline-flex; align-items: center; flex: 0 0 auto;
  transition: color .14s ease, border-color .14s ease;
}
.dml-seg button:hover { color: var(--dml-ink); border-color: var(--dml-hair); }
.dml-seg button:focus-visible { outline: 2px solid var(--dml-accent); outline-offset: 1px; }
.dml-seg button[data-on="true"] {
  color: var(--dml-ink); border-color: transparent; border-radius: 4px;
  box-shadow: inset 0 -2px 0 var(--dml-accent);
}

.dml-list { flex: 1 1 auto; min-height: 120px; overflow-y: auto; padding: 6px 10px 10px; }
.dml-row {
  position: relative; display: grid; grid-template-columns: 34px 1fr auto; gap: 10px; align-items: center;
  min-height: var(--dml-row); padding: 0 10px; border-radius: 6px; cursor: pointer;
  border: 1px solid transparent;
}
.dml-row:hover { background: var(--dml-hover); }
.dml-row:focus-visible { outline: none; border-color: var(--dml-accent); }
.dml-badge {
  font-family: var(--dml-font-mono); font-size: 10px; letter-spacing: var(--dml-track-m);
  text-align: center; padding: 3px 0; border-radius: 4px; border: 1px solid var(--dml-hair);
  color: var(--dml-muted); text-transform: uppercase;
}
.dml-badge[data-kind="pref"] { border-color: var(--dml-accent); color: var(--dml-accent); }
.dml-main { min-width: 0; display: flex; flex-direction: column; gap: 4px; padding: 8px 0; }
.dml-line1 { font-size: 13px; color: var(--dml-ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dml-line2 { display: flex; gap: 6px; align-items: center; min-width: 0; }
.dml-chip {
  font-family: var(--dml-font-mono); font-size: 10px; letter-spacing: var(--dml-track-s);
  color: var(--dml-muted); border: 1px solid var(--dml-hair); border-radius: 10px; padding: 1px 7px;
  white-space: nowrap; max-width: 120px; overflow: hidden; text-overflow: ellipsis;
}
.dml-time { font-family: var(--dml-font-mono); font-size: 11px; color: var(--dml-muted); white-space: nowrap; }
.dml-hit { background: color-mix(in srgb, var(--dml-accent) 22%, transparent); border-radius: 2px; }
/* v3 §9：知识权重表（细条可视化，沿用 --dml-accent） */
.dml-knrow { display: grid; grid-template-columns: minmax(64px, 1fr) 72px 34px 70px 16px; gap: 6px; align-items: center; padding: 3px 0; }
.dml-knlabel { font-size: 12px; color: var(--dml-ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dml-knbar { height: 6px; border-radius: 3px; background: var(--dml-hair); overflow: hidden; }
.dml-knbar > i { display: block; height: 100%; background: var(--dml-accent); border-radius: 3px; }
.dml-knnum { font-family: var(--dml-font-mono); font-size: 11px; color: var(--dml-muted); }
.dml-knrev { margin: 4px 0 0; padding-left: 16px; font-size: 12px; color: var(--dml-ink); }
.dml-knrev > li { padding: 2px 0; }
.dml-chip[data-warn="true"] { border-color: var(--dml-accent); color: var(--dml-accent); }

.dml-drawer {
  position: absolute; top: 0; bottom: 0; right: 0; width: var(--dml-drawer); z-index: 3;
  background: var(--dml-elevated); border-left: 1px solid var(--dml-hair);
  box-shadow: -18px 0 40px var(--dml-overlay); display: flex; flex-direction: column;
}
.dml-drawer-head { display: flex; align-items: center; gap: 8px; padding: 14px 16px; border-bottom: 1px solid var(--dml-hair); }
.dml-drawer-title { flex: 1 1 auto; font-size: 14px; margin: 0; word-break: break-word; }
.dml-x {
  appearance: none; border: 1px solid var(--dml-hair); background: transparent; color: var(--dml-muted);
  border-radius: 6px; width: 26px; height: 26px; cursor: pointer; font-size: 13px; line-height: 1;
}
.dml-x:hover { background: var(--dml-hover); color: var(--dml-ink); }
    .dml-drawer-body { flex: 1 1 auto; overflow-y: auto; padding: 14px 16px; display: flex; flex-direction: column; gap: 14px; }
    /* v3.2 §5.4：价值门控只读提示与抽屉（灰字、不占情节列表） */
    .dml-overview { display: flex; flex-direction: column; gap: 10px; }
    .dml-vg-hint { display: flex; align-items: center; gap: 8px; padding: 8px 12px; font-size: 12px; color: var(--dml-muted); border: 1px dashed var(--dml-hair); border-radius: 8px; }
    .dml-vg-text { flex: 1 1 auto; }
    .dml-vg-view { font-size: 12px; background: none; border: 0; color: var(--dml-accent); cursor: pointer; padding: 0; text-decoration: underline; }
    .dml-vg-view:focus-visible { outline: 2px solid var(--dml-accent); outline-offset: 2px; }
    .dml-vg-drawer { z-index: 4; }
    .dml-vg-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
    .dml-vg-row { display: flex; flex-direction: column; gap: 2px; padding: 8px 10px; border: 1px solid var(--dml-hair); border-radius: 8px; }
    .dml-vg-when { font-size: 11px; color: var(--dml-muted); }
    .dml-vg-reason { font-size: 13px; }
    .dml-vg-meta { font-size: 11px; color: var(--dml-muted); }
    /* v3.3 抽屉底部的删除区：与列表分开，避免误点 */
    .dml-vg-foot { display: flex; flex-direction: column; gap: 8px; padding-top: 10px; margin-top: 4px; border-top: 1px solid var(--dml-hair); }
    /* v3.3 统计 tab */
    /* 自己的容器类：不能复用 HUD 的 .dml-stats（那是 flex-end + baseline 的一行指标，
       复用到页面上会让 KPI 网格被压成 1 列、卡片缩成内容宽） */
    .dml-st { display: flex; flex-direction: column; align-items: stretch; gap: 10px; }
    .dml-st-head { display: flex; align-items: flex-start; gap: 8px; }
    .dml-st-head .dml-browse-hint { flex: 1 1 auto; margin: 0; }
    /* 面板窄的时候说明文字该换行，不该把右边的「近 7 天」胶囊挤成「近 …」 */
    .dml-st-head .dml-chip { flex: 0 0 auto; }
    /* v3.3.1：一排卡片改成一行文字 */
    .dml-st-sum { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 12px; margin: 0 8px; font-size: 12px; color: var(--dml-muted); }
    .dml-st-sum b { font-family: var(--dml-font-mono); font-size: 14px; color: var(--dml-ink); font-weight: 600; margin-left: 2px; }
    /* v3.16：统计首页 —— 一句结论 + 三个关键数字；其余明细进手风琴（默认收起）。
       只用现有中性色与强调色（不新增色相），层级靠字号、字重与留白；亮暗主题由现有变量自动适配。 */
    .dml-st-lead { margin: 0; padding: 0 2px; font-size: 14px; line-height: 1.6; color: var(--dml-ink); }
    .dml-st-kpis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
    .dml-st-kpi { display: flex; flex-direction: column; gap: 4px; min-width: 0; padding: 10px 12px 11px; border: 1px solid var(--dml-hair); border-radius: 8px; background: transparent; }
    .dml-st-kpi-label { font-size: 12px; line-height: 1.4; color: var(--dml-ink-soft); }
    .dml-st-kpi-num { display: flex; align-items: baseline; gap: 4px; }
    .dml-st-kpi-num > b { font-family: var(--dml-font-mono); font-size: 26px; line-height: 1.15; font-weight: 600; color: var(--dml-ink); font-variant-numeric: tabular-nums; }
    .dml-st-kpi-num > small { font-size: 11px; color: var(--dml-ink-soft); }
    .dml-st-kpi-sub { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 4px; font-size: 12px; line-height: 1.5; color: var(--dml-ink-soft); }
    .dml-st-kpi-sub b { font-family: var(--dml-font-mono); font-weight: 600; color: var(--dml-ink); }
    .dml-st-kpi-hint { font-size: 11px; line-height: 1.55; color: var(--dml-ink-soft); }
    .dml-st-kpi-rate { font-family: var(--dml-font-mono); font-weight: 600; color: var(--dml-ink); white-space: nowrap; }
    .dml-st-details-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-top: 6px; padding: 0 2px; }
    .dml-st-details-h { font-size: 12px; font-weight: 600; color: var(--dml-ink-soft); }
    .dml-st-details-note { font-size: 11px; color: var(--dml-ink-soft); }
    .dml-st-details { display: flex; flex-direction: column; gap: 0; }
    .dml-st-detail { border-top: 1px solid var(--dml-weak); }
    .dml-st-detail:last-child { border-bottom: 1px solid var(--dml-weak); }
    .dml-st-detail-toggle { display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; min-height: 40px; padding: 8px 4px; border: 0; border-radius: 6px; background: transparent; color: var(--dml-ink); font: inherit; font-size: 13px; text-align: left; cursor: pointer; }
    .dml-st-detail-toggle:hover { background: var(--dml-hover); }
    .dml-st-detail-toggle:focus-visible { outline: 2px solid var(--dml-accent); outline-offset: -2px; }
    .dml-st-detail-title { flex: 1 1 auto; min-width: 0; font-weight: 500; }
    .dml-st-detail-chev { flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; border: 1px solid var(--dml-hair); border-radius: 4px; font-family: var(--dml-font-mono); font-size: 13px; line-height: 1; color: var(--dml-ink-soft); }
    .dml-st-detail-body { display: flex; flex-direction: column; gap: 10px; padding: 2px 0 12px; }
    .dml-st-detail-lead { margin: 0; padding: 0 4px; font-size: 12px; line-height: 1.55; color: var(--dml-ink-soft); }
    .dml-st-meta { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 14px; padding: 0 4px; font-size: 11px; line-height: 1.5; color: var(--dml-ink-soft); }
    .dml-st-meta b { font-family: var(--dml-font-mono); font-size: 13px; color: var(--dml-ink); }
    @media (max-width: 520px) { .dml-st-kpis { grid-template-columns: 1fr; } }
    .dml-st-card { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; border: 1px solid var(--dml-hair); border-radius: 8px; }
    .dml-st-card-h { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
    .dml-st-card-h .dml-k { margin: 0; }
    /* t27（F9b）：遗忘状态 —— 计数行用中性灰；「从未被复用」不许看起来像警告 */
    .dml-forget-row { display: grid; grid-template-columns: 76px 44px 1fr; align-items: baseline; gap: 8px; }
    .dml-forget-row .mono { font-family: var(--dml-font-mono); font-size: 13px; color: var(--dml-ink); }
    .dml-forget-neutral .dml-k,
    .dml-forget-neutral .mono,
    .dml-forget-neutral .dml-move-note { color: var(--dml-muted); opacity: .8; }
    .dml-forget-list { display: flex; flex-direction: column; gap: 6px; border-top: 1px dashed var(--dml-hair); padding-top: 8px; }
    .dml-forget-item { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; font-size: 12px; }
    .dml-forget-name { font-size: 12px; }
    .dml-forget-tag { font-size: 10px; letter-spacing: .06em; text-transform: uppercase; color: var(--dml-muted); border: 1px solid var(--dml-hair); border-radius: 4px; padding: 0 4px; }
    .dml-forget-cmd { flex: 1 1 100%; font-family: var(--dml-font-mono); font-size: 10px; color: var(--dml-muted); word-break: break-all; }
    .dml-st-days { display: flex; flex-direction: column; gap: 4px; }
    .dml-st-day { display: grid; grid-template-columns: 42px 1fr 40px; align-items: center; gap: 8px; }
    .dml-st-day-k { font-size: 10px; color: var(--dml-muted); }
    .dml-st-day-v { font-size: 11px; color: var(--dml-muted); text-align: right; font-variant-numeric: tabular-nums; }
    .dml-st-bar { display: flex; align-items: center; gap: 1px; height: 8px; border-radius: 4px; background: var(--dml-hover); overflow: hidden; }
    .dml-st-bar > i { display: block; height: 100%; }
    /* 条形分段与图例色块共用同一条规则：换主题时两者必然同步，色值只出现在这一处。
       v3.14（t3）：未命中不是故障，所以不涂危险红；v3.15：也不再用「正文色 55%」那种灰——
       灰和绿放在一起没有关系，看着像一条没画完的条。改成暖砂（sage & sand 的 sand 一侧）：
       与绿同为低饱和自然色、色相相反，互为冷暖，暗色下也不会糊成一片。
       色值只写一次：与正文色微混 82%/18%，亮色主题自动压深一点（白底上更实在），
       暗色主题自动提亮成奶油色（深底上更清楚），因此不需要判断当前主题。 */
    .dml-st-b-r, .dml-legend-sw-r { background: var(--dml-ok, #4caf7d); }
    .dml-st-b-m, .dml-legend-sw-m { background: #d9c6a6; background: color-mix(in srgb, #d9c6a6 90%, var(--dsw-alias-label-primary, #6b7280)); }
    .dml-st-b-t, .dml-legend-sw-t { background: var(--dml-muted); opacity: .45; }
    /* v3.14（t3）：自动召回与记忆工具拆成两条独立轨，各有各的量纲——
       两类事件叠进同一根条会造出一个不存在的总数（「调用记忆 178 次」）。 */
    .dml-st-sub { margin: 10px 0 0; }
    .dml-st-sub + .dml-st-sub { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--dml-weak); }
    .dml-st-sub-h { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin: 0 0 6px; font-size: 10px; letter-spacing: var(--dml-track-s); color: var(--dml-caption); }
    .dml-st-sub-h > b { font-weight: 500; color: var(--dml-ink-soft); }
    .dml-st-note { margin: 6px 0 0; font-size: 10px; line-height: 1.45; color: var(--dml-muted); }
    .dml-legend { display: flex; align-items: center; flex: 0 0 auto; gap: 10px; white-space: nowrap; font-family: var(--dml-font-mono); font-size: 10px; letter-spacing: var(--dml-track-m); color: var(--dml-muted); text-transform: uppercase; }
    .dml-legend-i { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
    .dml-legend-sw { display: inline-block; flex: 0 0 10px; width: 10px; height: 10px; border-radius: 2px; vertical-align: middle; }
    .dml-st-gatenums { display: flex; flex-wrap: wrap; gap: 8px; }
    .dml-st-actions { display: flex; flex-wrap: wrap; gap: 8px; }
    .dml-st-tools { display: flex; flex-direction: column; gap: 4px; }
    .dml-st-tool { display: flex; align-items: baseline; gap: 10px; font-size: 12px; }
    .dml-st-tool > .mono { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .dml-st-tool-n { font-size: 11px; color: var(--dml-muted); }
    .dml-st-tool-f { font-size: 11px; color: var(--dml-danger, #ff6b6b); }
    .dml-st-chips { display: flex; flex-wrap: wrap; gap: 6px; }
/* v3.7（t21）：节省卡片 —— 日周月分桶；v3.13 三分法账目
   v3.14（t3）：**整套账目重写成一张对得上的清单**。旧版同时渲染「成本/收益/净额」三格与三分法三行，
   同一笔钱出现两次且口径不同（10,804 vs 20,622；+1,172 vs 11,347），成了用户口中的「加减对不上」。 */
.dml-sav-ledger { display: flex; flex-direction: column; gap: 2px; margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--dml-hair); }
.dml-sav-ledger-h { margin: 8px 0 2px; font-size: 10px; letter-spacing: var(--dml-track-s); color: var(--dml-caption); }
.dml-sav-ledger-h:first-child { margin-top: 0; }
.dml-sav-ledger-row { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; }
.dml-sav-ledger-k { flex: 0 1 auto; min-width: 128px; font-size: 11px; color: var(--dml-ink-soft); }
.dml-sav-ledger-row > b { font-family: var(--dml-font-mono); font-size: 14px; font-weight: 600; color: var(--dml-ink); font-variant-numeric: tabular-nums; }
.dml-sav-ledger-row[data-total="true"] { margin-top: 2px; padding-top: 4px; border-top: 1px solid var(--dml-weak); }
.dml-sav-ledger-row[data-total="true"] > b { font-size: 16px; }
    .dml-sav-ledger-eq { font-family: var(--dml-font-mono); font-size: 10px; color: var(--dml-muted); }
    /* 账本里的段落型行（倍数句 / 注脚 / 术语）不许吃 UA 的 p 外边距，否则中间空一大块 */
    .dml-sav-ledger > p { margin: 5px 0 0; }
.dml-sav-sub { flex-basis: 100%; font-size: 10px; color: var(--dml-muted); }
.dml-sav-unit { font-family: var(--dml-font-mono); font-size: 10px; color: var(--dml-muted); }
.dml-sav-acc-note { margin: 6px 0 0; font-size: 10px; line-height: 1.45; color: var(--dml-muted); }
.dml-sav-pos { color: var(--dml-ok, #4caf7d); }
.dml-sav-neg { color: var(--dml-danger, #ff6b6b); }
.dml-sav-zero { color: var(--dml-muted); }
.dml-sav-range { display: inline-flex; align-self: flex-start; overflow: hidden; border: 1px solid var(--dml-hair); border-radius: 6px; }
.dml-sav-range > button { min-height: 24px; padding: 3px 10px; border: 0; background: transparent; color: var(--dml-caption); font: inherit; font-size: 11px; cursor: pointer; transition: background .14s ease, color .14s ease; }
.dml-sav-range > button:hover { color: var(--dml-ink); }
.dml-sav-range > button:focus-visible { outline: 2px solid var(--dml-accent); outline-offset: -2px; }
.dml-sav-range > button[aria-pressed="true"] { background: var(--dml-elevated); color: var(--dml-ink); box-shadow: inset 0 0 0 1px var(--dml-hair); }
.dml-sav-rows { display: flex; flex-direction: column; gap: 4px; }
.dml-sav-row { display: grid; grid-template-columns: 68px 1fr 56px 56px 60px; align-items: center; gap: 8px; font-size: 11px; }
    .dml-sav-row-h { font-size: 10px; color: var(--dml-muted); letter-spacing: var(--dml-track-s); }
    /* 表头跟数据行之间拉一条细线：旁边就是说明句，不隔开看不出「这是表头」 */
    .dml-sav-rows > .dml-sav-row-h { padding-bottom: 3px; border-bottom: 1px solid var(--dml-weak); }
.dml-sav-row-k { font-size: 10px; color: var(--dml-muted); }
.dml-sav-row-v { font-family: var(--dml-font-mono); text-align: right; }
.dml-sav-row-bars { display: flex; flex-direction: column; gap: 2px; }
.dml-sav-bar { display: block; height: 3px; border-radius: 2px; background: var(--dml-hover); overflow: hidden; }
.dml-sav-bar > i { display: block; height: 100%; }
    .dml-st-saved-sub { display: flex; flex-wrap: wrap; gap: 2px 10px; margin: 0; font-size: 11px; color: var(--dml-muted); }
    .dml-st-bycap { display: flex; flex-direction: column; gap: 4px; }
    .dml-st-bycap-row { display: flex; align-items: baseline; gap: 10px; font-size: 12px; }
    .dml-st-bycap-row > .mono { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .dml-st-habits { display: flex; flex-direction: column; gap: 6px; }
    .dml-st-habit { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 10px; padding: 6px 8px; border: 1px solid var(--dml-hair); border-radius: 6px; }
    .dml-st-habit-k { font-size: 12px; font-weight: 600; }
    .dml-st-habit-v { flex: 1 1 140px; min-width: 0; font-size: 12px; color: var(--dml-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .dml-st-habit-t { font-family: var(--dml-font-mono); font-size: 10px; color: var(--dml-accent); }
    .dml-st-habit .dml-k { margin: 0; }
.dml-k { font-family: var(--dml-font-mono); font-size: 10px; letter-spacing: var(--dml-track-m); color: var(--dml-muted); text-transform: uppercase; margin-bottom: 6px; }
.dml-v { font-size: 13px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; }
.dml-v.mono { font-family: var(--dml-font-mono); }
.dml-v.clamp { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.dml-hint { font-size: 11px; color: var(--dml-muted); line-height: 1.5; }
.dml-linkbtn {
  appearance: none; border: 1px solid var(--dml-hair); background: transparent; color: var(--dml-ink-soft);
  border-radius: 6px; padding: 5px 10px; cursor: pointer; font: inherit; font-size: 12px;
}
.dml-linkbtn:hover { background: var(--dml-hover); }
.dml-linkbtn:disabled { opacity: .5; cursor: default; }

/* t27：底栏两行布局 —— 第一行 checkbox + 工具按钮，第二行等宽统计；按钮统一 36×≥96，禁竖排 */
/* t8：「命中 N」是可点开的按钮，外观保持指标行原样（不抢视觉权重，只给 hover/焦点反馈） */
.dml-stat-btn {
  appearance: none; -webkit-appearance: none; background: none; border: 1px solid transparent;
  border-radius: var(--dml-radius, 6px); padding: 2px 6px; margin: -2px -6px; font: inherit; color: inherit;
  cursor: pointer; white-space: nowrap;
}
.dml-stat-btn:hover { background: var(--dml-hover); border-color: var(--dml-weak); }
.dml-stat-btn:focus-visible { outline: 2px solid var(--dml-accent); outline-offset: 1px; }
.dml-stat-btn .dml-stat-v { text-decoration: underline dotted; text-underline-offset: 3px; }
/* t8：概览页脚 —— 「显示 N / 共 M」+ 加载更多 */
.dml-browse-foot {
  display: flex; align-items: center; justify-content: center; gap: 10px;
  padding: 8px 10px 12px; flex-wrap: wrap;
}
.dml-browse-count { font-variant-numeric: tabular-nums; white-space: nowrap; }

.dml-foot {
  display: flex; flex-direction: column; gap: var(--dml-gap);
  padding: 10px 18px 12px; border-top: 1px solid var(--dml-hair);
}
.dml-foot-row { display: flex; align-items: center; gap: var(--dml-gap); flex-wrap: wrap; min-height: 36px; }
.dml-check {
  display: inline-flex; align-items: center; gap: var(--dml-gap);
  font-size: 12px; line-height: 1; color: var(--dml-muted);
  flex: 1 1 auto; min-width: 0;
}
.dml-check input { margin: 0; width: 16px; height: 16px; flex: 0 0 auto; accent-color: var(--dml-accent); }
.dml-check-label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dml-foot-actions {
  display: flex; align-items: center; gap: var(--dml-gap);
  margin-left: auto; flex-wrap: wrap; justify-content: flex-end;
}
.dml-foot-stats {
  font-family: var(--dml-font-mono); font-size: 11px; line-height: 1.6;
  letter-spacing: var(--dml-track-s); color: var(--dml-muted); text-align: right;
}
.dml-btn {
  appearance: none; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  height: 36px; min-width: 96px; padding: 0 12px; box-sizing: border-box;
  border: 1px solid var(--dml-hair); border-radius: 8px; background: var(--dml-field);
  color: var(--dml-ink); cursor: pointer; font: inherit; font-size: 12px; line-height: 1;
  white-space: nowrap;
}
.dml-btn:hover:not(:disabled) { background: var(--dml-hover); border-color: var(--dml-caption); }
.dml-btn:focus-visible { outline: none; border-color: var(--dml-accent); }
.dml-btn:disabled { opacity: .5; cursor: default; }
.dml-btn[data-confirm="true"], .dml-btn[data-on="true"] {
  border-color: var(--dml-accent); color: var(--dml-accent); background: var(--dml-elevated);
}

.dml-state { flex: 1 1 auto; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; padding: 40px 18px; text-align: center; }
.dml-state p { margin: 0; font-size: 13px; color: var(--dml-ink-soft); }
.dml-state .dml-mono-line { font-family: var(--dml-font-mono); font-size: 11px; letter-spacing: var(--dml-track-s); color: var(--dml-muted); }
.dml-caret::after {
  content: ""; display: inline-block; width: .5em; height: 1em; margin-left: 2px;
  background: currentColor; vertical-align: -0.12em; animation: dml-blink 1s steps(1) infinite;
}
@keyframes dml-blink { 50% { opacity: 0 } }
.dml-skeleton { width: 100%; height: 14px; border-radius: 4px; background: var(--dml-hair); opacity: .12; animation: dml-pulse 1.6s ease-in-out infinite; }
.dml-skeleton-row { display: grid; grid-template-columns: 34px 1fr; gap: 10px; align-items: center; height: var(--dml-row); padding: 0 10px; }
.dml-skeleton-row > i { height: 22px; border-radius: 4px; background: var(--dml-hair); opacity: .12; animation: dml-pulse 1.6s ease-in-out infinite; }
@keyframes dml-pulse { 50% { opacity: .3 } }
.dml-err-badge {
  font-family: var(--dml-font-mono); font-size: 10px; letter-spacing: var(--dml-track-m);
  border: 1px solid var(--dsw-alias-state-error-primary, #d9534f); color: var(--dsw-alias-state-error-primary, #d9534f);
  border-radius: 4px; padding: 2px 6px;
}
.dml-bar { height: 2px; background: var(--dml-hair); overflow: hidden; border-radius: 1px; }
.dml-bar::after { content: ""; display: block; height: 100%; width: 40%; background: var(--dml-accent); animation: dml-slide 1.1s ease-in-out infinite; }
@keyframes dml-slide { 0% { transform: translateX(-100%) } 100% { transform: translateX(340%) } }

@media (max-width: 860px) {
  .dml-drawer { width: 100%; border-left: 0; }
  .dsh-memory-spark-root { max-height: none; }
}
@media (max-width: 560px) {
  .dml-check { flex-basis: 100%; }
  .dml-foot-actions { margin-left: 0; width: 100%; justify-content: flex-start; }
  .dml-foot-stats { text-align: left; }
  /* t42：窄窗筛选行横向滚动（不竖排），搜索框独占一行 */
  .dml-search { flex-wrap: wrap; }
  .dml-search .dml-input { flex: 1 1 100%; }
  .dml-seg { flex: 1 1 100%; overflow-x: auto; padding-bottom: 2px; }
}
@media (prefers-reduced-motion: reduce) {
  .dml-caret::after { animation: none }
  .dml-skeleton, .dml-skeleton-row > i { animation: none }
  .dml-bar::after { animation: none; width: 100% }
}
/* v2 §9：根路径行 / 能力徽标 / 脚本查看器 / 自省开关 / 旧根提示 */
.dml-rootpath {
  margin-top: 2px; font-family: var(--dml-font-mono); font-size: 11px; letter-spacing: var(--dml-track-s);
  color: var(--dml-caption); max-width: 46ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
/* t30：根路径行 = 路径 + 「更换位置」同组（窄窗换行仍成组），迁移向导与 toast */
.dml-rootgroup { display: flex; align-items: center; gap: var(--dml-gap); flex-wrap: wrap; margin-top: 2px; }
.dml-rootgroup .dml-rootpath { margin-top: 0; }
.dml-btn-sm { height: 28px; min-width: 0; padding: 0 10px; font-size: 10px; letter-spacing: var(--dml-track-s); }
/* v3.6：索引读取失败是「状态」不是「动作」——不能长得像可点按钮 */
.dml-btn.dml-btn-static { cursor: default; }
.dml-btn.dml-btn-static:hover { background: var(--dml-field); border-color: var(--dml-danger-line, rgba(255,107,107,.55)); }
.dml-btn-warn { border-color: var(--dml-accent); color: var(--dml-accent); }
.dml-move {
  display: flex; flex-direction: column; gap: 8px; padding: 12px 18px;
  border-bottom: 1px solid var(--dml-hair); background: var(--dml-elevated);
}
.dml-move-row { display: flex; align-items: center; gap: var(--dml-gap); flex-wrap: wrap; }
.dml-move-row .dml-input { flex: 1 1 240px; min-width: 0; }
.dml-move-note { margin: 0; font-size: 11px; line-height: 1.5; color: var(--dml-muted); }
.dml-move-line { font-family: var(--dml-font-mono); font-size: 11px; line-height: 1.5; word-break: break-all; }
.dml-move-line[data-ok="true"] { color: var(--dml-accent); }
.dml-move-line[data-ok="false"] { color: var(--dml-danger, #ff6b6b); }
.dml-toast {
  display: flex; align-items: flex-start; gap: 8px; padding: 9px 18px; border-bottom: 1px dashed var(--dml-hair);
  font-family: var(--dml-font-mono); font-size: 11px; line-height: 1.5; word-break: break-all;
}
.dml-toast[data-kind="ok"] { color: var(--dml-accent); }
.dml-toast[data-kind="err"] { color: var(--dml-danger, #ff6b6b); }
.dml-toast .dml-toast-x { margin-left: auto; flex: 0 0 auto; cursor: pointer; background: none; border: none; color: inherit; font: inherit; }
.dml-badge[data-kind="cap"] { border-color: var(--dml-accent); color: var(--dml-accent); }
.dml-chip-btn { cursor: pointer; background: var(--dml-elevated); color: inherit; font: inherit; }
.dml-chip-btn:hover { border-color: var(--dml-accent); }
.dml-script {
  margin: 8px 0 0; padding: 8px 10px; max-height: 220px; overflow: auto; white-space: pre-wrap;
  font-family: var(--dml-font-mono); font-size: 11px; line-height: 1.5; color: var(--dml-ink-soft);
  border: 1px solid var(--dml-hair); border-radius: 6px; background: var(--dml-field);
}
.dml-stale {
  margin: 0 14px 6px; padding: 7px 10px; display: flex; flex-direction: column; gap: 3px;
  border: 1px solid var(--dml-hair); border-left: 2px solid var(--dml-accent); border-radius: 6px;
  font-size: 11px; color: var(--dml-ink-soft); background: var(--dml-elevated);
}
.dml-stale b { font-family: var(--dml-font-mono); font-size: 10px; letter-spacing: var(--dml-track-m); color: var(--dml-accent); text-transform: uppercase; }
.dml-foot .dml-btn[data-on="true"] { border-color: var(--dml-accent); color: var(--dml-accent); }
/* t35：三 tab + 高级折叠 + 技能/知识浏览 */
/* t42/t40：HUD→tab 之间 ≥16px 纯面板背景（容器不画底色、不向上延伸）；tab 高度收紧到内容 */
.dml-tabs {
  display: flex; gap: 6px; margin: 16px 14px 8px; padding: 0;
  border: 0; border-radius: 0; background: none; box-shadow: none;
}
.dml-tab {
  flex: 1 1 0; min-height: 28px; height: auto; padding: 6px 12px; border: none; border-radius: 6px; cursor: pointer;
  background: transparent; color: var(--dml-caption); font: inherit; font-size: 11px;
  letter-spacing: var(--dml-track-s); transition: background .14s ease, color .14s ease;
}
.dml-tab:hover { color: var(--dml-ink); }
.dml-tab:focus-visible { outline: 2px solid var(--dml-accent); outline-offset: 1px; }
.dml-tab[aria-selected="true"] { background: var(--dml-elevated); color: var(--dml-ink); box-shadow: inset 0 0 0 1px var(--dml-hair); }
/* 手动遗忘：详情内的二次确认 + 「已遗忘」恢复页。危险动作沿用现有 HUD 字体/边框，只加克制的警示色。 */
.dml-forget-action { display: flex; flex-direction: column; gap: 8px; padding-top: 12px; border-top: 1px dashed var(--dml-hair); }
.dml-btn.dml-btn-forget { align-self: flex-start; color: var(--dml-danger, #ff6b6b); border-color: color-mix(in srgb, var(--dml-danger, #ff6b6b) 42%, var(--dml-hair)); }
.dml-btn.dml-btn-forget:hover:not(:disabled) { background: color-mix(in srgb, var(--dml-danger, #ff6b6b) 10%, transparent); border-color: var(--dml-danger, #ff6b6b); }
.dml-btn.dml-btn-danger-solid[data-confirm="true"] { color: var(--dml-danger, #ff6b6b); border-color: var(--dml-danger, #ff6b6b); background: color-mix(in srgb, var(--dml-danger, #ff6b6b) 12%, var(--dml-elevated)); }
.dml-forget-confirm-title { margin: 0; font-size: 12px; font-weight: 600; color: var(--dml-ink); }
.dml-forget-confirm-desc { margin: 0; font-size: 11px; line-height: 1.6; color: var(--dml-muted); }
.dml-forget-confirm-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dml-forget-error { margin: 0; font-size: 11px; color: var(--dml-danger, #ff6b6b); }
.dml-forgotten-row { display: flex; align-items: center; gap: 10px; cursor: default; }
.dml-forgotten-row:hover { background: transparent; }
.dml-forgotten-row .dml-main { flex: 1 1 auto; min-width: 0; }
.dml-forgotten-row .dml-btn { flex: 0 0 auto; }
.dml-forgotten-note { margin: 4px 10px 0; font-size: 10px; line-height: 1.55; color: var(--dml-muted); }
.dml-forgotten-empty { margin: 12px 10px; padding: 18px 14px; border: 1px dashed var(--dml-hair); border-radius: 8px; font-size: 12px; line-height: 1.7; color: var(--dml-muted); }
.dml-forgotten-state[data-kind="err"] { color: var(--dml-danger, #ff6b6b); }
.dml-adv { border-top: 1px dashed var(--dml-hair); margin-top: 6px; padding-top: 6px; }
.dml-adv-head { display: flex; align-items: center; gap: var(--dml-gap); }
.dml-adv-head .dml-btn { flex: 0 0 auto; }
.dml-adv-hint { font-size: 10px; color: var(--dml-muted); letter-spacing: var(--dml-track-s); }
.dml-adv-body {
  overflow: hidden; max-height: 0; opacity: 0;
  transition: max-height .18s ease, opacity .18s ease, margin .18s ease;
}
.dml-adv[data-open="true"] .dml-adv-body { max-height: 420px; opacity: 1; margin-top: 6px; }
.dml-adv-body-inner { display: flex; flex-direction: column; gap: 8px; }
.dml-adv-row { display: flex; align-items: center; gap: var(--dml-gap); flex-wrap: wrap; }
.dml-adv-stats { font-family: var(--dml-font-mono); font-size: 10px; color: var(--dml-muted); line-height: 1.6; }
/* v3.3：浏览区自己吃满剩余高度并滚动——否则统计页比面板高的部分会被根节点 overflow:hidden 直接切掉 */
.dml-browse { display: flex; flex-direction: column; gap: 6px; padding: 2px 6px 8px; flex: 1 1 auto; min-height: 0; overflow-y: auto; }
.dml-browse-hint { margin: 0 8px; font-size: 10px; color: var(--dml-muted); letter-spacing: var(--dml-track-s); }
.dml-browse-empty { margin: 8px; font-size: 11px; color: var(--dml-muted); }
.dml-kn-wrap { display: flex; gap: 8px; align-items: flex-start; }
/* v3.1 t40：自动知识模式开关 + 待确认分组 */
.dml-kn-mode { display: flex; align-items: center; gap: 6px; margin: 0 8px 2px; }
.dml-kn-mode-btn {
  height: 24px; padding: 0 10px; border: 1px solid var(--dml-weak); border-radius: 999px;
  background: transparent; color: var(--dml-muted); font: inherit; font-size: 11px; cursor: pointer;
}
.dml-kn-mode-btn[aria-pressed="true"] { color: var(--dml-ink); border-color: transparent; box-shadow: inset 0 -2px 0 var(--dml-accent); }
.dml-kn-mode-btn:focus-visible { outline: 2px solid var(--dml-accent); outline-offset: 1px; }
.dml-kn-draft-badge {
  margin-left: auto; font-size: 10px; color: var(--dml-accent);
  border: 1px solid var(--dml-weak); border-radius: 999px; padding: 1px 8px;
}
.dml-kn-drafts { display: flex; flex-direction: column; gap: 6px; margin: 4px 8px 2px; }
.dml-kn-drafts-hint { margin: 0; font-size: 10px; color: var(--dml-muted); letter-spacing: var(--dml-track-s); }
.dml-kn-draft { border: 1px dashed var(--dml-weak); border-radius: 8px; padding: 8px 10px; display: flex; flex-direction: column; gap: 4px; }
.dml-kn-draft-hd { display: flex; align-items: center; gap: 6px; }
.dml-kn-auto {
  flex: 0 0 auto; font-family: var(--dml-font-mono); font-size: 10px; color: var(--dml-accent);
  border: 1px solid var(--dml-weak); border-radius: 4px; padding: 0 4px;
}
.dml-kn-draft-title { flex: 1 1 auto; min-width: 0; font-size: 12px; color: var(--dml-ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dml-kn-draft-conf { font-size: 10px; color: var(--dml-muted); }
.dml-kn-draft-meta { display: flex; align-items: center; gap: 8px; font-size: 10px; color: var(--dml-muted); flex-wrap: wrap; }
    .dml-kn-draft-actions { display: flex; gap: 6px; }
    /* t48：R30 二次确认行（纯静态，无动画；危险动作用强调色描边） */
    .dml-kn-draft-warn { display: flex; flex-direction: column; gap: 4px; padding: 6px 8px; border: 1px solid var(--dml-danger-line, rgba(255,107,107,.55)); border-radius: 6px; background: var(--dml-danger-bg, rgba(255,107,107,.08)); }
    .dml-kn-draft-warn-text { font-size: 11px; color: var(--dml-ink); }
    .dml-kn-draft-done { margin: 0; font-size: 11px; color: var(--dml-ok, #4caf7d); }
    .dml-kn-drafts-empty { margin: 4px 8px 2px; font-size: 11px; color: var(--dml-muted); }
    .dml-btn-danger { border-color: var(--dml-danger-line, rgba(255,107,107,.55)); color: var(--dml-danger, #ff6b6b); }
.dml-link { background: none; border: 0; padding: 0; color: var(--dml-accent); font: inherit; font-size: 10px; cursor: pointer; text-decoration: underline; }
.dml-kn-domains {
  flex: 0 0 118px; display: flex; flex-direction: column; gap: 2px; padding: 4px;
  border: 1px solid var(--dml-hair); border-radius: 8px; background: var(--dml-field);
  max-height: 300px; overflow: auto;
}
.dml-kn-domain {
  flex: 0 0 auto;
  text-align: left; border: none; border-radius: 5px; cursor: pointer; background: transparent;
  color: var(--dml-caption); font: inherit; font-size: 11px; padding: 5px 7px; line-height: 1.3;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dml-kn-domain:hover { color: var(--dml-ink); }
.dml-kn-domain:focus-visible { outline: 2px solid var(--dml-accent); outline-offset: 1px; }
.dml-kn-domain[aria-pressed="true"] { background: var(--dml-elevated); color: var(--dml-ink); }
.dml-kn-domain .dml-kn-count { float: right; font-family: var(--dml-font-mono); font-size: 10px; color: var(--dml-muted); }
.dml-kn-list { flex: 1 1 auto; min-width: 0; }
@media (prefers-reduced-motion: reduce) {
  .dml-adv-body, .dml-tab { transition: none; }
}
@media (max-width: 520px) {
  .dml-kn-wrap { flex-direction: column; }
  .dml-kn-domains { flex: 1 1 auto; width: 100%; max-height: 132px; flex-direction: row; flex-wrap: wrap; }
  .dml-kn-domain { flex: 0 1 auto; }
}

/* ------------------------------------------------------------ 侧栏整页面板（page）
   sidebar.panellist 打开的 main 页面复用同一个 MemoryPanel，只换外壳：
   去掉卡片的外框/圆角/最大高度，铺满面板；内容列居中限宽，避免超宽屏行过长。
   设置页里的卡片形态（默认）完全不受影响。 */
.dsh-memory-spark-root.dml-page {
  height: 100%; min-height: 0; max-height: none;
  border: 0; border-radius: 0; background: transparent;
}
.dml-page .dml-content { width: 100%; max-width: 1200px; margin: 0 auto; }
.dml-page .dml-content { min-height: 0; }
.dml-page .dml-head { padding: 18px clamp(14px, 2.6vw, 28px) 14px; }
/* tab 在整页宽度下不再各占 1/3（那是卡片窄栏的排法），改成贴着内容自适应宽度 */
.dml-page .dml-tabs { margin: 16px clamp(14px, 2.6vw, 28px) 8px; }
.dml-page .dml-tab { flex: 0 0 auto; min-width: 96px; }
.dml-page .dml-search,
.dml-page .dml-paused {
  padding-left: clamp(14px, 2.6vw, 28px);
  padding-right: clamp(14px, 2.6vw, 28px);
}
.dml-page .dml-list,
.dml-page .dml-browse {
  padding-left: clamp(10px, 2.2vw, 24px);
  padding-right: clamp(10px, 2.2vw, 24px);
}
/* 列表让位给底栏：整页高度由 flex 分配，行多时列表内部滚动而不是把底栏顶出视口 */
.dml-page .dml-list { min-height: 0; }
.dml-page .dml-foot { padding: 10px clamp(14px, 2.6vw, 28px) 14px; }
.dml-page .dml-pkg,
.dml-page .dml-overview {
  margin-left: clamp(10px, 2.2vw, 24px);
  margin-right: clamp(10px, 2.2vw, 24px);
}
.dml-page .dml-drawer { width: min(var(--dml-drawer), 92%); }
@media (max-width: 860px) {
  .dml-page .dml-drawer { width: 100%; }
}

/* ---------------- 缸中之脑（记忆神经系统三维视图） ----------------
 * 只用一块 canvas 自绘，不引任何图形库：换机器、换环境都不用装东西。
 * 明暗由 --dml-ink 的实际计算色判定；语义色相只用三种（蓝=经历、绿=倾向、橙=能力知识），
 * 每类光点再用「实心/空心 × 形状 × 外环数」区分，不靠色相硬扛六种分类。
 * 文字与底色走 --dml-* 令牌，亮暗两套主题都能保持清晰对比。 */
.dml-brain { position: relative; margin: 8px 0 4px; border: 1px solid var(--dml-hair); border-radius: 10px; overflow: hidden;
  background: var(--dml-panel); }
.dml-brain-canvas { display: block; width: 100%; height: min(62vh, 620px); min-height: 340px; cursor: grab; touch-action: none; }
.dml-brain-canvas[data-dragging="true"] { cursor: grabbing; }
.dml-brain-hud { position: absolute; inset: 0; pointer-events: none; font: 11px/1.5 var(--dml-font-mono); }
.dml-brain-hud > * { pointer-events: auto; }
.dml-brain-stat { position: absolute; top: 10px; left: 12px; color: var(--dml-muted); letter-spacing: var(--dml-track-s); }
.dml-brain-stat b { color: var(--dml-ink); font-weight: 600; }
.dml-brain-only { color: var(--dml-accent); font-weight: 500; }
.dml-brain-legend { position: absolute; top: 9px; right: 12px; display: flex; flex-direction: column; gap: 1px; align-items: stretch; }
.dml-brain-legend-title { display: flex; align-items: baseline; justify-content: flex-end; gap: 6px; font-size: 10px; line-height: 1.5; letter-spacing: var(--dml-track-m); color: var(--dml-muted); text-align: right; margin-bottom: 2px; }
.dml-brain-legend-all { border: 0; padding: 0; background: none; font: inherit; letter-spacing: var(--dml-track-s); color: var(--dml-accent); cursor: pointer; text-decoration: underline dotted; text-underline-offset: 2px; }
.dml-brain-legend span, .dml-brain-legend-row { display: inline-flex; align-items: center; gap: 6px; color: var(--dml-ink-soft); letter-spacing: var(--dml-track-s); white-space: nowrap; }
.dml-brain-legend-row { border: 0; margin: 0 -4px; padding: 1px 4px; border-radius: 5px; background: none; font: inherit; font-size: inherit; text-align: left; cursor: pointer; }
.dml-brain-legend-row:hover { background: var(--dml-hover); }
.dml-brain-legend-row[data-on="true"] { background: var(--dml-hover); box-shadow: inset 0 0 0 1px var(--dml-hair); }
.dml-brain-legend-row[data-on="true"] b, .dml-brain-legend-row[data-on="true"] em { color: var(--dml-ink); }
.dml-brain-legend-row:focus-visible, .dml-brain-legend-all:focus-visible { outline: 2px solid var(--dml-accent); outline-offset: 1px; }
.dml-brain-legend svg { width: 20px; height: 20px; flex: none; display: block; overflow: visible; }
.dml-brain-legend b { font-weight: 500; color: var(--dml-ink-soft); }
.dml-brain-legend em { font-style: normal; color: var(--dml-caption); min-width: 2ch; text-align: right; font-variant-numeric: tabular-nums; }
.dml-brain-legend-sub { margin-top: 3px; font-size: 10px; line-height: 1.45; text-align: right; color: var(--dml-caption);
  letter-spacing: var(--dml-track-s); white-space: nowrap; }
.dml-brain-search { position: absolute; top: 8px; left: 50%; transform: translateX(-50%); display: inline-flex; align-items: center; gap: 7px;
  max-width: 46%; padding: 3px 9px; border: 1px solid var(--dml-hair); border-radius: 999px; background: var(--dml-elevated);
  color: var(--dml-ink-soft); white-space: nowrap; }
.dml-brain-search[data-state="none"] { color: var(--dml-ink); }
.dml-brain-search > span { overflow: hidden; text-overflow: ellipsis; }
.dml-brain-search button { flex: none; border: 1px solid var(--dml-hair); border-radius: 999px; background: transparent; color: var(--dml-ink-soft);
  font: inherit; line-height: 1.5; padding: 0 8px; cursor: pointer; }
.dml-brain-search button:hover { color: var(--dml-ink); border-color: var(--dml-ink-soft); }
.dml-brain-search button:focus-visible { outline: 2px solid var(--dml-ink); outline-offset: 2px; }
.dml-brain-tip { position: absolute; left: 12px; bottom: 12px; max-width: 62%; padding: 7px 10px; border: 1px solid var(--dml-hair);
  border-radius: 8px; background: var(--dml-elevated); color: var(--dml-ink-soft); }
.dml-brain-tip b { color: var(--dml-ink); font-weight: 600; }
.dml-brain-tip em { color: var(--dml-muted); font-style: normal; }
.dml-brain-hint { position: absolute; right: 12px; bottom: 12px; color: var(--dml-caption); letter-spacing: var(--dml-track-s); }
.dml-brain-fail { padding: 24px 16px; text-align: center; color: var(--dml-muted); font: 12px/1.7 var(--dml-font-mono); }
@media (max-width: 860px) {
  .dml-brain-legend { display: none; }
  .dml-brain-search { max-width: 72%; }
  .dml-brain-tip { max-width: 78%; }
}
/* ---------- 设置页：只留配置与维护 ---------- */
.dml-settings { flex: 1; min-height: 0; overflow-y: auto; padding: 16px 18px 24px; display: flex; flex-direction: column; gap: 12px; }
.dml-settings > .dml-foot { padding: 12px 2px 0; margin-top: 2px; }
.dml-set-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding: 2px 2px 4px; }
.dml-set-title { margin: 0; font-size: 19px; line-height: 1.35; font-weight: 650; letter-spacing: .06em; color: var(--dml-ink); }
.dml-set-sub { margin: 5px 0 0; max-width: 62ch; font-size: 12px; line-height: 1.65; color: var(--dml-muted); }
.dml-set-root { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 10px; font-size: 11.5px; color: var(--dml-muted); }
.dml-set-root code { max-width: 44ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 2px 7px; border: 1px solid var(--dml-hair); border-radius: 5px; background: var(--dml-elevated); font: 11px/1.6 var(--dml-font-mono); color: var(--dml-ink-soft); }
.dml-set-card { border: 1px solid var(--dml-hair); border-radius: 12px; background: var(--dml-elevated); padding: 14px 15px; }
.dml-set-card.dml-pkg, .dml-set-card.dml-vault { padding: 14px 15px; }
.dml-hr-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.dml-hr-title { margin: 0; font-size: 14px; line-height: 1.4; font-weight: 650; color: var(--dml-ink); display: flex; align-items: center; gap: 8px; }
.dml-hr-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dml-muted); flex: none; }
.dml-hr-dot[data-status="running"] { background: var(--dml-accent); box-shadow: 0 0 0 4px rgba(126, 211, 171, .13); animation: dml-hr-pulse 1.6s ease-in-out infinite; }
.dml-hr-dot[data-status="completed"] { background: var(--dml-accent); }
.dml-hr-dot[data-status="completed_with_errors"], .dml-hr-dot[data-status="interrupted"] { background: #e0a653; }
.dml-hr-desc { margin: 7px 0 0; max-width: 78ch; font-size: 12px; line-height: 1.7; color: var(--dml-muted); }
.dml-hr-actions { display: flex; align-items: center; gap: 8px; flex: none; }
.dml-hr-status { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 12px; padding: 9px 11px; border: 1px solid var(--dml-hair); border-radius: 8px; background: var(--dml-panel); font-size: 12px; color: var(--dml-ink-soft); }
.dml-hr-status b { font-weight: 600; color: var(--dml-ink); }
.dml-hr-pct { font: 11px/1.5 var(--dml-font-mono); color: var(--dml-muted); }
.dml-hr-track { height: 3px; margin-top: 8px; overflow: hidden; border-radius: 99px; background: var(--dml-hair); }
.dml-hr-track > i { display: block; height: 100%; border-radius: inherit; background: var(--dml-accent); transition: width .25s ease; }
.dml-hr-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-top: 10px; }
.dml-hr-stat { padding: 8px 10px; border: 1px solid var(--dml-hair); border-radius: 8px; background: var(--dml-panel); min-width: 0; }
.dml-hr-stat span { display: block; font-size: 10.5px; line-height: 1.5; color: var(--dml-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dml-hr-stat b { display: block; margin-top: 2px; font: 600 18px/1.3 var(--dml-font-mono); color: var(--dml-ink); font-variant-numeric: tabular-nums; }
.dml-hr-notes { display: flex; flex-direction: column; gap: 3px; margin: 9px 0 0; padding: 0; list-style: none; }
.dml-hr-notes li { position: relative; padding-left: 12px; font-size: 11.5px; line-height: 1.65; color: var(--dml-muted); }
.dml-hr-notes li::before { content: ''; position: absolute; left: 1px; top: .7em; width: 4px; height: 4px; border-radius: 50%; background: var(--dml-caption); }
.dml-hr-notes li[data-kind="warn"] { color: var(--dml-ink-soft); }
.dml-hr-notes li[data-kind="warn"]::before { background: #e0a653; }
.dml-hr-note { margin: 9px 0 0; font-size: 11px; line-height: 1.65; color: var(--dml-caption); }
.dml-set-guide { display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
.dml-set-guide p { margin: 4px 0 0; font-size: 12px; line-height: 1.65; color: var(--dml-muted); }
@keyframes dml-hr-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }

/* ---------- 首次使用引导（可重播） ---------- */
.dml-onb-backdrop { position: absolute; inset: 0; z-index: 80; display: flex; align-items: center; justify-content: center; padding: 22px; background: rgba(4, 7, 10, .76); backdrop-filter: blur(6px); }
.dml-onb { width: min(590px, 100%); max-height: 100%; overflow-y: auto; border: 1px solid var(--dml-hair); border-radius: 16px; background: var(--dml-panel); color: var(--dml-ink); box-shadow: 0 24px 70px rgba(0, 0, 0, .5); }
.dml-onb-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 13px 18px; border-bottom: 1px solid var(--dml-hair); }
.dml-onb-brand { display: inline-flex; align-items: center; gap: 8px; font: 600 10.5px/1.4 var(--dml-font-mono); letter-spacing: .16em; color: var(--dml-muted); text-transform: uppercase; }
.dml-onb-brand i { width: 6px; height: 6px; border-radius: 50%; background: var(--dml-accent); box-shadow: 0 0 0 3px rgba(126, 211, 171, .13); }
.dml-onb-x { width: 28px; height: 28px; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: 7px; background: transparent; color: var(--dml-muted); font: 18px/1 inherit; cursor: pointer; }
.dml-onb-x:hover { background: var(--dml-hover); color: var(--dml-ink); }
.dml-onb-body { padding: 24px 26px 16px; animation: dml-onb-in .22s ease-out; }
.dml-onb-kicker { margin: 0 0 8px; font: 10.5px/1.5 var(--dml-font-mono); letter-spacing: .12em; text-transform: uppercase; color: var(--dml-accent); }
.dml-onb-title { margin: 0; font-size: 22px; line-height: 1.4; font-weight: 650; letter-spacing: .01em; color: var(--dml-ink); }
.dml-onb-desc { margin: 10px 0 0; font-size: 13px; line-height: 1.8; color: var(--dml-ink-soft); }
.dml-onb-points { display: flex; flex-direction: column; gap: 9px; margin: 18px 0 0; padding: 0; list-style: none; }
.dml-onb-points li { display: flex; align-items: flex-start; gap: 10px; padding: 2px 0; font-size: 12.5px; line-height: 1.65; color: var(--dml-ink-soft); }
/* v1.5.14：提示点是纯编号，不做方块底/边框 —— 旧样式的 22px 圆角方块看起来像空勾选框，用户会反复点击。 */
.dml-onb-points .dml-onb-ico { flex: none; min-width: 20px; color: var(--dml-accent); font: 600 11px/1.85 var(--dml-font-mono); letter-spacing: .04em; }
.dml-onb-kinds { display: grid; gap: 8px; margin-top: 16px; }
.dml-onb-kind { display: grid; grid-template-columns: 108px 1fr; align-items: center; gap: 12px; padding: 11px 12px; border: 1px solid var(--dml-hair); border-radius: 9px; background: var(--dml-elevated); }
.dml-onb-kind b { font: 600 11px/1.5 var(--dml-font-mono); color: var(--dml-accent); letter-spacing: .04em; }
.dml-onb-kind span { font-size: 12.5px; line-height: 1.65; color: var(--dml-ink-soft); }
.dml-onb-footnote { margin: 14px 0 0; font-size: 11.5px; line-height: 1.7; color: var(--dml-muted); }
.dml-onb-choices { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 16px; }
.dml-onb-choice { display: flex; flex-direction: column; align-items: stretch; gap: 6px; padding: 14px; text-align: left; border: 1px solid var(--dml-hair); border-radius: 10px; background: var(--dml-elevated); color: var(--dml-ink); cursor: pointer; transition: border-color .15s, background .15s, transform .15s; }
.dml-onb-choice:hover { border-color: var(--dml-ink-soft); transform: translateY(-1px); }
.dml-onb-choice[aria-pressed="true"] { border-color: var(--dml-accent); background: rgba(126, 211, 171, .08); box-shadow: inset 0 0 0 1px var(--dml-accent); }
/* 选项卡是互斥单选：去掉角标方块（像勾选框），改成标题行右侧的纯箭头，选中靠整卡描边 + 底部按钮文案。 */
.dml-onb-choice-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.dml-onb-choice-head b { font-size: 13px; line-height: 1.5; font-weight: 650; color: var(--dml-ink); }
.dml-onb-choice-arrow { flex: none; font-style: normal; font: 600 12px/1 var(--dml-font-mono); color: var(--dml-accent); opacity: .7; }
.dml-onb-choice[aria-pressed="true"] .dml-onb-choice-arrow { opacity: 1; }
.dml-onb-choice-desc { font-size: 11.5px; line-height: 1.7; color: var(--dml-muted); }
.dml-onb-foot { display: flex; align-items: center; gap: 8px; padding: 12px 18px 15px; border-top: 1px solid var(--dml-hair); flex-wrap: wrap; }
.dml-onb-dots { display: flex; align-items: center; gap: 5px; margin-right: auto; }
.dml-onb-dots i { width: 6px; height: 6px; border-radius: 99px; background: var(--dml-hair); transition: width .2s, background .2s; }
.dml-onb-dots i[data-on="true"] { width: 18px; background: var(--dml-accent); }
.dml-onb-link { border: 0; padding: 6px 8px; background: transparent; color: var(--dml-muted); font: inherit; font-size: 11.5px; cursor: pointer; border-radius: 6px; }
.dml-onb-link:hover { color: var(--dml-ink); background: var(--dml-hover); }
.dml-onb button:focus-visible { outline: 2px solid var(--dml-accent); outline-offset: 2px; }
@keyframes dml-onb-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
@media (max-width: 640px) {
  .dml-hr-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .dml-onb-choices { grid-template-columns: 1fr; }
  .dml-onb-body { padding: 18px 16px 12px; }
  .dml-onb-title { font-size: 19px; }
  .dml-onb-kind { grid-template-columns: 1fr; gap: 4px; }
}
@media (prefers-reduced-motion: reduce) {
  .dml-onb-body, .dml-hr-dot[data-status="running"] { animation: none; }
}
`

    function installStyles(ctx) {
      return ctx.effect(() => {
        document.getElementById(CSS_ID)?.remove()
        const tag = document.createElement('style')
        tag.id = CSS_ID
        tag.dataset.pluginCss = 'dsh-memory-spark'
        tag.textContent = CSS
        document.head.appendChild(tag)
        return () => tag.remove()
      })
    }

    /* ------------------------------------------------------------------ 数据层（§3.4 / §3.5） */

    class ApiError extends Error {
      constructor(code, message) { super(message || code); this.code = code }
    }

    async function api(pathname, opts = {}) {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 15000)
      try {
        const res = await fetch(`${API}${pathname}`, {
          method: opts.method || 'GET',
          headers: { [CLIENT_HEADER]: '1', ...(opts.body ? { 'content-type': 'application/json' } : {}) },
          credentials: 'same-origin',
          body: opts.body ? JSON.stringify(opts.body) : undefined,
          signal: ctrl.signal
        })
        const text = await res.text()
        let data = null
        try { data = JSON.parse(text) } catch { throw new ApiError('E_NO_ROUTE', '面板数据接口不可用') }
        if (!data || data.ok !== true) {
          // t30：兼容 {ok:false,error:{code,message}} 与 {ok:false,code,message} 两种错误体
          const code = data?.error?.code || data?.code || (res.ok ? 'E_INTERNAL' : `E_HTTP_${res.status}`)
          throw new ApiError(code, data?.error?.message || data?.message || '')
        }
        return data
      } catch (err) {
        if (err instanceof ApiError) throw err
        throw new ApiError('E_NO_ROUTE', String(err?.message || err))
      } finally {
        clearTimeout(timer)
      }
    }

    /* ------------------------------------------------------------------ 组件 */

    const fmtCny = (n) => { const v = Number(n) || 0; return v >= 1 ? v.toFixed(2) : v.toFixed(3) }
    // v3.7（t21）：token 数一律千分位；净省带符号（+N / -N / 0），符号只由数值决定，不靠文案
    const fmtTok = (n) => Math.round(Number(n) || 0).toLocaleString('en-US')
    const fmtSignedTok = (n) => {
      const v = Math.round(Number(n) || 0)
      return v > 0 ? `+${fmtTok(v)}` : fmtTok(v)
    }

    // v3.3：节省统计从 HUD 前台搬到「统计」tab（前台只留一行条数，视觉更干净）
    /** v3.6：「读不到」≠「待重建」—— 读失败时把失败的路拼成 `field: code` 摘要，让用户看得出是哪一路 */
    function formatIndexErrorDetail(errors) {
      if (!Array.isArray(errors) || !errors.length) return ''
      const items = errors.slice(0, 5).map((e) => `${String(e?.field || '?')}: ${String(e?.code || 'E_UNKNOWN')}`)
      const more = errors.length > 5 ? ` +${errors.length - 5}` : ''
      return items.join(' / ') + more
    }
    function HudHeader({ counts, lastRecall, evidence, enabled, onToggle, toggling, rootSource, root, onMoveRoot, indexes, onRebuildStale, onOpenHits, t, browseOnly = false }) {
      const hit = Array.isArray(lastRecall?.hits) ? lastRecall.hits.length : 0
      // v1.1.8：两个诚实指标 —— 知识可追溯比例（证据闭环）与上次召回被门槛拦掉的条数。
      // 两者都只在有数时显示：0/0 的「可追溯」是噪音，gate=0 时的「拦 0」也是噪音。
      const provTotal = Number(evidence?.total) || 0
      const prov = provTotal > 0 ? `${Number(evidence?.provenance) || 0}/${provTotal}` : null
      const gated = Number(lastRecall?.gateBlocked) || 0
      const rootLabel = `${rootSource && rootSource !== 'default' ? t('hud.root.custom') : t('hud.root.default')}`
      // v3.6：读不到 → 只报状态（重建修不了读不到）；待重建 → 才是可点动作。两者互斥
      const indexesError = indexes?.indexesError === true
      const indexesErrorDetail = indexesError ? formatIndexErrorDetail(indexes?.errors) : ''
      const indexesErrorTitle = indexesError
        ? [t('indexes.errorHint'), indexesErrorDetail].filter(Boolean).join(' · ')
        : ''
      // t47c：一行紧凑指标，标签是中文（缩写只放 title），不再用大卡片
      const stat = (key, labelKey, value, live) => h('span', {
        key, className: 'dml-stat', 'data-stat': key, 'data-live': live ? 'true' : 'false', title: t(`${labelKey}Hint`)
      }, [
        h('span', { key: 'k', className: 'dml-stat-k' }, t(labelKey)),
        h('b', { key: 'v', className: 'dml-stat-v' }, String(value))
      ])
      return h('div', { className: 'dml-head' }, [
        h('div', { key: 'l' }, [
          h('h2', { key: 'h', className: 'dml-title' }, t('hud.title')),
          h('p', { key: 's', className: 'dml-sub', title: browseOnly ? '' : (root || '') }, browseOnly ? t('hud.sub') : `${t('hud.sub')} · ${rootLabel}`),
          // t30：根路径与「更换位置」同一行/紧邻（窄窗 flex-wrap 换行仍成组）
          // 侧栏浏览页只展示记忆本身；根路径、迁移、开关与索引维护属于设置。
          browseOnly ? null : h('div', { key: 'g', className: 'dml-rootgroup' }, [
            h('span', { key: 'p', className: 'dml-sub dml-rootpath', title: root || '' }, truncateWidth(root || '（未设置）', 46)),
            h('button', {
              key: 'mv', type: 'button', className: 'dml-btn dml-btn-sm', 'data-testid': 'move-root',
              title: t('root.move'), 'aria-label': t('root.move'), onClick: () => onMoveRoot?.()
            }, t('root.move')),
            // v3 §17.3：索引过期一键重建（stale 只比 mtime，检索前也会懒修复）
            // v3.6：读不到时不给「重建」动作 —— 重建修不了「读不到」，只会让用户点空
            indexesError
              ? h('span', {
                key: 'ix', className: 'dml-btn dml-btn-sm dml-btn-danger dml-btn-static',
                'data-testid': 'indexes-error', 'data-test': 'indexes-error', role: 'status',
                title: indexesErrorTitle, 'aria-label': indexesErrorTitle
              }, t('indexes.error'))
              : indexes?.stale
                ? h('button', {
                  key: 'st', type: 'button', className: 'dml-btn dml-btn-sm dml-btn-warn', 'data-testid': 'index-stale',
                  title: t('indexes.staleHint'), 'aria-label': t('indexes.staleHint'), onClick: () => onRebuildStale?.()
                }, t('indexes.stale'))
                : null
          ])
        ]),
        h('div', { key: 'r', className: 'dml-headright' }, [
          browseOnly ? null : h('button', {
            key: 'sw', type: 'button', className: 'dml-switch', 'data-on': enabled ? 'true' : 'false',
            'aria-pressed': enabled ? 'true' : 'false', 'aria-label': t('switch.aria'), title: t('switch.hint'),
            disabled: !!toggling, onClick: () => onToggle?.(!enabled)
          }, [
            h('i', { key: 'i', 'aria-hidden': 'true' }),
            h('span', { key: 't' }, enabled ? t('switch.on') : t('switch.off'))
          ]),
          h('p', { key: 'c', className: 'dml-stats', 'data-testid': 'hud-counts' }, [
            stat('ep', 'hud.ep', counts.episodes ?? 0, false),
            stat('pr', 'hud.pr', counts.preferences ?? 0, false),
            stat('kn', 'hud.kn', counts.knowledge ?? 0, false),
            prov
              ? h('span', {
                key: 'pv', className: 'dml-stat dml-stat-dim', 'data-stat': 'prov',
                'data-testid': 'hud-provenance', title: t('hud.provHint')
              }, [
                h('span', { key: 'k', className: 'dml-stat-k' }, t('hud.prov')),
                h('b', { key: 'v', className: 'dml-stat-v' }, prov)
              ])
              : null,
            // t8：「命中 N」可点开 —— 打开「上次注入了什么」抽屉（无召回时也开，里面是空态文案）
            h('button', {
              key: 'hit', type: 'button', className: 'dml-stat dml-stat-btn', 'data-stat': 'hit',
              'data-live': hit > 0 ? 'true' : 'false', title: t('hud.hitHint'), 'aria-label': t('recall.open'),
              onClick: () => onOpenHits?.()
            }, [
              h('span', { key: 'k', className: 'dml-stat-k' }, t('hud.hit')),
              h('b', { key: 'v', className: 'dml-stat-v' }, String(hit)),
              gated > 0 ? h('em', { key: 'g', className: 'dml-stat-tag', title: t('hud.gateHint') }, `${t('hud.gate')} ${gated}`) : null
            ])
          ])
        ])
      ])
    }

    // seg 只在「概览」出现：技能/知识两个 tab 有自己的集合，那两页的检索自动按类型收窄，
    // 摆一排点了不生效的按钮比不摆更糟（这三个按钮曾经就是这样）。
    function SearchBar({ value, seg, onInput, onSeg, t, showSeg = true }) {
      const inputRef = useRef(null)
      useEffect(() => { inputRef.current?.focus?.() }, [])
      return h('div', { className: 'dml-search' }, [
        h('input', {
          key: 'i', ref: inputRef, className: 'dml-input', type: 'search', value,
          placeholder: t('search.placeholder'), 'aria-label': t('search.placeholder'),
          onChange: (e) => onInput(e.target.value)
        }),
        showSeg ? h('div', { key: 's', className: 'dml-seg', role: 'tablist', 'data-testid': 'seg' },
          [['all', t('seg.all')], ['pref', t('seg.pref')], ['ep', t('seg.ep')], ['cap', t('seg.cap')], ['kn', t('seg.kn')], ['recent', t('seg.recent')]].map(([k, label]) =>
            h('button', { key: k, type: 'button', role: 'tab', 'data-on': seg === k ? 'true' : 'false', 'aria-selected': seg === k, onClick: () => onSeg(k) }, label)))
          : null
      ])
    }

    function highlight(text, query) {
      const s = String(text || '')
      const q = String(query || '').trim()
      if (q.length < 2) return s
      const idx = s.toLowerCase().indexOf(q.toLowerCase())
      if (idx < 0) return s
      return [
        s.slice(0, idx),
        h('mark', { key: 'm', className: 'dml-hit' }, s.slice(idx, idx + q.length)),
        s.slice(idx + q.length)
      ]
    }

    // t8：徽标按类型取字典键 —— 以前 habit 落进最后的 else 分支被标成 EP（列表与抽屉两处同病）
    const BADGE_KEY = { pref: 'badge.pref', cap: 'badge.cap', kn: 'badge.kn', ep: 'badge.ep', habit: 'badge.habit' }
    function kindBadge(kind, t) {
      return t(BADGE_KEY[kind] || 'badge.ep')
    }

    /* v3.11 F4：「为什么是这条」的人话版。breakdown 来自 scoreDoc（pref/cap/ep/habit：
       triggerHits/titleHits/tagHits/scopeHits）或 router.knBreakdown（kn：
       triggerHits/domainHits/classHits/titleHits/paramHits）；缺项不显示，绝不填 0 骗人。 */
    function whyText(breakdown, score, t) {
      const b = breakdown && typeof breakdown === 'object' ? breakdown : null
      const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
      const parts = []
      for (const [field, key] of [
        ['triggerHits', 'why.trigger'], ['titleHits', 'why.title'], ['tagHits', 'why.tag'],
        ['scopeHits', 'why.scope'], ['domainHits', 'why.domain'], ['classHits', 'why.class'],
        ['paramHits', 'why.param']
      ]) {
        if (b && num(b[field]) > 0) parts.push(`${t(key)}×${num(b[field])}`)
      }
      const head = `${t('why.score')} ${Number.isFinite(Number(score)) ? Number(score) : '-'}`
      return b ? `${head} · ${parts.length ? parts.join(' · ') : '-'}` : head
    }

    /* t8：概览页脚 —— 「显示 N / 共 M」+ 加载更多。
       抽成独立组件是为了能被自测直接渲染：只要后端 total > 已显示条数，就必然有一个可见的
       「加载更多」，不再出现「库里有 54 条、界面 50 条、还毫无提示」。 */
    function BrowseFoot({ meta, shown, t, onMore }) {
      if (!meta || !(shown > 0)) return null
      const total = Number(meta.total) || shown
      return h('div', { className: 'dml-browse-foot', 'data-testid': 'browse-foot' }, [
        h('span', { key: 'c', className: 'dml-sub dml-browse-count', 'data-testid': 'browse-count' },
          t('browse.count').replace('{a}', String(shown)).replace('{b}', String(total))),
        meta.hasMore
          ? h('button', {
            key: 'm', type: 'button', className: 'dml-btn dml-btn-sm', 'data-testid': 'browse-more',
            disabled: !!meta.loading, onClick: () => onMore?.()
          }, meta.loading ? t('browse.loading') : t('browse.more'))
          : null
      ])
    }

    /* t27（F9b）：遗忘视图的口径只有一处 —— 后端 forgettingView。前端不重算天数/档位。
       t30 已把它接到 /state 顶层（lib/http.js），/stats 里同形；两边都读，优先 /state，
       两边都没有就返回 null（整块隐藏，不渲染「不可用」，免得像功能坏了）。 */
    function forgettingOf(state, stats) {
      const pick = (v) => (v && typeof v === 'object' ? v : null)
      return pick(state?.forgetting) || pick(stats?.forgetting)
    }
    function forgetTierLabel(tier, t) {
      if (tier === 'archive') return t('fog.tier.archive')
      if (tier === 'expiring') return t('fog.tier.expiring')
      return t('fog.tier.active')
    }
    function forgetAgeText(row, t) {
      if (!row || row.lastUsedAt == null || row.usedSource === 'none') return t('fog.rowNever')
      return t('fog.rowAge').replace('{n}', String(row.ageDays ?? 0))
    }
    // 人话原因：老情节不归档只是不算近期；归档要说「内容还在」；降权说「打折」。
    function forgetReasonText(row, t) {
      if (!row) return ''
      if (row.kind === 'ep') return t('fog.reason.episode')
      if (row.tier === 'archive') return t('fog.reason.archive').replace('{n}', String(row.ageDays ?? 0))
      if (row.tier === 'expiring') return t('fog.reason.expiring').replace('{n}', String(row.ageDays ?? 0))
      return t('fog.reason.active')
    }
    // 恢复命令：只展示、不执行（面板没有 restore 端点，不做假恢复）。
    function forgetRestoreCommand(root, row) {
      const mod = row.kind === 'cap' ? 'capability' : 'knowledge'
      const fn = row.kind === 'cap' ? 'restoreCapabilityEntry' : 'restoreKnowledgeEntry'
      const r = String(root || '<root>').replace(/\\/g, '/')
      return `node -e "import('./lib/${mod}.js').then(m=>m.${fn}('${r}','${row.id}')).then(x=>console.log(x))"`
    }
    function MemoryRow({ hit, active, query, t, onSelect }) {
      const triggers = (hit.triggers || []).slice(0, 3)
      const more = Math.max(0, (hit.triggers || []).length - triggers.length)
      return h('div', {
        className: 'dml-row', tabIndex: 0, role: 'button', 'data-active': active ? 'true' : 'false',
        'aria-pressed': active, onClick: () => onSelect(hit), onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(hit) } }
      }, [
        h('span', { key: 'b', className: 'dml-badge', 'data-kind': hit.kind }, kindBadge(hit.kind, t)),
        h('span', { key: 'm', className: 'dml-main' }, [
          h('span', { key: 'l1', className: 'dml-line1', title: hit.title }, highlight(truncateWidth(hit.title || hit.id, 80), query)),
          h('span', { key: 'l2', className: 'dml-line2' }, [
            ...triggers.map((tr, i) => h('span', { key: `c${i}`, className: 'dml-chip' }, tr)),
            hit.kind === 'kn' && hit.weightSummary ? h('span', { key: 'wt', className: 'dml-chip', title: hit.weightSummary }, `v${hit.version || 1}`) : null,
            hit.kind === 'kn' && hit.openReviews ? h('span', { key: 'or', className: 'dml-chip', 'data-warn': 'true' }, `待复盘 ${hit.openReviews}`) : null,
            more > 0 ? h('span', { key: 'more', className: 'dml-chip' }, `+${more}`) : null
          ])
        ]),
        h('span', { key: 't', className: 'dml-time' }, relTime(hit.updatedAt, currentLocale()))
      ])
    }

    /* 手动遗忘恢复页：只读后端的 forgotten 登记；恢复是显式动作，不与自动降权/归档混淆。 */
    function ForgottenView({ items, loading, busyId, onRestore, t }) {
      if (loading) return h('div', { className: 'dml-browse', 'data-testid': 'forgotten-view' }, [h('div', { key: 'sk', className: 'dml-skeleton', style: { margin: '8px' } })])
      return h('div', { className: 'dml-browse', 'data-testid': 'forgotten-view' }, [
        h('p', { key: 'h', className: 'dml-browse-hint' }, t('forgotten.hint')),
        ...(!items.length
          ? [h('div', { key: 'e', className: 'dml-forgotten-empty' }, t('forgotten.empty'))]
          : items.map((item) => h('div', { key: item.id, className: 'dml-row dml-forgotten-row', 'data-testid': `forgotten-${item.id}` }, [
            h('span', { key: 'b', className: 'dml-badge', 'data-kind': item.kind }, kindBadge(item.kind, t)),
            h('span', { key: 'm', className: 'dml-main' }, [
              h('span', { key: 'l1', className: 'dml-line1', title: item.title || item.id }, item.title || item.id),
              h('span', { key: 'l2', className: 'dml-line2' }, [
                h('span', { key: 't', className: 'dml-chip' }, `${t('forgotten.at')} ${item.forgottenAt ? relTime(item.forgottenAt, currentLocale()) : '—'}`)
              ])
            ]),
            h('button', {
              key: 'r', type: 'button', className: 'dml-btn dml-btn-sm', 'data-testid': `restore-${item.id}`,
              disabled: !!busyId, onClick: () => onRestore?.(item)
            }, busyId === item.id ? t('forgotten.restoring') : t('forgotten.restore'))
          ]))),
        h('p', { key: 'n', className: 'dml-forgotten-note' }, t('forgotten.note'))
      ])
    }

    let LOCALE = 'zh-CN'
    const currentLocale = () => LOCALE

    function DetailDrawer({ hit, detail, loading, onClose, onReveal, t, forget, onForget }) {
      const [expanded, setExpanded] = useState(false)
      const [script, setScript] = useState(null)
      const [confirmForget, setConfirmForget] = useState(false)
      const [forgetBusy, setForgetBusy] = useState(false)
      const [forgetError, setForgetError] = useState('')
      useEffect(() => { setConfirmForget(false); setForgetBusy(false); setForgetError('') }, [hit.id])
      useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape') onClose() }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [onClose])
      const meta = detail?.meta || {}
      const body = []
      if (loading) body.push(h('div', { key: 'ld', className: 'dml-skeleton' }))
      if (detail) {
        // v3.11 F4：命中理由（搜索结果的 hit 自带 why；召回抽屉的条目由 /state.lastRecall.why 补齐）。
        // 没有 why 的老数据不画这个段——宁可少一块，也不显示「得分 -」冒充证据。
        if (hit.why && typeof hit.why === 'object') {
          body.push(h('div', { key: 'why' }, [
            h('div', { key: 'k', className: 'dml-k' }, t('drawer.why')),
            h('div', { key: 'v', className: 'dml-v mono', 'data-testid': 'drawer-why' }, whyText(hit.why, hit.score, t))
          ]))
        }
        // t27（F9b）：遗忘信息 —— 上次使用天数 / 衰减档位 / 人话原因（与统计卡同源，都来自 forgettingView）
        if (forget && typeof forget === 'object') {
          body.push(h('div', { key: 'fg' }, [
            h('div', { key: 'k', className: 'dml-k' }, t('fog.lastUsed')),
            h('div', { key: 'v', className: 'dml-v mono', 'data-testid': 'drawer-forget' },
              `${forgetAgeText(forget, t)} · ${forgetTierLabel(forget.tier, t)}`),
            h('div', { key: 'r', className: 'dml-move-note', 'data-testid': 'drawer-forget-reason' }, forgetReasonText(forget, t))
          ]))
        }        if (hit.kind === 'pref') {
          body.push(h('div', { key: 'v' }, [
            h('div', { key: 'k', className: 'dml-k' }, t('drawer.value')),
            h('div', { key: 'b', className: 'dml-v mono clamp' + (expanded ? ' open' : ''), style: expanded ? { display: 'block' } : undefined }, detail.content)
          ]))
          if (meta.superseded_by) {
            body.push(h('div', { key: 'c' }, [
              h('div', { key: 'k', className: 'dml-k' }, t('drawer.chain')),
              h('div', { key: 'v', className: 'dml-v mono' }, `${meta.superseded_by} → ${hit.id}${meta.updatedAt ? ` @ ${String(meta.updatedAt).slice(0, 10)}` : ''}`)
            ]))
          }
        } else if (hit.kind === 'cap') {
          body.push(h('div', { key: 'v' }, [
            h('div', { key: 'k', className: 'dml-k' }, t('drawer.summary')),
            h('div', { key: 'b', className: 'dml-v' + (expanded ? '' : ' clamp') }, detail.content),
            h('button', { key: 'x', type: 'button', className: 'dml-linkbtn', style: { marginTop: '8px' }, onClick: () => setExpanded((v) => !v) }, expanded ? t('drawer.collapse') : t('drawer.expand'))
          ]))
          if (meta.howToUse) body.push(h('div', { key: 'hw' }, [h('div', { key: 'k', className: 'dml-k' }, t('drawer.howto')), h('div', { key: 'v', className: 'dml-v mono' }, String(meta.howToUse))]))
          const scripts = Array.isArray(meta.scripts) ? meta.scripts.map((s) => (typeof s === 'string' ? s : s?.name)).filter(Boolean) : []
          body.push(h('div', { key: 'cm' }, [
            h('div', { key: 'k', className: 'dml-k' }, t('drawer.capmeta')),
            h('div', { key: 'v', className: 'dml-v mono' }, `v${meta.version ?? 1} · ${scripts.length} ${t('drawer.scripts')}`)
          ]))
          if (scripts.length) {
            body.push(h('div', { key: 'sc' }, [
              h('div', { key: 'k', className: 'dml-k' }, t('drawer.scripts')),
              h('div', { key: 'v', style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
                scripts.slice(0, 20).map((name) => h('button', {
                  key: name, type: 'button', className: 'dml-chip dml-chip-btn', onClick: async () => {
                    setScript({ name, content: t('drawer.script.loading') })
                    try {
                      const r = await api(`/script?id=${encodeURIComponent(hit.id)}&name=${encodeURIComponent(name)}`)
                      setScript({ name, content: r.content || '' })
                    } catch (err) { setScript({ name, content: `[ERR] ${err.code || 'E_INTERNAL'}` }) }
                  }
                }, name))),
              script ? h('pre', { key: 'pre', className: 'dml-script' }, script.content) : null
            ]))
          }
        } else if (hit.kind === 'kn') {
          // v3 §9：知识抽屉 = 方法 → 权重表 → 复盘时间线 → 版本列表
          body.push(h('div', { key: 'v' }, [
            h('div', { key: 'k', className: 'dml-k' }, t('drawer.knMethod')),
            h('div', { key: 'b', className: 'dml-v' + (expanded ? '' : ' clamp') }, detail.content),
            h('button', { key: 'x', type: 'button', className: 'dml-linkbtn', style: { marginTop: '8px' }, onClick: () => setExpanded((v) => !v) }, expanded ? t('drawer.collapse') : t('drawer.expand'))
          ]))
          const params = Array.isArray(meta.parameters) ? meta.parameters : []
          if (params.length) {
            const maxW = Math.max(0.6, ...params.map((p) => Number(p.weight) || 0))
            body.push(h('div', { key: 'wt' }, [
              h('div', { key: 'k', className: 'dml-k' }, t('drawer.knWeights')),
              h('div', { key: 'b' }, params.map((p) => h('div', { key: p.key, className: 'dml-knrow' }, [
                h('span', { key: 'l', className: 'dml-knlabel', title: p.key }, p.label),
                h('span', { key: 'bar', className: 'dml-knbar', 'aria-hidden': 'true' }, h('i', { key: 'i', style: { width: `${Math.round(((Number(p.weight) || 0) / maxW) * 100)}%` } })),
                h('span', { key: 'w', className: 'dml-knnum mono' }, `${(Number(p.weight) || 0).toFixed(2)}`),
                h('span', { key: 'r', className: 'dml-knnum mono' }, `${Number(p.min).toFixed(2)}–${Number(p.max).toFixed(2)}`),
                h('span', { key: 'd', className: 'dml-knnum' }, p.direction === 'down' ? '↓' : '↑')
              ])))
            ]))
          }
          const reviews = Array.isArray(meta.reviews) ? meta.reviews : []
          if (reviews.length) {
            body.push(h('div', { key: 'rv' }, [
              h('div', { key: 'k', className: 'dml-k' }, t('drawer.knReviews')),
              h('ol', { key: 'l', className: 'dml-knrev' }, reviews.slice(-5).reverse().map((r, i) => h('li', { key: i }, [
                h('span', { key: 'a', className: 'mono' }, String(r.at || '').slice(0, 10)),
                h('span', { key: 'p' }, ` ${r.predicted || '?'} → ${r.actual || '?'}`),
                r.error !== null && r.error !== undefined ? h('span', { key: 'e', className: 'mono' }, ` (e=${r.error})`) : null,
                h('span', { key: 'v', className: 'dml-chip' }, `v${r.version || 1}`)
              ])))
            ]))
          }
          const versions = Array.isArray(meta.versions) ? meta.versions : []
          if (versions.length) {
            body.push(h('div', { key: 'vs' }, [
              h('div', { key: 'k', className: 'dml-k' }, t('drawer.knVersions')),
              h('div', { key: 'v', style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
                versions.map((v) => h('span', { key: v, className: 'dml-chip' }, `v${v}`)))
            ]))
          }
        } else {
          body.push(h('div', { key: 'v' }, [
            h('div', { key: 'k', className: 'dml-k' }, t('drawer.summary')),
            h('div', { key: 'b', className: 'dml-v' + (expanded ? '' : ' clamp') }, detail.content),
            h('button', { key: 'x', type: 'button', className: 'dml-linkbtn', style: { marginTop: '8px' }, onClick: () => setExpanded((v) => !v) }, expanded ? t('drawer.collapse') : t('drawer.expand'))
          ]))
          if (meta.archivedAt) body.push(h('div', { key: 'a' }, [h('div', { key: 'k', className: 'dml-k' }, t('drawer.archivedAt')), h('div', { key: 'v', className: 'dml-v mono' }, String(meta.archivedAt))]))
        }
        body.push(h('div', { key: 'tr' }, [
          h('div', { key: 'k', className: 'dml-k' }, t('drawer.triggers')),
          h('div', { key: 'v', style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
            (meta.triggers || []).slice(0, 20).map((tr, i) => h('span', { key: i, className: 'dml-chip' }, tr)))
        ]))
        if (hit.kind === 'ep') {
          body.push(h('button', { key: 'md', type: 'button', className: 'dml-linkbtn', onClick: () => onReveal('session', hit.id) }, t('drawer.openMd')))
        } else {
          body.push(h('p', { key: 'hint', className: 'dml-hint' }, t('drawer.hint')))
        }
        // 手动遗忘只对单条活跃对象开放；卷宗导览/话题子节点先不提供（避免误删整组或只删投影）。
        if (onForget && /^(pref|habit|ep|cap|kn)-[A-Za-z0-9_-]{1,64}$/.test(String(hit.id || ''))) {
          body.push(h('div', { key: 'forget', className: 'dml-forget-action', 'data-testid': 'drawer-forget-action' }, !confirmForget ? [
            h('button', {
              key: 'ask', type: 'button', className: 'dml-btn dml-btn-sm dml-btn-forget', 'data-testid': 'forget-item',
              onClick: () => { setForgetError(''); setConfirmForget(true) }
            }, t('forget.button'))
          ] : [
            h('p', { key: 'ct', className: 'dml-forget-confirm-title' }, t('forget.confirmTitle', { type: t(`forgotten.kind.${hit.kind}`) })),
            h('p', { key: 'cd', className: 'dml-forget-confirm-desc' }, t('forget.confirmDesc')),
            hit.kind === 'ep' ? h('p', { key: 'es', className: 'dml-forget-confirm-desc' }, t('forget.epScope')) : null,
            h('div', { key: 'cr', className: 'dml-forget-confirm-row' }, [
              h('button', {
                key: 'ok', type: 'button', className: 'dml-btn dml-btn-sm dml-btn-danger-solid', 'data-testid': 'forget-confirm',
                'data-confirm': 'true', disabled: forgetBusy,
                onClick: async () => {
                  if (forgetBusy) return
                  setForgetBusy(true); setForgetError('')
                  try {
                    const ok = await onForget(hit)
                    if (ok === false) setForgetError(t('forget.failed'))
                  } catch (err) {
                    setForgetError(`${t('forget.failed')}${err?.message || err?.code || ''}`)
                  } finally { setForgetBusy(false) }
                }
              }, forgetBusy ? t('forget.busy') : t('forget.confirmBtn')),
              h('button', {
                key: 'no', type: 'button', className: 'dml-btn dml-btn-sm', 'data-testid': 'forget-cancel',
                disabled: forgetBusy, onClick: () => { setConfirmForget(false); setForgetError('') }
              }, t('forget.cancel'))
            ]),
            forgetError ? h('p', { key: 'fe', className: 'dml-forget-error', role: 'alert' }, forgetError) : null
          ]))
        }
      }
      return h('aside', { className: 'dml-drawer dml-hud', 'aria-label': detail?.title || hit.id }, [
        h('div', { key: 'h', className: 'dml-drawer-head' }, [
          h('span', { key: 'b', className: 'dml-badge', 'data-kind': hit.kind }, kindBadge(hit.kind, t)),
          h('h3', { key: 't', className: 'dml-drawer-title' }, detail?.title || hit.title || hit.id),
          h('button', { key: 'x', type: 'button', className: 'dml-x', 'aria-label': t('drawer.close'), onClick: onClose }, '✕')
        ]),
        h('div', { key: 'b', className: 'dml-drawer-body' }, body)
      ])
    }

    /* t8：上次注入明细 —— HUD「命中 N」点开后列出 /state.lastRecall.hits 的条目。
       /state 只给 id（router 没透传 score/breakdown），所以逐条 /read 补齐标题与类型。
       无 hits 时不画空抽屉，直接给「本轮无召回」。 */
    function RecallDrawer({ recall, onClose, onSelect, t }) {
      useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape') onClose() }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [onClose])
      const ids = Array.isArray(recall?.ids) ? recall.ids : []
      const items = Array.isArray(recall?.items) ? recall.items : []
      const meta = [t('recall.sub').replace('{n}', String(items.length || ids.length)).replace('{c}', String(recall?.chars || 0))]
      if (recall?.at) meta.push(t('recall.at').replace('{at}', String(recall.at).slice(0, 19).replace('T', ' ')))
      const body = []
      if (recall?.loading) body.push(h('div', { key: 'ld', className: 'dml-skeleton', 'data-testid': 'recall-loading' }))
      if (!recall?.loading && !ids.length) {
        body.push(h('p', { key: 'none', className: 'dml-state', 'data-testid': 'recall-empty' }, t('recall.empty')))
      }
      if (ids.length) {
        body.push(h('p', { key: 'sub', className: 'dml-sub', 'data-testid': 'recall-sub' }, meta.join(' · ')))
        body.push(h('div', { key: 'rows', className: 'dml-list', 'data-testid': 'recall-rows' },
          items.map((it) => h('div', { key: it.id, className: 'dml-recall-item' }, [
            h(MemoryRow, { key: 'r', hit: it, active: false, query: '', t, onSelect }),
            // v3.11 F4：每条下面直接说「为什么是这条」，不用再点开才知道
            h('span', {
              key: 'w', className: 'dml-sav-sub dml-why', 'data-testid': `recall-why-${it.id}`,
              title: t('drawer.why')
            }, whyText(it.why, it.score, t))
          ]))))
        if (recall?.missing > 0) body.push(h('p', { key: 'miss', className: 'dml-hint', 'data-testid': 'recall-missing' }, t('recall.missing').replace('{n}', String(recall.missing))))
        body.push(h('p', { key: 'hint', className: 'dml-hint' }, t('recall.hint')))
      }
      return h('aside', { className: 'dml-drawer dml-hud', 'data-testid': 'recall-drawer', 'aria-label': t('recall.title') }, [
        h('div', { key: 'h', className: 'dml-drawer-head' }, [
          h('span', { key: 'b', className: 'dml-badge' }, '↺'),
          h('h3', { key: 't', className: 'dml-drawer-title' }, t('recall.title')),
          h('button', { key: 'x', type: 'button', className: 'dml-x', 'aria-label': t('drawer.close'), onClick: onClose }, '✕')
        ]),
        h('div', { key: 'b', className: 'dml-drawer-body' }, body)
      ])
    }

    /* t30：迁移向导（替代浏览器弹窗输入 —— Electron 渲染进程不支持 prompt()，旧流程点了没反应）
       流程：输入 → 校验（/root/validate）→ 确认（v7.6：说明旧位置改名备份，新位置接管）→ /root/migrate → 结果可见 */
    function MoveRootPanel({ root, t, onClose, onDone }) {
      const [pathValue, setPathValue] = useState(root || '')
      const [checking, setChecking] = useState(false)
      const [check, setCheck] = useState(null)
      const [busy, setBusy] = useState(false)
      const [result, setResult] = useState(null)
      const describe = (err) => `${err?.code || 'E_INTERNAL'}${err?.message ? ` · ${err.message}` : ''}`
      const runCheck = async () => {
        if (checking || busy || !String(pathValue).trim()) return
        setChecking(true); setCheck(null); setResult(null)
        try {
          const r = await api('/root/validate', { method: 'POST', body: { root: String(pathValue).trim() } })
          setCheck({ ok: true, message: r?.message || t('root.panel.ok') })
        } catch (err) {
          setCheck({ ok: false, message: describe(err) })
        } finally { setChecking(false) }
      }
      const migrate = async () => {
        if (busy || !check?.ok) return
        setBusy(true); setResult(null)
        try {
          const r = await api('/root/migrate', { method: 'POST', body: { root: String(pathValue).trim(), confirm: true } })
          setResult({
            ok: true,
            message: r?.root || String(pathValue).trim(),
            backup: r?.backup || '',
            keepFailed: r?.note === 'old-root-keep-failed'
          })
          onDone?.(r?.root || String(pathValue).trim())
        } catch (err) {
          setResult({ ok: false, message: describe(err) })
        } finally { setBusy(false) }
      }
      return h('div', { className: 'dml-move', role: 'group', 'aria-label': t('root.panel.title') }, [
        h('p', { key: 'n', className: 'dml-move-note' }, t('root.panel.keep')),
        h('div', { key: 'r', className: 'dml-move-row' }, [
          h('input', {
            key: 'i', className: 'dml-input', type: 'text', value: pathValue,
            placeholder: t('root.panel.placeholder'), 'aria-label': t('root.panel.placeholder'),
            onChange: (e) => { setPathValue(e.target.value); setCheck(null); setResult(null) }
          }),
          h('button', { key: 'c', type: 'button', className: 'dml-btn', disabled: checking || busy, onClick: runCheck },
            checking ? t('root.panel.checking') : t('root.panel.check')),
          h('button', { key: 'x', type: 'button', className: 'dml-btn', disabled: busy, onClick: () => onClose?.() }, t('root.panel.cancel'))
        ]),
        check
          ? h('p', { key: 'k', className: 'dml-move-line', 'data-ok': check.ok ? 'true' : 'false', role: 'status' },
            (check.ok ? 'OK · ' : 'ERR · ') + check.message)
          : null,
        check?.ok
          ? h('div', { key: 'm', className: 'dml-move-row' }, [
            h('button', { key: 'g', type: 'button', className: 'dml-btn', disabled: busy, onClick: migrate },
              busy ? t('root.panel.migrating') : t('root.panel.migrate'))
          ])
          : null,
        result
          ? h('p', { key: 'res', className: 'dml-move-line', 'data-ok': result.ok ? 'true' : 'false', role: 'status' },
            (result.ok ? `${t('root.panel.done')}${result.message}` : `${t('toast.failed')}${result.message}`))
          : null,
        result?.ok && result.backup
          ? h('p', { key: 'bak', className: 'dml-move-note' }, `${t('root.panel.backup')}${result.backup}`)
          : null,
        result?.ok && result.keepFailed
          ? h('p', { key: 'kf', className: 'dml-move-note', role: 'alert' }, t('root.panel.keepFailed'))
          : null,
        result?.ok ? h('p', { key: 'rs', className: 'dml-move-note' }, t('root.panel.restart')) : null
      ])
    }

    // ------------------------------------------------------------------
    // v3.2 §5.4：价值门控只读提示 + 抽屉（不占情节列表、无补归档按钮）
    // ------------------------------------------------------------------
    const VG_REASON_KEY = { social: 'vg.reason.social', 'image-only': 'vg.reason.image-only', 'no-signal': 'vg.reason.no-signal', 'llm-skip': 'vg.reason.no-signal' }
    function ValueGateHint({ valueGate, t, onOpen }) {
      const n = Number(valueGate?.skipped) || 0
      if (!n) return null
      return h('div', { key: 'vg', className: 'dml-vg-hint', 'data-testid': 'vg-hint', role: 'status' }, [
        h('span', { key: 's', className: 'dml-vg-text' }, t('vg.skipped').replace('{n}', String(n))),
        h('button', { key: 'b', type: 'button', className: 'dml-vg-view', onClick: onOpen, 'aria-haspopup': 'dialog' }, t('vg.view'))
      ])
    }
    // v3.3：抽屉补「删除跳过记录」——之前这个横幅只能看不能删（两步确认，3s 自动收回）
    function ValueGateDrawer({ recent, total, t, onClose, onClear, clearing }) {
      const rows = Array.isArray(recent) ? recent : []
      const n = Math.max(Number(total) || 0, rows.length)
      const [confirming, setConfirming] = useState(false)
      const timerRef = useRef(null)
      useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current) }, [])
      const click = () => {
        if (clearing) return
        if (!confirming) {
          setConfirming(true)
          timerRef.current = setTimeout(() => setConfirming(false), 3000)
          return
        }
        if (timerRef.current) clearTimeout(timerRef.current)
        setConfirming(false)
        onClear?.()
      }
      return h('aside', { className: 'dml-drawer dml-hud dml-vg-drawer', role: 'dialog', 'aria-modal': 'false', 'data-testid': 'vg-drawer', 'aria-label': t('vg.title') }, [
        h('div', { key: 'h', className: 'dml-drawer-head' }, [
          h('h3', { key: 't', className: 'dml-drawer-title' }, t('vg.title')),
          h('button', { key: 'x', type: 'button', className: 'dml-drawer-x', 'aria-label': t('drawer.close'), onClick: onClose }, '×')
        ]),
        h('div', { key: 'b', className: 'dml-drawer-body' }, [
          rows.length
            ? h('ul', { key: 'l', className: 'dml-vg-list' }, rows.slice(0, 10).map((r, i) => h('li', { key: `${r.sessionId || 'x'}-${i}`, className: 'dml-vg-row' }, [
              h('span', { key: 'w', className: 'dml-vg-when mono' }, String(r.at || '').replace('T', ' ').slice(0, 19)),
              h('span', { key: 'r', className: 'dml-vg-reason' }, t(VG_REASON_KEY[r.code] || 'vg.reason.no-signal')),
              h('span', { key: 'c', className: 'dml-vg-meta mono' }, `${Number(r.userChars) || 0} 字 · ${Number(r.turns) || 0} 轮 · ${Number(r.toolCalls) || 0} 工具`)
            ])))
            : h('p', { key: 'e', className: 'dml-move-note' }, t('vg.empty')),
          h('p', { key: 'n', className: 'dml-move-note' }, t('vg.note'))
        ]),
        h('div', { key: 'f', className: 'dml-vg-foot' }, [
          h('p', { key: 'h', className: 'dml-move-note' }, t('vg.clearHint')),
          h('button', {
            key: 'c', type: 'button', className: 'dml-btn dml-btn-sm dml-btn-warn', 'data-testid': 'vg-clear',
            'data-confirm': confirming ? 'true' : 'false', disabled: clearing || n === 0, onClick: click
          }, clearing ? t('vg.clearing') : (confirming ? t('st.gateClearConfirm').replace('{n}', String(n)) : t('vg.clear')))
        ])
      ])
    }

    // ------------------------------------------------------------------
    // v3.3 统计 tab：调用流水 / 门控 / 节省 —— 概览前台不再摆这两行
    // ------------------------------------------------------------------
    // v3.4：habits=使用习惯计数（/state 顶层 habits）、habitRows=习惯行（/list?kind=habit）。
    // 两者都可缺——后端未接线时按「暂无习惯」空态渲染，绝不因为缺字段把统计页打崩。
    function StatsView({ stats, loading, error, onRetry, t, onOpenGate, onClearGate, clearing, habits, habitRows, habitsLoading, forgetting, forgetRoot, labelOf }) {
      const [confirming, setConfirming] = useState(false)
      const [byCapOpen, setByCapOpen] = useState(false)
      // v3.7（t21）：日/周/月口径存在组件 state 里 —— 8s 轮询只换 stats，不重置用户的选择
      const [savRange, setSavRange] = useState('day')
      // v3.16：次级明细的展开状态（默认全收起）；8s 轮询只换 stats，不重置用户展开/收起的选择
      const [details, setDetails] = useState({})
      const timerRef = useRef(null)
      useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current) }, [])
      useEffect(() => { setConfirming(false) }, [stats?.valueGate?.skipped])

      if (!stats) {
        if (error) {
          return h('div', { className: 'dml-browse', 'data-testid': 'stats-error' }, [
            h('p', { key: 'e', className: 'dml-browse-hint' }, `${t('st.error')}：${error}`),
            h('button', { key: 'r', type: 'button', className: 'dml-btn dml-btn-sm', onClick: onRetry }, t('st.retry'))
          ])
        }
        return h('div', { className: 'dml-browse' }, [h('div', { key: 'sk', className: 'dml-skeleton', style: { margin: '8px' } })])
      }

      const calls = stats.calls || {}
      const recalls = stats.recalls || {}
      const gate = stats.valueGate || {}
      const savings = stats.savings || {}
      // v3.7（t21）：节省账；v3.14（t3）重做成「两张独立账本 + 行内可验证等式」——
      // 用户抱怨的「数对不上」，根因就是旧卡片把跨账本的数字塞进一行还叫「净额」。
      const savTotals = savings.totals && typeof savings.totals === 'object' ? savings.totals : null
      const savedTok = Math.round(Number(savTotals?.savedTokens ?? savings.savedTokens ?? 0) || 0)
      const spentTok = Math.round(Number(savTotals?.spentTokens ?? 0) || 0)
      const recallTok = Math.max(0, Math.round(Number(savTotals?.recallTokens ?? 0) || 0))
      const recallCount = Math.max(0, Math.round(Number(savTotals?.recalls ?? 0) || 0))
      const reuseCount = Math.max(0, Math.round(Number(savTotals?.reuses ?? 0) || 0))
      const recallUnavail = Math.max(0, Math.round(Number(savTotals?.recallTokensUnavailable ?? 0) || 0))
      // v3.12：审计里指向已删除能力的记账行——后端已把它们排除在 savedTokens 之外，
      // 这里只负责「把被排除掉的东西说出来」，否则用户会以为收益突然自己蒸发了。
      const orphanRows = Math.max(0, Math.round(Number(savings?.orphanRows ?? 0) || 0))
      const orphanTok = Math.max(0, Math.round(Number(savings?.orphanSavedTokens ?? 0) || 0))
      // v3.13（F3/t14）：三分法账目只从后端 accounting 出口取，前端不重算、不跨账对减。
      const acc = savings.accounting && typeof savings.accounting === 'object' ? savings.accounting : null
      const accNum = (v) => Math.round(Number(v) || 0)
      const paybackText = acc && Number.isFinite(Number(acc.paybackRatio)) && accNum(acc.recallTaxTokens) > 0
        ? Number(acc.paybackRatio).toFixed(2)
        : null
      // 召回税的可解释性：20,622 里有 9,818 是按字符估算出来的。
      // 用户看到 10,804（精确）与 20,622（含估算）并列时，必须能当场对上这两个数。
      const taxEstimated = Math.max(0, Math.round(Number(savTotals?.recallTokensEstimated ?? 0) || 0))
      const taxEstimatedRows = Math.max(0, Math.round(Number(savTotals?.estimatedRows ?? 0) || 0))
      const recallTaxTok = acc
        ? accNum(acc.recallTaxTokens)
        : Math.max(0, recallTok + taxEstimated)
      const oneOffTok = acc ? accNum(acc.oneOffSavedTokens) : savedTok
      const capLoadTok = acc ? accNum(acc.capLoadTokens) : Math.max(0, spentTok - recallTok)
      const netCapTok = acc ? accNum(acc.netCapabilityTokens) : savedTok - capLoadTok
      const injectedTok = acc ? accNum(acc.injectedTokens ?? acc.recallTaxTokens + acc.capLoadTokens) : Math.max(0, spentTok)
      // 摘要行与图表：三类计数（命中 / 未命中 / 工具）相加等于总行数，这次要让它看得见
      const byKind = calls.byKind && typeof calls.byKind === 'object' ? calls.byKind : {}
      const recallHits = Math.max(0, Math.round(Number(byKind.recall ?? 0) || 0))
      const recallMisses = Math.max(0, Math.round(Number(byKind.miss ?? 0) || 0))
      const toolCalls = Math.max(0, Math.round(Number(byKind.tool ?? 0) || 0))
      const hitRate = recallHits + recallMisses > 0 ? Math.round((recallHits / (recallHits + recallMisses)) * 100) : null
      // v6.3：质量口径。零命中率每轮必为 0（pinned 侧写必注），所以用「每次带回几条」说话。
      const avgHits = Math.max(0, Math.round((Number(stats.recalls?.avgHits ?? 0) || 0) * 100) / 100)
      // 摘要里的「近 N 天注入」必须与账本同一口径；旧数据没有 accounting 时退回后端估算值，绝不显示 0
      const injectedShown = recallTaxTok > 0 ? recallTaxTok : Math.max(0, Math.round(Number(recalls.estTokens ?? 0) || 0))
      // 三档口径：切的是 buckets 里的 key，不是再算一遍数（后端已分桶并按 key 升序）
      const SAV_RANGES = [
        ['day', 'savings.byDay', 'daily'],
        ['week', 'savings.byWeek', 'weekly'],
        ['month', 'savings.byMonth', 'monthly']
      ]
      const activeRange = SAV_RANGES.find((r) => r[0] === savRange) || SAV_RANGES[0]
      const savRows = Array.isArray(savings.buckets?.[activeRange[2]]) ? savings.buckets[activeRange[2]] : []
      // 日桶行内两条等式都要能在界面上验证：税 + 载入 = 注入；节省 − 载入 = 能力账净收益。
      const bucketNums = (row) => {
        const saved = Math.max(0, Math.round(Number(row?.savedTokens ?? row?.saved ?? 0) || 0))
        const tax = Math.max(0, Math.round(Number(row?.recallTaxTokens ?? row?.recallTokens ?? 0) || 0))
        const load = Math.max(0, Math.round(Number(row?.capLoadTokens ?? 0) || 0))
        return { saved, tax, load, injected: tax + load }
      }
      const savRowMax = Math.max(1, ...savRows.map((r) => {
        const n = bucketNums(r)
        return Math.max(n.injected, n.saved)
      }))
      // v3.4（需求③）：习惯计数优先取 /stats（同一次轮询最新），退回 /state 顶层 habits
      const habitsCounts = habits && typeof habits === 'object' ? habits : {}
      const habitsActive = Number(habitsCounts.active ?? 0) || 0
      const habitsDeleted = Number(habitsCounts.deleted ?? 0) || 0
      const habitsLastAt = habitsCounts.lastAt || null
      const habitList = Array.isArray(habitRows) ? habitRows : []
      const days = Array.isArray(stats.days) ? stats.days : []
      // 两条轨道各自的刻度：召回按「尝试数」、工具按「调用数」，互不拉伸
      const maxRecall = Math.max(1, ...days.map((d) => (d.recall || 0) + (d.miss || 0)))
      const maxTool = Math.max(1, ...days.map((d) => d.tool || 0))
      const gateTotal = Number(gate.skipped || 0)

      const clickClear = () => {
        if (clearing) return
        if (!confirming) {
          setConfirming(true)
          timerRef.current = setTimeout(() => setConfirming(false), 3000)
          return
        }
        if (timerRef.current) clearTimeout(timerRef.current)
        setConfirming(false)
        onClearGate?.()
      }

      // v3.14（t3）：账本行 = 标签 / 数字 / 单位 / 等式 / 解释，五件事各就各位。
      // data-test 挂在数字上，测试取到的就是那个值本身。
      const ledgerRow = (key, testId, label, value, opts = {}) => h('div', {
        key,
        className: 'dml-sav-ledger-row',
        ...(opts.total ? { 'data-total': 'true' } : {}),
        ...(opts.title ? { title: opts.title } : {})
      }, [
        h('span', { key: 'k', className: 'dml-sav-ledger-k' }, label),
        h('b', { key: 'v', className: opts.cls || '', 'data-test': testId }, value),
        h('span', { key: 'u', className: 'dml-sav-unit' }, t('savings.unit')),
        opts.eq ? h('span', { key: 'e', className: 'dml-sav-ledger-eq' }, opts.eq) : null,
        opts.sub ? h('span', { key: 's', className: 'dml-sav-sub' }, opts.sub) : null
      ])

      const detailOpen = (id) => !!(details && details[id])
      const toggleDetail = (id) => setDetails((prev) => ({ ...(prev && typeof prev === 'object' ? prev : {}), [id]: !(prev && prev[id]) }))
      // v3.16：可展开的次级区域 —— 默认全部收起；点开才挂载原内容（不丢任何一块），再点收起。
      const detail = (id, titleKey, hintKey, testId, body) => {
        const open = detailOpen(id)
        const bodyId = 'dml-st-detail-' + id
        return h('section', { key: 'd-' + id, className: 'dml-st-detail', 'data-testid': testId, 'data-open': open ? 'true' : 'false' }, [
          h('button', {
            key: 't',
            type: 'button',
            className: 'dml-st-detail-toggle',
            'data-testid': testId + '-toggle',
            'aria-expanded': open ? 'true' : 'false',
            'aria-controls': bodyId,
            onClick: () => toggleDetail(id)
          }, [
            h('span', { key: 'x', className: 'dml-st-detail-title' }, t(titleKey)),
            h('span', { key: 'c', className: 'dml-st-detail-chev', 'aria-hidden': 'true' }, open ? '−' : '+')
          ]),
          open
            ? h('div', { key: 'b', id: bodyId, className: 'dml-st-detail-body', role: 'region', 'aria-label': t(titleKey) }, [
                h('p', { key: 'lead', className: 'dml-st-detail-lead' }, t(hintKey)),
                ...body
              ])
            : null
        ])
      }

      const daysShown = stats.range?.days ?? 7
      const autoAttempts = recallHits + recallMisses
      const totalCalls = calls.total ?? 0
      const kpiTimes = t('st.timesUnit')
      // 首屏只给一句结论：总次数；有自动想起时再说清「每 100 次里用上几次」。
      const headline = totalCalls === 0
        ? t('st.leadEmpty')
        : (t('st.leadTotal').replace('{d}', String(daysShown)).replace('{n}', String(totalCalls)) + (autoAttempts === 0
          ? t('st.leadNoAuto').replace('{tool}', String(toolCalls))
          : t('st.leadRate').replace('{rate}', String(hitRate)).replace('{hits}', String(recallHits)).replace('{n}', String(autoAttempts))))

      return h('div', { className: 'dml-browse dml-st', 'data-testid': 'stats-view' }, [
        h('div', { key: 'hd', className: 'dml-st-head' }, [
          h('p', { key: 's', className: 'dml-browse-hint' }, t('st.sub')),
          h('span', { key: 'r', className: 'dml-chip' }, t('st.days').replace('{n}', String(daysShown)))
        ]),
        h('p', { key: 'lead', className: 'dml-st-lead', 'data-testid': 'stats-lead' }, headline),
        // 首屏只看三个关键数字：自动想起（用上 / 没找到）、助手主动翻找、今天用了多少次。
        // data-kpi / testid 与旧摘要一一对应，口径与后端一致，前端只做除法求百分比。
        h('div', { key: 'summary', className: 'dml-st-kpis', 'data-testid': 'stats-summary' }, [
          h('div', { key: 'recall', className: 'dml-st-kpi', 'data-kpi': 'recall' }, [
            h('span', { key: 'l', className: 'dml-st-kpi-label' }, t('st.kpiRecall')),
            h('span', { key: 'v', className: 'dml-st-kpi-num' }, [
              h('b', { key: 'n' }, String(autoAttempts)),
              h('small', { key: 'u' }, kpiTimes)
            ]),
            h('span', { key: 'sub', className: 'dml-st-kpi-sub' }, [
              t('st.hit') + ' ',
              h('b', { key: 'h', 'data-testid': 'stats-hits' }, String(recallHits)),
              ' · ' + t('st.miss') + ' ',
              h('b', { key: 'm', 'data-testid': 'stats-misses' }, String(recallMisses))
            ]),
            h('span', { key: 'hint', className: 'dml-st-kpi-hint' }, [
              t('st.kpiRecallHint'),
              hitRate != null
                ? h('b', { key: 'r', className: 'dml-st-kpi-rate', 'data-testid': 'stats-hit-rate-top' }, ' · ' + t('st.kpiHitRate').replace('{n}', String(hitRate)))
                : null,
              avgHits > 0
                ? h('b', { key: 'a', className: 'dml-st-kpi-rate', 'data-testid': 'stats-avg-hits' }, ' · ' + t('st.kpiAvgHits').replace('{n}', String(avgHits)))
                : null
            ])
          ]),
          h('div', { key: 'tool', className: 'dml-st-kpi', 'data-kpi': 'tool', title: t('st.toolHint') }, [
            h('span', { key: 'l', className: 'dml-st-kpi-label' }, t('st.kpiTool')),
            h('span', { key: 'v', className: 'dml-st-kpi-num' }, [
              h('b', { key: 'n', 'data-testid': 'stats-tool' }, String(toolCalls)),
              h('small', { key: 'u' }, kpiTimes)
            ]),
            h('span', { key: 'hint', className: 'dml-st-kpi-hint' }, t('st.kpiToolHint'))
          ]),
          h('div', { key: 'today', className: 'dml-st-kpi', 'data-kpi': 'today' }, [
            h('span', { key: 'l', className: 'dml-st-kpi-label' }, t('st.kpiToday')),
            h('span', { key: 'v', className: 'dml-st-kpi-num' }, [
              h('b', { key: 'n' }, String(calls.today ?? 0)),
              h('small', { key: 'u' }, kpiTimes)
            ]),
            h('span', { key: 'hint', className: 'dml-st-kpi-hint' }, t('st.kpiTodayHint'))
          ])
        ]),
        h('div', { key: 'dh', className: 'dml-st-details-head' }, [
          h('span', { key: 't', className: 'dml-st-details-h' }, t('st.details')),
          h('span', { key: 'n', className: 'dml-st-details-note' }, t('st.detailsNote'))
        ]),
        h('div', { key: 'details', className: 'dml-st-details', 'data-testid': 'stats-details' }, [
          detail('usage', 'st.dUsage', 'st.dUsageHint', 'stats-detail-usage', [
            h('div', { key: 'meta', className: 'dml-st-meta', 'data-testid': 'stats-usage-meta' }, [
              h('span', { key: 't', className: 'dml-st-meta-i', 'data-kpi': 'total' }, [
                t('st.total') + ' ',
                h('b', { key: 'v' }, String(totalCalls))
              ]),
              injectedShown > 0
                ? h('span', { key: 'tok', className: 'dml-st-meta-i', 'data-kpi': 'injected' },
                  t('st.injected').replace('{d}', String(daysShown)).replace('{n}', fmtTok(injectedShown)))
                : null,
              calls.toolFailed
                ? h('span', { key: 'fail', className: 'dml-st-meta-i' }, t('st.toolFail') + ' ' + calls.toolFailed)
                : null
            ]),
                    h('div', { key: 'd', className: 'dml-st-card' }, [
          h('div', { key: 'h', className: 'dml-st-card-h' }, [
            h('b', { key: 'b' }, t('st.days').replace('{n}', String(stats.range?.days ?? 7))),
            // 图例三色仍是命中 / 未命中 / 工具，但下面的轨道分开画：色块只负责「这条颜色是什么」
            h('div', { key: 'g', className: 'dml-legend' }, [
              h('span', { key: 'r', className: 'dml-legend-i', 'data-test': 'legend-recall' }, [
                h('i', { key: 'sw', className: 'dml-legend-sw dml-legend-sw-r' }),
                h('span', { key: 'l', className: 'dml-legend-l' }, t('st.legendRecall'))
              ]),
              h('span', { key: 'm', className: 'dml-legend-i', 'data-test': 'legend-miss' }, [
                h('i', { key: 'sw', className: 'dml-legend-sw dml-legend-sw-m' }),
                h('span', { key: 'l', className: 'dml-legend-l' }, t('st.legendMiss'))
              ]),
              h('span', { key: 't', className: 'dml-legend-i', 'data-test': 'legend-tool' }, [
                h('i', { key: 'sw', className: 'dml-legend-sw dml-legend-sw-t' }),
                h('span', { key: 'l', className: 'dml-legend-l' }, t('st.legendTool'))
              ])
            ])
          ]),
          h('div', { key: 'rc', className: 'dml-st-sub', 'data-testid': 'stats-recall-chart' }, [
            h('div', { key: 'h', className: 'dml-st-sub-h' }, [
              h('span', { key: 't', className: 'dml-k' }, t('st.recallChart')),
              hitRate != null
                ? h('span', { key: 'r', className: 'dml-k mono', 'data-testid': 'stats-hit-rate' },
                  t('st.hitRate').replace('{n}', String(hitRate)))
                : null
            ]),
            h('div', { key: 'l', className: 'dml-st-days' }, days.map((d) => {
              const hits = d.recall || 0
              const miss = d.miss || 0
              const n = hits + miss
              const w = (v) => `${Math.round((v / maxRecall) * 100)}%`
              return h('div', {
                key: d.day, className: 'dml-st-day', 'data-day': d.day,
                title: `${d.day} · ${t('st.hit')} ${hits} / ${t('st.miss')} ${miss}`
              }, [
                h('span', { key: 'k', className: 'dml-st-day-k mono' }, String(d.day || '').slice(5)),
                h('span', { key: 'b', className: 'dml-st-bar' }, [
                  hits ? h('i', { key: 'r', className: 'dml-st-b-r', style: { width: w(hits) } }) : null,
                  miss ? h('i', { key: 'm', className: 'dml-st-b-m', style: { width: w(miss) } }) : null
                ]),
                h('span', { key: 'n', className: 'dml-st-day-v mono' }, n ? String(n) : '·')
              ])
            })),
            h('p', { key: 'n', className: 'dml-st-note' }, t('st.recallNote'))
          ]),
          h('div', { key: 'tc', className: 'dml-st-sub', 'data-testid': 'stats-tool-chart' }, [
            h('div', { key: 'h', className: 'dml-st-sub-h' }, [
              h('span', { key: 't', className: 'dml-k' }, t('st.toolChart')),
              h('span', { key: 'v', className: 'dml-k mono' }, String(toolCalls))
            ]),
            h('div', { key: 'l', className: 'dml-st-days' }, days.map((d) => {
              const n = d.tool || 0
              return h('div', {
                key: d.day, className: 'dml-st-day', 'data-day': d.day,
                title: `${d.day} · ${t('st.tool')} ${n}`
              }, [
                h('span', { key: 'k', className: 'dml-st-day-k mono' }, String(d.day || '').slice(5)),
                h('span', { key: 'b', className: 'dml-st-bar' }, [
                  n ? h('i', { key: 't', className: 'dml-st-b-t', style: { width: `${Math.round((n / maxTool) * 100)}%` } }) : null
                ]),
                h('span', { key: 'n', className: 'dml-st-day-v mono' }, n ? String(n) : '·')
              ])
            })),
            h('p', { key: 'n', className: 'dml-st-note' }, t('st.toolNote'))
          ])
        ]),

          ]),
          detail('tools', 'st.dTools', 'st.dToolsHint', 'stats-detail-tools', [
                    h('div', { key: 't', className: 'dml-st-card', 'data-testid': 'stats-tools' }, [
          h('div', { key: 'h', className: 'dml-st-card-h' }, [h('b', { key: 'b' }, t('st.toolsTitle'))]),
          Array.isArray(stats.tools) && stats.tools.length
            ? h('div', { key: 'l', className: 'dml-st-tools' }, stats.tools.slice(0, 8).map((row) => h('div', { key: row.tool, className: 'dml-st-tool' }, [
                h('span', { key: 'n', className: 'mono' }, row.tool),
                h('span', { key: 'c', className: 'dml-st-tool-n' }, `${t('st.toolCount')} ${row.count}`),
                row.avgMs ? h('span', { key: 'a', className: 'dml-st-tool-n mono' }, `${t('st.toolAvg')} ${row.avgMs}ms`) : null,
                row.failed ? h('span', { key: 'f', className: 'dml-st-tool-f' }, `${t('st.toolFail')} ${row.failed}`) : null
              ])))
            : h('p', { key: 'e', className: 'dml-move-note' }, t('st.toolsEmpty'))
        ]),

                    h('div', { key: 'm', className: 'dml-st-card', 'data-testid': 'stats-miss' }, [
          h('div', { key: 'h', className: 'dml-st-card-h' }, [h('b', { key: 'b' }, t('st.missTitle'))]),
          Array.isArray(stats.misses?.topQueries) && stats.misses.topQueries.length
            ? h('div', { key: 'l', className: 'dml-st-chips' }, stats.misses.topQueries.map((q) => h('span', {
                key: q.query, className: 'dml-chip', title: q.query
              }, `${truncateWidth(q.query, 24)}${q.count > 1 ? ` ×${q.count}` : ''}`)))
            : h('p', { key: 'e', className: 'dml-move-note' }, t('st.missEmpty'))
        ]),

          ]),
          detail('savings', 'st.dSavings', 'st.dSavingsHint', 'stats-detail-savings', [
                    h('div', { key: 's', className: 'dml-st-card', 'data-testid': 'stats-savings', 'data-test': 'savings-card' }, [
          h('div', { key: 'h', className: 'dml-st-card-h' }, [
            h('b', { key: 'b' }, t('savings.title')),
            savings.lastAt
              ? h('span', { key: 'a', className: 'dml-k', 'data-testid': 'stats-saved-last' },
                `${t('st.savedLast')} ${relTime(savings.lastAt, currentLocale())}`)
              : null
          ]),
          // v3.13（F3/t14）+ v3.14（t3）：一张账本，两条账，每行都带着能当场验算的等式。
          // 能力账：节省 − 载入 = 净收益；召回账：税 + 载入 = 注入合计。
          // 数据只从 savings.accounting（lib/stats.js 的 accountingView）取，前端不重算、不跨账对减。
          h('div', {
            key: 'acc', className: 'dml-sav-ledger', 'data-test': 'savings-ledger', 'data-testid': 'savings-accounting'
          }, acc
            ? [
                h('div', { key: 'h1', className: 'dml-sav-ledger-h' }, t('savings.ledger.capHead')),
                ledgerRow('r1', 'acc-one-off', t('savings.ledgerOneOff'), `+${fmtTok(oneOffTok)}`, {
                  cls: 'dml-sav-pos',
                  title: t('savings.oneOffHelp'),
                  sub: [
                    reuseCount > 0 || savings.savedCny != null
                      ? t('savings.oneOffSub')
                        .replace('{n}', String(reuseCount))
                        .replace('{cny}', `${t('hud.cny')}${fmtCny(savings.savedCny)}`)
                      : '',
                    orphanRows > 0 ? t('savings.orphanNote').replace('{n}', fmtTok(orphanTok)) : ''
                  ].filter(Boolean).join(' · ')
                }),
                ledgerRow('r2', 'acc-cap-load', t('savings.ledgerLoad'), `−${fmtTok(capLoadTok)}`, {
                  title: t('savings.loadHelp')
                }),
                ledgerRow('r3', 'acc-net-cap', t('savings.ledgerNetCap'), fmtSignedTok(netCapTok), {
                  total: true,
                  cls: netCapTok >= 0 ? 'dml-sav-pos' : 'dml-sav-neg',
                  eq: t('savings.eqNetCap').replace('{a}', fmtTok(oneOffTok)).replace('{b}', fmtTok(capLoadTok))
                }),
                h('div', { key: 'h2', className: 'dml-sav-ledger-h' }, t('savings.ledger.taxHead')),
                ledgerRow('r4', 'acc-recall-tax', t('savings.ledgerTax'), fmtTok(recallTaxTok), {
                  title: t('savings.taxHelp'),
                  sub: [
                    recallCount > 0
                      ? (taxEstimated > 0
                        ? t('savings.taxSub')
                          .replace('{n}', String(recallCount))
                          .replace('{e}', fmtTok(taxEstimated))
                          .replace('{r}', String(taxEstimatedRows))
                        : t('savings.taxSubExact').replace('{n}', String(recallCount)))
                      : '',
                    recallUnavail > 0 ? t('savings.unrecorded').replace('{n}', fmtTok(recallUnavail)) : ''
                  ].filter(Boolean).join('；')
                }),
                ledgerRow('r5', 'acc-injected', t('savings.ledgerInjected'), fmtTok(injectedTok), {
                  total: true,
                  eq: t('savings.eqInjected').replace('{a}', fmtTok(recallTaxTok)).replace('{b}', fmtTok(capLoadTok)),
                  sub: t('savings.injectedHelp')
                }),
                paybackText
                  ? h('p', { key: 'p', className: 'dml-sav-ledger-eq', 'data-test': 'acc-payback' }, [
                      t('savings.payback').replace('{x}', paybackText),
                      // 口径说明常驻：它解释这个倍数怎么来的、多少算划算，不是告警。
                      h('span', { key: 'h', className: 'dml-sav-sub' }, ` · ${t('savings.paybackHint')}`)
                    ])
                  : null,
                h('p', { key: 'n', className: 'dml-sav-acc-note', 'data-test': 'acc-note' }, t('savings.acc.note')),
                // 用户第二次指出的问题：界面上用了「召回税 / 能力载入」，却从没解释过是什么。
                // 术语表就放在它们出现的地方，不靠文档、不靠猜。
                h('p', { key: 'g', className: 'dml-sav-acc-note', 'data-test': 'acc-glossary' }, t('savings.glossary'))
              ]
            : [
                ledgerRow('f1', 'acc-injected', t('savings.ledgerInjected'), fmtTok(spentTok), {
                  total: true, title: t('savings.injectedHelp')
                }),
                ledgerRow('f2', 'acc-one-off', t('savings.ledgerOneOff'), `+${fmtTok(savedTok)}`, {
                  cls: 'dml-sav-pos', title: t('savings.oneOffHelp')
                }),
                h('p', { key: 'fn', className: 'dml-sav-acc-note', 'data-test': 'acc-note' }, t('savings.fallbackNote'))
              ]),
          // 分段切换器：切的是后端已分桶的 key，选中项在 state 里，8s 轮询不会把它冲回「日」
          h('div', { key: 'rg', className: 'dml-sav-range', role: 'group', 'data-test': 'savings-range', 'aria-label': t('savings.range') },
            SAV_RANGES.map(([id, labelKey]) => h('button', {
              key: id, type: 'button', 'data-test': `savings-range-${id}`, 'data-range': id,
              'aria-pressed': savRange === id ? 'true' : 'false', onClick: () => setSavRange(id)
            }, t(labelKey)))),
          savRows.length
            // v3.14（t3）：去掉假的「净省」列。每行只放能直接相加/相减的量：
            // 税 + 载入 = 注入；节省 − 载入 = 能力账净收益。两列口径都写在表头提示与下方说明里。
            ? h('div', { key: 'tb' }, [
                h('p', { key: 'tn', className: 'dml-st-note' }, t('savings.tableNote')),
                h('div', { key: 'rows', className: 'dml-sav-rows', 'data-test': 'savings-rows' }, [
                  h('div', { key: 'hd', className: 'dml-sav-row dml-sav-row-h' }, [
                    h('span', { key: 'k', className: 'dml-sav-row-k' }, activeRange[0] === 'day' ? t('savings.byDay') : (activeRange[0] === 'week' ? t('savings.byWeek') : t('savings.byMonth'))),
                    h('span', { key: 'b' }),
                    h('span', { key: 't', className: 'dml-sav-row-v', title: t('savings.taxHelp') }, t('savings.colTax')),
                    h('span', { key: 'l', className: 'dml-sav-row-v', title: t('savings.loadHelp') }, t('savings.colLoad')),
                    h('span', { key: 's', className: 'dml-sav-row-v', title: t('savings.oneOffHelp') }, t('savings.colSaved'))
                  ]),
                  ...savRows.map((row, i) => {
                    const n = bucketNums(row)
                    const key = String(row?.key ?? row?.day ?? row?.week ?? row?.month ?? `r${i}`)
                    const barW = (v) => `${Math.max(2, Math.round((v / savRowMax) * 100))}%`
                    return h('div', { key: `${key}-${i}`, className: 'dml-sav-row', 'data-test': 'savings-row', 'data-key': key }, [
                      h('span', { key: 'k', className: 'dml-sav-row-k mono', title: key }, truncateWidth(key, 10)),
                      // 两条细轨同刻度：上=注入（税+载入），下=节省；一眼看出「花的」和「省的」谁大
                      h('span', { key: 'b', className: 'dml-sav-row-bars' }, [
                        h('span', {
                          key: 'i', className: 'dml-sav-bar',
                          title: `${t('savings.colInjected')} ${fmtTok(n.injected)} = ${fmtTok(n.tax)} + ${fmtTok(n.load)}`
                        }, [
                          n.injected ? h('i', { key: 'x', className: 'dml-st-b-m', style: { width: barW(n.injected) } }) : null
                        ]),
                        h('span', {
                          key: 's', className: 'dml-sav-bar',
                          title: `${t('savings.colSaved')} ${fmtTok(n.saved)}`
                        }, [
                          n.saved ? h('i', { key: 'x', className: 'dml-st-b-r', style: { width: barW(n.saved) } }) : null
                        ])
                      ]),
                      h('span', { key: 't', className: 'dml-sav-row-v' }, fmtTok(n.tax)),
                      h('span', { key: 'l', className: 'dml-sav-row-v' }, fmtTok(n.load)),
                      h('span', { key: 'v', className: `dml-sav-row-v${n.saved > 0 ? ' dml-sav-pos' : ''}` }, fmtTok(n.saved))
                    ])
                  })
                ])
              ])
            : h('p', { key: 'e', className: 'dml-move-note', 'data-test': 'savings-empty' }, t('savings.empty')),
          // v3.4：副行说清"复用了几次 + 最近一次什么时候 + 统计窗口"，没有记录就给一句人话
          savings.reuses || savings.lastAt
            ? h('p', { key: 'r', className: 'dml-st-saved-sub', 'data-testid': 'stats-saved-sub' }, [
                h('span', { key: 'c' }, t('st.savedCount').replace('{n}', String(savings.reuses ?? 0))),
                h('span', { key: 'y' }, `${t('hud.cny')}${fmtCny(savings.savedCny)}`),
                savings.lastAt ? h('span', { key: 'l' }, `${t('st.savedLast')} ${relTime(savings.lastAt, currentLocale())}`) : null,
                Number.isFinite(Number(savings.window?.days))
                  ? h('span', { key: 'w' }, t('st.savedWindow').replace('{n}', String(Number(savings.window.days))))
                  : null
              ])
            : h('p', { key: 'r', className: 'dml-move-note', 'data-testid': 'stats-saved-empty' }, t('st.savedEmpty')),
          // v3.4：byCap 缺省就整块不渲染（后端还没给这个字段时不留空壳）
          Array.isArray(savings.byCap) && savings.byCap.length
            ? h('div', { key: 'bc' }, [
                h('button', {
                  key: 'b', type: 'button', className: 'dml-btn dml-btn-sm', 'data-testid': 'stats-saved-bycap-toggle',
                  'aria-expanded': byCapOpen ? 'true' : 'false', onClick: () => setByCapOpen((v) => !v)
                }, byCapOpen ? t('st.savedCollapse') : t('st.savedById')),
                byCapOpen
                  ? h('div', { key: 'l', className: 'dml-st-bycap', 'data-testid': 'stats-saved-bycap' },
                    savings.byCap.slice(0, 5).map((row, i) => h('div', {
                      key: row.id || row.name || `c${i}`, className: 'dml-st-bycap-row'
                    }, [
                      h('span', { key: 'n', className: 'mono' }, truncateWidth(row.name || row.id || row.cap || '', 32)),
                      h('span', { key: 'r', className: 'dml-st-tool-n' }, t('st.savedCount').replace('{n}', String(row.reuses ?? row.count ?? 0))),
                      row.savedCny != null ? h('span', { key: 'c', className: 'dml-st-tool-n mono' }, `${t('hud.cny')}${fmtCny(row.savedCny)}`) : null
                    ])))
                  : null
              ])
            : null,
          h('p', { key: 'n', className: 'dml-move-note' }, t('st.savedNote'))
        ]),

          ]),
          detail('gate', 'st.dGate', 'st.dGateHint', 'stats-detail-gate', [
                    h('div', { key: 'g', className: 'dml-st-card', 'data-testid': 'stats-gate' }, [
          h('div', { key: 'h', className: 'dml-st-card-h' }, [
            h('b', { key: 'b' }, t('st.gateTitle')),
            gate.total ? h('span', { key: 'g', className: 'dml-k' }, `${t('st.gateRate')} ${gate.passRate}%`) : null
          ]),
          gate.total
            ? h('div', { key: 'n', className: 'dml-st-gatenums' }, [
                h('span', { key: 's', className: 'dml-badge' }, `${t('st.gateSkipped')} ${gate.skipped}`),
                h('span', { key: 'p', className: 'dml-badge' }, `${t('st.gatePassed')} ${gate.passed}`)
              ])
            : h('p', { key: 'e', className: 'dml-move-note' }, t('st.gateEmpty')),
          h('div', { key: 'a', className: 'dml-st-actions' }, [
            h('button', {
              key: 'o', type: 'button', className: 'dml-btn dml-btn-sm', 'data-testid': 'stats-gate-open',
              disabled: !gateTotal, onClick: () => onOpenGate?.()
            }, t('st.gateOpen')),
            h('button', {
              key: 'c', type: 'button', className: 'dml-btn dml-btn-sm dml-btn-warn', 'data-testid': 'stats-gate-clear',
              'data-confirm': confirming ? 'true' : 'false', disabled: !gateTotal || clearing, onClick: clickClear
            }, clearing
              ? t('st.gateClearing')
              : (confirming ? t('st.gateClearConfirm').replace('{n}', String(gateTotal)) : t('st.gateClear')))
          ]),
          h('p', { key: 'hint', className: 'dml-move-note' }, t('vg.clearHint'))
        ]),

          ]),
          ...(forgetting ? [detail('forgetting', 'st.dFog', 'st.dFogHint', 'stats-detail-forgetting', [
                    forgetting
          ? h('div', { key: 'fg', className: 'dml-st-card', 'data-testid': 'stats-forgetting' }, [
            h('div', { key: 'h', className: 'dml-st-card-h' }, [h('b', { key: 'b' }, t('fog.title'))]),
            h('p', { key: 'hint', className: 'dml-move-note' }, t('fog.hint')),
            h('div', { key: 'r1', className: 'dml-forget-row' }, [
              h('span', { key: 'k', className: 'dml-k' }, t('fog.expiring')),
              h('span', { key: 'v', className: 'mono', 'data-testid': 'fog-expiring', 'data-test': 'fog-expiring' }, String(forgetting.expiring ?? 0)),
              h('span', { key: 'n', className: 'dml-move-note' },
                t('fog.decayHint').replace('{n}', String(forgetting.decayAfterDays ?? '?')).replace('{f}', String(forgetting.decayFactor ?? '?')))
            ]),
            h('div', { key: 'r2', className: 'dml-forget-row' }, [
              h('span', { key: 'k', className: 'dml-k' }, t('fog.archived')),
              h('span', { key: 'v', className: 'mono', 'data-testid': 'fog-archived', 'data-test': 'fog-archived' }, String(forgetting.archived ?? 0)),
              h('span', { key: 'n', className: 'dml-move-note' }, t('fog.archiveHint').replace('{n}', String(forgetting.archiveAfterDays ?? '?')))
            ]),
            // 「从未被复用」是中性事实，不是警告：单独一行、中性灰，不配色、不带箭头。
            h('div', { key: 'r3', className: 'dml-forget-row dml-forget-neutral', 'data-testid': 'fog-never-used-row' }, [
              h('span', { key: 'k', className: 'dml-k' }, t('fog.neverUsed')),
              h('span', { key: 'v', className: 'mono', 'data-testid': 'fog-never-used', 'data-test': 'fog-never-used' }, String(forgetting.neverUsed ?? 0)),
              h('span', { key: 'n', className: 'dml-move-note' }, t('fog.neverUsedHint'))
            ]),
            (forgetting.items || []).length
              ? h('div', { key: 'l', className: 'dml-forget-list', 'data-testid': 'fog-rows' },
                (forgetting.items || []).map((row, i) => h('div', {
                  key: `i${i}`, className: 'dml-forget-item', 'data-testid': `fog-row-${row.id}`
                }, [
                  h('span', { key: 'n', className: 'dml-forget-name mono' }, (labelOf && labelOf(row)) || String(row.id)),
                  h('span', { key: 't', className: 'dml-forget-tag' }, forgetTierLabel(row.tier, t)),
                  h('span', { key: 'a', className: 'dml-move-note' }, `${forgetAgeText(row, t)} · ${forgetReasonText(row, t)}`),
                  row.tier === 'archive' && row.kind !== 'ep'
                    ? h('code', { key: 'c', className: 'dml-forget-cmd', 'data-testid': `fog-restore-${row.id}` },
                      forgetRestoreCommand(forgetRoot, row))
                    : null
                ])))
              : null,
            (forgetting.items || []).some((r) => r.tier === 'archive' && r.kind !== 'ep')
              ? h('p', { key: 'rh', className: 'dml-move-note', 'data-testid': 'fog-restore-hint' }, t('fog.restoreHint'))
              : null,
            h('p', { key: 'nb', className: 'dml-move-note', 'data-testid': 'fog-no-bulk' }, t('fog.noBulk'))
          ])
          : null,
        // v3.4（需求③）：使用者习惯 —— 用来校准"他这句话到底要什么"，不是又一份偏好清单

          ])] : []),
          detail('habits', 'st.dHabits', 'st.dHabitsHint', 'stats-detail-habits', [
                    h('div', { key: 'hb', className: 'dml-st-card', 'data-testid': 'stats-habits' }, [
          h('div', { key: 'h', className: 'dml-st-card-h' }, [
            h('b', { key: 'b' }, t('st.habitsTitle')),
            h('span', { key: 'c', className: 'dml-k', 'data-testid': 'stats-habits-count' },
              t('st.habitsCount').replace('{a}', String(habitsActive)).replace('{d}', String(habitsDeleted)))
          ]),
          h('p', { key: 'n', className: 'dml-move-note' }, t('st.habitsHint')),
          habitList.length
            ? h('div', { key: 'l', className: 'dml-st-habits' }, habitList.slice(0, 10).map((row, i) => h('div', {
                key: row.id || `h${i}`, className: 'dml-st-habit', 'data-testid': 'stats-habit-row'
              }, [
                h('span', { key: 'k', className: 'dml-st-habit-k' },
                  truncateWidth(row.title || row.key || '', 28)),
                row.value || row.summary
                  ? h('span', { key: 'v', className: 'dml-st-habit-v', title: String(row.value || row.summary) },
                    truncateWidth(row.value || row.summary, 60))
                  : null,
                Array.isArray(row.triggers) && row.triggers.length
                  ? h('span', { key: 't', className: 'dml-st-habit-t' }, row.triggers.slice(0, 4).map((x) => `#${x}`).join(' '))
                  : null,
                row.updatedAt
                  ? h('span', { key: 'a', className: 'dml-k' }, relTime(row.updatedAt, currentLocale()))
                  : null
              ])))
            : h('p', { key: 'e', className: 'dml-move-note', 'data-testid': 'stats-habits-empty' },
              habitsLoading ? '…' : t('st.habitsEmpty')),
          habitsLastAt
            ? h('p', { key: 'f', className: 'dml-move-note', 'data-testid': 'stats-habits-last' },
              `${t('st.habitsLast')} ${relTime(habitsLastAt, currentLocale())}`)
            : null
        ]),

          ])
        ]),
        loading ? h('p', { key: 'r', className: 'dml-move-note' }, '…') : null
      ])
    }

    // t35：四 tab —— 键盘可达，roving tabindex
    // v3.16：缸中之脑排第一并作为默认视图 —— 打开记忆模块先看到「记忆的全貌」；
    //        「统计分析」排第二（打开即看结论，明细收起）。
    const TAB_IDS = ['brain', 'stats', 'overview', 'skills', 'knowledge', 'forgotten']
    function TabBar({ tab, onTab, t }) {
      const onKey = (e) => {
        const i = TAB_IDS.indexOf(tab)
        if (e.key === 'ArrowRight') { e.preventDefault(); onTab(TAB_IDS[(i + 1) % TAB_IDS.length]) }
        if (e.key === 'ArrowLeft') { e.preventDefault(); onTab(TAB_IDS[(i + TAB_IDS.length - 1) % TAB_IDS.length]) }
      }
      return h('div', { className: 'dml-tabs', role: 'tablist', 'data-testid': 'tabs', 'aria-label': t('tabs.label'), onKeyDown: onKey }, TAB_IDS.map((id) =>
        h('button', {
          key: id, type: 'button', role: 'tab', className: 'dml-tab', 'data-testid': `tab-${id}`,
          'aria-selected': tab === id ? 'true' : 'false', tabIndex: tab === id ? 0 : -1,
          onClick: () => onTab(id)
        }, t(`tab.${id}`))))
    }

    // t35：底栏只留「打开记忆目录 + 高级⌄」；重建/清派生/自省/统计收进折叠区（状态 localStorage 记忆）
    function FooterBar({ state, rebuilding, onRebuild, onReveal, intro, onToggleIntro, t, open, onToggleAdv }) {
      const [confirming, setConfirming] = useState(false)
      const [hard, setHard] = useState(false)
      const timerRef = useRef(null)
      useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current) }, [])
      useEffect(() => {
        if (!open) { setConfirming(false); if (timerRef.current) clearTimeout(timerRef.current) }
      }, [open])
      const click = () => {
        if (rebuilding) return
        if (!confirming) {
          setConfirming(true)
          timerRef.current = setTimeout(() => setConfirming(false), 3000)
          return
        }
        if (timerRef.current) clearTimeout(timerRef.current)
        setConfirming(false)
        onRebuild(hard)
      }
      const last = state?.lastRebuild?.at ? `${t('footer.status')} ${String(state.lastRebuild.at).slice(11, 16)}` : `${t('footer.status')} ${t('footer.none')}`
      const queue = `${t('footer.queue')} ${state?.queue?.pending ?? 0}`
      const arch = state?.lastArchive?.at ? `${t('footer.archived')} ${String(state.lastArchive.at).slice(0, 10)}` : ''
      const caps = `${t('footer.caps')} ${state?.capabilities?.count ?? 0}`
      const stats = [last, queue, arch, caps].filter(Boolean).join('  ·  ')
      return h('div', { className: 'dml-foot' }, [
        h('div', { key: 'row1', className: 'dml-foot-row' }, [
          h('div', { key: 'a', className: 'dml-foot-actions' }, [
            h('button', { key: 'o', type: 'button', className: 'dml-btn', 'data-testid': 'open-root', disabled: rebuilding, onClick: () => onReveal('root') }, t('footer.reveal')),
            h('button', {
              key: 'adv', type: 'button', className: 'dml-btn', 'data-testid': 'adv-toggle',
              'aria-expanded': open ? 'true' : 'false', 'aria-controls': 'dml-adv-body',
              'data-on': open ? 'true' : 'false', onClick: onToggleAdv
            }, `${t('adv.toggle')} ${open ? '⌃' : '⌄'}`)
          ])
        ]),
        h('div', { key: 'adv', className: 'dml-adv', 'data-open': open ? 'true' : 'false' }, [
          h('div', { key: 'body', id: 'dml-adv-body', className: 'dml-adv-body', 'data-testid': 'adv-body' }, [
            h('div', { key: 'inner', className: 'dml-adv-body-inner' }, [
            h('p', { key: 'hint', className: 'dml-adv-hint' }, t('adv.hint')),
            h('div', { key: 'r1', className: 'dml-adv-row' }, [
              h('button', {
                key: 'r', type: 'button', className: 'dml-btn', 'data-testid': 'adv-rebuild',
                'data-confirm': confirming ? 'true' : 'false', disabled: rebuilding, onClick: click
              }, confirming ? t('footer.confirm') : t('footer.rebuild')),
              h('button', {
                key: 'i', type: 'button', className: 'dml-btn', title: t('intro.hint'), 'data-testid': 'adv-intro',
                'data-on': intro?.enabled ? 'true' : 'false', 'aria-pressed': intro?.enabled ? 'true' : 'false',
                onClick: () => onToggleIntro?.(!intro?.enabled)
              }, intro?.enabled ? t('intro.on') : t('intro.off'))
            ]),
            h('label', { key: 'h', className: 'dml-check', title: t('footer.hard') }, [
              h('input', { key: 'c', type: 'checkbox', 'data-testid': 'adv-hard', checked: hard, disabled: rebuilding, onChange: (e) => setHard(e.target.checked) }),
              h('span', { key: 's', className: 'dml-check-label' }, t('footer.hard'))
            ]),
              h('div', { key: 'st', className: 'dml-adv-stats', 'data-testid': 'adv-stats', title: stats }, `${t('adv.stats')} · ${stats}`)
            ])
          ])
        ])
      ])
    }

    function EmptyState({ t }) {
      return h('div', { className: 'dml-state' }, [
        h('p', { key: 'a', className: 'dml-caret' }, t('empty.title')),
        h('p', { key: 'b', className: 'dml-mono-line' }, t('empty.sub'))
      ])
    }

    // t35：技能 tab —— 能力列表（脚本查看复用 DetailDrawer 的 cap 分支）
    function SkillsView({ items, loading, onSelect, t }) {
      if (loading) return h('div', { className: 'dml-browse' }, [h('div', { key: 'sk', className: 'dml-skeleton', style: { margin: '8px' } })])
      if (!items.length) return h('div', { className: 'dml-browse' }, [h('p', { key: 'e', className: 'dml-browse-empty' }, t('skills.empty'))])
      return h('div', { className: 'dml-browse', 'data-testid': 'skills-view' }, [
        h('p', { key: 'h', className: 'dml-browse-hint' }, t('skills.hint')),
        ...items.map((cap) => h('div', {
          key: cap.id, className: 'dml-row', role: 'button', tabIndex: 0, 'data-testid': `skill-${cap.id}`,
          onClick: () => onSelect(cap), onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(cap) } }
        }, [
          h('span', { key: 'b', className: 'dml-badge', 'data-kind': 'cap' }, 'CAP'),
          h('span', { key: 'm', className: 'dml-main' }, [
            h('span', { key: 'l1', className: 'dml-line1', title: cap.name || cap.title }, truncateWidth(cap.name || cap.title || cap.id, 80)),
            h('span', { key: 'l2', className: 'dml-line2' }, [
              h('span', { key: 'v', className: 'dml-chip' }, `v${cap.version || 1}`),
              ...(cap.scripts || []).slice(0, 2).map((s, i) => h('span', { key: `s${i}`, className: 'dml-chip' }, s.name || '')),
              ...(cap.triggers || []).slice(0, 2).map((tr, i) => h('span', { key: `t${i}`, className: 'dml-chip' }, tr))
            ])
          ]),
          h('span', { key: 't', className: 'dml-time' }, relTime(cap.updatedAt, currentLocale()))
        ]))
      ])
    }

    // t35：知识 tab —— 左侧 domain 分组栏 + 列表（行内 vN/待复盘 chip 由 MemoryRow 渲染）
    function KnowledgeView({ items, domains, domain, onDomain, activeId, onSelect, loading, t, mode, onMode, onConfirm, onReject, busy }) {
      const drafts = items.filter((k) => k.status === 'draft' && !k.rejectedAt)
      // draft 只出现在待确认区（含刚丢弃等待刷新消失的那一条）；绝不混入领域列表/计数。
      const rest = items.filter((k) => k.status !== 'draft')
      const shown = domain ? rest.filter((k) => (k.domain || 'unclassified') === domain) : rest
      const modeRow = h('div', { className: 'dml-kn-mode', 'data-testid': 'kn-mode-switch', role: 'group', 'aria-label': t('kn.mode.aria') }, [
        h('button', {
          key: 'h', type: 'button', className: 'dml-kn-mode-btn', 'aria-pressed': mode === 'high' ? 'true' : 'false',
          title: t('kn.mode.hint.high'), 'data-testid': 'kn-mode-high', disabled: !!busy, onClick: () => onMode('high')
        }, t('kn.mode.high')),
        h('button', {
          key: 'd', type: 'button', className: 'dml-kn-mode-btn', 'aria-pressed': mode === 'draft' ? 'true' : 'false',
          title: t('kn.mode.hint.draft'), 'data-testid': 'kn-mode-draft', disabled: !!busy, onClick: () => onMode('draft')
        }, t('kn.mode.draft')),
        drafts.length
          ? h('span', { key: 'b', className: 'dml-kn-draft-badge', 'data-testid': 'kn-draft-badge' }, `${t('kn.draft.badge')} ${drafts.length}`)
          : null
      ])
      // t48：R30 二次确认 —— 确认入库/丢弃都先弹一行内确认（纯静态行，无动画，键盘可达）
      const [arm, setArm] = useState(null) // { id, action:'confirm'|'reject' }
      const [done, setDone] = useState(null) // 刚处理成功的 { id, action }
      const armDraft = (id, action) => { setArm({ id, action }); setDone(null) }
      const runDraft = async (id, action) => {
        setArm(null)
        let r
        try { r = action === 'confirm' ? onConfirm(id) : onReject(id) } catch { return /* 父层负责 toast */ }
        if (r && typeof r.then === 'function') {
          try {
            // 父层返回 false/null 表示请求失败：保留原草案，不能显示「已丢弃/已确认」。
            const ok = await r
            if (ok !== false && ok !== null) setDone({ id, action })
          } catch { /* 父层负责 toast */ }
        } else if (action === 'confirm') {
          setDone({ id, action })
        }
      }
      const draftGroup = drafts.length
        ? h('section', { className: 'dml-kn-drafts', 'data-testid': 'kn-draft-group', 'aria-label': t('kn.draft.group') }, [
          h('p', { key: 'h', className: 'dml-kn-drafts-hint' }, `${t('kn.draft.group')} · ${drafts.length}`),
          ...drafts.map((k) => {
            const arming = !!arm && arm.id === k.id
            const warn = arming ? (arm.action === 'reject' ? t('kn.draft.rejectWarn') : t('kn.draft.confirmWarn')) : ''
            return h('div', { key: k.id, className: 'dml-kn-draft', 'data-testid': `kn-draft-${k.id}` }, [
              h('div', { key: 'hd', className: 'dml-kn-draft-hd' }, [
                h('span', { key: 'a', className: 'dml-kn-auto', title: t('kn.draft.hint'), 'data-testid': 'kn-draft-mark' }, `${t('kn.draft.badge')} ${t('kn.auto')}`),
                h('span', { key: 't', className: 'dml-kn-draft-title' }, k.title || k.problemClass || k.id),
                h('span', { key: 'c', className: 'dml-kn-draft-conf mono' }, k.confidence != null ? Number(k.confidence).toFixed(2) : '')
              ]),
              h('div', { key: 'm', className: 'dml-kn-draft-meta' }, [
                h('span', { key: 'd' }, `${k.domain || 'unclassified'} · ${k.problemClass || ''}`),
                k.sourceEpisodeId
                  ? h('button', { key: 's', type: 'button', className: 'dml-link', 'data-testid': `kn-src-${k.id}`, onClick: () => onSelect(k.sourceEpisodeId) }, `${t('kn.draft.source')} ${k.sourceEpisodeId}`)
                  : null
              ]),
              arming
                ? h('div', { key: 'w', className: 'dml-kn-draft-warn', role: 'alert', 'data-testid': `kn-arm-${k.id}`, 'data-action': arm.action }, [
                  h('span', { key: 'wt', className: 'dml-kn-draft-warn-text' }, warn),
                  h('div', { key: 'ac', className: 'dml-kn-draft-actions' }, [
                    h('button', { key: 'y', type: 'button', className: arm.action === 'reject' ? 'dml-btn dml-btn-danger' : 'dml-btn', 'data-testid': `kn-arm-yes-${k.id}`, disabled: !!busy, onClick: () => runDraft(k.id, arm.action) }, t('kn.arm.yes')),
                    h('button', { key: 'n', type: 'button', className: 'dml-btn', 'data-testid': `kn-arm-no-${k.id}`, disabled: !!busy, onClick: () => setArm(null) }, t('kn.arm.no'))
                  ])
                ])
                : h('div', { key: 'ac', className: 'dml-kn-draft-actions' }, [
                  h('button', { key: 'ok', type: 'button', className: 'dml-btn', 'data-testid': `kn-confirm-${k.id}`, disabled: !!busy, onClick: () => armDraft(k.id, 'confirm') }, t('kn.draft.confirm')),
                  h('button', { key: 'no', type: 'button', className: 'dml-btn', 'data-testid': `kn-reject-${k.id}`, disabled: !!busy, onClick: () => armDraft(k.id, 'reject') }, t('kn.draft.reject'))
                ]),
              done && done.id === k.id
                ? h('p', { key: 'dn', className: 'dml-kn-draft-done', role: 'status', 'data-testid': `kn-done-${k.id}` }, done.action === 'reject' ? t('kn.draft.rejected') : t('kn.draft.confirmed'))
                : null
            ])
          })
        ])
        : (mode === 'draft'
          ? h('p', { key: 'e', className: 'dml-kn-drafts-empty', 'data-testid': 'kn-draft-empty' }, t('kn.draft.empty'))
          : null)
      const left = h('div', { key: 'd', className: 'dml-kn-domains', role: 'group', 'aria-label': t('kn.domains'), 'data-testid': 'kn-domains' }, [
        h('button', {
          key: '__all', type: 'button', className: 'dml-kn-domain', 'aria-pressed': domain ? 'false' : 'true',
          'data-testid': 'kn-domain-all', onClick: () => onDomain('')
        }, t('kn.allDomains')),
        ...domains.map((d) => h('button', {
          key: d.name, type: 'button', className: 'dml-kn-domain', 'aria-pressed': domain === d.name ? 'true' : 'false',
          'data-testid': `kn-domain-${d.name}`, title: d.name, onClick: () => onDomain(d.name)
        }, [h('span', { key: 'n' }, d.name), h('span', { key: 'c', className: 'dml-kn-count' }, String(d.count))]))
      ])
      const right = h('div', { key: 'l', className: 'dml-kn-list' },
        loading
          ? [h('div', { key: 'sk', className: 'dml-skeleton', style: { margin: '8px' } })]
          : shown.length
            ? shown.map((hit) => h(MemoryRow, { key: hit.id, hit, active: activeId === hit.id, query: '', t, onSelect }))
            : [h('p', { key: 'e', className: 'dml-browse-empty' }, t('kn.empty'))])
      return h('div', { className: 'dml-browse', 'data-testid': 'kn-view' }, [
        modeRow,
        h('p', { key: 'h', className: 'dml-browse-hint' }, t('kn.hint')),
        draftGroup,
        h('div', { key: 'w', className: 'dml-kn-wrap' }, [left, right])
      ])
    }

    /* ---------------- 缸中之脑：记忆神经系统三维视图 ----------------
     *
     * 为什么自己写渲染：插件要能整包搬到任何机器上，引 three.js/d3 就等于把 node_modules
     * 绑进迁移路径。这里只有一块 canvas 加手写透视投影，画 80~600 个神经元毫无压力，且零依赖。
     *
     * 「模型更新 → 可视化跟着变」：宿主每 4s 回一次 /memory-api/brain，带 revision
     * （索引文件 stat 摘要）。revision 变了才换图；新神经元从已有邻居旁边「长」出来、
     * 旧神经元淡出——用户看到的是一次真实生长的过程，而不是一帧重绘。
     */

    /**
     * 六类光点的视觉规格：三组语义色相（蓝=经历、绿=倾向、橙=能力知识，≤3 色相硬闸门），
     * 同组内再用「实心/空心 × 圆形/菱形 × 外环数」区分，避免只靠相近的蓝灰深浅猜类型。
     * 饱和度和明度都按亮/暗两套主题分别量过对比度（最弱一组也 ≥4.5:1）。
     */
    const BRAIN_KIND = {
      episode: { hue: 'cool', fill: 'solid', shape: 'circle', rings: 0, size: 1.12 },
      topic: { hue: 'cool', fill: 'hollow', shape: 'circle', rings: 0, size: 0.96 },
      pref: { hue: 'verdant', fill: 'solid', shape: 'circle', rings: 1, size: 1.02 },
      habit: { hue: 'verdant', fill: 'solid', shape: 'circle', rings: 2, size: 0.98 },
      cap: { hue: 'warm', fill: 'solid', shape: 'diamond', rings: 0, size: 1.1 },
      kn: { hue: 'warm', fill: 'hollow', shape: 'diamond', rings: 1, size: 1.0 }
    }
    /** 三种连接线：因果（橙）、共现（蓝）、同类（中性灰，不占语义色相） */
    const BRAIN_EDGE = { derived: 'warm', trigger: 'cool', domain: 'neutral' }
    const BRAIN_ZONE_R = { cortex: 1.18, limbic: 0.8, nucleus: 0.48, engine: 1.0, archive: 0.9 }
    const BRAIN_HOME = { rotX: -0.26, rotY: 0.42, zoom: 1 }
    const BRAIN_FOCUS_ZOOM = 3.6

    /**
     * 从面板的设计令牌里解析出实际颜色（含明暗判定）。
     * `getComputedStyle` 对自定义属性的返回值是「substitution 后的字符串」，
     * 遇上还没解析出来的 `var(...)` 就退回默认值，绝不把 `var()` 当颜色用。
     */
    function brainPalette(el) {
      const view = el && el.ownerDocument ? el.ownerDocument.defaultView : null
      const cs = view && view.getComputedStyle ? view.getComputedStyle(el) : null
      const token = (name) => {
        const v = cs ? String(cs.getPropertyValue(name) || '').trim() : ''
        return v && v.indexOf('var(') !== 0 ? v : ''
      }
      const parse = (s) => {
        const m = /rgba?\(([^)]+)\)/i.exec(String(s || ''))
        if (m) {
          const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number)
          if (p.length >= 3 && p.slice(0, 3).every((n) => Number.isFinite(n))) return { r: p[0], g: p[1], b: p[2] }
        }
        const h = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(s || '').trim())
        if (h) {
          const x = h[1].length === 3 ? h[1].replace(/(.)/g, '$1$1') : h[1]
          return { r: parseInt(x.slice(0, 2), 16), g: parseInt(x.slice(2, 4), 16), b: parseInt(x.slice(4, 6), 16) }
        }
        return null
      }
      // 宿主容器（.dml-brain）的真实背景色 —— 画布要跟它完全同底，才不会有「一块别的颜色」
      const host = el && el.closest ? el.closest('.dml-brain') : null
      const hostCs = host && view && view.getComputedStyle ? view.getComputedStyle(host) : null
      const surface = parse(hostCs ? hostCs.backgroundColor : '') || parse(cs ? cs.backgroundColor : '')
      const ink = parse(cs ? cs.color : '') || { r: 226, g: 231, b: 240 }
      const dark = (0.2126 * ink.r + 0.7152 * ink.g + 0.0722 * ink.b) > 128
      const accent = parse(token('--dml-accent')) || { r: 255, g: 117, b: 0 }
      const rgb = (c, a) => (a === undefined ? `rgb(${c.r | 0},${c.g | 0},${c.b | 0})` : `rgba(${c.r | 0},${c.g | 0},${c.b | 0},${a})`)
      const scale = (c, k) => ({
        r: Math.max(0, Math.min(255, Math.round(c.r * k))),
        g: Math.max(0, Math.min(255, Math.round(c.g * k))),
        b: Math.max(0, Math.min(255, Math.round(c.b * k)))
      })
      /*
       * 底色**直接取面板自己的背景色**，只调明度、不引入任何色相偏移。
       * 之前写死成蓝黑渐变：在深灰主题下偏青、换成奶白主题就更明显——那正是「不搭」的根源。
       * 现在无论哪套主题，画布与周围面板都是同一个中性底，只有明度起伏。
       */
      const base = surface && (surface.r + surface.g + surface.b) > 8
        ? surface
        : (dark ? { r: 23, g: 25, b: 29 } : { r: 250, g: 250, b: 248 })
      /*
       * 三组语义色：亮/暗各一套，不用一套颜色硬乘系数（深色发白的粉彩放到白底上根本看不清）。
       * 这三组值是对着各自画布底色算过 WCAG 对比度的：暗色最弱 7.4:1，亮色最弱 4.5:1。
       */
      const tones = dark
        ? { cool: { r: 122, g: 200, b: 255 }, verdant: { r: 69, g: 224, b: 170 }, warm: { r: 255, g: 157, b: 69 } }
        : { cool: { r: 22, g: 96, b: 190 }, verdant: { r: 10, g: 122, b: 90 }, warm: { r: 178, g: 68, b: 0 } }
      return {
        dark,
        bg0: rgb(scale(base, dark ? 0.82 : 0.965)),
        bg1: rgb(scale(base, dark ? 1.04 : 1)),
        glow: rgb(accent, dark ? 0.026 : 0.018),
        grid: rgb(ink, dark ? 0.055 : 0.05),
        warm: rgb(tones.warm), cool: rgb(tones.cool), verdant: rgb(tones.verdant), neutral: rgb(ink),
        scan: rgb(ink, dark ? 0.02 : 0.016),
        glitchWarm: rgb(tones.warm, 0.1), glitchCool: rgb(tones.cool, 0.1),
        noise: rgb(ink, dark ? 0.3 : 0.24),
        label: rgb(ink)
      }
    }

    // 突触流光：早先每条连线都挂一颗奔跑的蓝光点，383 条边就是 383 个高对比小圆，
    // 图"又多又密"的根源就在这里——每颗都是一份独立的视觉质量。
    // 现在亮度只加在连线自己身上：一段带尾巴的亮带沿边走，形状不新增，对比只在原有线条上起伏。
    const FLOW = { tail: 0.34, steps: 5, speedBase: 0.3, speedW: 0.16 }
    // 把光带切成若干首尾相接的子段，越靠近头部越亮（尾巴 0.16 → 头 1）。
    // 纯函数：只依赖沿边参数，便于单测；返回的区间已裁到 [0,1] 内。
    function edgeFlowSlices(head, tail = FLOW.tail, steps = FLOW.steps) {
      const h = ((Number(head) % 1) + 1) % 1
      const span = Math.max(0.0001, Number(tail) || FLOW.tail)
      const n = Math.max(1, Math.floor(Number(steps) || FLOW.steps))
      const out = []
      for (let i = 0; i < n; i++) {
        const t0 = Math.max(0, h - span + (span * i) / n)
        const t1 = Math.min(1, h - span + (span * (i + 1)) / n)
        if (t1 - t0 < 1e-4) continue
        const rank = (i + 1) / n
        out.push({ t0, t1, alpha: 0.16 + 0.84 * Math.pow(rank, 1.4) })
      }
      return out
    }

    // 标签的预算跟着「离得多近」走：传进来的是「当前缩放 / 全览缩放」的倍数——
    // 全览时只标最该读的几个，放大到两三倍后才逐步把整张图的名字放出来。
    // 纯函数，便于单测：budget 只由倍数决定，真正的密度上限另有碰撞剔除兜底。
    function labelBudget(ratio) {
      const z = Math.max(0.6, Math.min(16, Number(ratio) || 1))
      return Math.max(3, Math.round(4 * z * z))
    }
    // 放大以后每个标签也允许写得更长（缩小时只给个能认出来的短头）。
    function labelChars(zoom) {
      const z = Math.max(0.6, Math.min(16, Number(zoom) || 1))
      return Math.max(12, Math.min(40, Math.round(14 * Math.pow(z, 0.5))))
    }
    function fitLabel(text, charCap) {
      const s = String(text || '')
      const cap = Math.max(4, Number(charCap) || 15)
      return s.length > cap ? `${s.slice(0, cap - 1)}…` : s
    }
    // 文字宽度只跟「字号+内容」有关，跨帧复用；上千条标签时也不至于每帧重测
    const labelMeasureCache = new Map()
    // 贪心排布：按重要性依次落位，凡是和已落位标签重叠的就跳过，画出画布外面的也不给。
    // 「字一多就密密麻麻」不是靠限制条数解决的，是靠这条——屏幕上放不下就闭嘴。
    function planLabels(cands, { budget, charCap, measure, selected, viewport, keep } = {}) {
      const cap = Math.max(0, Number(budget) || 0)
      // 上一轮已经在列的点给个稳定加成：重排时它们优先留下，避免每 400ms 换一批名字（看上去就是「抖动」）
      const bonus = (c) => (keep && keep.has(c.id) ? 1e6 : 0)
      const list = (cands || []).slice().sort((a, b) => bonus(b) + (b.score || 0) - (bonus(a) + (a.score || 0)))
      const vw = viewport && Number(viewport.w) > 0 ? viewport.w : Infinity
      const vh = viewport && Number(viewport.h) > 0 ? viewport.h : Infinity
      const hasViewport = Number.isFinite(vw) && Number.isFinite(vh)
      const placed = []
      const used = []
      for (const c of list) {
        const forced = !!c.force
        if (!forced) {
          if (placed.length >= cap || selected) continue
          // 锚点已经出画布的，标签画了也看不见，只会白占位置
          if (hasViewport && (c.lx < -4 || c.ly < -4 || c.lx > vw + 4 || c.ly > vh + 4)) continue
        }
        const text = fitLabel(c.text, charCap)
        if (!text) continue
        const fontPx = c.fontPx || 11
        const width = typeof measure === 'function' ? measure(text, fontPx) : text.length * fontPx * 0.62
        const height = fontPx + 3
        const rect = { x: c.lx, y: c.ly - fontPx, w: width + 4, h: height }
        if (!forced && used.some((r) => r.x < rect.x + rect.w && rect.x < r.x + r.w && r.y < rect.y + rect.h && rect.y < r.y + r.h)) continue
        used.push(rect)
        placed.push({ ...c, text, fontPx })
      }
      return placed
    }

    /**
     * 渲染引擎。纯命令式（React 只管建/毁），所有动画状态留在闭包里。
     * 返回 null 表示这台环境没有 2d context（jsdom / 极老浏览器）——调用方降级。
     */
    function createBrainEngine(canvas, { onPick } = {}) {
      const ctx = canvas.getContext && canvas.getContext('2d')
      if (!ctx) return null
      const dpr = Math.min(typeof window !== 'undefined' && window.devicePixelRatio ? window.devicePixelRatio : 1, 2)
      // zoom=1 永远是「全览」：相机会按当前布局自动退到刚好装下全部光点的距离；
      // 滚轮/聚焦只改 zoom 与朝向，不会把用户永远留在放大的局部视角里。
      const cam = { rotX: BRAIN_HOME.rotX, rotY: BRAIN_HOME.rotY, zoom: BRAIN_HOME.zoom, dist: 3.05, auto: true, focusId: null, home: false }
      const states = new Map() // id → { x,y,z,vx,vy,vz, r, meta, born, alpha, dying, deadAt }
      let pal = brainPalette(canvas)
      let palTick = 0
      let edges = []
      let meta = null
      let selected = null
      let hovered = null
      let pointerInside = false
let W = 1
let H = 1
  // 标签「谁上名」的缓存：按 id 记住上次入选的集合，400ms 或缩放明显变化才重排。
  // 逐帧重算会让字一会儿出现一会儿消失——用户 2026-12-17 报的就是「一直在抖动」。
  let labelIdSet = null
  let labelPlanAt = -1
  let labelPlanZoom = 0
      let raf = 0
      let alive = true
      let dragging = false
      let lastPointer = null
      let downPointer = null
      let moved = 0
      let fitRadius = 4.2
      let fitZoom = 1
      let fitExtentX = 0
      let fitExtentY = 0
      let lastTs = 0
      let lastDrawOrder = []
      const t0 = nowMs()

      function nowMs() {
        return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()
      }

      // 稳定伪随机：同一个 id 每次落到同一个位置，刷新不跳动
      function seed01(s) {
        let h = 2166136261
        for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) }
        return ((h >>> 0) % 100000) / 100000
      }
      // 上限从 4 提到 5.5：使用度会把 weight 最高放大 1.45 倍，旧上限会让常用的那一小撮全部顶到同一个尺寸。
      const nodeRadius = (weight) => 0.062 + Math.min(Math.max(Number(weight) || 0, 0), 5.5) * 0.032

      function spawn(node, anchor) {
        const a = seed01(`${node.id}#a`) * Math.PI * 2
        const b = Math.acos(2 * seed01(`${node.id}#b`) - 1)
        const R = BRAIN_ZONE_R[node.zone] || 1
        let x = R * Math.sin(b) * Math.cos(a)
        let y = R * Math.cos(b) * 0.86
        let z = R * Math.sin(b) * Math.sin(a)
        if (anchor) {
          // 有邻居就从邻居旁边长出来：这才是「突触延伸」的观感
          x = anchor.x + (x - anchor.x) * 0.16
          y = anchor.y + (y - anchor.y) * 0.16
          z = anchor.z + (z - anchor.z) * 0.16
        }
        return {
          x, y, z, vx: 0, vy: 0, vz: 0,
          r: nodeRadius(node.weight),
          meta: node, born: nowMs(), alpha: 0, dying: false, deadAt: 0
        }
      }

      function setGraph(g) {
        meta = g
        labelIdSet = null // 图换了，上次的标签名单作废
        const seen = new Set()
        for (const n of g.nodes || []) {
          seen.add(n.id)
          const cur = states.get(n.id)
          if (cur) {
            cur.meta = n
            cur.r = nodeRadius(n.weight)
            cur.dying = false
            continue
          }
          let anchor = null
          for (const e of g.edges || []) {
            if (e.a === n.id && states.has(e.b)) { anchor = states.get(e.b); break }
            if (e.b === n.id && states.has(e.a)) { anchor = states.get(e.a); break }
          }
          states.set(n.id, spawn(n, anchor))
        }
        for (const [id, st] of states) {
          if (seen.has(id) || st.dying) continue
          st.dying = true
          st.deadAt = nowMs() + 900
        }
        edges = Array.isArray(g.edges) ? g.edges : []
      }

      // ---- 物理：斥力 + 边弹簧 + 球壳收束，让「交错链接」自然成形 ----
      function physics(dt) {
        const live = []
        for (const [id, st] of states) {
          if (st.dying) continue
          live.push(id)
        }
        const n = live.length
        if (!n) return
        // 后台节流时绘制帧间 dt 能到 3：直接按 dt=3 做一步显式积分，弹簧/斥力会一步顶三帧，
        // 越过稳定区后速度与位置指数发散（节点飞到天外，橙色因果边被拉成横贯画布的长线）。
        // 拆成不超过 1 个标准帧的子步；慢帧只是少动几帧，不会把单步积分放大。
        const steps = Math.max(1, Math.ceil(dt))
        const h = dt / steps
        // 全对斥力是 O(n²) 求和，单点受到的斥力随节点数线性增长；节点变多时按比例摊薄，避免图越大越容易过冲。
        const pressure = n > 210 ? 210 / n : 1
        // 最后一道护栏：单步速度封顶 + 绝对活动半径。只约束发散/极端图；正常布局（半径约 6）完全碰不到。
        const SAFE_RADIUS = 9
        const MAX_SPEED = 0.75
        for (let sub = 0; sub < steps; sub++) {
          const K = 0.055 * h * pressure
          // 斥力（全对，n 百级完全够用）
          for (let i = 0; i < n; i++) {
            const a = states.get(live[i])
            for (let j = i + 1; j < n; j++) {
              const b = states.get(live[j])
              let dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z
              let d2 = dx * dx + dy * dy + dz * dz
              if (d2 < 1e-6) { dx = 0.01; dy = 0.01; dz = 0.01; d2 = 3e-4 }
              const d = Math.sqrt(d2)
              const f = Math.min(0.5 / d2, 1.6) * K   // 太近才推，避免把图炸开
              a.vx += (dx / d) * f; a.vy += (dy / d) * f; a.vz += (dz / d) * f
              b.vx -= (dx / d) * f; b.vy -= (dy / d) * f; b.vz -= (dz / d) * f
            }
          }
          // 边弹簧：强边拉得更近（因果链理应贴在一起）
          for (const e of edges) {
            const a = states.get(e.a)
            const b = states.get(e.b)
            if (!a || !b || a.dying || b.dying) continue
            const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z
            const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-4
            const rest = 0.62 / (0.6 + e.w * 0.45)
            const pull = (d - rest) * 0.055 * Math.min(e.w, 3.2) * h
            a.vx += (dx / d) * pull; a.vy += (dy / d) * pull; a.vz += (dz / d) * pull
            b.vx -= (dx / d) * pull; b.vy -= (dy / d) * pull; b.vz -= (dz / d) * pull
          }
          // 球壳收束 + 阻尼 + 有界积分
          for (const id of live) {
            const st = states.get(id)
            const R = BRAIN_ZONE_R[st.meta.zone] || 1
            let d = Math.sqrt(st.x * st.x + st.y * st.y + st.z * st.z) || 1e-4
            const toR = (R - d) * 0.028 * h
            st.vx += (st.x / d) * toR
            st.vy += (st.y / d) * toR
            st.vz += (st.z / d) * toR
            const damp = Math.pow(0.9, h)
            st.vx *= damp; st.vy *= damp; st.vz *= damp
            // 极端刚度/异常图兜底：状态一旦非有限就放回各自球壳重新收敛，绝不把 NaN 带进投影与画布路径。
            if (![st.x, st.y, st.z, st.vx, st.vy, st.vz].every(Number.isFinite)) {
              const fresh = spawn(st.meta, null)
              st.x = fresh.x; st.y = fresh.y; st.z = fresh.z
              st.vx = 0; st.vy = 0; st.vz = 0
              continue
            }
            const speed = Math.sqrt(st.vx * st.vx + st.vy * st.vy + st.vz * st.vz)
            if (speed > MAX_SPEED) {
              const k = MAX_SPEED / speed
              st.vx *= k; st.vy *= k; st.vz *= k
            }
            st.x += st.vx * h; st.y += st.vy * h; st.z += st.vz * h
            d = Math.sqrt(st.x * st.x + st.y * st.y + st.z * st.z) || 1e-4
            if (d > SAFE_RADIUS) {
              const k = SAFE_RADIUS / d
              st.x *= k; st.y *= k; st.z *= k
              // 撞到护栏后抹掉向外的径向速度，避免贴着边界来回弹
              const nx = st.x / SAFE_RADIUS, ny = st.y / SAFE_RADIUS, nz = st.z / SAFE_RADIUS
              const outward = st.vx * nx + st.vy * ny + st.vz * nz
              if (outward > 0) { st.vx -= nx * outward; st.vy -= ny * outward; st.vz -= nz * outward }
            }
            if (st.alpha < 1) st.alpha = Math.min(1, st.alpha + 0.03 * h)
          }
        }
        for (const [, st] of states) {
          if (st.dying && st.alpha > 0) st.alpha = Math.max(0, st.alpha - 0.03 * dt)
        }
      }

      // 全览适配：相机沿 z 轴看向原点，物体离镜头越近（z2 越小）投影越大。
      // 用当前布局的「最大半径 + 光晕」推出一个必然装得下全部内容的最小距离，再留 16% 边距。
      function updateFit(dt = 1) {
        let R = 0.6
        for (const [, st] of states) {
          if (st.dying) continue
          const spec = BRAIN_KIND[st.meta.kind] || BRAIN_KIND.episode
          const need = Math.hypot(st.x, st.y, st.z) + st.r * spec.size * 3.35
          if (need > R) R = need
        }
        fitRadius = R
        const half = Math.max(1, Math.min(W, H))
        const baseFocal = half * 0.585
        cam.dist = Math.max(2.4, R * 1.55)
        // 全览量的是「这一帧真正画出来的轮廓」：逐个光点做透视投影，取 |x|+光晕 与 |y|+光晕 的最大值，
        // 再算一个恰好放进画布的基准缩放。只按球半径估会在光点分布不均匀时缩成一小团。
        // 聚焦/放大时冻结基准缩放，避免相机转过去的过程中画面自己呼吸。
        if (cam.focusId && cam.zoom > 1.02) return
        const cy = Math.cos(cam.rotY), sy = Math.sin(cam.rotY)
        const cx = Math.cos(cam.rotX), sx = Math.sin(cam.rotX)
        let maxX = 1
        let maxY = 1
        for (const [, st] of states) {
          if (st.dying || st.alpha <= 0.02) continue
          const x1 = st.x * cy - st.z * sy
          const z1 = st.x * sy + st.z * cy
          const y2 = st.y * cx - z1 * sx
          const z2 = st.y * sx + z1 * cx
          const sc = baseFocal / Math.max(0.5, cam.dist + z2)
          const spec = BRAIN_KIND[st.meta.kind] || BRAIN_KIND.episode
          const pr = Math.max(2, st.r * spec.size * sc)
          const halo = pr * 3.05
          maxX = Math.max(maxX, Math.abs(x1 * sc) + halo)
          maxY = Math.max(maxY, Math.abs(y2 * sc) + halo)
        }
        const targetX = Math.max(40, W * 0.5 - 90)
        const targetY = Math.max(40, H * 0.5 - 40)
        const targetFit = Math.max(0.6, Math.min(4.5, Math.min(targetX / maxX, targetY / maxY)))
        fitZoom += (targetFit - fitZoom) * (1 - Math.pow(0.84, dt))
        fitExtentX = maxX * fitZoom
        fitExtentY = maxY * fitZoom
      }

      function project(p) {
        const cy = Math.cos(cam.rotY), sy = Math.sin(cam.rotY)
        const cx = Math.cos(cam.rotX), sx = Math.sin(cam.rotX)
        const x1 = p.x * cy - p.z * sy
        const z1 = p.x * sy + p.z * cy
        const y2 = p.y * cx - z1 * sx
        const z2 = p.y * sx + z1 * cx
        const zz = z2 + cam.dist
        const sc = (Math.min(W, H) * 0.585 * cam.zoom * fitZoom) / Math.max(0.5, zz)
        return { x: W / 2 + x1 * sc, y: H / 2 + y2 * sc, sc, z: zz }
      }

      // 远近只做温和的明暗差（0.60–1.0），保证转到背面的光点也看得清，而不是淡到近乎消失
      function depthFade(zz) {
        const z2 = zz - cam.dist
        const near = Math.max(0, Math.min(1, (fitRadius - z2) / (2 * fitRadius)))
        return 0.6 + 0.4 * near
      }

      function traceShape(c2d, shape, x, y, r) {
        c2d.beginPath()
        if (shape === 'diamond') {
          c2d.moveTo(x, y - r)
          c2d.lineTo(x + r, y)
          c2d.lineTo(x, y + r)
          c2d.lineTo(x - r, y)
          c2d.closePath()
        } else {
          c2d.arc(x, y, r, 0, Math.PI * 2)
        }
      }

      function nearestAngle(target, cur) {
        let d = target - cur
        while (d > Math.PI) d -= Math.PI * 2
        while (d < -Math.PI) d += Math.PI * 2
        return cur + d
      }

      // 相机节奏：鼠标在图上时自动旋转降到几乎察觉不到的 0.00008 rad/帧；
      // 聚焦某个光点时平滑转过去令其朝向镜头、居中，并放大到 3.6 倍。
      function updateCamera(dt) {
        if (cam.focusId && !dragging) {
          const st = states.get(cam.focusId)
          if (st && !st.dying) {
            const k = 1 - Math.pow(0.9, dt)
            const radial = Math.hypot(st.x, st.z)
            const goalY = Math.atan2(st.x, st.z) + Math.PI
            const goalX = Math.max(-1.5, Math.min(1.5, Math.atan2(-st.y, Math.max(1e-6, radial))))
            const gy = nearestAngle(goalY, cam.rotY)
            cam.rotY += (gy - cam.rotY) * k
            cam.rotX += (goalX - cam.rotX) * k
            cam.zoom += (BRAIN_FOCUS_ZOOM - cam.zoom) * k
            return
          }
          cam.focusId = null
        }
        if (cam.home && !dragging) {
          const k = 1 - Math.pow(0.88, dt)
          const gy = nearestAngle(BRAIN_HOME.rotY, cam.rotY)
          const dy = gy - cam.rotY
          cam.rotX += (BRAIN_HOME.rotX - cam.rotX) * k
          cam.rotY += dy * k
          cam.zoom += (BRAIN_HOME.zoom - cam.zoom) * k
          if (Math.abs(dy) < 0.002 && Math.abs(cam.rotX - BRAIN_HOME.rotX) < 0.002 && Math.abs(cam.zoom - BRAIN_HOME.zoom) < 0.002) {
            cam.rotX = BRAIN_HOME.rotX
            cam.rotY = gy
            cam.zoom = BRAIN_HOME.zoom
            cam.home = false
          }
          return
        }
        if (cam.auto && !dragging) cam.rotY += (pointerInside ? 0.00008 : 0.0003) * dt
      }

      function draw(ts) {
        if (!alive) return
        const dt = lastTs ? Math.min(3, (ts - lastTs) / 16.67) : 1
        lastTs = ts
        const tt = (nowMs() - t0) / 1000
        physics(dt)
        updateFit(dt)
        updateCamera(dt)

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        // 主题令牌每 120 帧重读一次（切亮/暗主题不用重建引擎）
        if (++palTick % 120 === 0) pal = brainPalette(canvas)

        // 底：中性纵向渐变 + 中心一点品牌色辉光（不铺满，避免整屏被着色）
        const bg = ctx.createLinearGradient(0, 0, 0, H)
        bg.addColorStop(0, pal.bg1)
        bg.addColorStop(1, pal.bg0)
        ctx.fillStyle = bg
        ctx.fillRect(0, 0, W, H)
        const halo = ctx.createRadialGradient(W * 0.5, H * 0.46, 0, W * 0.5, H * 0.46, Math.max(W, H) * 0.52)
        halo.addColorStop(0, pal.glow)
        halo.addColorStop(1, 'rgba(0,0,0,0)')
        ctx.fillStyle = halo
        ctx.fillRect(0, 0, W, H)

        // 透视网格地板：纵线向缸心收敛、横线按透视间距——这一层是「科技感」的主要来源
        ctx.strokeStyle = pal.grid
        ctx.lineWidth = 1
        const vx = W / 2
        const vy = H * 0.5
        const LANES = 10
        for (let i = 0; i <= LANES; i++) {
          const f = (i / LANES) * 2 - 1
          ctx.globalAlpha = 0.62 - Math.abs(f) * 0.4
          ctx.beginPath()
          ctx.moveTo(vx, vy)
          ctx.lineTo(vx + f * W * 1.15, H + 2)
          ctx.stroke()
        }
        const ROWS = 7
        for (let j = 1; j <= ROWS; j++) {
          const t = j / ROWS
          const y = vy + (H - vy) * (1 - Math.pow(1 - t, 2.2))
          ctx.globalAlpha = 0.5 * (1 - t * 0.5)
          ctx.beginPath()
          ctx.moveTo(0, y)
          ctx.lineTo(W, y)
          ctx.stroke()
        }
        ctx.globalAlpha = 1

        // 培养缸：两层同心环（随视角压扁），只给一点点体积暗示
        const ringOrigin = project({ x: 0, y: 0, z: 0 })
        for (let i = 0; i < 2; i++) {
          const rr = (1.05 + i * 0.2) * ringOrigin.sc
          ctx.beginPath()
          ctx.ellipse(W / 2, H / 2, rr, rr * 0.36, 0, 0, Math.PI * 2)
          ctx.strokeStyle = pal.grid
          ctx.globalAlpha = 0.75 - i * 0.35
          ctx.lineWidth = 1
          ctx.stroke()
        }
        ctx.globalAlpha = 1

        const selSet = new Set()
        if (selected) {
          selSet.add(selected)
          for (const e of edges) {
            if (e.a === selected) selSet.add(e.b)
            else if (e.b === selected) selSet.add(e.a)
          }
        }

        // 突触：远的先画（深度排序后整体更可信）
        const drawEdges = []
        for (const e of edges) {
          const a = states.get(e.a)
          const b = states.get(e.b)
          if (!a || !b) continue
          if (a.alpha <= 0.02 || b.alpha <= 0.02) continue
          const pa = project(a)
          const pb = project(b)
          const zmid = (pa.z + pb.z) / 2
          drawEdges.push({ e, pa, pb, zmid })
        }
        drawEdges.sort((x, y) => y.zmid - x.zmid)

        const zoomScale = Math.min(2.2, Math.pow(cam.zoom, 0.45))
        for (const { e, pa, pb, zmid } of drawEdges) {
          const hot = selected && (e.a === selected || e.b === selected)
          const dim = selected && !hot
          const fade = depthFade(zmid) * (dim ? 0.16 : 1)
          if (fade < 0.05) continue
          const base = pal[BRAIN_EDGE[e.kind] || 'cool']
          const baseAlpha = hot ? 0.9 : e.kind === 'derived' ? 0.52 : e.kind === 'trigger' ? 0.42 : 0.24
          ctx.globalAlpha = Math.min(1, fade * baseAlpha)
          ctx.strokeStyle = base
          ctx.lineWidth = Math.min(3.4, (0.55 + e.w * 0.44) * zoomScale) * (hot ? 1.4 : 1)
          ctx.beginPath()
          ctx.moveTo(pa.x, pa.y)
          ctx.lineTo(pb.x, pb.y)
          ctx.stroke()

          // 数据流：只给**有方向的**突触加「沿边行走的明暗」。
          // 因果边（能力←会话 / 知识←情节 / 话题←情节）的方向是真的，光带朝 a→b 走才有意义；
          // 共现边是双向的，给它一条流动的光等于在编造方向——所以它只做静止的连线。
          // 这一刀同时把 300 多条共现边上的奔跑光点全部去掉，那正是整张图"又多又密"的主因。
          if (e.kind === 'derived' && !dim) {
            const speed = FLOW.speedBase + Math.min(e.w, 3) * FLOW.speedW
            const head = (tt * speed + seed01(`${e.a}${e.b}`)) % 1
            // 间歇：每条边只在光带经过的那一阵亮起来（约三成时间），
            // 同一时刻只有一小撮边在动，整张图才不会"满屏都在跑"。
            const beat = Math.sin(tt * (0.5 + seed01(`${e.b}${e.a}`) * 0.45) + seed01(`${e.b}${e.a}`) * 6.283)
            const env = beat > 0 ? Math.pow(beat, 1.5) : 0
            if (env > 0.03) {
              const lwBase = Math.min(3.4, (0.55 + e.w * 0.44) * zoomScale)
              ctx.globalCompositeOperation = pal.dark ? 'lighter' : 'source-over'
              ctx.strokeStyle = pal.warm
              ctx.lineCap = 'round'
              for (const seg of edgeFlowSlices(head)) {
                ctx.globalAlpha = Math.min(1, fade * env * seg.alpha * (hot ? 1.1 : 0.85))
                ctx.lineWidth = lwBase * (0.85 + 0.85 * seg.alpha)
                ctx.beginPath()
                ctx.moveTo(pa.x + (pb.x - pa.x) * seg.t0, pa.y + (pb.y - pa.y) * seg.t0)
                ctx.lineTo(pa.x + (pb.x - pa.x) * seg.t1, pa.y + (pb.y - pa.y) * seg.t1)
                ctx.stroke()
              }
              ctx.globalCompositeOperation = 'source-over'
              ctx.lineCap = 'butt'
            }
          }
        }
        ctx.globalAlpha = 1

        // 光点：远的先画、近的后画；被选中的永远压轴，保证搜索定位的目标盖在最前面
        const drawNodes = []
        for (const [id, st] of states) {
          if (st.alpha <= 0.02) continue
          const p = project(st)
          drawNodes.push({ id, st, p })
        }
        const nodeOrder = (item) => (item.id === selected ? -1e6 : item.p.z)
        drawNodes.sort((x, y) => nodeOrder(y) - nodeOrder(x))
        lastDrawOrder = drawNodes.map((item) => item.id)

        const labels = []
        for (const { id, st, p } of drawNodes) {
          const isSel = id === selected
          const isHov = id === hovered
          const near = !selected || isSel || selSet.has(id)
          const dimFactor = near ? 1 : 0.24
          const fade = Math.min(1, depthFade(p.z) * st.alpha * dimFactor)
          if (fade < 0.04) continue
          const spec = BRAIN_KIND[st.meta.kind] || BRAIN_KIND.episode
          const color = pal[spec.hue]
          const pr = Math.max(2, st.r * spec.size * p.sc)
          const seed = seed01(id)
          const pulse = 0.5 + 0.5 * Math.sin(tt * (1.15 + seed * 0.85) + seed * 9)
          // 使用度 → 亮度：heat 由宿主归一到 0..1。缺字段（旧图 / 测试替身）按 0.5 中性，
          // 没有使用度证据时画面就跟改动前一致，而不是整张图突然变暗。
          const heatRaw = Number(st.meta.heat)
          const heat = Number.isFinite(heatRaw) ? Math.max(0, Math.min(1, heatRaw)) : 0.5
          const glow = 0.42 + 0.58 * Math.sqrt(heat) // 开方抬高低端：几乎不用也有 0.42，还看得见
          const core = 0.55 + 0.45 * heat

          // 外晕：带呼吸感的柔光。暗底用加色叠出亮度，亮底用普通叠加才不会把颜色冲成白色。
          ctx.globalCompositeOperation = pal.dark ? 'lighter' : 'source-over'
          ctx.fillStyle = color
          ctx.globalAlpha = Math.min(1, fade * (0.1 + pulse * 0.08) * (isSel ? 1.6 : 1) * (pal.dark ? 1 : 0.8) * glow)
          ctx.beginPath()
          ctx.arc(p.x, p.y, pr * (isSel ? 3.9 : 2.9) * (0.94 + 0.1 * pulse), 0, Math.PI * 2)
          ctx.fill()
          ctx.globalAlpha = Math.min(1, fade * (0.19 + pulse * 0.1) * (isSel ? 1.35 : 1) * glow)
          ctx.beginPath()
          ctx.arc(p.x, p.y, pr * 1.8, 0, Math.PI * 2)
          ctx.fill()
          ctx.globalCompositeOperation = 'source-over'

          // 核心：实心型直接填满高对比语义色；空心型用亮描边包住同色淡底
          ctx.fillStyle = color
          ctx.strokeStyle = color
          if (spec.fill === 'hollow') {
            ctx.globalAlpha = fade * 0.26 * (0.5 + 0.5 * heat)
            traceShape(ctx, spec.shape, p.x, p.y, pr)
            ctx.fill()
            ctx.globalAlpha = fade
            ctx.lineWidth = Math.max(1.8, Math.min(3.6, pr * 0.34))
            traceShape(ctx, spec.shape, p.x, p.y, pr)
            ctx.stroke()
          } else {
            ctx.globalAlpha = fade * core
            traceShape(ctx, spec.shape, p.x, p.y, pr)
            ctx.fill()
            if (pal.dark && pr >= 4) {
              ctx.globalAlpha = fade * 0.5
              ctx.fillStyle = pal.label
              ctx.beginPath()
              ctx.arc(p.x - pr * 0.26, p.y - pr * 0.28, pr * 0.2, 0, Math.PI * 2)
              ctx.fill()
            }
          }

          // 类型外环：偏好 1 环、习惯 2 环、知识 1 环（环绕菱形）；线加粗到一眼能数清
          ctx.strokeStyle = color
          if (spec.rings > 0) {
            for (let ri = 0; ri < spec.rings; ri++) {
              ctx.globalAlpha = fade * (0.96 - ri * 0.1)
              ctx.lineWidth = Math.max(1.7, Math.min(2.5, pr * 0.2))
              traceShape(ctx, spec.shape, p.x, p.y, pr + 4.4 + ri * 3.5)
              ctx.stroke()
            }
          }
          const ringOuter = spec.rings > 0 ? pr + 4.4 + (spec.rings - 1) * 3.5 : pr

          if (isHov && !isSel) {
            ctx.globalAlpha = fade * 0.95
            ctx.strokeStyle = pal.label
            ctx.lineWidth = 1.8
            traceShape(ctx, spec.shape, p.x, p.y, ringOuter + 4.6)
            ctx.stroke()
          }
          if (isSel) {
            ctx.globalAlpha = fade * 0.96
            ctx.strokeStyle = pal.label
            ctx.lineWidth = 2.2
            ctx.beginPath()
            ctx.arc(p.x, p.y, ringOuter + 8.4, 0, Math.PI * 2)
            ctx.stroke()
          }

          // 每个点都进候选池，能不能露脸由缩放预算 + 屏幕空间决定（见下方 planLabels）
          const fontPx = isSel ? 12 : 11
          labels.push({
            id,
            text: st.meta.label,
            fade,
            sel: isSel,
            hov: isHov,
            fontPx,
            force: isSel || isHov,
            score: isSel ? 1e9 : isHov ? 1e8 : Number(st.meta.weight) || 0,
            lx: p.x + (isSel ? ringOuter + 8.4 : pr) + 7,
            ly: p.y + 4,
          })
        }
        ctx.globalAlpha = 1

        // 标签单独一轮画（避免被后续节点覆盖）；加一条与底色相反色的细描边，越亮的光点旁也读得清
        // 数量与长度都跟着缩放走：远处只留最该读的几条，放大后才把每个点都挂上名字；
        // 屏幕上放不下就跳过（planLabels 的碰撞剔除），所以放大也不会糊成一片。
        const labelFont = (px, strong) => `${strong ? '600 ' : ''}${px}px ui-monospace, "Cascadia Mono", Consolas, monospace`
        const measureLabel = (text, px) => {
          const key = `${px}|${text}`
          const hit = labelMeasureCache.get(key)
          if (hit !== undefined) return hit
          ctx.font = labelFont(px, false)
          const w = ctx.measureText(text).width
          if (labelMeasureCache.size > 2000) labelMeasureCache.clear()
          labelMeasureCache.set(key, w)
          return w
        }
        // 迟滞：只在「过了 400ms」或「缩放变了 0.15 以上」时重排；其余帧沿用上次入选的 id 集合，
        // 这样字跟着点平滑移动，不会每帧闪烁。选中/悬停的点始终强制在列。
        const needPlan =
          !labelIdSet ||
          (labelIdSet.size === 0 && labels.length > 0) ||
          tt - labelPlanAt > 0.4 ||
          Math.abs(cam.zoom - labelPlanZoom) > 0.15
        if (needPlan) {
          const area = Math.max(1, W * H)
          // 视口面积预算：一屏放不下上百条字，按「每 1.6 万像素一条」估，硬压到 4–40
          const viewportCap = Math.max(4, Math.min(40, Math.round(area / 16000)))
          const placed = planLabels(labels, {
            // cam.zoom=1 就是「整张图刚好装满」的全览倍率，所以倍数直接用它
            budget: Math.min(viewportCap, labelBudget(cam.zoom)),
            charCap: labelChars(cam.zoom),
            measure: measureLabel,
            selected,
            viewport: { w: W, h: H },
            keep: labelIdSet,
          })
          labelIdSet = new Set(placed.map((p) => p.id))
          labelPlanAt = tt
          labelPlanZoom = cam.zoom
        }
        // 中间帧不重排：直接按上次入选的 id 过滤（位置每帧在变，字跟着走即可），
        // 选中/悬停的点无条件保留。这样每帧只剩 n 次 fitLabel，不再做 O(n²) 碰撞。
        const charCap = labelChars(cam.zoom)
        const placedLabels = []
        for (const lb of labels) {
          if (!lb.force && !labelIdSet.has(lb.id)) continue
          const text = fitLabel(lb.text, charCap)
          if (text) placedLabels.push({ ...lb, text })
        }
        for (const lb of placedLabels) {
          ctx.font = labelFont(lb.fontPx, lb.sel)
          const lx = lb.lx
          const ly = lb.ly
          ctx.globalAlpha = lb.fade * (lb.sel ? 1 : 0.9)
          ctx.lineJoin = 'round'
          ctx.lineWidth = 3.2
          ctx.strokeStyle = pal.dark ? 'rgba(0,0,0,.78)' : 'rgba(255,255,255,.9)'
          ctx.strokeText(lb.text, lx, ly)
          ctx.fillStyle = pal.label
          ctx.fillText(lb.text, lx, ly)
        }
        ctx.globalAlpha = 1

        // 扫描线：细、慢、几乎没有颜色（大面积高饱和正是「丑」的主因）
        const scanY = ((tt * 0.06) % 1) * H
        const sg = ctx.createLinearGradient(0, scanY - 30, 0, scanY + 2)
        sg.addColorStop(0, 'rgba(0,0,0,0)')
        sg.addColorStop(0.9, pal.scan)
        sg.addColorStop(1, pal.glow)
        ctx.fillStyle = sg
        ctx.fillRect(0, scanY - 30, W, 32)

        // 偶发故障条：9 秒一次、每次 0.06 秒，只错位不换色
        const cyc = tt % 9
        if (cyc < 0.06) {
          const gy = (seed01(String(Math.floor(tt))) * H) | 0
          ctx.globalAlpha = 0.5
          ctx.fillStyle = pal.glitchWarm
          ctx.fillRect(0, gy, W, 1)
          ctx.fillStyle = pal.glitchCool
          ctx.fillRect(W * 0.22, gy + 2, W * 0.46, 1)
          ctx.globalAlpha = 1
        }

        // 颗粒：极淡，只为了防止大色块发死
        ctx.globalAlpha = 0.5
        ctx.fillStyle = pal.noise
        for (let i = 0; i < 22; i++) {
          const nx = (seed01(`${i}#x`) * W + tt * 11) % W
          const ny = (seed01(`${i}#y`) * H + tt * 6) % H
          ctx.globalAlpha = 0.06
          ctx.fillRect(nx, ny, 1, 1)
        }
        ctx.globalAlpha = 1

        raf = requestAnimationFrame(draw)
      }

      // ---- 交互 ----
      function focusNode(id) {
        if (id && states.has(id)) {
          const st = states.get(id)
          if (st.dying) st.dying = false
          cam.focusId = id
          cam.home = false
          selected = id
          hovered = id
          return true
        }
        selected = null
        hovered = null
        cam.focusId = null
        cam.home = true
        return false
      }

      function pickAt(cx, cy, extra = 0) {
        let best = null
        let bestScore = Infinity
        for (const [id, st] of states) {
          if (st.alpha <= 0.1) continue
          const p = project(st)
          const spec = BRAIN_KIND[st.meta.kind] || BRAIN_KIND.episode
          const pr = Math.max(2, st.r * spec.size * p.sc)
          const ringOuter = spec.rings > 0 ? pr + 4.4 + (spec.rings - 1) * 3.5 : pr
          const d = Math.hypot(p.x - cx, p.y - cy)
          const hitR = Math.max(13, ringOuter + 8 + extra)
          const score = d / hitR
          if (d <= hitR && score < bestScore) { bestScore = score; best = id }
        }
        return best
      }

      function localXY(ev) {
        const r = canvas.getBoundingClientRect()
        return { x: ev.clientX - r.left, y: ev.clientY - r.top }
      }

      const onDown = (ev) => {
        if (ev.pointerType === 'mouse' && ev.button !== 0) return
        pointerInside = true
        dragging = true
        downPointer = localXY(ev)
        lastPointer = downPointer
        moved = false
        cam.home = false
        canvas.dataset.dragging = 'false'
      }
      const onMove = (ev) => {
        pointerInside = true
        const pos = localXY(ev)
        if (dragging && lastPointer) {
          if (!moved) {
            if (downPointer && Math.hypot(pos.x - downPointer.x, pos.y - downPointer.y) > 4) {
              moved = true
              cam.focusId = null
              canvas.dataset.dragging = 'true'
              canvas.style.cursor = 'grabbing'
            } else {
              return
            }
          }
          cam.rotY += (pos.x - lastPointer.x) * 0.0042
          cam.rotX = Math.max(-1.3, Math.min(1.3, cam.rotX + (pos.y - lastPointer.y) * 0.0042))
          lastPointer = pos
          return
        }
        hovered = pickAt(pos.x, pos.y, 2)
        canvas.style.cursor = hovered ? 'pointer' : 'grab'
      }
      const onUp = (ev) => {
        const wasDown = dragging
        const didMove = moved
        dragging = false
        moved = false
        canvas.dataset.dragging = 'false'
        canvas.style.cursor = 'grab'
        const pos = localXY(ev)
        lastPointer = null
        downPointer = null
        if (!wasDown || didMove) return
        const hit = pickAt(pos.x, pos.y, 4)
        if (hit) {
          focusNode(hit)
          if (onPick) onPick(hit)
        } else if (selected) {
          focusNode(null)
          if (onPick) onPick(null)
        }
      }
      const onLeave = () => {
        pointerInside = false
        dragging = false
        moved = false
        downPointer = null
        lastPointer = null
        hovered = null
        canvas.dataset.dragging = 'false'
        canvas.style.cursor = 'grab'
      }
      const onWheel = (ev) => {
        ev.preventDefault()
        cam.home = false
        cam.focusId = null
        const step = ev.deltaMode === 1 ? ev.deltaY * 16 : ev.deltaMode === 2 ? ev.deltaY * 400 : ev.deltaY
        cam.zoom = Math.max(0.6, Math.min(5.5, cam.zoom * Math.exp(-step * 0.0011)))
      }
      const onDbl = (ev) => {
        if (ev) ev.preventDefault()
        focusNode(null)
        cam.auto = true
        if (onPick) onPick(null)
      }
      const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => resize()) : null

      function resize() {
        const r = canvas.getBoundingClientRect()
        W = Math.max(1, Math.round(r.width))
        H = Math.max(1, Math.round(r.height))
        canvas.width = Math.round(W * dpr)
        canvas.height = Math.round(H * dpr)
      }

      resize()
      if (ro) ro.observe(canvas)
      canvas.addEventListener('pointerdown', onDown)
      canvas.addEventListener('pointermove', onMove)
      canvas.addEventListener('pointerup', onUp)
      canvas.addEventListener('pointercancel', onLeave)
      canvas.addEventListener('pointerleave', onLeave)
      canvas.addEventListener('wheel', onWheel, { passive: false })
      canvas.addEventListener('dblclick', onDbl)
      if (typeof requestAnimationFrame === 'function') raf = requestAnimationFrame(draw)

      return {
        setGraph,
        focusNode,
        setSelected(id) {
          if (id && states.has(id)) {
            selected = id
            cam.focusId = id
            cam.home = false
          } else if (!id) {
            selected = null
            cam.focusId = null
            cam.home = true
          }
        },
        getView() { return { selected, hovered, rotateY: cam.rotY, zoom: cam.zoom, dist: cam.dist, fitRadius, fitZoom, fitExtentX, fitExtentY, focusId: cam.focusId } },
        getScreen(id) {
          const st = states.get(id)
          if (!st) return null
          const p = project(st)
          return { x: p.x, y: p.y, scale: p.sc }
        },
        getDrawOrder() { return lastDrawOrder.slice() },
        destroy() {
          alive = false
          if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
          if (ro) ro.disconnect()
          canvas.removeEventListener('pointerdown', onDown)
          canvas.removeEventListener('pointermove', onMove)
          canvas.removeEventListener('pointerup', onUp)
          canvas.removeEventListener('pointercancel', onLeave)
          canvas.removeEventListener('pointerleave', onLeave)
          canvas.removeEventListener('wheel', onWheel)
          canvas.removeEventListener('dblclick', onDbl)
        }
      }
    }

    function BrainView({ t, query = '', hits = [], searching = false }) {
      const canvasRef = useRef(null)
      const engRef = useRef(null)
      const [graph, setGraph] = useState(null)
      const [error, setError] = useState(null)
      const [picked, setPicked] = useState(null)
      const [syncedAt, setSyncedAt] = useState(null)
      const [hitIndex, setHitIndex] = useState(0)
      // 图例点某一类 = 只看这一类（新手看得懂的动作）；再点一次或点「全部」回到全览
      const [kindFilter, setKindFilter] = useState(null)

      // 轮询：4 秒一次，revision 没变就不动画面（图不变 → 引擎也拿不到新对象）
      useEffect(() => {
        let alive = true
        let timer = null
        const load = async () => {
          try {
            const g = await api('/brain')
            if (!alive) return
            setError(null)
            setSyncedAt(new Date())
            setGraph((prev) => (prev && prev.revision === g.revision ? prev : g))
          } catch (err) {
            if (alive) setError(err && err.code ? err.code : 'E_BRAIN')
          } finally {
            if (alive) timer = setTimeout(load, 4000)
          }
        }
        load()
        return () => { alive = false; if (timer) clearTimeout(timer) }
      }, [])

      // 引擎只建一次（重建会丢掉布局，画面会「跳」）
      useEffect(() => {
        const cv = canvasRef.current
        if (!cv) return undefined
        const eng = createBrainEngine(cv, { onPick: (id) => setPicked(id || null) })
        if (!eng) { setError('E_NO_CANVAS'); return undefined }
        engRef.current = eng
        return () => { eng.destroy(); engRef.current = null }
      }, [])

      // 只把选中的一类喂给引擎：其余光点先藏起来，连线只保留两端都在的
      const viewGraph = useMemo(() => {
        if (!graph || !kindFilter) return graph
        const nodes = (graph.nodes || []).filter((n) => n.kind === kindFilter)
        const ids = new Set(nodes.map((n) => n.id))
        const edges = (graph.edges || []).filter((e) => ids.has(e.a) && ids.has(e.b))
        return Object.assign({}, graph, { nodes, edges })
      }, [graph, kindFilter])
      useEffect(() => { if (viewGraph && engRef.current) engRef.current.setGraph(viewGraph) }, [viewGraph])
      useEffect(() => { if (engRef.current) engRef.current.setSelected(picked) }, [picked])

      const q = String(query || '').trim()
      const active = q.length >= 2
      const nodes = (graph && graph.nodes) || []
      const matchIds = active
        ? Array.from(new Set((hits || []).map((h) => h && h.id).filter((id) => id && nodes.some((n) => n.id === id))))
        : []
      const matchKey = matchIds.join('|')
      useEffect(() => { setHitIndex(0) }, [q, matchKey])
      const safeIndex = matchIds.length ? Math.min(hitIndex, matchIds.length - 1) : 0
      const focusedId = matchIds.length ? matchIds[safeIndex] : null

      // 搜到的光点如果被图例筛掉了，先解除筛选，否则就是「搜到却看不见」
      useEffect(() => {
        if (!kindFilter || !active || !focusedId) return
        const hit = nodes.find((n) => n.id === focusedId)
        if (hit && hit.kind !== kindFilter) setKindFilter(null)
      }, [kindFilter, active, focusedId, nodes])

      // 搜索驱动：命中 → 逐个放大置前；无命中/清空 → 回到全览。搜索中保持旧画面，不闪。
      useEffect(() => {
        const eng = engRef.current
        if (!eng || searching) return
        if (active && focusedId) {
          eng.focusNode(focusedId)
          setPicked(focusedId)
        } else if (!active || hits.length === 0) {
          eng.focusNode(null)
          setPicked(null)
        }
      }, [q, active, focusedId, searching, graph, viewGraph])

      const counts = graph && graph.counts ? graph.counts : { nodes: 0, edges: 0 }
      const pickedNode = picked && graph ? (graph.nodes || []).find((n) => n.id === picked) : null
      // t() 只做查表不做插值（locale.bind 只认 key），带数字的句子在这里自己填占位符
      const fillTpl = (text, vars) => String(text).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m))
      const legendKinds = ['episode', 'topic', 'pref', 'habit', 'cap', 'kn']
      const legendColor = { cool: '#58bdf7', verdant: '#35d8a2', warm: '#ff9d45' }
      const legendGlyph = (k) => {
        const spec = BRAIN_KIND[k]
        const color = legendColor[spec.hue]
        const parts = []
        const solid = spec.fill !== 'hollow'
        const r = k === 'topic' ? 3.1 : 3.3
        if (spec.shape === 'diamond') {
          const d = (rr) => `M10 ${10 - rr} L${10 + rr} 10 L10 ${10 + rr} L${10 - rr} 10 Z`
          parts.push(h('path', { key: 'p', d: d(r), fill: solid ? color : color, fillOpacity: solid ? 1 : 0.26, stroke: color, strokeWidth: solid ? 0 : 1.8, strokeLinejoin: 'round' }))
          for (let ri = 0; ri < spec.rings; ri++) parts.push(h('path', { key: `r${ri}`, d: d(r + 2.8 + ri * 2.6), fill: 'none', stroke: color, strokeWidth: 1.5 }))
        } else {
          parts.push(h('circle', { key: 'p', cx: 10, cy: 10, r, fill: color, fillOpacity: solid ? 1 : 0.26, stroke: color, strokeWidth: solid ? 0 : 1.9 }))
          for (let ri = 0; ri < spec.rings; ri++) parts.push(h('circle', { key: `r${ri}`, cx: 10, cy: 10, r: r + 2.8 + ri * 2.6, fill: 'none', stroke: color, strokeWidth: 1.5 }))
        }
        return h('svg', { viewBox: '0 0 20 20', 'aria-hidden': 'true' }, parts)
      }

      let status = null
      if (searching) {
        status = { state: 'searching', text: t('brain.searching').replace('{q}', q), buttons: null }
      } else if (q.length === 1) {
        status = { state: 'hint', text: t('brain.needQuery'), buttons: null }
      } else if (active && matchIds.length) {
        status = {
          state: 'found',
          text: t('brain.match').replace('{n}', String(matchIds.length)).replace('{i}', String(safeIndex + 1)),
          buttons: matchIds.length > 1 ? [
            h('button', { key: 'prev', type: 'button', onClick: () => setHitIndex((i) => (i <= 0 ? matchIds.length - 1 : i - 1)), 'aria-label': t('brain.prev') }, t('brain.prev')),
            h('button', { key: 'next', type: 'button', onClick: () => setHitIndex((i) => (i + 1) % matchIds.length), 'aria-label': t('brain.next') }, t('brain.next'))
          ] : null
        }
      } else if (active && graph) {
        status = { state: 'none', text: t('brain.noMatch').replace('{q}', q), buttons: null }
      }

      const body = error === 'E_NO_CANVAS'
        ? h('div', { key: 'fail', className: 'dml-brain-fail' }, [h('div', { key: 'a' }, t('brain.fail')), h('div', { key: 'b' }, 'canvas 2d unavailable')])
        : h('div', { key: 'wrap', className: 'dml-brain', 'data-testid': 'brain-view' }, [
          h('canvas', { key: 'cv', ref: canvasRef, className: 'dml-brain-canvas', 'data-dragging': 'false' }),
          h('div', { key: 'hud', className: 'dml-brain-hud' }, [
            h('div', { key: 'st', className: 'dml-brain-stat' },
              graph
                ? [h('b', { key: 'n' }, String(counts.nodes)), ` ${t('brain.nodes')}  ·  `,
                    h('b', { key: 'e' }, String(counts.edges)), ` ${t('brain.edges')}  ·  `,
                    h('span', { key: 's' },
                      `${t('brain.synced')} ${syncedAt ? syncedAt.toLocaleTimeString() : '--:--:--'}`)]
                    .concat(kindFilter ? [h('b', { key: 'f',
                      className: 'dml-brain-only' },
                      `  ·  ${fillTpl(t('brain.lgShowing'), { k: t(`brain.kind.${kindFilter}`), n: String(viewGraph.nodes.length) })}`)] : [])
                : `${t('brain.waiting')}`),
            h('div', { key: 'lg', className: 'dml-brain-legend', 'aria-label': t('brain.legend') }, [
              h('div', { key: 'title', className: 'dml-brain-legend-title' },
                [t('brain.legend')].concat(kindFilter
                  ? [h('button', { key: 'all', type: 'button', className: 'dml-brain-legend-all',
                    onClick: () => setKindFilter(null) }, t('brain.lgAll'))]
                  : []))
            ].concat(legendKinds.map((k) => {
              const on = kindFilter === k
              const n = (counts.byKind && counts.byKind[k]) || 0
              return h('button', {
                key: `lg-${k}`,
                type: 'button',
                className: 'dml-brain-legend-row',
                'data-kind': k,
                'data-on': on ? 'true' : 'false',
                'aria-pressed': on,
                title: on
                  ? fillTpl(t('brain.lgShowing'), { k: t(`brain.kind.${k}`), n: String(n) })
                  : t('brain.lgFilter'),
                onClick: () => setKindFilter((cur) => (cur === k ? null : k))
              }, [
                legendGlyph(k),
                h('b', { key: 'b' }, t(`brain.kind.${k}`)),
                graph && counts.byKind && counts.byKind[k] ? h('em', { key: 'c' }, String(counts.byKind[k])) : null
              ])
            })).concat([
                h('div', { key: 'lg-size', className: 'dml-brain-legend-sub', 'data-testid': 'brain-lg-size' }, t('brain.legendSize')),
                h('div', { key: 'lg-heat', className: 'dml-brain-legend-sub', 'data-testid': 'brain-lg-heat' }, t('brain.legendHeat'))
              ])),
            pickedNode
              ? h('div', { key: 'tip', className: 'dml-brain-tip', 'data-testid': 'brain-tip' }, [
                h('b', { key: 'l' }, pickedNode.label),
                h('div', { key: 'm' }, [
                  h('em', { key: 'k' }, `${t(`brain.kind.${pickedNode.kind}`)} · `),
                  h('em', { key: 'd' }, `${t('brain.degree')} ${pickedNode.degree || 0}`),
                  pickedNode.degree ? null : h('em', { key: 'i' }, ` · ${t('brain.isolated')}`)
                ]),
                pickedNode.reads || pickedNode.recalls
                  ? h('div', { key: 'use', 'data-testid': 'brain-tip-use' },
                    fillTpl(t('brain.tipUse'), { r: pickedNode.reads || 0, c: pickedNode.recalls || 0 }))
                  : null,
                pickedNode.savedTokens > 0
                  ? h('div', { key: 'sv' },
                    fillTpl(t('brain.tipSaved'), { t: Math.round(pickedNode.savedTokens).toLocaleString('en-US') }))
                  : null,
                pickedNode.triggers && pickedNode.triggers.length
                  ? h('div', { key: 'tr' }, `#${pickedNode.triggers.slice(0, 5).join(' #')}`)
                  : null
              ])
              : null,
            h('div', { key: 'hint', className: 'dml-brain-hint' }, t('brain.hint')),
            status
              ? h('div', { key: 'status', className: 'dml-brain-search', 'data-testid': 'brain-search-status', 'data-state': status.state, role: 'status', 'aria-live': 'polite' }, [
                h('span', { key: 's' }, status.text),
                status.buttons
              ])
              : null
          ])
        ])

      return h('div', { className: 'dml-brain-shell', 'data-testid': 'brain-shell' }, [
        error && error !== 'E_NO_CANVAS'
          ? h('div', { key: 'err', className: 'dml-brain-fail' }, `${t('brain.fail')} [ERR] ${error}`)
          : null,
        body,
        graph && counts.nodes === 0
          ? h('p', { key: 'empty', className: 'dml-browse-empty' }, t('brain.empty'))
          : null
      ])
    }

    function ErrorState({ code, message, onRetry, t }) {
      const text = t(`err.${code}`) && t(`err.${code}`) !== `err.${code}` ? t(`err.${code}`) : message || code
      return h('div', { className: 'dml-state' }, [
        h('span', { key: 'b', className: 'dml-err-badge' }, `[ERR] ${code}`),
        h('p', { key: 'm' }, text),
        h('button', { key: 'r', type: 'button', className: 'dml-btn', onClick: onRetry }, t('error.retry')),
        message && message !== text ? h('details', { key: 'd' }, [h('summary', { className: 'dml-hint' }, t('error.details')), h('p', { className: 'dml-hint' }, message)]) : null
      ])
    }

    // v3 t32：记忆包（导出/导入）——设置页内联操作区，失败可见、成功回显路径
    function PackageSection({ t, busy, pkgPath, onPath, onExport, onPreview, onImport, preview, result, vaultPass, onVaultPass, askVaultPass }) {
      const disabled = busy || !String(pkgPath || '').trim()
      const counts = preview
        ? `${t('pkg.added')} P${preview.preferences?.add || 0} E${preview.episodes?.add || 0} C${preview.capabilities?.add || 0} · ${t('pkg.skipped')} P${preview.preferences?.dup || 0} E${preview.episodes?.skip || 0} C${preview.capabilities?.skip || 0}${preview.conversations?.available ? ` · ${t('pkg.conv.preview').replace('{n}', String(preview.conversations.add || 0))}${(preview.conversations.keptLocal || 0) > 0 ? ` · ${t('pkg.conv.kept').replace('{n}', String(preview.conversations.keptLocal))}` : ''}` : ''}`
        : ''
      // v7.5：包内保险箱 → 导入时是否需要输入原电脑的恢复口令
      const v = preview && preview.vault && preview.vault.included ? preview.vault : null
      let vText = ''
      let vKind = 'info'
      if (v) {
        if (v.error) { vText = t('pkg.vault.invalid'); vKind = 'warn' }
        else if (v.action === 'adopt') { vText = t('pkg.vault.need').replace('{n}', String(v.itemCount ?? '?')); vKind = 'need' }
        else if (v.action === 'keep-local' && v.localState === 'same') { vText = t('pkg.vault.same').replace('{n}', String(v.itemCount ?? '?')); vKind = 'info' }
        else if (v.action === 'keep-local') { vText = t('pkg.vault.kept').replace('{n}', String(v.itemCount ?? '?')); vKind = 'warn' }
        else if (v.action === 'skip-no-passphrase') { vText = t('pkg.vault.noPass'); vKind = 'warn' }
      } else if (askVaultPass) {
        vText = t('pkg.vault.ask'); vKind = 'need'
      }
      const needPass = !!((v && v.action === 'adopt') || askVaultPass)
      return h('section', { className: 'dml-pkg', 'data-testid': 'dml-pkg', 'aria-label': t('pkg.title') }, [
        h('div', { key: 'hd', className: 'dml-pkg-head' }, [
          h('b', { key: 't' }, t('pkg.title')),
          h('span', { key: 'h', className: 'dml-pkg-hint' }, t('pkg.hint'))
        ]),
        h('div', { key: 'ex', className: 'dml-pkg-row' }, [
          h('button', { key: 'b', type: 'button', className: 'dml-btn', disabled: busy, onClick: onExport }, t('pkg.export')),
          busy ? h('span', { key: 's', className: 'dml-pkg-hint' }, t('pkg.busy')) : null
        ]),
        h('div', { key: 'im', className: 'dml-pkg-row' }, [
          h('input', {
            key: 'p', className: 'dml-input', value: pkgPath, placeholder: t('pkg.path.placeholder'),
            'aria-label': t('pkg.path.placeholder'), onChange: (e) => onPath(e.target.value)
          }),
          h('button', { key: 'pv', type: 'button', className: 'dml-btn', disabled, onClick: onPreview }, t('pkg.preview')),
          h('button', { key: 'i', type: 'button', className: 'dml-btn primary', disabled, onClick: onImport }, t('pkg.import'))
        ]),
        vText ? h('div', { key: 'vv', className: 'dml-pkg-vault', 'data-kind': vKind, 'data-testid': 'dml-pkg-vault', role: vKind === 'warn' ? 'alert' : 'status' }, vText) : null,
        needPass ? h('div', { key: 'vr', className: 'dml-pkg-row dml-pkg-vaultrow' }, [
          h('input', {
            key: 'vp', type: 'password', className: 'dml-input', value: vaultPass || '',
            placeholder: t('pkg.vault.passPlaceholder'), 'aria-label': t('pkg.vault.passLabel'),
            autoComplete: 'off', spellCheck: false, disabled: busy,
            onChange: (e) => onVaultPass && onVaultPass(e.target.value)
          })
        ]) : null,
        counts ? h('div', { key: 'c', className: 'dml-pkg-preview mono', 'data-testid': 'dml-pkg-preview' }, counts) : null,
        result
          ? h('div', { key: 'r', className: 'dml-pkg-result mono', 'data-kind': result.kind, role: result.kind === 'err' ? 'alert' : 'status' }, result.text)
          : null
      ])
    }

    // v7.4：保险箱 · 迁移恢复口令 —— 放在概览 tab、记忆包卡片旁边；输入与验证全在插件面板内完成。
    // 口令只存在于本组件的本地 state：提交后立即清空；不写 localStorage、不进日志。
    function VaultSection({ t, refreshKey = 0 }) {
      const [st, setSt] = useState(null)
      const [loadErr, setLoadErr] = useState(null)
      const [busy, setBusy] = useState('')
      const [formOpen, setFormOpen] = useState(false)
      const [verifyOpen, setVerifyOpen] = useState(false)
      const [p1, setP1] = useState('')
      const [p2, setP2] = useState('')
      const [vp, setVp] = useState('')
      const [ap, setAp] = useState('')
      const [msg, setMsg] = useState(null)
      const [vmsg, setVmsg] = useState(null)
      const [amsg, setAmsg] = useState(null)

      const reload = useCallback(async () => {
        try {
          const r = await api('/vault')
          setSt(r.status || null)
          setLoadErr(null)
        } catch (err) {
          setLoadErr(String(err?.message || err?.code || err))
        }
      }, [])
      useEffect(() => { reload() }, [reload, refreshKey])

      const savePass = async (e) => {
        if (e && typeof e.preventDefault === 'function') e.preventDefault()
        if (busy) return
        if (String(p1).length < 12) { setMsg({ kind: 'err', text: t('vault.tooShort') }); return }
        if (p1 !== p2) { setMsg({ kind: 'err', text: t('vault.mismatch') }); return }
        const had = Boolean(st && st.recoveryPassphrase)
        setBusy('save')
        setMsg(null)
        try {
          const r = await api('/vault/passphrase', { method: 'POST', body: { passphrase: p1, confirm: p2 } })
          setSt(r.status || st)
          setP1(''); setP2(''); setFormOpen(false); setVerifyOpen(false); setVmsg(null)
          setMsg({ kind: 'ok', text: had ? t('vault.setOkChange') : t('vault.setOk') })
        } catch (err) {
          setMsg({ kind: 'err', text: `${t('vault.fail')}${String(err?.message || err?.code || err)}` })
        } finally {
          setBusy('')
        }
      }

      const doVerify = async (e) => {
        if (e && typeof e.preventDefault === 'function') e.preventDefault()
        if (busy || !vp) return
        setBusy('verify')
        setVmsg(null)
        try {
          const r = await api('/vault/verify', { method: 'POST', body: { passphrase: vp } })
          setVmsg(r.valid ? { kind: 'ok', text: t('vault.verifyOk') } : { kind: 'err', text: t('vault.verifyBad') })
        } catch (err) {
          setVmsg({ kind: 'err', text: `${t('vault.fail')}${String(err?.message || err?.code || err)}` })
        } finally {
          setVp(''); setBusy('')
        }
      }

      const doAdopt = async (e) => {
        if (e && typeof e.preventDefault === 'function') e.preventDefault()
        if (busy || !ap) return
        setBusy('adopt')
        setAmsg(null)
        try {
          const r = await api('/vault/adopt', { method: 'POST', body: { passphrase: ap } })
          setSt(r.status || st)
          setAp('')
          setAmsg({ kind: 'ok', text: t('vault.adoptOk') })
        } catch (err) {
          setAmsg({ kind: 'err', text: `${t('vault.fail')}${String(err?.message || err?.code || err)}` })
        } finally {
          setBusy('')
        }
      }

      const exists = Boolean(st && st.exists)
      const hasPass = Boolean(st && st.recoveryPassphrase)
      const count = st && Number.isFinite(Number(st.itemCount)) ? Number(st.itemCount) : 0
      const errText = loadErr || (st && st.error ? String(st.error) : null)
      const meta = !st
        ? t('vault.loading')
        : exists
          ? `${t('vault.meta.encrypted')} · ${t('vault.meta.count').replace('{n}', String(count))} · ${hasPass ? t('vault.state.on') : t('vault.state.off')}`
          : t('vault.state.missing')
      const editing = exists && (!hasPass || formOpen)
      const msgEl = (key, m) => m ? h('p', { key, className: 'dml-vault-msg', 'data-kind': m.kind, role: m.kind === 'err' ? 'alert' : 'status' }, m.text) : null

      return h('section', { className: 'dml-pkg dml-vault', 'data-testid': 'dml-vault', 'aria-label': t('vault.title') }, [
        h('div', { key: 'top', className: 'dml-vault-top' }, [
          h('div', { key: 'hd', className: 'dml-pkg-head' }, [
            h('b', { key: 't' }, t('vault.title')),
            h('span', { key: 'h', className: 'dml-pkg-hint' }, t('vault.hint'))
          ]),
          h('div', { key: 'pills', className: 'dml-vault-pills' }, [
            h('span', { key: 'lock', className: 'dml-vault-pill', 'data-ok': exists ? 'true' : 'false' }, exists ? t('vault.pill.encrypted') : t('vault.pill.empty')),
            h('span', { key: 'pass', className: 'dml-vault-pill', 'data-ok': hasPass ? 'true' : 'false' }, hasPass ? t('vault.pill.passOn') : t('vault.pill.passOff'))
          ])
        ]),
        h('div', { key: 'meta', className: 'dml-vault-meta', 'data-testid': 'dml-vault-meta' }, errText ? `${t('vault.loadFail')}${errText}` : meta),
        errText ? h('div', { key: 'rt', className: 'dml-vault-actions' }, [
          h('button', { key: 'b', type: 'button', className: 'dml-btn', disabled: Boolean(busy), onClick: reload }, t('vault.retry'))
        ]) : null,
        editing ? h('form', { key: 'form', className: 'dml-vault-form', onSubmit: savePass, autoComplete: 'off' }, [
          h('input', {
            key: 'a', className: 'dml-input', type: 'password', name: 'dml-vault-new-passphrase', value: p1,
            placeholder: t('vault.newPlaceholder'), 'aria-label': t('vault.newLabel'),
            autoComplete: 'new-password', minLength: 12, maxLength: 256, spellCheck: false, disabled: busy === 'save',
            onChange: (e) => setP1(e.target.value)
          }),
          h('input', {
            key: 'b', className: 'dml-input', type: 'password', name: 'dml-vault-confirm-passphrase', value: p2,
            placeholder: t('vault.confirmPlaceholder'), 'aria-label': t('vault.confirmLabel'),
            autoComplete: 'new-password', minLength: 12, maxLength: 256, spellCheck: false, disabled: busy === 'save',
            onChange: (e) => setP2(e.target.value)
          }),
          h('button', { key: 's', type: 'submit', className: 'dml-btn primary', disabled: busy === 'save' }, busy === 'save' ? t('vault.saving') : (hasPass ? t('vault.changeSave') : t('vault.save'))),
          hasPass ? h('button', {
            key: 'c', type: 'button', className: 'dml-btn', disabled: busy === 'save',
            onClick: () => { setFormOpen(false); setP1(''); setP2(''); setMsg(null) }
          }, t('vault.cancel')) : null
        ]) : null,
        (hasPass && !formOpen) ? h('div', { key: 'acts', className: 'dml-vault-actions' }, [
          h('button', {
            key: 'v', type: 'button', className: 'dml-btn', 'aria-expanded': verifyOpen ? 'true' : 'false',
            onClick: () => { setVerifyOpen((v) => !v); setVmsg(null) }
          }, verifyOpen ? t('vault.verifyHide') : t('vault.verify')),
          h('button', { key: 'ch', type: 'button', className: 'dml-btn', onClick: () => { setFormOpen(true); setMsg(null); setVerifyOpen(false); setVmsg(null) } }, t('vault.change'))
        ]) : null,
        (hasPass && !formOpen && verifyOpen) ? h('form', { key: 'vform', className: 'dml-vault-form', onSubmit: doVerify, autoComplete: 'off' }, [
          h('input', {
            key: 'vp', className: 'dml-input', type: 'password', name: 'dml-vault-verify-passphrase', value: vp,
            placeholder: t('vault.verifyPlaceholder'), 'aria-label': t('vault.verifyLabel'),
            autoComplete: 'off', maxLength: 256, spellCheck: false, disabled: busy === 'verify',
            onChange: (e) => setVp(e.target.value)
          }),
          h('button', { key: 'vb', type: 'submit', className: 'dml-btn primary', disabled: busy === 'verify' || !vp }, busy === 'verify' ? t('vault.verifying') : t('vault.verifyBtn'))
        ]) : null,
        msgEl('vm', vmsg),
        msgEl('m', msg),
        exists ? h('details', { key: 'more', className: 'dml-vault-more' }, [
          h('summary', { key: 's' }, t('vault.adoptTitle')),
          h('p', { key: 'h', className: 'dml-pkg-hint' }, t('vault.adoptHint')),
          h('form', { key: 'af', className: 'dml-vault-form', onSubmit: doAdopt, autoComplete: 'off' }, [
            h('input', {
              key: 'ap', className: 'dml-input', type: 'password', name: 'dml-vault-adopt-passphrase', value: ap,
              placeholder: t('vault.adoptPlaceholder'), 'aria-label': t('vault.adoptPlaceholder'),
              autoComplete: 'off', maxLength: 256, spellCheck: false, disabled: busy === 'adopt',
              onChange: (e) => setAp(e.target.value)
            }),
            h('button', { key: 'ab', type: 'submit', className: 'dml-btn', disabled: busy === 'adopt' || !ap }, busy === 'adopt' ? t('vault.adopting') : t('vault.adopt'))
          ]),
          msgEl('am', amsg)
        ]) : null
      ])
    }

    /* 侧边栏图标：宿主只传 { size, active }，线条一律 currentColor，
       选中/悬停的配色由宿主的侧栏按钮决定（与 dsh-free-search 等面板一致）。
       造型取「记忆叠层」——三层档案叠片，和 HUD 的等宽大写气质同源。 */
    /* ---------- 设置页：只保留配置与维护（历史读取 / 引导重播 / 记忆包 / 保险箱） ---------- */

    function HistoryReadCard({ t, history, busy, onStart, onCancel }) {
      const hr = history || {}
      // active 是进程内任务的真实状态；旧状态若仍写 running，必须按「被中断」显示而非永久转圈。
      const status = hr.active ? 'running' : (hr.status === 'running' ? 'interrupted' : (hr.status || 'idle'))
      const total = Number(hr.total) || 0
      const done = Number(hr.done ?? hr.processed) || 0
      const pct = total > 0 ? Math.min(100, Math.max(0, Math.round((done / total) * 100))) : (status === 'completed' || status === 'completed_with_errors' ? 100 : 0)
      const sm = hr.summary || {}
      const n = (v) => Number(v) || 0
      const processed = n(sm.processed ?? done)
      const hasRun = status !== 'idle' || processed > 0
      const notes = []
      if (n(sm.capabilityBumps) > 0) notes.push({ kind: 'info', text: t('set.hr.bumped', { n: n(sm.capabilityBumps) }) })
      if (n(sm.capabilityFailures) > 0) notes.push({ kind: 'warn', text: t('set.hr.capFailed', { n: n(sm.capabilityFailures) }) })
      if (n(sm.knowledgeFailed) > 0) notes.push({ kind: 'warn', text: t('set.hr.knowledgeFailed', { n: n(sm.knowledgeFailed) }) })
      if (n(sm.knowledgeSkipped) > 0) notes.push({ kind: 'warn', text: t('set.hr.knowledgeSkipped', { n: n(sm.knowledgeSkipped) }) })
      if (n(sm.knowledgeNoop) > 0) notes.push({ kind: 'info', text: t('set.hr.knowledgeNoop', { n: n(sm.knowledgeNoop) }) })
      if (n(sm.failed) > 0) notes.push({ kind: 'warn', text: t('set.hr.failed', { n: n(sm.failed) }) })
      if (n(sm.skipped) > 0) notes.push({ kind: 'info', text: t('set.hr.skipped', { n: n(sm.skipped) }) })
      // v1.5.14：把失败/跳过的真实原因（超时、空响应、JSON 不可解析、未配置模型…）摆到台面上，
      // 不再只给一个笼统的「失败 N 条」。
      const reasonLabel = (code) => {
        const key = `set.hr.why.${code}`
        const label = t(key)
        return label && label !== key ? label : code
      }
      const reasons = Object.entries(hr.knowledgeReasons || {}).filter(([, v]) => n(v) > 0)
      if (reasons.length) notes.push({ kind: 'info', text: t('set.hr.knowledgeWhy', { list: reasons.map(([code, v]) => `${reasonLabel(code)} ×${n(v)}`).join(' · ') }) })
      if (hr.listingError) notes.push({ kind: 'warn', text: t('set.hr.listingWarn') })
      if (status === 'cancelled') notes.push({ kind: 'info', text: t('set.hr.cancelHint') })
      const statusText = status === 'running'
        ? t('set.hr.status.running', { done, total })
        : t(`set.hr.status.${status}`)
      return h('section', { className: 'dml-set-card dml-hr', 'data-testid': 'dml-history-read', 'aria-label': t('set.hr.title') }, [
        h('div', { key: 'top', className: 'dml-hr-top' }, [
          h('div', { key: 'main' }, [
            h('h3', { key: 't', className: 'dml-hr-title' }, [
              h('i', { key: 'd', className: 'dml-hr-dot', 'data-status': status, 'aria-hidden': 'true' }),
              t('set.hr.title')
            ]),
            h('p', { key: 'd', className: 'dml-hr-desc' }, t('set.hr.desc'))
          ]),
          h('div', { key: 'act', className: 'dml-hr-actions' }, [
            hr.active
              ? h('button', { key: 'c', type: 'button', className: 'dml-btn', disabled: busy || !!hr.cancelRequested, onClick: onCancel }, hr.cancelRequested ? t('set.hr.cancelling') : t('set.hr.cancel'))
              : h('button', { key: 's', type: 'button', className: 'dml-btn primary', disabled: busy, onClick: onStart }, busy ? t('set.hr.busy') : (hasRun ? t('set.hr.restart') : t('set.hr.start')))
          ])
        ]),
        h('div', { key: 'st', className: 'dml-hr-status', role: 'status', 'aria-live': 'polite' }, [
          h('b', { key: 'b' }, statusText),
          hr.active || total > 0 ? h('span', { key: 'p', className: 'dml-hr-pct' }, `${pct}%`) : null
        ]),
        hr.active ? h('div', { key: 'track', className: 'dml-hr-track', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': pct }, [
          h('i', { style: { width: `${pct}%` } })
        ]) : null,
        (hasRun && processed > 0) ? h('div', { key: 'stats', className: 'dml-hr-grid', 'data-testid': 'dml-history-stats' }, [
          h('div', { key: 's', className: 'dml-hr-stat' }, [h('span', { key: 'k' }, t('set.hr.new')), h('b', { key: 'v' }, String(n(sm.sessionsRead)))]),
          h('div', { key: 'a', className: 'dml-hr-stat' }, [h('span', { key: 'k' }, t('set.hr.reused')), h('b', { key: 'v' }, String(n(sm.archivedOnly)))]),
          h('div', { key: 'c', className: 'dml-hr-stat' }, [h('span', { key: 'k' }, t('set.hr.caps')), h('b', { key: 'v' }, String(n(sm.capabilitiesCreated)))]),
          h('div', { key: 'k', className: 'dml-hr-stat' }, [h('span', { key: 'k' }, t('set.hr.kn')), h('b', { key: 'v' }, String(n(sm.knowledgeCreated)))])
        ]) : null,
        (hasRun && n(sm.knowledgeCreated) > 0) ? h('div', { key: 'ks', className: 'dml-hr-note', 'data-testid': 'dml-history-knowledge-split' }, t('set.hr.knSplit', { a: n(sm.knowledgeActive), d: n(sm.knowledgeDrafts) })) : null,
        notes.length ? h('ul', { key: 'notes', className: 'dml-hr-notes' }, notes.map((x, i) => h('li', { key: String(i), 'data-kind': x.kind }, x.text))) : null,
        h('p', { key: 'note', className: 'dml-hr-note' }, t('set.hr.note'))
      ])
    }

    /* v1.5.15：存量记忆重新提炼（LLM 精炼层）。运行态/进度由后端 /state 的 redistill 下发。 */
    function ReDistillCard({ t, redistill, busy, onStart, onCancel }) {
      const rd = redistill || {}
      const status = rd.active ? 'running' : (rd.status === 'running' ? 'interrupted' : (rd.status || 'idle'))
      const total = Number(rd.total) || 0
      const done = Number(rd.done) || 0
      const pct = total > 0 ? Math.min(100, Math.max(0, Math.round((done / total) * 100))) : (status === 'completed' || status === 'completed_with_errors' ? 100 : 0)
      const sm = rd.summary || {}
      const ep = sm.episodes || {}
      const sk = sm.skills || {}
      const n = (v) => Number(v) || 0
      const hasRun = status !== 'idle'
      const statusText = status === 'running' ? t('set.rd.status.running', { done, total }) : t(`set.rd.status.${status}`)
      return h('section', { className: 'dml-set-card dml-hr dml-rd', 'data-testid': 'dml-redistill', 'aria-label': t('set.rd.title') }, [
        h('div', { key: 'top', className: 'dml-hr-top' }, [
          h('div', { key: 'main' }, [
            h('h3', { key: 't', className: 'dml-hr-title' }, [
              h('i', { key: 'd', className: 'dml-hr-dot', 'data-status': status, 'aria-hidden': 'true' }),
              t('set.rd.title')
            ]),
            h('p', { key: 'd', className: 'dml-hr-desc' }, t('set.rd.desc'))
          ]),
          h('div', { key: 'act', className: 'dml-hr-actions' }, [
            rd.active
              ? h('button', { key: 'c', type: 'button', className: 'dml-btn', disabled: busy || !!rd.cancelRequested, onClick: onCancel }, rd.cancelRequested ? t('set.rd.cancelling') : t('set.rd.cancel'))
              : h('button', { key: 's', type: 'button', className: 'dml-btn primary', disabled: busy, onClick: onStart }, busy ? t('set.rd.busy') : (hasRun ? t('set.rd.restart') : t('set.rd.start')))
          ])
        ]),
        h('div', { key: 'st', className: 'dml-hr-status', role: 'status', 'aria-live': 'polite' }, [
          h('b', { key: 'b' }, statusText),
          rd.active || total > 0 ? h('span', { key: 'p', className: 'dml-hr-pct' }, `${pct}%`) : null
        ]),
        rd.active ? h('div', { key: 'track', className: 'dml-hr-track', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': pct }, [
          h('i', { style: { width: `${pct}%` } })
        ]) : null,
        hasRun ? h('ul', { key: 'notes', className: 'dml-hr-notes' }, [
          h('li', { key: 'ep' }, t('set.rd.episodes', { refined: n(ep.refined), cached: n(ep.cached), skipped: n(ep.skipped), failed: n(ep.failed) })),
          h('li', { key: 'sk' }, t('set.rd.skills', { refined: n(sk.refined), archived: n(sk.archived), cached: n(sk.cached), skipped: n(sk.skipped), failed: n(sk.failed) }))
        ]) : null,
        rd.backupDir ? h('p', { key: 'bk', className: 'dml-hr-note' }, t('set.rd.backup', { path: rd.backupDir })) : null,
        h('p', { key: 'note', className: 'dml-hr-note' }, t('set.rd.note'))
      ])
    }

    function OnboardingGuide({ t, mode, initialStep, busy, onClose, onFinish }) {
      const TOTAL = 4
      const [step, setStep] = useState(Number.isInteger(initialStep) ? Math.max(0, Math.min(TOTAL - 1, initialStep)) : 0)
      const [choice, setChoice] = useState(null)
      const primaryRef = useRef(null)
      useEffect(() => {
        const onKey = (e) => {
          if (e.key === 'Escape' && !busy) { e.preventDefault(); onClose() }
          if (e.key !== 'Tab') return
          const root = primaryRef.current && primaryRef.current.closest('.dml-onb')
          if (!root) return
          const nodes = Array.from(root.querySelectorAll('button:not([disabled])'))
          if (!nodes.length) return
          const first = nodes[0]
          const last = nodes[nodes.length - 1]
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [busy, onClose])
      useEffect(() => {
        try { if (step < 3 && primaryRef.current) primaryRef.current.focus() } catch { /* ignore */ }
      }, [step])
      // 提示点固定显示 01/02/03 编号（旧代码调用方传 true，icons[i-1] 取到 undefined → 22px 圆角空方块，像空勾选框）。
      const points = (prefix) => h('ul', { key: 'pts', className: 'dml-onb-points' }, [1, 2, 3].map((i) => h('li', { key: i }, [
        h('span', { key: 'i', className: 'dml-onb-ico', 'aria-hidden': 'true' }, `0${i}`),
        h('span', { key: 't' }, t(`${prefix}.p${i}`))
      ])))
      let body = null
      if (step === 0) {
        body = [
          h('p', { key: 'd', className: 'dml-onb-desc' }, t('onb.0.desc')),
          points('onb.0')
        ]
      } else if (step === 1) {
        body = [
          h('p', { key: 'd', className: 'dml-onb-desc' }, t('onb.1.desc')),
          h('div', { key: 'k', className: 'dml-onb-kinds' }, ['a', 'b', 'c'].map((k) => h('div', { key: k, className: 'dml-onb-kind' }, [
            h('b', { key: 't' }, t(`onb.1.${k}.tag`)),
            h('span', { key: 'd' }, t(`onb.1.${k}`))
          ]))),
          h('p', { key: 'n', className: 'dml-onb-footnote' }, t('onb.1.note'))
        ]
      } else if (step === 2) {
        body = [
          h('p', { key: 'd', className: 'dml-onb-desc' }, t('onb.2.desc')),
          points('onb.2')
        ]
      } else {
        const card = (k, icon) => h('button', {
          key: k, type: 'button', className: 'dml-onb-choice', 'aria-pressed': choice === k ? 'true' : 'false',
          disabled: busy, onClick: () => setChoice(k), 'data-choice': k
        }, [
          h('span', { key: 'h', className: 'dml-onb-choice-head' }, [
            h('b', { key: 't' }, t(`onb.3.${k}.t`)),
            h('i', { key: 'a', className: 'dml-onb-choice-arrow', 'aria-hidden': 'true' }, icon)
          ]),
          h('span', { key: 'd', className: 'dml-onb-choice-desc' }, t(`onb.3.${k}.d`))
        ])
        body = [
          h('p', { key: 'd', className: 'dml-onb-desc' }, t('onb.3.desc')),
          h('div', { key: 'ch', className: 'dml-onb-choices', role: 'group', 'aria-label': t('onb.3.title') }, [card('read', '↓'), card('skip', '→')]),
          h('p', { key: 'n', className: 'dml-onb-footnote' }, t('onb.3.note'))
        ]
      }
      const footButtons = []
      footButtons.push(h('button', { key: 'skip', type: 'button', className: 'dml-onb-link', disabled: busy, onClick: () => onFinish(null) }, step < 3 ? t('onb.skip') : null))
      if (step > 0) footButtons.push(h('button', { key: 'back', type: 'button', className: 'dml-btn', disabled: busy, onClick: () => { setStep(step - 1); if (step === 3) setChoice(null) } }, t('onb.back')))
      if (step < 3) {
        footButtons.push(h('button', { key: 'next', type: 'button', className: 'dml-btn primary', ref: primaryRef, onClick: () => setStep(step + 1) }, t('onb.next')))
      } else {
        footButtons.push(h('button', {
          key: 'finish', type: 'button', className: 'dml-btn primary', ref: primaryRef, disabled: busy || !choice,
          onClick: () => { if (choice) onFinish(choice) }
        }, busy ? t(choice === 'read' ? 'onb.reading' : 'onb.saving') : t(choice === 'read' ? 'onb.finishRead' : 'onb.finishSkip')))
      }
      // 最后一步的「跳过引导」不占位，避免与两个明确选项混淆
      const shownFoot = step === 3 ? footButtons.slice(1) : footButtons
      return h('div', { key: 'onb', className: 'dml-onb-backdrop', 'data-testid': 'dml-onboarding', 'data-mode': mode || 'replay', 'data-step': step }, [
        h('div', { key: 'dialog', className: 'dml-onb', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('onb.aria') }, [
          h('div', { key: 'hd', className: 'dml-onb-head' }, [
            h('span', { key: 'brand', className: 'dml-onb-brand' }, [h('i', { key: 'dot', 'aria-hidden': 'true' }), `MEMORY · ${t('onb.step', { i: step + 1, n: TOTAL })}`]),
            h('button', { key: 'x', type: 'button', className: 'dml-onb-x', 'aria-label': t('onb.close'), title: t('onb.close'), disabled: busy, onClick: onClose }, '×')
          ]),
          h('div', { key: 'body', className: 'dml-onb-body', 'aria-live': 'polite' }, [
            h('p', { key: 'k', className: 'dml-onb-kicker' }, mode === 'first' ? 'GETTING STARTED' : 'GUIDE REPLAY'),
            h('h2', { key: 't', className: 'dml-onb-title' }, t(`onb.${step}.title`)),
            body
          ]),
          h('div', { key: 'ft', className: 'dml-onb-foot' }, [
            h('div', { key: 'dots', className: 'dml-onb-dots', 'aria-hidden': 'true' }, Array.from({ length: TOTAL }, (_, i) => h('i', { key: i, 'data-on': i === step ? 'true' : 'false' }))),
            ...shownFoot
          ])
        ])
      ])
    }

    function SettingsView(props) {
      const { t, state, stale, rebuilding, onRebuildStale, onToggle, toggling, onMoveRoot, history, busy, onStartRead, onCancelRead, redistill, rdBusy, onStartRedistill, onCancelRedistill, onReplay, pkg, footer } = props
      const enabled = state?.enabled !== false
      const root = state?.root || ''
      const rootLabel = state?.rootSource && state.rootSource !== 'default' ? t('hud.root.custom') : t('hud.root.default')
      return h('div', { className: 'dml-settings', 'data-testid': 'dml-settings' }, [
        h('header', { key: 'head', className: 'dml-set-head' }, [
          h('div', { key: 'txt' }, [
            h('h2', { key: 't', className: 'dml-set-title' }, t('set.title')),
            h('p', { key: 's', className: 'dml-set-sub' }, t('set.sub')),
            h('div', { key: 'r', className: 'dml-set-root' }, [
              h('span', { key: 'k' }, `${t('set.root')} · ${rootLabel}`),
              h('code', { key: 'p', title: root }, root || '—'),
              h('button', { key: 'b', type: 'button', className: 'dml-btn', onClick: onMoveRoot }, t('set.root.move'))
            ])
          ]),
          h('button', {
            key: 'sw', type: 'button', className: 'dml-switch', 'data-on': enabled ? 'true' : 'false',
            'aria-pressed': enabled ? 'true' : 'false', 'aria-label': t('switch.aria'), title: t('switch.hint'),
            disabled: !!toggling, onClick: () => onToggle?.(!enabled)
          }, h('span', { key: 't' }, enabled ? t('switch.on') : t('switch.off')))
        ]),
        !enabled ? h('div', { key: 'pz', className: 'dml-paused', role: 'status' }, [
          h('b', { key: 'b' }, t('paused.title')), h('p', { key: 'p' }, t('paused.desc'))
        ]) : null,
        h(HistoryReadCard, { key: 'hr', t, history, busy, onStart: onStartRead, onCancel: onCancelRead }),
        h(ReDistillCard, { key: 'rd', t, redistill, busy: rdBusy, onStart: onStartRedistill, onCancel: onCancelRedistill }),
        h('section', { key: 'guide', className: 'dml-set-card dml-set-guide', 'data-testid': 'dml-guide-replay' }, [
          h('div', { key: 'txt' }, [
            h('h3', { key: 't', className: 'dml-hr-title' }, t('set.guide.title')),
            h('p', { key: 'd' }, t('set.guide.desc'))
          ]),
          h('button', { key: 'b', type: 'button', className: 'dml-btn', onClick: onReplay }, t('set.guide.replay'))
        ]),
        h(PackageSection, { key: 'pkg', t, ...pkg }),
        h(VaultSection, { key: 'vault', t, refreshKey: props.vaultRev }),
        stale.length ? h('div', { key: 'stale', className: 'dml-set-card dml-stale', role: 'status' }, [
          h('b', { key: 'b' }, t('stale.warn')),
          h('span', { key: 's', className: 'mono' }, stale.slice(0, 3).map((p) => String(p)).join('  ')),
          h('button', { key: 'rb', type: 'button', className: 'dml-btn', disabled: rebuilding, onClick: onRebuildStale }, t('indexes.stale'))
        ]) : null,
        // 维护诊断只留在设置页：打开记忆目录、重建索引/派生、自省开关与状态统计。
        footer ? h(FooterBar, { ...footer, state, rebuilding, t }) : null
      ])
    }

    function PanelIcon(props) {
      const size = Number(props && props.size) || 18
      const stroke = { stroke: 'currentColor', strokeWidth: 1.7, strokeLinejoin: 'round', strokeLinecap: 'round' }
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        'aria-hidden': 'true', focusable: 'false', 'data-testid': 'dml-panel-icon'
      }, [
        h('path', { key: 'a', d: 'M12 3.4 20.6 7.9 12 12.4 3.4 7.9 12 3.4Z', ...stroke }),
        h('path', { key: 'b', d: 'm3.4 12.2 8.6 4.5 8.6-4.5', ...stroke }),
        h('path', { key: 'c', d: 'm3.4 16.4 8.6 4.5 8.6-4.5', ...stroke })
      ])
    }

    // variant：'settings'（设置页内的卡片，默认）| 'page'（侧栏整页面板）
    function MemoryPanel({ t, locale, variant }) {
      const [phase, setPhase] = useState('loading')
      const [state, setState] = useState(null)
      const [error, setError] = useState(null)
      const [query, setQuery] = useState('')
      const [seg, setSeg] = useState('all')
      const [hits, setHits] = useState([])
      const [searching, setSearching] = useState(false)
      const [activeId, setActiveId] = useState(null)
      const [drawer, setDrawer] = useState(null)
      const [rebuilding, setRebuilding] = useState(false)
      const [toggling, setToggling] = useState(false)
      const [intro, setIntro] = useState(null)
      const [stale, setStale] = useState([])
      const [moveOpen, setMoveOpen] = useState(false)
      const [notice, setNotice] = useState(null)
      const [pkgPath, setPkgPath] = useState('')
      const [pkgPreview, setPkgPreview] = useState(null)
      const [pkgResult, setPkgResult] = useState(null)
      const [pkgBusy, setPkgBusy] = useState(false)
      const [pkgVaultPass, setPkgVaultPass] = useState('')
      const [pkgAskVaultPass, setPkgAskVaultPass] = useState(false)
      const [vaultRev, setVaultRev] = useState(0)
      // t35：三 tab + 高级折叠（localStorage 记忆态，损坏时安全回落到收起）
      // v3.16：默认落在缸中之脑（全览）；tab 不做持久化 —— 持久化会让「打开即全览」失效。
      //        （v3.16 之前默认是统计页；现在统计排第二，打开即看结论。）
    const [tab, setTab] = useState('brain')
      const [vgOpen, setVgOpen] = useState(false)
      const [advOpen, setAdvOpen] = useState(() => {
        try { return window.localStorage.getItem('dml.advanced') === '1' } catch { return false }
      })
      const [caps, setCaps] = useState([])
      const [capsLoading, setCapsLoading] = useState(false)
      const [knItems, setKnItems] = useState([])
      const [knLoading, setKnLoading] = useState(false)
      const [knDomain, setKnDomain] = useState('')
      const [knMode, setKnMode] = useState('high')
      const [knBusy, setKnBusy] = useState(false)
      const [browseTick, setBrowseTick] = useState(0)
      // v3.3 统计 tab
      const [stats, setStats] = useState(null)
      const [statsLoading, setStatsLoading] = useState(false)
      const [statsError, setStatsError] = useState(null)
      const [gateClearing, setGateClearing] = useState(false)
      // v3.4（需求③）：使用者习惯的行（计数走 /state /stats 的 habits 字段）
      const [habitRows, setHabitRows] = useState([])
      const [habitsLoading, setHabitsLoading] = useState(false)
      // t8：概览分页元信息（后端单页硬夹 50，前端按 offset 续拉；绝不静默丢条）
      const [browseMeta, setBrowseMeta] = useState(null)
      // t8：「上次注入了什么」抽屉 —— 追加在既有 useState 之后（不改前面 useState 的调用序号）
      const [recall, setRecall] = useState(null)
      // 使用引导（首次自动弹出 / 设置重播）· 历史会话读取（服务端持久状态由 /state 下发）
      const [onboard, setOnboard] = useState(null)
      const [onboardBusy, setOnboardBusy] = useState(false)
      const [readBusy, setReadBusy] = useState(false)
      const [rdBusy, setRdBusy] = useState(false)
      const [forgottenItems, setForgottenItems] = useState([])
      const [forgottenLoading, setForgottenLoading] = useState(false)
      const [restoreBusyId, setRestoreBusyId] = useState('')
      const onboardInitRef = useRef(false)
      const historyWasActiveRef = useRef(false)
      const redistillWasActiveRef = useRef(false)
      const debounceRef = useRef(null)
      const reqRef = useRef(0)
      // v3.4：最近一次 /stats 成功落地的时刻（快通道去重用，不进渲染）
      const statsAtRef = useRef(0)
      // t27（F9b）：遗忘视图 —— 数据只来后端 forgettingView（/state 顶层，t30 已接线；/stats 同形）。
      // 纯派生不放 useState（不动既有 hook 顺序）。
      const forgetting = forgettingOf(state, stats)
      const forgetById = new Map(((forgetting && forgetting.items) || []).map((r) => [String(r.id), r]))
      const forgetLabel = (row) => {
        const pool = row && row.kind === 'cap' ? caps : knItems
        const found = (pool || []).find((x) => String(x.id) === String(row && row.id))
        return (found && (found.name || found.title)) || null
      }
      // /state ?? root ???????buildState????????????
      const forgetRootPath = (state && (typeof state.root === 'string' ? state.root : (state.root && state.root.path))) || '<root>'

      const loadState = useCallback(async () => {
        try {
          const s = await api('/state')
          setState(s)
          setKnMode(s.autoExtract?.mode === 'draft' ? 'draft' : 'high')
          setPhase(s.counts && (s.counts.episodes > 0 || s.counts.preferences > 0) ? 'ready' : 'empty')
          setError(null)
          return s
        } catch (err) {
          setError({ code: err.code || 'E_INTERNAL', message: err.message })
          setPhase('error')
          return null
        }
      }, [])

      useEffect(() => { loadState() }, [loadState])

      // v3.3：面板常驻刷新 —— 「命中/已跳过」以前只在挂载时拉一次，用户每次调用后看不到变化。
      // 可见时轮询 + 切回前台立刻刷；隐藏时停手（不烧后台请求）。
      const loadStats = useCallback(async (silent) => {
        if (!silent) setStatsLoading(true)
        try {
          const s = await api('/stats')
          setStats(s)
          setStatsError(null)
          statsAtRef.current = Date.now()
          return s
        } catch (err) {
          setStatsError(err.code || 'E_INTERNAL')
          return null
        } finally {
          setStatsLoading(false)
        }
      }, [])

      // 首次使用：第一次打开记忆面板时自动弹出一次（设置或侧栏均可进入）。状态由后端持久化，重播不重置任何记忆。
      useEffect(() => {
        const ob = state?.onboarding
        if (!ob || onboardInitRef.current) return
        onboardInitRef.current = true
        if (ob.seen === false) setOnboard({ mode: 'first', step: 0 })
      }, [state])

      // 历史读取运行中走快轮询；结束的那一拍刷新统计与浏览列表（新增能力/知识立即看得到）。
      const historyActive = state?.historyRead?.active === true
      useEffect(() => {
        if (historyActive) {
          historyWasActiveRef.current = true
          const id = setInterval(() => { loadState() }, 600)
          return () => clearInterval(id)
        }
        if (historyWasActiveRef.current) {
          historyWasActiveRef.current = false
          setBrowseTick((v) => v + 1)
          loadStats(true)
        }
        return undefined
      }, [historyActive, loadState, loadStats])

      // v1.5.15：重新提炼运行中同样快轮询；结束的那一拍刷新统计与浏览列表。
      const redistillActive = state?.redistill?.active === true
      useEffect(() => {
        if (redistillActive) {
          redistillWasActiveRef.current = true
          const id = setInterval(() => { loadState() }, 800)
          return () => clearInterval(id)
        }
        if (redistillWasActiveRef.current) {
          redistillWasActiveRef.current = false
          setBrowseTick((v) => v + 1)
          loadStats(true)
        }
        return undefined
      }, [redistillActive, loadState, loadStats])

      // v3.4（需求①）：切页即刷 —— 统计不再"只在统计 tab 才拉"。
      // 只在 tab/抽屉/浏览 tick 变化时触发；stats 变化不重跑（否则每轮拉取又触发一轮）。
      useEffect(() => {
        loadStats(stats ? true : false)
        return undefined
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [tab, vgOpen, browseTick])

      // v3.4（需求①）：统计页可见时走 STATS_TICK_MS 快通道 —— 复用落盘后数字 ≤3s 自己变；
      // 刚被 8s 主轮询/切页刷过（<STATS_FRESH_MS）就跳过这次，不重复请求。
      const statsActive = tab === 'stats' || vgOpen
      useEffect(() => {
        if (!statsActive) return undefined
        const tick = () => {
          try { if (document.visibilityState === 'hidden') return } catch { /* 非浏览器环境 */ }
          if (Date.now() - statsAtRef.current < STATS_FRESH_MS) return
          loadStats(true)
        }
        const id = setInterval(tick, STATS_TICK_MS)
        return () => { clearInterval(id) }
      }, [statsActive, loadStats])

      // v3.4（需求③）：习惯行随统计页一起拉（20 条够用，按最近更新排）。
      // 后端还不认 kind=habit 时（E_BAD_REQUEST/空表）降级成空列表 —— 只让习惯区显示空态，不影响统计页其余部分。
      const loadHabits = useCallback(async () => {
        setHabitsLoading(true)
        try {
          const r = await api('/list?kind=habit&sort=recent&limit=20')
          setHabitRows(Array.isArray(r.rows) ? r.rows : [])
        } catch {
          setHabitRows([])
        } finally {
          setHabitsLoading(false)
        }
      }, [])

      useEffect(() => {
        if (!statsActive) return undefined
        loadHabits()
        return undefined
      }, [statsActive, browseTick, loadHabits])

      useEffect(() => {
        const tick = () => {
          try { if (document.visibilityState === 'hidden') return } catch { /* 非浏览器环境 */ }
          loadState()
          // v3.4：不再被 tab 门控 —— 停在概览/技能/知识时节省数字也要跟着涨。
          loadStats(true)
        }
        const onBack = () => tick()
        const id = setInterval(tick, 8000)
        window.addEventListener('focus', onBack)
        document.addEventListener('visibilitychange', onBack)
        return () => {
          clearInterval(id)
          window.removeEventListener('focus', onBack)
          document.removeEventListener('visibilitychange', onBack)
        }
      }, [loadState, loadStats])

      const toggleAdv = () => {
        setAdvOpen((v) => {
          const next = !v
          try { window.localStorage.setItem('dml.advanced', next ? '1' : '0') } catch { /* ignore */ }
          return next
        })
      }

      // t35：技能/知识 tab 的浏览数据（与搜索解耦；重建后 browseTick+1 刷新）
      useEffect(() => {
        if (tab !== 'skills') return undefined
        let alive = true
        setCapsLoading(true)
        api('/capabilities').then((r) => { if (alive) setCaps(Array.isArray(r.entries) ? r.entries : []) })
          .catch((err) => { if (alive) setCaps([]) })
          .finally(() => { if (alive) setCapsLoading(false) })
        return () => { alive = false }
      }, [tab, browseTick])

      useEffect(() => {
        if (tab !== 'knowledge') return undefined
        let alive = true
        setKnLoading(true)
        api('/knowledge').then((r) => { if (alive) setKnItems(Array.isArray(r.entries) ? r.entries : []) })
          .catch(() => { if (alive) setKnItems([]) })
          .finally(() => { if (alive) setKnLoading(false) })
        return () => { alive = false }
      }, [tab, browseTick])

      // 「已遗忘」恢复页：只在打开该 tab 或记忆变更（browseTick）时拉取，不参与 8s 轮询。
      useEffect(() => {
        if (tab !== 'forgotten') return undefined
        let alive = true
        setForgottenLoading(true)
        api('/forgotten').then((r) => { if (alive) setForgottenItems(Array.isArray(r.items) ? r.items : []) })
          .catch(() => { if (alive) setForgottenItems([]) })
          .finally(() => { if (alive) setForgottenLoading(false) })
        return () => { alive = false }
      }, [tab, browseTick])

      const knDomains = (() => {
        const map = new Map()
        for (const k of knItems.filter((x) => x.status === 'active' || x.status === 'frozen')) {
          const d = k.domain || 'unclassified'
          map.set(d, (map.get(d) || 0) + 1)
        }
        return [...map.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name))
      })()

      // v2 §9：自省开关（读宿主当前状态；切换后立即生效，无需重启）
      useEffect(() => {
        let alive = true
        api('/introspection').then((r) => { if (alive) setIntro({ enabled: !!r.enabled }) }).catch(() => {})
        return () => { alive = false }
      }, [])

      const toggleIntro = async (next) => {
        try {
          const r = await api('/introspection', { method: 'POST', body: { enabled: !!next } })
          setIntro({ enabled: !!r.enabled })
        } catch (err) {
          setError({ code: err.code || 'E_INTERNAL', message: err.message })
        }
      }
      // v3.1 t40：自动知识模式（high|draft）与草稿确认/拒绝
      const applyKnMode = async (next) => {
        if (knBusy || next === knMode) return
        setKnBusy(true)
        try {
          await api('/config', { method: 'POST', body: { knowledge: { autoActivate: next } } })
          setKnMode(next)
          setNotice({ kind: 'ok', text: next === 'draft' ? t('kn.mode.hint.draft') : t('kn.mode.hint.high') })
          await loadState()
        } catch (err) {
          setError({ code: err.code || 'E_INTERNAL', message: err.message })
        } finally {
          setKnBusy(false)
        }
      }
      const knAct = async (id, action) => {
        if (knBusy) return false
        setKnBusy(true)
        try {
          const r = await api('/knowledge', { method: 'POST', body: { id, action } })
          if (!r || r.ok === false) throw Object.assign(new Error(r?.message || 'knowledge action failed'), { code: r?.code || 'E_INTERNAL' })
          setBrowseTick((n) => n + 1)
          await loadState()
          return r
        } catch (err) {
          setError({ code: err.code || 'E_INTERNAL', message: err.message })
          setNotice({ kind: 'err', text: `${t('toast.failed')}${err.code || 'E_INTERNAL'}${err.message ? ` · ${err.message}` : ''}` })
          return false
        } finally {
          setKnBusy(false)
        }
      }

      // 检索范围跟着当前 tab 走：技能页只搜能力、知识页只搜知识，概览页按段过滤。
      const searchKind = tab === 'brain' ? 'all' : tab === 'skills' ? 'cap' : tab === 'knowledge' ? 'kn' : (seg === 'recent' ? 'all' : seg)

      useEffect(() => {
        if (phase !== 'ready' && phase !== 'empty') return undefined
        if (debounceRef.current) clearTimeout(debounceRef.current)
        const q = query.trim()
        if (q.length < 2) { setSearching(false); return undefined }
        setSearching(true)
        const my = ++reqRef.current
        debounceRef.current = setTimeout(async () => {
          try {
            const r = await api(`/search?q=${encodeURIComponent(q)}&kind=${searchKind}&limit=20`)
            if (my !== reqRef.current) return
            setHits(r.hits || [])
            setStale(Array.isArray(r.introspection?.staleRoots) ? r.introspection.staleRoots : [])
            setError(null)
          } catch (err) {
            if (my !== reqRef.current) return
            setError({ code: err.code || 'E_INTERNAL', message: err.message })
          } finally {
            if (my === reqRef.current) setSearching(false)
          }
        }, 250)
        return () => { if (debounceRef.current) clearTimeout(debounceRef.current) }
      }, [query, searchKind, phase])

      // 空查询时的浏览列表：段决定看哪一类（全部=按类型分组，最近=按时间倒序）。
      const browseKind = seg === 'pref' || seg === 'ep' || seg === 'cap' || seg === 'kn' ? seg : 'all'
      const browseSort = seg === 'recent' ? 'recent' : 'grouped'
      // t8：单页 50（后端 buildList 把 limit 硬夹在 50），按 hasMore 续拉 —— 旧实现请求 limit=60
      // 被静默夹成 50 且丢掉 total/hasMore，库里有 54 条时界面少 4 条还毫无提示。
      const BROWSE_PAGE = 50
      useEffect(() => {
        if (phase !== 'ready' && phase !== 'empty') return undefined
        // 技能/知识页有自己的列表：无查询词时把浏览行清掉，否则会在它们自己的列表下面重复一遍
        if (tab !== 'overview') { if (query.trim().length < 2) setHits([]); return undefined }
        if (query.trim().length >= 2) return undefined
        const my = ++reqRef.current
        let alive = true
        api(`/list?kind=${browseKind}&sort=${browseSort}&limit=${BROWSE_PAGE}&offset=0`).then((r) => {
          if (!alive || my !== reqRef.current) return
          const rows = Array.isArray(r.rows) ? r.rows : []
          setHits(rows)
          // total 来自后端（不是本页条数），hasMore 决定要不要「加载更多」
          setBrowseMeta({ total: Number(r.total) || rows.length, hasMore: r.hasMore === true, loading: false })
        }).catch((err) => {
          if (!alive || my !== reqRef.current) return
          setHits([])
          setBrowseMeta(null)
          setError({ code: err?.code || 'E_INTERNAL', message: err?.message || 'list failed' })
        })
        return () => { alive = false }
      }, [phase, tab, query, browseKind, browseSort, browseTick])

      // t8：加载更多 —— 按已显示条数做 offset 续拉并追加（不是替换），直到 hasMore=false
      const loadMoreHits = async () => {
        if (!browseMeta?.hasMore || browseMeta.loading) return
        const my = ++reqRef.current
        setBrowseMeta((m) => (m ? { ...m, loading: true } : m))
        try {
          const r = await api(`/list?kind=${browseKind}&sort=${browseSort}&limit=${BROWSE_PAGE}&offset=${hits.length}`)
          if (my !== reqRef.current) return
          const got = Array.isArray(r.rows) ? r.rows : []
          const shown = hits.length + got.length
          setHits((cur) => cur.concat(got))
          setBrowseMeta({ total: Number(r.total) || shown, hasMore: r.hasMore === true, loading: false })
        } catch (err) {
          setBrowseMeta((m) => (m ? { ...m, loading: false } : m))
          setError({ code: err?.code || 'E_INTERNAL', message: err?.message || 'list failed' })
        }
      }

      // t8：「命中 N」→「上次注入了什么」抽屉：/state 只给 id（无 score/breakdown），逐条 /read 补标题与类型
      const openRecallHits = async () => {
        const last = state?.lastRecall
        const ids = Array.isArray(last?.hits) ? last.hits.map((x) => (typeof x === 'string' ? x : x?.id)).filter(Boolean) : []
        if (!ids.length) { setRecall({ ids: [] }); return }
        // v3.11 F4：/state.lastRecall.why 已带每条的 score + breakdown（inject.js:200 落盘），
        // 抽屉里直接读，不再只有 id。
        const whyById = new Map((Array.isArray(last?.why) ? last.why : [])
          .filter((w) => w && w.id)
          .map((w) => [String(w.id), w]))
        setRecall({ ids, items: [], loading: true, at: last?.at || null, chars: last?.chars || 0 })
        const rows = await Promise.all(ids.map((id) => api(`/read?id=${encodeURIComponent(id)}`)
          .then((d) => (d && d.ok === false ? null : {
            id, kind: d?.kind || 'ep', title: d?.title || id, triggers: Array.isArray(d?.meta?.triggers) ? d.meta.triggers : [],
            version: d?.meta?.version, weightSummary: d?.meta?.weightSummary, openReviews: d?.meta?.openReviews,
            score: whyById.get(String(id))?.score, why: whyById.get(String(id))?.breakdown || null
          }))
          .catch(() => null)))
        const items = rows.filter(Boolean)
        // 逐条 /read 期间用户可能已关掉抽屉：只更新「还在 loading 的这一份」，不要把抽屉重新弹回来
        setRecall((cur) => (cur && cur.loading ? { ids, items, loading: false, at: last?.at || null, chars: last?.chars || 0, missing: ids.length - items.length } : cur))
      }

      const openDrawer = async (hit) => {
        if (drawer && drawer.hit.id === hit.id) { setDrawer(null); setActiveId(null); return }
        setActiveId(hit.id)
        setDrawer({ hit, detail: null, loading: true })
        try {
          const d = await api(`/read?id=${encodeURIComponent(hit.id)}`)
          setDrawer((cur) => (cur && cur.hit.id === hit.id ? { hit, detail: d, loading: false } : cur))
        } catch (err) {
          setDrawer((cur) => (cur && cur.hit.id === hit.id ? { hit, detail: null, loading: false, error: err.code || 'E_INTERNAL' } : cur))
        }
      }

      // 手动遗忘（详情内已二次确认）：成功即收起抽屉、移出当前列表并刷新计数/统计；失败抛给抽屉就地显示。
      const forgetItem = async (hit) => {
        const r = await api('/forget', { method: 'POST', body: { action: 'forget', id: hit.id, confirm: true } })
        setNotice({ kind: 'ok', text: t('forget.done', { title: r?.title || hit.title || hit.id }) })
        setDrawer(null)
        setActiveId(null)
        setHits((cur) => cur.filter((x) => x.id !== hit.id))
        await loadState()
        await loadStats(true)
        setBrowseTick((n) => n + 1)
        return true
      }

      const restoreForgottenItem = async (item) => {
        if (restoreBusyId) return
        setRestoreBusyId(item.id)
        try {
          const r = await api('/forget', { method: 'POST', body: { action: 'restore', id: item.id } })
          setNotice({ kind: 'ok', text: t('forgotten.restored', { title: r?.title || item.title || item.id }) })
          await loadState()
          await loadStats(true)
          setBrowseTick((n) => n + 1)
        } catch (err) {
          setNotice({ kind: 'err', text: `${t('forgotten.restoreFailed')}${err?.message || err?.code || ''}` })
        } finally {
          setRestoreBusyId('')
        }
      }

      const doRebuild = async (hard) => {
        setRebuilding(true)
        try {
          await api('/rebuild', { method: 'POST', body: { hard, confirm: true } })
          setHits([])
          setDrawer(null)
          setActiveId(null)
          await loadState()
          setBrowseTick((v) => v + 1)
        } catch (err) {
          setError({ code: err.code || 'E_INTERNAL', message: err.message })
        } finally {
          setRebuilding(false)
        }
      }

      // t30：失败必须可见（不再静默）；成功也回显实际打开的路径
      const reveal = async (target, id) => {
        try {
          const r = await api('/reveal', { method: 'POST', body: { target, id } })
          setNotice({ kind: 'ok', text: `${t('toast.opened')}${r?.path || ''}` })
          return r
        } catch (err) {
          setNotice({ kind: 'err', text: `${t('toast.failed')}${err.code || 'E_INTERNAL'}${err.message ? ` · ${err.message}` : ''}` })
          return null
        }
      }

      // t30：更换位置改为面板内向导（Electron 无浏览器 prompt 弹窗，旧入口点了没反应）
      const openMove = () => { setNotice(null); setMoveOpen(true) }

      // v3.3：删除「跳过」审计记录（UI 两步确认；服务端还要 action 兜底）
      const clearGate = async () => {
        if (gateClearing) return
        setGateClearing(true)
        try {
          const r = await api('/value-gate', { method: 'POST', body: { action: 'clear-skipped' } })
          const n = Number(r?.removed) || 0
          setNotice({ kind: 'ok', text: t('st.gateCleared').replace('{n}', String(n)) })
          await loadState()
          await loadStats(true)
        } catch (err) {
          setNotice({ kind: 'err', text: `${t('toast.failed')}${err.code || 'E_INTERNAL'}${err.message ? ` · ${err.message}` : ''}` })
        } finally {
          setGateClearing(false)
        }
      }
      const closeMove = () => setMoveOpen(false)
      const onMigrated = async (to) => {
        setNotice({ kind: 'ok', text: `${t('root.panel.done')}${to}` })
        await loadState()
      }

      useEffect(() => {
        if (!notice) return undefined
        const timer = setTimeout(() => setNotice(null), 6000)
        return () => clearTimeout(timer)
      }, [notice])

      // t14：设置页主开关 —— 写 config.json 后整页刷新 state（enabled 立即反映，无需重启）
      const toggleEnabled = async (next) => {
        setToggling(true)
        try {
          await api('/config', { method: 'POST', body: { enabled: next } })
          await loadState()
        } catch (err) {
          setError({ code: err.code || 'E_INTERNAL', message: err.message })
        } finally {
          setToggling(false)
        }
      }

      /* ---- 使用引导（持久 seen）· 历史会话读取（后台任务，可停止，可再次主动启动） ---- */
      function toastError(err) {
        const code = err?.code || 'E_INTERNAL'
        const msg = code === 'E_NO_SESSION_QUERY' ? t('err.E_NO_SESSION_QUERY') : err?.message
        setNotice({ kind: 'err', text: `${t('toast.failed')}${code}${msg ? ` · ${msg}` : ''}` })
      }
      async function startHistoryRead(source = 'settings') {
        if (readBusy) return false
        setReadBusy(true)
        try {
          const r = await api('/history/read', { method: 'POST', body: { action: 'start', source } })
          setState((s) => (s ? { ...s, historyRead: r.historyRead || s.historyRead } : s))
          setNotice({ kind: 'ok', text: t('set.hr.started') })
          await loadState()
          return true
        } catch (err) {
          toastError(err)
          await loadState()
          return false
        } finally {
          setReadBusy(false)
        }
      }
      async function cancelHistoryRead() {
        if (readBusy) return
        setReadBusy(true)
        try {
          const r = await api('/history/read', { method: 'POST', body: { action: 'cancel' } })
          setState((s) => (s ? { ...s, historyRead: r.historyRead || s.historyRead } : s))
        } catch (err) {
          toastError(err)
        } finally {
          setReadBusy(false)
        }
      }
      /* ---- v1.5.15：存量记忆重新提炼（LLM 精炼层，后台任务，可停止） ---- */
      async function startRedistill() {
        if (rdBusy) return false
        setRdBusy(true)
        try {
          const r = await api('/distill', { method: 'POST', body: { action: 'start' } })
          setState((s) => (s ? { ...s, redistill: r.redistill || s.redistill } : s))
          setNotice({ kind: 'ok', text: t('set.rd.started') })
          await loadState()
          return true
        } catch (err) {
          toastError(err)
          await loadState()
          return false
        } finally {
          setRdBusy(false)
        }
      }
      async function cancelRedistill() {
        if (rdBusy) return
        setRdBusy(true)
        try {
          const r = await api('/distill', { method: 'POST', body: { action: 'cancel' } })
          setState((s) => (s ? { ...s, redistill: r.redistill || s.redistill } : s))
        } catch (err) {
          toastError(err)
        } finally {
          setRdBusy(false)
        }
      }
      async function finishOnboarding(choice) {
        if (onboardBusy || !onboard) return
        setOnboardBusy(true)
        const mode = onboard.mode
        try {
          if (mode === 'first') {
            try {
              const r = await api('/onboarding', { method: 'POST', body: { seen: true, choice } })
              setState((s) => (s ? { ...s, onboarding: r.onboarding || { ...(s.onboarding || {}), seen: true, choice } } : s))
            } catch (err) {
              toastError(err)
              return
            }
          }
          setOnboard(null)
          if (choice === 'read') await startHistoryRead(mode === 'first' ? 'onboarding' : 'settings')
        } finally {
          setOnboardBusy(false)
        }
      }
      async function closeOnboarding() {
        if (onboardBusy) return
        if (onboard?.mode === 'first') await finishOnboarding(null)
        else setOnboard(null)
      }

      /* ---- v3 t32：记忆包导出/导入（端点见 13-memory-package-spec §8） ---- */
      const pkgFail = (err) => setPkgResult({ kind: 'err', text: `[ERR] ${err?.code || 'E_INTERNAL'}${err?.message ? ` · ${err.message}` : ''}` })
      const doExport = async () => {
        setPkgBusy(true); setPkgResult(null); setPkgPreview(null)
        try {
          const r = await api('/export', { method: 'POST', body: {} })
          // v7.5：告诉用户包里有没有保险箱、以及没设恢复口令时它在新电脑能不能解开
          const v = r.vault || {}
          let extra = ''
          if (v.included) {
            extra = v.error ? ` · ${t('pkg.export.vaultBad')}` : v.hasPassphrase ? ` · ${t('pkg.export.vaultOn')}` : ` · ${t('pkg.export.vaultOff')}`
          }
          const convN = Number(r.counts?.conversations || 0)
          if (convN > 0) extra += ` · ${t('pkg.conv.export').replace('{n}', String(convN))}`
          setPkgResult({ kind: 'ok', text: `${t('pkg.export')} → ${r.path || ''}${extra}` })
          await loadState()
        } catch (err) { pkgFail(err) } finally { setPkgBusy(false) }
      }
      const doPreview = async () => {
        setPkgBusy(true); setPkgResult(null); setPkgPreview(null); setPkgAskVaultPass(false); setPkgVaultPass('')
        try {
          const r = await api('/import', { method: 'POST', body: { path: pkgPath.trim(), dryRun: true } })
          setPkgPreview(r.preview || {})
        } catch (err) { pkgFail(err) } finally { setPkgBusy(false) }
      }
      const doImport = async () => {
        setPkgBusy(true); setPkgResult(null)
        try {
          // v7.5：包内带保险箱时，恢复口令和导入走同一个请求；口令只在内存里过一遍
          const body = { path: pkgPath.trim() }
          if (pkgVaultPass) body.vaultPassphrase = pkgVaultPass
          const r = await api('/import', { method: 'POST', body })
          const c = r.counts || {}
          const v = r.vault || {}
          let vtext = ''
          if (v.included) {
            if (v.action === 'adopted') vtext = ` · ${t('pkg.vault.adopted').replace('{n}', String(v.itemCount ?? '?'))}`
            else if (v.action === 'keep-local') vtext = ` · ${t('pkg.vault.keptShort')}`
            else if (v.action === 'skip-no-passphrase') vtext = ` · ${t('pkg.vault.skippedShort')}`
          }
          const cv = r.conversations || null
          let ctext = ''
          if (cv && cv.available) {
            ctext = ` · ${t('pkg.conv.restored').replace('{n}', String(cv.added || 0))}`
            if ((cv.keptLocal || 0) > 0) ctext += ` · ${t('pkg.conv.kept').replace('{n}', String(cv.keptLocal))}`
          }
          setPkgResult({
            kind: 'ok',
            text: `${t('pkg.import')} · ${t('pkg.added')} ${c.added || 0} · ${t('pkg.skipped')} ${c.skipped || 0} · ${t('pkg.conflicts')} ${c.conflicts || 0}${ctext}${vtext}${r.backupPath ? ` · backup ${r.backupPath}` : ''}`
          })
          setPkgPreview(null)
          setPkgVaultPass('')
          setPkgAskVaultPass(false)
          if (v.included) setVaultRev((x) => x + 1)
          await loadState()
        } catch (err) {
          if (err?.code === 'E_VAULT_PASSPHRASE_REQUIRED') setPkgAskVaultPass(true)
          pkgFail(err)
        } finally {
          setPkgVaultPass('')
          setPkgBusy(false)
        }
      }

      const showList = phase === 'ready' || (phase === 'empty' && hits.length > 0)
      const body = []
      if (phase === 'loading') {
        body.push(h('div', { key: 'l', className: 'dml-list' }, [0, 1, 2].map((i) => h('div', { key: i, className: 'dml-skeleton-row' }, [h('i', { key: 'a' }), h('i', { key: 'b' })]))))
      } else if (phase === 'error') {
        body.push(h(ErrorState, { key: 'e', code: error?.code, message: error?.message, t, onRetry: loadState }))
      } else if (showList) {
        const list = hits.length
          ? hits.map((hit) => h(MemoryRow, { key: hit.id, hit, active: activeId === hit.id, query, t, onSelect: openDrawer }))
          : query.trim().length >= 2
            ? (searching ? [] : [h('div', { key: 'none', className: 'dml-state' }, [h('p', { key: 'p', className: 'dml-mono-line' }, 'NO MATCH')])])
            : (tab === 'overview' ? [h('div', { key: 'none', className: 'dml-state' }, [h('p', { key: 'p', className: 'dml-mono-line' }, t('browse.empty'))])] : [])
        body.push(h('div', { key: 'l', className: 'dml-list' }, [
          ...list,
          searching ? h('div', { key: 'sk', className: 'dml-skeleton', style: { margin: '8px 10px' } }) : null,
          rebuilding ? h('div', { key: 'rb', className: 'dml-bar', style: { margin: '8px 10px' } }) : null
        ]))
      } else {
        body.push(h(EmptyState, { key: 'e', t }))
      }

      // t8：概览页脚 —— 「显示 N / 共 M」+ 加载更多；只在浏览态（无搜索词）出现，
      // 保证「库里有、界面没有」这种情况必有一条可见提示兜底
      const browseFoot = tab === 'overview' && query.trim().length < 2
        ? h(BrowseFoot, { key: 'bf', meta: browseMeta, shown: hits.length, t, onMore: loadMoreHits })
        : null

      const page = variant === 'page'
      return h('div', { className: page ? 'dsh-memory-spark-root dml-page' : 'dsh-memory-spark-root', 'data-variant': page ? 'page' : 'settings' }, [
        h('div', { key: 'scan', className: 'dml-fx-scanlines', 'aria-hidden': 'true' }),
        h('div', { key: 'grid', className: 'dml-fx-grid', 'aria-hidden': 'true' }),
        h('div', { key: 'c', className: 'dml-content' }, [
          page ? h(HudHeader, {
            key: 'h', counts: state?.counts || { episodes: 0, preferences: 0, triggers: 0 },
            lastRecall: state?.lastRecall, evidence: state?.evidence,
            onOpenHits: openRecallHits,
            t, browseOnly: true
          }) : null,
          page && state?.enabled === false
            ? h('div', { key: 'pz', className: 'dml-paused', role: 'status' }, [
              h('b', { key: 'b' }, t('paused.title')),
              h('p', { key: 'p' }, t('paused.desc'))
            ])
            : null,
          !page && moveOpen ? h(MoveRootPanel, { key: 'mv', root: state?.root || '', t, onClose: closeMove, onDone: onMigrated }) : null,
          notice
            ? h('div', { key: 'nt', className: 'dml-toast', 'data-kind': notice.kind, role: notice.kind === 'err' ? 'alert' : 'status' }, [
              h('span', { key: 't' }, notice.text),
              h('button', { key: 'x', type: 'button', className: 'dml-toast-x', 'aria-label': 'dismiss', onClick: () => setNotice(null) }, '×')
            ])
            : null,
          page ? h(TabBar, { key: 'tb', tab, onTab: (next) => { setTab(next); setDrawer(null); setActiveId(null) }, t }) : null,
          page && tab !== 'forgotten' ? h(SearchBar, { key: 's', value: query, seg, onInput: setQuery, onSeg: setSeg, t, showSeg: tab === 'overview' }) : null,
          page && (tab === 'brain' || (!searching && query.trim().length < 2))
            ? (tab === 'skills'
                ? h(SkillsView, { key: 'skv', items: caps, loading: capsLoading, onSelect: openDrawer, t })
                       : tab === 'knowledge'
                         ? h(KnowledgeView, {
                           key: 'knv', items: knItems, domains: knDomains, domain: knDomain, onDomain: setKnDomain,
                           activeId, onSelect: openDrawer, loading: knLoading, t,
                           mode: knMode, onMode: applyKnMode, busy: knBusy,
                           onConfirm: (id) => knAct(id, 'confirm'), onReject: (id) => knAct(id, 'reject')
                         })
                         : tab === 'brain'
                           ? h(BrainView, { key: 'brv', t, query, hits, searching })
                           : tab === 'stats' ? h(StatsView, {
                    key: 'stv', stats, loading: statsLoading, error: statsError, t,
                    onRetry: () => loadStats(false),
                    onOpenGate: () => setVgOpen(true),
                    onClearGate: clearGate,
                    clearing: gateClearing,
                    forgetting,
                    forgetRoot: forgetRootPath,
                    labelOf: forgetLabel,
                    habits: stats?.habits || state?.habits || null,
                    habitRows,
                    habitsLoading
                  }) : null)
            : null,
          !page ? h(SettingsView, {
            key: 'sv', t, state, stale, rebuilding,
            onRebuildStale: () => doRebuild(false), onToggle: toggleEnabled, toggling, onMoveRoot: openMove,
            history: state?.historyRead, busy: readBusy, onStartRead: () => startHistoryRead('settings'), onCancelRead: cancelHistoryRead,
            redistill: state?.redistill, rdBusy, onStartRedistill: startRedistill, onCancelRedistill: cancelRedistill,
            onReplay: () => setOnboard({ mode: 'replay', step: 0 }),
            vaultRev,
            pkg: {
              busy: pkgBusy || rebuilding, pkgPath, onPath: setPkgPath,
              onExport: doExport, onPreview: doPreview, onImport: doImport, preview: pkgPreview, result: pkgResult,
              vaultPass: pkgVaultPass, onVaultPass: setPkgVaultPass, askVaultPass: pkgAskVaultPass
            },
            footer: {
              onRebuild: doRebuild, onReveal: reveal, intro, onToggleIntro: toggleIntro,
              open: advOpen, onToggleAdv: toggleAdv
            }
          }) : null,
          page && stale.length
            ? h('div', { key: 'st', className: 'dml-stale', role: 'status' }, [
              h('b', { key: 'b' }, t('stale.warn')),
              h('span', { key: 's', className: 'mono' }, stale.slice(0, 3).map((p) => String(p)).join('  '))
            ])
            : null,
          ...(page && tab !== 'brain' && tab !== 'forgotten' ? body : []),
          page && tab === 'forgotten' ? h(ForgottenView, {
            key: 'fgv', items: forgottenItems, loading: forgottenLoading, busyId: restoreBusyId, onRestore: restoreForgottenItem, t
          }) : null,
          page ? browseFoot : null,
          error && phase !== 'error' ? h('div', { key: 'ie', className: 'dml-state', style: { padding: '10px' } }, [h('span', { className: 'dml-err-badge' }, `[ERR] ${error.code}`)]) : null,
          page && drawer ? h(DetailDrawer, {
            key: 'd', hit: drawer.hit, detail: drawer.detail, loading: drawer.loading,
            onClose: () => { setDrawer(null); setActiveId(null) }, onReveal: reveal, onForget: forgetItem, t,
            forget: forgetById.get(String(drawer.hit && drawer.hit.id)) || null
          }) : null,
          page && vgOpen ? h(ValueGateDrawer, {
            key: 'vgd', recent: state?.skippedRecent, total: state?.valueGate?.skipped, t,
            onClose: () => setVgOpen(false), onClear: clearGate, clearing: gateClearing
          }) : null,
          // t8：「上次注入了什么」—— 与详情抽屉互斥（点条目先收起自己再开详情）
          page && recall ? h(RecallDrawer, {
            key: 'rc', recall, t,
            onClose: () => setRecall(null),
            onSelect: (hit) => { setRecall(null); openDrawer(hit) }
          }) : null,
          onboard ? h(OnboardingGuide, {
            key: `onb-${onboard.mode}-${onboard.step}`, t, mode: onboard.mode, initialStep: onboard.step,
            busy: onboardBusy || readBusy, onClose: closeOnboarding, onFinish: finishOnboarding
          }) : null
        ])
      ])
    }

    /* ------------------------------------------------------------------ 出口 */

    function interpolateMessage(text, params) {
      if (!params || typeof text !== 'string') return text
      return text.replace(/\{(\w+)\}/g, (match, name) => Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match)
    }

    exports.name = NS
    exports.inject = ['slots', 'locale']
    exports.apply = function apply(ctx) {
      installStyles(ctx)
      ctx.effect(() => ctx.locale.register(NS, 'zh', zh))
      ctx.effect(() => ctx.locale.register(NS, 'en', en))
      const t = (key, params) => {
        let text
        try { text = ctx.locale.bind(NS)(key) } catch { text = key }
        // 宿主 locale.bind 只负责取词，不展开 {name}。引导页码、读取进度与摘要里的变量在这里统一插值。
        if (params && typeof text === 'string') text = interpolateMessage(text, params)
        return text
      }
      try {
        const active = ctx.locale.getLocale?.()?.active || 'zh-CN'
        LOCALE = String(active).toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN'
      } catch { /* default zh */ }
      const slots = ctx.get('slots') || ctx.slots
      if (!slots || typeof slots.inject !== 'function') return
      ctx.effect(() => slots.inject('settings.section', () => slots.register(
        { name: 'settings.section', id: NS, order: 24, label: () => t('section.label') },
        () => h(MemoryPanel, { t, locale: currentLocale() })
      )))
      // 侧边栏与整页面板继续承载「浏览」：全览、检索、技能、知识与详情。
      // 配置与维护只在 settings.section；首次引导和历史读取入口也在设置页。
      ctx.effect(() => slots.inject('sidebar.panellist', () => slots.register(
        { name: 'sidebar.panellist', id: NS, order: 40, label: () => t('sidebar.label') },
        PanelIcon
      )))
      ctx.effect(() => slots.inject('main', () => slots.register(
        { name: 'main', key: NS },
        () => h(MemoryPanel, { t, locale: currentLocale(), variant: 'page' })
      )))
    }
    exports.__internals = { interpolateMessage, PackageSection, VaultSection, HistoryReadCard, ReDistillCard, OnboardingGuide, SettingsView, truncateWidth, relTime, highlight, kindBadge, whyText, forgettingOf, forgetReasonText, forgetRestoreCommand, BrowseFoot, HudHeader, MoveRootPanel, TabBar, SearchBar, FooterBar, SkillsView, KnowledgeView, ForgottenView, StatsView, BrainView, createBrainEngine, edgeFlowSlices, labelBudget, labelChars, fitLabel, planLabels, MemoryPanel, PanelIcon, ValueGateHint, ValueGateDrawer, RecallDrawer, DetailDrawer }
    return module.exports
  }
})
