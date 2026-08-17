// dsh-memory 记忆插件 — Host 半（静态包 dsh-memory，ES 模块）
// 运行环境：DSH 静态插件（真实 Node ESM），由 web profile 补丁层 cordis.patch.yml 以
// insert 行 `name: dsh-memory` 挂载到宿主平面（与 dsh-kanban 相同的挂载方式）。
//
// 功能一（SOUL 注入）：每个会话（含子代理会话）在 `agent/session-start` 且
// 会话没有对话内容时读取 memory-docs/SOUL.md 的当前内容，作为该会话的第一条
// 模型可见上下文注入（agent.inject，下一次模型请求可见，不唤醒空闲 agent）。
// 会话已有对话内容（用户/模型消息或压缩摘要，如 resume 后带历史）时停止注入，
// 避免重复注入；permission/preset、sandbox/mode 等簿记事件不算内容。
// SOUL.md 缺失时记录警告；内容为空（或仅空白）时跳过注入并记录提示。
//
// 功能二（handles 记忆）：每个主 session 维护一个持续型记忆子代理。主 session 每个
// turn 结束时，把该 turn 的对话内容（真人输入、模型输出、工具调用；工具结果只留
// 占位）以 XML 形式追加给记忆子代理；子代理用 get-tool-result / update-handle 两个
// 专属工具维护 handles.json（每 session 一条 { title, content, hash, modified, injected }，
// 滑动窗口按字符/条数预算淘汰最旧）。每轮第一步的模型请求组装前（agent/pre-step
// 瀑布）比对 injected 哈希集合，把其他 session 更新过的记忆追加进该步骤的消息
// 列表——agent 开始本轮第一次行动之前即可见，且不依赖 turn/start 监听。
//
// 记忆文档目录（默认）：本插件项目根目录下的 memory-docs。
// 覆盖：环境变量 DSH_MEMORY_DOCS_DIR（绝对路径）。
//
// 功能三（记忆设置）：memory-docs/settings.json 保存记忆模型与三项预算，
// 通过设置页「插件」区的 dsh-memory 卡片（client.js）编辑；卡片经
// POST /memory/rpc 读写（与 dsh-kanban 相同的静态客户端 RPC 方式）。
//
// 功能四（/memory-restart 命令）：记忆子代理因版本更换等原因挂掉时，
// 手动重启当前会话的记忆子代理并立即重建记忆条目。
//
// 功能五（/soul-injection 命令）：手动把 SOUL.md 注入当前会话（不检查会话内容）。
//
// 功能六（环境记忆索引注入）：agent/session-start 时读取
// memory-docs/memory-of-env/INDEX.md 注入会话，作为本机环境的目录概览。
// 主会话：与 SOUL 同一时机（且会话无对话内容时）一并注入；记忆子代理：
// 跳过 SOUL、注入环境索引（它负责维护 memory-of-env，开工前先看到目录）。
// 文件缺失或为空时跳过并记录提示。
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createMemoryModule, MEMORY_CHILD_ID_PREFIX } from './memory.js'
import { createMemorySettings, DEFAULT_MEMORY_SETTINGS } from './settings.js'

const PLUGIN_NAME = 'dsh-memory'
const SOUL_FILENAME = 'SOUL.md'
const ENV_INDEX_DIR = 'memory-of-env'
const ENV_INDEX_FILENAME = 'INDEX.md'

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

export const inject = ['agents', 'webServer', 'llm', 'commands', 'tools']

/** 读取 SOUL.md 当前内容；失败返回空串（调用方各自记录）。 */
async function readSoul() {
  const soulPath = resolve(memoryDir(), SOUL_FILENAME)
  try {
    return await readFile(soulPath, 'utf8')
  } catch {
    return ''
  }
}

/**
 * 读取 SOUL.md 并以 plugin 来源注入指定 agent（session-start 与 /soul-injection 共用）。
 * @param agent - 注入目标（需有 inject 方法）。
 * @returns { ok, empty, text }：ok=true 表示已注入；ok=false 且 empty=true 表示文件空白；
 *   text 供日志或命令回显。
 */
async function injectSoulTo(agent) {
  const soulPath = resolve(memoryDir(), SOUL_FILENAME)
  let soul
  try {
    soul = await readFile(soulPath, 'utf8')
  } catch (err) {
    return { ok: false, empty: false, text: `读取 ${soulPath} 失败：${String((err && err.message) || err)}` }
  }
  const trimmed = soul.trim()
  if (!trimmed) {
    return { ok: false, empty: true, text: `${soulPath} 为空，没有可注入的内容` }
  }
  const content = [
    '<角色和根本约束>',
    '',
    trimmed,
    '',
    '</角色和根本约束>',
  ].join('\n')
  try {
    agent.inject({
      content: [{ type: 'text', text: content }],
      source: { kind: 'plugin', plugin: PLUGIN_NAME },
    })
  } catch (err) {
    return { ok: false, empty: false, text: `注入失败（agent 可能已 dispose）：${String((err && err.message) || err)}` }
  }
  return { ok: true, empty: false, text: `已注入 SOUL.md（${content.length} 字符）` }
}

/**
 * 读取 memory-of-env/INDEX.md 并以 plugin 来源注入指定 agent（与 SOUL 同一时机）。
 * 文件缺失或为空时跳过注入（empty=true），不视为错误——环境记忆可以尚未建立。
 * @param agent - 注入目标（需有 inject 方法）。
 * @returns { ok, empty, text }：语义同 injectSoulTo。
 */
async function injectEnvIndexTo(agent) {
  const indexPath = resolve(memoryDir(), ENV_INDEX_DIR, ENV_INDEX_FILENAME)
  let idx
  try {
    idx = await readFile(indexPath, 'utf8')
  } catch (err) {
    return { ok: false, empty: false, text: `读取 ${indexPath} 失败：${String((err && err.message) || err)}` }
  }
  const trimmed = idx.trim()
  if (!trimmed) {
    return { ok: false, empty: true, text: `${indexPath} 为空，没有可注入的内容` }
  }
  const content = [
    '<用户本机环境>',
    '<p>需要环境详情时，用 read-env-file 工具读取对应文件（文件名见 INDEX 里的 name）</p>',
    '<INDEX>',
    trimmed,
    '</INDEX>',
    '</用户本机环境>',
  ].join('\n')
  try {
    agent.inject({
      content: [{ type: 'text', text: content }],
      source: { kind: 'plugin', plugin: PLUGIN_NAME },
    })
  } catch (err) {
    return { ok: false, empty: false, text: `注入失败（agent 可能已 dispose）：${String((err && err.message) || err)}` }
  }
  return { ok: true, empty: false, text: `已注入环境记忆索引（${content.length} 字符）` }
}

/**
 * 读取 memory-of-env 下的一个环境记忆文件全文（主 agent 的 read-env-file 工具用）。
 * 只接受纯 .md 文件名（无目录分隔符），resolve 不会逃出目录，防止路径穿越。
 * @param filename - 文件名（不含目录，如 node.md）。
 * @returns 文件全文。
 */
async function readEnvFile(filename) {
  const name = String(filename || '').trim()
  if (!/^[A-Za-z0-9_.\-]+\.md$/.test(name)) {
    throw new Error(`read-env-file: 文件名非法：${name || '(空)'}（只允许 memory-of-env 下的 .md 文件，如 node.md）`)
  }
  const target = resolve(memoryDir(), ENV_INDEX_DIR, name)
  try {
    return await readFile(target, 'utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error(`read-env-file: ${name} 不存在（先看 INDEX 里的 name 确认文件名）`)
    }
    throw new Error(`read-env-file: 读取失败：${String((err && err.message) || err)}`)
  }
}

export function apply(ctx) {
  // —— 主 agent 的 read-env-file 工具：读取 memory-of-env 下的环境记忆详情 ——
  // （记忆子代理在 memory.js 里另行注册自己的 read/edit 工具，restrict 后互不影响）
  const tools = ctx.get('tools')
  if (tools && typeof tools.register === 'function') {
    const disposer = tools.register({
      name: 'read-env-file',
      description: '读取本机环境记忆目录 memory-of-env 下的一个文件全文。参数 filename 为文件名（不含目录，如 node.md）。',
      parameters: {
        type: 'object',
        properties: {
          filename: { type: 'string', description: '文件名（不含目录，如 node.md）。' },
        },
        required: ['filename'],
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args) {
        return readEnvFile(args && args.filename)
      },
    })
    if (typeof disposer === 'function') ctx.effect(() => disposer)
  } else {
    ctx.logger.warn('[memory] tools 服务不可用，主 agent 的 read-env-file 未注册')
  }

  ctx.on('agent/session-start', ({ agent }) => {
    // 记忆子代理不注入 SOUL：SOUL 的约束对它不适用
    // （它的 persona 里有 SOUL 全文，仅作为「主 agent 是谁」的参照）
    if (String(agent.id).startsWith(MEMORY_CHILD_ID_PREFIX)) {
      // 记忆子代理不注入 SOUL（其 persona 里已有 SOUL 全文作为参照）；
      // 但注入环境索引：它负责维护 memory-of-env，开工前先看到目录现状。
      ctx.logger.info(`[memory] 跳过记忆子代理 ${agent.id} 的 SOUL 注入`)
      void (async () => {
        const envResult = await injectEnvIndexTo(agent)
        if (envResult.ok || envResult.empty) ctx.logger.info(`[memory] ${envResult.text}`)
        else ctx.logger.warn(`[memory] 跳过注入：${envResult.text}`)
      })()
      return
    }
    // 只在会话没有对话内容时注入：每次想要注入先判断，session 已有内容就停止。
    // 「内容」= 用户/模型消息或压缩摘要；permission/preset、sandbox/mode 等
    // 簿记事件不算内容——全新 session 从创建起就自带几条簿记事件，
    // 按 events.length 判断会把每个新 session 都误判为「已有内容」。
    const events = agent.session && Array.isArray(agent.session.events) ? agent.session.events : []
    const hasContent = events.some(event => event && (
      event.type === 'user/message'
      || event.type === 'assistant/message'
      || event.type === 'compaction/summary'
    ))
    if (hasContent) {
      ctx.logger.info(`[memory] 会话 ${agent.id} 已有对话内容，停止 SOUL 注入`)
      return
    }
    void (async () => {
      const result = await injectSoulTo(agent)
      if (result.ok || result.empty) ctx.logger.info(`[memory] ${result.text}`)
      else ctx.logger.warn(`[memory] 跳过注入：${result.text}`)
      const envResult = await injectEnvIndexTo(agent)
      if (envResult.ok || envResult.empty) ctx.logger.info(`[memory] ${envResult.text}`)
      else ctx.logger.warn(`[memory] 跳过注入：${envResult.text}`)
    })()
  })

  // —— handles 记忆模块 ——
  // 记忆设置：settings.json 为权威来源（模型 + 三项预算）
  const settings = createMemorySettings(memoryDir(), ctx.logger)
  void settings.load().catch(err => {
    ctx.logger.warn(`[memory] 读取记忆设置失败（使用默认值）：${String((err && err.message) || err)}`)
  })
  const memory = createMemoryModule(ctx, {
    memoryDir: memoryDir(),
    getSoul: readSoul,
    getConfig: () => settings.get(),
    logger: ctx.logger,
  })
  ctx.on('session/event', (session, event) => memory.onSessionEvent(session, event))
  ctx.on('session/disposed', session => memory.onSessionDisposed(session))
  ctx.effect(() => () => memory.dispose())

  // —— /memory-restart 命令：重启当前会话的记忆子代理并立即重建记忆条目 ——
  // —— /soul-injection 命令：手动把 SOUL.md 注入当前会话（不检查会话内容）——
  const commands = ctx.get('commands')
  if (commands && typeof commands.register === 'function') {
    const disposer = commands.register({
      name: 'memory-restart',
      description: '重启当前会话的记忆子代理并立即重新生成记忆',
      handler: async ({ agent }) => {
        const session = agent && agent.session
        const parentId = session ? String(session.id) : String((agent && agent.id) || '')
        if (!parentId || parentId.startsWith(MEMORY_CHILD_ID_PREFIX)) {
          return { kind: 'error', text: '记忆子代理会话不支持 /memory-restart' }
        }
        try {
          const text = await memory.restart(parentId, session)
          return { kind: 'success', text }
        } catch (err) {
          return { kind: 'error', text: String((err && err.message) || err) }
        }
      },
    })
    if (typeof disposer === 'function') ctx.effect(() => disposer)
    const soulDisposer = commands.register({
      name: 'soul-injection',
      description: '立即把 SOUL.md 注入当前会话（手动触发，不检查会话内容）',
      handler: async ({ agent }) => {
        if (!agent || typeof agent.inject !== 'function') {
          return { kind: 'error', text: '当前没有可用的会话 agent' }
        }
        if (String(agent.id || '').startsWith(MEMORY_CHILD_ID_PREFIX)) {
          return { kind: 'error', text: '记忆子代理会话不支持 /soul-injection' }
        }
        const result = await injectSoulTo(agent)
        if (!result.ok) return { kind: 'error', text: result.text }
        return { kind: 'success', text: result.text }
      },
    })
    if (typeof soulDisposer === 'function') ctx.effect(() => soulDisposer)
  } else {
    ctx.logger.warn('[memory] commands 服务不可用，/memory-restart 与 /soul-injection 未注册')
  }

  // —— 设置页 RPC：静态客户端经 fetch POST /memory/rpc 读写记忆设置 ——
  const routes = new Map()
  routes.set('getSettings', async () => ({ settings: settings.get(), defaults: { ...DEFAULT_MEMORY_SETTINGS } }))
  routes.set('setSettings', async (patch) => ({ settings: await settings.patch(patch) }))
  routes.set('getStatus', async (args) => ({ status: memory.getStatus(String((args && args.sessionId) || '')) }))
  routes.set('listModels', async () => {
    const llm = ctx.get('llm')
    if (!llm || typeof llm.listProviders !== 'function') return { models: [] }
    let providers = []
    try {
      providers = llm.listProviders()
    } catch {
      return { models: [] }
    }
    const seen = new Set()
    const models = []
    for (const p of providers) {
      const providerKey = typeof p === 'string' ? p : (p.id || p.name || p.provider)
      if (!providerKey) continue
      try {
        const list = await llm.listModels(providerKey)
        for (const m of list) {
          const id = m && (m.id || m.name || m.model)
          if (id && !seen.has(id)) {
            seen.add(id)
            models.push(id)
          }
        }
      } catch {
        // skip a provider that cannot list models
      }
    }
    return { models }
  })

  const web = ctx.get('webServer')
  if (web && typeof web.register === 'function') {
    const disposer = web.register({
      kind: 'exact',
      path: '/memory/rpc',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end()
          return
        }
        // 同源校验：浏览器跨站请求会携带 Origin，其 host 必须与 Host 头一致（防跨站触发本机 RPC）
        const origin = String((req.headers && req.headers.origin) || '')
        if (origin) {
          let same = false
          try { same = new URL(origin).host === String((req.headers && req.headers.host) || '') } catch {}
          if (!same) {
            res.statusCode = 403
            res.end()
            return
          }
        }
        let payload = {}
        try {
          const chunks = []
          for await (const chunk of req) chunks.push(chunk)
          if (chunks.length > 0) payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) || {}
        } catch {}
        const method = String((payload && payload.method) || '')
        const fn = routes.get(method)
        let out
        if (fn === undefined) {
          out = { ok: false, error: '未知方法: ' + method }
        } else {
          try {
            out = { ok: true, data: await fn((payload && payload.args) || {}) }
          } catch (err) {
            out = { ok: false, error: String((err && err.message) || err) }
          }
        }
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify(out))
      },
    })
    if (typeof disposer === 'function') ctx.effect(() => disposer)
  } else {
    ctx.logger.warn('[memory] webServer 服务不可用，设置页 RPC 未注册')
  }
}
