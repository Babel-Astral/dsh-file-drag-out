# dsh-file-drag-out

[English](README.md) | 中文

长按 DSH 里的一个文件，把它**拖到别的软件**里（QQ、WorkBuddy、资源管理器、桌面……），
和资源管理器里拖文件一样。

## 为什么需要它

桌面版其实已经把这套能力做完了，只是没人接线：

| 层 | 已有的东西 |
|---|---|
| 主进程 | `ipcMain.handle('dsh-desktop:file-drag-{prepare,start,release,cancel}')` → `webContents.startDrag({file, icon})` |
| preload | `window.dshDesktop.fileDrag.{prepare, start, cancel, release}` |
| Host | `resolveDragResource(address)`，只接受 `dsh-resource://file/session/<sessionId>/<相对路径>` |
| 前端 | **没有任何调用方** |

所以拖不出去不是做不到，是差一个「按按钮的人」。本插件就是那个人：它只补两件事 ——
一个把路径翻译成 session 地址的 Host 路由，以及一组长按/拖动的事件监听。

## 怎么用

1. 把鼠标**按住**一个文件约 0.3 秒（侧栏「文件」树里的文件，或对话里的文件卡片）；
   光标会变成抓手，此时文件图标已经在后台准备好了。
2. 按住继续移动 —— 系统拖拽接管，把光标移到 QQ / WorkBuddy / 资源管理器上松手即可。

按 Esc、或者松手时不移动，就是普通的点击，不会拖。

## 生效范围

- **只有桌面版**有效。浏览器直接访问 `http://127.0.0.1:<port>` 打开的那个界面没有
  preload，`window.dshDesktop` 不存在，插件会静默不安装任何监听（不抢点击、不报错）。
- 拖出去的是**磁盘上那个真实文件**（工作区里的原件），不是副本。
- 一次拖一个文件。多选批量拖需要主进程配合，本插件不做。

## 结构

```
index.js    Host 半：GET /dsh-file-drag-out/resolve?path=&sessionId=
            → 定位所属工作区根 → 求相对路径 → 拼 dsh-resource 地址 + MIME
            GET /dsh-file-drag-out/status  → 自检用，列出识别到的工作区根
client.js   浏览器半：长按 → 解析地址 → fileDrag.prepare → 移动即 start
            （另注册一个 0 尺寸的 header 组件，把当前 sessionId 落到 DOM 上）
```

路径来源按优先级：侧栏文件树的 `data-files-path`（只认 file 行）→ 交付物卡片的
`title`（cwd 拼出的绝对路径）→ 审阅面板的 `data-review-file` → 往上找带路径的 `title`。

## 已知边界

- Windows 上 `startDrag` 期间 Electron 自身不能再当 drop target
  （[electron#7118](https://github.com/electron/electron/issues/7118)），所以「拖回 DSH
  自己的聊天框」不走这条路 —— 那条由官方 input 通道负责，与本插件无关。
- 文件名里如果带 `:` `?` `*` 这类字符，主进程校验文件名的逻辑会认为不匹配，
  这一次拖拽会安静地失败（不会拖出错的文件）。

## 自检

```bat
set ELECTRON_RUN_AS_NODE=1
"E:\deepseek\DeepSeek Harness.exe" selftest.mjs
```
