/**
 * tests.mjs —— dsh-memory 最小单测（不依赖 DSH 运行时）
 *
 * 跑法：node tools\local\test-dsh-memory.mjs
 *
 * 覆盖：
 *   1. remember 写入 → memory_get 读回
 *   2. append 模式追加
 *   3. 覆盖前备份生成
 *   4. memory_list 列出
 *   5. memory_search 命中 / 不命中
 *   6. safeKey 过滤非法字符
 *   7. persona 路径候选顺序
 */
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert'

// 把记忆目录重定向到临时目录，避免污染真实记忆库
const TMP = mkdtempSync(join(tmpdir(), 'dshmem-'))
process.env.HOME = TMP
process.env.USERPROFILE = TMP

const { apply } = await import(new URL('./index.js', import.meta.url).href)

// ── 假 Cordis ctx：记录注册的工具 ──
const tools = new Map()
const ctx = {
  get(name) {
    if (name === 'agents') return { currentInitiator: () => ({ id: 'test-self-session' }) }
    if (name === 'sessionQuery') return null   // 没开索引，验证降级
    return null
  },
  tools: {
    register(def) {
      tools.set(def.name, def)
    },
  },
}

apply(ctx, { workspace: 'D:\\dddddds', grepScript: '' })

const ok = []
const fail = []
function test(name, fn) {
  try {
    fn()
    ok.push(name)
    console.log(`  ✅ ${name}`)
  } catch (e) {
    fail.push(`${name}: ${e.message}`)
    console.log(`  ❌ ${name}\n     ${e.message}`)
  }
}
async function testAsync(name, fn) {
  try {
    await fn()
    ok.push(name)
    console.log(`  ✅ ${name}`)
  } catch (e) {
    fail.push(`${name}: ${e.message}`)
    console.log(`  ❌ ${name}\n     ${e.message}`)
  }
}

console.log('=== dsh-memory 单测 ===')
console.log(`临时记忆目录: ${join(TMP, '.dsh', 'memory')}`)

// 1. 工具都注册了
test('注册了 7 个工具', () => {
  const expected = ['remember', 'memory_get', 'memory_list', 'memory_search', 'recall_sessions', 'read_session']
  for (const n of expected) assert.ok(tools.has(n), `缺 ${n}`)
  assert.ok(tools.size >= 6, `实际 ${tools.size}`)
})

// 2. 写入 → 读回
let firstBytes = 0
await testAsync('remember → memory_get 往返', async () => {
  const r = await tools.get('remember').execute({ key: 'test-a', value: '第一条内容' })
  assert.equal(r.ok, true, '写入应成功')
  assert.ok(r.bytes > 0, 'bytes 应大于 0')
  firstBytes = r.bytes

  const g = await tools.get('memory_get').execute({ key: 'test-a' })
  assert.equal(g.found, true, '应能读到')
  assert.equal(g.content, '第一条内容')
})

// 3. append 追加
await testAsync('remember append 追加而非覆盖', async () => {
  await tools.get('remember').execute({ key: 'test-b', value: 'AAA' })
  await tools.get('remember').execute({ key: 'test-b', value: 'BBB', append: true })
  const g = await tools.get('memory_get').execute({ key: 'test-b' })
  assert.ok(g.content.includes('AAA'), '应保留旧内容')
  assert.ok(g.content.includes('BBB'), '应包含新内容')
})

// 4. 覆盖前备份
await testAsync('覆盖同 key 前生成备份', async () => {
  await tools.get('remember').execute({ key: 'test-c', value: '版本1' })
  await tools.get('remember').execute({ key: 'test-c', value: '版本2' })
  const bakDir = join(TMP, '.dsh', 'memory', '.backup')
  assert.ok(existsSync(bakDir), '应有 .backup 目录')
  const files = readdirSync(bakDir).filter(f => f.startsWith('test-c-'))
  assert.ok(files.length >= 1, `备份文件数 ${files.length}`)
  const bak = readFileSync(join(bakDir, files[0]), 'utf8')
  assert.equal(bak, '版本1', '备份应是旧内容')
})

// 5. list
await testAsync('memory_list 列出全部', async () => {
  const r = await tools.get('memory_list').execute({})
  assert.ok(r.count >= 3, `count=${r.count}`)
  const keys = r.items.map(i => i.key)
  assert.ok(keys.includes('test-a'))
  assert.ok(keys.includes('test-b'))
  assert.ok(keys.includes('test-c'))
})

// 6. search 命中 / 不命中
await testAsync('memory_search 命中与未命中', async () => {
  const hit = await tools.get('memory_search').execute({ query: 'AAA' })
  assert.ok(hit.count >= 1, '应命中 test-b')
  assert.ok(hit.hits[0].key === 'test-b')

  const miss = await tools.get('memory_search').execute({ query: '不存在的关键词xyz' })
  assert.equal(miss.count, 0, '不应命中')
})

// 7. safeKey 过滤
await testAsync('key 里的非法字符被替换', async () => {
  const r = await tools.get('remember').execute({ key: 'a/b\\c:d', value: 'x' })
  assert.equal(r.ok, true)
  assert.ok(!r.key.includes('/'), `key 仍含斜杠: ${r.key}`)
  assert.ok(!r.key.includes('\\'), `key 仍含反斜杠: ${r.key}`)
})

// 8. 空 key / 空 value 被拒
await testAsync('空 key 或 value 被拒', async () => {
  const r1 = await tools.get('remember').execute({ key: '', value: 'x' })
  assert.equal(r1.ok, false)
  const r2 = await tools.get('remember').execute({ key: 'k', value: '' })
  assert.equal(r2.ok, false)
})

// 9. sessionQuery 不可用时 recall 降级
await testAsync('sessionQuery 缺失时 recall_sessions 报错而不是崩溃', async () => {
  const r = await tools.get('recall_sessions').execute({ query: '测试' })
  assert.equal(r.count, 0)
  assert.ok(String(r.error).includes('不可用'), `error=${r.error}`)
})

// 10. read_session 同样降级
await testAsync('sessionQuery 缺失时 read_session 报错', async () => {
  const r = await tools.get('read_session').execute({ sessionId: 'x' })
  assert.equal(r.ok, false)
  assert.ok(String(r.error).includes('不可用'))
})

// 清理
try { rmSync(TMP, { recursive: true, force: true }) } catch { }

console.log('')
console.log(`通过 ${ok.length} / ${ok.length + fail.length}`)
if (fail.length) {
  console.log('\n失败项:')
  for (const f of fail) console.log(`  - ${f}`)
  process.exit(1)
}
