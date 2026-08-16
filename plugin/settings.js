// dsh-memory 记忆设置 — memory-docs/settings.json 的读改写 + 校验
// 纯 ESM、无第三方依赖。设置项：
//   model              记忆子代理模型（provider 固定 deepseek-official）
//   budget-char        全局 content 字符预算
//   budget-single-char 单条 content 字符预算
//   budget-session     session 数预算
// 设置文件缺失时用默认值（不落盘）；用户从设置页保存后才写入文件。
// 写操作走进程内串行链 + 原子写（临时文件 + rename）。
import { readFile, writeFile, rename } from 'node:fs/promises'
import { resolve } from 'node:path'

/** 默认设置（与 handles.json 默认预算一致）。 */
export const DEFAULT_MEMORY_SETTINGS = Object.freeze({
  model: 'deepseek-v4-flash',
  'budget-char': 4000,
  'budget-single-char': 600,
  'budget-session': 100,
})

/** 预算字段列表。 */
const BUDGET_KEYS = ['budget-char', 'budget-single-char', 'budget-session']

/**
 * 校验一份完整设置。合法：model 为非空字符串；预算为正整数；
 * budget-char >= budget-single-char。
 * @param settings - 完整设置对象。
 * @throws 校验失败时带中文原因。
 */
export function validateMemorySettings(settings) {
  if (!settings || typeof settings !== 'object') throw new Error('设置必须是对象')
  if (typeof settings.model !== 'string' || settings.model.trim() === '') {
    throw new Error('记忆模型不能为空')
  }
  for (const key of BUDGET_KEYS) {
    const n = settings[key]
    if (!Number.isInteger(n) || n < 1) throw new Error(`${key} 必须是正整数`)
  }
  if (settings['budget-char'] < settings['budget-single-char']) {
    throw new Error('总预算（budget-char）不能小于单条预算（budget-single-char）')
  }
}

/**
 * 创建记忆设置存储句柄。
 * @param memoryDir - memory-docs 目录（绝对路径）。
 * @param logger - 带 info/warn 的日志对象。
 */
export function createMemorySettings(memoryDir, logger) {
  const filePath = resolve(memoryDir, 'settings.json')
  /** 写锁链：所有写操作串行排队，失败不断链。 */
  let writeChain = Promise.resolve()
  /** 内存缓存：当前生效设置（未落盘时即默认值）。 */
  let cached = { ...DEFAULT_MEMORY_SETTINGS }

  /**
   * 读取设置文件。文件缺失用默认值；文件内容非法时告警并回退默认值。
   * @returns 当前生效设置。
   */
  async function load() {
    let raw
    try {
      raw = await readFile(filePath, 'utf8')
    } catch (err) {
      if (err && err.code === 'ENOENT') return cached
      throw err
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      logger.warn(`[memory] ${filePath} 解析失败，使用默认设置：${String((err && err.message) || err)}`)
      cached = { ...DEFAULT_MEMORY_SETTINGS }
      return cached
    }
    const merged = { ...DEFAULT_MEMORY_SETTINGS, ...(parsed && typeof parsed === 'object' ? parsed : {}) }
    try {
      validateMemorySettings(merged)
    } catch (err) {
      logger.warn(`[memory] ${filePath} 校验失败，使用默认设置：${String((err && err.message) || err)}`)
      cached = { ...DEFAULT_MEMORY_SETTINGS }
      return cached
    }
    cached = merged
    return cached
  }

  /** 同步读当前生效设置（调用方需先 load 过；未 load 时返回默认值）。 */
  function get() {
    return cached
  }

  /** 原子写：先写同目录临时文件再 rename。 */
  async function save(next) {
    const tmp = `${filePath}.tmp-${process.pid}`
    await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    await rename(tmp, filePath)
    cached = next
  }

  /**
   * 局部更新设置并落盘。未提供的字段保持现值。
   * @param patch - 部分设置（model / budget-char / budget-single-char / budget-session）。
   * @returns 更新后的完整设置。
   */
  function patch(patch) {
    const task = writeChain.then(async () => {
      const base = await load()
      const next = { ...base }
      if (patch && typeof patch === 'object') {
        for (const key of Object.keys(DEFAULT_MEMORY_SETTINGS)) {
          if (Object.prototype.hasOwnProperty.call(patch, key)) next[key] = patch[key]
        }
      }
      validateMemorySettings(next)
      await save(next)
      logger.info(`[memory] 设置已更新：${JSON.stringify(next)}`)
      return next
    })
    writeChain = task.then(() => {}, () => {})
    return task
  }

  return { load, get, patch }
}
