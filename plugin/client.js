// dsh-memory 记忆插件 — Client 静态 bundle（dsh.client 包 dsh-memory）
// 运行环境：浏览器模块表（window.__ModuleLoader__）；require('react') 来自平台种子表。
// 功能：在设置页「插件」区注册一张 dsh-memory 卡片（settings.plugin.item 槽），
// 可选记忆模型与三项预算；经 fetch POST /memory/rpc 与 Host 读写 settings.json。
window.__ModuleLoader__.load({
  id: 'dsh-memory',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    const React = require('react')

    function insertCss(css) {
      const el = document.createElement('style')
      el.setAttribute('data-plugin-css', 'dsh-memory')
      el.textContent = css
      document.head.appendChild(el)
      return () => { el.remove() }
    }

    function apply(ctx) {
      const slots = ctx.get('slots')
      if (slots === undefined) return
      const h = React.createElement

      const CSS = [
        '.mem-card { border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-3); border-radius:12px; list-style:none; }',
        '.mem-head { display:flex; align-items:center; gap:12px; padding:14px 16px; }',
        '.mem-name { flex:1; color:var(--dsw-alias-label-primary); font-size:15px; font-weight:600; line-height:1.4; }',
        '.mem-hint { color:var(--dsw-alias-label-tertiary); font-size:12px; line-height:1.5; }',
        '.mem-body { border-top:1px solid var(--dsw-alias-border-l2); margin:0 16px; padding-bottom:8px; }',
        '.mem-field { flex-direction:column; gap:6px; padding:12px 0; display:flex; }',
        '.mem-field + .mem-field { border-top:1px solid var(--dsw-alias-border-l2); }',
        '.mem-label { min-width:0; color:var(--dsw-alias-label-primary); flex:1; font-size:13px; font-weight:500; line-height:1.5; }',
        '.mem-input { border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-3); height:34px; font:inherit; color:var(--dsw-alias-label-primary); border-radius:8px; padding:0 12px; font-size:13px; line-height:1.5; width:100%; box-sizing:border-box; }',
        '.mem-input:focus-visible { border-color:var(--dsw-alias-brand-primary); outline:none; }',
        '.mem-foot { border-top:1px solid var(--dsw-alias-border-l2); justify-content:flex-end; align-items:center; gap:8px; padding:12px 0 4px; display:flex; }',
        '.mem-err { min-width:0; color:var(--dsw-alias-label-error); flex:1; margin:0; font-size:12px; line-height:1.5; }',
        '.mem-ok { min-width:0; color:var(--dsw-alias-state-success-primary); flex:1; margin:0; font-size:12px; line-height:1.5; }',
        '.mem-btn { appearance:none; font:inherit; cursor:pointer; border:1px solid #0000; border-radius:8px; padding:5px 14px; font-size:13px; line-height:1.5; }',
        '.mem-btn-plain { border-color:var(--dsw-alias-border-l2); color:var(--dsw-alias-label-secondary); background:transparent; }',
        '.mem-btn-plain:hover { color:var(--dsw-alias-label-primary); }',
        '.mem-btn-main { background:var(--dsw-alias-brand-primary); color:var(--dsw-alias-bg-base); }',
        '.mem-btn:disabled { opacity:.5; cursor:default; }',
        // 底部状态栏读数：与 stats 行同款 12px/20px 三级色文字，居中，圆点表示三态
        '.mem-status { display:flex; align-items:center; justify-content:center; gap:6px; padding:0 0 4px; font-size:12px; line-height:20px; color:var(--dsw-alias-label-tertiary); }',
        '.mem-dot { width:6px; height:6px; border-radius:50%; background:var(--dsw-alias-label-tertiary); flex:none; }',
        '.mem-status-running .mem-dot { background:var(--dsw-alias-state-success-primary); }',
        '.mem-status-error .mem-dot { background:var(--dsw-alias-label-error); }',
      ].join('\n')

      function call(method, args) {
        return fetch('/memory/rpc', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ method, args: args || {} }),
        }).then(res => {
          if (!res.ok) throw new Error('HTTP ' + res.status)
          return res.json()
        }).then(res => {
          if (res && res.ok === true) return res.data
          throw new Error((res && res.error) || '未知错误')
        })
      }

      const clampInt = (v, min) => {
        const n = Math.floor(Number(v))
        if (!Number.isFinite(n)) return min
        return Math.max(min, n)
      }

      function MemoryCard() {
        const [settings, setSettings] = React.useState(null)   // 已保存的生效设置
        const [defaults, setDefaults] = React.useState(null)   // 默认值（恢复默认用）
        const [models, setModels] = React.useState([])         // 可用模型列表
        const [draft, setDraft] = React.useState(null)         // 编辑中的设置
        const [err, setErr] = React.useState(null)
        const [saved, setSaved] = React.useState(false)
        const [busy, setBusy] = React.useState(false)

        React.useEffect(() => {
          call('getSettings').then(data => {
            const s = (data && data.settings) || {}
            setSettings(s)
            setDefaults((data && data.defaults) || {})
            setDraft(s)
          }).catch(e => setErr(String((e && e.message) || e)))
          call('listModels').then(data => setModels((data && data.models) || [])).catch(() => {})
        }, [])

        if (draft === null) {
          return h('li', { className: 'mem-card' },
            h('div', { className: 'mem-head' }, h('div', { className: 'mem-name' }, '记忆')),
            h('div', { className: 'mem-body' },
              err ? h('p', { className: 'mem-err' }, '加载失败：' + err) : h('p', { className: 'mem-hint' }, '加载中…')),
          )
        }

        const modelOptions = models.slice()
        if (draft.model && modelOptions.indexOf(draft.model) < 0) modelOptions.push(draft.model)

        function edit(patch) {
          setDraft(prev => ({ ...prev, ...patch }))
          setSaved(false)
          setErr(null)
        }
        function act(fn) {
          setBusy(true)
          setErr(null)
          setSaved(false)
          fn().then(next => {
            setBusy(false)
            // RPC 返回 { settings } 包装，取内层作为新的生效设置
            const s = (next && next.settings) || next
            setSettings(s)
            setDraft(s)
            setSaved(true)
          }).catch(e => {
            setBusy(false)
            setErr(String((e && e.message) || e))
          })
        }

        return h('li', { className: 'mem-card' },
          h('div', { className: 'mem-head' },
            h('div', { className: 'mem-name' }, '记忆'),
            h('div', { className: 'mem-hint' }, '记忆子代理与记忆库预算'),
          ),
          h('div', { className: 'mem-body' },
            h('div', { className: 'mem-field' },
              h('label', { className: 'mem-label' }, '记忆模型（provider 固定 deepseek-official）'),
              h('input', {
                className: 'mem-input',
                list: 'mem-model-options',
                value: draft.model || '',
                placeholder: defaults ? String(defaults.model || '') : '模型名',
                onChange: e => edit({ model: e.target.value }),
              }),
              h('datalist', { id: 'mem-model-options' },
                modelOptions.map(m => h('option', { key: m, value: m })),
              ),
            ),
            h('div', { className: 'mem-field' },
              h('label', { className: 'mem-label' }, '总预算（字符）'),
              h('input', {
                className: 'mem-input', type: 'number', min: 1, step: 1,
                value: String(draft['budget-char'] || ''),
                onChange: e => edit({ 'budget-char': clampInt(e.target.value, 1) }),
              }),
            ),
            h('div', { className: 'mem-field' },
              h('label', { className: 'mem-label' }, '单条记忆预算（字符，不能大于总预算）'),
              h('input', {
                className: 'mem-input', type: 'number', min: 1, step: 1,
                value: String(draft['budget-single-char'] || ''),
                onChange: e => edit({ 'budget-single-char': clampInt(e.target.value, 1) }),
              }),
            ),
            h('div', { className: 'mem-field' },
              h('label', { className: 'mem-label' }, '会话数预算（条）'),
              h('input', {
                className: 'mem-input', type: 'number', min: 1, step: 1,
                value: String(draft['budget-session'] || ''),
                onChange: e => edit({ 'budget-session': clampInt(e.target.value, 1) }),
              }),
            ),
          ),
          h('div', { className: 'mem-foot' },
            err ? h('p', { className: 'mem-err' }, err) : saved ? h('p', { className: 'mem-ok' }, '已保存') : null,
            h('button', {
              className: 'mem-btn mem-btn-plain',
              disabled: busy || !settings,
              onClick: () => { setDraft(settings); setSaved(false); setErr(null) },
            }, '放弃修改'),
            h('button', {
              className: 'mem-btn mem-btn-plain',
              disabled: busy || !defaults,
              onClick: () => act(() => call('setSettings', defaults)),
            }, '恢复默认'),
            h('button', {
              className: 'mem-btn mem-btn-main',
              disabled: busy || !draft,
              onClick: () => act(() => call('setSettings', draft)),
            }, '保存'),
          ),
        )
      }

      /**
       * 底部状态栏读数：本会话记忆子代理的存活状态（只读）。
       * session 作用域槽注入标准 prop sessionId；3 秒轮询 /memory/rpc getStatus。
       * none（尚未创建）与加载中不渲染，保持状态带干净。
       */
      function MemoryStatus(props) {
        const sessionId = props && props.sessionId
        const [state, setState] = React.useState(null)
        React.useEffect(() => {
          if (!sessionId) { setState(null); return }
          let alive = true
          const tick = () => {
            call('getStatus', { sessionId }).then(data => {
              const s = data && data.status && data.status.state
              if (alive) setState(s || 'none')
            }).catch(() => {
              // RPC 层失败（宿主旧版本没有该路由等）→ 不显示；「异常」只来自宿主返回的 error 状态
              if (alive) setState(null)
            })
          }
          tick()
          const timer = setInterval(tick, 3000)
          return () => { alive = false; clearInterval(timer) }
        }, [sessionId])
        if (!sessionId || state === null || state === 'none') return null
        const label = state === 'running' ? '运行中' : state === 'error' ? '异常' : '待机'
        return h('div', { className: 'mem-status mem-status-' + state },
          h('span', { className: 'mem-dot' }),
          h('span', null, '记忆 · ' + label),
        )
      }

      const disposers = []
      disposers.push(insertCss(CSS))
      slots.inject('settings.plugin.item', () => slots.register(
        { name: 'settings.plugin.item', id: 'dsh-memory', order: 30, label: () => '记忆' },
        () => h(MemoryCard),
      ))
      slots.inject('conversation.composer.dock', () => slots.register(
        { name: 'conversation.composer.dock', id: 'memory-status', order: 1 },
        props => h(MemoryStatus, props),
      ))
      ctx.effect(() => () => {
        disposers.forEach(d => { try { d() } catch (err) {} })
      })
    }

    exports.inject = []
    exports.apply = apply
    return module.exports
  },
})
