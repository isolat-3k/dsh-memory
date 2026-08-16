// dsh-memory 插件冒烟测试（一次性验证脚本，可删除）：
// 用 mock ctx 验证 host.js 的 SOUL.md 注入行为，以及 memory.js 的
// turn 喂食渲染、系统提示词组装和 store.js 的 handles.json 读写。
// 运行：node smoke-test.mjs
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const { apply } = await import('./plugin/host.js')
const { renderTurnFeed, buildMemorySystemPrompt, buildInjectionMessage, createMemoryModule } = await import('./plugin/memory.js')
const { simpleHash, createHandlesStore } = await import('./plugin/store.js')
const { createMemorySettings, DEFAULT_MEMORY_SETTINGS, validateMemorySettings } = await import('./plugin/settings.js')

function makeHarness() {
  const listeners = new Map()
  const log = { info: [], warn: [] }
  const ctx = {
    on(event, cb) { listeners.set(event, cb) },
    effect(fn) { fn() }, // 只运行，不跟踪清理（测试用）
    get: () => undefined, // webServer/llm 等宿主服务在测试中不存在
    logger: {
      info: (...a) => log.info.push(a.join(' ')),
      warn: (...a) => log.warn.push(a.join(' ')),
    },
  }
  apply(ctx)
  return {
    startSession: () => {
      const injected = []
      const agent = { inject: (msg) => injected.push(msg), session: { events: [] } }
      listeners.get('agent/session-start')({ agent, source: 'startup' })
      return injected
    },
    listeners,
    log,
  }
}

// 等注入的异步读取完成
const tick = () => sleep(30)

// 用例 1：SOUL.md 为空 → 跳过注入并记录 info
{
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-'))
  await writeFile(join(dir, 'SOUL.md'), '   \n  ')
  process.env.DSH_MEMORY_DOCS_DIR = dir
  const h = makeHarness()
  const injected = h.startSession()
  await tick()
  assert.equal(injected.length, 0, '空 SOUL.md 不应注入')
  assert.ok(h.log.info.some(line => line.includes('为空')), '应记录“为空”日志')
  await rm(dir, { recursive: true, force: true })
}

// 用例 2：SOUL.md 有内容 → 注入一次，内容与来源正确
{
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-'))
  await writeFile(join(dir, 'SOUL.md'), '记住：用户喜欢 TypeScript。\n偏好中文交流。')
  process.env.DSH_MEMORY_DOCS_DIR = dir
  const h = makeHarness()
  const injected = h.startSession()
  await tick()
  assert.equal(injected.length, 1, '应注入一条消息')
  const msg = injected[0]
  assert.equal(msg.content[0].type, 'text')
  assert.ok(msg.content[0].text.includes('记住：用户喜欢 TypeScript。'), '注入内容应包含 SOUL.md 原文')
  assert.deepEqual(msg.source, { kind: 'plugin', plugin: 'dsh-memory' })
  await rm(dir, { recursive: true, force: true })
}

// 用例 3：SOUL.md 缺失 → 记录 warn，不注入
{
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-'))
  process.env.DSH_MEMORY_DOCS_DIR = join(dir, 'no-such-dir')
  const h = makeHarness()
  const injected = h.startSession()
  await tick()
  assert.equal(injected.length, 0, '文件缺失不应注入')
  assert.ok(h.log.warn.some(line => line.includes('读取')), '应记录读取失败 warn')
  await rm(dir, { recursive: true, force: true })
}

// 用例 3.5：记忆子代理（id 前缀 memory:）跳过 SOUL 注入；普通子代理不受影响
{
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-'))
  await writeFile(join(dir, 'SOUL.md'), '人设内容')
  process.env.DSH_MEMORY_DOCS_DIR = dir
  const h = makeHarness()
  // 记忆子代理：不注入
  const childInjected = []
  h.listeners.get('agent/session-start')({
    agent: { id: 'memory:parent-1', inject: msg => childInjected.push(msg) },
    source: 'startup',
  })
  // 普通子代理：正常注入
  const normalInjected = []
  h.listeners.get('agent/session-start')({
    agent: { id: 'subagent-child-1', inject: msg => normalInjected.push(msg), session: { events: [] } },
    source: 'startup',
  })
  await tick()
  assert.equal(childInjected.length, 0, '记忆子代理不应注入 SOUL')
  assert.equal(normalInjected.length, 1, '普通子代理应正常注入 SOUL')
  await rm(dir, { recursive: true, force: true })
}

// 用例 3.6：会话已有内容 → 停止注入（resume/compact 后不重复注入 SOUL）
{
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-'))
  await writeFile(join(dir, 'SOUL.md'), '人设内容')
  process.env.DSH_MEMORY_DOCS_DIR = dir
  const h = makeHarness()
  const injected = []
  h.listeners.get('agent/session-start')({
    agent: {
      id: 'main-1',
      session: { events: [{ type: 'user/message', data: { content: [{ type: 'text', text: '旧内容' }] } }] },
      inject: msg => injected.push(msg),
    },
    source: 'resume',
  })
  await tick()
  assert.equal(injected.length, 0, '会话已有内容时不应注入 SOUL')
  assert.ok(h.log.info.some(line => line.includes('停止 SOUL 注入')), '应记录“停止注入”日志')
  await rm(dir, { recursive: true, force: true })
}

// 用例 3.7：全新 session 只带簿记事件（permission/sandbox/approval）→ 正常注入
{
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-'))
  await writeFile(join(dir, 'SOUL.md'), '人设内容')
  process.env.DSH_MEMORY_DOCS_DIR = dir
  const h = makeHarness()
  const injected = []
  h.listeners.get('agent/session-start')({
    agent: {
      id: 'fresh-1',
      session: { events: [
        { type: 'permission/preset', seq: 0, time: 1, data: { preset: 'workspace-write' } },
        { type: 'sandbox/mode', seq: 1, time: 2, data: { mode: 'workspace-write' } },
        { type: 'approval/policy', seq: 2, time: 3, data: { policy: 'ask' } },
      ] },
      inject: msg => injected.push(msg),
    },
    source: 'startup',
  })
  await tick()
  assert.equal(injected.length, 1, '只有簿记事件的全新 session 应正常注入 SOUL')
  await rm(dir, { recursive: true, force: true })
}

// 用例 4：turn 喂食渲染——过滤合成注入、工具结果只留占位、N 全局递增
{
  const state = { nextResultN: 1, results: new Map() }
  const events = [
    { type: 'turn/start', data: { turn: 7 } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '帮我读 a.txt' }], source: { kind: 'user' } } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'SOUL 注入' }], source: { kind: 'plugin', plugin: 'dsh-memory' } } }, // 应滤掉
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好的喵~' }] } } },
    { type: 'tool/call', data: { name: 'read', arguments: '{"file_path":"a.txt"}' } },
    { type: 'tool/result', data: { message: { content: [{ type: 'tool-result', content: [{ type: 'text', text: '文件内容xxx' }] }] } } },
    { type: 'turn/end', data: { turn: 7 } },
  ]
  const { xml } = renderTurnFeed(7, events, state)
  assert.ok(xml, '应渲染出 XML')
  assert.ok(xml.startsWith('<turn7>'), 'XML 应以 <turn7> 开头')
  assert.ok(xml.includes('<用户输入>') && xml.includes('帮我读 a.txt'), '应包含真人用户输入')
  assert.ok(!xml.includes('SOUL 注入'), '合成注入应被滤掉')
  assert.ok(xml.includes('<模型输出>') && xml.includes('好的喵~'), '应包含模型输出')
  assert.ok(xml.includes('<模型调用工具>') && xml.includes('read {"file_path":"a.txt"}'), '应包含工具调用原文')
  assert.ok(xml.includes('<工具调用结果1/>'), '第一个工具结果应为占位 1')
  assert.ok(!xml.includes('文件内容xxx'), '工具结果原文不应出现在 XML 里')
  assert.equal(state.results.get(1), '文件内容xxx', '结果原文应存入映射 N=1')

  // 第二个 turn：N 继续递增
  const events2 = [
    { type: 'turn/start', data: { turn: 8 } },
    { type: 'tool/call', data: { name: 'grep', arguments: '{"pattern":"x"}' } },
    { type: 'tool/result', data: { message: { content: [{ type: 'tool-result', content: [{ type: 'text', text: 'matched' }] }] } } },
    { type: 'turn/end', data: { turn: 8 } },
  ]
  const { xml: xml2 } = renderTurnFeed(8, events2, state)
  assert.ok(xml2.includes('<工具调用结果2/>'), '第二个结果应为占位 2（N 跨 turn 递增）')
  assert.equal(state.results.get(2), 'matched')
}

// 用例 5：XML 转义 + 空 turn 不产出
{
  const state = { nextResultN: 1, results: new Map() }
  const events = [
    { type: 'turn/start', data: { turn: 9 } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'a < b && c > d' }], source: { kind: 'user' } } },
    { type: 'turn/end', data: { turn: 9 } },
  ]
  const { xml } = renderTurnFeed(9, events, state)
  assert.ok(xml.includes('a &lt; b &amp;&amp; c &gt; d'), '特殊字符应被 XML 转义')
  assert.ok(!xml.includes('< b'), '未转义的 < 不应出现')

  const emptyEvents = [
    { type: 'turn/start', data: { turn: 10 } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '注入' }], source: { kind: 'plugin', plugin: 'x' } } },
    { type: 'turn/end', data: { turn: 10 } },
  ]
  const { xml: emptyXml } = renderTurnFeed(10, emptyEvents, state)
  assert.equal(emptyXml, null, '只有合成注入的 turn 不应产出喂食')
}

// 用例 6：系统提示词包含角色块、工具描述与单条预算
{
  const prompt = buildMemorySystemPrompt('你是Neko', 200)
  assert.ok(prompt.includes('<主agent的角色>') && prompt.includes('你是Neko'), '应包含 SOUL 角色块')
  assert.ok(prompt.includes('</主agent的角色>'), '角色块应闭合')
  assert.ok(prompt.includes('<你可以使用的tools>') && prompt.includes('get-tool-result') && prompt.includes('update-handle'), '应包含两个工具描述')
  assert.ok(prompt.includes('不能超过 200 字符'), '应包含单条预算约束')
}

// 用例 7：store——新结构、越新越靠前、统计更新、滑动窗口淘汰、单条预算硬拒绝
{
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-store-'))
  const file = join(dir, 'handles.json')
  const logger = { info() {}, warn() {} }
  const store = createHandlesStore(file, logger)

  // 7.1 文件缺失 → 默认文档
  const d0 = await store.load()
  assert.deepEqual(Object.keys(d0).sort(), ['budget-char', 'budget-session', 'budget-single-char', 'handles', 'total-char', 'total-session'], '默认文档字段齐全')
  assert.deepEqual(d0.handles, [], '默认 handles 为空数组')

  // 7.2 写入 → 条目在最前、统计更新、modified 为毫秒时间戳
  const t0 = Date.now()
  const e1 = await store.update('s1', '内容A')
  assert.deepEqual(Object.keys(e1).sort(), ['content', 'hash', 'injected', 'modified', 'title'], '条目应为 { title, content, hash, modified, injected }')
  assert.equal(e1.hash.length, 6, '哈希应为 6 位十六进制')
  assert.equal(e1.hash, simpleHash('s1\n内容A'), '哈希 = simpleHash(title + 换行 + content)')
  assert.ok(e1.modified >= t0 && e1.modified <= Date.now(), 'modified 应为毫秒时间戳')
  let doc = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(doc.handles.length, 1, '应有一条条目')
  assert.equal(doc.handles[0].title, 's1', '新条目应在最前')
  assert.equal(doc['total-char'], '内容A'.length, 'total-char = content 字符总数')
  assert.equal(doc['total-session'], 1, 'total-session = 数组长度')

  // 7.3 新 session 写入 → 新的在最前
  await store.update('s2', '内容B')
  doc = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(doc.handles[0].title, 's2', '后写入的 s2 应在最前')
  assert.equal(doc['total-session'], 2)

  // 7.4 旧 session 更新 → 旧条目被删、新条目移到最前、不重复
  await store.update('s1', '内容A2')
  doc = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(doc.handles[0].title, 's1', '更新的 s1 应移到最前')
  assert.equal(doc.handles.length, 2, '不应出现重复条目')
  assert.equal(doc['total-char'], '内容A2'.length + '内容B'.length, '统计应重新计算')

  // 7.5 单条预算硬拒绝
  await assert.rejects(store.update('s1', 'x'.repeat(601)), /单条预算/, '超过 budget-single-char 应被拒绝')
  doc = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(doc['total-char'], '内容A2'.length + '内容B'.length, '拒绝后文件不应变化')

  // 7.6 滑动窗口：total-char 超预算 → 从尾部弹掉最旧
  const smallFile = join(dir, 'handles-small.json')
  const small = createHandlesStore(smallFile, logger)
  await writeFile(smallFile, JSON.stringify({
    'total-char': 0,
    'total-session': 0,
    'budget-char': 10,
    'budget-single-char': 6,
    'budget-session': 100,
    handles: [],
  }))
  await small.update('a', '123456') // 6 字符
  await small.update('b', '123456') // 总 12 > 10 → 弹掉最旧的 a
  doc = JSON.parse(await readFile(smallFile, 'utf8'))
  assert.deepEqual(doc.handles.map(h => h.title), ['b'], '超 total-char 预算应弹掉最旧的 a')
  assert.equal(doc['total-char'], 6, '淘汰后统计应为 6')
  assert.equal(doc['total-session'], 1)

  // 7.7 滑动窗口：total-session 超预算 → 从尾部弹掉最旧
  const sessionSmall = createHandlesStore(join(dir, 'handles-sessions.json'), logger)
  await writeFile(join(dir, 'handles-sessions.json'), JSON.stringify({
    'total-char': 0,
    'total-session': 0,
    'budget-char': 1000,
    'budget-single-char': 50,
    'budget-session': 2,
    handles: [],
  }))
  await sessionSmall.update('a', 'x')
  await sessionSmall.update('b', 'x')
  await sessionSmall.update('c', 'x') // 3 > 2 → 弹掉最旧的 a
  doc = JSON.parse(await readFile(join(dir, 'handles-sessions.json'), 'utf8'))
  assert.deepEqual(doc.handles.map(h => h.title), ['c', 'b'], '超 total-session 预算应弹掉最旧的 a')
  assert.equal(doc['total-session'], 2)

  // 7.8 旧格式（顶层数组）迁移
  const legacyFile = join(dir, 'handles-legacy.json')
  const legacy = createHandlesStore(legacyFile, logger)
  await writeFile(legacyFile, '[]')
  const migrated = await legacy.load()
  assert.ok(Array.isArray(migrated.handles) && migrated['budget-char'] === 4000, '旧格式数组应迁移为新结构')

  // 7.9 设置来源预算优先：getBudgets 提供的值压过文件内预算字段
  const overrideFile = join(dir, 'handles-override.json')
  await writeFile(overrideFile, JSON.stringify({
    'total-char': 0,
    'total-session': 0,
    'budget-char': 1000,        // 文件里很宽
    'budget-single-char': 100,  // 文件里很宽
    'budget-session': 100,
    handles: [],
  }))
  const override = createHandlesStore(overrideFile, logger, () => ({
    budgetChar: 10,
    budgetSingleChar: 6,
    budgetSession: 100,
  }))
  await assert.rejects(override.update('a', '1234567'), /单条预算/, '设置的单条预算 6 应拒绝 7 字符内容')
  await override.update('a', '123456')
  await override.update('b', '123456') // 总 12 > 设置预算 10 → 弹掉最旧的 a（尽管文件预算 1000）
  doc = JSON.parse(await readFile(overrideFile, 'utf8'))
  assert.deepEqual(doc.handles.map(h => h.title), ['b'], '设置的总预算 10 应压过文件的 1000')
  assert.equal(doc['total-char'], 6)

  // 7.10 recordInjected 清理过期哈希：并入新哈希时，把已不在 handles 中的旧哈希清掉
  const pruneFile = join(dir, 'handles-prune.json')
  await writeFile(pruneFile, JSON.stringify({
    'total-char': 0,
    'total-session': 0,
    'budget-char': 4000,
    'budget-single-char': 600,
    'budget-session': 100,
    handles: [
      { title: 'a', content: 'Aa', hash: 'hashA', modified: 3000, injected: ['dead-1', 'hashB'] },
      { title: 'b', content: 'Bb', hash: 'hashB', modified: 2000, injected: [] },
      { title: 'c', content: 'Cc', hash: 'hashC', modified: 1000, injected: [] },
    ],
  }))
  const prune = createHandlesStore(pruneFile, logger)
  await prune.recordInjected('a', ['hashC'])
  doc = JSON.parse(await readFile(pruneFile, 'utf8'))
  assert.deepEqual([...doc.handles.find(h => h.title === 'a').injected].sort(), ['hashB', 'hashC'], '过期哈希 dead-1 应被清理，新哈希 hashC 应并入')

  // 7.11 纯清理：没有新哈希时也清过期哈希（被更新/被挤掉的 handle 留下的旧哈希）
  await writeFile(pruneFile, JSON.stringify({
    'total-char': 0,
    'total-session': 0,
    'budget-char': 4000,
    'budget-single-char': 600,
    'budget-session': 100,
    handles: [
      { title: 'a', content: 'Aa', hash: 'hashA', modified: 3000, injected: ['dead-2'] },
      { title: 'b', content: 'Bb', hash: 'hashB', modified: 2000, injected: [] },
    ],
  }))
  await prune.recordInjected('a', [])
  doc = JSON.parse(await readFile(pruneFile, 'utf8'))
  assert.deepEqual(doc.handles.find(h => h.title === 'a').injected, [], '纯清理应把过期哈希全部清掉')

  assert.equal(simpleHash(''), simpleHash(''), '空串哈希稳定可复现')
  await rm(dir, { recursive: true, force: true })
}

// 用例 8：memory 模块——turn/end 时懒创建记忆子代理并喂食 XML
{
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-mod-'))
  const created = []
  const followups = []
  const disposed = []
  let createdAgentOptions
  const logLines = { info: [], warn: [] }
  const log = {
    info: (...a) => logLines.info.push(a.join(' ')),
    warn: (...a) => logLines.warn.push(a.join(' ')),
  }
  const ctx = {
    on: () => () => {}, // agent/pre-step 监听在本用例不测，注册即弃
    agents: {
      get: () => undefined,
      create: async ({ sessionId, meta, setup, agentOptions }) => {
        createdAgentOptions = agentOptions
        const agentCtx = {
          get: (name) => {
            if (name === 'systemPrompt') return { section: () => {} }
            if (name === 'tools') return {
              restrict: () => {},
              register: def => { created.push(def.name) },
            }
            return undefined
          },
        }
        setup(agentCtx)
        return {
          agent: {
            followup: msg => followups.push(msg),
          },
          dispose: async () => { disposed.push(sessionId) },
        }
      },
    },
    logger: {
      info: (...a) => log.info.push(a.join(' ')),
      warn: (...a) => log.warn.push(a.join(' ')),
    },
  }
  const memoryConfig = { model: 'deepseek-v4-flash', budgetChar: 2000, budgetSingleChar: 200, budgetSession: 100 }
  const memory = createMemoryModule(ctx, {
    memoryDir: dir,
    getSoul: async () => '人设',
    getConfig: () => memoryConfig,
    logger: log,
  })
  const session = { id: 'parent-1' }
  for (const event of [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '喵' }] } } },
    { type: 'turn/end', data: { turn: 1 } },
  ]) memory.onSessionEvent(session, event)
  await tick()
  assert.deepEqual(created, ['get-tool-result', 'update-handle'], '子代理应只注册两个记忆工具')
  assert.deepEqual(createdAgentOptions, { provider: 'deepseek-official', model: 'deepseek-v4-flash' }, '子代理模型应来自记忆设置（provider 固定）')
  assert.equal(followups.length, 1, 'turn/end 后应喂食一次')
  assert.ok(followups[0].content[0].text.startsWith('<turn1>'), '喂食应为 <turn1> XML')
  assert.equal(followups[0].source.kind, 'plugin', '喂食来源应为 plugin')

  // 记忆子代理自己的日志不应再触发喂食
  memory.onSessionEvent({ id: 'memory:parent-1' }, { type: 'turn/start', data: { turn: 1 } })
  memory.onSessionEvent({ id: 'memory:parent-1' }, { type: 'turn/end', data: { turn: 1 } })
  await tick()
  assert.equal(followups.length, 1, '记忆子代理自己的 turn 不应喂食')

  // 主 session 结束 → 子代理被 dispose
  memory.onSessionDisposed(session)
  await tick()
  assert.deepEqual(disposed, ['memory:parent-1'], '主 session 结束应 dispose 其记忆子代理')
  await rm(dir, { recursive: true, force: true })
}

// 用例 9：handles 注入（agent/pre-step）——新会话全量、差量注入、太旧提示、跳过自己
{
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-inject-'))
  const handlesFile = join(dir, 'handles.json')
  const hashA = simpleHash('s1\n记忆A')
  const hashB = simpleHash('s2\n记忆B')
  const logger = { info() {}, warn() {} }
  let preStep
  const ctx = {
    on: (event, cb) => {
      assert.equal(event, 'agent/pre-step', '应注册 agent/pre-step 监听')
      preStep = cb
      return () => {}
    },
    logger,
  }
  const memory = createMemoryModule(ctx, { memoryDir: dir, getSoul: async () => '人设', logger })

  // 模拟 DSH 的 pre-step 瀑布：payload 带 agent/messages/step/signal，
  // next() 返回下游 enter 决策（messages 为已领取的用户输入）
  const signal = { throwIfAborted() {} }
  const step1 = (agent, messages = [{ id: 'user-msg' }], next) => {
    const payload = { agent, messages, step: 1, signal }
    return preStep(payload, next || (async () => ({ kind: 'enter', messages: [...messages] })))
  }

  // 9.1 纯函数：注入块格式（无提示）
  {
    const xml = buildInjectionMessage(['记忆B', '记忆A'], false)
    assert.ok(xml.startsWith('<近期记忆>'), '注入块应以 <近期记忆> 开头')
    assert.ok(xml.includes('<第1条>') && xml.includes('记忆B'), '第1条应为最新的记忆B')
    assert.ok(xml.includes('</第1条>') && xml.includes('<第2条>') && xml.includes('记忆A'), '第2条应为记忆A')
    assert.ok(!xml.includes('<p>'), '无提示模式不应有 <p>')
    const xmlNote = buildInjectionMessage(['记忆B'], true)
    assert.ok(xmlNote.includes('<p>此session已经长时间没有被用户使用过'), '太旧模式应有提示')
    assert.equal(buildInjectionMessage([], false), null, '空内容应返回 null')
  }

  // 9.2 新会话（无 handle、无对话内容）→ 全量注入、无提示、建空 handle
  await writeFile(handlesFile, JSON.stringify({
    'total-char': 6,
    'total-session': 2,
    'budget-char': 2000,
    'budget-single-char': 200,
    'budget-session': 100,
    handles: [
      { title: 's2', content: '记忆B', hash: hashB, modified: 2000, injected: [] },
      { title: 's1', content: '记忆A', hash: hashA, modified: 1000, injected: [] },
    ],
  }))
  let decision = await step1({ id: 's3', session: { id: 's3', events: [] } })
  assert.equal(decision.kind, 'enter', '第一步应返回 enter 决策')
  assert.equal(decision.messages.length, 2, '新会话第一步应追加一条记忆消息')
  assert.equal(decision.messages[0].id, 'user-msg', '原始输入消息保持在前')
  let msg = decision.messages[1].content[0].text
  assert.ok(msg.startsWith('<近期记忆>'), '注入内容应为近期记忆块')
  assert.ok(msg.includes('记忆B') && msg.includes('记忆A'), '应全量注入两条记忆')
  assert.ok(!msg.includes('<p>'), '新会话不应有太旧提示')
  await tick()
  let doc = JSON.parse(await readFile(handlesFile, 'utf8'))
  let own = doc.handles.find(h => h.title === 's3')
  assert.ok(own, '新会话应立刻有 handle')
  assert.equal(own.content, '', '空 handle 的 content 应为空')
  assert.ok(own.injected.includes(hashA) && own.injected.includes(hashB), '空 handle 的 injected 应记下全部哈希')

  // 9.3 下一轮第一步 → 无新增注入（哈希集合已一致）
  decision = await step1({ id: 's3', session: { id: 's3', events: [] } })
  assert.equal(decision.messages.length, 1, '哈希一致时不应重复注入')

  // 9.4 其他 session 更新（哈希变化）→ 差量注入新内容
  // 用模块自带的 store 模拟其他 session 的写入（保持缓存与磁盘一致）
  await memory.store.update('s2', '记忆B2')
  decision = await step1({ id: 's3', session: { id: 's3', events: [] } })
  assert.equal(decision.messages.length, 2, '出现新哈希应差量注入一次')
  msg = decision.messages[1].content[0].text
  assert.ok(msg.includes('记忆B2'), '应注入更新的记忆B2')
  assert.ok(!msg.includes('记忆A'), '未变化的记忆A不应重复注入')
  await tick()
  doc = JSON.parse(await readFile(handlesFile, 'utf8'))
  own = doc.handles.find(h => h.title === 's3')
  assert.ok(own.injected.includes(simpleHash('s2\n记忆B2')), '新哈希应记入 injected')
  assert.ok(!own.injected.includes(hashB), 's2 更新后，旧哈希 hashB 应从 s3 的 injected 清理')

  // 9.5 太旧会话（有对话内容但 handle 被淘汰）→ 全量注入 + 提示
  const staleSession = {
    id: 's4',
    events: [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '旧回复' }] } } }],
  }
  decision = await step1({ id: 's4', session: staleSession })
  msg = decision.messages[1].content[0].text
  assert.ok(msg.includes('<p>此session已经长时间没有被用户使用过'), '太旧会话应有提示')

  // 9.6 记忆子代理的 pre-step 不注入
  decision = await step1({ id: 'memory:parent-1', session: { id: 'memory:parent-1', events: [] } })
  assert.equal(decision.messages.length, 1, '记忆子代理不应被注入')

  // 9.7 非第一步（step > 1）不注入
  decision = await preStep(
    { agent: { id: 's3', session: { id: 's3', events: [] } }, messages: [{ id: 'user-msg' }], step: 2, signal },
    async () => ({ kind: 'enter', messages: [{ id: 'user-msg' }] }),
  )
  assert.equal(decision.messages.length, 1, '第二步不应注入')

  // 9.8 下游否决（reject）→ 原样放行
  decision = await preStep(
    { agent: { id: 's3', session: { id: 's3', events: [] } }, messages: [{ id: 'user-msg' }], step: 1, signal },
    async () => ({ kind: 'reject' }),
  )
  assert.equal(decision.kind, 'reject', '被否决的步骤不应注入')

  // 9.9 空输入（无已领取消息）→ 不注入（防幽灵回复）
  decision = await preStep(
    { agent: { id: 's3', session: { id: 's3', events: [] } }, messages: [], step: 1, signal },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.equal(decision.messages.length, 0, '空输入步骤不应注入')

  // 9.10 纯清理：injected 含过期哈希但无新哈希 → 不注入内容，仅记账清理过期哈希
  {
    const dir2 = await mkdtemp(join(tmpdir(), 'dsh-memory-prune-'))
    const handlesFile2 = join(dir2, 'handles.json')
    const hashY = simpleHash('y2\n记忆Y')
    await writeFile(handlesFile2, JSON.stringify({
      'total-char': 6,
      'total-session': 2,
      'budget-char': 4000,
      'budget-single-char': 600,
      'budget-session': 100,
      handles: [
        { title: 'x1', content: '记忆X', hash: simpleHash('x1\n记忆X'), modified: 2000, injected: ['dead-hash', hashY] },
        { title: 'y2', content: '记忆Y', hash: hashY, modified: 1000, injected: [] },
      ],
    }))
    let preStep2
    const memory2 = createMemoryModule(
      { on: (event, cb) => { preStep2 = cb; return () => {} }, logger },
      { memoryDir: dir2, getSoul: async () => '人设', logger },
    )
    decision = await preStep2(
      { agent: { id: 'x1', session: { id: 'x1', events: [] } }, messages: [{ id: 'user-msg' }], step: 1, signal },
      async () => ({ kind: 'enter', messages: [{ id: 'user-msg' }] }),
    )
    assert.equal(decision.messages.length, 1, '无新哈希但有过期哈希时不应注入内容')
    await tick()
    const doc2 = JSON.parse(await readFile(handlesFile2, 'utf8'))
    const ownX = doc2.handles.find(h => h.title === 'x1')
    assert.ok(!ownX.injected.includes('dead-hash'), '过期哈希应被清理')
    assert.ok(ownX.injected.includes(hashY), '仍存活的哈希应保留')
    await rm(dir2, { recursive: true, force: true })
  }

  await tick() // 等 9.5 触发的异步 recordInjected 落盘，避免删目录撞上写盘
  await rm(dir, { recursive: true, force: true })
}

// 用例 10：设置模块——默认值、校验、patch 落盘、非法文件回退
{
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-settings-'))
  const logger = { info() {}, warn() {} }

  // 10.1 校验纯函数
  assert.doesNotThrow(() => validateMemorySettings({ ...DEFAULT_MEMORY_SETTINGS }), '默认设置应合法')
  assert.throws(() => validateMemorySettings({ ...DEFAULT_MEMORY_SETTINGS, model: '  ' }), /不能为空/, '空模型应拒绝')
  assert.throws(() => validateMemorySettings({ ...DEFAULT_MEMORY_SETTINGS, 'budget-char': 0 }), /正整数/, '零预算应拒绝')
  assert.throws(() => validateMemorySettings({ ...DEFAULT_MEMORY_SETTINGS, 'budget-char': 100, 'budget-single-char': 200 }), /不能小于/, '总预算小于单条预算应拒绝')

  // 10.2 文件缺失 → 默认值；get 同步可读
  const settings = createMemorySettings(dir, logger)
  const s0 = await settings.load()
  assert.deepEqual(s0, DEFAULT_MEMORY_SETTINGS, '缺失文件应返回默认设置')
  assert.deepEqual(settings.get(), DEFAULT_MEMORY_SETTINGS)

  // 10.3 patch → 校验 + 原子落盘 + 部分字段保持不变
  const s1 = await settings.patch({ model: 'deepseek-v4-strong', 'budget-char': 4000 })
  assert.equal(s1.model, 'deepseek-v4-strong')
  assert.equal(s1['budget-char'], 4000)
  assert.equal(s1['budget-single-char'], DEFAULT_MEMORY_SETTINGS['budget-single-char'], '未 patch 的字段应保持默认')
  const onDisk = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))
  assert.deepEqual(onDisk, s1, '落盘内容应为完整设置')

  // 10.4 非法 patch → 拒绝且不落盘
  await assert.rejects(settings.patch({ 'budget-single-char': 5000 }), /不能小于/, '单条预算超过总预算应拒绝')
  assert.deepEqual(settings.get(), s1, '拒绝后内存设置不变')

  // 10.5 非法文件 → 告警并回退默认
  await writeFile(join(dir, 'settings.json'), 'not-json{{{')
  const sBad = await settings.load()
  assert.deepEqual(sBad, DEFAULT_MEMORY_SETTINGS, '非法文件应回退默认设置')

  await rm(dir, { recursive: true, force: true })
}

// 用例 11：/memory-restart——销毁旧子代理、重建、立即生成 handle、喂完整历史
{
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-restart-'))
  let createCount = 0
  let failCreate = false
  const followups = []
  const disposed = []
  const resumes = []
  let foreignChild = null
  const log = { info() {}, warn() {} }
  const makeHandle = (sessionId) => ({
    agent: { followup: msg => followups.push(msg) },
    dispose: async () => { disposed.push(sessionId) },
  })
  const runSetup = (setup) => setup({
    get: (name) => {
      if (name === 'systemPrompt') return { section: () => {} }
      if (name === 'tools') return { restrict: () => {}, register: () => {} }
      return undefined
    },
  })
  const ctx = {
    on: () => () => {}, // agent/pre-step 监听在本用例不测，注册即弃
    agents: {
      get: (id) => (id === 'memory:parent-1' ? foreignChild : undefined),
      create: async ({ sessionId, setup }) => {
        createCount++
        if (failCreate) throw new Error(`cannot publish session "${sessionId}": persisted state already owns this identity`)
        runSetup(setup)
        return makeHandle(sessionId)
      },
      resume: async ({ resumeSessionId, setup }) => {
        resumes.push(resumeSessionId)
        runSetup(setup)
        return makeHandle(resumeSessionId)
      },
    },
    logger: log,
  }
  const memory = createMemoryModule(ctx, {
    memoryDir: dir,
    getSoul: async () => '人设',
    getConfig: () => ({ model: 'deepseek-v4-flash', budgetChar: 2000, budgetSingleChar: 200, budgetSession: 100 }),
    logger: log,
  })
  const sessionEvents = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '喵' }] } } },
    { type: 'tool/call', data: { name: 'read', arguments: '{"a":1}' } },
    { type: 'tool/result', data: { message: { content: [{ type: 'tool-result', content: [{ type: 'text', text: '工具原文' }] }] } } },
    { type: 'turn/end', data: { turn: 1 } },
  ]
  const session = { id: 'parent-1', events: sessionEvents }
  for (const event of sessionEvents) memory.onSessionEvent(session, event)
  await tick()
  assert.equal(createCount, 1, '首轮喂食应创建一个子代理')

  // 重启：销毁旧子代理 → 重建 → 立即建空 handle → 喂完整历史
  const result = await memory.restart('parent-1', session)
  assert.equal(createCount, 2, '重启应再创建一个新子代理')
  assert.deepEqual(disposed, ['memory:parent-1'], '重启应先销毁旧子代理')
  assert.ok(result.includes('已重启'), '重启结果应包含已重启')
  assert.equal(followups.length, 2, '重启后应追加一条喂食')
  const restartFeed = followups[1].content[0].text
  assert.ok(restartFeed.includes('<记忆重启>'), '重启喂食应带 <记忆重启> 包裹')
  assert.ok(restartFeed.includes('完整对话内容') && restartFeed.includes('你好'), '重启喂食应包含完整对话历史')
  assert.ok(restartFeed.includes('<工具调用结果1/>'), '重启喂食应重新编号工具结果占位')
  assert.ok(restartFeed.includes('旧对话里出现的 <工具调用结果N/> 占位全部失效'), '重启喂食应提示旧占位失效')
  const doc = JSON.parse(await readFile(join(dir, 'handles.json'), 'utf8'))
  const own = doc.handles.find(h => h.title === 'parent-1')
  assert.ok(own, '重启后应立即生成该 session 的 handle')
  assert.equal(own.content, '', '子代理写入前 handle 应为空条目')

  // 旧版本残留（不属于当前实例的存量子代理）→ 拒绝重启
  foreignChild = { id: 'memory:parent-1' }
  await assert.rejects(memory.restart('parent-1', session), /不属于当前插件实例/, '注册表里的存量子代理应拒绝重启')
  foreignChild = null

  // 持久化身份冲突（create 被拒）→ 自动走 resume 接回同一会话
  failCreate = true
  const result2 = await memory.restart('parent-1', session)
  assert.equal(createCount, 3, 'create 应再尝试一次（被拒）')
  assert.deepEqual(resumes, ['memory:parent-1'], 'create 被拒后应 resume 同一 session id')
  assert.ok(result2.includes('已重启'), 'resume 恢复后重启结果应包含已重启')
  assert.equal(followups.length, 3, 'resume 恢复后应再喂一条完整历史')
  assert.deepEqual(disposed, ['memory:parent-1', 'memory:parent-1'], '第二次重启也应先销毁当前子代理')
  await rm(dir, { recursive: true, force: true })
}

// 用例 12：记忆状态——none/待机/运行中/异常 + 喂食失败自愈（resume 接回）
{
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-status-'))
  const registry = new Map()
  const followups = []
  const resumes = []
  let createCount = 0
  let createFail = false
  let failFollowup = false
  const log = { info() {}, warn() {} }
  const runSetup = (setup) => setup({
    get: (name) => {
      if (name === 'systemPrompt') return { section: () => {} }
      if (name === 'tools') return { restrict: () => {}, register: () => {} }
      return undefined
    },
  })
  const makeHandle = (sessionId) => ({
    agent: {
      followup: (msg) => {
        if (failFollowup) throw new Error('agent 已 dispose')
        followups.push(msg)
      },
    },
    dispose: async () => { registry.delete(sessionId) },
  })
  const ctx = {
    on: () => () => {}, // agent/pre-step 监听在本用例不测，注册即弃
    agents: {
      get: (id) => registry.get(id),
      create: async ({ sessionId, setup }) => {
        createCount++
        if (createFail) throw new Error(`cannot publish session "${sessionId}": persisted state already owns this identity`)
        runSetup(setup)
        const handle = makeHandle(sessionId)
        registry.set(sessionId, handle)
        return handle
      },
      resume: async ({ resumeSessionId, setup }) => {
        resumes.push(resumeSessionId)
        runSetup(setup)
        const handle = makeHandle(resumeSessionId)
        registry.set(resumeSessionId, handle)
        return handle
      },
    },
    logger: log,
  }
  const memory = createMemoryModule(ctx, {
    memoryDir: dir,
    getSoul: async () => '人设',
    getConfig: () => ({ model: 'deepseek-v4-flash', budgetChar: 2000, budgetSingleChar: 200, budgetSession: 100 }),
    logger: log,
  })
  const session = { id: 'parent-1' }
  const feedTurn = async (turn) => {
    for (const event of [
      { type: 'turn/start', data: { turn } },
      { type: 'user/message', data: { content: [{ type: 'text', text: '消息' + turn }], source: { kind: 'user' } } },
      { type: 'turn/end', data: { turn } },
    ]) memory.onSessionEvent(session, event)
    await tick()
  }

  // 12.1 未创建 → none
  assert.deepEqual(memory.getStatus('parent-1'), { state: 'none' }, '尚未创建子代理应为 none')

  // 12.2 喂食成功 → idle；子代理 turn 边界 → running/idle
  await feedTurn(1)
  assert.equal(createCount, 1, '首轮喂食应创建子代理')
  assert.deepEqual(memory.getStatus('parent-1'), { state: 'idle' }, '喂食成功后应为 idle')
  memory.onSessionEvent({ id: 'memory:parent-1' }, { type: 'turn/start', data: { turn: 1 } })
  assert.deepEqual(memory.getStatus('parent-1'), { state: 'running' }, '子代理 turn 开始应为 running')
  memory.onSessionEvent({ id: 'memory:parent-1' }, { type: 'turn/end', data: { turn: 1 } })
  assert.deepEqual(memory.getStatus('parent-1'), { state: 'idle' }, '子代理 turn 结束应回到 idle')

  // 12.3 喂食失败 → error，死句柄被 dispose
  failFollowup = true
  await feedTurn(2)
  assert.deepEqual(memory.getStatus('parent-1'), { state: 'error' }, '喂食失败应为 error')
  assert.equal(registry.has('memory:parent-1'), false, '失败后死句柄应被 dispose')
  failFollowup = false

  // 12.4 自愈：下次喂食 create 被拒 → resume 接回 → idle
  createFail = true
  await feedTurn(3)
  assert.deepEqual(resumes, ['memory:parent-1'], '自愈应走 resume 接回同一会话')
  assert.deepEqual(memory.getStatus('parent-1'), { state: 'idle' }, '自愈后应回到 idle')
  assert.equal(registry.has('memory:parent-1'), true, '自愈后注册表应有新句柄')

  // 12.5 子代理被外部清除（注册表丢、句柄还在）→ error
  registry.delete('memory:parent-1')
  assert.deepEqual(memory.getStatus('parent-1'), { state: 'error' }, '注册表丢句柄应为 error')

  await rm(dir, { recursive: true, force: true })
}

// 用例 13：/soul-injection 命令——手动注入（不检查会话内容）、记忆子代理拒绝、缺失报错
{
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-soul-cmd-'))
  await writeFile(join(dir, 'SOUL.md'), 'Neko 人设：说话带喵')
  process.env.DSH_MEMORY_DOCS_DIR = dir
  const defs = []
  const ctx = {
    on: () => {},
    effect: () => {},
    get: (name) => (name === 'commands' ? { register: def => { defs.push(def); return () => {} } } : undefined),
    logger: { info() {}, warn() {} },
  }
  apply(ctx)
  const soulCmd = defs.find(d => d.name === 'soul-injection')
  assert.ok(soulCmd, '应注册 /soul-injection 命令')

  // 13.1 有内容的会话也照常手动注入（这是手动命令的目的，不检查内容）
  const injected = []
  const agent = {
    id: 'main-1',
    session: { events: [{ type: 'user/message', data: { content: [{ type: 'text', text: '旧对话' }] } }] },
    inject: msg => injected.push(msg),
  }
  const res = await soulCmd.handler({ agent })
  assert.equal(res.kind, 'success', '手动注入应成功')
  assert.ok(res.text.includes('已注入'), '成功文本应包含已注入')
  assert.equal(injected.length, 1, '应注入一条消息')
  assert.ok(injected[0].content[0].text.includes('Neko 人设：说话带喵'), '注入内容应包含 SOUL.md 原文')
  assert.deepEqual(injected[0].source, { kind: 'plugin', plugin: 'dsh-memory' }, '注入来源应为 plugin')

  // 13.2 记忆子代理会话 → 拒绝
  const res2 = await soulCmd.handler({ agent: { id: 'memory:x', session: { events: [] }, inject: () => {} } })
  assert.equal(res2.kind, 'error', '记忆子代理会话应拒绝')

  // 13.3 SOUL.md 缺失 → 错误
  await rm(dir, { recursive: true, force: true })
  process.env.DSH_MEMORY_DOCS_DIR = join(dir, 'gone')
  const res3 = await soulCmd.handler({ agent })
  assert.equal(res3.kind, 'error', 'SOUL.md 缺失应返回错误')
  assert.ok(res3.text.includes('读取'), '错误文本应包含读取失败信息')

  // 13.4 agent 无 inject → 错误
  const res4 = await soulCmd.handler({ agent: { id: 'main-2' } })
  assert.equal(res4.kind, 'error', '无 inject 的 agent 应返回错误')
}

console.log('smoke-test: 全部通过 ✓')
