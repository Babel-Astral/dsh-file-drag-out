/**
 * dsh-file-drag-out 自检：纯函数 + 客户端接线的不变量。
 * 跑法：set ELECTRON_RUN_AS_NODE=1 && "E:\deepseek\DeepSeek Harness.exe" selftest.mjs
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  extensionOf,
  fileNameOf,
  isAbsolutePath,
  mediaTypeOf,
  normalizePath,
  relativeUnder,
  sessionFileAddress,
  LOG_ROUTE,
  RESOLVE_ROUTE,
  STATUS_ROUTE,
} from './index.js'

const here = dirname(fileURLToPath(import.meta.url))
let passed = 0
const failures = []

function check(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`PASS ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  } else {
    failures.push(name)
    console.log(`FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

// 1. 路径规范化
check('反斜杠转正斜杠', normalizePath('C:\\a\\b\\c.md') === 'C:/a/b/c.md')
check('去掉 ./ 前缀', normalizePath('./src/x.ts') === 'src/x.ts')
check('去掉尾部斜杠', normalizePath('src/dir/') === 'src/dir')
check('绝对路径判定', isAbsolutePath('C:/x') && isAbsolutePath('//server/share') && !isAbsolutePath('src/x'))

// 2. 相对路径求解
check('根下文件', relativeUnder('C:/ws', 'C:/ws/a/b.md') === 'a/b.md')
check('大小写不敏感', relativeUnder('c:/ws', 'C:/WS/a.md') === 'a.md')
check('根之外返回 undefined', relativeUnder('C:/ws', 'C:/other/a.md') === undefined)
check('根自身返回空串', relativeUnder('C:/ws', 'C:/ws') === '')
check('拒绝 .. 穿越', relativeUnder('C:/ws', 'C:/ws/../secret') === undefined)
check('更长的根优先（嵌套工作区）', relativeUnder('C:/ws/sub', 'C:/ws/sub/x.md') === 'x.md')

// 3. 地址与文件名
check('中文路径编码', sessionFileAddress('session-1', '交付/报告 v2.md')
  === 'dsh-resource://file/session/session-1/%E4%BA%A4%E4%BB%98/%E6%8A%A5%E5%91%8A%20v2.md')
check('盘符冒号不被编码', sessionFileAddress('s', 'C:/a.md').endsWith('/C:/a.md'))
check('取文件名', fileNameOf('C:/a/4B 语言风格微调_交付报告.md') === '4B 语言风格微调_交付报告.md')

// 4. MIME
check('markdown', mediaTypeOf('x.MD') === 'text/markdown')
check('png', mediaTypeOf('a.png') === 'image/png')
check('docx', mediaTypeOf('a.docx').startsWith('application/vnd.openxmlformats'))
check('未知扩展名回退二进制', mediaTypeOf('a.weirdext') === 'application/octet-stream')

// 4b. 真实扩展名（必须随请求发出去，压过 MIME 默认值）
check('apk 后缀', extensionOf('C:/x/DZMM_rev_full.apk') === 'apk')
check('zip 后缀', extensionOf('C:/x/交付包.zip') === 'zip')
check('无扩展名为空', extensionOf('C:/x/LICENSE') === '')
check('点开头不算扩展名', extensionOf('C:/x/.gitignore') === '')
check('末尾点为空', extensionOf('C:/x/name.') === '')
check('主进程会拒绝的字符被剔掉', extensionOf('C:/x/a.b:c') === 'bc')
check('中文后缀为空', extensionOf('C:/x/报告') === '')

// 5. 路由常量（前端按这两个地址取数据）
check('resolve 路由', RESOLVE_ROUTE === '/dsh-file-drag-out/resolve')
check('status 路由', STATUS_ROUTE === '/dsh-file-drag-out/status')
check('log 路由', LOG_ROUTE === '/dsh-file-drag-out/log')

// 6. 客户端接线的不变量
const client = readFileSync(join(here, 'client.js'), 'utf8')
check('走官方 fileDrag 通道', client.includes('dshDesktop?.fileDrag'))
check('先 prepare 再 start', client.indexOf('bridge.prepare(') < client.indexOf('bridge.start('))
check('在 dragstart 里交棒（官方要求的触发点）', client.includes("addEventListener('dragstart', onDragStart"))
check('dragstart 里先 preventDefault', client.includes('event.preventDefault()'))
check('悬停预热', client.includes('WARM_DELAY_MS'))
check('按下时临时设 draggable', client.includes("setAttribute('draggable', 'true')"))
check('没备好就不启动孤儿拖拽', client.includes("'dragstart-no-handle'"))
check('把真实扩展名带过去', client.includes('outputExtension: target.outputExtension'))
check('prepare 失败会打点', client.includes("event: 'prepare-undefined'"))
check('抑制原生 HTML5 dragstart', client.includes("addEventListener('dragstart'"))
check('拖完吞掉 click', client.includes('CLICK_GUARD_MS'))
check('侧栏文件树来源', client.includes('[data-files-path]'))
check('交付物卡片来源', client.includes('[data-presented-file]'))
check('不介入输入框', client.includes("[role=\"textbox\"]"))
check('注册 sessionId 桥', client.includes('dshFileDragSession'))
check('无 preload 时静默退出', /if \(!usable\) return/.test(client))

console.log(`\n${passed}/${passed + failures.length} checks passed`)
if (failures.length > 0) {
  console.log(`failed: ${failures.join(', ')}`)
  process.exit(1)
}
