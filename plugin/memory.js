// dsh-memory handles 记忆模块 — 每个主 session 一个持续型记忆子代理
// 纯 ESM、无第三方依赖。数据流：
//   主 session 的 session/event firehose 见到 turn/end
//     → 把该 turn 的 surface 事件渲染成 XML（过滤合成注入）
//     → followup 追加给该 session 专属的记忆子代理
//     → 记忆子代理用 get-tool-result / update-handle 两个工具维护 handles.json
// 注入方向：agent/pre-step 瀑布在每轮第一步（step 1）的模型请求组装前，
//   把其他 session 新增的 handle 追加进该步骤的消息列表（只追加，不修改
//   已有上下文）——agent 开始本轮第一次行动之前即拿到近期记忆。
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { createHandlesStore } from './store.js'

const PLUGIN_NAME = 'dsh-memory'
/** 记忆子代理 session id 前缀。 */
export const MEMORY_CHILD_ID_PREFIX = 'memory:'

/** XML 转义：保证喂食内容不会被解析成标签。 */
function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/** 从内容块数组里提取纯文本（只取 text 块，reasoning/image 等跳过）。 */
function textOf(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/** 从 tool/result 事件数据里提取结果原文（含错误标记）。 */
function toolResultText(data) {
  const message = data && data.message
  const block = message && Array.isArray(message.content) ? message.content[0] : undefined
  const text = block && block.content ? textOf(block.content) : ''
  return block && block.isError ? `[错误] ${text}` : text
}

/**
 * 把一个 turn 的事件数组渲染成喂食 XML（按事件顺序混排）。
 * 只渲染 surface 事件；user/message 只取 source.kind === 'user'（合成注入全滤）。
 * 工具结果不渲染原文，只留自闭合占位，N 为 session 内从 1 递增的全局计数。
 * @param turnNumber - 本轮 turn 号。
 * @param events - 本 turn 的 session 事件（含 turn/start 与 turn/end）。
 * @param state - 该 session 的计数/结果状态 { nextResultN, results: Map }。
 * @returns { xml, changed }：xml 为喂食文本（无内容时为 null），changed 表示状态是否推进。
 */
export function renderTurnFeed(turnNumber, events, state) {
  const lines = []
  let hasContent = false
  for (const event of events) {
    switch (event.type) {
      case 'user/message': {
        const source = event.data && event.data.source
        if (!source || source.kind !== 'user') continue // 合成注入全滤掉
        const text = textOf(event.data.content)
        if (!text) continue
        hasContent = true
        lines.push('  <用户输入>', ...escapeXml(text).split('\n').map(l => `    ${l}`), '  </用户输入>')
        break
      }
      case 'assistant/message': {
        const text = textOf(event.data && event.data.message && event.data.message.content)
        if (!text) continue
        hasContent = true
        lines.push('  <模型输出>', ...escapeXml(text).split('\n').map(l => `    ${l}`), '  </模型输出>')
        break
      }
      case 'tool/call': {
        const name = event.data.name || ''
        const args = event.data.arguments || ''
        hasContent = true
        const rendered = args ? `${name} ${args}` : name
        lines.push('  <模型调用工具>', ...escapeXml(rendered).split('\n').map(l => `    ${l}`), '  </模型调用工具>')
        break
      }
      case 'tool/result': {
        const n = state.nextResultN++
        state.results.set(n, toolResultText(event.data))
        hasContent = true
        lines.push(`  <工具调用结果${n}/>`)
        break
      }
      default:
        break
    }
  }
  if (!hasContent) return { xml: null, changed: false }
  return {
    xml: `<turn${turnNumber}>\n${lines.join('\n')}\n</turn${turnNumber}>`,
    changed: true,
  }
}

/**
 * 组装记忆子代理的系统提示词（persona 段）。SOUL.md 全文嵌入 <主agent的角色>，
 * 作为「主 agent 是谁」的参照（记忆以主 agent 第一人称、性格一致）；
 * 这段是参照而非约束——SOUL 的规则不套用在记忆子代理身上。
 * @param soul - SOUL.md 当前内容（可能为空字符串）。
 * @param budgetSingleChar - 单条记忆的字符预算（来自记忆设置）。
 */
export function buildMemorySystemPrompt(soul, budgetSingleChar) {
  const roleBlock = soul
    ? `<主agent的角色>\n${soul}\n</主agent的角色>`
    : '<主agent的角色>\n(空)\n</主agent的角色>'
  return [
    '你是一个 agent 的记忆模块。你需要以这个 agent 的第一人称总结对话内容，形成它的长期记忆，并始终保持与它一致的性格与语气。',
    '',
    '工作方式：主对话每轮结束后，你会收到一条 <turnN> 消息，里面是该轮对话内容。',
    '你需要把其中的新信息总结进记忆，然后调用 update-handle 覆盖式更新完整记忆。',
    '没有新信息时不要调用工具。工具调用结果默认只给你占位符，只有当你判断',
    '该结果对记忆有关键价值时才调用 get-tool-result 取原文。',
    '',
    '环境记忆维护：memory-of-env 目录存放「用户本机环境」的记忆（主 agent 跑命令、',
    '查看文件时发现的本机环境事实）。喂食内容里提到本机环境信息时，你负责维护它：',
    '- 每个环境主题一个 .md 文件：front-matter（name/description）+ 详细描述，name 即文件名（不含 .md）。',
    '- INDEX.md 是目录索引：每项 = 序号 + name（文件名）+ description（一句话短描述），项间 --- 分隔。',
    '- 流程：先 read-env-file 查看现状，再 edit-env-file 精确修改；新主题先创建文件，再登记进 INDEX.md。',
    '没有发现新的环境信息时不要动这些文件。',
    '',
    roleBlock,
    '',
    '<你可以使用的tools>',
    '- get-tool-result：参数 N 是数字，返回主对话第 N 个工具调用的结果原文。',
    '  仅当 <工具调用结果N/> 占位处的内容对记忆有关键价值时使用。',
    '- update-handle：参数 content 是你最新的完整压缩记忆字符串。',
    '  每次都是覆盖式更新整个记忆，不是增量追加。',
    `  content 的总长度不能超过 ${budgetSingleChar} 字符。`,
    '- read-env-file：参数 filename（如 node.md），返回 memory-of-env 下该文件全文。',
    '- edit-env-file：参数 filename/oldText/newText，把文件里唯一精确匹配的 oldText 替换为 newText；',
    '  文件不存在时 oldText 传空字符串、newText 传完整内容，即创建新文件。',
    '  注意：filename 只能使用 ASCII 字符（如 node.md、git-state.md），中文等非 ASCII 文件名会被拒绝。',
    '</你可以使用的tools>',
  ].join('\n')
}

/**
 * 组装 handles 注入块。
 * @param contents - 按新到旧排列的 content 数组。
 * @param withNote - 是否带「太旧」提示（非新 session 且 handle 被淘汰时）。
 * @returns XML 文本；contents 为空时返回 null。
 */
export function buildInjectionMessage(contents, withNote) {
  if (!Array.isArray(contents) || contents.length === 0) return null
  const items = contents.map((content, i) => [
    `  <第${i + 1}条>`,
    ...String(content).split('\n').map(line => `    ${line}`),
    `  </第${i + 1}条>`,
  ].join('\n'))
  const note = withNote
    ? '  <p>此session已经长时间没有被用户使用过，将注入全部近期记忆</p>'
    : ''
  return `<近期记忆>\n${note}${note ? '\n' : ''}${items.join('\n')}\n</近期记忆>`
}

/** 判断 session 是否已有对话内容（真人输入或模型回复都算）。 */
function hasConversationContent(session) {
  const events = session && Array.isArray(session.events) ? session.events : []
  return events.some(event =>
    (event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'user')
    || event.type === 'assistant/message')
}

/** 构造注入用的 user 消息（plugin 来源，供 agent.inject / followup 共用）。 */
function makeInjectedMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'plugin', plugin: PLUGIN_NAME },
  }
}

/**
 * 创建 handles 记忆模块。
 * @param ctx - 宿主平面 context。
 * @param options - { memoryDir, getSoul, getConfig, logger }；
 *   getSoul 为异步函数，返回 SOUL.md 当前内容；
 *   getConfig 为同步函数，返回 { model, budgetChar, budgetSingleChar, budgetSession }
 *   （记忆设置；缺省时用内置默认）。
 */
export function createMemoryModule(ctx, { memoryDir, getSoul, getConfig, logger }) {
  const store = createHandlesStore(resolve(memoryDir, 'handles.json'), logger, () => {
    const config = typeof getConfig === 'function' ? getConfig() : null
    return {
      budgetChar: config && config.budgetChar,
      budgetSingleChar: config && config.budgetSingleChar,
      budgetSession: config && config.budgetSession,
    }
  })

  // 环境记忆目录：memory-docs/memory-of-env（多个 md 文件 + INDEX.md 索引）
  const envDir = resolve(memoryDir, 'memory-of-env')

  /**
   * 校验环境记忆文件名并解析为 memory-of-env 内的绝对路径。
   * 只接受纯文件名（字母/数字/下划线/点/连字符 + .md），无目录分隔符，
   * resolve 不会逃出 envDir，防止路径穿越。
   * @param filename - 文件名（不含目录）。
   * @returns 绝对路径。
   */
  function envFileTarget(filename) {
    const name = String(filename || '').trim()
    if (!/^[A-Za-z0-9_.\-]+\.md$/.test(name)) {
      throw new Error(`环境记忆文件名非法：${name || '(空)'}（只允许 memory-of-env 下的 .md 文件，如 node.md）`)
    }
    return resolve(envDir, name)
  }

  // 主 session id → 记忆状态
  const sessionStates = new Map()
  // 记忆子代理自己的 session id 集合（防递归）
  const childIds = new Set()

  /**
   * 取（或懒创建）主 session 的记忆状态。
   * @param sessionId - 主 session id。
   */
  function stateFor(sessionId) {
    let state = sessionStates.get(sessionId)
    if (!state) {
      state = {
        nextResultN: 1,
        results: new Map(),
        childHandle: undefined,
        childCreating: false,
        // 子代理存活状态：busy = 正在跑一轮喂食（子代理自己的 turn/start~turn/end 之间），
        // broken = 最近一次喂食失败（下次喂食会走 create→resume 兜底自愈）。
        busy: false,
        broken: false,
      }
      sessionStates.set(sessionId, state)
    }
    return state
  }

  /**
   * 懒创建该主 session 的记忆子代理。
   * @param parentId - 主 session id。
   */
  async function ensureMemoryChild(parentId) {
    const state = stateFor(parentId)
    if (state.childHandle) return state.childHandle
    if (state.childCreating) {
      // 等同一个创建 Promise 完成（简化：用轮询式等待避免额外状态机，创建很快）。
      while (!state.childHandle && state.childCreating) {
        await new Promise(ok => setTimeout(ok, 50))
      }
      return state.childHandle
    }
    state.childCreating = true
    try {
      const childId = `${MEMORY_CHILD_ID_PREFIX}${parentId}`
      childIds.add(childId)
      // SOUL.md 与单条预算、模型在创建子代理时实时读取（来自记忆设置）
      const soulText = await getSoul()
      const config = typeof getConfig === 'function' ? getConfig() : null
      const model = config && typeof config.model === 'string' && config.model.trim()
        ? config.model.trim()
        : 'deepseek-v4-flash'
      const budgetSingleChar = Number.isInteger(config && config.budgetSingleChar) && config.budgetSingleChar >= 1
        ? config.budgetSingleChar
        : 200
      const agentOptions = { provider: 'deepseek-official', model }
      const setup = (agentCtx) => {
        // 记忆模块系统提示词：以 scoped persona 形式注入，仅对该子代理生效
        const prompt = agentCtx.get('systemPrompt')
        if (!prompt || typeof prompt.section !== 'function') {
          throw new Error('dsh-memory: 记忆子代理需要 systemPrompt 服务')
        }
        prompt.section({ name: 'deployment:persona', order: 0, text: buildMemorySystemPrompt(soulText, budgetSingleChar) })
        const tools = agentCtx.get('tools')
        if (!tools || typeof tools.register !== 'function') {
          throw new Error('dsh-memory: 记忆子代理需要 tools 服务')
        }
        // 只暴露两个记忆工具：先清掉继承的全局工具，再注册本域工具
        if (typeof tools.restrict === 'function') {
          tools.restrict({ allow: [] })
        }
        tools.register({
          name: 'get-tool-result',
          description: '返回主对话第 N 个工具调用的结果原文。仅当喂给你的 <工具调用结果N/> 占位处的内容对记忆有关键价值时才调用。',
          parameters: {
            type: 'object',
            properties: {
              n: { type: 'number', description: '工具调用结果的编号（对应 <工具调用结果N/> 里的 N）。' },
            },
            required: ['n'],
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: String(value) }],
          },
          async execute(args) {
            const n = Number(args && args.n)
            if (!Number.isInteger(n) || n < 1) throw new Error(`get-tool-result: N 必须是正整数，收到 ${JSON.stringify(args && args.n)}`)
            const text = state.results.get(n)
            if (typeof text !== 'string') throw new Error(`get-tool-result: 没有第 ${n} 个工具调用结果`)
            return text
          },
        })
        tools.register({
          name: 'update-handle',
          description: '把你的最新完整压缩记忆写入记忆库。参数 content 是覆盖式更新后的完整记忆字符串（不是增量追加）。',
          parameters: {
            type: 'object',
            properties: {
              content: { type: 'string', description: '覆盖式更新后的完整记忆字符串。' },
            },
            required: ['content'],
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: String(value) }],
          },
          async execute(args) {
            const content = args && args.content
            if (typeof content !== 'string' || content.trim() === '') {
              throw new Error('update-handle: content 必须是非空字符串')
            }
            const entry = await store.update(parentId, content)
            return `记忆已更新（${entry.hash}）`
          },
        })
        tools.register({
          name: 'read-env-file',
          description: '读取 memory-of-env 目录下的一个环境记忆文件全文。参数 filename 为文件名（不含目录，如 node.md）。',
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
            const target = envFileTarget(args && args.filename)
            let text
            try {
              text = await readFile(target, 'utf8')
            } catch (err) {
              if (err && err.code === 'ENOENT') {
                throw new Error(`read-env-file: ${String((args && args.filename) || '')} 不存在（先看 INDEX.md 确认文件名）`)
              }
              throw new Error(`read-env-file: 读取失败：${String((err && err.message) || err)}`)
            }
            return text
          },
        })
        tools.register({
          name: 'edit-env-file',
          description: '编辑 memory-of-env 目录下的一个环境记忆文件（与主对话 edit 工具语义一致）：文件存在时把其中唯一精确匹配的 oldText 替换为 newText；文件不存在时 oldText 传空字符串、newText 传完整内容，即创建新文件。filename 为文件名（不含目录，如 node.md）。',
          parameters: {
            type: 'object',
            properties: {
              filename: { type: 'string', description: '文件名（不含目录，如 node.md）。' },
              oldText: { type: 'string', description: '要替换的原文（须与文件内容精确匹配且唯一）；创建新文件时传空字符串。' },
              newText: { type: 'string', description: '替换后的新文本；创建新文件时为完整文件内容。' },
            },
            required: ['filename', 'oldText', 'newText'],
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: String(value) }],
          },
          async execute(args) {
            const filename = String((args && args.filename) || '')
            const oldText = typeof (args && args.oldText) === 'string' ? args.oldText : ''
            const newText = typeof (args && args.newText) === 'string' ? args.newText : ''
            const target = envFileTarget(filename)
            let text
            try {
              text = await readFile(target, 'utf8')
            } catch (err) {
              if (err && err.code === 'ENOENT') {
                // 创建新文件：oldText 必须为空、newText 为完整内容
                if (oldText !== '') {
                  throw new Error(`edit-env-file: ${filename} 不存在；创建新文件请把 oldText 传空字符串、newText 传完整内容`)
                }
                if (newText.trim() === '') {
                  throw new Error(`edit-env-file: 新建 ${filename} 时 newText 不能为空`)
                }
                await writeFile(target, newText, 'utf8')
                return `已创建 ${filename}（${newText.length} 字符）`
              }
              throw new Error(`edit-env-file: 读取失败：${String((err && err.message) || err)}`)
            }
            if (oldText === '') {
              throw new Error(`edit-env-file: ${filename} 已存在；oldText 必须非空且与文件内容精确匹配`)
            }
            const index = text.indexOf(oldText)
            if (index < 0) {
              throw new Error(`edit-env-file: 在 ${filename} 里找不到 oldText（请先 read-env-file 确认原文）`)
            }
            if (text.indexOf(oldText, index + 1) >= 0) {
              throw new Error(`edit-env-file: oldText 在 ${filename} 里出现多次，请提供更长的唯一上下文`)
            }
            const updated = text.slice(0, index) + newText + text.slice(index + oldText.length)
            await writeFile(target, updated, 'utf8')
            return `已编辑 ${filename}`
          },
        })
      }
      // 记忆子代理用设置里选择的模型（provider 固定 deepseek-official，不跟随主对话模型）。
      // 旧子代理的会话日志是持久化的：同 id 再次 create 会被持久化层拒绝
      // （"persisted state already owns this identity"），此时改用 resume 把
      // 持久化会话接回新 agent（插件重载/版本更换后自动恢复的关键路径）。
      let handle
      try {
        handle = await ctx.agents.create({
          sessionId: childId,
          meta: {
            origin: 'subagent',
            parentSession: parentId,
          },
          agentOptions,
          setup,
        })
      } catch (createErr) {
        if (typeof ctx.agents.resume !== 'function') throw createErr
        logger.info(`[memory] 创建 ${childId} 被拒（${String((createErr && createErr.message) || createErr)}），改为 resume 恢复其持久化会话`)
        try {
          handle = await ctx.agents.resume({ resumeSessionId: childId, agentOptions, setup })
        } catch (resumeErr) {
          throw new Error(`记忆子代理 ${childId} 创建失败：${String((createErr && createErr.message) || createErr)}；resume 也失败：${String((resumeErr && resumeErr.message) || resumeErr)}`)
        }
      }
      state.childHandle = handle
      logger.info(`[memory] 已为主会话 ${parentId} 接回记忆子代理 ${childId}`)
      return handle
    } finally {
      state.childCreating = false
    }
  }

  /**
   * /memory-restart：重启该主 session 的记忆子代理并立即重建记忆条目。
   * 流程：等在途创建结束 → 销毁旧子代理（含自己持有的句柄）→ 清空喂食状态
   * （工具结果占位 N 重新编号）→ 立刻重建子代理（旧子代理的会话日志是持久化的，
   * ensureMemoryChild 会自动走 resume 接回同一会话）→ 立即生成该 session 的
   * handle（缺失时先建空条目）→ 把完整对话历史作为一条喂食发给新子代理，
   * 让它马上调用 update-handle 覆盖写入最新记忆。
   * @param parentId - 主 session id。
   * @param parentSession - 主 session 对象（可选；有 events 时才喂历史）。
   * @returns 人类可读的结果描述。
   */
  async function restart(parentId, parentSession) {
    const childId = `${MEMORY_CHILD_ID_PREFIX}${parentId}`
    const state = stateFor(parentId)
    // 1. 等潜在的在途创建完成（避免与旧创建并发抢同一个 session id）
    while (state.childCreating) {
      await new Promise(ok => setTimeout(ok, 50))
    }
    // 2. 销毁旧子代理
    if (state.childHandle) {
      const old = state.childHandle
      state.childHandle = undefined
      try {
        await old.dispose()
        logger.info(`[memory] /memory-restart：已销毁旧记忆子代理 ${childId}`)
      } catch (err) {
        logger.warn(`[memory] /memory-restart：销毁旧记忆子代理失败：${String((err && err.message) || err)}`)
      }
    }
    // 3. 清空喂食状态：工具结果占位从 1 重新编号，映射重置，存活状态复位
    state.nextResultN = 1
    state.results = new Map()
    state.busy = false
    state.broken = false
    // 4. 注册表里若还挂着同 id 的存量 agent（旧版本残留、不属于当前实例）→ 无法替换
    if (typeof ctx.agents.get === 'function' && ctx.agents.get(childId)) {
      throw new Error(`旧记忆子代理 ${childId} 仍在注册表中且不属于当前插件实例，无法重启（请重启 dsh web 后再试）`)
    }
    // 5. 立刻重建子代理
    const handle = await ensureMemoryChild(parentId)
    // 6. 立即生成该 session 的新 handle：缺失时先建一条空条目
    await store.recordInjected(parentId, [])
    // 7. 立即喂完整对话历史，让新子代理马上整理出最新记忆
    const events = parentSession && Array.isArray(parentSession.events) ? parentSession.events : []
    let lastTurn = 1
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      if (ev && ev.type === 'turn/end' && ev.data && typeof ev.data.turn === 'number') {
        lastTurn = ev.data.turn
        break
      }
    }
    const { xml } = renderTurnFeed(lastTurn, events, state)
    let fed = false
    if (xml) {
      try {
        handle.agent.followup({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: [
            '<记忆重启>',
            '  你刚刚被重启。请根据下面的完整对话内容，立即整理出该 session 的最新完整记忆，',
            '  并调用 update-handle 覆盖写入；没有值得记住的新内容时无需调用。',
            '  注意：本消息之前的旧对话里出现的 <工具调用结果N/> 占位全部失效，',
            '  只使用下面重新编号的占位，需要原文时用 get-tool-result 按新编号取。',
            xml,
            '</记忆重启>',
          ].join('\n') }],
          source: { kind: 'plugin', plugin: PLUGIN_NAME },
        })
        fed = true
        logger.info(`[memory] /memory-restart：已向 ${childId} 喂食完整对话历史`)
      } catch (err) {
        // 重建后的首轮喂食失败：标记异常并丢弃句柄，下次喂食自动恢复
        state.broken = true
        state.busy = false
        const dead = state.childHandle
        state.childHandle = undefined
        if (dead) {
          try { await dead.dispose() } catch { /* 已死则忽略 */ }
        }
        throw new Error(`记忆子代理已重建，但喂食失败（下次喂食会自动恢复）：${String((err && err.message) || err)}`)
      }
    }
    return `记忆子代理 ${childId} 已重启，handle 已重建${fed ? '，正在根据当前对话重新整理记忆' : ''}`
  }

  /**
   * 计算本 session 本轮第一步应注入的近期记忆块（agent/pre-step 路径）。
   * 比对当前 session 的 injected 哈希集合与 handles.json 当前的哈希集合
   * （跳过自己）——有差异说明用户在其他 session 聊过，返回缺失 handle 的
   * `<近期记忆>` 块并异步记账；当前 session 没有 handle 时：先建一个
   * content 为空的 handle 并记下全部哈希，再全量返回（「有对话内容但
   * handle 被淘汰」的太旧会话额外带 `<p>` 提示）；无内容返回 null。
   * 记账之外多一步：injected 里若含已不在 handles 中的过期哈希（对应
   * handle 被更新或被挤掉），即使没有新哈希也触发一次记账，让 store
   * 把过期哈希清掉，防止 injected 无限增长。
   * @param sessionId - 进入新轮第一步的 session id。
   * @param session - 该 session 对象（判断「太旧」用）。
   * @param doc - handles 文档（peek 缓存或刚 load）。
   */
  function planInjection(sessionId, session, doc) {
    const own = doc.handles.find(item => item && item.title === sessionId)
    const others = doc.handles.filter(item => item && item.title !== sessionId)
    if (own) {
      // 有 handle：差量注入
      const ownInjected = Array.isArray(own.injected) ? own.injected : []
      const known = new Set(ownInjected)
      const missing = others.filter(item => !known.has(item.hash))
      // 过期哈希：injected 里有、但当前 handles 里已不存在（被更新或被挤掉）
      const liveHashes = new Set(doc.handles.map(item => item && item.hash))
      const hasStale = ownInjected.some(hash => !liveHashes.has(hash))
      if (missing.length > 0 || hasStale) {
        void store.recordInjected(sessionId, missing.map(item => item.hash)).catch(err => {
          logger.warn(`[memory] 记录已注入哈希失败（${sessionId}）：${String((err && err.message) || err)}`)
        })
      }
      const contents = missing
        .map(item => item.content)
        .filter(content => typeof content === 'string' && content.trim() !== '')
      return contents.length > 0 ? buildInjectionMessage(contents, false) : null
    }
    // 没有 handle：全新对话或太旧，全量注入 + 立刻建空 handle
    const stale = hasConversationContent(session)
    void store.recordInjected(sessionId, others.map(item => item.hash)).catch(err => {
      logger.warn(`[memory] 建立空 handle 失败（${sessionId}）：${String((err && err.message) || err)}`)
    })
    const contents = others
      .map(item => item.content)
      .filter(content => typeof content === 'string' && content.trim() !== '')
    return contents.length > 0 ? buildInjectionMessage(contents, stale) : null
  }

  // —— handles 注入：agent/pre-step 瀑布 ——
  // 每轮第一步（step 1）的模型请求组装前，把其他 session 新增的 handle 追加进
  // 该步骤的消息列表（只追加，不修改已有上下文），保证 agent 开始本轮第一次
  // 行动之前就拿到近期记忆。不监听 turn/start（其后的 inbox claim 是同步的，
  // 微任务注入必然落在 claim 之后、被排到第二步才可见）；也不在轮末注入。
  // 下游（compaction / plan-mode 等）否决该步骤（reject）时原样放行。
  const disposePreStep = typeof ctx.on === 'function'
    ? ctx.on('agent/pre-step', async (payload, next) => {
        const decision = await next()
        const { agent, messages, step, signal } = payload || {}
        const sessionId = String((agent && agent.id) || '')
        if (decision.kind !== 'enter') return decision
        if (signal && typeof signal.throwIfAborted === 'function') signal.throwIfAborted()
        if (step !== 1) return decision
        if (!sessionId || sessionId.startsWith(MEMORY_CHILD_ID_PREFIX)) return decision
        // handles 只注入主 agent：任何子 agent（meta.origin='subagent'，含其他插件
        // 派发的子代理与 fork）都不注入——避免无关记忆注入、也避免为子代理建空 handle。
        const sessionMeta = agent && agent.session && agent.session.meta
        if (sessionMeta && sessionMeta.origin === 'subagent') return decision
        if (!Array.isArray(messages) || messages.length === 0) return decision
        let doc = store.peek()
        if (!doc) {
          try {
            doc = await store.load()
          } catch (err) {
            logger.warn(`[memory] 注入前读取 handles 失败（${sessionId}）：${String((err && err.message) || err)}`)
            return decision
          }
        }
        const text = planInjection(sessionId, agent.session, doc)
        if (!text) return decision
        if (!Array.isArray(decision.messages)) return decision
        logger.info(`[memory] 已向 ${sessionId} 第 ${step} 步追加注入近期记忆`)
        return { kind: 'enter', messages: [...decision.messages, makeInjectedMessage(text)] }
      })
    : undefined

  /**
   * session/event 入口：跟踪 turn 边界，turn/end 时喂食记忆子代理。
   * （近期记忆注入改由 agent/pre-step 瀑布处理，不再监听 turn/start。）
   * @param session - 发出事件的 session。
   * @param event - 追加的 session 事件。
   */
  function onSessionEvent(session, event) {
    if (!session || !event) return
    const sessionId = String(session.id)
    // 记忆只服务主 agent：任何子 agent 会话（meta.origin='subagent'）都不喂食、
    // 不建记忆子代理——否则子代理的对话会被写成 handles、污染记忆库。
    const sessionMeta = session.meta
    if (sessionMeta && sessionMeta.origin === 'subagent') return
    // 记忆子代理自己的日志不喂也不注入；但它的 turn 边界是权威事件流，
    // 用来跟踪对应主 session 的「运行中」状态（followup 返回 void，无 Promise 可等）。
    if (childIds.has(sessionId) || sessionId.startsWith(MEMORY_CHILD_ID_PREFIX)) {
      if (sessionId.startsWith(MEMORY_CHILD_ID_PREFIX)) {
        const parentId = sessionId.slice(MEMORY_CHILD_ID_PREFIX.length)
        const pstate = sessionStates.get(parentId)
        if (pstate) {
          if (event.type === 'turn/start') pstate.busy = true
          else if (event.type === 'turn/end') pstate.busy = false
        }
      }
      return
    }
    const state = stateFor(sessionId)
    const turnBuffer = state.turnBuffer ?? (state.turnBuffer = { turn: null, events: [] })

    switch (event.type) {
      case 'turn/start': {
        // 新一轮开始（防御：上一轮若没闭合则丢弃半轮）
        // 近期记忆注入不在 turn/start 做：其后的 inbox claim 是同步的，
        // 微任务注入必然落在 claim 之后，本轮第一步看不到；改由
        // agent/pre-step 在第一步模型请求组装前追加（见上方 disposePreStep）。
        turnBuffer.turn = event.data && event.data.turn
        turnBuffer.events = []
        break
      }
      case 'turn/end': {
        const turn = turnBuffer.turn
        const events = turnBuffer.events
        turnBuffer.turn = null
        turnBuffer.events = []
        if (turn === null || turn === undefined || events.length === 0) return
        const { xml } = renderTurnFeed(turn, events, state)
        if (!xml) return
        void (async () => {
          try {
            const handle = await ensureMemoryChild(sessionId)
            handle.agent.followup({
              id: randomUUID(),
              role: 'user',
              content: [{ type: 'text', text: xml }],
              source: { kind: 'plugin', plugin: PLUGIN_NAME },
            })
            state.broken = false
            logger.info(`[memory] 已向 ${sessionId} 的记忆子代理追加 <turn${turn}> 喂食`)
          } catch (err) {
            // 喂食失败（子代理已死等）：标记异常，丢弃死句柄并尝试 dispose，
            // 下次喂食 ensureMemoryChild 会走 create→resume 兜底自愈。
            state.broken = true
            state.busy = false
            const dead = state.childHandle
            state.childHandle = undefined
            if (dead) {
              try { await dead.dispose() } catch { /* 已死则忽略 */ }
            }
            logger.warn(`[memory] 喂食记忆子代理失败（${sessionId}）：${String((err && err.message) || err)}`)
          }
        })()
        break
      }
      case 'user/message':
      case 'assistant/message':
      case 'tool/call':
      case 'tool/result': {
        if (turnBuffer.turn === null || turnBuffer.turn === undefined) return // 半轮（插件中途加载）
        turnBuffer.events.push(event)
        break
      }
      default:
        break
    }
  }

  /**
   * session/disposed 入口：主 session 结束时清理对应记忆子代理与状态。
   * @param session - 离开 store 的 session。
   */
  function onSessionDisposed(session) {
    if (!session) return
    const sessionId = String(session.id)
    if (childIds.has(sessionId)) {
      // 记忆子代理自己的 session 结束（我们 dispose 它时触发）：只清标记
      childIds.delete(sessionId)
      return
    }
    const state = sessionStates.get(sessionId)
    if (!state) return
    sessionStates.delete(sessionId)
    if (state.childHandle) {
      const handle = state.childHandle
      state.childHandle = undefined
      void handle.dispose().catch(err => {
        logger.warn(`[memory] 清理 ${sessionId} 的记忆子代理失败：${String((err && err.message) || err)}`)
      })
    }
  }

  /**
   * 该主 session 记忆子代理的存活状态（底部状态栏只读读数用）：
   * - none：本插件实例尚未为该 session 创建过子代理（客户端不显示）
   * - running：子代理正在跑一轮喂食（其自身 turn/start~turn/end 之间）
   * - idle：子代理存活且空闲
   * - error：最近一次喂食失败，或注册表里已找不到该子代理（下次喂食自动恢复）
   * @param parentId - 主 session id。
   * @returns { state } 三态 + none。
   */
  function getStatus(parentId) {
    const state = sessionStates.get(String(parentId))
    if (!state) return { state: 'none' }
    const childId = `${MEMORY_CHILD_ID_PREFIX}${parentId}`
    const inRegistry = typeof ctx.agents.get === 'function' ? Boolean(ctx.agents.get(childId)) : Boolean(state.childHandle)
    if (state.broken) return { state: 'error' }
    if (!state.childHandle) return { state: 'none' }
    if (!inRegistry) return { state: 'error' }
    return { state: state.busy ? 'running' : 'idle' }
  }

  /** 插件卸载清理：注销 pre-step 监听、dispose 所有记忆子代理，清空内存状态。 */
  function dispose() {
    if (typeof disposePreStep === 'function') disposePreStep()
    for (const [sessionId, state] of sessionStates) {
      if (state.childHandle) {
        void state.childHandle.dispose().catch(() => {})
      }
      sessionStates.delete(sessionId)
    }
    childIds.clear()
  }

  return { onSessionEvent, onSessionDisposed, restart, dispose, store, getStatus }
}
