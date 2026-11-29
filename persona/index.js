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
export const inject = ['systemPrompt']

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs'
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
}
