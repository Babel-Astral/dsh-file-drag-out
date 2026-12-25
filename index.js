/**
 * dsh-file-drag-out — Host half.
 *
 * 只干一件事：把「一个磁盘上的路径」翻译成桌面版拖拽 IPC 认的
 * `dsh-resource://file/session/<sessionId>/<相对路径>` 地址。
 *
 * 为什么不直接在前端拼：地址里的 sessionId 和相对路径都要求「相对于该会话的
 * cwd」，而前端只知道用户点到的那个元素上写着什么路径。cwd 在 Host 这边。
 *
 * 渲染进程拿不到路径也不能自己调原生拖拽：真正的 `webContents.startDrag`
 * 只有主进程能做，preload 已经把它暴露成 `window.dshDesktop.fileDrag`。所以本
 * 插件只需要给出地址，剩下的由官方那条通道完成。
 *
 * @module dsh-file-drag-out
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'

const BASE = '/dsh-file-drag-out'
export const RESOLVE_ROUTE = `${BASE}/resolve`
export const STATUS_ROUTE = `${BASE}/status`
export const LOG_ROUTE = `${BASE}/log`

/** 客户端打点落到哪儿：%LOCALAPPDATA%\dsh-file-drag-out\journal.jsonl */
export function journalPath() {
  const root = process.env.LOCALAPPDATA ?? process.env.XDG_STATE_HOME ?? tmpdir()
  return join(root, 'dsh-file-drag-out', 'journal.jsonl')
}

/** 追加一行 JSON；失败就算了，打点不能影响拖拽本身。 */
function appendJournal(entry) {
  try {
    const file = journalPath()
    mkdirSync(join(file, '..'), { recursive: true })
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, 'utf8')
  } catch {
    /* 忽略：打点是诊断用的 */
  }
}

/** 扩展名 → MIME。主进程用它对文件名做校验（`resolveDragFileName`），猜错会把文件名改掉。 */
const MEDIA_TYPES = {
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  log: 'text/plain',
  json: 'application/json',
  jsonl: 'application/x-ndjson',
  yml: 'text/yaml',
  yaml: 'text/yaml',
  toml: 'text/plain',
  ini: 'text/plain',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  jsx: 'text/javascript',
  ts: 'text/plain',
  tsx: 'text/plain',
  css: 'text/css',
  html: 'text/html',
  htm: 'text/html',
  xml: 'application/xml',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  '7z': 'application/x-7z-compressed',
  rar: 'application/vnd.rar',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  wasm: 'application/wasm',
}

/** 把路径里的反斜杠统一成正斜杠，去掉 `./` 前缀与尾部分隔符。 */
export function normalizePath(path) {
  return String(path)
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
}

/** 判断是不是 Windows 盘符 / UNC / 以斜杠开头的绝对路径。 */
export function isAbsolutePath(path) {
  return /^[A-Za-z]:\//.test(path) || path.startsWith('//') || path.startsWith('/')
}

/** 猜测媒体类型；未知扩展名回退到二进制流（主进程会保留原扩展名）。 */
export function mediaTypeOf(path) {
  const extension = extname(String(path)).replace(/^\./, '').toLowerCase()
  return MEDIA_TYPES[extension] ?? 'application/octet-stream'
}

/** 文件名（去掉目录），主进程会拿它与真实文件名比对。 */
export function fileNameOf(path) {
  const normalized = normalizePath(path)
  const cut = normalized.lastIndexOf('/')
  return cut < 0 ? normalized : normalized.slice(cut + 1)
}

/**
 * 真实扩展名（不带点、已清洗成主进程允许的字符集）。
 *
 * 这个值必须随 prepare 请求一起发出去。主进程的 `resolveDragFileName()` 会先按
 * mediaType 查「该类型的默认扩展名」，只要那个默认值与真实后缀不同，文件名就会被
 * 改写 —— 于是 `basename(真实路径)` 与它算出来的名字不一致，prepare 直接返回
 * undefined，表现就是「拖不动，而且没有任何提示」。
 *
 * 实测 `application/octet-stream` 的默认扩展名是 `bin`，所以 `.apk` / `.exe` /
 * `.iso` / `.msi` 这类会被改成 `xxx.bin`。传了 `outputExtension` 就走 `explicit`
 * 分支，压过 MIME 推导，文件名原样保留。
 */
export function extensionOf(path) {
  const name = fileNameOf(path)
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return ''
  return name.slice(dot + 1).replace(/[^a-z\d_-]/giu, '')
}

/** 会话文件地址，格式与官方 `sessionFileAddress()` 完全一致。 */
export function sessionFileAddress(sessionId, relativePath) {
  const encoded = normalizePath(relativePath)
    .split('/')
    .map((segment) => encodeURIComponent(segment).replace(/%3A/gi, ':'))
    .join('/')
  return `dsh-resource://file/session/${encodeURIComponent(sessionId)}/${encoded}`
}

/** 若 `path` 位于 `root` 之下，返回相对路径；否则 undefined。 */
export function relativeUnder(root, path) {
  const normalizedRoot = normalizePath(root).replace(/\/+$/, '')
  const normalizedPath = normalizePath(path)
  if (normalizedRoot === '') return undefined
  if (normalizedPath === normalizedRoot) return ''
  const caseless = /^[A-Za-z]:\//.test(normalizedRoot) || normalizedRoot.startsWith('//')
  const head = normalizedPath.slice(0, normalizedRoot.length + 1)
  const matches = caseless ? head.toLowerCase() === `${normalizedRoot.toLowerCase()}/` : head === `${normalizedRoot}/`
  if (!matches) return undefined
  const rest = normalizedPath.slice(normalizedRoot.length + 1)
  if (rest === '' || rest.split('/').some((part) => part === '' || part === '.' || part === '..')) return undefined
  return rest
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}

// 只读这两个能力：注册 HTTP 路由，以及复用连接层的准入判断。
export const inject = ['webServer']

/** 收集候选根目录与各自的 sessionId 列表。 */
async function candidateRoots(ctx) {
  const roots = []
  const registry = ctx.get('workspaceRegistry')
  if (registry !== undefined && typeof registry.list === 'function') {
    for (const workspace of registry.list()) {
      if (typeof workspace?.path !== 'string' || workspace.path === '') continue
      roots.push({ root: workspace.path, sessionIds: Array.isArray(workspace.sessionIds) ? workspace.sessionIds : [] })
    }
  }
  if (roots.length === 0) {
    const workingDirectory = ctx.get('workingDirectory')
    if (typeof workingDirectory?.defaultDirectory === 'string') {
      roots.push({ root: workingDirectory.defaultDirectory, sessionIds: [] })
    }
  }
  return roots
}

/** 会话的 cwd；查不到就 undefined。 */
function cwdOf(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const sessions = ctx.get('sessions')
  const session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
  const cwd = session?.header?.cwd
  return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
}

/** 挑一个能覆盖该路径的 sessionId：请求里给的最优先。 */
function pickSessionId(ctx, roots, requested, root) {
  if (typeof requested === 'string' && requested !== '' && cwdOf(ctx, requested) !== undefined) return requested
  const matching = roots.find((candidate) => normalizePath(candidate.root) === normalizePath(root))
  const known = matching?.sessionIds ?? []
  for (let index = known.length - 1; index >= 0; index -= 1) {
    if (cwdOf(ctx, known[index]) !== undefined) return known[index]
  }
  // 内存里查不到 header 时仍返回最后一个：Host 会用持久化日志再核对一遍，
  // 核对不过就返回 null，前端表现为「这一下没拖出去」，不会拖出错误的文件。
  return known.length > 0 ? known[known.length - 1] : undefined
}

/**
 * 解析一次拖出请求。
 * @returns {Promise<{ok: boolean, address?: string, name?: string, mediaType?: string, reason?: string}>}
 */
export async function resolveDragTarget(ctx, request) {
  const raw = typeof request?.path === 'string' ? request.path.trim() : ''
  if (raw === '') return { ok: false, reason: 'empty-path' }
  const path = normalizePath(raw)
  const roots = await candidateRoots(ctx)
  if (roots.length === 0) return { ok: false, reason: 'no-workspace' }

  let best
  for (const candidate of roots) {
    const relativePath = relativeUnder(candidate.root, path)
    if (relativePath === undefined || relativePath === '') continue
    if (best === undefined || candidate.root.length > best.root.length) best = { ...candidate, relativePath }
  }

  if (best === undefined && isAbsolutePath(path) === false) {
    // 相对路径：只能借请求里那个会话的 cwd。
    const cwd = cwdOf(ctx, request?.sessionId)
    if (cwd !== undefined) {
      const relativePath = relativeUnder(cwd, `${normalizePath(cwd)}/${path}`)
      if (relativePath !== undefined && relativePath !== '') best = { root: cwd, relativePath, sessionIds: [] }
    }
  }
  if (best === undefined) return { ok: false, reason: 'outside-workspace' }

  const sessionId = pickSessionId(ctx, roots, request?.sessionId, best.root)
  if (sessionId === undefined) return { ok: false, reason: 'no-session' }

  return {
    ok: true,
    address: sessionFileAddress(sessionId, best.relativePath),
    name: fileNameOf(best.relativePath),
    mediaType: mediaTypeOf(best.relativePath),
    outputExtension: extensionOf(best.relativePath),
    relativePath: best.relativePath,
  }
}

export function apply(ctx) {
  ctx.inject(['webServer'], (scoped) => {
    /** 连接层准入：非产品页面的请求直接挡掉（与其它插件同一套判据）。 */
    const rejected = (req, res) => {
      const connection = scoped.get('connection')
      if (connection === undefined || typeof connection.requestRejection !== 'function') return false
      const rejection = connection.requestRejection(req)
      if (rejection === undefined) return false
      res.writeHead(rejection)
      res.end()
      return true
    }

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: RESOLVE_ROUTE,
      handler: async (req, res) => {
        if (rejected(req, res)) return
        if (req.method !== 'GET') {
          res.writeHead(405, { Allow: 'GET' })
          res.end()
          return
        }
        const url = new URL(req.url ?? RESOLVE_ROUTE, 'http://localhost')
        try {
          const result = await resolveDragTarget(scoped, {
            path: url.searchParams.get('path') ?? '',
            sessionId: url.searchParams.get('sessionId') ?? undefined,
          })
          sendJson(res, result.ok ? 200 : 404, result)
        } catch (error) {
          sendJson(res, 500, { ok: false, reason: 'failed', message: String(error?.message ?? error) })
        }
      },
    }), 'dsh-file-drag-out: resolve route')

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: STATUS_ROUTE,
      handler: async (req, res) => {
        if (rejected(req, res)) return
        const roots = await candidateRoots(scoped)
        sendJson(res, 200, {
          ok: true,
          platform: process.platform,
          workspaceRoots: roots.map((candidate) => candidate.root),
          mediaTypes: Object.keys(MEDIA_TYPES).length,
          journal: journalPath(),
        })
      },
    }), 'dsh-file-drag-out: status route')

    // 客户端把每一次拖动尝试的结果打到这儿：失败时不用开 DevTools 也能定位。
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: LOG_ROUTE,
      handler: async (req, res) => {
        if (rejected(req, res)) return
        if (req.method !== 'POST') {
          res.writeHead(405, { Allow: 'POST' })
          res.end()
          return
        }
        const body = await new Promise((resolve) => {
          let text = ''
          req.on('data', (chunk) => {
            text += chunk
            if (text.length > 8192) req.destroy()
          })
          req.on('end', () => resolve(text))
          req.on('error', () => resolve(text))
        })
        try {
          appendJournal(JSON.parse(body === '' ? '{}' : body))
          sendJson(res, 200, { ok: true })
        } catch {
          sendJson(res, 400, { ok: false, reason: 'bad-json' })
        }
      },
    }), 'dsh-file-drag-out: log route')
  })
}
