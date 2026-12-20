/**
 * 侧栏入口隐藏守护（本地定制，2026-12-16）
 *
 * 背景：用户希望左栏不显示「团队 / 代码评审 / 免费搜索」三个入口。
 *  - 免费搜索：用 config `sidebarEntry: false`（写在 profile 的 cordis.patch.yml）。
 *  - 代码评审：禁用 `forge-panel` 这个 client 条目（同上 patch）。
 *  - 团队：@nanmicoder/dsh-agent-teams 没有开关，只能把它的 `sidebar.panellist`
 *    注册改注入到没人渲染的 `dsh-disabled.sidebar.panellist` 槽位（工具本身不受影响）。
 *
 * 插件升级会覆盖 node_modules 里的改动，所以每次 DSH 宿主启动时自检并回补。
 * 幂等：已打补丁 / 配置已存在时什么都不做。日志：~/.dsh/logs/hidden-entries-repair.log
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const CLIENT_REL = ['node_modules', '@nanmicoder', 'dsh-agent-teams', 'lib', 'client.js']
const NEEDLE = 'ctx.slots.inject("sidebar.panellist", () => {'
const HIDDEN_SLOT = 'dsh-disabled.sidebar.panellist'
const REPLACEMENT =
  'ctx.slots.inject("dsh-disabled.sidebar.panellist", () => { /* LOCAL PATCH: hide Teams sidebar entry; revert by restoring slot name sidebar.panellist */'
const FREE_SEARCH_BLOCK = [
  '',
  '- id: web-search-free',
  '  name: dsh-free-search',
  '  config:',
  '    disabledEngines: []',
  '    bingMarket: zh-CN',
  '    sidebarEntry: false',
  '',
].join('\n')
const FORGE_BLOCK = ['', '- id: forge-panel', '  disabled: true', ''].join('\n')

function log(message) {
  try {
    const dir = path.join(os.homedir(), '.dsh', 'logs')
    fs.mkdirSync(dir, { recursive: true })
    const line = `${new Date().toISOString().replace('T', ' ').slice(0, 19)}  [sidebar-guard] ${message}\n`
    fs.appendFileSync(path.join(dir, 'hidden-entries-repair.log'), line, 'utf8')
  } catch {
    /* 日志失败不影响主流程 */
  }
}

function blockOf(lines, id) {
  const head = new RegExp(`^- id:\\s*${id}\\s*$`)
  const start = lines.findIndex((l) => head.test(l))
  if (start < 0) return null
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^- id:/.test(lines[i])) {
      end = i
      break
    }
  }
  return lines.slice(start, end).join('\n')
}

function patchProfileYml(profileDir, changed) {
  const file = path.join(profileDir, 'cordis.patch.yml')
  if (!fs.existsSync(file)) return
  let text = fs.readFileSync(file, 'utf8')
  const lines = text.split(/\r?\n/)
  let append = ''

  const freeBlock = blockOf(lines, 'web-search-free')
  if (!freeBlock || !/^\s+sidebarEntry:\s*false/m.test(freeBlock)) {
    append += FREE_SEARCH_BLOCK
  }
  const forgeBlock = blockOf(lines, 'forge-panel')
  if (!forgeBlock || !/^\s+disabled:\s*true/m.test(forgeBlock)) {
    append += FORGE_BLOCK
  }
  if (!append) return

  fs.copyFileSync(file, `${file}.bak-sidebar-guard`)
  text = `${text.replace(/\s*$/, '')}\n${append}`.replace(/\n{3,}/g, '\n\n').replace(/\n*$/, '\n')
  fs.writeFileSync(file, text, 'utf8')
  changed.push('cordis.patch.yml 已补回隐藏配置')
}

function patchAgentTeams(profileDir, changed) {
  const client = path.join(profileDir, ...CLIENT_REL)
  if (!fs.existsSync(client)) return
  const text = fs.readFileSync(client, 'utf8')
  if (text.includes(NEEDLE)) {
    const bak = `${client}.bak-hidesidebar`
    if (!fs.existsSync(bak)) fs.copyFileSync(client, bak)
    fs.writeFileSync(
      client,
      text.replace(NEEDLE, REPLACEMENT),
      'utf8',
    )
    changed.push('agent-teams 侧栏入口已隐藏（插件升级后自动回补）')
  } else if (!text.includes(HIDDEN_SLOT)) {
    changed.push('agent-teams bundle 结构变了，未找到 sidebar.panellist 注册片段，本次跳过')
  }
}

/** 宿主启动时调用：幂等回补三处隐藏配置 */
export function repairSidebarEntries(profileDir = path.join(os.homedir(), '.dsh', 'profiles', 'desktop')) {
  const changed = []
  try {
    patchAgentTeams(profileDir, changed)
  } catch (error) {
    changed.push(`agent-teams 回补失败：${error?.message ?? error}`)
  }
  try {
    patchProfileYml(profileDir, changed)
  } catch (error) {
    changed.push(`cordis.patch.yml 回补失败：${error?.message ?? error}`)
  }
  if (changed.length === 0) {
    log('启动检查：入口隐藏配置完好，无需改动')
  } else {
    for (const item of changed) log(item)
  }
  return changed
}
