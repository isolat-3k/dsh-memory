# dsh-memory-assistant介绍

dsh-memory-assistant 是旨在提供基础的跨会话记忆能力的同时，对个人学习，编程和研究场景做额外优化的插件系统。

目前 dsh-memory-assistant 提供基础的跨会话记忆能力：在每个会话开始时，把用户的长期记忆文档（SOUL.md）注入为第一条模型可见上下文。

本插件设计的初衷旨在解决 agent 难以维护人的长期认知、项目工程共识，以及长期稳定倾向问题。

## 目录结构

```
dsh-memory-assistant/
  plugin/                   # 插件代码（package.json + host.js + index.js）
  memory-docs/              # 记忆持久化文件目录
    SOUL.md                 # 长期记忆：每个会话开始时整篇注入
  memory-docs-example/      # 长期记忆示例：你可以把文件夹名改成`memory-docs`来使用我的预设
  smoke-test.mjs            # 一次性冒烟测试脚本（可删除）
```

## 当前功能（MVP）

每个会话（含子代理会话）开始时，插件读取 `memory-docs/SOUL.md` 的当前内容，
作为该会话第一条模型可见上下文注入（`agent.inject`，来源标记为
`dsh-memory-assistant`）。

- `SOUL.md` 缺失 → 记录警告，不注入。
- `SOUL.md` 为空 → 记录提示，不注入。
- 修改 `SOUL.md` 后，下一个新会话生效（本会话内不重读）。

## 记忆目录

- 默认：插件项目根目录下的 `memory-docs`（即本仓库内的 `memory-docs/`）。
- 覆盖：环境变量 `DSH_MEMORY_DOCS_DIR`（绝对路径）。

## 安装到 DSH

1. 将插件包链接到 DSH profile 的 node_modules（与 dsh-kanban 相同的做法；
   Junction 无需管理员权限，Node 解析等效）：

   ```powershell
   New-Item -ItemType Junction `
     -Path "$env:USERPROFILE\.dsh\profiles\node_modules\dsh-memory-assistant" `
     -Target "D:\DSH\dsh-memory-assistant-workspace\dsh-memory-assistant\plugin"
   ```

2. 在 `%USERPROFILE%\.dsh\profiles\web\cordis.patch.yml` 中追加 insert 行：

   ```yaml
   - insert:
       - id: memory-assistant
         name: dsh-memory-assistant
   ```

   保存后运行中的 `dsh web` 会通过 HMR 热挂载该插件，无需重启。
   停用方式：给该行加 `disabled: true`。

3. 验证：在新会话中检查上下文开头是否出现「【长期记忆 · SOUL.md】」注入块，
   或在设置页的插件清单中查看 `dsh-memory-assistant`。

## 开发

- `node smoke-test.mjs`：用 mock ctx 验证注入行为（不依赖运行中的 DSH）。
- 插件为纯 ESM 静态包，无第三方依赖；宿主平面挂载，所有会话共享同一份 SOUL.md。

## 后续方向（未实现）

- 按用户本地文件夹分目录的项目记忆文档；结构化记忆条目与检索（而非整篇注入）。
- 会话中由 agent 回写记忆（需人确认后落盘）。
