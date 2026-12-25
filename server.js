const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { URL } = require('url');
const { execFile, spawn } = require('child_process');

// ============================================================
// 配置加载
// ============================================================
function loadConfig() {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
  if (!Array.isArray(cfg.roots) || cfg.roots.length === 0) {
    throw new Error('config.json 中未配置任何根目录 roots，请先编辑 config.json');
  }
  // 校验根目录是否存在，并转成绝对路径
  cfg.roots = cfg.roots.map((r, i) => {
    const abs = path.resolve(r.path);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      console.error(`⚠️  根目录不存在或不是文件夹 [${i}] "${r.name}": ${abs}`);
      return null;
    }
    return { name: r.name || `根目录${i + 1}`, path: abs, realPath: fs.realpathSync(abs) };
  }).filter(Boolean);
  if (cfg.roots.length === 0) {
    throw new Error('所有配置的根目录都无效，请检查 config.json');
  }
  // shortcuts 未配置时为空数组
  if (!Array.isArray(cfg.shortcuts)) cfg.shortcuts = [];
  return cfg;
}

let CONFIG;
try {
  CONFIG = loadConfig();
} catch (e) {
  console.error('❌ ' + e.message);
  process.exit(1);
}
const PORT = CONFIG.port || 3001;

// ============================================================
// 缓存
//   · 目录列表缓存：目录自身 mtime/size 变化即失效 + TTL 兜底 + FIFO 上限
//   · 文件属性缓存：短 TTL，/file 分片播放（拖动进度条）时避免反复 stat
//   · index.html：启动时读入内存，不再每次请求读盘
// ============================================================
const LIST_CACHE_TTL_MS = (CONFIG.cacheTtlSeconds || 60) * 1000; // 默认 60s 兜底
const LIST_CACHE_MAX = 1000;  // 最多缓存 1000 个目录，超出按插入顺序淘汰
const listCache = new Map();  // key: `${rootIndex}:${rel}` → { entries, dirMtimeMs, dirSize, cachedAt }

const STAT_CACHE_TTL_MS = 5000; // 文件属性缓存 5 秒
const STAT_CACHE_MAX = 5000;
const statCache = new Map();    // key: 绝对路径 → { size, isDir, cachedAt }

let INDEX_HTML = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
// 页面 ETag：内容 hash，配合 304 协商缓存——浏览器每次都验证，改动后立即拿到新版，未改动则 304 不传 body
function computeIndexEtag() {
  return '"' + require('crypto').createHash('md5').update(INDEX_HTML).digest('hex') + '"';
}
let INDEX_ETAG = computeIndexEtag();

// 重新读入 public/index.html（改完前端不用重启服务，调用 /api/reload 即可生效）
function reloadIndexHtml() {
  try {
    INDEX_HTML = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
    INDEX_ETAG = computeIndexEtag();
    return true;
  } catch (e) {
    console.error(`❌ 页面重载失败（保留旧页面）: ${e.message}`);
    return false;
  }
}

// 带缓存的文件 stat（供 /file 使用）
function statCached(full) {
  const now = Date.now();
  const hit = statCache.get(full);
  if (hit && now - hit.cachedAt < STAT_CACHE_TTL_MS) {
    return hit;
  }
  const s = fs.statSync(full);
  const info = { size: s.size, isDir: s.isDirectory(), cachedAt: now };
  statCache.set(full, info);
  if (statCache.size > STAT_CACHE_MAX) {
    const oldest = statCache.keys().next().value;
    statCache.delete(oldest);
  }
  return info;
}

// 主动失效某目录的列表缓存：转码产出/删除源文件后立即让 /api/list 反映最新内容，
// 不必等目录 mtime 变化或 60s TTL 兜底（网络盘上 mtime 精度/延迟不可靠）
function invalidateListCacheForDir(rootIndex, dirFull) {
  const root = CONFIG.roots[rootIndex];
  let rel = '';
  if (root) rel = path.relative(root.path, dirFull).split(path.sep).join('/');
  listCache.delete(`${rootIndex}:${rel}`);
}

// ============================================================
// 配置热重载：修改 config.json 后自动生效，无需重启
//   · 手动触发：GET /api/reload
//   · 自动触发：fs.watch 监听 config.json 变化（防抖 300ms）
//   重载成功会清空所有缓存（目录列表 + 文件属性）
// ============================================================
const CONFIG_PATH = path.join(__dirname, 'config.json');
let reloadTimer = null;

function reloadConfig() {
  try {
    const cfg = loadConfig();
    CONFIG = cfg;
    listCache.clear();
    statCache.clear();
    reloadIndexHtml();
    console.log(`🔄 配置已热重载: ${CONFIG.roots.length} 个根目录 (${new Date().toLocaleTimeString()})`);
    return true;
  } catch (e) {
    // 保留旧配置，不让一次坏配置把服务搞挂
    console.error(`❌ 配置重载失败（保留旧配置）: ${e.message}`);
    return false;
  }
}

function scheduleReload() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(reloadConfig, 300);
}

fs.watch(CONFIG_PATH, scheduleReload);

// ============================================================
// 文件类型判定
// ============================================================
// 说明：.ts 在本项目语境是 MPEG-TS 视频（而非 TypeScript 源码），故归入视频；
//   .m2ts/.mts 是 AVCHD/摄像机同类传输流，.mpg/.mpeg 亦为容器常见扩展名
const VIDEO_EXTS = new Set([
  '.mp4', '.webm', '.mov', '.m4v', '.ogv', '.mkv', '.avi', '.flv',
  '.ts', '.m2ts', '.mts', '.mpg', '.mpeg',
  // 老式/摄像头来源容器：浏览器不能直接播，但应识别为视频以给出"转换"入口
  '.wmv', '.rmvb', '.rm', '.asf', '.3gp', '.3g2', '.vob', '.f4v',
]);
const AUDIO_EXTS = new Set([
  '.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac', '.opus',
  // .m4b 有声书、.wma/.amr 老式录音：识别为音频（播不了时前端提示下载）
  '.m4b', '.wma', '.amr',
]);
const PDF_EXTS = new Set(['.pdf']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg', '.ico']);
const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.log', '.json', '.js', '.mjs', '.cjs', '.jsx', '.tsx',
  '.py', '.html', '.htm', '.css', '.xml', '.csv', '.ini', '.cfg', '.conf', '.yml', '.yaml',
  '.toml', '.sh', '.sql', '.java', '.c', '.cpp', '.h', '.hpp', '.go', '.rs', '.php', '.rb',
]);

function classify(name) {
  if (name.startsWith('.')) return 'hidden';
  const ext = path.extname(name).toLowerCase();
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (PDF_EXTS.has(ext)) return 'pdf';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (TEXT_EXTS.has(ext)) return 'text';
  return 'file';
}

// 视频/音频的 MIME 类型（浏览器播放必需）
const MIME = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.ogv': 'video/ogg',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.flv': 'video/x-flv',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.mts': 'video/mp2t',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.wmv': 'video/x-ms-wmv',
  '.asf': 'video/x-ms-asf',
  '.rmvb': 'application/vnd.rn-realmedia-vbr',
  '.rm': 'application/vnd.rn-realmedia',
  '.3gp': 'video/3gpp',
  '.3g2': 'video/3gpp2',
  '.vob': 'video/dvd',
  '.f4v': 'video/x-f4v',
  '.m4b': 'audio/mp4',
  '.wma': 'audio/x-ms-wma',
  '.amr': 'audio/amr',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.opus': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.markdown': 'text/markdown; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.cjs': 'text/javascript; charset=utf-8',
  '.jsx': 'text/plain; charset=utf-8', '.tsx': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.xml': 'text/xml; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8', '.cfg': 'text/plain; charset=utf-8', '.conf': 'text/plain; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8', '.yaml': 'text/yaml; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8', '.sh': 'text/x-shellscript; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8', '.py': 'text/x-python; charset=utf-8',
  '.java': 'text/plain; charset=utf-8', '.c': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8', '.h': 'text/plain; charset=utf-8',
  '.hpp': 'text/plain; charset=utf-8', '.go': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8', '.php': 'text/plain; charset=utf-8',
  '.rb': 'text/plain; charset=utf-8',
};

function mimeOf(name) {
  return MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';
}

// ============================================================
// 路径安全：确保解析后的路径落在根目录内（防 ../ 穿越）
// ============================================================
function safeResolve(rootAbs, relPath) {
  // path.join + normalize：确定性归一化，../ 会真实上跳，便于后续前缀校验拦截
  const full = path.normalize(path.join(rootAbs, relPath || ''));
  if (full !== rootAbs && !full.startsWith(rootAbs + path.sep)) {
    return null;
  }
  return full;
}

// ============================================================
// 路径安全：在字符串前缀校验基础上，再做 realpath 真实路径校验，
// 防止根目录内存在指向根目录外的符号链接（symlink 穿越）
// ============================================================
function resolveWithinRoot(root, relPath) {
  const full = safeResolve(root.path, relPath);
  if (!full) return { ok: false, status: 403, error: '路径越界，禁止访问' };

  let real;
  try { real = fs.realpathSync(full); }
  catch (e) { return { ok: false, status: 404, error: '路径不存在' }; }

  const realRoot = root.realPath;
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
    return { ok: false, status: 403, error: '路径越界，禁止访问' };
  }
  return { ok: true, full, real };
}

// ============================================================
// API: /api/roots — 根目录列表
// ============================================================
function apiRoots(req, res) {
  // 逐条校验 shortcuts：root 索引必须有效，且路径必须真实存在于该根目录内（复用 resolveWithinRoot）
  // 无效条目直接跳过，不报错
  const shortcuts = (CONFIG.shortcuts || [])
    .map((s, i) => {
      const root = CONFIG.roots[s.root];
      if (!root) return null;
      const resolved = resolveWithinRoot(root, s.path || '');
      if (!resolved.ok) return null;
      return { index: i, name: s.name || `快捷${i + 1}`, root: s.root, path: s.path || '/' };
    })
    .filter(Boolean);

  sendJson(res, 200, {
    roots: CONFIG.roots.map((r, i) => ({ index: i, name: r.name, path: r.path })),
    shortcuts,
    pdfPreloadPages: CONFIG.pdfPreloadPages || 3,  // PDF 预加载页数（前端滑动窗口用）
    cloudVodServer: CONFIG.cloudVodServer || '',   // 云点播服务地址（播放不兼容格式时的"云点播播放"选项）
  });
}

// ============================================================
// API: /api/list?root=<i>&path=<rel> — 列目录
// ============================================================
function apiList(req, res, url) {
  const rootIndex = parseInt(url.searchParams.get('root') || '0', 10);
  const root = CONFIG.roots[rootIndex];
  if (!root) return sendJson(res, 400, { error: `无效的 root 索引: ${rootIndex}` });

  const rel = url.searchParams.get('path') || '';
  const resolved = resolveWithinRoot(root, rel);
  if (!resolved.ok) return sendJson(res, resolved.status, { error: resolved.error });
  const full = resolved.full;

  const cacheKey = `${rootIndex}:${rel}`;

  // 每次请求仅 1 次廉价 stat（目录自身），用于校验缓存是否仍然有效
  let stat;
  try { stat = fs.statSync(full); }
  catch (e) {
    listCache.delete(cacheKey);
    return sendJson(res, 404, { error: '路径不存在' });
  }
  if (!stat.isDirectory()) return sendJson(res, 400, { error: '不是文件夹' });

  const now = Date.now();

  // 命中：目录 mtime/size 未变（内容没变）且未超 TTL → 直接返回缓存
  const cached = listCache.get(cacheKey);
  if (
    cached &&
    cached.dirMtimeMs === stat.mtimeMs &&
    cached.dirSize === stat.size &&
    now - cached.cachedAt < LIST_CACHE_TTL_MS
  ) {
    res.setHeader('X-Cache', 'HIT');
    return sendJson(res, 200, {
      root: { index: rootIndex, name: root.name, path: root.path },
      current: { path: (rel || '/').split(path.sep).join('/') || '/' },
      entries: cached.entries,
    });
  }

  // 未命中：重新读盘构建列表
  let names;
  try { names = fs.readdirSync(full); }
  catch (e) { return sendJson(res, 500, { error: `读取目录失败: ${e.message}` }); }

  const entries = names
    .filter(n => n !== '.DS_Store')
    .map(n => {
      const childFull = path.join(full, n);
      let isDir = false, size = 0, mtime = null;
      try {
        const s = fs.statSync(childFull);
        isDir = s.isDirectory();
        size = isDir ? 0 : s.size;
        mtime = s.mtime;
      } catch (e) { /* 无法 stat 的文件跳过详情 */ }
      return {
        name: n,
        isDir,
        kind: isDir ? 'dir' : classify(n),
        size,
        mtime: mtime ? mtime.toISOString() : null,
        // 相对根目录的路径，供前端拼接
        path: path.join(rel || '/', n).split(path.sep).join('/'),
      };
    })
    // 隐藏文件排最后，文件夹排最前，其余按名称排序
    .sort((a, b) => {
      const ha = a.kind === 'hidden' ? 1 : 0;
      const hb = b.kind === 'hidden' ? 1 : 0;
      if (ha !== hb) return ha - hb;
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });

  // 写入缓存（超出上限时按插入顺序淘汰最旧的一条）
  listCache.set(cacheKey, {
    entries,
    dirMtimeMs: stat.mtimeMs,
    dirSize: stat.size,
    cachedAt: now,
  });
  if (listCache.size > LIST_CACHE_MAX) {
    const oldest = listCache.keys().next().value;
    listCache.delete(oldest);
  }

  res.setHeader('X-Cache', 'MISS');
  sendJson(res, 200, {
    root: { index: rootIndex, name: root.name, path: root.path },
    current: { path: (rel || '/').split(path.sep).join('/') || '/' },
    entries,
  });
}

// ============================================================
// API: /api/search?root=<i>&q=<关键词> — 递归搜索
//   特性：跳过符号链接（防死循环）、多关键词 AND、全角/大小写归一化、
//         匹配度排序、结果/深度上限、整体超时、客户端取消感知
// ============================================================
// 整体超时（毫秒）：可从 config.json 的 searchTimeoutMs 配置，
// Windows 网络盘/大目录可调大，避免遍历未完成即被截断导致搜不到
const SEARCH_TIMEOUT_MS = CONFIG.searchTimeoutMs || 10000;

// 归一化：转小写 + 全角→半角 + 全角空格→半角
function normalizeText(s) {
  return String(s)
    .toLowerCase()
    .replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ');
}

// 匹配度打分：全名包含 > 前缀 > 子串（多词取总分，含 0 即不匹配）
function matchScore(normName, keywords) {
  let score = 0;
  for (const kw of keywords) {
    if (normName === kw) score += 4;
    else if (normName.startsWith(kw)) score += 3;
    else if (normName.includes(kw)) score += 1;
    else return 0;
  }
  return score;
}

// 递归遍历单个根目录（并发池 + 异步 stat + 逐条回调）
//   w: 每个根独立的遍历上下文
//      { rootFull, rootIndex, rootName, keywords, inPath, maxDepth,
//        perRootLimit, earlyStop, concurrency, nameResults, pathResults,
//        matched, overflow, quotaFull, cancelled, timedOut, master }
//   master: 共享控制 { cancelled, timedOut }（取消/超时对整体生效）
//   onMatch(item)：每命中一条就回调一次（用于流式下发）
// 排序优先级：文件名命中 > 仅路径命中；同类内文件夹优先 → 匹配度 → 路径
async function searchWalk(w, onMatch) {
  const CONCURRENCY = w.concurrency || 6;   // 并发读目录：网络盘上串行会把每次 readdir 的延迟累加
  const queue = [{ abs: w.rootFull, rel: '', depth: 0 }];
  let running = 0;

  // 停止条件：全局取消/超时，或本根配额已满（多根并行时只停本根，不影响其它根）
  const stopped = () => w.cancelled || w.timedOut || w.quotaFull
    || (w.master && (w.master.cancelled || w.master.timedOut));

  const processDir = async (job) => {
    if (stopped()) return;
    let dirents;
    try {
      dirents = await fs.promises.readdir(job.abs, { withFileTypes: true });
    } catch (e) { return; }   // 目录不可读则跳过
    for (const ent of dirents) {
      if (stopped()) return;
      const name = ent.name;
      // 跳过隐藏项（.开头、.DS_Store、回收站等）
      if (name.startsWith('.') || name === '$RECYCLE.BIN') continue;
      // 符号链接不进入：防环、防越界、防重复遍历
      if (ent.isSymbolicLink()) continue;

      const isDir = ent.isDirectory();
      const childRel = job.rel ? job.rel + '/' + name : name;
      const normName = normalizeText(name);

      // 1) 先按文件名打分（所有关键词都要在名字里）
      let score = matchScore(normName, w.keywords);
      let pathOnly = false;
      // 2) 名字没全中，且开启了"含文件夹名" → 再看整条路径里是否齐全
      if (score === 0 && w.inPath) {
        const normPath = normalizeText('/' + childRel);
        if (w.keywords.every((kw) => normPath.includes(kw))) {
          score = 1;          // 仅路径命中：固定低分，保证排在文件名命中之后
          pathOnly = true;
        }
      }

      if (score > 0) {
        const childFull = path.join(job.abs, name);
        let size = 0, mtime = null;
        try {
          // 异步 stat：同步版会把事件循环卡住（命中多时整个服务失去响应）
          const st = await fs.promises.stat(childFull);
          size = isDir ? 0 : st.size;
          mtime = st.mtime;
        } catch (e) { /* ignore */ }
        w.matched++;
        // 两类各自限流：避免"仅路径命中"把名额占满，把真正的文件名命中挤掉
        const bucket = pathOnly ? w.pathResults : w.nameResults;
        if (bucket.length < w.perRootLimit) {
          const item = {
            name,
            isDir,
            kind: isDir ? 'dir' : classify(name),
            size,
            mtime: mtime ? mtime.toISOString() : null,
            path: '/' + childRel,
            rootIndex: w.rootIndex,   // 结果来源根目录（多根搜索时前端据此标注/跳转）
            rootName: w.rootName,
            score,
            pathOnly,
          };
          bucket.push(item);
          if (onMatch) onMatch(item);
          // 多根并行：本根配额已满就停止本根（其它根照常扫，避免在超大根上白扫）
          if (w.earlyStop
              && (w.nameResults.length >= w.perRootLimit || w.pathResults.length >= w.perRootLimit)) {
            w.quotaFull = true;
            w.overflow = true;
            return;
          }
        } else {
          w.overflow = true;   // 已到本根上限
          if (w.earlyStop) { w.quotaFull = true; return; }
        }
      }

      if (isDir && job.depth + 1 <= w.maxDepth) {
        queue.push({ abs: path.join(job.abs, name), rel: childRel, depth: job.depth + 1 });
      }
    }
  };

  await new Promise((resolve) => {
    const pump = () => {
      if (stopped()) {
        if (running === 0) resolve();
        return;   // 否则等运行中的任务结束后再收尾
      }
      while (running < CONCURRENCY && queue.length > 0) {
        const job = queue.shift();
        running++;
        processDir(job).then(
          () => { running--; pump(); },
          () => { running--; pump(); },
        );
      }
      if (running === 0 && queue.length === 0) resolve();
    };
    pump();
  });
}

// 合并两类结果并按上限截断（文件名命中优先占位）
function finalizeResults(ctx) {
  const names = sortSearchResults(ctx.nameResults.slice());
  const paths = sortSearchResults(ctx.pathResults.slice());
  return names.concat(paths).slice(0, ctx.maxResults);
}

// 排序：文件名命中优先 → 文件夹优先 → 匹配度 → 根目录 → 路径
function sortSearchResults(list) {
  return list.sort((a, b) => {
    if (!!a.pathOnly !== !!b.pathOnly) return a.pathOnly ? 1 : -1;
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    if ((a.rootIndex || 0) !== (b.rootIndex || 0)) return (a.rootIndex || 0) - (b.rootIndex || 0);
    return a.path.localeCompare(b.path, 'zh-CN');
  });
}

// 解析要扫描的根目录：scope=all → 全部根；否则只看传入的那一个
function resolveSearchTargets(rootIndex, scopeAll) {
  const list = scopeAll
    ? CONFIG.roots.map((r, i) => ({ index: i, root: r }))
    : [{ index: rootIndex, root: CONFIG.roots[rootIndex] }];
  const out = [];
  for (const t of list) {
    if (!t.root) continue;
    const resolved = resolveWithinRoot(t.root, '');
    if (resolved.ok) out.push({ index: t.index, name: t.root.name, rootPath: t.root.path, full: resolved.full });
  }
  return out;
}

// 搜索公共部分：校验参数 → 建 ctx → 起超时
//   返回 { ctx, timer, targets } 或 null（已写错误响应）
function prepareSearch(q, res, opts) {
  const targets = resolveSearchTargets(opts.rootIndex, opts.scopeAll);
  if (targets.length === 0) { sendJson(res, 400, { error: '无效的 root 索引' }); return null; }

  const ctx = {
    keywords: q.split(/\s+/).filter(Boolean).map(normalizeText),
    inPath: opts.inPath === '1' || opts.inPath === 'true',   // 是否把文件夹名也纳入匹配
    cancelled: false,
    timedOut: false,
    // 深度/上限/超时都动态读取，config.json 热重载后立即生效
    maxDepth: CONFIG.searchMaxDepth || 6,
    maxResults: CONFIG.searchMaxResults || 200,
    nameResults: [],   // 文件名命中（各根结果合并）
    pathResults: [],   // 仅路径命中（文件夹名里含关键词）
    matched: 0,
    overflow: false,
  };

  // 客户端断开（换关键词/关页面/刷新）→ 立刻停止遍历
  // 关键：必须写 ctx.cancelled，searchWalk 只认这个标志
  res.on('close', () => { ctx.cancelled = true; });

  const timeoutMs = CONFIG.searchTimeoutMs || 10000;
  const timer = setTimeout(() => { ctx.timedOut = true; }, timeoutMs);
  return { ctx, timer, targets };
}

// 并行扫描所有目标根目录：每根独立上下文 + 每根配额，互不阻塞
//   · scope=root（单根）时与旧版一致：整根扫完、精确命中数
//   · scope=all（多根）时并行扫描，每根最多 maxResults/n 条，先到先得，
//     避免超大根（如十几 TB 的网络盘）把 200 个名额吃满、后续根轮不到
async function walkAllTargets(ctx, targets, onMatch) {
  const n = targets.length;
  const perRootLimit = n <= 1 ? ctx.maxResults : Math.max(1, Math.ceil(ctx.maxResults / n));
  const concurrency = n <= 1 ? 6 : Math.max(2, Math.floor(12 / n));  // 并行时降低每根并发，避免网络盘过载
  const earlyStop = n > 1;   // 多根时才"配额满即停本根"；单根保持整根遍历以给出精确命中数

  await Promise.all(targets.map((t) => {
    const w = {
      rootFull: t.full, rootIndex: t.index, rootName: t.name,
      keywords: ctx.keywords, inPath: ctx.inPath,
      maxDepth: ctx.maxDepth, perRootLimit, earlyStop, concurrency,
      nameResults: [], pathResults: [], matched: 0, overflow: false, quotaFull: false,
      cancelled: false, timedOut: false, master: ctx,   // master 共享取消/超时
    };
    return searchWalk(w, onMatch).then(() => {
      ctx.matched += w.matched;
      // 本根结果并入全局池（finalizeResults 统一排序 + 按 maxResults 截断）
      for (const it of w.nameResults) ctx.nameResults.push(it);
      for (const it of w.pathResults) ctx.pathResults.push(it);
      if (w.overflow || w.quotaFull) ctx.overflow = true;
    });
  }));
}

// API: /api/search?root=<i>&q=<关键词> — 一次性返回 JSON（保留兼容/脚本调用）
function apiSearch(req, res, url) {
  const rootIndex = parseInt(url.searchParams.get('root') || '0', 10);
  const root = CONFIG.roots[rootIndex];
  if (!root) return sendJson(res, 400, { error: `无效的 root 索引: ${rootIndex}` });

  const q = (url.searchParams.get('q') || '').trim();
  if (!q) {
    return sendJson(res, 200, { query: '', root: { index: rootIndex, name: root.name }, total: 0, matched: 0, truncated: false, results: [] });
  }

  const inPath = url.searchParams.get('inPath') || '';
  const scopeAll = (url.searchParams.get('scope') || '') === 'all';   // scope=all → 搜索全部根目录
  const prep = prepareSearch(q, res, { rootIndex, scopeAll, inPath });
  if (!prep) return;
  const { ctx, timer, targets } = prep;

  walkAllTargets(ctx, targets, null).then(() => {
    clearTimeout(timer);
    if (ctx.cancelled) return;   // 客户端已断开，不再写响应

    const merged = finalizeResults(ctx);
    // truncated：超时 / 命中数确实超过上限（含合并后截掉的部分）
    const truncated = ctx.timedOut || ctx.overflow
      || (ctx.nameResults.length + ctx.pathResults.length > ctx.maxResults);
    const results = merged.map(({ score, ...rest }) => rest);
    sendJson(res, 200, {
      query: q,
      scope: scopeAll ? 'all' : 'root',
      root: scopeAll
        ? { scope: 'all', roots: targets.map(t => ({ index: t.index, name: t.name })) }
        : { index: rootIndex, name: root.name, path: root.path },
      inPath: ctx.inPath,
      total: results.length,
      matched: ctx.matched,      // 真实命中总数（可能大于 total）
      truncated,
      results,
    });
  }).catch(err => {
    clearTimeout(timer);
    console.error('搜索错误:', err.message);
    if (!ctx.cancelled) sendJson(res, 500, { error: '搜索失败' });
  });
}

// API: /api/search-stream?root=<i>&q=<关键词> — NDJSON 流式搜索
//   边遍历边下发：{"type":"batch","results":[...]} … {"type":"done",...}
//   首屏几百毫秒就能看到结果，不用等整棵目录树遍历完
function apiSearchStream(req, res, url) {
  const rootIndex = parseInt(url.searchParams.get('root') || '0', 10);
  const root = CONFIG.roots[rootIndex];
  if (!root) return sendJson(res, 400, { error: `无效的 root 索引: ${rootIndex}` });

  const q = (url.searchParams.get('q') || '').trim();
  if (!q) {
    return sendJson(res, 200, { query: '', total: 0, matched: 0, truncated: false, results: [] });
  }

  const inPath = url.searchParams.get('inPath') || '';
  const scopeAll = (url.searchParams.get('scope') || '') === 'all';   // scope=all → 搜索全部根目录
  const prep = prepareSearch(q, res, { rootIndex, scopeAll, inPath });
  if (!prep) return;
  const { ctx, timer, targets } = prep;

  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',   // 关掉 nginx 等代理的缓冲，否则流式失效
  });

  let ended = false;
  const send = (obj) => {
    if (ended || ctx.cancelled) return;
    try { res.write(JSON.stringify(obj) + '\n'); } catch (e) { ended = true; }
  };

  // 批量下发：攒够 20 条或静默 150ms 就 flush，避免每条一次 write
  let buffer = [];
  let flushTimer = null;
  const flush = () => {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (!buffer.length) return;
    send({ type: 'batch', results: buffer });
    buffer = [];
  };
  const onMatch = (item) => {
    buffer.push(item);
    if (buffer.length >= 20) flush();
    else if (!flushTimer) flushTimer = setTimeout(flush, 150);
  };

  const startedAt = Date.now();
  walkAllTargets(ctx, targets, onMatch).then(() => {
    clearTimeout(timer);
    flush();
    // 诊断日志：只记录"被取消"或"耗时超过 1 秒"的搜索，避免刷屏
    const elapsed = Date.now() - startedAt;
    if (ctx.cancelled || elapsed > 1000) {
      console.log(`🔍 搜索「${q}」${ctx.cancelled ? '已取消' : '完成'}：`
        + `扫描命中 ${ctx.matched} 条，用时 ${(elapsed / 1000).toFixed(1)}s`
        + `${ctx.timedOut ? '（超时中断）' : ''}`);
    }
    if (ctx.cancelled) { ended = true; try { res.end(); } catch (e) {} return; }
    const merged = finalizeResults(ctx);
    send({
      type: 'done',
      query: q,
      scope: scopeAll ? 'all' : 'root',
      root: scopeAll
        ? { scope: 'all', roots: targets.map(t => ({ index: t.index, name: t.name })) }
        : { index: rootIndex, name: root.name, path: root.path },
      inPath: ctx.inPath,
      // 流式阶段可能已发出多余条数（两桶各限流），done 帧给出最终确定的列表
      results: merged.map(({ score, ...rest }) => rest),
      total: merged.length,
      matched: ctx.matched,
      truncated: ctx.timedOut || ctx.overflow
        || (ctx.nameResults.length + ctx.pathResults.length > ctx.maxResults),
      timedOut: ctx.timedOut,
    });
    ended = true;
    try { res.end(); } catch (e) {}
  }).catch(err => {
    clearTimeout(timer);
    console.error('搜索错误:', err.message);
    flush();
    send({ type: 'error', error: '搜索失败: ' + err.message });
    ended = true;
    try { res.end(); } catch (e) {}
  });
}

// ============================================================
// 文件服务: /file?root=<i>&path=<rel>
//   视频/音频 → 支持 Range 206 分片（可拖动进度条）
//   PDF/图片  → inline 在线查看
//   其他      → attachment 下载
//   带 download=1 → 无视类型，一律 200 全量 + attachment 强制下载
// ============================================================
// 附件下载头：ASCII 回退 + RFC 5987 filename*（中文/特殊字符文件名不乱码）
function attachmentDisposition(name) {
  const fallback = String(name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
  const encoded = encodeURIComponent(name).replace(/['()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function serveFile(req, res, url) {
  const rootIndex = parseInt(url.searchParams.get('root') || '0', 10);
  const root = CONFIG.roots[rootIndex];
  if (!root) return sendJson(res, 400, { error: `无效的 root 索引: ${rootIndex}` });

  const rel = url.searchParams.get('path') || '';
  const resolved = resolveWithinRoot(root, rel);
  if (!resolved.ok) return sendJson(res, resolved.status, { error: resolved.error });
  const full = resolved.full;

  let stat;
  try { stat = statCached(full); }
  catch (e) { return sendJson(res, 404, { error: '文件不存在' }); }
  if (stat.isDir) return sendJson(res, 400, { error: '这是文件夹，不能直接下载' });

  const name = path.basename(full);
  const kind = classify(name);
  const forceDownload = url.searchParams.get('download') === '1';
  // 视频/音频/PDF 均支持 Range 分片：
  //   · 视频/音频 → 拖动进度条
  //   · PDF → 浏览器查看器按需拉取页面，大文件秒开
  // download=1 时关闭 Range/inline 分支，统一走全量附件下载
  const supportsRange = !forceDownload && (kind === 'video' || kind === 'audio' || kind === 'pdf');
  const isInline = !forceDownload && (kind === 'pdf' || kind === 'image' || kind === 'text');
  const fileSize = stat.size;
  const attachment = attachmentDisposition(name);

  // HEAD 请求：只返回响应头，不传输文件内容
  if (req.method === 'HEAD') {
    const disposition = forceDownload
      ? attachment
      : (supportsRange || isInline)
        ? `inline; filename="${encodeURIComponent(name)}"`
        : attachment;
    res.statusCode = 200;
    res.setHeader('Content-Type', forceDownload ? 'application/octet-stream' : mimeOf(name));
    res.setHeader('Content-Length', fileSize);
    res.setHeader('Content-Disposition', disposition);
    if (supportsRange) res.setHeader('Accept-Ranges', 'bytes');
    res.end();
    return;
  }

  // 强制下载：始终 200 全量 + attachment（不能走下面的 206 分片分支：
  // 浏览器下载管理器收到无 Range 的 206 会判定失败，如「无法从网站中提取内容」）
  if (forceDownload) {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', fileSize);
    res.setHeader('Content-Disposition', attachment);
    res.setHeader('Cache-Control', 'no-transform');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    pipeFile(res, full);
    return;
  }

  // 支持 Range 的文件（视频/音频/PDF）：处理 Range 请求
  if (supportsRange) {
    // 分片逻辑见 serveByteRange（音乐台音轨接口复用同一套实现）
    return serveByteRange(req, res, full, mimeOf(name),
      `inline; filename="${encodeURIComponent(name)}"`, 'no-cache, no-transform');
  }

  // 非媒体文件：inline（PDF/图片）或 attachment（其他）
  const disposition = isInline
    ? `inline; filename="${encodeURIComponent(name)}"`
    : attachment;
  res.statusCode = 200;
  res.setHeader('Content-Type', mimeOf(name));
  res.setHeader('Content-Length', fileSize);
  res.setHeader('Content-Disposition', disposition);
  pipeFile(res, full);
}

// ============================================================
// 字节分片（Range 206）：/file 与音乐台音轨接口共用
//   · 无 Range → 206 + 全量 Content-Range（flv.js / 浏览器据此确认支持分段）
//   · 有 Range → 206 局部；范围非法 → 416
//   · HEAD     → 200 只回头部
// ============================================================
function serveByteRange(req, res, full, contentType, disposition, cacheControl) {
  let stat;
  try { stat = statCached(full); }
  catch (e) { return sendJson(res, 404, { error: '文件不存在' }); }
  const fileSize = stat.size;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', contentType);
  // no-transform：禁止 Cloudflare/nginx 等代理对该响应压缩（压缩会破坏 Range，导致全量下载）
  if (cacheControl) res.setHeader('Cache-Control', cacheControl);
  // 打开方式：inline 让浏览器直接播放
  res.setHeader('Content-Disposition', disposition);

  if (req.method === 'HEAD') {
    res.statusCode = 200;
    res.setHeader('Content-Length', fileSize);
    res.end();
    return;
  }

  const range = req.headers.range;
  if (!range) {
    // 注意：不能把 .flv 截断成小块返回——响应体一结束，flv.js 就当作文件结尾
    //（症状：duration 只有零点几秒、播一下就停）
    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes 0-${fileSize - 1}/${fileSize}`);
    res.setHeader('Content-Length', fileSize);
    pipeFile(res, full);
    return;
  }

  // 解析 bytes=start-end
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!m) {
    res.statusCode = 416;
    res.setHeader('Content-Range', `bytes */${fileSize}`);
    res.end();
    return;
  }
  let start = m[1] === '' ? 0 : parseInt(m[1], 10);
  let end = m[2] === '' ? fileSize - 1 : parseInt(m[2], 10);
  if (isNaN(start) || isNaN(end) || start < 0 || start >= fileSize) {
    res.statusCode = 416;
    res.setHeader('Content-Range', `bytes */${fileSize}`);
    res.end();
    return;
  }
  end = Math.min(end, fileSize - 1);
  const chunkSize = end - start + 1;

  res.statusCode = 206;
  res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
  res.setHeader('Content-Length', chunkSize);
  pipeFile(res, full, { start, end, highWaterMark: 256 * 1024 });
}

// ============================================================
// 音乐台「只取音轨」：mp4 等视频容器的音频/视频样本在 mdat 里交错存放，
//   <audio> 虽然只解音轨，也得顺着字节流读到最后一个音频样本（中间夹着的
//   视频数据一并读下来），流量 ≈ 整个文件。这里用 ffmpeg 把音轨抽成独立的
//   m4a/mp3 落缓存，音乐台改播产物 → 流量降到音轨大小（100MB 视频常 5~10MB）。
//   · 能 -c:a copy 就只换容器（无损、秒级）；否则转 AAC 128k
//   · 源文件太小 / 省不了多少 / 探测失败 / 抽取失败 → 回退原文件，功能不退化
// ============================================================
const AUDIO_CACHE_CFG = CONFIG.audioCache || {};
const AUDIO_CACHE_ENABLED = AUDIO_CACHE_CFG.enabled !== false;
const AUDIO_CACHE_DIR = AUDIO_CACHE_CFG.dir
  ? path.resolve(__dirname, AUDIO_CACHE_CFG.dir)
  : path.join(__dirname, 'data', 'audio-cache');
const AUDIO_CACHE_MAX_BYTES = Math.max(64, Number(AUDIO_CACHE_CFG.maxMB) || 2048) * 1024 * 1024;
const AUDIO_MIN_SRC_BYTES = Math.max(0, Number(AUDIO_CACHE_CFG.minSrcMB) || 8) * 1024 * 1024;
const AUDIO_MAX_RATIO = Math.min(1, Math.max(0.1, Number(AUDIO_CACHE_CFG.maxAudioRatio) || 0.7));
const AUDIO_TARGET_BITRATE = 128000;   // 需要转码时的目标码率（bps）
const AUDIO_MIME = { '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg' };

const audioProbeMemo = new Map();    // `${full}|${size}|${mtimeMs}` → 探测结果
const AUDIO_PROBE_MEMO_MAX = 2000;
const audioExtractJobs = new Map();  // 产物路径 → Promise（同一文件并发只抽一次）
let audioSweepAt = 0;

// ffprobe 一次性读取：是否含音轨、音频编码/码率、容器、时长（promise 化）
function probeMediaInfo(full) {
  return new Promise((resolve) => {
    try {
      execFile(FFPROBE_PATH, [
        '-v', 'error',
        '-show_entries', 'stream=codec_type,codec_name,bit_rate,duration',
        '-show_entries', 'format=format_name,duration,bit_rate',
        '-of', 'json', full,
      ], { timeout: 30000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err) return resolve(null);
        try {
          const j = JSON.parse(String(stdout));
          const streams = j.streams || [];
          const a = streams.find((s) => s.codec_type === 'audio');
          const durOf = (s) => {
            const v = parseFloat((s && s.duration) || '0');
            return Number.isFinite(v) && v > 0 ? v : 0;
          };
          const streamMax = streams.reduce((mx, s) => Math.max(mx, durOf(s)), 0);
          const fmtDur = parseFloat((j.format && j.format.duration) || '0');
          const aBr = parseInt((a && a.bit_rate) || '0', 10);
          const fBr = parseInt((j.format && j.format.bit_rate) || '0', 10);
          const dur = (Number.isFinite(fmtDur) && fmtDur > 0) ? fmtDur : streamMax;
          resolve({
            hasAudio: !!a,
            audioCodec: ((a && a.codec_name) || '').toLowerCase() || null,
            format: String((j.format && j.format.format_name) || '').split(',')[0].trim().toLowerCase() || null,
            duration: Number.isFinite(dur) && dur > 0 ? dur : 0,
            audioBitrate: aBr > 0 ? aBr : (fBr > 0 ? fBr : 0),
          });
        } catch (e) { resolve(null); }
      });
    } catch (e) { resolve(null); }   // spawn 被系统/权限拦截（EPERM 等）→ 当作探测失败
  });
}

// 探测结果按「路径 + 大小 + mtime」记忆，避免每次请求都 spawn 一次 ffprobe
const audioProbeInflight = new Map();   // key → Promise（播放与探测并发时只跑一次 ffprobe）
function probeMediaCached(full, st) {
  const key = `${full}|${st.size}|${st.mtimeMs || 0}`;
  const hit = audioProbeMemo.get(key);
  if (hit) return Promise.resolve(hit);
  const running = audioProbeInflight.get(key);
  if (running) return running;
  const job = probeMediaInfo(full).then((info) => {
    audioProbeInflight.delete(key);
    if (info) {
      audioProbeMemo.set(key, info);
      if (audioProbeMemo.size > AUDIO_PROBE_MEMO_MAX) {
        audioProbeMemo.delete(audioProbeMemo.keys().next().value);
      }
    }
    return info;
  }, (err) => {
    audioProbeInflight.delete(key);
    return null;
  });
  audioProbeInflight.set(key, job);
  return job;
}

// 是否值得抽音轨、抽成什么容器（copy / aac）
function audioPlanOf(info, srcBytes) {
  if (!info) return { use: false, reason: 'probe-failed', audioCodec: null, duration: 0, estBytes: 0 };
  if (!info.hasAudio || !info.audioCodec) {
    return { use: false, reason: 'no-audio', audioCodec: null, duration: info.duration, estBytes: 0 };
  }
  const codec = info.audioCodec;
  const copy = codec === 'aac' || codec === 'mp3';
  const outExt = copy ? (codec === 'mp3' ? '.mp3' : '.m4a') : '.m4a';
  const bytesPerSec = copy ? (info.audioBitrate || 0) / 8 : AUDIO_TARGET_BITRATE / 8;
  const estBytes = (info.duration > 0 && bytesPerSec > 0) ? Math.round(bytesPerSec * info.duration) : 0;
  let use = AUDIO_CACHE_ENABLED;
  let reason = use ? 'ok' : 'disabled';
  if (use && srcBytes < AUDIO_MIN_SRC_BYTES) { use = false; reason = 'src-too-small'; }
  if (use && estBytes > 0 && estBytes > srcBytes * AUDIO_MAX_RATIO) { use = false; reason = 'no-gain'; }
  return {
    use, reason,
    mode: copy ? 'copy' : 'aac',
    outExt,
    audioCodec: codec,
    duration: info.duration,
    audioBitrate: info.audioBitrate || 0,
    srcBytes,
    estBytes,
  };
}

// 缓存文件名用内容指纹（路径+大小+mtime+参数），中文/空格/超长文件名都不参与路径
function audioCachePathOf(full, st, plan) {
  const hash = require('crypto').createHash('sha1')
    .update(`${full}|${st.size}|${st.mtimeMs || 0}|${plan.mode}|${plan.outExt}`)
    .digest('hex');
  return path.join(AUDIO_CACHE_DIR, hash + plan.outExt);
}

function existingAudioCache(p) {
  try {
    const s = fs.statSync(p);
    return s.isFile() && s.size > 1024 ? s : null;
  } catch (e) { return null; }
}

// 抽音轨：先写 .part，成功后 rename（原子落盘，Range 永远读不到半截文件）
function extractAudioTrack(full, plan, dst) {
  const part = dst + '.part';
  const args = ['-hide_banner', '-v', 'error', '-y', '-i', full,
    '-map', '0:a:0', '-vn', '-sn', '-dn'];
  if (plan.mode === 'copy') args.push('-c:a', 'copy');
  else args.push('-c:a', 'aac', '-b:a', '128k');
  // 只含音轨的 m4a 也让 moov 前置：<audio> 一次 Range 就能拿到时长，秒开
  if (plan.outExt === '.m4a') args.push('-movflags', '+faststart');
  args.push('-f', plan.outExt === '.mp3' ? 'mp3' : 'mp4', part);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok, error) => {
      if (settled) return;
      settled = true;
      try { fs.unlinkSync(part); } catch (e) { /* 已 rename 或从未生成，忽略 */ }
      resolve(ok ? { ok: true, path: dst } : { ok: false, error: error || '抽取失败' });
    };
    let proc;
    try {
      proc = spawn(FFMPEG_PATH, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) { return finish(false, String((e && e.message) || e)); }
    let errText = '';
    proc.stderr.on('data', (chunk) => { if (errText.length < 8192) errText += chunk.toString(); });
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch (e) { /* ignore */ }
      finish(false, '抽取超时');
    }, 180000);
    proc.on('error', (e) => { clearTimeout(timer); finish(false, String((e && e.message) || e)); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return finish(false, errText.trim() || ('ffmpeg 退出码 ' + code));
      let s;
      try { s = fs.statSync(part); } catch (e) { return finish(false, '产物不存在'); }
      if (!s.size || s.size < 1024) return finish(false, '产物过小');
      try { fs.renameSync(part, dst); } catch (e) { return finish(false, String(e.message)); }
      finish(true);
    });
  });
}

// 缓存容量兜底：超过 maxMB 时按 mtime 从旧到新删（最多每 5 分钟扫一次）
function sweepAudioCache(force) {
  const now = Date.now();
  if (!force && now - audioSweepAt < 5 * 60 * 1000) return;
  audioSweepAt = now;
  let names;
  try { names = fs.readdirSync(AUDIO_CACHE_DIR); } catch (e) { return; }
  const items = [];
  let total = 0;
  for (const n of names) {
    if (n.endsWith('.part')) continue;
    let s;
    try { s = fs.statSync(path.join(AUDIO_CACHE_DIR, n)); } catch (e) { continue; }
    items.push({ n, size: s.size, mtime: s.mtimeMs || 0 });
    total += s.size;
  }
  if (total <= AUDIO_CACHE_MAX_BYTES) return;
  items.sort((a, b) => a.mtime - b.mtime);
  for (const it of items) {
    if (total <= AUDIO_CACHE_MAX_BYTES) break;
    try { fs.unlinkSync(path.join(AUDIO_CACHE_DIR, it.n)); total -= it.size; } catch (e) { /* ignore */ }
  }
  console.log(`🧹 音轨缓存超限，已清理到 ${(total / 1048576).toFixed(1)}MB`);
}

// 单飞：同一文件的并发请求只抽一次
function ensureAudioCache(full, st, plan) {
  const dst = audioCachePathOf(full, st, plan);
  const cached = existingAudioCache(dst);
  if (cached) return Promise.resolve({ ok: true, path: dst, size: cached.size, hit: true });

  const running = audioExtractJobs.get(dst);
  if (running) return running;

  try { fs.mkdirSync(AUDIO_CACHE_DIR, { recursive: true }); }
  catch (e) { return Promise.resolve({ ok: false, error: '创建缓存目录失败: ' + e.message }); }

  const job = extractAudioTrack(full, plan, dst).then((r) => {
    audioExtractJobs.delete(dst);
    if (r.ok) {
      console.log(`🎵 已抽取音轨: ${path.basename(full)}` +
        `（约 ${(plan.estBytes / 1048576).toFixed(1)}MB / 原片 ${(st.size / 1048576).toFixed(1)}MB）`);
      sweepAudioCache();
    } else {
      console.warn(`⚠️  抽取音轨失败，回退原文件: ${path.basename(full)} — ${r.error}`);
    }
    return r;
  });
  audioExtractJobs.set(dst, job);
  return job;
}

// 音轨接口与探测接口共用的目标解析
function resolveMusicTarget(url) {
  const rootIndex = parseInt(url.searchParams.get('root') || '0', 10);
  const root = CONFIG.roots[rootIndex];
  if (!root) return { error: `无效的 root 索引: ${rootIndex}`, status: 400 };
  const rel = url.searchParams.get('path') || '';
  const resolved = resolveWithinRoot(root, rel);
  if (!resolved.ok) return { error: resolved.error, status: resolved.status };
  let st;
  try { st = fs.statSync(resolved.full); }
  catch (e) { return { error: '文件不存在', status: 404 }; }
  if (st.isDirectory()) return { error: '这是文件夹，不能播放', status: 400 };
  return { full: resolved.full, st, name: path.basename(resolved.full) };
}

// GET /api/music/probe?root=&path=
//   返回时长、音频编码、是否值得抽音轨（use）、预计产物大小，供音乐台显示与标记
async function apiMusicProbe(req, res, url) {
  const target = resolveMusicTarget(url);
  if (target.error) return sendJson(res, target.status, { error: target.error });
  const { full, st } = target;
  const info = await probeMediaCached(full, st);
  const plan = audioPlanOf(info, st.size);
  sendJson(res, 200, {
    ok: true,
    duration: info ? info.duration : 0,
    audioCodec: plan.audioCodec,
    format: info ? info.format : null,
    srcBytes: st.size,
    estBytes: plan.estBytes || 0,
    use: !!plan.use,
    reason: plan.reason,
    ext: plan.outExt || null,
    cached: plan.use ? !!existingAudioCache(audioCachePathOf(full, st, plan)) : false,
  });
}

// GET /api/music/audio?root=&path=
//   音乐台专用播放地址：有音轨且值得抽 → 返回抽取后的 m4a/mp3（Range 分片）；
//   否则直接回退原文件（等同 /file 的 Range 行为），前端无需特判
async function apiMusicAudio(req, res, url) {
  const target = resolveMusicTarget(url);
  if (target.error) {
    if (req.method === 'HEAD') { res.statusCode = target.status; res.end(); return; }
    return sendJson(res, target.status, { error: target.error });
  }
  const { full, st, name } = target;
  const serveOriginal = () => serveByteRange(req, res, full, mimeOf(name),
    `inline; filename="${encodeURIComponent(name)}"`, 'no-cache, no-transform');

  const info = await probeMediaCached(full, st);
  const plan = audioPlanOf(info, st.size);
  if (!plan.use) return serveOriginal();

  const got = await ensureAudioCache(full, st, plan);
  if (!got.ok) return serveOriginal();

  const outName = 'music' + plan.outExt;
  return serveByteRange(req, res, got.path, AUDIO_MIME[plan.outExt] || 'audio/mp4',
    `inline; filename="${encodeURIComponent(outName)}"`, 'no-cache, no-transform');
}

// ============================================================
// 工具
// ============================================================
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

// ============================================================
// 进度备份：高思清单页的 lfb-maths-progress-v2 在服务端的副本
//   GET /api/maths-progress → { ok, progress|null, savedAt }
//   PUT /api/maths-progress → 校验后原子写入 data/maths-progress.json
//   · 只接受同源写入（其它网站无法通过浏览器悄悄覆盖你的进度）
//   · 先写 .tmp 再 rename，进程被中断也不会留下半截文件
// ============================================================
const DATA_DIR = path.join(__dirname, 'data');
const PROGRESS_FILE = path.join(DATA_DIR, 'maths-progress.json');
const PROGRESS_MAX_BYTES = 2 * 1024 * 1024;
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { /* 只读环境下忽略，写入时再报错 */ }

// 读取请求体（带大小上限）：超限后不再累积、直接拒绝，避免把内存打满
function readRequestBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let over = false;
    const chunks = [];
    req.on('data', (c) => {
      if (over) return;           // 已超限：丢弃后续分片（继续 drain，不断连接）
      size += c.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        reject(new Error(`请求体超过 ${Math.round(limit / 1024)} KB 上限`));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', (e) => { if (!over) reject(e); });
  });
}

// 同源校验：无 Origin（curl / 脚本）放行，有 Origin 则必须与 Host 一致
function isSameOriginWrite(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch (e) { return false; }
}

// 结构校验 + 规范化：只保留 true 标记，丢弃脏数据
function normalizeProgress(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('progress 必须是对象');
  if (o.version !== 2) throw new Error('version 必须为 2');
  if (o.book !== undefined && (typeof o.book !== 'object' || o.book === null || Array.isArray(o.book))) {
    throw new Error('book 必须是对象');
  }
  if (o.guide !== undefined && (typeof o.guide !== 'object' || o.guide === null || Array.isArray(o.guide))) {
    throw new Error('guide 必须是对象');
  }
  const book = {};
  const guide = {};
  const srcBook = o.book || {};
  const srcGuide = o.guide || {};
  Object.keys(srcBook).forEach((k) => { if (srcBook[k] === true) book[k] = true; });
  Object.keys(srcGuide).forEach((k) => {
    const g = srcGuide[k];
    if (!g || typeof g !== 'object') return;
    const rec = {};
    if (g.i === true) rec.i = true;
    if (g.e === true) rec.e = true;
    if (g.b === true) rec.b = true;
    if (rec.i || rec.e || rec.b) guide[k] = rec;
  });
  const updatedAt = (typeof o.updatedAt === 'string' && !Number.isNaN(Date.parse(o.updatedAt)))
    ? o.updatedAt
    : new Date().toISOString();
  return { version: 2, updatedAt, book, guide };
}

function apiProgressGet(res) {
  res.setHeader('Cache-Control', 'no-store');
  let raw = null;
  let savedAt = null;
  try {
    raw = fs.readFileSync(PROGRESS_FILE, 'utf8');
    savedAt = fs.statSync(PROGRESS_FILE).mtime.toISOString();
  } catch (e) {
    raw = null;
  }
  if (raw == null) {
    sendJson(res, 200, { ok: true, progress: null });
    return;
  }
  try {
    sendJson(res, 200, { ok: true, progress: JSON.parse(raw), savedAt });
  } catch (e) {
    sendJson(res, 500, { ok: false, error: '服务器上的备份文件已损坏：' + e.message });
  }
}

async function apiProgressPut(req, res) {
  if (!isSameOriginWrite(req)) {
    sendJson(res, 403, { ok: false, error: '只接受同源写入' });
    return;
  }
  const ctype = String(req.headers['content-type'] || '');
  if (ctype.indexOf('application/json') === -1) {
    sendJson(res, 415, { ok: false, error: 'Content-Type 必须是 application/json' });
    return;
  }
  let body;
  try {
    body = await readRequestBody(req, PROGRESS_MAX_BYTES);
  } catch (e) {
    sendJson(res, 413, { ok: false, error: e.message });
    return;
  }
  let progress;
  try {
    progress = normalizeProgress(JSON.parse(body));
  } catch (e) {
    sendJson(res, 400, { ok: false, error: '进度 JSON 无效：' + e.message });
    return;
  }
  const text = JSON.stringify(progress, null, 2);
  const tmp = PROGRESS_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, PROGRESS_FILE);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
    sendJson(res, 500, { ok: false, error: '写入备份失败：' + e.message });
    return;
  }
  sendJson(res, 200, { ok: true, savedAt: new Date().toISOString(), bytes: Buffer.byteLength(text) });
}

// 安全地把本地文件流式发送给客户端：
//   · 流读取出错（文件被删/替换等）→ 结束响应，不挂起
//   · 客户端断开/取消下载 → 立即销毁流，停止磁盘 IO
function pipeFile(res, full, opts) {
  const stream = fs.createReadStream(full, opts);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('读取文件失败');
    } else {
      res.destroy();
    }
  });
  // 客户端断开（取消下载/关页面）时销毁底层流
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

// ============================================================
// 视频转码（ffmpeg）：浏览器/flv.js 不支持编码（如 VP6）时，
// 用户确认后在源文件同目录转出 .mp4（与源文件并存，不删除源文件）
// ============================================================
const FFMPEG_PATH = CONFIG.ffmpegPath || 'ffmpeg';
const FFPROBE_PATH = CONFIG.ffprobePath || 'ffprobe';
// 浏览器原生支持的视频编码（无需转码）
const SUPPORTED_VIDEO_CODECS = new Set(['h264', 'avc1', 'hevc', 'h265', 'vp8', 'vp9', 'av1']);
// 浏览器原生支持的音频编码（-c copy 转封装时需一并受支持）
const SUPPORTED_AUDIO_CODECS = new Set(['aac', 'mp3']);
// 浏览器原生支持的音频容器（ffprobe format_name）；asf(wma)/amr/ape 等不支持
const SUPPORTED_AUDIO_FORMATS = new Set([
  'mp3', 'wav', 'flac', 'ogg', 'aac', 'webm', 'mov', 'mp4', 'm4a', 'm4b',
]);

// 浏览器原生支持的容器（ffprobe format_name）；flv/mkv/avi/rm 等一律不支持
const SUPPORTED_VIDEO_FORMATS = new Set([
  'mp4', 'mov', 'm4a', 'm4v', '3gp', 'webm', 'ogg', 'ogv', 'mp3', 'wav', 'flac', 'aac',
]);
const transcodeJobs = new Map();  // jobId → { proc, rootIndex, rel, srcFull, dstFull, dstPart, startAt }

// ffprobe 读取视频编码（promise 化）
function probeVideoCodec(full) {
  return new Promise((resolve) => {
    execFile(FFPROBE_PATH,
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', full],
      (err, stdout) => {
        if (err) return resolve(null);
        // csv 输出可能多行/带分隔符（实测如 "mpeg2video,\n"），取第一个有效字段，避免误判
        const codec = String(stdout).trim().toLowerCase().split(/[\s,]+/)[0] || null;
        resolve(codec);
      });
  });
}

// ffprobe 读取视频总时长（秒，promise 化）——转码进度计算用
function probeVideoDuration(full) {
  return new Promise((resolve) => {
    execFile(FFPROBE_PATH,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', full],
      (err, stdout) => {
        if (err) return resolve(0);
        const d = parseFloat(String(stdout).trim());
        resolve(Number.isFinite(d) && d > 0 ? d : 0);
      });
  });
}

// ffprobe 一次性读取：视频编码 + 音频编码 + 容器格式 + 时长（promise 化）
function probeVideoInfo(full) {
  return new Promise((resolve) => {
    execFile(FFPROBE_PATH,
      ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,bit_rate',
        '-show_entries', 'format=format_name,duration,bit_rate', '-of', 'json', full],
      (err, stdout) => {
        if (err) return resolve(null);
        try {
          const j = JSON.parse(String(stdout));
          const streams = j.streams || [];
          const v = streams.find((s) => s.codec_type === 'video');
          const a = streams.find((s) => s.codec_type === 'audio');
          const fmt = String((j.format && j.format.format_name) || '')
            .split(',')[0].trim().toLowerCase();
          const dur = parseFloat((j.format && j.format.duration) || '0');
          const aBr = parseInt((a && a.bit_rate) || '0', 10);
          const fBr = parseInt((j.format && j.format.bit_rate) || '0', 10);
          resolve({
            videoCodec: ((v && v.codec_name) || '').toLowerCase() || null,
            audioCodec: ((a && a.codec_name) || '').toLowerCase() || null,
            format: fmt || null,
            duration: Number.isFinite(dur) && dur > 0 ? dur : 0,
            // 音频码率（bps）：用于音频转码时贴近源码率，避免产物白白变大
            audioBitrate: Number.isFinite(aBr) && aBr > 0 ? aBr : (Number.isFinite(fBr) && fBr > 0 ? fBr : 0),
          });
        } catch (e) { resolve(null); }
      });
  });
}

// 判定转码模式（决定 ffmpeg 参数与耗时/画质）：
//   'copy'     视频+音频编码都受支持，只是容器不对（如 FLV/TS 改名 .mp4）→ 只换容器，秒级
//   'audio'    视频编码受支持、音频不受支持（如 TS 里是 mp2）→ 视频无损复制，仅把音频转 AAC
//   'reencode' 视频编码本身不受支持（如 VP6/RMVB）→ 完整重编码
function transcodeModeOf(info) {
  if (!info) return 'reencode';                             // 探测失败保守走完整重编码
  const videoOk = !!info.videoCodec && SUPPORTED_VIDEO_CODECS.has(info.videoCodec);
  const audioOk = !info.audioCodec || SUPPORTED_AUDIO_CODECS.has(info.audioCodec);
  if (!videoOk) return 'reencode';
  return audioOk ? 'copy' : 'audio';
}

// 判断视频是否需转码：编码**或容器**任一不受浏览器支持 → 需要
// （关键：常见"FLV 内容被改名成 .mp4"，编码是 h264 但容器 flv，浏览器同样无法播放）
async function videoNeedsTranscode(full) {
  const info = await probeVideoInfo(full);
  if (!info) return true;                       // 无法探测时保守按需转码
  if (info.format && !SUPPORTED_VIDEO_FORMATS.has(info.format)) return true;
  if (info.videoCodec && !SUPPORTED_VIDEO_CODECS.has(info.videoCodec)) return true;
  if (info.audioCodec && !SUPPORTED_AUDIO_CODECS.has(info.audioCodec)) return true;
  return false;
}

// 流完整性检查：完整解码一遍（不写文件）统计报错行数。
// 为什么需要：广播/录制来源的 TS 常有"参考帧数超限""切片头错误"等缺陷，
//   ffmpeg/VLC 能容错跳过，但 Chrome 解码管线遇到会直接 PIPELINE_ERROR_DECODE 整片失败。
//   这类文件如果只做 -c:v copy（原样复制坏帧），产物在浏览器里必然播到坏点就崩，
//   因此复制前必须先确认流干净；不干净就退回完整重编码（解码时由 ffmpeg 做错误掩盖，产物干净）。
// 返回 { clean, errors }；超时/无法探测时保守返回 clean=false（宁可慢也不要给出坏产物）。
function checkStreamClean(full, timeoutMs, job) {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const finish = (clean) => {
      if (settled) return;
      settled = true;
      if (job && job.checkProc) job.checkProc = null;
      resolve(clean);
    };
    let proc;
    try {
      proc = spawn(FFMPEG_PATH, ['-hide_banner', '-v', 'error', '-i', full, '-an', '-f', 'null', '-'],
        { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) { return finish(false); }
    // 登记进程：取消转码时能连校验进程一起 kill（否则校验阶段取消无效）
    if (job) job.checkProc = proc;
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch (e) {}
      finish(false);
    }, timeoutMs || 300000);
    proc.stderr.on('data', (chunk) => {
      if (out.length < 200000) out += chunk.toString();
    });
    proc.on('error', () => { clearTimeout(timer); finish(false); });
    proc.on('close', () => {
      clearTimeout(timer);
      const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      finish(lines.length === 0);
    });
  });
}

// 判断某文件是否"复制有风险、需要先校验"：
//   广播/录制类来源（.ts/.m2ts/.mts/.mpg/.mpeg）或 模式为 audio（TS 里 mp2 音频）
function needsCleanCheck(full, mode) {
  if (mode === 'reencode') return false;            // 本来就要重编码，无需校验
  return mode === 'audio' || /\.(ts|m2ts|mts|mpg|mpeg)$/i.test(full);
}

// 产物可用性校验（删除源文件前的最后一道闸）：
//   1) 文件存在且体积合理   2) ffprobe 能解析、含可播放流
//   3) 时长与源相差不超过 max(5s, 2%)——防止"转了一半"被当成成功
// 任一条不满足都返回 false → 不删源文件。
function outputLooksComplete(dstFull, expectDuration) {
  return new Promise((resolve) => {
    let st;
    try { st = fs.statSync(dstFull); } catch (e) { return resolve(false); }
    if (!st.size || st.size < 1024) return resolve(false);
    probeVideoInfo(dstFull).then((info) => {
      if (!info) return resolve(false);
      if (!info.videoCodec && !info.audioCodec) return resolve(false);
      if (info.duration > 0 && expectDuration > 0) {
        const diff = Math.abs(info.duration - expectDuration);
        const tol = Math.max(5, expectDuration * 0.02);
        if (diff > tol) return resolve(false);
      }
      resolve(true);
    });
  });
}

// 转码产物路径：同目录同名 .mp4；若源文件本身已是 .mp4（内容可能是 FLV/TS 等），
// 追加 .播放版 后缀——否则产物与源文件同名，会被误判"已存在产物"而永不转码
function transcodeDstOf(srcFull) {
  const m = /^(.*?)(\.[^.\\/]+)?$/.exec(srcFull) || [];
  const base = m[1] || srcFull;
  const ext = (m[2] || '').toLowerCase();
  // 音频源 → 转成 AAC 的 .m4a（浏览器可播）；已是 m4a/aac 则加 .播放版 避免同名
  if (AUDIO_EXTS.has(ext)) {
    return (ext === '.m4a' || ext === '.aac') ? base + '.播放版.m4a' : base + '.m4a';
  }
  return ext === '.mp4' ? base + '.播放版.mp4' : base + '.mp4';
}

// 启动转码任务：srcFull → 同目录 src.mp4（先写 .part，成功后 rename）
async function startTranscodeJob(rootIndex, rel, srcFull) {
  // 若同目录已有转好的 .mp4（非 .part），直接复用，不重复转
  const dstFull = transcodeDstOf(srcFull);
  const dstPart = dstFull + '.part';
  if (fs.existsSync(dstFull)) {
    return { jobId: null, done: true, dstFull, message: '已存在转码产物' };
  }

  const jobId = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  // 清理可能残留的 .part（崩溃恢复）
  try { if (fs.existsSync(dstPart)) fs.unlinkSync(dstPart); } catch (e) {}

  // 先同步注册 job（await 之前的代码同步执行）——apiTranscode 未 await 也能立即查到 transcoding，
  // 避免前端轮询时 job 未注册而误报"转码失败"
  const job = {
    proc: null, checkProc: null, aborted: false,
    rootIndex, rel, srcFull, dstFull, dstPart,
    startAt: Date.now(), duration: 0, progress: 0,
  };
  transcodeJobs.set(jobId, job);

  // 已被取消（含"校验阶段"被取消）→ 立刻收尾，不产出任何文件
  const abortedNow = () => {
    if (!job.aborted) return false;
    try { if (fs.existsSync(dstPart)) fs.unlinkSync(dstPart); } catch (e) {}
    return true;
  };

  // 探测源视频（编码/容器/时长），据此选最省的模式：
  //   copy     → 只换容器（-c copy），秒级
  //   audio    → 视频无损复制 + 音频转 AAC（约 1 分钟/集，画质无损）
  //   reencode → 完整重编码（libx264 + aac）
  const info = await probeVideoInfo(srcFull);
  if (abortedNow()) return { jobId, done: false, aborted: true };
  job.duration = (info && info.duration) || await probeVideoDuration(srcFull);
  if (abortedNow()) return { jobId, done: false, aborted: true };
  let mode = transcodeModeOf(info);
  job.mode = mode;
  job.verifying = false;

  // 复制类模式（copy/audio）前先确认源流能被完整干净解码：
  // 有坏帧的流若原样复制，浏览器会播到坏点整片崩溃（ffmpeg/VLC 却看不出来）。
  if (needsCleanCheck(srcFull, mode)) {
    job.verifying = true;
    const clean = await checkStreamClean(srcFull, 300000, job);
    job.verifying = false;
    // 校验期间用户可能已取消（校验进程也会被 kill，clean=false）→ 直接收尾
    if (abortedNow()) return { jobId, done: false, aborted: true };
    if (!clean) {
      mode = 'reencode';
      job.mode = mode;
      job.corruptFallback = true;   // 前端据此提示"检测到损坏帧，改为完整重编码"
    }
  }

  job.copyMode = mode === 'copy';
  const isAudioSrc = AUDIO_EXTS.has(path.extname(srcFull).toLowerCase());
  job.isAudio = isAudioSrc;
  // 音频目标码率贴近源（64–192k）：64k 的录音不该转成 192k 白白膨胀 3 倍
  const srcKbps = (info && info.audioBitrate) ? Math.round(info.audioBitrate / 1000) : 0;
  const abrKbps = srcKbps > 0 ? Math.min(192, Math.max(64, srcKbps)) : 128;
  job.audioBitrate = abrKbps;
  const codecArgs = isAudioSrc
    ? ['-vn', '-c:a', 'aac', '-b:a', abrKbps + 'k']
    : mode === 'copy'
    ? ['-c', 'copy']
    : mode === 'audio'
      ? ['-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-ac', '2']
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-b:a', '128k'];

  const proc = spawn(FFMPEG_PATH, [
    '-y', '-i', srcFull,
    ...codecArgs,
    '-movflags', '+faststart',
    '-f', 'mp4',   // 强制输出格式：.part 扩展名无法推断容器格式，不加会转码失败
    '-progress', 'pipe:1',   // 输出进度到 stdout（out_time_ms= 等键值对）
    '-nostats',
    dstPart,
  ]);
  job.proc = proc;
  // 极端竞态：刚 spawn 完就被取消 → 立即终止（close 回调仍会清理 .part）
  if (job.aborted) { try { proc.kill(); } catch (e) {} }

  // 解析 ffmpeg stdout 进度（-progress pipe:1 输出 out_time_ms=xxx）
  let outBuf = '';
  proc.stdout.on('data', (chunk) => {
    outBuf += chunk.toString();
    const lines = outBuf.split('\n');
    outBuf = lines.pop() || '';
    for (const line of lines) {
      const m = /^out_time_ms=(\d+)/.exec(line.trim());
      if (m && job.duration > 0) {
        const sec = parseInt(m[1], 10) / 1e6;
        job.progress = Math.min(99, Math.round((sec / job.duration) * 100));
      }
    }
  });

  proc.on('close', async (code) => {
    // 注意：不能因 job 已被 cancel 删除就 return——取消时已 delete(jobId)，
    // 若这里跳过，close 里的 .part 清理就不执行（Windows 上残留）
    const cur = transcodeJobs.get(jobId);
    if (cur) transcodeJobs.delete(jobId);

    let renamed = false;
    if (code === 0 && !job.aborted && fs.existsSync(dstPart)) {
      // 转码成功：产物非空 → rename 为正式文件（原子操作）
      try {
        const st = fs.statSync(dstPart);
        if (st.size > 0) { fs.renameSync(dstPart, dstFull); renamed = true; }
        else { fs.unlinkSync(dstPart); }
      } catch (e) { try { fs.unlinkSync(dstPart); } catch (e2) {} }
    } else {
      // 失败/取消：删除 .part，源文件始终保留
      try { if (fs.existsSync(dstPart)) fs.unlinkSync(dstPart); } catch (e) {}
    }

    // 转换成功且开启"删源" → 校验产物可用后再删源文件（节省空间）
    if (renamed && !job.aborted
        && CONFIG.deleteSourceAfterTranscode !== false
        && srcFull !== dstFull) {
      const ok = await outputLooksComplete(dstFull, job.duration);
      if (ok && fs.existsSync(srcFull)) {
        try {
          const srcSize = fs.statSync(srcFull).size;
          fs.unlinkSync(srcFull);
          job.sourceDeleted = true;
          console.log(`🗑  转换成功，已删除源文件（省 ${(srcSize / 1048576).toFixed(1)} MB）: ${path.basename(srcFull)}`);
        } catch (e) {
          console.warn(`⚠️ 删除源文件失败（产物已保留）: ${path.basename(srcFull)} — ${e.message}`);
        }
      } else if (!ok) {
        console.warn(`⚠️ 产物校验未通过，已保留源文件: ${path.basename(srcFull)}`);
      }
    }

    // 主动失效缓存：产物已就位 / 源文件已删除 → 立即让列表与搜索反映变化，不等 60s
    try {
      invalidateListCacheForDir(rootIndex, path.dirname(srcFull));
      statCache.delete(srcFull);
      statCache.delete(dstFull);
      statCache.delete(dstPart);
    } catch (e) { /* 缓存失效失败不影响主流程 */ }
  });

  return { jobId, done: false, dstFull, message: '转码中' };
}

// API: /api/transcode?root=<i>&path=<rel> — 用户确认后启动转码
function apiTranscode(req, res, url) {
  const rootIndex = parseInt(url.searchParams.get('root') || '0', 10);
  const root = CONFIG.roots[rootIndex];
  if (!root) return sendJson(res, 400, { error: `无效的 root 索引: ${rootIndex}` });
  const rel = url.searchParams.get('path') || '';
  const resolved = resolveWithinRoot(root, rel);
  if (!resolved.ok) return sendJson(res, resolved.status, { error: resolved.error });
  const full = resolved.full;
  let stat;
  try { stat = fs.statSync(full); } catch (e) { return sendJson(res, 404, { error: '文件不存在' }); }
  if (stat.isDirectory()) return sendJson(res, 400, { error: '这是文件夹，不能转码' });

  const dstFull = transcodeDstOf(full);

  // 同一目标已在转码 → 幂等返回，不重复起任务
  for (const job of transcodeJobs.values()) {
    if (!job.aborted && job.dstFull === dstFull) {
      return sendJson(res, 200, {
        ok: true, already: true, message: '该文件已在转码中', dst: dstFull,
      });
    }
  }
  // 并发限制：同时只跑 1 个（多个 ffmpeg 会互相抢 CPU/磁盘）
  const active = [...transcodeJobs.values()].filter((j) => !j.aborted);
  if (active.length > 0) {
    const a = active[0];
    return sendJson(res, 409, {
      error: 'busy',
      message: '已有转码任务在进行，请先取消或等待完成',
      activeName: path.basename(a.srcFull),
      dst: dstFull,
    });
  }

  startTranscodeJob(rootIndex, rel, full);
  sendJson(res, 200, {
    ok: true,
    message: '转码已启动，完成前请勿重复操作',
    dst: dstFull,
  });
}

// API: /api/transcode-cancel?root=<i>&path=<rel> — 取消转码（kill ffmpeg + 清理 .part）
function apiTranscodeCancel(req, res, url) {
  const rootIndex = parseInt(url.searchParams.get('root') || '0', 10);
  const root = CONFIG.roots[rootIndex];
  if (!root) return sendJson(res, 400, { error: `无效的 root 索引: ${rootIndex}` });
  const rel = url.searchParams.get('path') || '';
  // 用 safeResolve（纯路径校验，不要求文件存在——转码产物可能尚未生成）
  const dstFull = safeResolve(root.path, rel);
  if (!dstFull) return sendJson(res, 400, { error: '无效路径' });

  // 按目标绝对路径取消：找到对应 job → kill ffmpeg 进程（.part 由 close 回调统一清理——
  // Windows 上进程未退出时立即 unlink 会因文件被占用而失败，故不在此删除）
  let cancelled = false;
  for (const [jobId, job] of transcodeJobs) {
    if (job.dstFull === dstFull || job.dstFull === dstFull + '.part') {
      job.aborted = true;                      // 让 startTranscodeJob 的后续 await 知道要收尾
      try { if (job.checkProc) job.checkProc.kill(); } catch (e) {}   // 校验阶段的 ffmpeg
      try { if (job.proc) job.proc.kill(); } catch (e) {}             // 转码阶段的 ffmpeg
      transcodeJobs.delete(jobId);
      cancelled = true;
    }
  }
  // 兜底：若进程已退出（无 job）但 .part 残留，直接清理
  if (!cancelled) {
    try { if (fs.existsSync(dstFull + '.part')) fs.unlinkSync(dstFull + '.part'); } catch (e) {}
  }
  sendJson(res, 200, { ok: true, cancelled });
}

// API: /api/probe?root=<i>&path=<rel> — ffprobe 探测视频编码，判断浏览器是否支持
// 返回 { codec, supported, available }：
//   available=false 表示 ffprobe 不可用或探测失败（前端应直接播放，播放失败再提示转码）
function apiProbe(req, res, url) {
  const rootIndex = parseInt(url.searchParams.get('root') || '0', 10);
  const root = CONFIG.roots[rootIndex];
  if (!root) return sendJson(res, 400, { error: `无效的 root 索引: ${rootIndex}` });
  const rel = url.searchParams.get('path') || '';
  const resolved = resolveWithinRoot(root, rel);
  if (!resolved.ok) return sendJson(res, resolved.status, { error: resolved.error });
  const full = resolved.full;
  let stat;
  try { stat = fs.statSync(full); } catch (e) { return sendJson(res, 404, { error: '文件不存在' }); }
  if (stat.isDirectory()) return sendJson(res, 400, { error: '这是文件夹，不能探测' });

  probeVideoInfo(full).then((info) => {
    if (!info) {
      // ffprobe 不可用/探测失败：前端直接播放，播放失败再提示转码
      sendJson(res, 200, { codec: null, format: null, supported: false, available: false });
      return;
    }
    // 音频文件：只判音频编码 + 音频容器（mp3 的封面图会让 videoCodec=mjpeg，不能据此判死）
    if (AUDIO_EXTS.has(path.extname(full).toLowerCase())) {
      const aFmtOk = !info.format || SUPPORTED_AUDIO_FORMATS.has(info.format);
      const aCodecOk = !info.audioCodec || SUPPORTED_AUDIO_CODECS.has(info.audioCodec);
      sendJson(res, 200, {
        kind: 'audio',
        codec: null,
        audioCodec: info.audioCodec,
        format: info.format,
        duration: info.duration,
        supported: aFmtOk && aCodecOk,
        mode: 'reencode',           // 音频转码统一重编码为 AAC（音频很轻，很快）
        remuxable: false,
        // reason: audio（编码不支持，如 WMA/AMR/ALAC）/ container（容器不支持）
        reason: !aCodecOk ? 'audio' : (!aFmtOk ? 'container' : null),
        target: transcodeDstOf(full),
        available: true,
      });
      return;
    }
    const formatOk = !info.format || SUPPORTED_VIDEO_FORMATS.has(info.format);
    const codecOk = !info.videoCodec || SUPPORTED_VIDEO_CODECS.has(info.videoCodec);
    const audioOk = !info.audioCodec || SUPPORTED_AUDIO_CODECS.has(info.audioCodec);
    // reason: container（容器不支持，如 FLV/TS 改名 .mp4）/ codec（视频编码不支持）
    //         audio（音频编码不支持，如 mp2）/ null
    const reason = !formatOk ? 'container' : (!codecOk ? 'codec' : (!audioOk ? 'audio' : null));
    const mode = transcodeModeOf(info);
    sendJson(res, 200, {
      codec: info.videoCodec,
      audioCodec: info.audioCodec,
      format: info.format,
      duration: info.duration,
      supported: formatOk && codecOk && audioOk,
      // 转码模式：copy=只换容器 / audio=视频复制+音频转AAC / reencode=完整重编码
      mode,
      remuxable: mode === 'copy',
      reason,
      available: true,
    });
  });
}

// API: /api/transcode-status?root=<i>&path=<rel> — 查询转码状态（none/transcoding/done + 进度）
function apiTranscodeStatus(req, res, url) {
  const rootIndex = parseInt(url.searchParams.get('root') || '0', 10);
  const root = CONFIG.roots[rootIndex];
  if (!root) return sendJson(res, 400, { error: `无效的 root 索引: ${rootIndex}` });
  const rel = url.searchParams.get('path') || '';
  // 用 safeResolve（纯路径校验，不要求文件存在）
  const dstFull = safeResolve(root.path, rel);
  if (!dstFull) return sendJson(res, 400, { error: '无效路径' });

  let status = 'none';       // none | transcoding | done
  let progress = 0;          // 转码进度百分比（0-100）
  let mode = null;           // copy | audio | reencode
  let verifying = false;     // 正在校验源流完整性
  let corruptFallback = false; // 校验发现坏帧 → 已升级为完整重编码
  for (const job of transcodeJobs.values()) {
    if (job.dstFull === dstFull) {
      status = 'transcoding';
      progress = job.progress || 0;
      mode = job.mode || null;
      verifying = !!job.verifying;
      corruptFallback = !!job.corruptFallback;
      break;
    }
  }
  if (status === 'none' && fs.existsSync(dstFull)) { status = 'done'; progress = 100; }
  sendJson(res, 200, { status, exists: status === 'done', progress, mode, verifying, corruptFallback });
}

// ============================================================
// 静态文件：PDF.js 查看器资源（public/pdfjs/，供前端按需加载 PDF）
// ============================================================
const PDFJS_DIR = path.join(__dirname, 'public', 'pdfjs');
const PDFJS_MIME = {
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function servePdfjs(req, res, p) {
  // p 形如 /pdfjs/xxx.yyy，剥离前缀并做路径安全校验（防越界）
  const rel = p.slice('/pdfjs/'.length);
  const full = path.normalize(path.join(PDFJS_DIR, rel));
  if (full !== PDFJS_DIR && !full.startsWith(PDFJS_DIR + path.sep)) {
    res.statusCode = 403;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Forbidden');
    return;
  }
  let buf;
  try { buf = fs.readFileSync(full); }
  catch (e) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not Found');
    return;
  }
  res.statusCode = 200;
  res.setHeader('Content-Type', PDFJS_MIME[path.extname(full).toLowerCase()] || 'application/octet-stream');
  res.setHeader('Content-Length', buf.length);
  res.end(buf);
}

// ============================================================
// 静态文件：flv.js 播放器资源（public/flvjs/，供前端播放 .flv 视频）
// ============================================================
const FLVJS_DIR = path.join(__dirname, 'public', 'flvjs');
const FLVJS_MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.map': 'application/json',
};

function serveFlvjs(req, res, p) {
  // p 形如 /flvjs/xxx.yyy，剥离前缀并做路径安全校验（防越界）
  const rel = p.slice('/flvjs/'.length);
  const full = path.normalize(path.join(FLVJS_DIR, rel));
  if (full !== FLVJS_DIR && !full.startsWith(FLVJS_DIR + path.sep)) {
    res.statusCode = 403;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Forbidden');
    return;
  }
  let buf;
  try { buf = fs.readFileSync(full); }
  catch (e) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not Found');
    return;
  }
  res.statusCode = 200;
  res.setHeader('Content-Type', FLVJS_MIME[path.extname(full).toLowerCase()] || 'application/octet-stream');
  res.setHeader('Content-Length', buf.length);
  res.end(buf);
}

// ============================================================
// 静态文件：public/ 下的通用静态资源（/static/*）
//   仅白名单扩展名 + realpath 越界校验，避免暴露配置、脚本等非静态文件
// ============================================================
const PUBLIC_DIR = path.join(__dirname, 'public');
let PUBLIC_REAL;
try { PUBLIC_REAL = fs.realpathSync(PUBLIC_DIR); } catch (e) { PUBLIC_REAL = PUBLIC_DIR; }
const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

// 站点图标：浏览器会主动请求根路径 /favicon.ico（页面里的 <link> 指向 /local/static/，
// 两条路都通；根路径这条是为了书签、直接开 /favicon.ico 等场景）
function serveFavicon(req, res, name) {
  let buf;
  try { buf = fs.readFileSync(path.join(PUBLIC_DIR, name)); }
  catch (e) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not Found');
    return;
  }
  res.statusCode = 200;
  res.setHeader('Content-Type', name.endsWith('.svg') ? 'image/svg+xml' : 'image/x-icon');
  // 本地工具：不长期缓存，换图标刷新就能看到
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Content-Length', buf.length);
  res.end(req.method === 'HEAD' ? undefined : buf);
}

function serveStatic(req, res, p) {
  let rel;
  try { rel = decodeURIComponent(p.slice('/static/'.length)); }
  catch (e) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Bad Request');
    return;
  }
  const full = path.normalize(path.join(PUBLIC_DIR, rel));
  const ext = path.extname(full).toLowerCase();
  if ((full !== PUBLIC_DIR && !full.startsWith(PUBLIC_DIR + path.sep)) || !STATIC_MIME[ext]) {
    res.statusCode = 403;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Forbidden');
    return;
  }
  let real;
  try { real = fs.realpathSync(full); }
  catch (e) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not Found');
    return;
  }
  if (real !== PUBLIC_REAL && !real.startsWith(PUBLIC_REAL + path.sep)) {
    res.statusCode = 403;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Forbidden');
    return;
  }
  let buf;
  try { buf = fs.readFileSync(full); }
  catch (e) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not Found');
    return;
  }
  res.statusCode = 200;
  res.setHeader('Content-Type', STATIC_MIME[ext]);
  res.setHeader('Content-Length', buf.length);
  if (ext === '.xlsx') {
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(path.basename(full))}"`);
  }
  res.end(req.method === 'HEAD' ? undefined : buf);
}

// ============================================================
// HTTP 服务
// ============================================================
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  let p = url.pathname;

  // 支持 /local 前缀（旧路径 /api/xxx、/file、/ 仍兼容）：
  //   /local        → 页面
  //   /local/api/xxx → API
  //   /local/file   → 文件服务
  if (p === '/local' || p.startsWith('/local/')) {
    p = p.slice(6) || '/';
  }

  // 请求日志（可配置：config.json 的 logRequests，默认开启）
  // 响应完成后打印：时间 方法 URL -> 状态码 (耗时)
  if (CONFIG.logRequests !== false) {
    const start = Date.now();
    res.on('finish', () => {
      console.log(
        `${new Date().toLocaleTimeString()} ${req.method} ${url.pathname}${url.search ? url.search : ''} -> ${res.statusCode} (${Date.now() - start}ms)`
      );
    });
  }

  // 方法拦截：默认只允许 GET / HEAD；进度备份接口额外允许 PUT / POST
  const isProgressApi = p === '/api/maths-progress';
  const allowWrite = isProgressApi && (req.method === 'PUT' || req.method === 'POST');
  if (req.method !== 'GET' && req.method !== 'HEAD' && !allowWrite) {
    res.statusCode = 405;
    res.setHeader('Allow', isProgressApi ? 'GET, HEAD, PUT, POST' : 'GET, HEAD');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Length', Buffer.byteLength('405 Method Not Allowed'));
    res.end('405 Method Not Allowed');
    return;
  }

  try {
    if (p === '/' || p === '/index.html') {
      // 前端页面（内存缓存，启动时已读入）
      // 协商缓存：no-cache 让浏览器每次请求验证；ETag 未变则 304 不传 body（省流量又不缓存旧版）
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('ETag', INDEX_ETAG);
      if (req.headers['if-none-match'] === INDEX_ETAG) {
        res.statusCode = 304;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Length', INDEX_HTML.length);
      res.end(INDEX_HTML);
    } else if (p === '/api/roots') {
      apiRoots(req, res);
    } else if (p === '/api/reload') {
      const ok = reloadConfig();
      sendJson(res, ok ? 200 : 500, ok
        ? { ok: true, message: `配置与页面已重载，当前 ${CONFIG.roots.length} 个根目录` }
        : { ok: false, error: '配置重载失败，请检查 config.json（服务保留旧配置）' });
    } else if (p === '/api/maths-progress') {
      // 高思清单页进度备份：GET 拉取，PUT/POST 覆盖（原子写入 data/maths-progress.json）
      if (req.method === 'PUT' || req.method === 'POST') {
        apiProgressPut(req, res).catch((err) => {
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(err && err.message || err) });
        });
      } else {
        apiProgressGet(res);
      }
    } else if (p === '/api/list') {
      apiList(req, res, url);
    } else if (p === '/api/search') {
      apiSearch(req, res, url);
    } else if (p === '/api/search-stream') {
      apiSearchStream(req, res, url);
    } else if (p === '/file') {
      serveFile(req, res, url);
    } else if (p === '/api/music/audio') {
      // 音乐台专用播放地址：优先返回「只含音轨」的缓存产物，失败回退原文件
      apiMusicAudio(req, res, url).catch((err) => {
        if (!res.headersSent) sendJson(res, 500, { error: String((err && err.message) || err) });
        else res.destroy();
      });
    } else if (p === '/api/music/probe') {
      // 音乐台时长/音轨探测（ffprobe，一次请求顶掉前端拉元数据的 Range 请求）
      apiMusicProbe(req, res, url).catch((err) => {
        if (!res.headersSent) sendJson(res, 500, { error: String((err && err.message) || err) });
      });
    } else if (p === '/api/transcode') {
      apiTranscode(req, res, url);
    } else if (p === '/api/transcode-cancel') {
      apiTranscodeCancel(req, res, url);
    } else if (p === '/api/transcode-status') {
      apiTranscodeStatus(req, res, url);
    } else if (p === '/api/probe') {
      apiProbe(req, res, url);
    } else if (p === '/favicon.ico' || p === '/favicon.svg') {
      serveFavicon(req, res, p === '/favicon.ico' ? 'favicon.ico' : 'favicon.svg');
    } else if (p.startsWith('/static/')) {
      // public/ 下的通用静态资源（如 /static/maths/index.html）
      serveStatic(req, res, p);
    } else if (p.startsWith('/pdfjs/')) {
      // PDF.js 查看器静态资源（public/pdfjs/）
      servePdfjs(req, res, p);
    } else if (p.startsWith('/flvjs/')) {
      // flv.js 播放器静态资源（public/flvjs/）
      serveFlvjs(req, res, p);
    } else {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('404 Not Found');
    }
  } catch (err) {
    console.error('请求处理错误:', err);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('500 Internal Server Error');
  }
});

// ============================================================
// 获取本机内网 IPv4 地址（供局域网访问）
// ============================================================
function getLanIPs() {
  const ips = [];
  try {
    const ifaces = os.networkInterfaces();
    for (const name of Object.keys(ifaces)) {
      for (const iface of ifaces[name]) {
        // 只取 IPv4 且非回环地址（127.x.x.x）
        if (iface.family === 'IPv4' && !iface.internal) {
          ips.push(iface.address);
        }
      }
    }
  } catch (e) { /* ignore */ }
  return ips;
}

server.listen(PORT, () => {
  const lanIPs = getLanIPs();
  const lanLine = lanIPs.length > 0
    ? lanIPs.map(ip => `  局域网: http://${ip}:${PORT}`).join('\n')
    : '  局域网: (未检测到内网 IP)';
  console.log(`
==================================================
  📂 本地文件浏览器已启动

  访问: http://localhost:${PORT}
${lanLine}

  根目录 (${CONFIG.roots.length}):
${CONFIG.roots.map((r, i) => `    [${i}] ${r.name} → ${r.path}`).join('\n')}

  视频/音频 → 在线播放    PDF → 在线查看    其他 → 下载
==================================================
  `);

  // ffprobe 预热：Windows 首次 spawn 可能被杀软扫描拖到十几秒，
  // 提前拉一次，免得音乐台第一次探测/播放白等
  if (AUDIO_CACHE_ENABLED) {
    const t0 = Date.now();
    try {
      execFile(FFPROBE_PATH, ['-version'], { timeout: 30000 }, (err) => {
        if (err) console.warn(`⚠️  ffprobe 不可用（音乐台「只取音轨」将回退原文件）：${err.message}`);
        else console.log(`🎧 ffprobe 预热完成（${Date.now() - t0}ms），音乐台可只拉音轨`);
      });
    } catch (e) {
      console.warn(`⚠️  ffprobe 无法启动（音乐台「只取音轨」将回退原文件）：${e.message}`);
    }
  }
});

// ============================================================
// 端口占用检测：启动失败时给出明确的排查/清理指引
// ============================================================
server.on('error', (err) => {
  if (err.code !== 'EADDRINUSE') {
    console.error('❌ 服务器启动错误:', err);
    process.exit(1);
  }

  console.error(`
❌ 端口 ${PORT} 已被占用，服务启动失败！

原因：很可能有一个之前启动的实例还在后台运行（比如用 nohup/后台方式启动的，
     Ctrl+C 关不掉它，或者根本不在当前终端里）。

解决办法（任选其一）:

  1. 清理所有本服务残留实例（推荐）:
       pkill -f "node server.js"

  2. 查看是哪个进程占用了端口，然后手动结束它:
       lsof -nP -iTCP:${PORT} -sTCP:LISTEN
       kill <上面输出的 PID>

  3. 换一个端口启动:
       修改 config.json 里的 "port" 字段，然后重新启动
`);
  process.exit(1);
});
