/**
 * dsh-file-drag-out — browser half.
 *
 * 把「按住文件 → 拖到别的软件」接上。桌面版已经把这套能力做完了：
 *
 *   主进程  ipcMain `dsh-desktop:file-drag-{prepare,start,release,cancel}`
 *           → `webContents.startDrag({ file, icon })`
 *   preload `window.dshDesktop.fileDrag.{prepare,start,cancel,release}`
 *
 * 缺的只是「谁去调它」。这个模块就是那个调用者。
 *
 * 三个真实约束决定了这里的时序与触发点：
 *
 * ① **必须在 `dragstart` 里调 `startDrag`**。Electron 文档的示例就是
 *    `dragstart → event.preventDefault() → IPC → webContents.startDrag`。
 *    脱离 Chromium 的 drag 上下文直接调它，Windows 上拿到的是一个没有反馈的
 *    孤儿拖拽（指针按下、drag 已经 preventDefault，系统那边却起不来）。
 *    所以文件元素在按下时被临时标记成 `draggable`，真正交棒发生在 dragstart。
 *
 * ② **`prepare` 要给文件算两遍 sha256**（Host 一次、主进程再验一次），成本与体积
 *    成正比 —— 1.1 GiB 的压缩包实测约 2.5 秒。dragstart 是同步事件，等不了这么
 *    久，所以必须**悬停就预热**，按下时直接用备好的 handle。
 *
 * ③ **扩展名必须显式传**（`outputExtension`）。主进程会按 mediaType 查「默认扩展
 *    名」并改写文件名，`application/octet-stream` 的默认值是 `bin`，于是 `x.apk`
 *    被算成 `x.bin`、与真实文件名不符 → prepare 直接返回 undefined。
 *
 * 边界：只在桌面版生效（浏览器打开 Web UI 时没有 preload，这里不安装任何监听）；
 * 不接管「拖进聊天框」—— Windows 上 `startDrag` 期间 Electron 不能再当 drop
 * target（electron#7118），那条走官方 input 通道。
 *
 * @module dsh-file-drag-out/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-file-drag-out',
  factory(require) {
    const React = require('react')

    const BASE = '/dsh-file-drag-out'
    const RESOLVE_URL = `${BASE}/resolve`
    const SLOT = 'conversation.session.header.utilities'
    const ID = 'dsh-file-drag-out'

    /** 悬停多久开始预热（毫秒）：避开快速划过。 */
    const WARM_DELAY_MS = 180
    /** 预热结果的有效期（毫秒）。 */
    const WARM_TTL_MS = 120_000
    /** 拖完这段时间内吞掉 click，避免顺带把文件打开。 */
    const CLICK_GUARD_MS = 700
    /** 会话 id 落到 DOM 上的属性名。 */
    const SESSION_ATTR = 'dshFileDragSession'
    /** 记录「这个元素的 draggable 是我们改的」。 */
    const OURS = 'data-dsh-drag-out'

    /** 看上去像路径：含分隔符、不像 URL。 */
    function looksLikePath(text) {
      if (typeof text !== 'string' || text.length === 0 || text.length > 4096) return false
      if (text.includes('://')) return false
      return /[\\/]/.test(text)
    }

    /**
     * 从一个元素往上找它代表哪个文件。
     * @returns {string | undefined} 绝对路径或相对路径（Host 侧统一规范化）。
     */
    function pathOf(element) {
      if (typeof element?.closest !== 'function') return undefined

      // ① 侧栏「文件」树的条目：目录行也带这个属性，只认 file。
      const row = element.closest('[data-files-path]')
      if (row !== null && row.dataset?.filesEntry !== 'directory') {
        const path = row.dataset?.filesPath
        if (looksLikePath(path)) return path
      }

      // ② 对话里的交付物卡片：title 里是 cwd 拼出来的绝对路径。
      const presented = element.closest('[data-presented-file]')
      if (presented !== null) {
        for (const node of presented.querySelectorAll('[title]')) {
          const title = node.getAttribute('title')
          if (looksLikePath(title)) return title
        }
      }

      // ③ 审阅面板的文件选择器：属性值本身就是路径。
      const review = element.closest('[data-review-file]')
      if (review !== null) {
        const path = review.getAttribute('data-review-file')
        if (looksLikePath(path)) return path
      }

      // ④ 兜底：往上找带 title 的祖先（很多文件卡片只把路径放在 title 上）。
      let node = element
      for (let depth = 0; node !== null && depth < 8; depth += 1) {
        const title = node.getAttribute?.('title')
        if (looksLikePath(title)) return title
        node = node.parentElement
      }
      return undefined
    }

    /** 指在输入框一类可编辑区域上时不要介入。 */
    function isEditable(element) {
      if (typeof element?.closest !== 'function') return false
      return element.closest('input, textarea, [contenteditable=""], [contenteditable="true"], [role="textbox"]') !== null
    }

    const HOLD_CLASS = 'dsh-file-drag-out-holding'
    function styleOnce() {
      if (document.querySelector(`style[data-plugin-css="${ID}"]`) !== null) return
      const style = document.createElement('style')
      style.dataset.plugin = ID
      style.dataset.pluginCss = ID
      style.textContent = `.${HOLD_CLASS}{-webkit-user-select:none;user-select:none}`
      document.head.appendChild(style)
    }

    /**
     * 安装拖出交互。
     * @returns 卸载函数；环境不支持时返回空的卸载函数。
     */
    function installDragOut(window) {
      const bridge = window.dshDesktop?.fileDrag
      const usable = bridge !== undefined
        && typeof bridge.prepare === 'function'
        && typeof bridge.start === 'function'
      if (!usable) return () => {}

      styleOnce()

      /** 预热缓存：path → { promise, at }。 */
      const warm = new Map()
      /** 当前这一次按下的候选。 */
      let candidate
      let suppressClickUntil = 0

      const report = (entry) => {
        try {
          window.fetch(`${BASE}/log`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(entry),
            keepalive: true,
          }).catch(() => {})
        } catch {
          /* 打点失败不影响拖拽 */
        }
      }

      const newRequestId = () => `dsh-drag-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

      const releaseQuietly = (handle) => {
        if (typeof handle !== 'string') return
        try { bridge.release(handle) } catch { /* 已失效 */ }
      }

      const resolveAndPrepare = async (path, sessionId, requestId) => {
        const startedAt = Date.now()
        try {
          const query = new URLSearchParams({ path, sessionId })
          const response = await window.fetch(`${RESOLVE_URL}?${query.toString()}`, {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' },
          })
          if (response.ok !== true) {
            let reason = `http-${response.status}`
            try {
              const body = await response.json()
              if (typeof body?.reason === 'string') reason = body.reason
            } catch { /* 非 JSON 保留状态码 */ }
            report({ event: 'resolve-failed', reason, path, sessionId })
            return undefined
          }
          const target = await response.json()
          if (target?.ok !== true || typeof target.address !== 'string') {
            report({ event: 'resolve-invalid', path })
            return undefined
          }
          const handle = await bridge.prepare({
            kind: 'resource',
            address: target.address,
            mediaType: target.mediaType,
            name: target.name,
            ...(target.outputExtension ? { outputExtension: target.outputExtension } : {}),
          }, requestId)
          if (typeof handle !== 'string' || handle === '') {
            report({
              event: 'prepare-undefined',
              path,
              name: target.name,
              mediaType: target.mediaType,
              outputExtension: target.outputExtension,
              ms: Date.now() - startedAt,
            })
            return undefined
          }
          report({ event: 'prepare-ok', path, ms: Date.now() - startedAt })
          return handle
        } catch (error) {
          report({ event: 'prepare-threw', path, message: String(error?.message ?? error) })
          return undefined
        }
      }

      const warmUp = (path) => {
        const cached = warm.get(path)
        if (cached !== undefined && Date.now() - cached.at < WARM_TTL_MS) return cached.promise
        const sessionId = document.documentElement.dataset[SESSION_ATTR] ?? ''
        const promise = resolveAndPrepare(path, sessionId, newRequestId())
        const entry = { promise, at: Date.now(), handed: false }
        warm.set(path, entry)
        promise.then((handle) => {
          if (handle === undefined && warm.get(path) === entry) warm.delete(path)
        })
        return promise
      }

      /** 取走预热结果（可能还没准备完）。 */
      const takeWarm = (path) => {
        const cached = warm.get(path)
        if (cached === undefined) return undefined
        if (Date.now() - cached.at >= WARM_TTL_MS) {
          warm.delete(path)
          cached.promise.then(releaseQuietly)
          return undefined
        }
        cached.handed = true
        return cached.promise
      }

      /** 把元素临时标成可拖；返回复原函数。 */
      const makeDraggable = (element) => {
        const target = element?.closest?.('[data-files-path], [data-presented-file], [data-review-file]') ?? element
        if (target === null || target === undefined) return () => {}
        if (target.getAttribute('draggable') === 'true') return () => {}
        const previous = target.getAttribute('draggable')
        target.setAttribute('draggable', 'true')
        target.setAttribute(OURS, 'true')
        return () => {
          if (target.getAttribute(OURS) !== 'true') return
          if (previous === null) target.removeAttribute('draggable')
          else target.setAttribute('draggable', previous)
          target.removeAttribute(OURS)
        }
      }

      const clearCandidate = () => {
        if (candidate === undefined) return
        const held = candidate
        candidate = undefined
        document.documentElement.classList.remove(HOLD_CLASS)
        held.restore?.()
        if (held.handed !== true && held.pending !== undefined) {
          held.pending.then((handle) => { if (handle !== undefined) releaseQuietly(handle) }).catch(() => {})
        }
      }

      const onPointerOver = (event) => {
        if (candidate !== undefined) return
        if (isEditable(event.target)) return
        const path = pathOf(event.target)
        if (path === undefined || warm.has(path)) return
        window.setTimeout(() => {
          if (candidate !== undefined || warm.has(path)) return
          warmUp(path)
        }, WARM_DELAY_MS)
      }

      const onPointerDown = (event) => {
        if (event.button !== 0 || event.isPrimary === false) return
        if (isEditable(event.target)) return
        const path = pathOf(event.target)
        if (path === undefined) return

        clearCandidate()
        const warmed = takeWarm(path)
        candidate = {
          path,
          element: event.target,
          pending: warmed ?? resolveAndPrepare(
            path,
            document.documentElement.dataset[SESSION_ATTR] ?? '',
            newRequestId(),
          ),
          warm: warmed !== undefined,
          handed: false,
          restore: makeDraggable(event.target),
        }
        document.documentElement.classList.add(HOLD_CLASS)
      }

      /**
       * 真正交棒的地方 —— 官方要求的触发点。`dragstart` 是同步事件，所以只能用
       * 已经预热好的 handle；没预热完就先抑制这次浏览器拖拽并记一笔。
       */
      const onDragStart = (event) => {
        const held = candidate
        if (held === undefined) return
        event.preventDefault()

        const handleNow = held.handleNow
        if (typeof handleNow !== 'string') {
          report({ event: 'dragstart-no-handle', path: held.path, warm: held.warm })
          clearCandidate()
          return
        }
        held.handed = true
        held.restore?.()
        candidate = undefined
        document.documentElement.classList.remove(HOLD_CLASS)
        suppressClickUntil = Date.now() + CLICK_GUARD_MS
        Promise.resolve()
          .then(() => bridge.start(handleNow))
          .then((started) => report({ event: 'start-result', started, path: held.path }))
          .catch((error) => report({ event: 'start-threw', path: held.path, message: String(error?.message ?? error) }))
          .finally(() => releaseQuietly(handleNow))
      }

      /** 预热完成后把 handle 挂到当前候选上，供同步的 dragstart 使用。 */
      const adoptPending = () => {
        const held = candidate
        if (held === undefined || held.pending === undefined) return
        held.pending.then((handle) => {
          if (typeof handle !== 'string') return
          if (candidate === held) held.handleNow = handle
          else releaseQuietly(handle)
        }).catch(() => {})
      }

      const onPointerUp = () => {
        clearCandidate()
      }
      const onPointerCancel = () => {
        clearCandidate()
      }
      const onKeyDown = (event) => {
        if (event.key === 'Escape') clearCandidate()
      }
      const onClick = (event) => {
        if (Date.now() >= suppressClickUntil) return
        event.preventDefault()
        event.stopPropagation()
      }
      const onBlur = () => { clearCandidate() }

      // 按下之后立刻把「准备好了没有」挂上候选，dragstart 只做同步判断。
      const onPointerDownAdopt = (event) => {
        onPointerDown(event)
        adoptPending()
      }

      const options = { capture: true, passive: false }
      window.addEventListener('pointerover', onPointerOver, { capture: true, passive: true })
      window.addEventListener('pointerdown', onPointerDownAdopt, options)
      window.addEventListener('pointerup', onPointerUp, options)
      window.addEventListener('pointercancel', onPointerCancel, options)
      window.addEventListener('keydown', onKeyDown, { capture: true })
      window.addEventListener('dragstart', onDragStart, options)
      window.addEventListener('click', onClick, options)
      window.addEventListener('blur', onBlur)

      /** 定期把过期/没用上的预热 handle 还给主进程。 */
      const sweeper = window.setInterval(() => {
        const now = Date.now()
        for (const [path, entry] of warm) {
          if (now - entry.at < WARM_TTL_MS) continue
          warm.delete(path)
          if (entry.handed !== true) entry.promise.then(releaseQuietly).catch(() => {})
        }
      }, 30_000)

      return () => {
        clearCandidate()
        window.clearInterval(sweeper)
        for (const entry of warm.values()) if (entry.handed !== true) entry.promise.then(releaseQuietly).catch(() => {})
        warm.clear()
        window.removeEventListener('pointerover', onPointerOver, { capture: true })
        window.removeEventListener('pointerdown', onPointerDownAdopt, options)
        window.removeEventListener('pointerup', onPointerUp, options)
        window.removeEventListener('pointercancel', onPointerCancel, options)
        window.removeEventListener('keydown', onKeyDown, { capture: true })
        window.removeEventListener('dragstart', onDragStart, options)
        window.removeEventListener('click', onClick, options)
        window.removeEventListener('blur', onBlur)
      }
    }

    /** 把当前会话 id 落到 DOM 上，让全局委托能拼出 session 地址。 */
    function SessionBridge({ sessionId }) {
      React.useEffect(() => {
        const root = document.documentElement
        if (typeof sessionId !== 'string' || sessionId === '') return undefined
        root.dataset[SESSION_ATTR] = sessionId
        return () => {
          if (root.dataset[SESSION_ATTR] === sessionId) delete root.dataset[SESSION_ATTR]
        }
      }, [sessionId])
      return null
    }

    const inject = ['slots']

    function apply(ctx) {
      ctx.effect(() => installDragOut(window), 'dsh-file-drag-out: drag listeners')
      ctx.slots.inject(SLOT, () => ctx.slots.register(
        { name: SLOT, id: ID, order: -200 },
        SessionBridge,
      ))
    }

    return { inject, apply }
  },
})
