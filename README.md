# 📂 本地文件浏览器 (local-file-browser)

一个零依赖、纯 Node.js 实现的本地文件夹浏览器：把本机多个文件夹变成网页，支持在线播放视频/音频、在线查看 PDF/图片/文本，其他文件一键下载。

## ✨ 功能特性

### 文件浏览
- 支持配置**多个根目录**，顶部一键切换
- 文件夹排最前，显示文件类型图标与大小
- 点击文件夹进入子目录，支持面包屑导航与返回上级
- 文件列表内存缓存（目录内容变化自动失效），浏览不重复读盘

### 🔎 搜索
- 实时搜索文件名：输入防抖 300ms，**按回车立即搜索**
- **搜索范围可切换**「当前根 / 全部根」：全部根时并行遍历所有根目录，结果标注来源根；每根设有结果配额、先到先得，避免超大硬盘把名额占满
- **结果一律新标签页打开**：文件夹 → `/local/#/<i>/<相对路径>`；文件 → `/local/#/<i>/<所在目录>?open=<文件名>`（进目录后按类型自动打开该文件：视频/音频进播放器、PDF 进阅读浮层、图片/文本/docx 与点击行为一致、zip/rar 等不可预览格式弹出「是否下载」对话框）——当前页的搜索结果保持不动
- **含文件夹名**：除文件名外也匹配上级目录名（如搜「华罗庚 和差问题」）
- 多关键词空格 AND、全角/半角与大小写归一化、按匹配度排序、结果上限与超时保护
- 搜索结果缓存 60s；**转码完成、删源或刷新列表后主动失效**，不会看到过期结果

### 在线查看 / 播放
| 文件类型 | 点击行为 |
|---|---|
| 文件夹 | 进入该文件夹列表 |
| 视频 (mp4/webm/mov/m4v/ogv…) | 页面内嵌播放，支持拖动进度条（HTTP Range 206 分片）；浏览器不支持的格式（avi/mkv/flv/wmv…）可选择本地转码 MP4 或云点播播放 |
| 音频 (mp3/wav/m4a/flac…) | 页面内嵌播放 |
| PDF | 浏览器内置阅读器在线查看，支持分片渐进加载（大文件秒开） |
| 图片 (jpg/png/gif/webp…) | 新标签页查看 |
| 文本 (txt/md/json/py/js 等 30+ 种) | 页面内浮层预览（超过 2MB 自动转下载） |
| 其他文件 | 直接下载 |

- **预览浮层一键下载**：播放器（音频/视频）、PDF、文本、DOCX 预览浮层右上角都有「⬇ 下载」按钮，可随时下载当前预览的原文件

### 🎵 开心音乐台
顶栏「♪ 音乐台」打开右侧抽屉，把音频和**视频**混编成一个播放列表，边听边继续浏览文件；收起后左下角保留迷你播放条。

- **播放模式**：列表循环 / 单曲循环 / 顺序播放；上一首、下一首手动切歌始终循环到底，不按模式停
- **倍速**：0.5x / 0.75x / 1.0x / 1.25x / 1.5x / 2.0x / 2.5x / 3.0x 共 8 档，点最右侧表盘图标选择；切歌、重开面板都不会回落
- **播放定时**：无限制 / 自定义分钟（默认 30，可改 1–1440），到点自动暂停；最左侧时钟图标上直接显示倒计时
- **批量加入**：文件列表右上「批量加入音乐台」进入选择态，首列图标变成勾选框。只有音视频可勾，文件夹照常点进去继续挑（跨目录不丢已选）；底部条提供 全选（N）/ 清空 / 加入音乐台（N）/ 退出，`Esc` 也能退出；已在列表里的条目自动跳过
- **列表内筛选**：批量加入左边的放大镜展开输入框，纯前端即时过滤当前列表（目录或搜索结果），命中词高亮并显示「命中/总数」；✕、`Esc`、或再点一次放大镜都能一键清空，不发任何请求
- **关闭语义**：面板 ✕ 在**播放中**只最小化到迷你条，**已暂停**则整个关闭；迷你条自带 ✕，点了停止播放并收起。关闭状态会记住，刷新后不会自己弹回来（列表、当前曲目、进度都还在，点顶栏按钮随时叫回）
- **只取音轨（省流量）**：视频加入音乐台后，服务端会用 ffmpeg 把音轨抽成独立的 m4a/mp3 缓存（能 `-c:a copy` 就只换容器，秒级、无损），播放时只拉这份几 MB 的音轨，**不会把整个视频读下来**；列表里会打「仅音轨」标记。抽取失败/原片太小/省不了多少时自动回退原文件，功能不退化，缓存超限按最久未使用自动清理（见 `audioCache` 配置）
- **时长列**：只在打开面板时做一次探测（服务端 ffprobe 一次请求拿到时长，结果缓存），平时零请求；连 mkv/flv 也能显示真实时长，读不出才显示 `--:--`
- 播放列表、当前曲目、倍速、定时分钟数保存在 localStorage

### 便捷体验
- **头部自适应（iPad / 手机）**：标题、搜索在第一行，根目录与快捷访问合并成一行横向滑动，不再逐行竖排；iPad 竖屏头部从 155px 压到 82px，桌面也保持两条行高（约 90px）
- **URL hash 路由**：当前所在目录写入 URL（`#/2/学习`），刷新不丢位置，浏览器前进/后退可用，链接可直接分享/收藏
- **滚动位置记忆**：刷新后自动回到之前的滚动位置（sessionStorage）
- **⭐ 快捷访问栏**：config.json 配置常用文件夹，一键直达
- **进度自动备份**：高思清单页（`/static/maths/index.html`）的勾选进度自动备份到服务端 `data/maths-progress.json`——本地一改即推送，打开页面按时间戳与服务器对账（谁新用谁），换浏览器或清缓存后打开自动恢复

### 稳定性与安全
- 路径穿越防护：字符串前缀 + realpath 双重校验，符号链接也无法逃出根目录
- 文件流错误处理：读取失败不挂起，客户端断开自动停止磁盘 IO
- 配置热重载：修改 config.json 自动生效（无需重启），失败保留旧配置
- 端口占用检测：启动时端口被占用会给出清晰的清理指引
- 缓存：目录列表（mtime 失效 + TTL 兜底）、文件属性（5s）、前端页面（内存）、搜索结果（60s，文件变动后主动失效）

## 🚀 快速开始

要求：Node.js ≥ 18（无需安装任何 npm 依赖）

```bash
cd local-file-browser
node server.js
```

浏览器打开 `http://localhost:3002` 即可。

## ⚙️ 配置 (config.json)

```json
{
  "port": 3002,
  "cacheTtlSeconds": 60,
  "logRequests": true,
  "pdfPreloadPages": 3,
  "searchTimeoutMs": 10000,
  "searchMaxDepth": 6,
  "searchMaxResults": 200,
  "ffmpegPath": "ffmpeg",
  "ffprobePath": "ffprobe",
  "deleteSourceAfterTranscode": true,
  "cloudVodServer": "",
  "audioCache": {
    "enabled": true,
    "maxMB": 2048,
    "minSrcMB": 8,
    "maxAudioRatio": 0.7
  },
  "roots": [
    { "name": "视频库", "path": "/Users/zhuhui/Movies" },
    { "name": "音乐库", "path": "/Users/zhuhui/Music" },
    { "name": "文档库", "path": "/Users/zhuhui/Documents" }
  ],
  "shortcuts": [
    { "name": "学习资料", "root": 2, "path": "/学习" },
    { "name": "视频缓存", "root": 0, "path": "/bilibili" }
  ]
}
```

| 字段 | 说明 | 默认值 |
|---|---|---|
| `port` | 服务端口 | 3002 |
| `cacheTtlSeconds` | 目录列表缓存的兜底过期时间（秒） | 60 |
| `logRequests` | 是否打印请求日志（时间/方法/URL/状态码/耗时） | true |
| `pdfPreloadPages` | PDF 预加载页数（滑动窗口，公网慢链路可调大以获得无感翻页） | 3 |
| `searchTimeoutMs` | 搜索整体超时（毫秒）。Windows 网络盘/大目录遍历慢时可调大，避免未遍历完即被截断导致搜不到 | 10000 |
| `searchMaxDepth` | 搜索最大递归深度（层） | 6 |
| `searchMaxResults` | 搜索返回结果上限（条） | 200 |
| `ffmpegPath` | ffmpeg 可执行文件路径（视频转码用）。Windows 需填完整路径如 `C:\ffmpeg\bin\ffmpeg.exe` | ffmpeg |
| `ffprobePath` | ffprobe 可执行文件路径（视频编码检测用） | ffprobe |
| `deleteSourceAfterTranscode` | 转码成功且产物校验通过后是否删除源文件（省空间）；设为 `false` 则保留源文件 | true |
| `cloudVodServer` | 云点播服务地址：完整 URL（如 `http://localhost:8787`）用指定地址；`"current"` 或 `"self"` 用当前页面 origin（需反向代理 `/vod/` 到云点播服务）；留空不启用云点播按钮 | 空（不启用） |
| `audioCache.enabled` | 音乐台「只取音轨」总开关：把视频里的音轨抽成 m4a/mp3 缓存后播放，避免听歌时把整个视频读下来 | true |
| `audioCache.maxMB` | 音轨缓存目录（`data/audio-cache/`）容量上限，超出后按最久未使用清理 | 2048 |
| `audioCache.minSrcMB` | 原文件小于该体积则不抽（省不了多少流量，还多一次转封装） | 8 |
| `audioCache.maxAudioRatio` | 预估音轨体积占原片比例超过该值时也不抽（如纯音频容器改名的假视频） | 0.7 |
| `audioCache.dir` | 音轨缓存目录（默认项目内 `data/audio-cache/`，可指向其它盘） | `data/audio-cache` |
| `roots` | 根目录数组：`name` 显示名、`path` 本地绝对路径 | 必填 |
| `shortcuts` | 快捷访问：`root` 根目录索引（对应 roots 顺序）、`path` 该根目录内的相对路径 | 可选 |

> 表中「默认值」为 `config.example.json` 的示例值；**实际运行以你的 `config.json` 为准**（如 `searchTimeoutMs` / `searchMaxDepth` / `searchMaxResults` 均按 config.json 中的取值生效）。

> 修改 config.json 后自动热重载，无需重启进程。
>
> **视频转码依赖**：浏览器无法直接播放的视频（如 VP6 编码的 .flv）会在播放时提示是否转码为 MP4。转码需要安装 ffmpeg/ffprobe 并配置上方两个路径（macOS 可用 `brew install ffmpeg`；Windows 到 ffmpeg 官网下载后填完整路径）。

## ☁️ 云点播播放

对于浏览器无法直接播放的视频格式（avi、mkv、flv、wmv 等），点击播放时会弹出三选一对话框：

- **取消**：关闭对话框，不播放
- **转换**：本地 ffmpeg 转码为 MP4 后播放（耗时取决于文件大小，转码期间可取消）
- **云点播播放**：通过 [cloud-vod-player](https://github.com/huayeta/cloud-video-player) 服务实时转码为 HLS 播放，支持拖动进度条、seek 到任意位置（未缓存区域会自动创建新转码会话）

### 配置云点播服务

在 `config.json` 中设置 `cloudVodServer`：

```json
{
  "cloudVodServer": "http://localhost:8787"
}
```

| 配置值 | 说明 |
|---|---|
| `"http://localhost:8787"` | 用指定地址请求云点播服务（独立端口/域名部署时用此模式） |
| `"current"` 或 `"self"` | 用当前页面的 origin（`window.location.origin`）作为云点播地址，适合把 cloud-vod-player 反向代理到同域名下 |
| 留空 / 不配置 | 不显示"云点播播放"按钮 |

使用 `"current"` 模式时，需配置反向代理把 `/vod/*` 路径代理到 cloud-vod-player 服务（默认端口 8787，basePath 为 `/vod`）：

```nginx
location /vod/ {
    proxy_pass http://localhost:8787/vod/;
}
```

cloud-vod-player 所有资源（embed.js、m3u8、视频分片、API）都在 `/vod/` 路径下，反向代理这一个前缀即可。

## 📡 API

| 接口 | 说明 |
|---|---|
| `GET /` | 前端页面 |
| `GET /api/roots` | 根目录列表 + 校验后的快捷访问（无效条目自动跳过） |
| `GET /api/list?root=0&path=/子目录` | 列出某根目录下某路径的文件列表（JSON，文件夹排前） |
| `GET /api/search?root=0&q=关键词&scope=all&inPath=1` | 递归搜索（`scope=all` 搜全部根、`inPath=1` 含文件夹名；JSON） |
| `GET /api/search-stream?root=0&q=关键词&scope=all&inPath=1` | 流式递归搜索（NDJSON，边搜边出，前端实际使用） |
| `GET /file?root=0&path=/xxx.mp4` | 读取文件：视频/音频/PDF 支持 Range 206 分片，PDF/图片/文本 inline 查看，其他 attachment 下载 |
| `GET /api/reload` | 手动重载 config.json 与 public/index.html（与自动热重载等效） |
| `GET /static/<相对路径>` | 提供 `public/` 下的通用静态资源（白名单扩展名，如 `/static/maths/index.html`） |
| `GET /favicon.ico` | 站点图标（16/32/48/64 内嵌 PNG，1587 字节），`Cache-Control: no-cache` |
| `GET /favicon.svg` | 站点图标矢量版，支持 SVG 图标的浏览器优先采用 |

响应头 `X-Cache: HIT / MISS` 标识目录列表是否命中缓存。

## 🛠 常用命令

```bash
# 前台启动（Ctrl+C 正常退出）
node server.js

# 后台启动 / 关闭
nohup node server.js &
pkill -f "node server.js"

# 端口被占用时排查
lsof -nP -iTCP:3002 -sTCP:LISTEN
kill <PID>
```

## 📁 项目结构

```
local-file-browser/
├── server.js          # HTTP 服务：路由、缓存、路径安全、文件流（零依赖）
├── config.json        # 配置：端口、根目录、快捷访问、缓存参数
├── public/
│   ├── index.html     # 单页前端：文件列表、播放器、音乐台、文本预览、快捷栏
│   ├── favicon.ico    # 站点图标（多尺寸 ICO）
│   └── favicon.svg    # 站点图标矢量版
└── package.json       # 仅定义启动脚本（npm start）
```
