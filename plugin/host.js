// dsh-memory-assistant 记忆助手插件 — Host 半（静态包 dsh-memory-assistant，ES 模块）
// 运行环境：DSH 静态插件（真实 Node ESM），由 web profile 补丁层 cordis.patch.yml 以
// insert 行 `name: dsh-memory-assistant` 挂载到宿主平面（与 dsh-kanban 相同的挂载方式）。
//
// 行为（MVP）：每个会话（含子代理会话）在 `agent/session-start` 时读取
// memory-docs/SOUL.md 的当前内容，作为该会话的第一条模型可见上下文注入
// （agent.inject，下一次模型请求可见，不唤醒空闲 agent）。
// SOUL.md 缺失时记录警告；内容为空（或仅空白）时跳过注入并记录提示。
//
// 记忆文档目录（默认）：本插件项目根目录下的 memory-docs。
// 覆盖：环境变量 DSH_MEMORY_DOCS_DIR（绝对路径）。
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const PLUGIN_NAME = 'dsh-memory-assistant'
const SOUL_FILENAME = 'SOUL.md'

// 项目根目录：plugin/ 的上一级。realpathSync 兜底 —— 即使 DSH 以
// --preserve-symlinks 启动（module URL 停留在 profile node_modules 的符号链接上），
// 也总是解析到磁盘上的真实项目目录。
const PROJECT_ROOT = (() => {
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const candidate = resolve(moduleDir, '..')
  try {
    return realpathSync(candidate)
  } catch {
    return candidate
  }
})()

const DEFAULT_MEMORY_DIR = resolve(PROJECT_ROOT, 'memory-docs')

/** 记忆文档目录：默认项目内 memory-docs，可用 DSH_MEMORY_DOCS_DIR 覆盖。 */
function memoryDir() {
  const env = process.env.DSH_MEMORY_DOCS_DIR
  return env && String(env).trim() ? resolve(String(env).trim()) : DEFAULT_MEMORY_DIR
}

export const inject = []

export function apply(ctx) {
  ctx.on('agent/session-start', ({ agent }) => {
    void (async () => {
      const soulPath = resolve(memoryDir(), SOUL_FILENAME)
      let soul
      try {
        soul = await readFile(soulPath, 'utf8')
      } catch (err) {
        ctx.logger.warn(`[memory-assistant] 读取 ${soulPath} 失败，跳过注入：${String((err && err.message) || err)}`)
        return
      }
      const trimmed = soul.trim()
      if (!trimmed) {
        ctx.logger.info(`[memory-assistant] ${soulPath} 为空，跳过会话开始注入`)
        return
      }
      const content = [
        '【角色与根本约束】',
        '',
        trimmed,
        '',
        '【角色与根本约束结束】',
      ].join('\n')
      try {
        agent.inject({
          content: [{ type: 'text', text: content }],
          source: { kind: 'plugin', plugin: PLUGIN_NAME },
        })
        ctx.logger.info(`[memory-assistant] 已向会话注入 SOUL.md（${content.length} 字符）`)
      } catch (err) {
        ctx.logger.warn(`[memory-assistant] 注入失败（agent 可能已 dispose）：${String((err && err.message) || err)}`)
      }
    })()
  })
}
