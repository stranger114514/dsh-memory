/**
 * dsh-memory —— 跨会话记忆系统（记忆库 + 会话检索）
 *
 * 两层：
 *   记忆层  remember / memory_get / memory_list / memory_search
 *           往 ~/.dsh/memory/*.md 写结论，按需读回
 *   检索层  recall_sessions
 *           翻历史会话原文（依赖 session-query-sqlite）
 *
 * 设计依据（LongMemEval 20 题，ICLR 2025 题库）：
 *   全塞 40 个会话   30.0% 准确率 / 136 万 token
 *   只给相关片段     85.0% / 12.5 万 token
 *   墓碑式裁剪       75.0% / 20.9 万 token
 * 所以：先检索、再决定塞什么，比"塞满再烧"有效得多。
 *
 * 设计约束：
 *   - inject 只要 tools。sessionQuery 在工具内部动态取，
 *     取不到时只有 recall_sessions 报错，其余四个工具照常工作。
 */
export const name = 'dsh-memory'
export const inject = ['tools']

import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

const MEM_DIR = join(homedir(), '.dsh', 'memory')
const MAX_BYTES = 256 * 1024

// read_session 的解压缓存：同一会话 60 秒内重复读，直接命中（420ms → ~5ms）
const SESSION_CACHE = new Map()   // sid -> { at, title, events }
const CACHE_TTL_MS = 60_000
const CACHE_MAX = 30

function ensureDir() {
  if (!existsSync(MEM_DIR)) mkdirSync(MEM_DIR, { recursive: true })
}

function safeKey(key) {
  return String(key).replace(/[^\w\u4e00-\u9fa5.-]+/g, '_').slice(0, 80)
}

function listFiles() {
  ensureDir()
  try {
    return readdirSync(MEM_DIR)
      .filter(f => f.endsWith('.md'))
      .map(f => {
        const p = join(MEM_DIR, f)
        const st = statSync(p)
        return { key: f.replace(/\.md$/, ''), path: p, bytes: st.size, mtime: st.mtime }
      })
  } catch {
    return []
  }
}

export function apply(ctx, config) {
  // 工作区路径：插件配置 → 环境变量 → 进程 cwd（三级兜底，不硬编码）
  const configuredWorkspace = (config && typeof config.workspace === 'string') ? config.workspace.trim() : ''
  // 子串兜底脚本（可选）：DSH 的 FTS 用 unicode61 分词，中文召回率低，用 grep 补
  const grepScript = (config && typeof config.grepScript === 'string') ? config.grepScript.trim() : ''

  /** 精确拿当前会话 id（不靠时间猜）。两条路径：agents 服务 → 环境变量。 */
  function currentSessionId() {
    try {
      const agents = ctx.get('agents')
      const cur = agents?.currentInitiator?.()
      const id = String(cur?.id ?? '')
      if (id) return id
    } catch { /* 降级到环境变量 */ }
    return String(process.env.DSH_SESSION_ID ?? '')
  }

  /** 调本地 grep 脚本，补 FTS 漏掉的中文命中（结果缓存 60 秒） */
  const grepCache = new Map()   // `${query}|${limit}` -> { at, result }
  const GREP_TTL_MS = 60_000
  const GREP_CACHE_MAX = 50

  function runGrep(query, limit) {
    const cacheKey = `${query}|${limit}`
    const hit = grepCache.get(cacheKey)
    if (hit && Date.now() - hit.at < GREP_TTL_MS) {
      return Promise.resolve(hit.result)
    }
    return new Promise((resolve) => {
      if (!grepScript || !existsSync(grepScript)) return resolve([])
      let child
      try {
        child = spawn('python', [
          grepScript, '--query', query, '--limit', String(Math.max(limit, 1)), '--scan', '20',
        ], { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })
      } catch { return resolve([]) }
      let out = ''
      const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } }, 30000)
      child.stdout.on('data', d => { out += d.toString('utf8') })
      child.stderr.on('data', () => { /* 忽略 */ })
      child.on('error', () => { clearTimeout(timer); resolve([]) })
      child.on('close', () => {
        clearTimeout(timer)
        let arr = []
        try {
          const parsed = JSON.parse(out.trim() || '[]')
          arr = Array.isArray(parsed) ? parsed : []
        } catch { arr = [] }
        if (arr.length && grepCache.size >= GREP_CACHE_MAX) grepCache.clear()
        grepCache.set(cacheKey, { at: Date.now(), result: arr })
        resolve(arr)
      })
    })
  }

  // ══════════ 记忆层 ══════════

  ctx.tools.register({
    name: 'remember',
    description:
      '把一条结论写进共享记忆库（跨会话、跨工作区可见）。'
      + '适合记：项目约定、踩过的坑、定过的方案、待办。不适合：临时过程、大段原文。'
      + '同一个 key 重复写会覆盖，append=true 则追加。',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string', description: '记忆名（短、可读，如 project-conventions / pitfalls）' },
        value: { type: 'string', description: '内容，markdown 格式' },
        append: { type: 'boolean', description: 'true = 追加到已有内容，默认覆盖' },
      },
      required: ['key', 'value'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          key: { type: 'string' },
          path: { type: 'string' },
          bytes: { type: 'number' },
          error: { type: 'string' },
        },
        required: ['ok', 'key'],
        additionalProperties: true,
      },
      render(_a, v) {
        return [{ type: 'text', text: v?.ok ? `已记下「${v.key}」（${v.bytes} 字节）→ ${v.path}` : `写入失败：${v?.error ?? '未知'}` }]
      },
    },
    async execute(args) {
      const key = safeKey(args?.key ?? '')
      const value = String(args?.value ?? '')
      if (!key || !value) return { ok: false, key, path: '', bytes: 0, error: 'key 或 value 为空' }
      ensureDir()
      const path = join(MEM_DIR, `${key}.md`)
      try {
        // 覆盖前先备份（同 key 写第二次时，旧内容进 .backup/）
        if (existsSync(path) && !args?.append) {
          try {
            const bakDir = join(MEM_DIR, '.backup')
            if (!existsSync(bakDir)) mkdirSync(bakDir, { recursive: true })
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
            writeFileSync(join(bakDir, `${key}-${stamp}.md`), readFileSync(path, 'utf8'), 'utf8')
          } catch { /* 备份失败不阻止写入 */ }
        }
        let content = value
        if (args?.append && existsSync(path)) content = readFileSync(path, 'utf8') + '\n\n' + value
        if (Buffer.byteLength(content) > MAX_BYTES) {
          return { ok: false, key, path, bytes: 0, error: `超过 ${MAX_BYTES} 字节上限（记忆是短条目，不是仓库）` }
        }
        writeFileSync(path, content, 'utf8')
        return { ok: true, key, path, bytes: Buffer.byteLength(content) }
      } catch (e) {
        return { ok: false, key, path, bytes: 0, error: String(e?.message ?? e) }
      }
    },
  })

  ctx.tools.register({
    name: 'memory_get',
    description: '读一条记忆的完整内容。',
    parameters: {
      type: 'object',
      properties: { key: { type: 'string', description: '记忆名' } },
      required: ['key'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { found: { type: 'boolean' }, key: { type: 'string' }, content: { type: 'string' } },
        required: ['found', 'content'],
        additionalProperties: true,
      },
      render(_a, v) {
        return [{ type: 'text', text: v?.found ? String(v.content) : `（没有「${v?.key ?? ''}」这条记忆）` }]
      },
    },
    async execute(args) {
      const key = safeKey(args?.key ?? '')
      const path = join(MEM_DIR, `${key}.md`)
      if (!existsSync(path)) return { found: false, key, content: '' }
      try {
        return { found: true, key, content: readFileSync(path, 'utf8') }
      } catch (e) {
        return { found: false, key, content: `读取失败：${e?.message ?? e}` }
      }
    },
  })

  ctx.tools.register({
    name: 'memory_list',
    description: '列出所有记忆（名称、大小、修改时间），用来判断"这件事有没有记过"。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          dir: { type: 'string' },
          count: { type: 'number' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                bytes: { type: 'number' },
                mtime: { type: 'string' },
              },
              required: ['key', 'bytes'],
              additionalProperties: true,
            },
          },
        },
        required: ['dir', 'count', 'items'],
        additionalProperties: true,
      },
      render(_a, v) {
        if (!v?.items?.length) return [{ type: 'text', text: `记忆库是空的（${v?.dir ?? ''}）` }]
        const lines = v.items.map(i => `- ${i.key}  ${i.bytes} 字节  ${i.mtime}`)
        return [{ type: 'text', text: `记忆库 ${v.dir}（${v.count} 条）\n${lines.join('\n')}` }]
      },
    },
    async execute() {
      const files = listFiles().sort((a, b) => b.mtime - a.mtime)
      return {
        dir: MEM_DIR,
        count: files.length,
        items: files.map(f => ({
          key: f.key,
          bytes: f.bytes,
          mtime: f.mtime.toISOString().slice(0, 16).replace('T', ' '),
        })),
      }
    },
  })

  ctx.tools.register({
    name: 'memory_search',
    description:
      '在记忆库里按关键词搜索（只搜「已沉淀的条目」，不碰历史会话原文）。'
      + '要翻历史原文用 recall_sessions。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词' },
        limit: { type: 'number', description: '最多几条，默认 5' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          count: { type: 'number' },
          hits: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                snippet: { type: 'string' },
              },
              required: ['key', 'snippet'],
              additionalProperties: true,
            },
          },
        },
        required: ['count', 'hits'],
        additionalProperties: true,
      },
      render(_a, v) {
        if (!v?.hits?.length) return [{ type: 'text', text: '记忆库里没有匹配的条目。' }]
        const lines = v.hits.map((h, i) => `${i + 1}. 「${h.key}」\n   ${h.snippet}`)
        return [{ type: 'text', text: `记忆库命中 ${v.count} 条：\n\n${lines.join('\n\n')}` }]
      },
    },
    async execute(args) {
      const q = String(args?.query ?? '').trim().toLowerCase()
      if (!q) return { count: 0, hits: [] }
      const limit = Math.min(Math.max(Number(args?.limit) || 5, 1), 20)
      const hits = []
      for (const f of listFiles()) {
        try {
          const text = readFileSync(f.path, 'utf8')
          const idx = text.toLowerCase().indexOf(q)
          if (idx < 0) continue
          const start = Math.max(0, idx - 60)
          hits.push({ key: f.key, snippet: text.slice(start, start + 240).replace(/\s+/g, ' ') })
          if (hits.length >= limit) break
        } catch { /* 跳过读不了的文件 */ }
      }
      return { count: hits.length, hits }
    },
  })

  // ══════════ 检索层（依赖 sessionQuery，缺失时只影响这一个工具）══════════

  ctx.tools.register({
    name: 'recall_sessions',
    description:
      '从历史会话里按关键词检索原文片段（不是整段历史）。'
      + '适合：确认"上次说过什么"、找没记进记忆库的细节。'
      + '注意：只返回片段；要完整内容得配合 read 工具翻会话文件。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词或短语' },
        limit: { type: 'number', description: '返回几条，默认 5，最大 20' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          count: { type: 'number' },
          hits: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                sessionId: { type: 'string' },
                title: { type: 'string' },
                updatedAt: { type: 'string' },
                snippet: { type: 'string' },
              },
              required: ['sessionId', 'title', 'snippet'],
              additionalProperties: true,
            },
          },
          error: { type: 'string' },
        },
        required: ['count'],
        additionalProperties: true,
      },
      render(_a, v) {
        if (v?.error) return [{ type: 'text', text: `检索失败：${v.error}` }]
        if (!v?.hits?.length) return [{ type: 'text', text: '没有找到相关会话。' }]
        const lines = v.hits.map((h, i) =>
          `${i + 1}. [${h.title || '(无标题)'}] ${h.updatedAt || ''}\n   ${h.snippet || '(无片段)'}\n   id: ${h.sessionId}`)
        return [{ type: 'text', text: `找到 ${v.count} 条相关会话：\n\n${lines.join('\n\n')}` }]
      },
    },
    async execute(args) {
      const query = String(args?.query ?? '').trim()
      if (!query) return { count: 0, hits: [], error: 'query 为空' }
      const sq = ctx.get('sessionQuery')
      if (!sq || typeof sq.searchSessions !== 'function') {
        return {
          count: 0, hits: [],
          error: 'sessionQuery 服务不可用（检查 profile 里 session-query-sqlite 的 openAt 是否为 first-search）',
        }
      }
      const limit = Math.min(Math.max(Number(args?.limit) || 5, 1), 20)
      try {
        const want = Math.min(limit * 3, 60)
        // 当前工作区：插件配置 > DSH_WORKSPACE。
        // 都没配就跳过工作区优先（DSH 主机进程的 cwd 多为安装目录，不可靠）。
        const here = (configuredWorkspace || process.env.DSH_WORKSPACE || '').trim()

        // 第一轮：只搜当前工作区（同一个词在本工作区的含义更相关）
        let items = []
        if (here) {
          try {
            const p1 = await sq.searchSessions({
              query,
              limit: want,
              sessionFilters: [{ kind: 'cwd', values: [here] }],
            })
            items = [...(p1?.items ?? [])]
          } catch { /* 不支持 cwd 过滤时静默降级 */ }
        }

        // 第二轮：不够就补全局（保留跨工作区检索能力）
        if (items.length < want) {
          try {
            const p2 = await sq.searchSessions({ query, limit: want })
            const seen = new Set(items.map(h => String(h.header?.id ?? '')))
            for (const it of (p2?.items ?? [])) {
              const id = String(it.header?.id ?? '')
              if (seen.has(id)) continue
              seen.add(id)
              items.push(it)
              if (items.length >= want) break
            }
          } catch { /* ignore */ }
        }
        const ids = items.map(h => String(h.header?.id ?? '')).filter(Boolean)

        let titles = new Map()
        if (ids.length && typeof sq.readTitleSnapshots === 'function') {
          const pick = (v, depth = 0) => {
            if (typeof v === 'string') return v
            if (v && typeof v === 'object' && depth < 3) {
              for (const k of ['title', 'value', 'text', 'snapshot']) {
                const got = pick(v[k], depth + 1)
                if (got) return got
              }
            }
            return ''
          }
          try {
            const snaps = await sq.readTitleSnapshots(ids)
            const arr = Array.isArray(snaps) ? snaps
              : Array.isArray(snaps?.items) ? snaps.items
                : Array.isArray(snaps?.results) ? snaps.results : []
            for (const s of arr) {
              const id = String(s?.sessionId ?? s?.id ?? s?.header?.id ?? '')
              const t = pick(s?.title ?? s?.snapshot ?? s?.value ?? s)
              if (id && t) titles.set(id, t)
            }
          } catch { /* 标题拿不到不影响检索 */ }
        }

        const hits = items.map((h) => {
          const id = String(h.header?.id ?? '')
          const created = Number(h.header?.createdAt ?? 0)
          const d = created ? new Date(created) : null
          const p2 = (n) => String(n).padStart(2, '0')
          // 用本地时间（toISOString 是 UTC，会差 8 小时）
          const local = d
            ? `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
            : ''
          return {
            sessionId: id,
            title: titles.get(id) || '',
            updatedAt: local,
            snippet: String(h.bestMatch?.snippet ?? '').slice(0, 400),
            cwd: String(h.header?.cwd ?? ''),
            createdAt: created,
          }
        })

        // ── 个性化重排（本地专属）──
        // 权重：cwd 匹配 +4 / 最近 7 天 +3 / 30 天内 +1 / 标题命中 +2 / 片段早出现 +1
        // 本会话 -3：精确按 sessionId 判断（不用时间猜），降权但不剔除
        const now = Date.now()
        const cwd = process.cwd().toLowerCase()
        const q = query.toLowerCase()
        const selfId = currentSessionId()
        const scored = hits.map(h => {
          let s = 0
          const hc = (h.cwd || '').toLowerCase().replace(/[\\/]+$/, '')
          if (hc && cwd.startsWith(hc)) s += 4
          const age = now - (h.createdAt || 0)
          if (age >= 0 && age < 7 * 86400e3) s += 3
          else if (age >= 0 && age < 30 * 86400e3) s += 1
          if (q && h.title.toLowerCase().includes(q)) s += 2
          const pos = q ? h.snippet.toLowerCase().indexOf(q) : -1
          if (pos >= 0 && pos < 60) s += 1
          const isSelf = !!selfId && h.sessionId === selfId
          if (isSelf) s -= 3
          return { ...h, _score: s, _self: isSelf }
        }).sort((a, b) => b._score - a._score || (b.createdAt || 0) - (a.createdAt || 0))

        // ── 按片段内容去重：同一份文档挂在多个会话上时只留一条 ──
        const seen = new Set()
        const deduped = []
        for (const h of scored) {
          const sig = h.snippet.slice(0, 120)   // 片段相同 = 同一份内容
          if (sig && seen.has(sig)) continue
          if (sig) seen.add(sig)
          deduped.push(h)
          if (deduped.length >= limit) break
        }

        const top = deduped.map(({ _score, _self, cwd: _c, createdAt: _t, ...rest }) => ({
          ...rest,
          // 精确标注：这条是不是当前会话
          title: _self ? `${rest.title || '(无标题)'}（本会话）` : rest.title,
        }))

        // 第三轮：FTS 不够，用子串 grep 兜底（补中文分词漏召回）
        if (top.length < limit && grepScript) {
          const have = new Set(top.map(h => h.sessionId))
          const extra = await runGrep(query, limit - top.length + 2)
          for (const e of extra) {
            if (!e.sessionId || have.has(e.sessionId)) continue
            have.add(e.sessionId)
            const d = e.time ? new Date(e.time) : null
            const p2 = (n) => String(n).padStart(2, '0')
            const isSelf = !!selfId && String(e.sessionId) === selfId
            top.push({
              sessionId: e.sessionId,
              // 兜底路径同样要标「本会话」
              title: isSelf ? `${e.title || '(子串命中)'}（本会话）` : (e.title || '（子串命中）'),
              updatedAt: d ? `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}` : '',
              snippet: String(e.snippet ?? '').slice(0, 400),
            })
            if (top.length >= limit) break
          }
        }

        return { count: top.length, hits: top }
      } catch (e) {
        return { count: 0, hits: [], error: String(e?.message ?? e) }
      }
    },
  })

  // ══════════ 读会话全文（recall_sessions 只给片段，这个补全文）══════════

  ctx.tools.register({
    name: 'read_session',
    description:
      '读某个历史会话的正文（按时间顺序拼用户和助手的消息）。'
      + '先用 recall_sessions 找到 sessionId，再用这个读上下文。'
      + '默认取最后 20 条消息，可调 maxMessages / maxChars。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 id（recall_sessions 返回的那个）' },
        maxMessages: { type: 'number', description: '最多取最后几条消息，默认 20，最大 100' },
        maxChars: { type: 'number', description: '总字数上限，默认 8000，最大 40000' },
        keyword: { type: 'string', description: '可选：只返回包含该词的消息' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          sessionId: { type: 'string' },
          title: { type: 'string' },
          count: { type: 'number' },
          cached: { type: 'boolean' },
          text: { type: 'string' },
          error: { type: 'string' },
        },
        required: ['ok', 'sessionId', 'text'],
        additionalProperties: true,
      },
      render(_a, v) {
        if (!v?.ok) return [{ type: 'text', text: `读取失败：${v?.error ?? '未知'}` }]
        const tag = v.cached ? '（缓存命中）' : '（刚从磁盘解压）'
        return [{ type: 'text', text: `【${v.title || v.sessionId}】共 ${v.count} 条消息${tag}\n\n${v.text}` }]
      },
    },
    async execute(args) {
      const sid = String(args?.sessionId ?? '').trim()
      if (!sid) return { ok: false, sessionId: sid, title: '', count: 0, text: '', error: 'sessionId 为空' }
      const sq = ctx.get('sessionQuery')
      if (!sq || typeof sq.readSession !== 'function') {
        return { ok: false, sessionId: sid, title: '', count: 0, text: '', error: 'sessionQuery 服务不可用' }
      }
      const maxMessages = Math.min(Math.max(Number(args?.maxMessages) || 20, 1), 100)
      const maxChars = Math.min(Math.max(Number(args?.maxChars) || 8000, 500), 40000)
      const kw = String(args?.keyword ?? '').trim().toLowerCase()

      try {
        // 解压缓存：同会话 60 秒内重复读直接命中
        let cached = SESSION_CACHE.get(sid)
        if (!cached || Date.now() - cached.at > CACHE_TTL_MS) {
          const snap = await sq.readSession(sid)
          cached = {
            at: Date.now(),
            title: String(snap?.session?.title ?? ''),
            events: snap?.events ?? [],
          }
          if (SESSION_CACHE.size >= CACHE_MAX) SESSION_CACHE.clear()
          SESSION_CACHE.set(sid, cached)
        }
        const events = cached.events
        const lines = []
        for (const ev of events) {
          const t = String(ev?.type ?? '')
          if (!/message/.test(t)) continue
          const msg = ev?.data?.message ?? ev?.data ?? {}
          const role = String(msg?.role ?? (t.includes('user') ? 'user' : 'assistant'))
          const blocks = Array.isArray(msg?.content) ? msg.content : []
          const text = blocks.map(b => (typeof b === 'string' ? b : String(b?.text ?? ''))).join('').trim()
          if (!text) continue
          if (role === 'system') continue        // 跳过 system prompt：重复、冗长、不是"对话内容"
          if (kw && !text.toLowerCase().includes(kw)) continue
          lines.push(`[${role}] ${text}`)
        }
        const picked = lines.slice(-maxMessages)
        // 从最后往前拼；至少保证返回一条（超长就截断，而不是返回空）
        let out = ''
        for (let i = picked.length - 1; i >= 0; i--) {
          const next = picked[i] + (out ? '\n\n' + out : '')
          if (Buffer.byteLength(next) > maxChars) {
            if (!out) {
              // 单条就超限——截断它，别让整个结果变空
              const buf = Buffer.from(picked[i], 'utf8')
              out = buf.subarray(0, Math.max(maxChars - 20, 100)).toString('utf8') + '…[已截断]'
            }
            break
          }
          out = next
        }
        out = out.trim()
        return {
          ok: true,
          sessionId: sid,
          title: cached.title,
          count: picked.length,
          cached: Date.now() - cached.at < 1000 ? false : true,
          text: out || '（这个会话里没有可读的消息）',
        }
      } catch (e) {
        return { ok: false, sessionId: sid, title: '', count: 0, text: '', error: String(e?.message ?? e) }
      }
    },
  })
}
