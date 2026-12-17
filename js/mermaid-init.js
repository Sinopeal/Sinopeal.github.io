/**
 * Mermaid 图表客户端渲染。
 *
 * ── 为什么放在前端 ────────────────────────────────────────────────────
 * 笔记里的 ```mermaid 围栏在构建期由 scripts/shiki.js 按纯文本原样输出成
 *   <div class="language-mermaid"><pre class="shiki-plain"><code> … </code></pre></div>
 * （见 shiki.js 的 PLAIN_LANGS）。这里在浏览器端读取 <code> 里的源码，
 * 按需加载 /js/mermaid/mermaid.esm.min.mjs（官方 ESM 分包，只有用到的图表类型
 * 对应的 chunk 会被请求）并替换成 SVG。
 *
 * 运行包版本：mermaid@11.17.2（MIT，见 source/js/mermaid.LICENSE），取自 npm 包
 * dist/mermaid.esm.min.mjs 与 dist/chunks/mermaid.esm.min/ 中流程图依赖的子集；
 * 以后笔记若用到其他图表类型，按入口里的动态 import 补齐对应 chunk。
 *
 * ── 为什么需要 MutationObserver ──────────────────────────────────────
 * Aurora 是 Vue SPA：文章 HTML 通过 innerHTML 注入 .post-html，站内切换文章
 * 不会刷新整页，页面加载时执行一次的初始化脚本看不到后续路由的内容。
 * 所以这里持续监听新插入的 .post-html / .language-mermaid 节点（只在这些节点
 * 出现时同步扫描，保证在绘制前隐藏源码，也不会被无关 DOM 变化频繁触发）。
 *
 * ── 其它约定 ─────────────────────────────────────────────────────────
 * - 只有页面真的出现 mermaid 图表时才加载 mermaid 模块；加载超时或失败会
 *   退回显示源码；
 * - 渲染失败不替换原代码块，保留源码并打 console.warn；
 * - 主题切换（body 上的 .theme-dark / .theme-light）后按新主题重渲染已完成的图；
 * - 渲染后用 spreadEdgeLabels() 把挤在一起的边标签水平/垂直推开（批量读写，
 *   避免布局抖动，并避开节点形状）。
 */
(function () {
  'use strict';

  const CONTAINER_SELECTOR = '.post-html .language-mermaid';

  // 相对本脚本地址解析模块路径，站点部署在子路径下也能用。
  const scriptUrl = document.currentScript && document.currentScript.src;
  const MERMAID_MODULE_URL = scriptUrl
    ? new URL('mermaid/mermaid.esm.min.mjs', scriptUrl).href
    : '/js/mermaid/mermaid.esm.min.mjs';
  const IMPORT_TIMEOUT_MS = 15000;

  // 替换 Mermaid 默认的 "trebuchet ms, verdana, arial"，匹配站点正文字体，
  // 尤其是 & 等拉丁符号的观感；SVG 内嵌样式也会用这个字体重新排版和测量标签。
  const MERMAID_FONT_FAMILY = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Helvetica Neue", Arial, sans-serif';

  // 边标签之间至少保留的屏幕像素间隔，以及距离 SVG 边缘/节点形状的最小留白。
  const LABEL_GAP = 32;
  const LABEL_EDGE_MARGIN = 4;
  const SPREAD_PASSES = 4;

  // 渲染结果缓存。升级 source/js/mermaid/ 里的 Mermaid 版本时要同步改这里和文件头注释。
  const MERMAID_VERSION = '11.17.2';
  const CACHE_STORAGE_PREFIX = 'mermaid-svg:';
  const CACHE_PREFIX = CACHE_STORAGE_PREFIX + 'v1:' + MERMAID_VERSION + ':';
  const MEMORY_CACHE_LIMIT = 24;
  const STORAGE_CACHE_LIMIT = 16;
  const CLICKABLE_RE = /class="[^"]*\bclickable\b/;
  const memoryCache = new Map();

  const state = {
    loading: null,
    failed: false,
    counter: 0,
    theme: null
  };

  // 串行执行渲染任务：mermaid.initialize() 改的是全局配置，并发渲染时主题会互相覆盖。
  let queue = Promise.resolve();

  const isDark = () => document.body.classList.contains('theme-dark');
  const currentTheme = () => (isDark() ? 'dark' : 'default');

  /** 从 shiki 输出的纯文本代码块里取出 mermaid 源码。 */
  function sourceOf(el) {
    const code = el.querySelector('pre code') || el.querySelector('code');
    return code ? code.textContent.trim() : '';
  }

  function importWithTimeout(url, ms) {
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        reject(new Error('加载超时（' + ms + 'ms）'));
      }, ms);
      import(url).then(
        (mod) => {
          window.clearTimeout(timer);
          resolve(mod);
        },
        (err) => {
          window.clearTimeout(timer);
          reject(err);
        }
      );
    });
  }

  /** 按需加载 mermaid ESM 模块（入口会按需再 import 流程图等图表 chunk）。 */
  function loadMermaid() {
    if (state.failed) return Promise.reject(new Error('mermaid 模块此前加载失败'));
    if (state.loading) return state.loading;

    state.loading = importWithTimeout(MERMAID_MODULE_URL, IMPORT_TIMEOUT_MS)
      .then((mod) => {
        const mermaid = mod.default || mod.mermaid || mod;
        if (!mermaid || typeof mermaid.render !== 'function') {
          throw new Error('mermaid 模块未导出可用 API');
        }
        return mermaid;
      })
      .catch((err) => {
        state.failed = true;
        state.loading = null;
        throw new Error('mermaid 模块加载失败：' + MERMAID_MODULE_URL + '（' + err.message + '）');
      });

    return state.loading;
  }

  function ensureTheme(mermaid, theme) {
    if (state.theme === theme) return;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme,
      themeVariables: {
        fontFamily: MERMAID_FONT_FAMILY,
        edgeLabelBackground: 'transparent'
      }
    });
    state.theme = theme;
  }

  // ── 渲染结果缓存 ─────────────────────────────────────────────────────
  // 缓存 Mermaid 生成的 SVG（边标签避让前的原始字符串），key 包含 Mermaid 版本、
  // 主题和源码哈希。命中时直接插入 SVG，不加载 Mermaid 模块、不重新渲染。
  // 内存 Map 负责 SPA 路由来回切换/主题切换；localStorage 负责刷新后的再次访问。
  // 含 clickable 节点的图不缓存（bindFunctions 绑定的交互函数无法持久化）。

  function hashSource(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i += 1) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36) + '-' + str.length.toString(36);
  }

  function cacheKeyOf(source, theme) {
    return CACHE_PREFIX + theme + ':' + hashSource(source);
  }

  function readCache(key) {
    if (memoryCache.has(key)) return memoryCache.get(key);
    try {
      const raw = window.localStorage.getItem(key);
      if (!raw) return null;
      const entry = JSON.parse(raw);
      if (!entry || typeof entry.svg !== 'string' || typeof entry.id !== 'string') return null;
      memoryCache.set(key, entry);
      return entry;
    } catch (err) {
      return null;
    }
  }

  function pruneStorage() {
    try {
      const entries = [];
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const key = window.localStorage.key(i);
        if (!key || !key.startsWith(CACHE_STORAGE_PREFIX)) continue;
        let ts = 0;
        try {
          const parsed = JSON.parse(window.localStorage.getItem(key));
          ts = parsed && typeof parsed.ts === 'number' ? parsed.ts : 0;
        } catch (err) {
          // 损坏的条目按最旧处理
        }
        entries.push({ key, ts });
      }
      while (entries.length >= STORAGE_CACHE_LIMIT) {
        entries.sort((a, b) => a.ts - b.ts);
        window.localStorage.removeItem(entries.shift().key);
      }
    } catch (err) {
      // localStorage 不可用时忽略
    }
  }

  function writeCache(key, entry) {
    const stored = { id: entry.id, svg: entry.svg, ts: Date.now() };
    memoryCache.set(key, stored);
    if (memoryCache.size > MEMORY_CACHE_LIMIT) {
      memoryCache.delete(memoryCache.keys().next().value);
    }
    try {
      pruneStorage();
      window.localStorage.setItem(key, JSON.stringify(stored));
    } catch (err) {
      // 隐私模式或配额不足：仅保留内存缓存
    }
  }

  function finishRender(el, svg, theme) {
    el.innerHTML = svg;
    // 先切到可见状态再做布局测量，否则 CSS 的加载中规则会把 SVG 隐藏，bbox 全为 0。
    el.classList.add('mermaid-rendered');
    el.dataset.mermaidState = 'done';
    el.dataset.mermaidTheme = theme;
    try {
      spreadEdgeLabels(el);
    } catch (err) {
      console.warn('[mermaid] 边标签避让失败：', err);
    }
  }

  // ── 边标签避让 ───────────────────────────────────────────────────────
  // Mermaid 的 dagre 布局把边标签按固定 200px 最大宽度放在层级之间；像本博客
  // 里两条虚线边的标签会并排贴得很近。这里在 SVG 插入后一次性读取所有标签和
  // 节点形状的 bounding box，在纯数据上把间距不足的标签推开，最后统一写回
  // transform 属性（避免循环里反复读写布局）。

  function parseTranslate(g) {
    const attr = g.getAttribute('transform') || '';
    const m = attr.match(/translate\(\s*([-+0-9.eE]+)[,\s]+([-+0-9.eE]+)\s*\)/);
    if (!m) return null;
    return { x: parseFloat(m[1]), y: parseFloat(m[2]) };
  }

  function spreadEdgeLabels(container) {
    const svg = container.querySelector('svg');
    if (!svg) return;

    const labelEls = Array.from(container.querySelectorAll('g.edgeLabel'))
      .filter((g) => g.textContent.trim() && parseTranslate(g));
    if (labelEls.length < 2) return;

    const bounds = svg.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;

    const obstacles = Array.from(container.querySelectorAll('g.node'))
      .map((node) => {
        const shape = node.querySelector('rect.label-container, rect.basic, polygon, circle, ellipse') || node;
        return shape.getBoundingClientRect();
      })
      .filter((r) => r.width && r.height);

    const items = [];
    for (const el of labelEls) {
      const base = parseTranslate(el);
      const target = el.querySelector('foreignObject') || el;
      const r = target.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const ctm = el.getScreenCTM();
      const sx = ctm ? Math.hypot(ctm.a, ctm.b) : 1;
      const sy = ctm ? Math.hypot(ctm.c, ctm.d) : 1;
      items.push({
        el,
        base,
        sx: sx || 1,
        sy: sy || 1,
        dxPx: 0,
        dyPx: 0,
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        cx: (r.left + r.right) / 2,
        cy: (r.top + r.bottom) / 2
      });
    }

    const move = (item, dx, dy) => {
      item.dxPx += dx;
      item.dyPx += dy;
      item.left += dx;
      item.right += dx;
      item.cx += dx;
      item.top += dy;
      item.bottom += dy;
      item.cy += dy;
    };

    const horizontalRoom = (item, dir, limit) => {
      let room = Math.min(limit, dir < 0
        ? item.left - (bounds.left + LABEL_EDGE_MARGIN)
        : (bounds.right - LABEL_EDGE_MARGIN) - item.right);
      for (const ob of obstacles) {
        if (item.bottom <= ob.top || item.top >= ob.bottom) continue;
        if (dir < 0 && ob.right <= item.left) {
          room = Math.min(room, item.left - ob.right - LABEL_EDGE_MARGIN);
        } else if (dir > 0 && ob.left >= item.right) {
          room = Math.min(room, ob.left - item.right - LABEL_EDGE_MARGIN);
        }
      }
      return Math.max(0, room);
    };

    const verticalRoom = (item, dir, limit) => {
      let room = Math.min(limit, dir < 0
        ? item.top - (bounds.top + LABEL_EDGE_MARGIN)
        : (bounds.bottom - LABEL_EDGE_MARGIN) - item.bottom);
      for (const ob of obstacles) {
        if (item.right <= ob.left || item.left >= ob.right) continue;
        if (dir < 0 && ob.bottom <= item.top) {
          room = Math.min(room, item.top - ob.bottom - LABEL_EDGE_MARGIN);
        } else if (dir > 0 && ob.top >= item.bottom) {
          room = Math.min(room, ob.top - item.bottom - LABEL_EDGE_MARGIN);
        }
      }
      return Math.max(0, room);
    };

    for (let pass = 0; pass < SPREAD_PASSES; pass += 1) {
      let moved = false;

      for (let i = 0; i < items.length; i += 1) {
        for (let j = i + 1; j < items.length; j += 1) {
          const a = items[i];
          const b = items[j];
          const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);

          // 同一排：纵向有重叠、横向间距不足 → 左右推开。
          if (overlapY > 0) {
            const need = LABEL_GAP + overlapX;
            if (need <= 0) continue;
            const [left, right] = a.cx <= b.cx ? [a, b] : [b, a];
            const roomLeft = horizontalRoom(left, -1, need);
            const roomRight = horizontalRoom(right, 1, need);
            let moveLeft = Math.min(roomLeft, need / 2);
            let moveRight = Math.min(roomRight, need - moveLeft);
            if (moveLeft + moveRight < need) {
              moveLeft = Math.min(roomLeft, need - moveRight);
              moveRight = Math.min(roomRight, need - moveLeft);
            }
            if (moveLeft > 0.5) { move(left, -moveLeft, 0); moved = true; }
            if (moveRight > 0.5) { move(right, moveRight, 0); moved = true; }
            continue;
          }

          // 上下叠放：横向有重叠、纵向间距不足 → 上下推开。
          if (overlapX > 0) {
            const need = LABEL_GAP + overlapY;
            if (need <= 0) continue;
            const [top, bottom] = a.cy <= b.cy ? [a, b] : [b, a];
            const roomTop = verticalRoom(top, -1, need);
            const roomBottom = verticalRoom(bottom, 1, need);
            let moveTop = Math.min(roomTop, need / 2);
            let moveBottom = Math.min(roomBottom, need - moveTop);
            if (moveTop + moveBottom < need) {
              moveTop = Math.min(roomTop, need - moveBottom);
              moveBottom = Math.min(roomBottom, need - moveTop);
            }
            if (moveTop > 0.5) { move(top, 0, -moveTop); moved = true; }
            if (moveBottom > 0.5) { move(bottom, 0, moveBottom); moved = true; }
          }
        }
      }

      if (!moved) break;
    }

    for (const item of items) {
      if (!item.dxPx && !item.dyPx) continue;
      const x = item.base.x + item.dxPx / item.sx;
      const y = item.base.y + item.dyPx / item.sy;
      item.el.setAttribute('transform', `translate(${x}, ${y})`);
    }
  }

  function enqueue(task) {
    queue = queue.then(task).catch((err) => {
      console.warn('[mermaid] 渲染任务异常：', err);
    });
  }

  async function renderElement(el) {
    if (!el.isConnected) return;

    // 主题重渲染时原代码块已经被 SVG 替换，源码要从第一次渲染前存下的属性取。
    const source = el._mermaidSource || sourceOf(el);
    if (!source) {
      el.dataset.mermaidState = 'error';
      return;
    }
    el._mermaidSource = source;

    const theme = currentTheme();
    // 同一主题已经渲染完成（例如主题连续切换导致重复入队），跳过。
    if (el.dataset.mermaidState === 'done' && el.dataset.mermaidTheme === theme) return;

    const cacheKey = cacheKeyOf(source, theme);
    const cached = readCache(cacheKey);
    if (cached) {
      // 命中缓存：不加载 Mermaid 模块，直接复用 SVG。重新生成 id 避免同页多个
      // 相同图表出现重复 DOM id（SVG 内嵌 style 和 marker 引用的是同一个 id）。
      const newId = 'mermaid-diagram-' + (++state.counter);
      const svg = cached.id ? cached.svg.split(cached.id).join(newId) : cached.svg;
      finishRender(el, svg, theme);
      if (el.isConnected && currentTheme() !== theme) {
        enqueue(() => renderElement(el));
      }
      return;
    }

    el.dataset.mermaidState = 'rendering';
    let id = null;

    try {
      const mermaid = await loadMermaid();
      if (!el.isConnected) return;

      ensureTheme(mermaid, theme);
      id = 'mermaid-diagram-' + (++state.counter);
      const result = await mermaid.render(id, source);
      if (!el.isConnected) return;

      if (!CLICKABLE_RE.test(result.svg)) {
        writeCache(cacheKey, { id, svg: result.svg });
      }
      finishRender(el, result.svg, theme);
      if (typeof result.bindFunctions === 'function') {
        try {
          result.bindFunctions(el);
        } catch (err) {
          console.warn('[mermaid] bindFunctions 执行失败：', err);
        }
      }

      // 渲染期间用户切换了主题：此时 themeObserver 看到的还是 rendering 状态，
      // 不会补渲染，这里主动再排一次。
      if (el.isConnected && currentTheme() !== theme) {
        enqueue(() => renderElement(el));
      }
    } catch (err) {
      // mermaid.render 失败时可能留下临时节点，清掉以免污染页面或阻塞下一次渲染。
      if (id) {
        ['d' + id, id].forEach((tmpId) => {
          const tmp = document.getElementById(tmpId);
          if (tmp && !el.contains(tmp)) tmp.remove();
        });
      }
      if (el.isConnected) el.dataset.mermaidState = 'error';
      console.warn('[mermaid] 渲染失败，已保留源码：', err);
    }
  }

  function scan() {
    if (state.failed || !document.body) return;
    document.querySelectorAll(CONTAINER_SELECTOR).forEach((el) => {
      // queued / rendering / done / error 都已有状态，不重复处理。
      if (el.dataset.mermaidState) return;
      if (!sourceOf(el)) return;
      el.dataset.mermaidState = 'queued';
      enqueue(() => renderElement(el));
    });
  }

  function rerenderForTheme() {
    if (state.failed || !document.body) return;
    const theme = currentTheme();
    document.querySelectorAll(CONTAINER_SELECTOR).forEach((el) => {
      if (el.dataset.mermaidState !== 'done' || el.dataset.mermaidTheme === theme) return;
      enqueue(() => renderElement(el));
    });
  }

  function start() {
    scan();

    const containsMermaid = (node) => {
      if (!node || node.nodeType !== 1) return false;
      return node.matches('.post-html, .language-mermaid')
        || Boolean(node.querySelector('.post-html, .language-mermaid'));
    };

    // SPA 路由切换、文章 innerHTML 更新都会触发 childList 变化。只在新节点
    // 可能包含图表时同步扫描：MutationObserver 回调在绘制前执行，源码不会先闪出来。
    const domObserver = new MutationObserver((mutations) => {
      let needScan = false;
      for (const mutation of mutations) {
        if (mutation.type !== 'childList') continue;
        for (const node of mutation.addedNodes) {
          if (containsMermaid(node)) {
            needScan = true;
            break;
          }
        }
        if (needScan) break;
      }
      if (needScan) scan();
    });
    domObserver.observe(document.body, { childList: true, subtree: true });

    // Aurora 手动切换暗色/亮色时只改 body 的 class。
    const themeObserver = new MutationObserver(rerenderForTheme);
    themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
}());
