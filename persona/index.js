/**
 * dsh-persona —— 人格工作卡 + 记忆目录（自动注入 system prompt）
 *
 * 为什么注入而不是做成工具：
 *   工具要靠模型"想起来调"，注入是每次组装 prompt 都在，跑不掉。
 *
 * 注入内容（按顺序）：
 *   1. 人格卡正文
 *        <工作区>/PERSONA.md 优先，否则 ~/.dsh/memory/persona.md
 *   2. 记忆库目录（只给 key + 首行，不给全文）
 *        让模型知道"有哪些记忆"，需要时用 memory_get 读
 *
 * 支持多份人格：
 *   ~/.dsh/memory/persona.md            默认
 *   ~/.dsh/memory/persona-<场景>.md      额外人格（靠 DSH_PERSONA 环境变量选）
 *   <工作区>/PERSONA.md                 工作区专属（优先级最高）
 */
export const name = 'dsh-persona'
export const inject = ['systemPrompt', 'tools']

import { readFileSync, readdirSync, existsSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const MEM_DIR = join(homedir(), '.dsh', 'memory')
const MAX_CATALOG = 12          // 目录最多列几条
const CATALOG_LINE = 70         // 每条第一行最多几个字

function readIfExists(p) {
  try {
    if (!existsSync(p)) return ''
    return readFileSync(p, 'utf8').trim()
  } catch {
    return ''
  }
}

function personaCandidates() {
  const out = []
  // 1. 工作区专属
  const dirs = []
  if (process.env.DSH_WORKSPACE) dirs.push(process.env.DSH_WORKSPACE)
  dirs.push(process.cwd())
  try { dirs.push(resolve(process.cwd(), '..')) } catch { /* ignore */ }
  for (const d of dirs) out.push(join(d, 'PERSONA.md'))
  // 2. 指定场景
  const scene = (process.env.DSH_PERSONA || '').trim()
  if (scene) out.push(join(MEM_DIR, `persona-${scene}.md`))
  // 3. 默认
  out.push(join(MEM_DIR, 'persona.md'))
  return out
}

/** 记忆库目录：只给 key + 首行，不给全文 */
function memoryCatalog() {
  try {
    if (!existsSync(MEM_DIR)) return ''
    const files = readdirSync(MEM_DIR)
      .filter(f => f.endsWith('.md') && !f.startsWith('persona'))
      .map(f => {
        const p = join(MEM_DIR, f)
        const st = statSync(p)
        return { name: f.replace(/\.md$/, ''), path: p, mtime: st.mtime }
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, MAX_CATALOG)
    if (!files.length) return ''
    const lines = []
    for (const f of files) {
      let first = ''
      try {
        first = (readFileSync(f.path, 'utf8').split('\n').find(l => l.trim()) || '').replace(/^#+\s*/, '').trim()
      } catch { /* ignore */ }
      const brief = first.length > CATALOG_LINE ? first.slice(0, CATALOG_LINE) + '…' : first
      lines.push(`- ${f.name}${brief ? `：${brief}` : ''}`)
    }
    return [
      '## 记忆库目录（用 memory_get 读全文，memory_search 按关键词搜）',
      '',
      ...lines,
    ].join('\n')
  } catch {
    return ''
  }
}

export function apply(ctx) {
  ctx.systemPrompt.section({
    name: 'persona-card',
    order: 8,                    // 靠前：让模型一上来就知道"我是谁、怎么干活"
    interpolate: false,          // 人格卡里可能含 {{ }}，不要被当成变量
    text: () => {
      const parts = []

      for (const p of personaCandidates()) {
        const body = readIfExists(p)
        if (!body) continue
        parts.push(['# 人格工作卡', '', `<!-- 来源: ${p} -->`, '', body].join('\n'))
        break
      }

      const catalog = memoryCatalog()
      if (catalog) {
        if (!parts.length) parts.push('# 记忆库')
        parts.push(catalog)
      }

      return parts.join('\n\n')
    },
  })

  // ── 人格补丁：让 AI 自己维护人格卡 ──
  ctx.tools.register({
    name: 'persona_patch',
    description:
      '给人格工作卡追加一条补丁（AI 自己维护人格，不用手改文件）。'
      + '适合记：新学到的教训、新定的工作方式、用户明确纠正过的做法。'
      + '内容会追加到当前生效的人格卡文件末尾，带时间戳。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要追加的内容（markdown，通常一两行）' },
        section: { type: 'string', description: '可选：补丁归到哪一节，默认「补丁记录」' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          path: { type: 'string' },
          bytes: { type: 'number' },
          error: { type: 'string' },
        },
        required: ['ok'],
        additionalProperties: true,
      },
      render(_a, v) {
        return [{ type: 'text', text: v?.ok ? `已打补丁 → ${v.path}（现在 ${v.bytes} 字节）` : `失败：${v?.error ?? '未知'}` }]
      },
    },
    async execute(args) {
      const text = String(args?.text ?? '').trim()
      if (!text) return { ok: false, path: '', bytes: 0, error: 'text 为空' }

      // 找当前生效的人格卡：第一个存在的文件；都不存在就建全局的
      let target = ''
      for (const p of personaCandidates()) {
        if (existsSync(p)) { target = p; break }
      }
      if (!target) {
        try {
          if (!existsSync(MEM_DIR)) mkdirSync(MEM_DIR, { recursive: true })
        } catch { /* ignore */ }
        target = join(MEM_DIR, 'persona.md')
      }

      try {
        // 本地时间戳（toISOString 是 UTC，会差 8 小时）
        const d = new Date()
        const p2 = (n) => String(n).padStart(2, '0')
        const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
        const section = String(args?.section ?? '补丁记录').trim() || '补丁记录'
        let cur = existsSync(target) ? readFileSync(target, 'utf8') : ''
        if (!cur.includes(`## ${section}`)) {
          cur = cur.trimEnd() + `\n\n## ${section}\n`
        }
        const next = cur.trimEnd() + `\n\n- ${stamp}  ${text}\n`
        writeFileSync(target, next, 'utf8')
        return { ok: true, path: target, bytes: Buffer.byteLength(next) }
      } catch (e) {
        return { ok: false, path: target, bytes: 0, error: String(e?.message ?? e) }
      }
    },
  })
}
