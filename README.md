# dsh-memory介绍

dsh-memory 是旨在提供基础的跨会话记忆能力的同时，对个人学习，编程和研究场景做额外优化的插件系统。

目前 dsh-memory 提供基础的跨会话记忆能力：在每个会话开始时，把用户的长期记忆文档（SOUL.md）注入为第一条模型可见上下文。

本插件设计的初衷旨在解决 agent 难以维护人的长期认知、项目工程共识，以及长期稳定倾向问题。

## 目录结构

```
dsh-memory/
  plugin/                   # 插件代码（package.json + host.js + client.js + index.js + memory.js + store.js + settings.js）
  memory-docs/              # 记忆持久化文件目录
    SOUL.md                 # 长期记忆：每个空会话开始时整篇注入
    handles.json            # handles 记忆：统计 + 预算 + 按新到旧排序的 session 记忆数组
    settings.json           # 记忆设置：模型 + 三项预算（设置页保存后生成）
  memory-docs-example/      # 长期记忆示例：你可以把文件夹名改成`memory-docs`来使用我的预设
  smoke-test.mjs            # 一次性冒烟测试脚本（可删除）
```

## 当前功能

### 1. SOUL 注入

每个会话（含普通子代理会话，**不含记忆子代理**）开始时，插件读取
`memory-docs/SOUL.md` 的当前内容，作为该会话第一条模型可见上下文注入
（`agent.inject`，来源标记为 `dsh-memory`）。记忆子代理不注入 SOUL——SOUL 的
约束对它不适用；它只在 persona（系统提示词）里保留 SOUL 全文作为主 agent
的性格参照。

- `SOUL.md` 缺失 → 记录警告，不注入。
- `SOUL.md` 为空 → 记录提示，不注入。
- 会话已有对话内容时停止注入（防止 resume/compact/clear 后重复注入）；
  「内容」指用户/模型消息或压缩摘要，`permission/preset`、`sandbox/mode` 等
  会话簿记事件不算内容——全新 session 从创建起就带这些事件，只有它们时
  仍会正常注入。
- 修改 `SOUL.md` 后，下一个新会话生效（本会话内不重读）。

### 2. handles 记忆

每个主 session 维护一个**持续型记忆子代理**，逐轮把主对话内容总结成压缩记忆，
存进 `memory-docs/handles.json`。文件为顶层对象：

```json
{
  "total-char": <所有 content 的字符总数>,
  "total-session": <handles 数组长度>,
  "budget-char": 4000,
  "budget-single-char": 600,
  "budget-session": 100,
  "handles": [ { "title", "content", "hash", "modified", "injected" } ]
}
```

- `handles` 数组按 `modified`（毫秒时间戳）从新到旧排序，越新越靠前。
- `title` 即 session id；`hash` 为 title+content 的 6 位十六进制字符串哈希；
  `modified` 为最后一次更新的毫秒时间戳。
- `injected` 为该 session 已注入过（见过）的其他 handle 哈希数组；记账时
  同步清理已不在 handles 中的过期哈希（对应 handle 被更新或被挤掉），
  不会无限增长。

- **喂食**：主 session 每个 turn 结束时，插件把该 turn 的对话内容渲染成 XML
  （真人用户输入、模型输出、模型调用工具；合成注入全滤掉；工具结果默认只给
  `<工具调用结果N/>` 占位，N 为该 session 内从 1 递增的全局计数），作为一条
  消息追加给该 session 的记忆子代理。
- **记忆子代理**：懒创建，只暴露两个工具——`get-tool-result`（按 N 取工具
  结果原文）与 `update-handle`（覆盖式更新压缩记忆，插件算哈希并原子写盘）。
  子代理的系统提示词包含 SOUL.md 全文（保持性格一致）与单条字符预算约束
  （`budget-single-char`，超长会被工具硬拒绝）。模型来自记忆设置（见下文）。
- **滑动窗口**：每次 `update-handle` 落盘时执行——删除该 session 的旧条目 →
  新条目 push 到最前 → 更新 `total-char`/`total-session` → 若
  `total-char > budget-char` 或 `total-session > budget-session`，从尾部
  弹掉最旧的条目直到回到预算内。生效预算来自记忆设置（`settings.json`）；
  `handles.json` 内的预算字段仅为文件格式保留，不再生效。
- **注入**：在每轮第一步的模型请求组装前（`agent/pre-step` 扩展点）比对当前
  session 的 `injected` 哈希集合与 handles.json 当前的哈希集合（跳过自己）——
  有差异说明用户在其他 session 聊过，就把缺失的 handle 以 `<近期记忆>` 块
  **追加进该步骤的请求消息**（只追加，不修改已有上下文），agent 开始本轮
  第一次行动之前即可见；轮末不做注入。当前 session 没有 handle 时：先建一个
  content 为空的 handle 并记下全部哈希，再全量注入；其中「有对话内容但
  handle 被淘汰」的太旧会话会额外带一条 `<p>` 提示。
- **生命周期**：主 session 结束时，对应记忆子代理一并 dispose；记忆子代理
  自己的 session 不参与记忆与注入（防递归）。

## 记忆目录

- 默认：插件项目根目录下的 `memory-docs`（即本仓库内的 `memory-docs/`）。
- 覆盖：环境变量 `DSH_MEMORY_DOCS_DIR`（绝对路径）。

## 记忆设置

设置页（设置 → 插件 → 「记忆」卡片）可以选择记忆子代理的模型与三项预算：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `model` | `deepseek-v4-flash` | 记忆子代理模型（provider 固定 `deepseek-official`） |
| `budget-char` | 4000 | 全部记忆 content 的总字符预算 |
| `budget-single-char` | 600 | 单条记忆 content 的字符预算 |
| `budget-session` | 100 | 记忆条数（session 数）预算 |

- 保存后写入 `memory-docs/settings.json`；新预算立即生效（`update-handle`
  的单条硬校验与滑动窗口淘汰实时读取新值），模型对已创建的子代理不变、
  下一个新会话生效。
- 「恢复默认」按钮把四项都写回默认值。
- 校验：模型不能为空；预算必须是正整数；`budget-char` 不能小于
  `budget-single-char`。
- 文件缺失或内容非法时回退默认设置（此时不落盘，直到用户在设置页保存）。
- `settings.json` 是预算的权威来源；`handles.json` 里的预算字段仅为文件
  格式保留，改它不再生效。

## /soul-injection 命令

手动把当前 `SOUL.md` 注入当前会话（与 session-start 自动注入同一格式）：
在当前会话输入 `/soul-injection` 即可，**不检查会话是否已有内容**——已有
对话的会话（如 resume 后）想补注入人设时用。

- `SOUL.md` 缺失或空白 → 命令返回错误。
- 记忆子代理自己的会话里不支持该命令。
- 注入消息在下一个模型请求可见；重复执行会重复注入，由使用者自行把握。

## /memory-restart 命令

当记忆子代理因版本更换等原因挂掉时，在当前会话输入 `/memory-restart` 重启：

1. 销毁当前会话的旧记忆子代理（含插件持有的句柄），清空其喂食状态；
2. 立刻重建记忆子代理——旧子代理的会话日志是持久化的，同 id 再次 create
   会被 DSH 拒绝（`persisted state already owns this identity`），此时插件
   自动改用 `ctx.agents.resume` 把持久化会话接回新 agent（插件重载/版本
   更换后自动恢复的关键路径，普通 turn 喂食也会走这条兜底）；
3. 立即生成该 session 的新 handle（原本没有就先建一条空条目）；
4. 把当前会话的完整对话历史作为一条喂食发给新子代理，让它马上调用
   `update-handle` 覆盖写入最新记忆（喂食里注明旧占位全部失效，工具结果
   占位按新编号重新映射）。

- 注册表里还挂着不属于当前插件实例的旧子代理（旧版本残留）时拒绝重启，
  提示重启 dsh web 后再试。
- 记忆子代理自己的会话里不支持该命令。

## 底部状态栏读数

会话底部状态带（composer.dock）有一条只读的「记忆 · …」读数，只显示当前
会话记忆子代理的存活状态，3 秒轮询一次：

- **运行中**：子代理正在跑一轮喂食（其自身 turn 的 start～end 之间）；
- **待机**：子代理存活且空闲；
- **异常**：最近一次喂食失败，或注册表里已找不到该子代理（下次 turn
  喂食会自动走 create→resume 兜底自愈，恢复为待机）。

子代理尚未创建过（如新会话第一轮之前）时不显示任何内容。客户端经
`POST /memory/rpc`（`{ method: 'getStatus', args: { sessionId } }`）查询。

## 安装到 DSH

1. 将插件包链接到 DSH profile 的 node_modules（与 dsh-kanban 相同的做法；
   Junction 无需管理员权限，Node 解析等效）：

   ```powershell
   New-Item -ItemType Junction `
     -Path "$env:USERPROFILE\.dsh\profiles\node_modules\dsh-memory" `
     -Target "D:\DSH\dsh-memory-workspace\dsh-memory\plugin"
   ```

2. 在 `%USERPROFILE%\.dsh\profiles\web\cordis.patch.yml` 中追加 insert 行：

   ```yaml
   - insert:
       - id: memory
         name: dsh-memory
   ```

   保存后运行中的 `dsh web` 会通过 HMR 热挂载该插件，无需重启。
   停用方式：给该行加 `disabled: true`。

3. 验证：在新会话中检查上下文开头是否出现「【长期记忆 · SOUL.md】」注入块，
   或在设置页「插件」区看到「记忆」卡片（可改模型与预算）。

## 开发

- `node smoke-test.mjs`：用 mock ctx 验证 SOUL 注入、turn 喂食渲染、handles 读写（不依赖运行中的 DSH）。
- 插件为纯 ESM 静态包，无第三方依赖；宿主平面挂载，所有会话共享同一份 SOUL.md。

## 后续方向（未实现）

- 按用户本地文件夹分目录的项目记忆文档；结构化记忆条目与检索（而非整篇注入）。
- 会话中由 agent 回写记忆（需人确认后落盘）。
