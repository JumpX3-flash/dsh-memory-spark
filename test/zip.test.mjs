// dsh-memory-spark · ZIP 容器自测（13-memory-package-spec §11：V37–V39）
// 运行：node test/zip.test.mjs
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { crc32, writeZip, readZip, ZipError } from '../lib/zip.js'

let passed = 0
const results = []
function test(name, fn) {
  try { fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const codeOf = (fn) => {
  try { fn(); return null } catch (err) { return err?.code || String(err?.message || err) }
}

// ---------------------------------------------------------------------------
// 手搓最小 stored ZIP（绕过 writeZip 的名称校验，用于 V39 负例）
// ---------------------------------------------------------------------------
function makeStoredZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8')
    const data = Buffer.from(e.data ?? '')
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8) // stored
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, name, data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += local.length + name.length + data.length
  }
  const cd = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, cd, eocd])
}

// ---------------------------------------------------------------------------
// V37 容器往返
// ---------------------------------------------------------------------------
test('V37 writeZip→readZip 往返：20 条（中文名/0 字节/1MB 随机）', () => {
  const big = randomBytes(1024 * 1024)
  const entries = []
  for (let i = 0; i < 18; i += 1) entries.push({ name: `index/中文 名-${i}.jsonl`, data: Buffer.from(`{"i":${i}}`) })
  entries.push({ name: 'package.json', data: Buffer.from('{"format":"dsh-memory-package"}') })
  entries.push({ name: 'archive/sessions/big.bin', data: big })
  const buf = writeZip(entries)
  assert.ok(Buffer.isBuffer(buf) && buf.length > 100 * 1024)
  const back = readZip(buf)
  assert.equal(back.entries.length, 20)
  assert.deepEqual(back.entries.map((e) => e.name).sort(), entries.map((e) => e.name).sort())
  const bigBack = back.entries.find((e) => e.name === 'archive/sessions/big.bin')
  assert.equal(bigBack.data.length, big.length)
  assert.equal(crc32(bigBack.data), crc32(big))
  const zh = back.entries.find((e) => e.name === 'index/中文 名-3.jsonl')
  assert.equal(zh.data.toString('utf8'), '{"i":3}')
})

test('V37 空条目与 0 字节文件可往返', () => {
  const buf = writeZip([])
  assert.equal(readZip(buf).entries.length, 0)
  const one = writeZip([{ name: 'empty.txt', data: Buffer.alloc(0) }])
  const back = readZip(one)
  assert.equal(back.entries[0].data.length, 0)
})

// ---------------------------------------------------------------------------
// V38 截断/损坏明确报错
// ---------------------------------------------------------------------------
test('V38 空 buffer → E_IMPORT_NOT_ZIP', () => {
  assert.equal(codeOf(() => readZip(Buffer.alloc(0))), 'E_IMPORT_NOT_ZIP')
})
test('V38 随机字节 → E_IMPORT_NOT_ZIP', () => {
  const junk = Buffer.from('this is not a zip file at all, just text')
  assert.equal(codeOf(() => readZip(junk)), 'E_IMPORT_NOT_ZIP')
})
test('V38 截断到一半 → E_IMPORT_NOT_ZIP', () => {
  const buf = writeZip([{ name: 'a.txt', data: Buffer.from('hello world'.repeat(10)) }])
  assert.equal(codeOf(() => readZip(buf.subarray(0, Math.floor(buf.length / 2)))), 'E_IMPORT_NOT_ZIP')
})
test('V38 去掉 EOCD → E_IMPORT_NOT_ZIP', () => {
  const buf = writeZip([{ name: 'a.txt', data: Buffer.from('x') }])
  assert.equal(codeOf(() => readZip(buf.subarray(0, buf.length - 22))), 'E_IMPORT_NOT_ZIP')
})
test('V38 中央目录 offset 被改坏 → 明确拒绝', () => {
  const buf = writeZip([{ name: 'a.txt', data: Buffer.from('hello') }])
  const eocdAt = buf.length - 22
  const broken = Buffer.from(buf)
  broken.writeUInt32LE(0x7fffffff, eocdAt + 16)
  assert.equal(codeOf(() => readZip(broken)), 'E_IMPORT_NOT_ZIP')
})
test('V38 CRC 损坏 → E_IMPORT_SHA_MISMATCH', () => {
  const buf = makeStoredZip([{ name: 'a.txt', data: 'hello' }])
  const bad = Buffer.from(buf)
  const centralAt = 30 + 5 + 5 // local 30 + name 'a.txt'(5) + data(5)
  assert.equal(bad.readUInt32LE(centralAt), 0x02014b50)
  bad.writeUInt32LE(0xdeadbeef, 14) // local header crc
  bad.writeUInt32LE(0xdeadbeef, centralAt + 16) // central crc
  assert.equal(codeOf(() => readZip(bad)), 'E_IMPORT_SHA_MISMATCH')
})

// ---------------------------------------------------------------------------
// V39 名称层拒绝
// ---------------------------------------------------------------------------
test('V39 拒绝 ../x、绝对路径、盘符、a/../b、NUL', () => {
  for (const name of ['../x.txt', '/etc/passwd', 'C:/x.txt', 'c:\\x.txt', 'a/../b.txt', 'a/b/../../c.txt', 'bad\u0000name.txt']) {
    assert.equal(codeOf(() => readZip(makeStoredZip([{ name, data: 'x' }]))), 'E_IMPORT_ZIP_SLIP', name)
  }
})
test('V39 拒绝目录条目（以 / 结尾）', () => {
  assert.equal(codeOf(() => readZip(makeStoredZip([{ name: 'dir/', data: '' }]))), 'E_IMPORT_ZIP_SLIP')
})
test('V39 拒绝大小写重名', () => {
  const buf = makeStoredZip([{ name: 'A.txt', data: '1' }, { name: 'a.txt', data: '2' }])
  assert.equal(codeOf(() => readZip(buf)), 'E_IMPORT_DUP_ENTRY')
})
test('V39 拒绝 Windows 保留名与非法字符', () => {
  for (const name of ['CON', 'aux.txt', 'a<b.txt', 'a:b.txt', 'a|b.txt', 'a*.txt', 'trail.']) {
    assert.equal(codeOf(() => readZip(makeStoredZip([{ name, data: 'x' }]))), 'E_IMPORT_ZIP_SLIP', name)
  }
})
test('V39 writeZip 侧也拒绝不安全名', () => {
  assert.equal(codeOf(() => writeZip([{ name: '../evil.txt', data: 'x' }])), 'E_IMPORT_ZIP_SLIP')
})

// ---------------------------------------------------------------------------
// V46 三个闸（用 opts 覆盖阈值以便小样本验证）
// ---------------------------------------------------------------------------
test('V46 条目数上限 → E_IMPORT_ENTRY_LIMIT', () => {
  const buf = makeStoredZip(Array.from({ length: 6 }, (_, i) => ({ name: `f${i}.txt`, data: 'x' })))
  assert.equal(codeOf(() => readZip(buf, { maxEntries: 5 })), 'E_IMPORT_ENTRY_LIMIT')
})
test('V46 单条目字节上限 → E_IMPORT_ENTRY_LIMIT', () => {
  const buf = writeZip([{ name: 'big.txt', data: Buffer.alloc(1024) }])
  assert.equal(codeOf(() => readZip(buf, { maxEntryBytes: 10 })), 'E_IMPORT_ENTRY_LIMIT')
})
test('V46 总解压上限 → E_IMPORT_TOO_LARGE', () => {
  const buf = writeZip([{ name: 'a.txt', data: Buffer.alloc(1024) }, { name: 'b.txt', data: Buffer.alloc(1024) }])
  assert.equal(codeOf(() => readZip(buf, { maxUnzippedBytes: 1500 })), 'E_IMPORT_TOO_LARGE')
})
test('V46 压缩比上限 → E_IMPORT_RATIO_LIMIT', () => {
  // 压缩比闸只对 >8MB 的条目生效（防空包误伤），这里用 9MB 全零
  const buf = writeZip([{ name: 'zeros.bin', data: Buffer.alloc(9 * 1024 * 1024) }])
  assert.equal(codeOf(() => readZip(buf, { maxRatio: 2 })), 'E_IMPORT_RATIO_LIMIT')
})
test('V46 正常包不被误伤（400KB 可压缩文本）', () => {
  const buf = writeZip([{ name: 'index/episodes.jsonl', data: Buffer.from('{"id":"ep-1"}\n'.repeat(20000)) }])
  const back = readZip(buf, { maxRatio: 10000 })
  assert.equal(back.entries.length, 1)
})

// ---------------------------------------------------------------------------
test('crc32 与 zlib 已知值一致（"123456789" → 0xCBF43926）', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926)
})
test('ZipError 携带 code 与 message', () => {
  const err = new ZipError('E_X', 'boom')
  assert.equal(err.code, 'E_X')
  assert.equal(err.message, 'boom')
  assert.ok(err instanceof Error)
})

const failed = results.filter((r) => r[0] === 'FAIL')
for (const r of results) console.log(`${r[0]}  ${r[1]}${r[2] ? `  — ${r[2]}` : ''}`)
console.log(`\nzip: ${passed}/${results.length} passed`)
if (failed.length) process.exit(1)
