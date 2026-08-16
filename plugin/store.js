// dsh-memory handles 存储 — handles.json 的读改写 + 滑动窗口淘汰
// 纯 ESM、无第三方依赖。所有写操作走进程内互斥 + 原子写（临时文件 + rename），
// 多个记忆子代理并发 update 时不会互相覆盖。
//
// 文件结构（顶层对象）：
// {
//   "total-char": <所有 content 的字符总数>,
//   "total-session": <handles 数组长度>,
//   "budget-char": <全局 content 字符预算>,
//   "budget-single-char": <单条 content 字符预算>,
//   "budget-session": <session 数预算>,
//   "handles": [ { title, content, hash, modified, injected } ]   // 按 modified 从新到旧排序
// }
// injected = 该 session 已注入过（见过）的其他 handle 哈希数组。
// 并入新哈希时同步清理已不在 handles 中的旧哈希（对应 handle 被更新或被
// 滑动窗口挤掉），不会无限增长。
//
// 每次 update 的执行链：删该 title 的旧条目 → 新条目 push 到最前 →
// 更新 total-char / total-session → while(total-char > budget-char 或
// total-session > budget-session) 从尾部弹掉最旧的 → 原子落盘。
// 预算来源：调用方传入 getBudgets（设置页的值）时以它为准，否则用文件内字段。
import { readFile, writeFile, rename } from 'node:fs/promises'

/**
 * 非常简单快速的字符串哈希（djb2 变体），输出 6 位十六进制。
 * 只用于变更检测/标识，不用于安全目的。
 * @param text - 待哈希字符串。
 * @returns 6 位十六进制字符串。
 */
export function simpleHash(text) {
  let h = 5381
  for (let i = 0; i < text.length; i++) {
    h = ((h << 5) + h + text.charCodeAt(i)) >>> 0
  }
  return (h & 0xffffff).toString(16).padStart(6, '0')
}

/** 默认文档（预算值写入文件后可由用户直接编辑）。 */
function defaultDoc() {
  return {
    'total-char': 0,
    'total-session': 0,
    'budget-char': 4000,
    'budget-single-char': 600,
    'budget-session': 100,
    handles: [],
  }
}

/** 所有 handles 的 content 字符总数。 */
function sumContentChars(handles) {
  return handles.reduce(
    (sum, item) => sum + (item && typeof item.content === 'string' ? item.content.length : 0),
    0,
  )
}

/**
 * 创建一个 handles.json 存储句柄。
 * @param filePath - handles.json 的绝对路径。
 * @param logger - 带 info/warn 的日志对象。
 * @param getBudgets - 可选：返回 { budgetChar, budgetSingleChar, budgetSession } 的设置来源。
 *   提供时预算以它为准（设置页的值）；缺省时回退 handles.json 文件内的预算字段。
 */
export function createHandlesStore(filePath, logger, getBudgets) {
  /** 写锁链：所有写操作串行排队，失败不断链。 */
  let writeChain = Promise.resolve()
  /** 内存缓存：最近一次 load/save 的文档，供同步 peek（注入路径用，避免异步竞态）。 */
  let cachedDoc = null

  /** 当前生效预算：优先设置来源，回退文件字段。 */
  function effBudgets(doc) {
    const s = typeof getBudgets === 'function' ? getBudgets() : null
    const pick = (value, fallback) => (Number.isInteger(value) && value >= 1 ? value : fallback)
    return {
      char: pick(s && s.budgetChar, doc['budget-char']),
      single: pick(s && s.budgetSingleChar, doc['budget-single-char']),
      session: pick(s && s.budgetSession, doc['budget-session']),
    }
  }

  /**
   * 读取整个文档。文件缺失返回默认文档；旧版顶层数组自动包成新结构；
   * 缺预算字段补默认值；旧条目缺 modified 补 0、缺 injected 补 []，
   * 并按 modified 从新到旧排序。
   */
  async function load() {
    let doc
    try {
      const raw = await readFile(filePath, 'utf8')
      doc = JSON.parse(raw)
    } catch (err) {
      if (err && err.code === 'ENOENT') doc = null
      else throw err
    }
    if (doc === null) doc = defaultDoc()
    if (Array.isArray(doc)) {
      // 旧格式（顶层数组）迁移：包成新结构
      doc = { ...defaultDoc(), handles: doc }
    }
    for (const key of ['budget-char', 'budget-single-char', 'budget-session']) {
      if (typeof doc[key] !== 'number') doc[key] = defaultDoc()[key]
    }
    if (!Array.isArray(doc.handles)) {
      throw new Error(`handles.json 的 handles 必须是数组，实际是 ${typeof doc.handles}`)
    }
    for (const item of doc.handles) {
      if (item && typeof item === 'object' && typeof item.modified !== 'number') item.modified = 0
      if (item && typeof item === 'object' && !Array.isArray(item.injected)) item.injected = []
    }
    doc.handles.sort((a, b) => (b && b.modified || 0) - (a && a.modified || 0))
    cachedDoc = doc
    return doc
  }

  /** 同步读缓存文档；尚无缓存时返回 null。 */
  function peek() {
    return cachedDoc
  }

  /** 原子写：先写同目录临时文件再 rename。 */
  async function save(doc) {
    const tmp = `${filePath}.tmp-${process.pid}`
    await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
    await rename(tmp, filePath)
    cachedDoc = doc
  }

  /**
   * 覆盖式更新 + 滑动窗口淘汰。执行链见文件头注释。
   * 保留旧条目的 injected 字段（已注入哈希集合不因内容更新而丢失）。
   * @param title - 条目标题（即主 session id）。
   * @param content - 新的压缩记忆内容（长度不得超过 budget-single-char）。
   * @returns 更新后的条目对象 { title, content, hash, modified, injected }。
   */
  function update(title, content) {
    const task = writeChain.then(async () => {
      const doc = await load()
      const budget = effBudgets(doc)
      if (content.length > budget.single) {
        throw new Error(`content 长度 ${content.length} 超过单条预算 ${budget.single} 字符`)
      }
      // 1. 删该 session 的旧条目（保留其 injected）
      const oldIndex = doc.handles.findIndex(item => item && item.title === title)
      const oldInjected = oldIndex >= 0 && Array.isArray(doc.handles[oldIndex].injected)
        ? doc.handles[oldIndex].injected
        : []
      if (oldIndex >= 0) doc.handles.splice(oldIndex, 1)
      // 2. 新条目 push 到最前（越新越靠前）
      const entry = { title, content, hash: simpleHash(`${title}\n${content}`), modified: Date.now(), injected: oldInjected }
      doc.handles.unshift(entry)
      // 3. 更新全局统计
      doc['total-char'] = sumContentChars(doc.handles)
      doc['total-session'] = doc.handles.length
      // 4. 滑动窗口：超预算就从尾部弹掉最旧的
      while (doc['total-char'] > budget.char || doc['total-session'] > budget.session) {
        doc.handles.pop()
        doc['total-char'] = sumContentChars(doc.handles)
        doc['total-session'] = doc.handles.length
      }
      await save(doc)
      return entry
    })
    // 失败不断链：把错误吞进队列尾部，但保留给本次调用者。
    writeChain = task.then(() => {}, () => {})
    return task
  }

  /**
   * 把一批哈希并入该 session 的 injected 集合；session 没有 handle 时先建一个
   * content 为空的 handle（第一轮就有 handle，避免后续重复全量注入）。
   * 并入后清理 injected 中已不在 handles 里的旧哈希：对应 handle 被更新
   * （hash 变了）或被滑动窗口挤掉（handle 没了）时，旧哈希随即作废，
   * 避免 injected 无限增长、也避免「被挤掉的 session 原样回归」被误判已见过。
   * 合并/清理不改变 modified（modified 只反映记忆内容更新，不反映注入记账）。
   * 无任何变化时（无新哈希、无过期哈希、entry 已存在）不落盘。
   * @param title - 条目标题（即主 session id）。
   * @param hashes - 要并入的哈希数组（去重后追加）。
   * @returns 更新后的条目对象。
   */
  function recordInjected(title, hashes) {
    const task = writeChain.then(async () => {
      const doc = await load()
      const budget = effBudgets(doc)
      let changed = false
      let entry = doc.handles.find(item => item && item.title === title)
      if (!entry) {
        entry = { title, content: '', hash: simpleHash(`${title}\n`), modified: Date.now(), injected: [] }
        doc.handles.unshift(entry)
        changed = true
      }
      // 当前存活哈希集合（含本 entry 自身），清理以此为界
      const liveHashes = new Set(
        doc.handles.map(item => item && item.hash).filter(hash => typeof hash === 'string'),
      )
      // 1. 并入新哈希
      for (const hash of hashes) {
        if (typeof hash === 'string' && !entry.injected.includes(hash)) {
          entry.injected.push(hash)
          changed = true
        }
      }
      // 2. 清理过期哈希（被更新或被挤掉的 handle 的旧哈希）
      const before = entry.injected.length
      entry.injected = entry.injected.filter(hash => liveHashes.has(hash))
      if (entry.injected.length !== before) changed = true
      // 3. 更新全局统计 + 滑动窗口
      doc['total-char'] = sumContentChars(doc.handles)
      doc['total-session'] = doc.handles.length
      while (doc['total-char'] > budget.char || doc['total-session'] > budget.session) {
        doc.handles.pop()
        doc['total-char'] = sumContentChars(doc.handles)
        doc['total-session'] = doc.handles.length
      }
      if (changed) await save(doc)
      return entry
    })
    writeChain = task.then(() => {}, () => {})
    return task
  }

  return { load, update, recordInjected, peek }
}
