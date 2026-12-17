/**
 * 文章详情页：点击标题下的发布时间，在「发布时间」和「更新时间」之间切换。
 *
 * ── 为什么这样实现 ────────────────────────────────────────────────────
 * Aurora 的日期渲染写死在主题 bundle 里（只渲染 date，不渲染 updated），
 * 这里不改主题源码，而是在运行时增强文章详情页的日期节点：
 *   - 只在 /post/<slug> 详情页生效（排除 /post/search），不碰卡片/归档；
 *   - 更新时间从 /api/articles/<slug>.json 的 updated 字段取（hexo-plugin-aurora
 *     本来就把它透传进 API），按固定北京时间（UTC+8）格式化；
 *   - 固定北京时间：updated 写入时带 +08:00 偏移，前端统一 +8 小时再用 UTC 字段取值，
 *     不受浏览器所在时区影响，和 front matter 里看到的时间一致。
 *
 * ── 为什么需要 MutationObserver ──────────────────────────────────────
 * Aurora 是 Vue SPA：文章详情页通过路由切换渲染，页面加载时执行一次的脚本
 * 看不到后续路由生成的标题区域，所以监听 DOM 变化并在日期节点出现时挂载。
 */
(function () {
  'use strict';

  const MONTHS = {
    'zh-CN': ['一月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '十一月', '十二月'],
    'zh-TW': ['一月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '十一月', '十二月'],
    en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  };

  const LABELS = {
    'zh-CN': { updated: '更新于', title: '点击切换发布时间 / 更新时间' },
    'zh-TW': { updated: '更新於', title: '點擊切換發佈時間 / 更新時間' },
    en: { updated: 'Updated on', title: 'Click to switch between published and updated dates' }
  };

  // 文章详情页 .post-header 里的发布时间节点（作者名后面的 span.opacity-70）
  const DATE_SELECTOR = '.post-header .post-footer span.opacity-70';
  const BEIJING_OFFSET_MS = 8 * 3600 * 1000;

  // 相对本脚本地址解析站点根路径，部署在子路径下也能用。
  const scriptUrl = document.currentScript && document.currentScript.src;
  const rootUrl = scriptUrl ? new URL('../', scriptUrl) : new URL('/', location.href);

  const articleCache = new Map();
  const bound = new WeakMap();
  let scheduled = false;

  /** 当前路由对应的文章 slug；不是文章详情页返回 null */
  function routeSlug() {
    let pathname;
    let base;
    try {
      pathname = decodeURIComponent(location.pathname);
      base = decodeURIComponent(rootUrl.pathname);
    } catch (e) {
      return null;
    }
    if (!pathname.startsWith(base)) return null;
    const rest = pathname.slice(base.length).replace(/^\/+/, '');
    if (!rest.startsWith('post/')) return null;
    const slug = rest.slice(5).replace(/\/+$/, '');
    if (!slug || slug === 'search' || slug.includes('/')) return null;
    return slug;
  }

  function detectLang(publishedText) {
    if (publishedText.indexOf('發佈於') !== -1) return 'zh-TW';
    if (/shared on|published on/i.test(publishedText)) return 'en';
    return 'zh-CN';
  }

  /** ISO 时间 → 固定北京时间「月份 日, 年」，格式与主题一致 */
  function formatBeijing(iso, lang) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    const bj = new Date(d.getTime() + BEIJING_OFFSET_MS);
    return MONTHS[lang][bj.getUTCMonth()] + ' ' + bj.getUTCDate() + ', ' + bj.getUTCFullYear();
  }

  function fetchArticle(slug) {
    if (!articleCache.has(slug)) {
      const url = new URL('api/articles/' + encodeURIComponent(slug) + '.json', rootUrl).href;
      const request = fetch(url, { credentials: 'same-origin' })
        .then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.json();
        })
        .then(function (data) {
          return { date: data && data.date, updated: data && data.updated };
        })
        .catch(function (err) {
          articleCache.delete(slug);
          throw err;
        });
      articleCache.set(slug, request);
    }
    return articleCache.get(slug);
  }

  function unbind(el) {
    const rec = bound.get(el);
    if (!rec) return;
    el.removeEventListener('click', rec.onClick);
    el.removeEventListener('keydown', rec.onKeydown);
    el.classList.remove('hexo-updated-toggle');
    el.removeAttribute('role');
    el.removeAttribute('tabindex');
    el.removeAttribute('aria-pressed');
    el.removeAttribute('title');
    bound.delete(el);
  }

  function enhance(el, slug) {
    if (bound.has(el) && bound.get(el).slug === slug) return;
    if (bound.has(el)) unbind(el);

    const publishedText = el.textContent || '';
    const lang = detectLang(publishedText);
    const labels = LABELS[lang] || LABELS['zh-CN'];

    fetchArticle(slug).then(function (post) {
      if (!el.isConnected || routeSlug() !== slug) return;
      if (!post || !post.updated) return;
      const updatedDate = formatBeijing(post.updated, lang);
      if (!updatedDate) return;
      const updatedText = labels.updated + ' ' + updatedDate;

      let showingUpdated = false;
      function render() {
        el.textContent = showingUpdated ? updatedText : publishedText;
        el.setAttribute('aria-pressed', showingUpdated ? 'true' : 'false');
      }
      function toggle() {
        showingUpdated = !showingUpdated;
        render();
      }
      const onClick = function (e) {
        e.preventDefault();
        toggle();
      };
      const onKeydown = function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggle();
        }
      };

      el.classList.add('hexo-updated-toggle');
      el.setAttribute('role', 'button');
      el.setAttribute('tabindex', '0');
      el.setAttribute('aria-pressed', 'false');
      el.setAttribute('title', labels.title);
      el.addEventListener('click', onClick);
      el.addEventListener('keydown', onKeydown);
      bound.set(el, { slug: slug, onClick: onClick, onKeydown: onKeydown });
    }).catch(function () {
      // 接口失败或数据缺失时保持页面原样，不挂切换事件
    });
  }

  function scan() {
    const slug = routeSlug();
    if (!slug) return;
    const el = document.querySelector(DATE_SELECTOR);
    if (!el) return;
    if (bound.has(el) && bound.get(el).slug === slug) return;
    enhance(el, slug);
  }

  function scheduleScan() {
    if (scheduled) return;
    scheduled = true;
    const run = function () {
      scheduled = false;
      scan();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else setTimeout(run, 0);
  }

  function start() {
    new MutationObserver(scheduleScan).observe(document.documentElement, {
      childList: true,
      subtree: true
    });
    window.addEventListener('popstate', scheduleScan);
    scheduleScan();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
