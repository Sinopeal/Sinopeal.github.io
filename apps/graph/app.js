/**
 * 知识图谱前端
 *
 * 数据：/api/graph.json（scripts/graph.js 在 Hexo 构建期生成）
 * 渲染：Cytoscape.js 负责节点/边、命中检测和缩放平移；
 *       d3-force 负责逐帧的力模拟，依赖在 vendor/ 下按 index.html 的顺序加载。
 * 页面：source/graph/index.md 通过 iframe 嵌入 /apps/graph/，所以这里不依赖
 * Aurora 的 Vue 运行时，也不需要 fork 主题。
 */
(() => {
  'use strict';

  const GRAPH_URL = '/api/graph.json';
  const SITE_URL = '/api/site.json';
  const DEFAULT_CATEGORY = '未分类';

  // 滚轮缩放：保留 Cytoscape 默认的总缩放速度，但把每个 wheel 事件累积成
  // 目标倍率，交给 rAF 逐帧插值，避免触控板的高频小步事件造成一顿一顿的观感。
  const ZOOM_EASE_MS = 70;
  const ZOOM_WHEEL_SPEED = 0.0022;
  const ZOOM_WHEEL_MAX_DELTA = 160;

  const PALETTES = {
    dark: ['#5b9fae', '#9d7d8a', '#7c8cae', '#9a8fae', '#809fae', '#7b9d99', '#8fada8', '#a99b83'],
    light: ['#4a7b87', '#855e6c', '#5b6b8e', '#786b8e', '#5d7b87', '#5b7a75', '#6b8883', '#85775f']
  };

  const dom = {
    cy: document.getElementById('cy'),
    brandMark: document.getElementById('brand-mark'),
    stats: document.getElementById('stats'),
    search: document.getElementById('search'),
    searchResults: document.getElementById('search-results'),
    toggleTags: document.getElementById('toggle-tags'),
    toggleList: document.getElementById('toggle-list'),
    listPanel: document.getElementById('list-panel'),
    listContent: document.getElementById('list-content'),
    listClose: document.getElementById('list-close'),
    relayout: document.getElementById('relayout'),
    legendCategories: document.getElementById('legend-categories'),
    hint: document.getElementById('hint'),
    tooltip: document.getElementById('tooltip'),
    zoomIn: document.getElementById('zoom-in'),
    zoomOut: document.getElementById('zoom-out'),
    fit: document.getElementById('fit'),
    fullscreen: document.getElementById('fullscreen'),
    loading: document.getElementById('loading'),
    error: document.getElementById('error'),
    errorText: document.getElementById('error-text'),
    retry: document.getElementById('retry'),
    empty: document.getElementById('empty')
  };

  const state = {
    graph: null,
    site: null,
    cy: null,
    showTags: true,
    focusPost: null,
    focusTag: null,
    focusCategory: null,
    searchQuery: '',
    searchActive: -1,
    searchItems: [],
    hoverId: null,
    simulation: null,
    simNodes: [],
    simLinks: [],
    simNodeMap: new Map(),
    draggingNodeId: null,
    lastDragAt: 0,
    userNavigated: false,
    zoomFrame: 0,
    zoomTarget: null,
    zoomAnchor: null,
    zoomLastTime: 0,
    theme: 'dark',
    accents: { c1: '#c2fffe', c2: '#cdffe9', c3: '#8cd6f4' },
    categoryColors: new Map(),
    labels: new Map(),
    reduceMotion: false,
    themeWatched: false
  };

  const dateFormatter = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });

  function make(tagName, className, text) {
    const element = document.createElement(tagName);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = String(text);
    return element;
  }

  function clear(element) {
    while (element.firstChild) element.removeChild(element.firstChild);
  }

  function debounce(fn, wait) {
    let timer = -1;
    return (...args) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => fn(...args), wait);
    };
  }

  function reduceMotion() {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function categoryColor(category) {
    return (
      state.categoryColors.get(category || DEFAULT_CATEGORY) ||
      PALETTES[state.theme][0]
    );
  }

  function buildCategoryColors(nodes) {
    const categories = Array.from(
      new Set(
        nodes
          .filter((node) => node.type === 'post')
          .map((node) => node.category || DEFAULT_CATEGORY)
      )
    ).sort((a, b) => a.localeCompare(b, 'zh-CN'));

    const palette = PALETTES[state.theme] || PALETTES.dark;
    state.categoryColors = new Map(
      categories.map((category, index) => [category, palette[index % palette.length]])
    );
  }

  function formatDate(value) {
    if (!value) return '';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : dateFormatter.format(date);
  }

  function formatLinkPreview(ids) {
    const names = ids.slice(0, 2).map((id) => state.labels.get(id) || id);
    return names.length ? `：${names.join('、')}${ids.length > 2 ? '…' : ''}` : '';
  }

  function detectTheme() {
    try {
      const body = window.parent.document.body;
      if (body.classList.contains('theme-light')) return 'light';
      if (body.classList.contains('theme-dark')) return 'dark';

      const cookie = document.cookie.match(/(?:^|;\s*)theme=([^;]+)/);
      if (cookie) return /light/i.test(cookie[1]) ? 'light' : 'dark';
    } catch (error) {
      // 跨域或父页面不可读时走系统偏好
    }

    return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches
      ? 'light'
      : 'dark';
  }

  function applyAccents() {
    const gradient = state.site?.theme_config?.theme?.gradient || {};
    state.accents = {
      c1: gradient.color_1 || '#c2fffe',
      c2: gradient.color_2 || '#cdffe9',
      c3: gradient.color_3 || '#8cd6f4'
    };

    const style = document.documentElement.style;
    style.setProperty('--accent-1', state.accents.c1);
    style.setProperty('--accent-2', state.accents.c2);
    style.setProperty('--accent-3', state.accents.c3);
  }

  function applySiteBranding() {
    const siteConfig = state.site?.theme_config?.site || {};
    const avatar = siteConfig.avatar || siteConfig.logo;
    if (!avatar) return;

    dom.brandMark.classList.add('has-avatar');
    dom.brandMark.style.backgroundImage = `url(${JSON.stringify(avatar)})`;
  }

  function accentColor() {
    return state.theme === 'light' ? '#3f7582' : '#5b9fae';
  }

  function currentTheme() {
    return state.theme === 'light' ? 'light' : 'dark';
  }

  function applyTheme(theme) {
    const next = theme === 'light' ? 'light' : 'dark';
    const changed = next !== state.theme;

    state.theme = next;
    document.documentElement.dataset.theme = next;
    applyAccents();

    if (!changed) return;

    if (state.graph) {
      buildCategoryColors(state.graph.nodes);
      buildList(state.graph);
      buildLegend(state.graph);
    }

    if (state.cy) {
      state.cy.nodes('[type = "post"]').forEach((node) => {
        node.data('color', categoryColor(node.data('category')));
      });
      state.cy.style(getCyStyle());
    }
  }

  function getCyStyle() {
    const dark = currentTheme() === 'dark';
    const accent = accentColor();
    const text = dark ? '#d7d7d7' : '#333333';
    const outline = dark ? '#1a1a1a' : '#f1f3f9';
    const linkColor = dark ? 'rgba(127, 166, 181, 0.45)' : 'rgba(78, 117, 131, 0.5)';
    const tagEdgeColor = dark ? 'rgba(133, 147, 181, 0.2)' : 'rgba(86, 103, 138, 0.16)';
    const tagBackground = dark ? 'rgba(133, 147, 181, 0.1)' : 'rgba(86, 103, 138, 0.07)';
    const tagBorder = dark ? 'rgba(133, 147, 181, 0.36)' : 'rgba(86, 103, 138, 0.28)';
    const tagText = dark ? '#8593b5' : '#56678a';
    const nodeBorder = dark ? 'rgba(255, 255, 255, 0.1)' : 'rgba(0, 0, 0, 0.08)';
    // 几百个节点时关掉全量阴影，避免 canvas 每帧重绘拖慢交互。
    const manyNodes = Boolean(state.graph && state.graph.nodes.length > 250);

    return [
      {
        selector: 'node',
        style: {
          width: 'data(size)',
          height: 'data(size)',
          'background-color': 'data(color)',
          'background-opacity': 0.92,
          'border-width': 1.5,
          'border-color': nodeBorder,
          label: 'data(label)',
          color: text,
          'font-family': 'Rubik, "PingFang SC", "Microsoft YaHei", sans-serif',
          'font-size': 11,
          'font-weight': 500,
          'text-valign': 'bottom',
          'text-halign': 'center',
          'text-margin-y': 7,
          'text-outline-width': 3,
          'text-outline-color': outline,
          'text-wrap': 'ellipsis',
          'text-max-width': 132,
          'min-zoomed-font-size': 7,
          'overlay-opacity': 0
        }
      },
      {
        selector: 'node[type = "post"]',
        style: {
          shape: 'ellipse',
          'shadow-blur': manyNodes ? 0 : 14,
          'shadow-color': 'data(color)',
          'shadow-opacity': manyNodes ? 0 : (dark ? 0.22 : 0.12),
          'shadow-offset-x': 0,
          'shadow-offset-y': 0
        }
      },
      {
        selector: 'node[type = "tag"]',
        style: {
          shape: 'round-diamond',
          'background-color': tagBackground,
          'background-opacity': 1,
          'border-width': 1.2,
          'border-color': tagBorder,
          color: tagText,
          'font-size': 9,
          'font-weight': 400,
          'text-margin-y': 5,
          'text-outline-width': 2,
          'shadow-opacity': 0
        }
      },
      {
        selector: 'edge',
        style: {
          width: 1.2,
          'line-color': linkColor,
          'curve-style': 'bezier',
          opacity: 0.9
        }
      },
      {
        selector: 'edge[type = "tag"]',
        style: {
          'line-color': tagEdgeColor,
          'line-style': 'dashed',
          width: 1,
          opacity: 0.8
        }
      },
      {
        selector: 'edge[type = "link"]',
        style: {
          width: 1.6,
          'line-color': linkColor
        }
      },
      {
        selector: 'node.dim',
        style: {
          opacity: 0.14
        }
      },
      {
        selector: 'edge.dim',
        style: {
          opacity: 0.06
        }
      },
      {
        selector: 'node.fade',
        style: {
          opacity: 'data(fadeOpacity)'
        }
      },
      {
        selector: 'edge.fade',
        style: {
          opacity: 'data(fadeOpacity)'
        }
      },
      {
        selector: 'node.hovered',
        style: {
          'border-width': 2.5,
          'border-color': accent,
          'shadow-blur': 22,
          'shadow-opacity': dark ? 0.38 : 0.22
        }
      },
      {
        selector: 'edge.hovered',
        style: {
          'line-color': accent,
          width: 2.4,
          opacity: 1
        }
      },
      {
        selector: 'node.focused',
        style: {
          'border-width': 2.5,
          'border-color': accent
        }
      },
      {
        selector: 'node.search-hit',
        style: {
          'border-width': 2.5,
          'border-color': accent,
          'shadow-blur': 20,
          'shadow-opacity': dark ? 0.32 : 0.2
        }
      }
    ];
  }

  function nodeSize(degree, type) {
    const value = Number(degree) || 0;

    if (type === 'tag') {
      return Math.max(15, Math.min(28, 15 + Math.sqrt(value) * 3));
    }

    return Math.max(26, Math.min(64, 26 + Math.sqrt(value) * 10));
  }

  function buildElements(graph, showTags) {
    const elements = [];
    const included = new Set();

    for (const node of graph.nodes) {
      if (node.type === 'tag' && !showTags) continue;

      included.add(node.id);

      if (node.type === 'post') {
        elements.push({
          data: {
            id: node.id,
            label: node.label,
            type: 'post',
            url: node.url,
            category: node.category || DEFAULT_CATEGORY,
            categories: node.categories || [],
            tags: node.tags || [],
            date: node.date,
            degree: node.degree || 0,
            outlinkIds: node.outlinks || [],
            backlinkIds: node.backlinks || [],
            cover: node.cover || null,
            color: categoryColor(node.category || DEFAULT_CATEGORY),
            size: nodeSize(node.degree, 'post')
          }
        });
      } else {
        elements.push({
          data: {
            id: node.id,
            label: node.label,
            type: 'tag',
            tagName: node.tagName || String(node.label).replace(/^#/, ''),
            degree: node.degree || 0,
            size: nodeSize(node.degree, 'tag')
          }
        });
      }
    }

    for (const link of graph.links) {
      if (!included.has(link.source) || !included.has(link.target)) continue;

      elements.push({
        data: {
          id: link.id || `e:${link.source}:${link.target}`,
          source: link.source,
          target: link.target,
          type: link.type
        }
      });
    }

    return elements;
  }

  function stopSimulation() {
    if (state.simulation) {
      state.simulation.on('tick', null).on('end', null);
      state.simulation.stop();
      state.simulation = null;
    }

    state.simNodes = [];
    state.simLinks = [];
    state.simNodeMap.clear();
    state.draggingNodeId = null;
  }

  /**
   * 用 d3-force 逐帧推进，而不是一次性布局动画：
   * - 节点位置每帧更新，运动是连续的，接近 Obsidian 的手感；
   * - 节点可拖动，但拖动会固定该节点并持续加热模拟，邻居会被牵引；
   * - 松开后节点受按 degree 缩放的中心引力牵引，停在新平衡点，
   *   不会精确回到拖动前的位置；连接越多，引力越大、越靠中心；
   * - 超过 200 个节点时把渲染降到约 30fps，避免 canvas 重绘占满主线程。
   */
  function fitGraph(cy, animate) {
    if (!cy || state.userNavigated) return;

    stopSmoothZoom();

    if (animate && !state.reduceMotion) {
      cy.animate({
        fit: { eles: cy.elements(), padding: 56 },
        duration: 350
      });
    } else {
      cy.fit(cy.elements(), 56);
    }
  }

  function startSimulation(cy, initialPositions) {
    stopSimulation();
    if (!cy || cy.nodes().length === 0) return;

    const width = Math.max(cy.width(), 320);
    const height = Math.max(cy.height(), 240);
    const centerX = width / 2;
    const centerY = height / 2;
    const radius = Math.min(width, height) * 0.3;
    const count = cy.nodes().length;

    const nodes = cy.nodes().map((cyNode, index) => {
      const angle = (index / count) * Math.PI * 2;
      const distance = cyNode.data('type') === 'post' ? radius : radius * 0.58;
      const previous = initialPositions && initialPositions.get(cyNode.id());

      return {
        id: cyNode.id(),
        type: cyNode.data('type'),
        degree: Number(cyNode.data('degree')) || 0,
        size: Number(cyNode.data('size')) || 24,
        x: previous ? previous.x : centerX + Math.cos(angle) * distance,
        y: previous ? previous.y : centerY + Math.sin(angle) * distance,
        vx: 0,
        vy: 0,
        cyNode
      };
    });

    /*
     * 中心引力按 degree 缩放：
     * - 连接越多，越靠近画面中心，且在拖动后回拉越明显；
     * - 连接越少，引力越弱，拖到哪里更容易停在哪里；
     * - 不再把节点锚定在“原坐标”，所以松手后是回到新的力平衡点，
     *   而不是精确回到拖动前的位置（和 Obsidian 的手感一致）。
     */
    const maxDegree = Math.max(1, ...nodes.map((node) => Number(node.degree) || 0));
    for (const node of nodes) {
      const normalized = Math.min(1, (Number(node.degree) || 0) / maxDegree);
      node.gravity = 0.05 + normalized * 0.1;
    }

    const links = cy.edges().map((edge) => ({
      source: edge.source().id(),
      target: edge.target().id(),
      type: edge.data('type')
    }));

    // 先落位，避免第一帧从 (0,0) 弹出来
    cy.batch(() => {
      for (const node of nodes) {
        node.cyNode.position({ x: node.x, y: node.y });
      }
    });

    const simulation = d3
      .forceSimulation(nodes)
      .force(
        'link',
        d3
          .forceLink(links)
          .id((node) => node.id)
          .distance((link) => (link.type === 'link' ? 150 : 105))
          .strength((link) => (link.type === 'link' ? 0.55 : 0.32))
      )
      .force(
        'charge',
        d3
          .forceManyBody()
          .strength((node) => (node.type === 'post' ? -340 : -150))
          .distanceMax(Math.max(width, height) * 1.4)
      )
      .force(
        'gravityX',
        d3.forceX(centerX).strength((node) => node.gravity)
      )
      .force(
        'gravityY',
        d3.forceY(centerY).strength((node) => node.gravity)
      )
      .force(
        'collide',
        d3
          .forceCollide()
          .radius((node) => node.size / 2 + (node.type === 'post' ? 14 : 8))
          .iterations(2)
      )
      .alphaDecay(0.028)
      .velocityDecay(0.34);

    state.simulation = simulation;
    state.simNodes = nodes;
    state.simLinks = links;
    state.simNodeMap = new Map(nodes.map((node) => [node.id, node]));
    state.draggingNodeId = null;

    let lastRender = 0;
    const minFrame = count > 200 ? 32 : 16;

    const draw = () => {
      cy.batch(() => {
        for (const node of nodes) {
          // 拖动中的节点由 Cytoscape 自己控制位置，避免和指针打架
          if (node.id === state.draggingNodeId) continue;
          node.cyNode.position({ x: node.x, y: node.y });
        }
      });
    };

    simulation.on('tick', () => {
      const now = performance.now();
      if (now - lastRender < minFrame) return;
      lastRender = now;
      draw();
    });

    simulation.on('end', () => {
      if (state.cy !== cy) return;
      draw();

      if (state.focusPost) {
        focusPostView();
      } else {
        fitGraph(cy, true);
      }
    });

    if (state.reduceMotion) {
      simulation.stop();
      for (let i = 0; i < 220; i += 1) simulation.tick();
      draw();

      if (state.focusPost) {
        focusPostView();
      } else {
        fitGraph(cy, false);
      }
    }
  }

  function restartSimulation() {
    if (!state.cy) return;

    if (!state.simulation) {
      startSimulation(state.cy);
      return;
    }

    state.userNavigated = false;
    state.draggingNodeId = null;
    state.simulation.alphaTarget(0);

    updateSimulationCenter(state.cy);

    for (const node of state.simNodes) {
      node.fx = null;
      node.fy = null;
      node.vx += (Math.random() - 0.5) * 10;
      node.vy += (Math.random() - 0.5) * 10;
    }

    if (state.reduceMotion) {
      state.simulation.stop();
      state.simulation.alpha(1);

      for (let i = 0; i < 220; i += 1) state.simulation.tick();

      state.cy.batch(() => {
        for (const node of state.simNodes) {
          node.cyNode.position({ x: node.x, y: node.y });
        }
      });

      if (state.focusPost) {
        focusPostView();
      } else {
        fitGraph(state.cy, false);
      }
      return;
    }

    state.simulation.alpha(1).restart();
  }

  function updateSimulationCenter(cy) {
    if (!state.simulation) return;

    const gravityX = state.simulation.force('gravityX');
    const gravityY = state.simulation.force('gravityY');

    if (gravityX && typeof gravityX.x === 'function') {
      gravityX.x(cy.width() / 2);
    }
    if (gravityY && typeof gravityY.y === 'function') {
      gravityY.y(cy.height() / 2);
    }

    if (!state.reduceMotion) {
      state.simulation.alpha(0.15).restart();
    }
  }

  function rebuild() {
    if (!state.graph) return;

    stopSmoothZoom();
    stopSimulation();

    const previousPositions = new Map();
    if (state.cy) {
      state.cy.nodes().forEach((node) => {
        previousPositions.set(node.id(), node.position());
      });
      state.cy.destroy();
      state.cy = null;
    }

    state.hoverId = null;
    state.userNavigated = false;
    state.lastDragAt = 0;
    state.draggingNodeId = null;
    dom.cy.style.cursor = 'grab';
    hideTooltip();

    const elements = buildElements(state.graph, state.showTags);
    const cy = cytoscape({
      container: dom.cy,
      elements,
      style: getCyStyle(),
      minZoom: 0.2,
      maxZoom: 3,
      boxSelectionEnabled: false,
      selectionType: 'single',
      autoungrabify: false,
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2)
    });

    state.cy = cy;
    bindCyEvents(cy);
    updateStats();
    updateHint();

    if (!elements.length) {
      showEmpty(true);
      hideLoading();
      return;
    }

    showEmpty(false);

    cy.ready(() => {
      hideLoading();
      startSimulation(cy, previousPositions);
      applyPersistentDimming();
    });
  }

  function focusPostView() {
    if (!state.focusPost || !state.cy) return;

    const node = state.cy.getElementById(state.focusPost);
    if (!node.nonempty()) return;

    stopSmoothZoom();

    state.cy.animate({
      center: { eles: node },
      zoom: Math.max(1.05, state.cy.zoom()),
      duration: state.reduceMotion ? 0 : 450
    });
  }

  function bindCyEvents(cy) {
    cy.on('mouseover', 'node', (event) => {
      const node = event.target;
      dom.cy.style.cursor = 'pointer';
      state.hoverId = node.id();
      applyHoverDim(node);
      showTooltip(node, event);
    });

    cy.on('mousemove', 'node', (event) => {
      positionTooltip(event);
    });

    cy.on('mouseout', 'node', () => {
      dom.cy.style.cursor = 'grab';
      state.hoverId = null;
      clearHover();
      applyPersistentDimming();
      hideTooltip();
    });

    cy.on('mouseover', 'edge', (event) => {
      event.target.addClass('hovered');
    });

    cy.on('mouseout', 'edge', (event) => {
      event.target.removeClass('hovered');
    });

    cy.on('grab', 'node', () => {
      dom.cy.style.cursor = 'grabbing';
      hideTooltip();
    });

    cy.on('drag', 'node', (event) => {
      const node = event.target;
      const simNode = state.simNodeMap.get(node.id());
      if (!simNode || !state.simulation) return;
      if (state.draggingNodeId && node.id() !== state.draggingNodeId) return;

      if (!state.draggingNodeId) {
        // 第一次真正移动时才固定节点并加热模拟；单纯点击不会触发这里
        state.draggingNodeId = node.id();
        state.userNavigated = true;
        state.simulation.alphaTarget(0.25).restart();
      }

      const position = node.position();
      simNode.fx = position.x;
      simNode.fy = position.y;
      simNode.x = position.x;
      simNode.y = position.y;
      state.lastDragAt = performance.now();
    });

    cy.on('free', 'node', () => {
      dom.cy.style.cursor = 'pointer';

      if (!state.draggingNodeId) return;

      const simNode = state.simNodeMap.get(state.draggingNodeId);
      if (simNode) {
        simNode.fx = null;
        simNode.fy = null;
      }

      state.draggingNodeId = null;
      state.lastDragAt = performance.now();

      if (state.simulation) {
        state.simulation.alphaTarget(0);
        state.simulation.alpha(0.45).restart();
      }
    });

    cy.on('tap', 'node', (event) => {
      // 拖动结束时 Cytoscape 仍可能补一个 tap，避免误跳文章
      if (state.lastDragAt && performance.now() - state.lastDragAt < 120) return;

      const node = event.target;
      if (node.data('type') === 'post') {
        openPost(node.data('url'));
      } else {
        toggleTagFocus(node.id());
      }
    });

    cy.on('tap', (event) => {
      if (event.target !== cy) return;
      clearFocus();
      clearSearch();
    });

    cy.on('pan zoom', (event) => {
      if (event.originalEvent) {
        state.userNavigated = true;
        // 用户在缩放缓动期间拖动画布时，立即交出控制权，避免两套视口
        // 更新互相打架。
        stopSmoothZoom();
      }
      hideTooltip();
    });
  }

  /**
   * 悬停/拖拽时按“跳数”分层：
   * - 0 跳是被拖拽的节点，1 跳是直接相连的节点和边，保持全亮；
   * - 2 跳及以上逐渐变暗，越远越接近 dim 的亮度，
   *   这样递归连出去的标签/文章仍然可见，但不会和直接邻居抢注意力。
   */
  const FADE_NODE_DECAY = 0.55;
  const FADE_EDGE_DECAY = 0.5;
  const FADE_NODE_FLOOR = 0.14;
  const FADE_EDGE_FLOOR = 0.06;

  function fadeOpacity(distance, type) {
    const decay = type === 'edge' ? FADE_EDGE_DECAY : FADE_NODE_DECAY;
    const floor = type === 'edge' ? FADE_EDGE_FLOOR : FADE_NODE_FLOOR;
    return floor + (1 - floor) * Math.pow(decay, distance - 1);
  }

  function applyHoverDim(node) {
    const cy = state.cy;
    if (!cy) return;

    cy.elements().removeClass('hovered dim fade');

    // 从被拖拽/悬停的节点出发做一次无向 BFS，记录每个节点的跳数
    const distances = new Map([[node.id(), 0]]);
    const queue = [node];

    for (let i = 0; i < queue.length; i += 1) {
      const current = queue[i];
      const distance = distances.get(current.id()) + 1;

      current.neighborhood().nodes().forEach((neighbor) => {
        if (distances.has(neighbor.id())) return;
        distances.set(neighbor.id(), distance);
        queue.push(neighbor);
      });
    }

    cy.batch(() => {
      cy.nodes().forEach((element) => {
        const distance = distances.get(element.id());

        if (distance === undefined) {
          element.addClass('dim');
        } else if (distance >= 2) {
          element.addClass('fade').data('fadeOpacity', fadeOpacity(distance, 'node'));
        }
      });

      cy.edges().forEach((edge) => {
        const sourceDistance = distances.get(edge.source().id());
        const targetDistance = distances.get(edge.target().id());

        if (sourceDistance === undefined || targetDistance === undefined) {
          edge.addClass('dim');
          return;
        }

        // 边的层级取两端中较远的一端：只连到直接邻居的边保持全亮，
        // 继续往外延伸的边才进入次高亮。
        const distance = Math.max(sourceDistance, targetDistance);
        if (distance >= 2) {
          edge.addClass('fade').data('fadeOpacity', fadeOpacity(distance, 'edge'));
        }
      });
    });

    node.addClass('hovered');
    node.connectedEdges().addClass('hovered');
  }

  function clearHover() {
    if (!state.cy) return;
    state.cy.elements().removeClass('dim hovered fade');
  }

  /**
   * 点击标签/图例或搜索时，鼠标可能还停在节点上。先把 hover 状态清掉，
   * 否则 applyPersistentDimming 会因为 hoverId 存在而直接返回，聚焦不会生效。
   */
  function stopHovering() {
    state.hoverId = null;
    clearHover();
    hideTooltip();
  }

  function matchesSearch(node, query) {
    const haystack = [
      node.data('label'),
      node.data('category'),
      ...(node.data('tags') || [])
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();

    return haystack.includes(String(query).toLowerCase());
  }

  function applyPersistentDimming() {
    const cy = state.cy;
    if (!cy) return;

    if (state.hoverId) return;

    cy.elements().removeClass('dim focused search-hit fade');

    const visible = new Set();

    if (state.focusPost) {
      const node = cy.getElementById(state.focusPost);
      if (!node.nonempty()) {
        state.focusPost = null;
      } else {
        visible.add(node.id());
        node.neighborhood().nodes().forEach((neighbor) => visible.add(neighbor.id()));
      }
    } else if (state.focusTag) {
      const node = cy.getElementById(state.focusTag);
      if (!node.nonempty()) {
        state.focusTag = null;
      } else {
        visible.add(node.id());
        node.neighborhood().nodes().forEach((neighbor) => visible.add(neighbor.id()));
      }
    } else if (state.focusCategory) {
      cy.nodes('[type = "post"]').forEach((node) => {
        if (node.data('category') !== state.focusCategory) return;
        visible.add(node.id());
        node.neighborhood().nodes().forEach((neighbor) => visible.add(neighbor.id()));
      });
    } else if (state.searchQuery) {
      cy.nodes().forEach((node) => {
        if (matchesSearch(node, state.searchQuery)) visible.add(node.id());
      });

      const matches = new Set(visible);
      matches.forEach((id) => {
        const node = cy.getElementById(id);
        node.neighborhood().nodes().forEach((neighbor) => visible.add(neighbor.id()));
      });
    } else {
      return;
    }

    if (visible.size === 0) {
      cy.elements().addClass('dim');
      return;
    }

    cy.nodes().forEach((node) => {
      if (visible.has(node.id())) {
        node.addClass('focused');
      } else {
        node.addClass('dim');
      }
    });

    cy.edges().forEach((edge) => {
      const sourceVisible = visible.has(edge.source().id());
      const targetVisible = visible.has(edge.target().id());
      if (!sourceVisible || !targetVisible) edge.addClass('dim');
    });

    if (state.searchQuery) {
      cy.nodes().forEach((node) => {
        if (matchesSearch(node, state.searchQuery)) node.addClass('search-hit');
      });
    }
  }

  function showTooltip(node, event) {
    clear(dom.tooltip);

    dom.tooltip.appendChild(make('div', 'tt-title', node.data('label')));

    if (node.data('type') === 'post') {
      const meta = [node.data('category'), formatDate(node.data('date'))]
        .filter(Boolean)
        .join(' · ');
      if (meta) dom.tooltip.appendChild(make('div', 'tt-meta', meta));

      const tags = node.data('tags') || [];
      if (tags.length) {
        const tagWrap = make('div', 'tt-tags');
        tags.slice(0, 8).forEach((tag) => {
          tagWrap.appendChild(make('span', 'tt-tag', `#${tag}`));
        });
        dom.tooltip.appendChild(tagWrap);
      }

      const outlinks = node.data('outlinkIds') || [];
      const backlinks = node.data('backlinkIds') || [];
      const parts = [];

      if (backlinks.length) parts.push(`反链 ${backlinks.length}${formatLinkPreview(backlinks)}`);
      if (outlinks.length) parts.push(`出链 ${outlinks.length}${formatLinkPreview(outlinks)}`);

      if (parts.length) dom.tooltip.appendChild(make('div', 'tt-links', parts.join(' · ')));
    } else {
      const postCount = node
        .neighborhood()
        .nodes()
        .filter((neighbor) => neighbor.data('type') === 'post').length;

      dom.tooltip.appendChild(make('div', 'tt-meta', `${postCount} 篇文章使用这个标签`));
      dom.tooltip.appendChild(make('div', 'tt-links', '点击标签聚焦相关文章'));
    }

    dom.tooltip.hidden = false;
    positionTooltip(event);
  }

  function positionTooltip(event) {
    if (dom.tooltip.hidden) return;

    const position = event.renderedPosition || { x: 0, y: 0 };
    const rect = dom.tooltip.getBoundingClientRect();

    let x = position.x + 18;
    let y = position.y + 18;

    if (x + rect.width > window.innerWidth - 8) {
      x = position.x - rect.width - 18;
    }
    if (y + rect.height > window.innerHeight - 8) {
      y = position.y - rect.height - 18;
    }

    dom.tooltip.style.left = `${Math.max(8, x)}px`;
    dom.tooltip.style.top = `${Math.max(8, y)}px`;
  }

  function hideTooltip() {
    dom.tooltip.hidden = true;
  }

  function openPost(url) {
    if (!url) return;
    hideTooltip();

    try {
      (window.top || window).location.assign(url);
    } catch (error) {
      window.location.assign(url);
    }
  }

  function toggleTagFocus(tagId) {
    state.focusTag = state.focusTag === tagId ? null : tagId;
    state.focusPost = null;
    state.focusCategory = null;

    state.searchQuery = '';
    state.searchItems = [];
    state.searchActive = -1;
    dom.search.value = '';
    hideSearchResults();

    stopHovering();
    applyPersistentDimming();
    updateLegendState();
    updateHint();
  }

  function toggleCategoryFocus(category) {
    state.focusCategory = state.focusCategory === category ? null : category;
    state.focusPost = null;
    state.focusTag = null;

    state.searchQuery = '';
    state.searchItems = [];
    state.searchActive = -1;
    dom.search.value = '';
    hideSearchResults();

    stopHovering();
    applyPersistentDimming();
    updateLegendState();
    updateHint();
  }

  function clearFocus() {
    state.focusPost = null;
    state.focusTag = null;
    state.focusCategory = null;

    stopHovering();
    applyPersistentDimming();
    updateLegendState();
    updateHint();
  }

  function clearSearch() {
    state.searchQuery = '';
    state.searchItems = [];
    state.searchActive = -1;
    dom.search.value = '';
    hideSearchResults();

    stopHovering();
    applyPersistentDimming();
    updateHint();
  }

  function hideSearchResults() {
    dom.searchResults.hidden = true;
  }

  function updateSearchActive() {
    const items = dom.searchResults.querySelectorAll('.search-item');
    items.forEach((item, index) => {
      item.classList.toggle('is-active', index === state.searchActive);
    });

    const active = items[state.searchActive];
    if (active) active.scrollIntoView({ block: 'nearest' });
  }

  function makeSearchItem(node) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'search-item';

    item.appendChild(make('span', 'search-item-title', node.data('label')));

    if (node.data('type') === 'post') {
      const tags = (node.data('tags') || []).slice(0, 3).map((tag) => `#${tag}`).join(' ');
      const meta = [node.data('category'), tags].filter(Boolean).join(' · ');
      item.appendChild(make('span', 'search-item-meta', meta));
    } else {
      const count = node
        .neighborhood()
        .nodes()
        .filter((neighbor) => neighbor.data('type') === 'post').length;
      item.appendChild(make('span', 'search-item-meta', `${count} 篇文章`));
    }

    item.addEventListener('click', () => {
      if (node.data('type') === 'post') {
        openPost(node.data('url'));
      } else {
        toggleTagFocus(node.id());
      }
    });

    return item;
  }

  function runSearch(rawQuery, updateInput) {
    const query = String(rawQuery || '').trim();
    state.searchQuery = query;

    if (updateInput !== false) dom.search.value = query;

    state.focusPost = null;
    state.focusTag = null;
    state.focusCategory = null;
    updateLegendState();

    if (!state.cy) return;

    stopHovering();

    if (!query) {
      state.searchItems = [];
      state.searchActive = -1;
      hideSearchResults();
      applyPersistentDimming();
      updateHint();
      return;
    }

    const posts = [];
    const tags = [];

    state.cy.nodes().forEach((node) => {
      if (!matchesSearch(node, query)) return;
      if (node.data('type') === 'post') posts.push(node);
      else tags.push(node);
    });

    state.searchItems = [];

    const fragment = document.createDocumentFragment();

    if (posts.length) {
      fragment.appendChild(make('div', 'search-group', '文章'));
      posts.slice(0, 8).forEach((node) => {
        fragment.appendChild(makeSearchItem(node));
        state.searchItems.push({ node, type: 'post' });
      });
    }

    if (tags.length) {
      fragment.appendChild(make('div', 'search-group', '标签'));
      tags.slice(0, 6).forEach((node) => {
        fragment.appendChild(makeSearchItem(node));
        state.searchItems.push({ node, type: 'tag' });
      });
    }

    if (!state.searchItems.length) {
      fragment.appendChild(make('div', 'search-empty', '没有匹配的节点'));
    }

    clear(dom.searchResults);
    dom.searchResults.appendChild(fragment);
    dom.searchResults.hidden = false;

    state.searchActive = state.searchItems.length ? 0 : -1;
    updateSearchActive();
    applyPersistentDimming();
    updateHint();
  }

  function handleSearchKeydown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      clearSearch();
      dom.search.blur();
      return;
    }

    if (!state.searchItems.length) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      state.searchActive = (state.searchActive + 1) % state.searchItems.length;
      updateSearchActive();
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      state.searchActive =
        (state.searchActive - 1 + state.searchItems.length) % state.searchItems.length;
      updateSearchActive();
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();

      // input 事件是 debounce 的；回车可能早于它触发，先同步刷新一次结果。
      const query = dom.search.value.trim();
      if (query !== state.searchQuery) runSearch(query);

      const item = state.searchItems[state.searchActive] || state.searchItems[0];
      if (!item) return;

      if (item.type === 'post') {
        openPost(item.node.data('url'));
      } else {
        toggleTagFocus(item.node.id());
      }
    }
  }

  function buildLegend(graph) {
    clear(dom.legendCategories);

    const categories = new Map();

    for (const node of graph.nodes) {
      if (node.type !== 'post') continue;
      const category = node.category || DEFAULT_CATEGORY;
      categories.set(category, (categories.get(category) || 0) + 1);
    }

    if (!categories.size) {
      dom.legendCategories.appendChild(make('div', 'search-empty', '暂无分类'));
      return;
    }

    Array.from(categories.entries())
      .sort((a, b) => a[0].localeCompare(b[0], 'zh-CN'))
      .forEach(([category, count]) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'legend-item';
        button.dataset.category = category;
        button.setAttribute('aria-pressed', 'false');

        const dot = make('i', 'category-dot');
        dot.style.color = categoryColor(category);
        dot.style.background = categoryColor(category);

        button.appendChild(dot);
        button.appendChild(make('span', 'legend-name', category));
        button.appendChild(make('span', 'legend-count', String(count)));
        button.addEventListener('click', () => toggleCategoryFocus(category));

        dom.legendCategories.appendChild(button);
      });

    updateLegendState();
  }

  function updateLegendState() {
    dom.legendCategories.querySelectorAll('.legend-item').forEach((button) => {
      const active = state.focusCategory === button.dataset.category;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
  }

  function buildList(graph) {
    clear(dom.listContent);

    const groups = new Map();

    for (const node of graph.nodes) {
      if (node.type !== 'post') continue;
      const category = node.category || DEFAULT_CATEGORY;
      if (!groups.has(category)) groups.set(category, []);
      groups.get(category).push(node);
    }

    if (!groups.size) {
      dom.listContent.appendChild(make('div', 'search-empty', '暂无文章'));
      return;
    }

    Array.from(groups.entries())
      .sort((a, b) => a[0].localeCompare(b[0], 'zh-CN'))
      .forEach(([category, posts]) => {
        const group = make('div', 'list-group');
        const heading = make('h3');

        const dot = make('i', 'category-dot');
        dot.style.color = categoryColor(category);
        dot.style.background = categoryColor(category);

        heading.appendChild(dot);
        heading.appendChild(document.createTextNode(category));
        group.appendChild(heading);

        posts
          .slice()
          .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
          .forEach((post) => {
            const link = document.createElement('a');
            link.className = 'list-item';
            link.href = post.url;
            link.target = '_top';
            link.rel = 'noopener';
            link.appendChild(make('span', 'list-title', post.label));

            const tags = (post.tags || []).slice(0, 3).map((tag) => `#${tag}`).join(' ');
            const meta = [tags, `${post.degree || 0} 条关系`].filter(Boolean).join(' · ');
            link.appendChild(make('span', 'list-meta', meta));

            group.appendChild(link);
          });

        dom.listContent.appendChild(group);
      });
  }

  function toggleList(force) {
    const next = typeof force === 'boolean' ? force : dom.listPanel.hidden;

    dom.listPanel.hidden = !next;
    dom.toggleList.classList.toggle('is-active', next);
    dom.toggleList.setAttribute('aria-expanded', String(next));
  }

  function updateStats() {
    if (!state.graph || !state.graph.meta) {
      dom.stats.textContent = '—';
      return;
    }

    const meta = state.graph.meta;
    const tagText = state.showTags ? `${meta.tags} 个标签` : '标签关系已隐藏';
    dom.stats.textContent = `${meta.posts} 篇文章 · ${tagText} · ${meta.explicitLinks} 条内链`;
  }

  function updateHint() {
    if (!state.graph || !state.graph.meta) {
      dom.hint.hidden = true;
      return;
    }

    const messages = [];

    if (state.focusPost) {
      messages.push(`已聚焦文章「${state.labels.get(state.focusPost) || state.focusPost}」`);
    } else if (state.focusTag) {
      const node = state.cy ? state.cy.getElementById(state.focusTag) : null;
      messages.push(`已聚焦标签 ${node && node.nonempty() ? node.data('label') : state.focusTag}`);
    } else if (state.focusCategory) {
      messages.push(`已聚焦分类「${state.focusCategory}」`);
    } else if (state.searchQuery) {
      messages.push(`搜索「${state.searchQuery}」`);
    }

    dom.hint.textContent = messages.join(' · ');
    dom.hint.hidden = messages.length === 0;
  }

  function autoFocusFromParent() {
    try {
      const parentUrl = new URL(window.parent.location.href);
      const slug = parentUrl.searchParams.get('focus');
      if (!slug) return;

      if (state.graph.nodes.some((node) => node.type === 'post' && node.id === slug)) {
        state.focusPost = slug;
      }
    } catch (error) {
      // 父页面不可读时忽略 focus 参数
    }
  }

  function showLoading(show) {
    dom.loading.hidden = !show;
  }

  function hideLoading() {
    dom.loading.hidden = true;
  }

  function showError(message) {
    dom.errorText.textContent = message;
    dom.error.hidden = false;
    dom.empty.hidden = true;
    dom.loading.hidden = true;
  }

  function hideError() {
    dom.error.hidden = true;
  }

  function showEmpty(show) {
    dom.empty.hidden = !show;
  }

  function stopSmoothZoom() {
    if (state.zoomFrame && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(state.zoomFrame);
    }
    state.zoomFrame = 0;
    state.zoomTarget = null;
    state.zoomAnchor = null;
    state.zoomLastTime = 0;
  }

  function applyZoom(level, anchor) {
    const cy = state.cy;
    if (!cy) return;

    cy.zoom({
      level,
      renderedPosition: anchor || { x: cy.width() / 2, y: cy.height() / 2 }
    });
  }

  function smoothZoomTo(level, anchor) {
    const cy = state.cy;
    if (!cy) return;

    const clamped = Math.max(cy.minZoom(), Math.min(cy.maxZoom(), level));

    if (state.reduceMotion || typeof window.requestAnimationFrame !== 'function') {
      stopSmoothZoom();
      applyZoom(clamped, anchor);
      return;
    }

    state.zoomTarget = clamped;
    state.zoomAnchor = anchor || state.zoomAnchor || {
      x: cy.width() / 2,
      y: cy.height() / 2
    };

    if (!state.zoomFrame) {
      state.zoomLastTime = 0;
      state.zoomFrame = window.requestAnimationFrame(stepSmoothZoom);
    }
  }

  function stepSmoothZoom(now) {
    state.zoomFrame = 0;

    const cy = state.cy;
    if (!cy || state.zoomTarget == null) return;

    const dt = state.zoomLastTime
      ? Math.min(48, Math.max(1, now - state.zoomLastTime))
      : 16;
    state.zoomLastTime = now;

    const current = cy.zoom();
    const target = state.zoomTarget;
    const ease = 1 - Math.exp(-dt / ZOOM_EASE_MS);
    let next = current + (target - current) * ease;

    if (Math.abs(target - next) < 0.0008) next = target;

    applyZoom(next, state.zoomAnchor);

    if (next === target) {
      state.zoomTarget = null;
      state.zoomAnchor = null;
      state.zoomLastTime = 0;
      return;
    }

    state.zoomFrame = window.requestAnimationFrame(stepSmoothZoom);
  }

  function handleWheelZoom(event) {
    const cy = state.cy;
    if (!cy || !dom.cy.contains(event.target)) return;

    let delta = event.deltaY;
    if (event.deltaMode === 1) delta *= 33;
    else if (event.deltaMode === 2) delta *= Math.max(1, dom.cy.clientHeight);

    if (!delta) return;

    // 在 window 捕获阶段截住画布上的 wheel，避免 Cytoscape 自带的滚轮缩放
    // 在同一个事件里先跳一步，再由这里补一次。
    event.preventDefault();
    event.stopPropagation();
    state.userNavigated = true;

    const rect = dom.cy.getBoundingClientRect();
    const limited = Math.max(
      -ZOOM_WHEEL_MAX_DELTA,
      Math.min(ZOOM_WHEEL_MAX_DELTA, delta)
    );
    const factor = Math.exp(
      -limited * ZOOM_WHEEL_SPEED * (event.ctrlKey ? 1.7 : 1)
    );
    const base = state.zoomTarget == null ? cy.zoom() : state.zoomTarget;

    smoothZoomTo(base * factor, {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top
    });
  }

  function bindWheelZoom() {
    window.addEventListener('wheel', handleWheelZoom, {
      passive: false,
      capture: true
    });
  }

  function zoomBy(factor) {
    const cy = state.cy;
    if (!cy) return;

    state.userNavigated = true;

    const base = state.zoomTarget == null ? cy.zoom() : state.zoomTarget;
    smoothZoomTo(base * factor, {
      x: cy.width() / 2,
      y: cy.height() / 2
    });
  }

  function toggleFullscreen() {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  }

  function bindUi() {
    dom.toggleTags.addEventListener('click', () => {
      state.showTags = !state.showTags;
      dom.toggleTags.classList.toggle('is-active', state.showTags);
      dom.toggleTags.setAttribute('aria-pressed', String(state.showTags));

      clearSearch();
      clearFocus();
      rebuild();
    });

    dom.toggleList.addEventListener('click', () => toggleList());
    dom.listClose.addEventListener('click', () => toggleList(false));

    dom.relayout.addEventListener('click', restartSimulation);

    dom.zoomIn.addEventListener('click', () => zoomBy(1.4));
    dom.zoomOut.addEventListener('click', () => zoomBy(1 / 1.4));

    dom.fit.addEventListener('click', () => {
      if (state.cy && state.cy.nodes().length) {
        stopSmoothZoom();
        state.cy.fit(state.cy.elements(), 64);
      }
    });

    dom.fullscreen.addEventListener('click', toggleFullscreen);
    dom.retry.addEventListener('click', load);

    dom.search.addEventListener(
      'input',
      debounce(() => runSearch(dom.search.value), 70)
    );

    dom.search.addEventListener('focus', () => {
      if (state.searchQuery) runSearch(state.searchQuery, false);
    });

    dom.search.addEventListener('keydown', handleSearchKeydown);

    document.addEventListener('pointerdown', (event) => {
      const wrap = dom.search.closest('.search-wrap');
      if (wrap && !wrap.contains(event.target)) hideSearchResults();
    });
  }

  function bindResize() {
    let resizeTimer = -1;

    const handleResize = () => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (!state.cy) return;
        state.cy.resize();
        updateSimulationCenter(state.cy);
      }, 120);
    };

    if ('ResizeObserver' in window) {
      const observer = new ResizeObserver(handleResize);
      observer.observe(dom.cy);
    }

    window.addEventListener('resize', handleResize);
    document.addEventListener('fullscreenchange', handleResize);
  }

  function watchTheme() {
    if (state.themeWatched) return;
    state.themeWatched = true;

    try {
      const body = window.parent.document.body;
      const observer = new MutationObserver(() => {
        applyTheme(detectTheme());
      });
      observer.observe(body, { attributes: true, attributeFilter: ['class'] });
    } catch (error) {
      // 跨域时只依赖系统偏好
    }

    if (window.matchMedia) {
      const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
      const handleMotion = () => {
        state.reduceMotion = motionQuery.matches;
      };
      motionQuery.addEventListener?.('change', handleMotion);

      const colorQuery = window.matchMedia('(prefers-color-scheme: dark)');
      const handleColor = () => {
        try {
          if (window.parent.document.body) return;
        } catch (error) {
          // 父页面不可读时跟随系统
        }
        applyTheme(detectTheme());
      };
      colorQuery.addEventListener?.('change', handleColor);
    }
  }

  async function load() {
    showLoading(true);
    hideError();
    showEmpty(false);

    try {
      const graphResponse = await fetch(GRAPH_URL, { cache: 'no-cache' });
      if (!graphResponse.ok) {
        throw new Error(`无法读取 ${GRAPH_URL}（HTTP ${graphResponse.status}）`);
      }

      const graph = await graphResponse.json();
      if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.links)) {
        throw new Error('graph.json 格式不正确');
      }

      const siteResponse = await fetch(SITE_URL, { cache: 'no-cache' }).catch(() => null);
      if (siteResponse && siteResponse.ok) {
        try {
          state.site = await siteResponse.json();
        } catch (error) {
          // 主题配置读不到时继续用内置配色，不影响图谱本身
        }
      }

      state.graph = graph;
      state.labels = new Map(graph.nodes.map((node) => [node.id, node.label]));
      state.theme = detectTheme();
      document.documentElement.dataset.theme = state.theme;
      applySiteBranding();

      buildCategoryColors(graph.nodes);
      applyAccents();
      buildList(graph);
      buildLegend(graph);
      autoFocusFromParent();

      rebuild();
    } catch (error) {
      console.error(error);
      showError(error && error.message ? error.message : String(error));
    } finally {
      showLoading(false);
    }
  }

  function init() {
    // 嵌在 Aurora 页面里时隐藏应用自己的品牌区，避免和站点页头/页面标题重复；
    // 直接打开 /apps/graph/ 时仍保留标题和统计。
    if (window.self !== window.top) {
      document.body.classList.add('is-embedded');
    }

    state.reduceMotion = reduceMotion();
    applyTheme(detectTheme());
    watchTheme();
    bindUi();
    bindWheelZoom();
    bindResize();
    load();
  }

  init();
})();
