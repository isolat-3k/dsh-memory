// dsh-memory-assistant 插件冒烟测试（一次性验证脚本，可删除）：
// 用 mock ctx 验证 host.js 在 agent/session-start 时的 SOUL.md 注入行为。
// 运行：node smoke-test.mjs
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const { apply } = await import('./plugin/host.js')

function makeHarness() {
  const listeners = new Map()
  const log = { info: [], warn: [] }
  const ctx = {
    on(event, cb) { listeners.set(event, cb) },
    logger: {
      info: (...a) => log.info.push(a.join(' ')),
      warn: (...a) => log.warn.push(a.join(' ')),
    },
  }
  apply(ctx)
  return {
    startSession: () => {
      const injected = []
      const agent = { inject: (msg) => injected.push(msg) }
      listeners.get('agent/session-start')({ agent, source: 'startup' })
      return injected
    },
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
  assert.deepEqual(msg.source, { kind: 'plugin', plugin: 'dsh-memory-assistant' })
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

// 用例 4：未设置环境变量 → 使用项目默认 memory-docs（当前含占位内容 → 注入 1 条）
{
  delete process.env.DSH_MEMORY_DOCS_DIR
  const h = makeHarness()
  const injected = h.startSession()
  await tick()
  assert.equal(injected.length, 1, '默认目录有内容，应注入一条')
  assert.ok(injected[0].content[0].text.includes('验证标记：MEMORY-ASSISTANT-INJECTION-VERIFIED'), '默认目录注入内容应来自项目内 SOUL.md')
}

console.log('smoke-test: 全部通过 ✓')
