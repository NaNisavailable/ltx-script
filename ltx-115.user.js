// ==UserScript==
// @name         视频下载列表标记器 (ltx)
// @namespace    http://tampermonkey.net/
// @version      8.15
// @description  ltx 站点标记 + NAS 同步 + 清理无效视频 + 现代化 UI
// @match        https://ltxlib.dpdns.org/*
// @match        http://amane.nas:666/*
// @noframes
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      192.168.31.168
// @connect      *
// @updateURL    https://raw.githubusercontent.com/NaNisavailable/ltx-script/main/ltx-115.user.js
// @downloadURL  https://raw.githubusercontent.com/NaNisavailable/ltx-script/main/ltx-115.user.js
// ==/UserScript==

(function () {
  'use strict';

  // ===== 1. 常量与工具 =====
  const KEYS = { A: 'video_download_list', B: 'video_nas_list', M: 'video_magnet_board', SET: 'vdl_settings' };
  const SYNC_KEY = 'vdl_sync_config';
  const TEMP_KEY = 'temp_ltx_list';
  const DEFAULT_WEBDAV_URL = 'http://192.168.31.168:19798/dav/scripts/jpm-tool';
  const LTX_DL_FILE = 'ltx-downloaded.json';
  const VDR_FILE = 'video_dirs_record.json';
  const MAX_ROWS = 300;
  const ITEM_SELECTOR = 'article.card';
  const LIVE_ITEM_SELECTOR = 'main.main .grid article.card';
  const LIVE_CODE_SPAN_SELECTOR = 'main.main .grid button.code > span';
  const CODE_RE = /[A-Z]+-\d+/i;
  const CODE_START_RE = /^[A-Z]+-\d+/;
  const LINK_RE = /(magnet:\?[^\s"'<>]*xt=urn:bt(?:ih|mh):[a-zA-Z0-9]{20,}[^\s"'<>]*|ed2k:\/\/\|file\|[^|\r\n]+\|[0-9]+\|[a-fA-F0-9]{32}\|[^\r\n"'<>]*)/i;
  const LINK_CAPTURE_RE = /(magnet:\?[^\s"'<>]*xt=urn:bt(?:ih|mh):[a-zA-Z0-9]{20,}[^\s"'<>]*|ed2k:\/\/\|file\|[^|\r\n]+\|[0-9]+\|[a-fA-F0-9]{32}\|[^\r\n"'<>]*)/ig;

  const norm = s => String(s).trim();
  const normCode = s => String(s).trim().toUpperCase();
  const parseCodes = text => text.split(/[\n,，\s]+/).map(normCode).filter(Boolean);
  const parseLinks = text => [...String(text).matchAll(LINK_CAPTURE_RE)].map(m => m[0]);
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const b64 = s => { try { return btoa(s); } catch { return btoa(Array.from(new TextEncoder().encode(s), b => String.fromCharCode(b)).join('')); } };
  const byId = id => document.getElementById(id);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // rAF 在后台 tab 不触发：隐藏时用 setTimeout 兜底，避免自动加载链断掉
  const rafOrTimeout = cb => { if (document.hidden) setTimeout(cb, 50); else requestAnimationFrame(cb); };

  function extractFirstJsonBlock(s, open, close) {
    const start = s.indexOf(open);
    if (start < 0) return null;
    let depth = 0, inString = false, escape = false;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (inString) {
        if (escape) escape = false;
        else if (c === '\\') escape = true;
        else if (c === '"') inString = false;
      } else {
        if (c === '"') inString = true;
        else if (c === open) depth++;
        else if (c === close && --depth === 0) return s.slice(start, i + 1);
      }
    }
    return null;
  }

  function safeParseJson(input, label) {
    const raw = String(input == null ? '' : input);
    const tag = label ? `[${label}] ` : '';
    const attempts = [];
    const record = (step, e) => attempts.push(`  ${step}: ${e.message}`);
    try { return JSON.parse(raw); } catch (e) { record('严格', e); }
    const cleaned = raw.replace(/^\uFEFF/, '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\uFEFF]/g, '');
    if (cleaned !== raw) { try { return JSON.parse(cleaned); } catch (e) { record('去控制字符', e); } }
    const s = cleaned.trim();
    const firstChar = s.charAt(0);
    const order = firstChar === '[' ? [['[', ']'], ['{', '}']] : [['{', '}'], ['[', ']']];
    for (const [o, c] of order) {
      const block = extractFirstJsonBlock(s, o, c);
      if (block) { try { return JSON.parse(block); } catch (e) { record(`提取${o}${c}`, e); } }
    }
    throw new Error(`${tag}JSON 解析失败\n长度: ${raw.length}\n开头: ${JSON.stringify(raw.slice(0, 60))}\n末尾: ${JSON.stringify(raw.slice(-60))}\n尝试记录:\n${attempts.join('\n')}`);
  }

  // ===== 2. 存储与状态 =====
  const cache = new Map();
  const settings = { hideDone: false, onlySwap: false, maxAgeDays: 0 };
  const syncConfig = { url: DEFAULT_WEBDAV_URL, user: '', pass: '' };
  const syncState = { status: 'idle', lastSync: 0, lastError: '' };

  function loadStorage(key) {
    if (!cache.has(key)) {
      let list = [];
      try {
        const val = JSON.parse(localStorage.getItem(key));
        if (Array.isArray(val)) list = key === KEYS.M
          ? [...new Set(val.filter(v => typeof v === 'string').map(norm).filter(Boolean))]
          : [...new Set(val.filter(v => typeof v === 'string').map(normCode).filter(Boolean))];
      } catch { }
      cache.set(key, { list, set: new Set(list) });
    }
    return cache.get(key);
  }
  const getList = k => loadStorage(k).list;
  const getSet = k => loadStorage(k).set;

  function saveStorage(key, list) {
    const strings = list.filter(v => typeof v === 'string');
    const cleaned = key === KEYS.M ? [...new Set(strings.map(norm).filter(Boolean))] : [...new Set(strings.map(normCode).filter(Boolean))];
    try { localStorage.setItem(key, JSON.stringify(cleaned)); }
    catch { showToast('本地存储失败，数据未更新'); return false; }
    cache.set(key, { list: cleaned, set: new Set(cleaned) });
    scheduleRefresh();
    return true;
  }

  function addItems(key, items) {
    const cur = loadStorage(key);
    const seen = new Set(cur.set);
    const added = [];
    for (const item of items) {
      if (typeof item !== 'string') continue;
      const clean = key === KEYS.M ? norm(item) : normCode(item);
      if (clean && !seen.has(clean)) { seen.add(clean); added.push(clean); }
    }
    if (added.length && !saveStorage(key, [...cur.list, ...added])) return -1;
    return added.length;
  }

  function loadSettings() {
    try {
      const v = JSON.parse(localStorage.getItem(KEYS.SET));
      if (v) { settings.hideDone = !!v.hideDone; settings.onlySwap = !!v.onlySwap; settings.maxAgeDays = Math.max(0, Math.floor(Number(v.maxAgeDays) || 0)); }
    } catch { }
    try {
      const v = JSON.parse(localStorage.getItem(SYNC_KEY));
      if (v) {
        if (typeof v.url === 'string' && v.url) syncConfig.url = v.url;
        if (typeof v.user === 'string') syncConfig.user = v.user;
        if (typeof v.pass === 'string') syncConfig.pass = v.pass;
      }
    } catch { }
  }

  function saveSettings() {
    try { localStorage.setItem(KEYS.SET, JSON.stringify(settings)); } catch { }
    if (!settings.onlySwap) clearSwapArchive();
    if (isFilterActive()) {
      filterCtrl.paused = false;
      filterCtrl.autoEnded = false;
      filterCtrl.batchesLoaded = 0;
    } else {
      stopAutoLoad(false);
    }
    syncFilterMode(isFilterActive());
    scheduleRefresh();
    updateQuickBar();
    updateFilterBar();
    if (settings.onlySwap) {
      setTimeout(() => {
        if (settings.onlySwap && stats.swapShown === 0 && !filterCtrl.loading && !filterCtrl.autoRunning && !hasWaterfallSentinel()) {
          showToast('ℹ️ 当前页面没有「可替换」的番号（这些卡片要么不在 所有视频 列表，要么已属于 Ltx视频）');
        }
      }, 400);
    }
  }
  function saveSyncConfig() {
    try { localStorage.setItem(SYNC_KEY, JSON.stringify(syncConfig)); } catch { }
  }

  loadSettings();
  window.addEventListener('storage', e => {
    if (!e.key || Object.values(KEYS).includes(e.key) || e.key === SYNC_KEY || e.key === TEMP_KEY) {
      cache.clear(); loadSettings(); scheduleRefresh(); updateSyncUI();
    }
  });

  // ===== 3. 匹配与高亮 =====
  function extractCode(title) {
    const m = title && title.match(CODE_RE);
    return m ? m[0].toUpperCase() : null;
  }
  function inSet(set, t) {
    if (set.has(t)) return true;
    const p = t.split('-');
    for (let i = p.length - 1; i >= 2; i--) if (set.has(p.slice(0, i).join('-'))) return true;
    return false;
  }

  let stats = { total: 0, hidden: 0, swapShown: 0, swapLive: 0, swapArchived: 0 };
  const AUTO_LOAD_THRESHOLD = 450;
  const AUTO_LOAD_DELAY_MS = 1500;
  const filterCtrl = {
    loading: false,
    autoRunning: false,
    paused: false,
    autoEnded: false,
    batchesLoaded: 0,
    lastHref: location.href,
    wasStale: false,
    unparkRaf1: 0,
    unparkRaf2: 0,
    scrollKickTimer: 0,
    autoScheduleTimer: 0
  };
  const swapArchive = new Map();

  const isFilterActive = () => !!settings.onlySwap;
  const hasWaterfallSentinel = () => !!document.querySelector('main.main .sentinel');
  const hasPrevSentinel = () => !!document.querySelector('main.main .previous-sentinel');
  const needsMoreContent = () => (document.documentElement.scrollHeight - (window.scrollY + window.innerHeight)) < AUTO_LOAD_THRESHOLD;
  // 筛选隐藏的卡片仍占页面高度，needsMoreContent 在顶部恒为 false，
  // 必须手动下滑到底才触发。可替换可见数不足时不看滚动位置，直接自动加载。
  const shouldAutoLoad = () => needsMoreContent() || stats.swapShown < 40;
  // 页面中任意 live 卡片入库超过 maxAgeDays 天即视为到达时间界限（0=不限制）
  const reachedAgeLimit = () => {
    const days = settings.maxAgeDays;
    if (!days) return false;
    const cutoff = Date.now() - days * 86400000;
    for (const t of document.querySelectorAll('main.main .grid article.card time.compact.added[datetime]')) {
      const ts = Date.parse(t.getAttribute('datetime'));
      if (Number.isFinite(ts) && ts < cutoff) return true;
    }
    return false;
  };

  function clearSwapArchive() {
    swapArchive.clear();
    const box = byId('vdl-swap-archive');
    if (box) {
      box.textContent = '';
      box.style.display = 'none';
    }
  }

  function resetAutoLoadState(clearArchive) {
    filterCtrl.autoEnded = false;
    filterCtrl.batchesLoaded = 0;
    if (clearArchive) clearSwapArchive();
  }

  function makeFallbackClone(liveEl) {
    const clone = liveEl.cloneNode(true);
    clone.removeAttribute('data-vdl-hide');
    clone.querySelectorAll('.vdl-mark-done').forEach(el => el.remove());
    const img = clone.querySelector('.cover img');
    if (img && img.getAttribute('src')) {
      img.removeAttribute('loading');
      img.classList.add('in');
    }
    return clone;
  }

  function syncMarkDoneBtn(card, code, show) {
    const body = card && card.querySelector('.body');
    if (!body) return;
    let btn = body.querySelector(':scope > .vdl-mark-done');
    if (!show || !code) {
      if (btn) btn.remove();
      return;
    }
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'vdl-mark-done';
      btn.textContent = '✅ 标记为已下载';
      btn.title = '直接加入 Ltx视频 并写入 NAS';
      btn.onclick = async e => {
        e.preventDefault();
        e.stopPropagation();
        if (btn.disabled) return;
        btn.disabled = true;
        try {
          await processCapturedCode(btn.dataset.code);
        } finally {
          if (btn.isConnected) btn.disabled = false;
        }
      };
      body.appendChild(btn);
    }
    btn.dataset.code = code;
  }

  function registerLiveSwap(liveEl, code, forceClone) {
    // Expand card actions while Vue is still mounted so its real copy-btn keeps live click handlers.
    const moreBtn = liveEl.querySelector('button.more-btn');
    if (moreBtn && !liveEl.querySelector('button.copy-btn') && moreBtn.getAttribute('aria-expanded') === 'false') {
      moreBtn.click();
    }
    const hasCover = !!(liveEl.querySelector('.cover img')?.getAttribute('src'));
    const prev = swapArchive.get(code);
    if (!prev || forceClone || (!prev.hasCover && hasCover)) {
      swapArchive.set(code, { code, el: liveEl, fallbackClone: makeFallbackClone(liveEl), hasCover });
    } else {
      prev.el = liveEl;
    }
  }

  function prepareLiveSwapsForArchive() {
    if (!settings.onlySwap) return;
    document.querySelectorAll(LIVE_ITEM_SELECTOR).forEach(item => {
      const span = item.querySelector('button.code > span[data-vdl="swap"]');
      if (!span) return;
      const raw = span.getAttribute('data-raw') || span.textContent.replace(/^\[.*?\]/, '');
      const code = normCode(raw) || normCode(item.getAttribute('data-code') || '');
      if (code) registerLiveSwap(item, code, true);
    });
  }

  function ensureSwapArchiveEl() {
    const gridStage = document.querySelector('main.main .grid-stage');
    if (!gridStage) return null;
    let box = byId('vdl-swap-archive');
    if (!box) {
      box = document.createElement('div');
      box.id = 'vdl-swap-archive';
      box.className = 'vdl-archive-grid';
      box.addEventListener('click', e => {
        const moreBtn = e.target.closest('button.more-btn');
        if (!moreBtn) return;
        const card = moreBtn.closest(ITEM_SELECTOR);
        if (!card) return;
        setTimeout(() => {
          if (!card.querySelector('button.copy-btn')) {
            const code = getCardCodeFromEl(card);
            if (code) {
              showToast(`🔗 已在新标签定位 ${code}（原卡片已脱离 Vue 挂载）`);
              window.open(`${location.origin}/?q=${encodeURIComponent(code)}`, '_blank', 'noopener');
            }
          }
        }, 80);
      });
    }
    if (box.nextElementSibling !== gridStage) {
      gridStage.insertAdjacentElement('beforebegin', box);
    }
    return box;
  }

  function syncSwapArchive(liveSwapMap, A, B) {
    if (!settings.onlySwap) {
      const box = byId('vdl-swap-archive');
      if (box) box.style.display = 'none';
      return 0;
    }

    for (const code of [...swapArchive.keys()]) {
      if (!inSet(B, code) || inSet(A, code)) swapArchive.delete(code);
    }

    liveSwapMap.forEach((liveEl, code) => registerLiveSwap(liveEl, code, false));

    const box = ensureSwapArchiveEl();
    const toDisplay = [];
    for (const entry of swapArchive.values()) {
      if (liveSwapMap.has(entry.code)) continue;
      const el = entry.el;
      const elCode = normCode(el.getAttribute('data-code') || '');
      const canReuseOriginal = (!el.isConnected || el.parentElement === box) && (!elCode || elCode === entry.code);
      const node = canReuseOriginal ? el : entry.fallbackClone;
      node.removeAttribute('data-vdl-hide');
      const img = node.querySelector('.cover img');
      if (img && img.getAttribute('src')) {
        img.removeAttribute('loading');
        img.classList.add('in');
      }
      const span = node.querySelector('button.code > span');
      if (span) span.dataset.vdl = 'swap';
      syncMarkDoneBtn(node, entry.code, true);
      toDisplay.push({ code: entry.code, node });
    }

    if (!box || !toDisplay.length) {
      if (box) box.style.display = 'none';
      return 0;
    }

    box.style.display = 'grid';
    const curNodes = [...box.children];
    const nextNodes = toDisplay.map(d => d.node);
    const changed = curNodes.length !== nextNodes.length || curNodes.some((n, i) => n !== nextNodes[i]);
    if (changed) box.replaceChildren(...nextNodes);
    return toDisplay.length;
  }

  function syncFilterMode(active) {
    const root = document.documentElement;
    if (!root) return;
    if (filterCtrl.unparkRaf1) { cancelAnimationFrame(filterCtrl.unparkRaf1); filterCtrl.unparkRaf1 = 0; }
    if (filterCtrl.unparkRaf2) { cancelAnimationFrame(filterCtrl.unparkRaf2); filterCtrl.unparkRaf2 = 0; }

    if (active) {
      // Park sentinels before hiding cards so neither sentinel intersects during layout collapse.
      root.classList.add('vdl-park-sentinels');
      root.classList.add('vdl-filter-active');
      return;
    }

    stopAutoLoad(false);
    root.classList.remove('vdl-trigger-next', 'vdl-trigger-prev');
    if (root.classList.contains('vdl-filter-active') || root.classList.contains('vdl-park-sentinels')) {
      root.classList.remove('vdl-filter-active');
      filterCtrl.unparkRaf1 = requestAnimationFrame(() => {
        filterCtrl.unparkRaf1 = 0;
        const spacer = document.querySelector('main.main .page-spacer');
        if (spacer && spacer.offsetHeight > 50) {
          const targetY = Math.max(0, spacer.getBoundingClientRect().top + window.scrollY + spacer.offsetHeight + 120);
          window.scrollTo(0, targetY);
        }
        filterCtrl.unparkRaf2 = requestAnimationFrame(() => {
          filterCtrl.unparkRaf2 = 0;
          if (!isFilterActive()) root.classList.remove('vdl-park-sentinels');
        });
      });
    }
  }

  function kickScrollForImages() {
    clearTimeout(filterCtrl.scrollKickTimer);
    filterCtrl.scrollKickTimer = setTimeout(() => {
      filterCtrl.scrollKickTimer = 0;
      const root = document.documentElement;
      if (!root) return;
      if (isFilterActive() && root.classList.contains('vdl-park-sentinels')
        && !root.classList.contains('vdl-trigger-next') && !root.classList.contains('vdl-trigger-prev')) {
        window.dispatchEvent(new Event('scroll'));
      }
    }, 60);
  }

  function applyHighlight() {
    const isStale = !!document.querySelector('main.main .grid.stale');
    if (location.href !== filterCtrl.lastHref) {
      filterCtrl.lastHref = location.href;
      resetAutoLoadState(true);
    } else if (filterCtrl.wasStale && !isStale) {
      resetAutoLoadState(true);
    }
    filterCtrl.wasStale = isStale;

    syncFilterMode(isFilterActive());
    const A = getSet(KEYS.A), B = getSet(KEYS.B);
    const items = new Map(
      [...document.querySelectorAll(LIVE_ITEM_SELECTOR)].map(item => [item, { swap: false, done: false, swapCode: '' }])
    );
    let total = items.size, hidden = 0, swapLive = 0, hideChanged = false;
    const liveSwapMap = new Map();

    document.querySelectorAll(LIVE_CODE_SPAN_SELECTOR).forEach(span => {
      const raw = span.getAttribute('data-raw') || span.textContent.replace(/^\[.*?\]/, '');
      const t = normCode(raw);
      let v = '';
      if (CODE_START_RE.test(t)) {
        const a = inSet(A, t), b = inSet(B, t);
        v = a && b ? 'done' : a ? 'can' : b ? 'swap' : '';
      }
      if ((span.dataset.vdl || '') !== v) {
        if (v) span.dataset.vdl = v; else delete span.dataset.vdl;
      }
      const item = span.closest(ITEM_SELECTOR);
      const state = item && items.get(item);
      if (state) {
        if (v === 'swap') { state.swap = true; if (!state.swapCode) state.swapCode = t; }
        state.done ||= v === 'done';
      }
    });

    items.forEach(({ swap, done, swapCode }, item) => {
      const hide = settings.onlySwap ? !swap : settings.hideDone && done;
      const key = swapCode || normCode(item.getAttribute('data-code') || '');
      if (settings.onlySwap && swap) {
        swapLive++;
        if (key && !liveSwapMap.has(key)) liveSwapMap.set(key, item);
      } else if (settings.hideDone && hide) {
        hidden++;
      }
      syncMarkDoneBtn(item, key, swap);
      if (item.hasAttribute('data-vdl-hide') !== hide) {
        item.toggleAttribute('data-vdl-hide', hide);
        hideChanged = true;
      }
    });

    const swapArchived = syncSwapArchive(liveSwapMap, A, B);
    const swapShown = swapLive + swapArchived;

    stats = { total, hidden, swapShown, swapLive, swapArchived };
    updateQuickBar();
    updateFilterBar();
    if (isFilterActive() && hideChanged && !filterCtrl.loading) kickScrollForImages();

    if (isFilterActive() && !filterCtrl.autoEnded && reachedAgeLimit()) {
      filterCtrl.autoEnded = true;
      filterCtrl.endReason = 'age';
      stopAutoLoad(false);
      updateFilterBar();
      showToast(`✅ 已加载到 ${settings.maxAgeDays} 天前的影片，停止自动加载`);
    } else if (isFilterActive() && !filterCtrl.loading && !filterCtrl.autoRunning && !filterCtrl.paused
      && !filterCtrl.autoEnded && hasWaterfallSentinel() && shouldAutoLoad()) {
      scheduleAutoLoad(200);
    }
  }

  function getGridSignature() {
    const spans = document.querySelectorAll(LIVE_CODE_SPAN_SELECTOR);
    const codes = [];
    spans.forEach(s => {
      const raw = s.getAttribute('data-raw') || s.textContent.replace(/^\[.*?\]/, '');
      const t = normCode(raw);
      if (t) codes.push(t);
    });
    return `${codes.length}:${codes.slice(0, 3).join(',')}:${codes.slice(-3).join(',')}`;
  }

  function triggerBatchLoad(dir) {
    if (filterCtrl.loading || !isFilterActive()) return Promise.resolve({ loaded: false, reason: 'busy' });
    const sentinel = document.querySelector(dir === 'prev' ? 'main.main .previous-sentinel' : 'main.main .sentinel');
    if (!sentinel) return Promise.resolve({ loaded: false, reason: 'no-sentinel' });

    prepareLiveSwapsForArchive();

    const root = document.documentElement;
    const triggerCls = dir === 'prev' ? 'vdl-trigger-prev' : 'vdl-trigger-next';
    const beforeSig = getGridSignature();

    filterCtrl.loading = true;
    updateFilterBar();

    return new Promise(resolve => {
      let settled = false;
      let obs = null;
      let pollTimer = 0;
      let timeoutTimer = 0;

      const cleanup = () => {
        root.classList.remove(triggerCls);
        if (obs) { obs.disconnect(); obs = null; }
        clearInterval(pollTimer);
        clearTimeout(timeoutTimer);
      };

      const finish = loaded => {
        if (settled) return;
        settled = true;
        cleanup();
        rafOrTimeout(() => {
          applyHighlight();
          kickScrollForImages();
          filterCtrl.loading = false;
          updateFilterBar();
          resolve({
            loaded,
            reason: loaded ? 'ok' : 'timeout'
          });
        });
      };

      const checkChanged = () => {
        if (settled) return;
        if (document.querySelector('main.main .grid.stale')) return;
        if (getGridSignature() !== beforeSig) finish(true);
      };

      const grid = document.querySelector('main.main .grid') || document.body;
      obs = new MutationObserver(checkChanged);
      obs.observe(grid, { childList: true, subtree: true, characterData: true });
      pollTimer = setInterval(checkChanged, 120);
      timeoutTimer = setTimeout(() => finish(false), 4500);

      root.classList.add('vdl-park-sentinels', 'vdl-filter-active', triggerCls);
      rafOrTimeout(() => {
        if (!settled) window.dispatchEvent(new Event('scroll'));
      });
    });
  }

  function stopAutoLoad(userPaused) {
    clearTimeout(filterCtrl.autoScheduleTimer);
    filterCtrl.autoScheduleTimer = 0;
    filterCtrl.autoRunning = false;
    if (userPaused !== undefined) filterCtrl.paused = !!userPaused;
    updateFilterBar();
  }

  function scheduleAutoLoad(delay = 150) {
    if (!isFilterActive() || filterCtrl.paused || filterCtrl.autoEnded
      || filterCtrl.autoRunning || filterCtrl.loading || !hasWaterfallSentinel()) return;
    clearTimeout(filterCtrl.autoScheduleTimer);
    filterCtrl.autoScheduleTimer = setTimeout(() => {
      filterCtrl.autoScheduleTimer = 0;
      runAutoLoadLoop();
    }, delay);
  }

  async function runAutoLoadLoop() {
    if (!isFilterActive() || filterCtrl.paused || filterCtrl.autoEnded
      || filterCtrl.autoRunning || filterCtrl.loading || !hasWaterfallSentinel()) return;

    filterCtrl.autoRunning = true;
    updateFilterBar();

    try {
      while (isFilterActive() && !filterCtrl.paused && !filterCtrl.autoEnded
        && hasWaterfallSentinel() && shouldAutoLoad()) {
        const res = await triggerBatchLoad('next');
        if (!isFilterActive() || filterCtrl.paused) break;

        if (!res.loaded) {
          // 单批超时可能是网络/渲染慢，不等于到底：重试 2 次再判定结束
          filterCtrl.failStreak = (filterCtrl.failStreak || 0) + 1;
          if (filterCtrl.failStreak < 3 && hasWaterfallSentinel()) {
            await sleep(900);
            continue;
          }
          filterCtrl.autoEnded = true;
          showToast('✅ 已加载至列表末尾');
          break;
        }
        filterCtrl.failStreak = 0;

        filterCtrl.batchesLoaded++;
        if (reachedAgeLimit()) {
          filterCtrl.autoEnded = true;
          filterCtrl.endReason = 'age';
          showToast(`✅ 已加载到 ${settings.maxAgeDays} 天前的影片，停止自动加载`);
          break;
        }
        updateFilterBar();
        if (shouldAutoLoad()) await sleep(AUTO_LOAD_DELAY_MS);
      }
    } finally {
      filterCtrl.autoRunning = false;
      updateFilterBar();
    }
  }

  // 切回 tab 时自动续跑（后台期间站点 IntersectionObserver 不触发，回来立刻补触发）
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && isFilterActive() && !filterCtrl.paused && !filterCtrl.autoEnded) {
      filterCtrl.failStreak = 0;
      scheduleAutoLoad(150);
    }
  });

  let rafId = 0;
  function scheduleRefresh() {
    if (rafId) return;
    if (document.hidden) { rafId = setTimeout(() => { rafId = 0; initUI(); applyHighlight(); }, 200); return; }
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      initUI();
      applyHighlight();
      if (panel && panel.classList.contains('open')) refreshPanel();
    });
  }

  // ===== 4. CSS =====
  const CSS = `
button.code>span[data-vdl="done"]::before{content:'✅ 已下载 · ';opacity:.92;font-weight:500}
button.code>span[data-vdl="can"]::before{content:'⬇️ 可下载 · ';opacity:.92;font-weight:500}
button.code>span[data-vdl="swap"]::before{content:'✨ 可替换 · ';opacity:.92;font-weight:500}
button.code>span[data-vdl]{padding:3px 10px;border-radius:999px;font-weight:600;display:inline-flex;align-items:center;font-size:11.5px;line-height:1.35;box-shadow:0 2px 6px rgba(0,0,0,.14)}
button.code>span[data-vdl="done"]{background:#f59e0b!important;color:#fff!important}
button.code>span[data-vdl="can"]{background:#0ea5e9!important;color:#fff!important}
button.code>span[data-vdl="swap"]{background:#10b981!important;color:#fff!important}
button.code:has(>span[data-vdl]){background:transparent!important;border:0!important;padding:0!important;box-shadow:none!important;gap:0!important}
button.code:has(>span[data-vdl])>svg{display:none!important}
[data-vdl-hide]{display:none!important}
html.vdl-filter-active main.main .page-spacer{height:0!important;min-height:0!important;margin:0!important;padding:0!important;overflow:visible!important}
html.vdl-park-sentinels main.main .previous-sentinel{position:fixed!important;top:-100000px!important;left:0!important;width:1px!important;height:1px!important;visibility:hidden!important;pointer-events:none!important}
html.vdl-park-sentinels main.main .sentinel{position:fixed!important;top:100000px!important;left:0!important;width:1px!important;height:1px!important;visibility:hidden!important;pointer-events:none!important}
html.vdl-park-sentinels.vdl-trigger-next main.main .sentinel{top:auto!important;bottom:8px!important;width:100%!important;height:4px!important;visibility:visible!important}
html.vdl-park-sentinels.vdl-trigger-prev main.main .previous-sentinel{top:8px!important;width:100%!important;height:4px!important;visibility:visible!important}
#vdl-wrap,#vdl-quickbar,#vdl-fab,#vdl-filter-bar,#vdl-swap-archive,#vdl-toast{--vdl-bg:rgba(255,255,255,.94);--vdl-surface:#f8fafc;--vdl-fg:#0f172a;--vdl-muted:#64748b;--vdl-border:#e2e8f0;--vdl-hover:#f1f5f9;--vdl-accent:#0284c7;--vdl-accent-hover:#0369a1;--vdl-accent-fg:#ffffff;--vdl-accent-soft:rgba(2,132,199,.1);--vdl-danger:#dc2626;--vdl-danger-soft:rgba(220,38,38,.09);--vdl-toast-bg:rgba(15,23,42,.94);--vdl-toast-fg:#fafaf9;--vdl-shadow:0 20px 44px -10px rgba(15,23,42,.15),0 2px 8px rgba(15,23,42,.06);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
@media(prefers-color-scheme:dark){#vdl-wrap,#vdl-quickbar,#vdl-fab,#vdl-filter-bar,#vdl-swap-archive,#vdl-toast{--vdl-bg:rgba(18,24,33,.94);--vdl-surface:#1a2332;--vdl-fg:#f1f5f9;--vdl-muted:#94a3b8;--vdl-border:rgba(148,163,184,.16);--vdl-hover:#243044;--vdl-accent:#38bdf8;--vdl-accent-hover:#0ea5e9;--vdl-accent-fg:#082f49;--vdl-accent-soft:rgba(56,189,248,.16);--vdl-danger:#f87171;--vdl-danger-soft:rgba(248,113,113,.13);--vdl-toast-bg:rgba(30,41,59,.96);--vdl-toast-fg:#fafaf9;--vdl-shadow:0 24px 52px -12px rgba(0,0,0,.55),0 0 0 1px rgba(255,255,255,.07)}}
#vdl-swap-archive.vdl-archive-grid{display:none;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:16px;margin-bottom:16px}
@media(max-width:760px){#vdl-swap-archive.vdl-archive-grid{grid-template-columns:repeat(2,1fr);gap:10px}}
.vdl-mark-done{margin-top:6px;width:100%;padding:5px 10px;border-radius:8px;border:1px solid rgba(16,185,129,.35);background:rgba(16,185,129,.1);color:#059669;font-size:11.5px;font-weight:600;cursor:pointer;transition:all .15s ease;line-height:1.4}
.vdl-mark-done:hover:not(:disabled){background:#10b981;color:#fff;border-color:#10b981}
.vdl-mark-done:disabled{opacity:.5;cursor:wait}
@media(prefers-color-scheme:dark){.vdl-mark-done{color:#34d399;border-color:rgba(52,211,153,.32);background:rgba(16,185,129,.12)}}
@keyframes vdl-spin{to{transform:rotate(360deg)}}
#vdl-filter-bar{position:fixed!important;left:50%!important;bottom:20px!important;transform:translateX(-50%)!important;z-index:2147483645!important;display:none;align-items:center;gap:6px;flex-wrap:wrap;justify-content:center;max-width:calc(100vw - 168px);padding:6px 10px 6px 14px;border-radius:999px;background:var(--vdl-bg);backdrop-filter:blur(16px);color:var(--vdl-fg);border:1px solid var(--vdl-border);box-shadow:var(--vdl-shadow);font-size:12px;user-select:none}
.vdl-fstatus{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;flex:none}
.vdl-spin{display:none;width:12px;height:12px;border-radius:50%;border:2px solid var(--vdl-border);border-top-color:var(--vdl-accent);animation:vdl-spin .7s linear infinite;box-sizing:border-box}
.vdl-dot{width:7px;height:7px;border-radius:50%;background:#10b981}
#vdl-filter-bar[data-state="loading"] .vdl-spin{display:block}
#vdl-filter-bar[data-state="loading"] .vdl-dot{display:none}
#vdl-filter-bar[data-state="paused"] .vdl-dot{background:#f59e0b}
.vdl-fmeta{color:var(--vdl-fg);font-weight:500;white-space:nowrap;padding:0 4px 0 2px;font-variant-numeric:tabular-nums}
.vdl-fbtn{padding:5px 11px;border-radius:999px;font-size:11.5px;font-weight:600;cursor:pointer;border:1px solid var(--vdl-border);background:var(--vdl-surface);color:var(--vdl-fg);white-space:nowrap;transition:all .15s ease}
.vdl-fbtn:hover:not(:disabled){background:var(--vdl-hover);border-color:var(--vdl-accent)}
.vdl-fbtn.primary{background:var(--vdl-accent);color:var(--vdl-accent-fg);border-color:var(--vdl-accent)}
.vdl-fbtn.primary:hover:not(:disabled){background:var(--vdl-accent-hover);border-color:var(--vdl-accent-hover)}
.vdl-fbtn:disabled{opacity:.42;cursor:not-allowed}
#vdl-fab{all:unset!important;position:fixed!important;right:20px!important;bottom:20px!important;z-index:2147483647!important;width:48px!important;height:48px!important;border-radius:16px!important;background:var(--vdl-accent)!important;color:var(--vdl-accent-fg)!important;display:flex!important;align-items:center!important;justify-content:center!important;font-size:20px!important;cursor:pointer!important;box-shadow:0 8px 20px rgba(2,132,199,.32)!important;border:1px solid rgba(255,255,255,.2)!important;transition:background .16s ease,transform .18s cubic-bezier(.34,1.56,.64,1)!important}
#vdl-fab:hover{background:var(--vdl-accent-hover)!important;transform:translateY(-2px) scale(1.04)}
#vdl-fab:active{transform:scale(.95)!important}
.vdl-fab-dot{position:absolute;top:-3px;right:-3px;width:10px;height:10px;border-radius:50%;background:#f59e0b;border:2px solid var(--vdl-bg);opacity:0;pointer-events:none;transition:opacity .15s ease}
#vdl-fab.has-temp .vdl-fab-dot{opacity:1}
#vdl-quickbar{position:fixed!important;right:20px!important;bottom:78px!important;z-index:2147483646!important;display:flex!important;flex-direction:column!important;align-items:flex-end!important;gap:7px!important;font-size:12px!important;user-select:none!important}
.vdl-quick-item{background:var(--vdl-bg)!important;backdrop-filter:blur(14px)!important;color:var(--vdl-fg)!important;padding:7px 13px!important;border-radius:999px!important;box-shadow:0 4px 14px rgba(41,37,36,.1)!important;border:1px solid var(--vdl-border)!important;display:inline-flex!important;align-items:center!important;gap:7px!important;cursor:pointer!important;font-weight:500!important;transition:all .16s ease!important}
.vdl-quick-item:hover{background:var(--vdl-hover)!important;border-color:var(--vdl-muted)!important;transform:translateX(-2px)}
.vdl-quick-item.active{border-color:var(--vdl-accent)!important;background:var(--vdl-bg)!important;color:var(--vdl-accent)!important;font-weight:600!important}
.vdl-quick-item input{position:absolute!important;opacity:0!important;width:0!important;height:0!important;pointer-events:none!important}
.vdl-qdot{width:7px;height:7px;border-radius:50%;background:var(--vdl-muted);opacity:.45;flex:none;transition:all .15s ease}
.vdl-quick-item.active .vdl-qdot{background:var(--vdl-accent);opacity:1;box-shadow:0 0 0 3px var(--vdl-accent-soft)}
.vdl-qbadge{padding:1px 6px;border-radius:999px;font-size:10.5px;font-weight:600;background:var(--vdl-accent-soft);color:var(--vdl-accent);font-variant-numeric:tabular-nums}
.vdl-qbadge:empty{display:none}
.vdl-quick-btn{font:inherit!important;line-height:normal!important;appearance:none!important}
.vdl-quick-btn:disabled{opacity:.55!important;cursor:wait!important;transform:none!important}
.vdl-quick-btn.danger:hover:not(:disabled){border-color:var(--vdl-danger)!important;color:var(--vdl-danger)!important}
#vdl-wrap{position:fixed;right:20px;bottom:78px;z-index:2147483647;color:var(--vdl-fg);display:none;opacity:0;transform:translateY(8px) scale(.98);transition:opacity .18s ease,transform .2s cubic-bezier(.22,1,.36,1)}
#vdl-wrap.open{opacity:1;transform:none}
#vdl-panel{width:490px;min-width:360px;max-width:calc(100vw - 32px);height:630px;min-height:400px;max-height:calc(100vh - 98px);background:var(--vdl-bg);backdrop-filter:blur(16px);border-radius:16px;box-shadow:var(--vdl-shadow);border:1px solid var(--vdl-border);display:flex;flex-direction:column;overflow:hidden;resize:both}
#vdl-head{padding:13px 16px;display:flex;align-items:center;justify-content:space-between;cursor:move;user-select:none;border-bottom:1px solid var(--vdl-border);background:var(--vdl-accent-soft)}
.vdl-head-title{font-size:14px;font-weight:700;margin:0;display:inline-flex;align-items:center;gap:7px}
#vdl-x{background:transparent;border:none;color:var(--vdl-muted);cursor:pointer;width:28px;height:28px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;transition:all .15s ease}
#vdl-x:hover{background:var(--vdl-hover);color:var(--vdl-fg)}
#vdl-tabs{display:flex;padding:4px;margin:11px 14px 0;gap:3px;border-radius:11px;background:var(--vdl-surface);border:1px solid var(--vdl-border)}
#vdl-tabs button{flex:1;padding:6px 8px;border:none;cursor:pointer;border-radius:8px;font-size:12px;font-weight:500;background:transparent;color:var(--vdl-muted);display:inline-flex;align-items:center;justify-content:center;gap:5px;transition:all .15s ease;white-space:nowrap}
#vdl-tabs button:hover:not(.active){color:var(--vdl-fg)}
#vdl-tabs button[data-tab="S"]{flex:0 0 auto;padding:6px 11px}
#vdl-tabs button.active{background:var(--vdl-bg);color:var(--vdl-accent);font-weight:600;box-shadow:0 1px 4px rgba(0,0,0,.08)}
#vdl-tabs .count{padding:1px 6px;background:var(--vdl-hover);color:var(--vdl-muted);border-radius:999px;font-size:10.5px;font-weight:600;font-variant-numeric:tabular-nums}
#vdl-tabs button.active .count{background:var(--vdl-accent-soft);color:var(--vdl-accent)}
#vdl-body{flex:1;display:flex;flex-direction:column;padding:12px 14px 14px;overflow:hidden;gap:10px}
#vdl-main,#vdl-settings{flex:1;display:flex;flex-direction:column;gap:10px;overflow:hidden}
#vdl-settings{overflow-y:auto;padding-right:2px}
#vdl-search-wrap{position:relative;display:flex;align-items:center}
.vdl-search-ico{position:absolute;left:10px;color:var(--vdl-muted);pointer-events:none;display:inline-flex}
#vdl-search,#vdl-bulk{width:100%;border-radius:10px;border:1px solid var(--vdl-border);outline:none;background:var(--vdl-surface);color:inherit;box-sizing:border-box;font-size:12.5px;transition:border-color .15s,box-shadow .15s,background .15s,min-height .15s ease}
#vdl-search{padding:8px 28px 8px 30px}
#vdl-search-clear{position:absolute;right:6px;width:20px;height:20px;border:none;border-radius:6px;background:transparent;color:var(--vdl-muted);cursor:pointer;display:none;align-items:center;justify-content:center;font-size:11px}
#vdl-search-clear:hover{background:var(--vdl-hover);color:var(--vdl-fg)}
#vdl-bulk{min-height:42px;height:42px;max-height:110px;padding:8px 11px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;resize:vertical;line-height:1.45}
#vdl-bulk:focus,#vdl-bulk:not(:placeholder-shown){min-height:84px;height:84px}
#vdl-search:focus,#vdl-bulk:focus{border-color:var(--vdl-accent);box-shadow:0 0 0 2px var(--vdl-accent-soft);background:var(--vdl-bg)}
#vdl-bar{display:flex;align-items:center;gap:10px;font-size:12px;color:var(--vdl-muted);padding:0 2px}
#vdl-bar label{display:inline-flex;align-items:center;gap:6px;cursor:pointer;color:var(--vdl-fg);font-weight:500}
#vdl-bar input,#vdl-list input[type="checkbox"]{accent-color:var(--vdl-accent);cursor:pointer;width:14px;height:14px}
#vdl-selinfo{flex:1;font-variant-numeric:tabular-nums}
#vdl-bar .vdl-btn{padding:4px 10px;font-size:11.5px;border-radius:8px}
#vdl-list{flex:1;overflow-y:auto;border-radius:11px;border:1px solid var(--vdl-border);background:var(--vdl-surface);padding:5px}
#vdl-list::-webkit-scrollbar,#vdl-settings::-webkit-scrollbar{width:6px}
#vdl-list::-webkit-scrollbar-thumb,#vdl-settings::-webkit-scrollbar-thumb{background:var(--vdl-border);border-radius:999px}
#vdl-list::-webkit-scrollbar-track,#vdl-settings::-webkit-scrollbar-track{background:transparent}
.vdl-row{display:flex;align-items:center;gap:8px;padding:6px 10px;border-radius:8px;margin:2px 0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;font-variant-numeric:tabular-nums;cursor:pointer;transition:background .12s ease}
.vdl-row:hover{background:var(--vdl-bg)}
.vdl-row.sel{background:var(--vdl-accent-soft);box-shadow:inset 3px 0 0 var(--vdl-accent)}
.vdl-row .vdl-code{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.vdl-inline{flex:1;font:inherit;padding:2px 6px;border-radius:6px;border:1px solid var(--vdl-accent);background:var(--vdl-bg);color:inherit;outline:none}
.vdl-ops{display:flex;gap:2px}
.vdl-row button{background:none;border:none;cursor:pointer;padding:3px 6px;border-radius:6px;opacity:.35;transition:.12s;color:inherit}
.vdl-row:hover button{opacity:.78}
.vdl-row button:hover{opacity:1!important;background:var(--vdl-hover)}
.vdl-empty,.vdl-trunc-hint{padding:26px 14px;text-align:center;color:var(--vdl-muted);font-size:12px}
.vdl-trunc-hint{padding:9px 12px;border-top:1px dashed var(--vdl-border);margin-top:4px}
.vdl-actions{display:grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:8px}
.vdl-btn{padding:8px 12px;border-radius:10px;font-size:12px;font-weight:600;cursor:pointer;border:1px solid var(--vdl-border);background:var(--vdl-surface);color:inherit;display:inline-flex;align-items:center;justify-content:center;gap:5px;transition:all .15s ease;white-space:nowrap}
.vdl-btn:hover:not(:disabled){background:var(--vdl-hover);border-color:var(--vdl-accent);transform:translateY(-1px)}
.vdl-btn:active:not(:disabled){transform:translateY(0)}
.vdl-btn.primary{background:var(--vdl-accent);color:var(--vdl-accent-fg);border-color:var(--vdl-accent)}
.vdl-btn.primary:hover:not(:disabled){background:var(--vdl-accent-hover);border-color:var(--vdl-accent-hover)}
.vdl-btn.danger{color:var(--vdl-danger);border-color:rgba(220,38,38,.25)}
.vdl-btn.danger:hover:not(:disabled){background:var(--vdl-danger-soft);border-color:var(--vdl-danger)}
.vdl-btn:disabled{opacity:.4;cursor:not-allowed;transform:none!important}
.vdl-hint{font-size:11.5px;color:var(--vdl-muted);text-align:center;line-height:1.5}
.vdl-set-card{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 13px;border-radius:12px;border:1px solid var(--vdl-border);background:var(--vdl-surface)}
.vdl-set-card.col{flex-direction:column;align-items:stretch;gap:8px}
.vdl-set-title{font-size:12.5px;font-weight:600;margin-bottom:2px}
.vdl-set-desc{font-size:11.5px;color:var(--vdl-muted);line-height:1.45}
.vdl-section-title{font-size:11px;font-weight:700;color:var(--vdl-muted);letter-spacing:.4px;padding-top:10px;margin-top:2px;border-top:1px solid var(--vdl-border)}
.vdl-section-title:first-child{border-top:none;padding-top:2px;margin-top:0}
.vdl-io-check-row{display:flex;gap:8px;flex-wrap:wrap}
.vdl-io-check{display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;padding:5px 11px;border-radius:8px;border:1px solid var(--vdl-border);background:var(--vdl-bg);transition:border-color .15s;user-select:none}
.vdl-io-check:hover{border-color:var(--vdl-accent)}
.vdl-io-check input,.vdl-io-mode input{accent-color:var(--vdl-accent);cursor:pointer}
.vdl-io-mode{display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12px;padding:4px 2px;color:var(--vdl-fg)}
.vdl-input{padding:7px 10px;border-radius:8px;border:1px solid var(--vdl-border);background:var(--vdl-bg);color:inherit;font-size:12px;outline:none;box-sizing:border-box;width:100%;transition:border-color .15s,box-shadow .15s}
.vdl-input:focus{border-color:var(--vdl-accent);box-shadow:0 0 0 2px var(--vdl-accent-soft)}
.vdl-label{font-size:11.5px;color:var(--vdl-muted);margin-bottom:4px;display:block}
#vdl-test-status{font-size:11.5px;line-height:1.65;padding:9px 11px;border-radius:10px;background:var(--vdl-surface);border:1px solid var(--vdl-border);white-space:pre-wrap;word-break:break-all}
#vdl-test-status:empty{display:none}
#vdl-toast{position:fixed;top:20px;left:50%;transform:translateX(-50%) translateY(-10px);background:var(--vdl-toast-bg);backdrop-filter:blur(12px);color:var(--vdl-toast-fg);padding:8px 18px;border-radius:999px;font-size:12.5px;font-weight:500;z-index:2147483647;opacity:0;transition:opacity .18s ease,transform .2s cubic-bezier(.22,1,.36,1);pointer-events:none;border:1px solid rgba(255,255,255,.12);box-shadow:0 10px 28px rgba(0,0,0,.22);max-width:calc(100vw - 48px);white-space:normal;text-align:center;line-height:1.45;word-break:break-word}
#vdl-toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
`;

  function injectCSS() {
    if (byId('vdl-css')) return;
    const s = document.createElement('style');
    s.id = 'vdl-css';
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  // ===== 5. WebDAV =====
  function buildWebdavUrl(filename) {
    const base = String(syncConfig.url || '').replace(/\/+$/, '');
    if (!base) throw new Error('WebDAV 地址未配置');
    return filename ? `${base}/${filename}` : base;
  }

  function webdav(method, filename, opts = {}) {
    return new Promise((resolve, reject) => {
      let url;
      try { url = buildWebdavUrl(filename); } catch (e) { return reject(e); }
      const headers = Object.assign({}, opts.headers || {});
      if (method === 'GET') {
        if (!headers['Cache-Control']) headers['Cache-Control'] = 'no-cache, no-store';
        if (!headers['Pragma']) headers['Pragma'] = 'no-cache';
      }
      if (syncConfig.user) headers['Authorization'] = 'Basic ' + b64(`${syncConfig.user}:${syncConfig.pass}`);
      if (opts.body != null && !headers['Content-Type']) headers['Content-Type'] = 'application/json; charset=utf-8';
      const req = {
        method, url, headers, timeout: 15000,
        nocache: method === 'GET',
        responseType: method === 'GET' ? 'arraybuffer' : 'text',
        onload: r => {
          let text = '';
          try {
            if (r.response instanceof ArrayBuffer) text = new TextDecoder('utf-8', { fatal: false }).decode(r.response);
            else if (typeof r.response === 'string') text = r.response;
            else if (typeof r.responseText === 'string') text = r.responseText;
          } catch (e) { return reject(new Error('UTF-8 解码失败: ' + e.message)); }
          const result = { status: r.status, text };
          if (opts.accept && opts.accept.includes(r.status)) return resolve(result);
          if (r.status >= 200 && r.status < 300) return resolve(result);
          if (r.status === 404) return reject(new Error('文件不存在'));
          if (r.status === 401) return reject(new Error('认证失败'));
          if (r.status === 403) return reject(new Error('无权限'));
          if (r.status === 405) return reject(new Error('服务器不支持该方法'));
          reject(new Error(`HTTP ${r.status}`));
        },
        onerror: () => reject(new Error('网络错误（可能服务器未启动或跨域被拦）')),
        ontimeout: () => reject(new Error('请求超时'))
      };
      if (opts.body != null) req.data = opts.body;
      GM_xmlhttpRequest(req);
    });
  }

  const webdavGet = filename => webdav('GET', filename).then(r => r.text);

  async function webdavPut(filename, body) {
    const expectedLen = new TextEncoder().encode(body).length;
    await webdav('PUT', filename, { body });
    await sleep(300);
    let text = await webdavGet(filename);
    if (text !== body) {
      console.warn('[vdl] PUT 内容校验失败，重试');
      await webdav('PUT', filename, { body });
      await sleep(300);
      text = await webdavGet(filename);
      const actualLen = new TextEncoder().encode(text).length;
      if (text !== body) throw new Error(`写入校验失败：期望 ${expectedLen} 字节，实际 ${actualLen} 字节`);
    }
  }

  async function webdavPropfindDir() {
    const r = await webdav('PROPFIND', '', {
      headers: { 'Depth': '0', 'Content-Type': 'application/xml; charset=utf-8' },
      body: '<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/></D:prop></D:propfind>',
      accept: [207, 405]
    });
    if (r.status === 405) throw new Error('服务器不支持 PROPFIND');
    return r;
  }

  // ===== 6. 解析 =====
  function parseVideoDirsRecord(text) {
    const obj = safeParseJson(text, VDR_FILE);
    if (!obj || typeof obj !== 'object') throw new Error('不是对象');
    let hasItems = false;
    const set = new Set();
    for (const val of Object.values(obj)) {
      if (!Array.isArray(val) || !val.length) continue;
      hasItems = true;
      for (const name of val) {
        const m = String(name).match(CODE_RE);
        if (m) set.add(m[0].toUpperCase());
      }
    }
    if (!hasItems) throw new Error('缺少有效的目录数组或为空');
    return [...set];
  }

  function parseLtxDownloaded(text) {
    const obj = safeParseJson(text, LTX_DL_FILE);
    let arr;
    if (Array.isArray(obj)) arr = obj;
    else if (obj && typeof obj === 'object') {
      for (const key of ['codes', 'list', 'downloaded', 'data']) {
        if (Array.isArray(obj[key])) { arr = obj[key]; break; }
      }
    }
    if (!arr) throw new Error(`${LTX_DL_FILE} 缺少 codes/list/downloaded/data 数组`);
    if (arr.some(item => typeof item !== 'string')) throw new Error(`${LTX_DL_FILE} 含有非字符串番号`);
    const set = new Set();
    for (const item of arr) { const t = normCode(item); if (t) set.add(t); }
    return [...set];
  }

  // ===== 7. 临时列表 =====
  function getTempLtxList() {
    try {
      const v = JSON.parse(localStorage.getItem(TEMP_KEY));
      if (Array.isArray(v)) return [...new Set(v.filter(item => typeof item === 'string').map(normCode).filter(Boolean))];
    } catch { }
    return [];
  }
  function setTempLtxList(arr) {
    try {
      localStorage.setItem(TEMP_KEY, JSON.stringify([...new Set(arr.filter(v => typeof v === 'string').map(normCode).filter(Boolean))]));
      return true;
    } catch {
      showToast('本地临时列表保存失败');
      return false;
    }
  }
  function addToTempLtxList(code) {
    const c = normCode(code);
    if (!c) return false;
    const temp = getTempLtxList();
    if (temp.includes(c)) return false;
    temp.push(c);
    return setTempLtxList(temp);
  }

  // ===== 8. 链接复制 → ltx-downloaded.json =====
  let ltxWriteQueue = Promise.resolve();
  function serializeLtxWrite(operation) {
    const task = ltxWriteQueue.then(operation);
    ltxWriteQueue = task.catch(() => {});
    return task;
  }

  function buildLtxDownloadedBody(codes) {
    return JSON.stringify({
      generated_at: new Date().toISOString().replace('T', ' ').slice(0, 19),
      total: codes.length,
      codes
    }, null, 2);
  }

  function appendToLtxDownloaded(code) {
    return serializeLtxWrite(async () => {
      if (!syncConfig.url) {
        const added = addToTempLtxList(code);
        return { status: added ? 'temp' : getTempLtxList().includes(normCode(code)) ? 'temp' : 'temp-error', added };
      }
      try {
        let existing = [];
        try {
          const text = await webdavGet(LTX_DL_FILE);
          if (text && text.trim()) existing = parseLtxDownloaded(text);
        } catch (e) { if (e.message !== '文件不存在') throw e; }
        if (existing.includes(code)) return { status: 'exists' };
        existing.push(code);
        await webdavPut(LTX_DL_FILE, buildLtxDownloadedBody(existing));
        return { status: 'added', total: existing.length };
      } catch (e) {
        const added = addToTempLtxList(code);
        return { status: added || getTempLtxList().includes(normCode(code)) ? 'fallback' : 'temp-error', added, error: e.message };
      }
    });
  }

  async function flushTempToNAS() {
    if (!syncConfig.url) return showToast('请先在设置中配置 WebDAV 地址');
    const temp = getTempLtxList();
    if (!temp.length) return showToast('临时列表为空，无需同步');
    if (!confirm(`确定将临时列表（${temp.length} 项）同步到 NAS 的 ${LTX_DL_FILE}？`)) return;
    return serializeLtxWrite(async () => {
      try {
        const pending = getTempLtxList();
        if (!pending.length) return showToast('临时列表已为空，无需同步');
        let existing = [];
        try {
          const text = await webdavGet(LTX_DL_FILE);
          if (text && text.trim()) existing = parseLtxDownloaded(text);
        } catch (e) { if (e.message !== '文件不存在') throw e; }
        const set = new Set(existing);
        const added = pending.filter(c => !set.has(c));
        const merged = [...existing, ...added];
        if (added.length) {
          await webdavPut(LTX_DL_FILE, buildLtxDownloadedBody(merged));
        }
        addItems(KEYS.A, pending);
        if (!setTempLtxList(getTempLtxList().filter(c => !pending.includes(c)))) {
          showToast(`已同步到 NAS，但本地临时列表未能清空；可稍后重新同步`);
          return;
        }
        showToast(added.length
          ? `已同步 ${added.length} 项到 NAS（${LTX_DL_FILE} 共 ${merged.length} 项）`
          : '所有临时番号已存在于 NAS，临时列表已清空');
        refreshPanel();
      } catch (e) {
        showToast(`同步失败：${e.message}`);
      }
    });
  }

  async function autoFlushTempSilent() {
    if (!syncConfig.url || !getTempLtxList().length || syncState.status === 'syncing') return;
    return serializeLtxWrite(async () => {
      try {
        const pending = getTempLtxList();
        if (!pending.length) return;
        let existing = [];
        try {
          const text = await webdavGet(LTX_DL_FILE);
          if (text && text.trim()) existing = parseLtxDownloaded(text);
        } catch (e) { if (e.message !== '文件不存在') throw e; }
        const set = new Set(existing);
        const added = pending.filter(c => !set.has(c));
        const merged = [...existing, ...added];
        if (added.length) {
          await webdavPut(LTX_DL_FILE, buildLtxDownloadedBody(merged));
        }
        addItems(KEYS.A, pending);
        setTempLtxList(getTempLtxList().filter(c => !pending.includes(c)));
        updateSyncUI();
        refreshPanel();
        showToast(`☁️ 已自动同步 ${added.length || pending.length} 项离线暂存到 NAS`);
      } catch { }
    });
  }

  // ===== 9. 测试 / 同步 / 清理 =====
  async function testConnection() {
    const el = byId('vdl-test-status');
    const setStatus = (txt, color) => { if (el) { el.textContent = txt; el.style.color = color || ''; } };
    if (!syncConfig.url) {
      setStatus('❌ 请先填写 WebDAV 地址', '#ef4444');
      return showToast('请先填写 WebDAV 地址');
    }
    if (syncState.status === 'syncing') return showToast('正在同步中，请稍候');

    setStatus('⏳ 测试中，请稍候...');
    const lines = [];
    let ok = 0, fail = 0;

    try { await webdavPropfindDir(); lines.push('✅ WebDAV 目录可访问'); ok++; }
    catch (e) {
      const m = e.message || String(e);
      if (m.includes('PROPFIND')) lines.push(`⚠️ 目录探测不支持 PROPFIND（${m}），继续检查文件`);
      else { lines.push(`❌ WebDAV 目录不可访问：${m}`); setStatus(lines.join('\n'), '#ef4444'); return showToast(`测试失败：${m}`); }
    }

    try {
      const text = await webdavGet(VDR_FILE);
      lines.push(`ℹ️ ${VDR_FILE} 字节数: ${text.length}`);
      try {
        const codes = parseVideoDirsRecord(text);
        if (!codes.length) lines.push(`⚠️ ${VDR_FILE} 解析成功，但未提取到番号`);
        else { lines.push(`✅ ${VDR_FILE}（${codes.length} 项）`); ok++; }
      } catch (e) { lines.push(`❌ ${VDR_FILE} 解析失败：`); lines.push(e.message); fail++; }
    } catch (e) { lines.push(`❌ ${VDR_FILE}：${e.message}`); fail++; }

    try {
      const text = await webdavGet(LTX_DL_FILE);
      lines.push(`ℹ️ ${LTX_DL_FILE} 字节数: ${text.length}`);
      try {
        const codes = text.trim() ? parseLtxDownloaded(text) : [];
        lines.push(`✅ ${LTX_DL_FILE}（${codes.length} 项）`); ok++;
      } catch (e) { lines.push(`❌ ${LTX_DL_FILE} 解析失败：`); lines.push(e.message); fail++; }
    } catch (e) {
      if (e.message === '文件不存在') lines.push(`ℹ️ ${LTX_DL_FILE} 尚不存在（复制链接或点「🔄 同步 NAS」时自动创建）`);
      else { lines.push(`❌ ${LTX_DL_FILE}：${e.message}`); fail++; }
    }

    const temp = getTempLtxList();
    if (temp.length) lines.push(`📝 本地临时列表：${temp.length} 项待同步`);

    const color = fail === 0 ? '' : (ok === 0 ? '#ef4444' : '#f59e0b');
    setStatus(lines.join('\n'), color);
    showToast(fail === 0 ? '连接测试通过' : `连接测试完成：${fail} 项失败`);
  }

  async function syncFromNAS() {
    if (!syncConfig.url) return showToast('请先在设置中配置 WebDAV 地址');
    if (syncState.status === 'syncing') return;
    syncState.status = 'syncing';
    updateSyncUI();

    return serializeLtxWrite(async () => {
      try {
        const [recordText, ltxText] = await Promise.all([
          webdavGet(VDR_FILE),
          webdavGet(LTX_DL_FILE).catch(e => {
            if (e.message === '文件不存在') return null;
            throw e;
          })
        ]);
        const allCodes = parseVideoDirsRecord(recordText);
        const ltxExists = ltxText !== null;
        const nasLtx = (ltxExists && ltxText.trim()) ? parseLtxDownloaded(ltxText) : [];
        const nasSet = new Set(nasLtx);
        const localLtx = getList(KEYS.A);
        const tempLtx = getTempLtxList();

        const mergedLtx = [...new Set([...nasLtx, ...localLtx, ...tempLtx])];
        const pushedCount = mergedLtx.filter(c => !nasSet.has(c)).length;
        const needPut = !ltxExists || pushedCount > 0;

        if (needPut) {
          await webdavPut(LTX_DL_FILE, buildLtxDownloadedBody(mergedLtx));
        }
        if (tempLtx.length > 0) setTempLtxList([]);

        if (!saveStorage(KEYS.A, mergedLtx)) throw new Error('本地 Ltx视频列表保存失败');
        if (!saveStorage(KEYS.B, allCodes)) throw new Error('本地所有视频列表保存失败');

        syncState.status = 'ok';
        syncState.lastSync = Date.now();
        syncState.lastError = '';
        updateSyncUI();

        let msg = `同步完成：所有视频 ${allCodes.length} 项，Ltx视频 ${mergedLtx.length} 项`;
        if (pushedCount > 0) msg += `（已同步 ${pushedCount} 项到 NAS）`;
        showToast(msg);
      } catch (e) {
        syncState.status = 'error';
        syncState.lastError = e.message || String(e);
        updateSyncUI();
        showToast(`同步失败：${syncState.lastError.split('\n')[0]}`);
        const el = byId('vdl-test-status');
        if (el) { el.textContent = `同步失败：\n${syncState.lastError}`; el.style.color = '#ef4444'; }
      }
    });
  }

  let isCleaning = false;
  async function cleanInvalidVideos() {
    if (!syncConfig.url) return showToast('请先在设置中配置 WebDAV 地址');
    if (syncState.status === 'syncing' || isCleaning) return showToast('正在操作中，请稍候');
    isCleaning = true;
    updateSyncUI();

    try {
      const [recordText, ltxText] = await Promise.all([
        webdavGet(VDR_FILE),
        webdavGet(LTX_DL_FILE).catch(e => {
          if (e.message === '文件不存在') return null;
          throw e;
        })
      ]);
      const allCodes = parseVideoDirsRecord(recordText);
      const allSet = new Set(allCodes);
      const ltxExists = ltxText !== null;
      const nasLtx = (ltxExists && ltxText.trim()) ? parseLtxDownloaded(ltxText) : [];
      const localLtx = getList(KEYS.A);

      const invalidLocal = localLtx.filter(c => !inSet(allSet, c));
      const invalidNas = nasLtx.filter(c => !inSet(allSet, c));
      const invalidAll = [...new Set([...invalidLocal, ...invalidNas])];

      if (!invalidAll.length) {
        return showToast(`✅ 所有 Ltx视频均存在于 ${VDR_FILE} 中，无需清理`);
      }

      const preview = invalidAll.slice(0, 15).join('、') + (invalidAll.length > 15 ? ` 等共 ${invalidAll.length} 项` : '');
      if (!confirm(`发现 ${invalidAll.length} 项不存在于 ${VDR_FILE} 的无效番号：\n${preview}\n\n确定从浏览器 Ltx视频 和 NAS 的 ${LTX_DL_FILE} 中删除它们？`)) return;

      const invalidSet = new Set(invalidAll);
      let remainingLocal = getList(KEYS.A).filter(c => !invalidSet.has(c));

      await serializeLtxWrite(async () => {
        if (ltxExists && invalidNas.length > 0) {
          let freshNas = nasLtx;
          try {
            const freshText = await webdavGet(LTX_DL_FILE);
            if (freshText && freshText.trim()) freshNas = parseLtxDownloaded(freshText);
          } catch (e) { if (e.message !== '文件不存在') throw e; }
          await webdavPut(LTX_DL_FILE, buildLtxDownloadedBody(freshNas.filter(c => !invalidSet.has(c))));
        }
        const curLocal = getList(KEYS.A);
        remainingLocal = curLocal.filter(c => !invalidSet.has(c));
        if (remainingLocal.length !== curLocal.length && !saveStorage(KEYS.A, remainingLocal)) {
          throw new Error('本地 Ltx视频列表更新失败');
        }
      });

      updateSyncUI();
      refreshPanel();
      showToast(`🧹 已清理 ${invalidAll.length} 项无效番号（本地剩余 ${remainingLocal.length} 项）`);
    } catch (e) {
      showToast(`清理失败：${e.message.split('\n')[0]}`);
    } finally {
      isCleaning = false;
      updateSyncUI();
    }
  }

  function updateSyncUI() {
    const el = byId('vdl-sync-status');
    if (el) {
      if (syncState.status === 'syncing') { el.textContent = '⏳ 同步中...'; el.style.color = ''; }
      else if (syncState.status === 'error') { el.textContent = `⚠️ 同步失败（本地缓存未受影响）${syncState.lastError ? '：' + syncState.lastError.split('\n')[0] : ''}`; el.style.color = '#f59e0b'; }
      else if (syncState.status === 'ok') { el.textContent = `✅ 上次同步：${new Date(syncState.lastSync).toLocaleString()}`; el.style.color = ''; }
      else { el.textContent = syncConfig.url ? '尚未同步' : '尚未配置 WebDAV'; el.style.color = ''; }
    }
    ['url', 'user', 'pass'].forEach(k => {
      const inp = byId(`vdl-sync-${k}`);
      if (inp && document.activeElement !== inp && inp.value !== syncConfig[k]) inp.value = syncConfig[k];
    });
    const tempEl = byId('vdl-temp-info');
    const tempCount = getTempLtxList().length;
    if (tempEl) {
      tempEl.textContent = tempCount ? `📝 临时列表：${tempCount} 项待同步到 NAS` : '临时列表为空';
      tempEl.style.color = tempCount ? '#f59e0b' : '';
    }
    const fab = byId('vdl-fab');
    if (fab) fab.classList.toggle('has-temp', tempCount > 0);
    const busy = syncState.status === 'syncing' || isCleaning;
    const qSync = byId('vdl-q-sync');
    if (qSync) {
      qSync.disabled = busy;
      qSync.textContent = syncState.status === 'syncing' ? '⏳ 同步中...' : '🔄 同步 NAS';
    }
    const qClean = byId('vdl-q-clean');
    if (qClean) {
      qClean.disabled = busy;
      qClean.textContent = isCleaning ? '⏳ 清理中...' : '🧹 清理无效视频';
    }
  }

  // ===== 10. 管理面板 =====
  let panel = null;
  let tab = 'A';
  let view = [];
  const selected = new Set();
  let lastIdx = null;
  const curKey = () => (tab === 'A' ? KEYS.A : tab === 'B' ? KEYS.B : KEYS.M);
  const $p = s => panel.querySelector(s);

  function buildPanel() {
    if (panel) return panel;
    injectCSS();
    panel = document.createElement('div');
    panel.id = 'vdl-wrap';
    panel.innerHTML = `
      <div id="vdl-panel">
        <div id="vdl-head">
          <h3 class="vdl-head-title">🎬 资源与下载管理</h3>
          <button id="vdl-x" title="关闭 (Esc)" aria-label="关闭"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
        </div>
        <div id="vdl-tabs">
          <button data-tab="A" class="active">🎞️ Ltx视频 <span class="count" id="vdl-ca">0</span></button>
          <button data-tab="B">📁 所有视频 <span class="count" id="vdl-cb">0</span></button>
          <button data-tab="M">🔗 链接板 <span class="count" id="vdl-cm">0</span></button>
          <button data-tab="S">⚙️ 设置</button>
        </div>
        <div id="vdl-body">
          <div id="vdl-main">
            <div id="vdl-search-wrap">
              <span class="vdl-search-ico" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg></span>
              <input id="vdl-search" placeholder="输入关键字搜索过滤...">
              <button type="button" id="vdl-search-clear" title="清空搜索">✕</button>
            </div>
            <div id="vdl-bar">
              <label><input type="checkbox" id="vdl-all"> 全选</label>
              <span id="vdl-selinfo">已选 0 / 0</span>
              <button class="vdl-btn danger" id="vdl-delsel" disabled>删除所选</button>
            </div>
            <div id="vdl-list"></div>
            <textarea id="vdl-bulk" placeholder="批量添加内容（每行一个）..."></textarea>
            <div class="vdl-actions">
              <button class="vdl-btn primary" id="vdl-append">➕ 追加</button>
              <button class="vdl-btn" id="vdl-replace">🔄 覆盖</button>
            </div>
            <div class="vdl-actions">
              <button class="vdl-btn" id="vdl-copyall">📋 复制全部</button>
              <button class="vdl-btn" id="vdl-export">⬇️ 导出</button>
              <button class="vdl-btn danger" id="vdl-clear">🗑️ 清空</button>
            </div>
          </div>
          <div id="vdl-settings" style="display:none;">
            <div class="vdl-section-title">⏳ 自动加载</div>
            <div class="vdl-set-card col">
              <div>
                <div class="vdl-set-title">入库天数上限</div>
                <div class="vdl-set-desc">自动加载到入库超过该天数的影片时停止；填 0 表示不限制</div>
              </div>
              <div>
                <label class="vdl-label">天数（0 = 不限制）</label>
                <input id="vdl-max-age" class="vdl-input" type="number" min="0" step="1" placeholder="0" autocomplete="off">
              </div>
            </div>
            <div class="vdl-section-title">📡 NAS 配置与同步</div>
            <div class="vdl-set-card col">
              <div>
                <div class="vdl-set-title">WebDAV 配置</div>
                <div class="vdl-set-desc">指向存放 ${VDR_FILE} / ${LTX_DL_FILE} 的目录</div>
              </div>
              <div>
                <label class="vdl-label">WebDAV 目录 URL</label>
                <input id="vdl-sync-url" class="vdl-input" placeholder="${DEFAULT_WEBDAV_URL}" autocomplete="off">
              </div>
              <div style="display:flex; gap:8px;">
                <div style="flex:1;"><label class="vdl-label">用户名（可选）</label><input id="vdl-sync-user" class="vdl-input" placeholder="留空表示匿名" autocomplete="off" data-lpignore="true" data-1p-ignore data-bwignore></div>
                <div style="flex:1;"><label class="vdl-label">密码（可选）</label><input id="vdl-sync-pass" class="vdl-input" type="password" placeholder="留空表示匿名" autocomplete="off" data-lpignore="true" data-1p-ignore data-bwignore></div>
              </div>
            </div>
            <div class="vdl-actions">
              <button class="vdl-btn" id="vdl-sync-test">🧪 测试连接</button>
            </div>
            <div id="vdl-test-status"></div>
            <div class="vdl-hint" id="vdl-sync-status" style="text-align:left;"></div>

            <div class="vdl-section-title">📝 离线暂存列表</div>
            <div class="vdl-set-card col">
              <div>
                <div class="vdl-set-title">复制链接 / 添加到下载时写入 ${LTX_DL_FILE}</div>
                <div class="vdl-set-desc">NAS 可达时直接写入；不可达时暂存到本地，回到局域网后会自动补传或点下方按钮同步</div>
              </div>
              <div class="vdl-hint" id="vdl-temp-info" style="text-align:left;"></div>
            </div>
            <div class="vdl-actions">
              <button class="vdl-btn primary" id="vdl-flush-temp">☁️ 同步临时列表到 NAS</button>
              <button class="vdl-btn danger" id="vdl-clear-temp">🗑️ 清空临时列表</button>
            </div>

            <div class="vdl-section-title">📦 数据备份与恢复</div>
            <div class="vdl-set-card col">
              <div>
                <div class="vdl-set-title">选择要操作的数据</div>
                <div class="vdl-set-desc">每次只针对勾选的数据，且始终只生成或读取一个文件</div>
              </div>
              <div class="vdl-io-check-row">
                <label class="vdl-io-check"><input type="checkbox" id="vdl-io-a" checked> Ltx视频</label>
                <label class="vdl-io-check"><input type="checkbox" id="vdl-io-b" checked> 所有视频</label>
                <label class="vdl-io-check"><input type="checkbox" id="vdl-io-m" checked> 链接板</label>
              </div>
            </div>
            <div class="vdl-set-card col" style="gap:4px;">
              <div class="vdl-set-title">导入模式</div>
              <label class="vdl-io-mode"><input type="radio" name="vdl-io-mode" value="merge" checked> 追加合并（保留现有数据，自动去重）</label>
              <label class="vdl-io-mode"><input type="radio" name="vdl-io-mode" value="replace"> 覆盖替换（清空所选列表后写入）</label>
            </div>
            <div class="vdl-actions">
              <button class="vdl-btn primary" id="vdl-io-export">⬇️ 导出所选</button>
              <button class="vdl-btn primary" id="vdl-io-import">⬆️ 导入文件</button>
            </div>
            <input type="file" id="vdl-io-file" accept=".json,application/json" style="display:none">
          </div>
        </div>
      </div>`;
    document.body.appendChild(panel);

    $p('#vdl-x').onclick = () => togglePanel(false);
    panel.querySelectorAll('#vdl-tabs button').forEach(b => {
      b.onclick = () => {
        tab = b.dataset.tab;
        selected.clear();
        lastIdx = null;
        panel.querySelectorAll('#vdl-tabs button').forEach(x => x.classList.toggle('active', x === b));
        const isSet = tab === 'S';
        $p('#vdl-main').style.display = isSet ? 'none' : 'flex';
        $p('#vdl-settings').style.display = isSet ? 'flex' : 'none';
        refreshPanel();
      };
    });

    let searchTimer;
    const searchInp = $p('#vdl-search');
    const searchClear = $p('#vdl-search-clear');
    searchInp.oninput = () => {
      searchClear.style.display = searchInp.value ? 'inline-flex' : 'none';
      clearTimeout(searchTimer);
      searchTimer = setTimeout(renderList, 150);
    };
    searchClear.onclick = () => {
      searchInp.value = '';
      searchClear.style.display = 'none';
      clearTimeout(searchTimer);
      renderList();
      searchInp.focus();
    };

    $p('#vdl-main').addEventListener('click', handleMainClick);
    $p('#vdl-main').addEventListener('change', e => {
      if (e.target.id !== 'vdl-all') return;
      if (e.target.checked) view.forEach(c => selected.add(c)); else selected.clear();
      lastIdx = null;
      syncSelection();
    });

    $p('#vdl-settings').addEventListener('change', handleSettingsChange);
    $p('#vdl-settings').addEventListener('click', handleSettingsClick);
    $p('#vdl-io-file').onchange = handleImportFile;

    makeDraggable(panel, $p('#vdl-head'));
    return panel;
  }

  function handleMainClick(e) {
    const row = e.target.closest('.vdl-row');
    if (row) {
      if (e.target.classList.contains('vdl-inline')) return;
      const code = row.dataset.c;
      const op = e.target.closest('.vdl-row button');
      if (op) {
        if (op.classList.contains('copy')) {
          if (!rawWriteText) return showToast('当前环境不支持剪贴板写入');
          rawWriteText(code)
            .then(() => showToast('📋 已复制到剪贴板'))
            .catch(err => showToast(`复制失败：${err.message || '请检查剪贴板权限'}`));
        } else if (op.classList.contains('del')) {
          if (!saveStorage(curKey(), getList(curKey()).filter(c => c !== code))) return;
          selected.delete(code);
        } else if (op.classList.contains('edit')) {
          startInlineEdit(row);
        }
        return;
      }
      const cb = row.querySelector('.vdl-cb');
      const on = e.target === cb ? cb.checked : !selected.has(code);
      const i = +row.dataset.i;
      if (e.shiftKey && lastIdx !== null) {
        const [a, b] = [Math.min(lastIdx, i), Math.max(lastIdx, i)];
        for (let k = a; k <= b; k++) on ? selected.add(view[k]) : selected.delete(view[k]);
      } else {
        on ? selected.add(code) : selected.delete(code);
      }
      lastIdx = i;
      syncSelection();
      return;
    }
    const btn = e.target.closest('button[id]');
    if (btn) handleMainAction(btn.id);
  }

  function handleMainAction(id) {
    if (id === 'vdl-delsel') {
      if (!selected.size || !confirm(`确定删除所选 ${selected.size} 项？`)) return;
      if (!saveStorage(curKey(), getList(curKey()).filter(c => !selected.has(c)))) return;
      selected.clear(); lastIdx = null;
      showToast('删除成功');
    } else if (id === 'vdl-append') {
      const val = $p('#vdl-bulk').value;
      const items = tab === 'M' ? parseLinks(val) : parseCodes(val);
      if (!items.length) return showToast('请输入有效内容');
      const n = addItems(curKey(), items);
      if (n < 0) return;
      $p('#vdl-bulk').value = '';
      showToast(n ? `成功追加 ${n} 项` : '内容已全部存在');
    } else if (id === 'vdl-replace') {
      const val = $p('#vdl-bulk').value;
      const items = tab === 'M' ? parseLinks(val) : parseCodes(val);
      if (!items.length && !confirm('内容为空，确定清空列表？')) return;
      const uniq = tab === 'M' ? [...new Set(items.map(norm).filter(Boolean))] : [...new Set(items.map(normCode).filter(Boolean))];
      if (!saveStorage(curKey(), uniq)) return;
      $p('#vdl-bulk').value = '';
      selected.clear();
      showToast(`已覆盖更新 ${uniq.length} 项`);
    } else if (id === 'vdl-copyall') {
      const list = getList(curKey());
      if (!list.length) return showToast('列表为空');
      if (!rawWriteText) return showToast('当前环境不支持剪贴板写入');
      rawWriteText(list.join('\n'))
        .then(() => showToast(`已复制 ${list.length} 项到剪贴板`))
        .catch(e => showToast(`复制失败：${e.message || '请检查剪贴板权限'}`));
    } else if (id === 'vdl-export') {
      const list = getList(curKey());
      if (!list.length) return showToast('列表为空');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([list.join('\n')], { type: 'text/plain' }));
      a.download = `vdl_${tab}_${new Date().toISOString().slice(0, 10)}.txt`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } else if (id === 'vdl-clear') {
      if (!confirm('确定清空当前列表？')) return;
      if (!saveStorage(curKey(), [])) return;
      selected.clear();
      showToast('已清空');
    }
  }

  function handleSettingsChange(e) {
    const t = e.target;
    switch (t.id) {
      case 'vdl-sync-url':
        syncConfig.url = norm(t.value) || DEFAULT_WEBDAV_URL;
        saveSyncConfig(); updateSyncUI(); break;
      case 'vdl-sync-user':
        syncConfig.user = norm(t.value); saveSyncConfig(); break;
      case 'vdl-sync-pass':
        syncConfig.pass = t.value; saveSyncConfig(); break;
      case 'vdl-max-age':
        settings.maxAgeDays = Math.max(0, Math.floor(Number(t.value) || 0));
        t.value = settings.maxAgeDays || '';
        filterCtrl.endReason = '';
        saveSettings(); break;
    }
  }

  function handleSettingsClick(e) {
    const btn = e.target.closest('button[id]');
    if (!btn) return;
    const id = btn.id;
    if (id === 'vdl-sync-test') testConnection();
    else if (id === 'vdl-flush-temp') flushTempToNAS();
    else if (id === 'vdl-clear-temp') {
      if (!getTempLtxList().length) return showToast('临时列表已为空');
      if (!confirm('确定清空本地临时列表？此操作不会影响 NAS。')) return;
      if (!setTempLtxList([])) return;
      updateSyncUI();
      showToast('临时列表已清空');
    }
    else if (id === 'vdl-io-export') doExport();
    else if (id === 'vdl-io-import') doImport();
  }

  const getIOSelection = () => ({
    A: !!$p('#vdl-io-a').checked,
    B: !!$p('#vdl-io-b').checked,
    M: !!$p('#vdl-io-m').checked
  });

  function doExport() {
    const sel = getIOSelection();
    if (!sel.A && !sel.B && !sel.M) return showToast('请至少勾选一项要导出的数据');
    const data = { app: 'vdl', version: 1, exportedAt: new Date().toISOString(), data: {} };
    if (sel.A) data.data.A = getList(KEYS.A);
    if (sel.B) data.data.B = getList(KEYS.B);
    if (sel.M) data.data.M = getList(KEYS.M);
    const tag = ['A', 'B', 'M'].filter(k => sel[k]).join('');
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `vdl_backup_${tag}_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('导出成功');
  }

  function doImport() {
    const sel = getIOSelection();
    if (!sel.A && !sel.B && !sel.M) return showToast('请至少勾选一项要导入的数据');
    $p('#vdl-io-file').click();
  }

  async function handleImportFile(e) {
    const input = e.target;
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    const sel = getIOSelection();
    if (!sel.A && !sel.B && !sel.M) return showToast('请至少勾选一项要导入的数据');

    let text;
    try { text = await file.text(); } catch { return showToast('文件读取失败'); }
    let parsed;
    try { parsed = safeParseJson(text, 'import'); } catch (err) { return showToast(`文件格式错误：${err.message.split('\n')[0]}`); }
    if (!parsed || typeof parsed !== 'object') return showToast('文件格式错误：内容无效');

    const payload = (parsed.data && typeof parsed.data === 'object') ? parsed.data : parsed;
    const modeEl = panel.querySelector('input[name="vdl-io-mode"]:checked');
    const mode = modeEl ? modeEl.value : 'merge';
    const keyMap = { A: KEYS.A, B: KEYS.B, M: KEYS.M };
    const nameMap = { A: 'Ltx视频', B: '所有视频', M: '链接板' };
    const parts = [], skipped = [];

    for (const k of ['A', 'B', 'M']) {
      if (!sel[k]) continue;
      if (!Object.prototype.hasOwnProperty.call(payload, k)) { skipped.push(nameMap[k]); continue; }
      const raw = payload[k];
      if (!Array.isArray(raw)) { skipped.push(nameMap[k]); continue; }
      const items = raw.filter(s => typeof s === 'string').map(s => k === 'M' ? norm(s) : normCode(s)).filter(Boolean);
      if (mode === 'replace') {
        const uniq = [...new Set(items)];
        if (!saveStorage(keyMap[k], uniq)) { skipped.push(`${nameMap[k]}（保存失败）`); continue; }
        parts.push(`${nameMap[k]}(覆盖${uniq.length})`);
      } else {
        const added = addItems(keyMap[k], items);
        if (added < 0) { skipped.push(`${nameMap[k]}（保存失败）`); continue; }
        parts.push(`${nameMap[k]}(+${added})`);
      }
    }
    if (!parts.length) {
      return showToast(skipped.some(item => item.includes('保存失败'))
        ? `导入失败：${skipped.join('、')}`
        : '未导入：文件中缺少所选数据');
    }
    let msg = `${skipped.length ? '导入部分完成' : '导入完成'}（${mode === 'replace' ? '覆盖' : '追加'}）：${parts.join('，')}`;
    if (skipped.length) msg += `；未处理：${skipped.join('、')}`;
    showToast(msg);
    refreshPanel();
  }

  function startInlineEdit(row) {
    const old = row.dataset.c;
    const span = row.querySelector('.vdl-code');
    if (!span) return;
    const inp = document.createElement('input');
    inp.className = 'vdl-inline';
    inp.value = old;
    span.replaceWith(inp);
    inp.focus();
    inp.select();
    let done = false;
    const commit = ok => {
      if (done) return;
      done = true;
      const t = tab === 'M' ? norm(inp.value) : normCode(inp.value);
      if (ok && t && t !== old) {
        const key = curKey();
        const l = [...getList(key)];
        if (l.includes(t)) { showToast('内容已存在'); return renderList(); }
        const idx = l.indexOf(old);
        if (idx >= 0) {
          l[idx] = t;
          const wasSelected = selected.has(old);
          if (!saveStorage(key, l)) return renderList();
          if (wasSelected) { selected.delete(old); selected.add(t); }
          showToast('已更新');
          return;
        }
      }
      renderList();
    };
    inp.onkeydown = e => {
      if (e.key === 'Enter') commit(true);
      else if (e.key === 'Escape') { e.stopPropagation(); commit(false); }
    };
    inp.onblur = () => commit(true);
  }

  function syncSelection() {
    if (!panel) return;
    panel.querySelectorAll('#vdl-list .vdl-row').forEach(r => {
      const on = selected.has(r.dataset.c);
      r.classList.toggle('sel', on);
      const cb = r.querySelector('.vdl-cb');
      if (cb) cb.checked = on;
    });
    const total = view.length, n = selected.size;
    const all = $p('#vdl-all');
    if (all) {
      all.checked = total > 0 && n === total;
      all.indeterminate = n > 0 && n < total;
    }
    $p('#vdl-selinfo').textContent = `已选 ${n} / ${total}`;
    $p('#vdl-delsel').disabled = n === 0;
  }

  function updateCounts() {
    if (!panel) return;
    $p('#vdl-ca').textContent = getList(KEYS.A).length;
    $p('#vdl-cb').textContent = getList(KEYS.B).length;
    $p('#vdl-cm').textContent = getList(KEYS.M).length;
  }

  function renderList() {
    if (!panel || tab === 'S') return;
    updateCounts();
    const list = getList(curKey());
    const q = norm($p('#vdl-search').value || '').toLowerCase();
    view = q ? list.filter(c => c.toLowerCase().includes(q)) : list;
    if (selected.size) {
      const vs = new Set(view);
      for (const c of selected) if (!vs.has(c)) selected.delete(c);
    }
    const box = $p('#vdl-list');
    if (!view.length) {
      box.innerHTML = `<div class="vdl-empty">${list.length ? '无匹配结果' : '列表为空'}</div>`;
    } else {
      const rows = view.slice(0, MAX_ROWS).map((c, i) =>
        `<div class="vdl-row" data-c="${esc(c)}" data-i="${i}"><input type="checkbox" class="vdl-cb"><span class="vdl-code">${esc(c)}</span><div class="vdl-ops"><button class="copy" title="复制">📋</button><button class="edit" title="编辑">✏️</button><button class="del" title="删除">✕</button></div></div>`
      ).join('');
      const trunc = view.length > MAX_ROWS
        ? `<div class="vdl-trunc-hint">仅展示前 ${MAX_ROWS} 项（共 ${view.length} 项），请输入关键字过滤</div>`
        : '';
      box.innerHTML = rows + trunc;
    }
    syncSelection();
  }

  function updateSettingsUI() {
    updateCounts();
    if (!panel) return;
    const ageInp = byId('vdl-max-age');
    if (ageInp && document.activeElement !== ageInp) ageInp.value = settings.maxAgeDays || '';
    updateSyncUI();
  }

  function refreshPanel() {
    if (!panel) return;
    if (tab === 'S') updateSettingsUI(); else renderList();
  }

  function togglePanel(force) {
    const p = buildPanel();
    const isOpen = p.classList.contains('open');
    const show = typeof force === 'boolean' ? force : !isOpen;
    if (show) {
      if (p.style.left) {
        p.style.left = Math.min(Math.max(parseFloat(p.style.left) || 0, 8), Math.max(8, window.innerWidth - 100)) + 'px';
        p.style.top = Math.min(Math.max(parseFloat(p.style.top) || 0, 8), Math.max(8, window.innerHeight - 100)) + 'px';
      }
      p.style.display = 'block';
      refreshPanel();
      requestAnimationFrame(() => p.classList.add('open'));
    } else {
      p.classList.remove('open');
      p.style.display = 'none';
    }
  }

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && panel && panel.classList.contains('open')) {
      if (document.activeElement && document.activeElement.classList.contains('vdl-inline')) return;
      togglePanel(false);
    }
  });
  document.addEventListener('pointerdown', e => {
    if (!panel || !panel.classList.contains('open')) return;
    if (panel.contains(e.target) || e.target.closest?.('#vdl-fab')) return;
    togglePanel(false);
  });

  // ===== 11. 页面事件 =====
  const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const rawWriteText = navigator.clipboard && typeof navigator.clipboard.writeText === 'function'
    ? navigator.clipboard.writeText.bind(navigator.clipboard)
    : null;
  const recentCaptures = new Map();
  let lastClickedCard = { code: '', time: 0 };
  let lastDialogCardCode = '';

  function getCardCodeFromEl(el) {
    const card = el && el.closest && el.closest(ITEM_SELECTOR);
    if (card) {
      const dc = normCode(card.getAttribute('data-code') || '');
      if (CODE_START_RE.test(dc)) return dc;
      const span = card.querySelector('button.code > span');
      const raw = span ? (span.getAttribute('data-raw') || span.textContent.replace(/^\[.*?\]/, '')) : '';
      const t = normCode(raw);
      return CODE_START_RE.test(t) ? t : '';
    }
    const dialog = el && el.closest && el.closest('[role="dialog"], .modal, .dialog');
    if (dialog) {
      const dc = normCode(dialog.getAttribute('data-code') || '');
      if (CODE_START_RE.test(dc)) return dc;
      const head = dialog.querySelector('[data-code], .code, h1, h2, h3, .title');
      const fromHead = extractCode((head && (head.getAttribute('data-code') || head.textContent)) || dialog.getAttribute('aria-label') || '');
      if (fromHead) return fromHead;
      return lastDialogCardCode;
    }
    return '';
  }

  function markCaptured(key) {
    if (!key) return false;
    const now = Date.now();
    for (const [k, ts] of recentCaptures) {
      if (now - ts > 1500) recentCaptures.delete(k);
    }
    const prev = recentCaptures.get(key);
    if (prev && now - prev < 1500) return false;
    recentCaptures.set(key, now);
    return true;
  }

  function wasRecentlyCaptured(key) {
    const ts = key && recentCaptures.get(key);
    return !!(ts && Date.now() - ts < 1500);
  }

  function getRecentClickedCode() {
    return (lastClickedCard.code && Date.now() - lastClickedCard.time < 2500) ? lastClickedCard.code : '';
  }

  function getSelectionOrActiveText() {
    const sel = window.getSelection ? window.getSelection().toString() : '';
    if (sel) return sel;
    const active = document.activeElement;
    if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT') && typeof active.value === 'string') {
      const start = active.selectionStart, end = active.selectionEnd;
      if (typeof start === 'number' && typeof end === 'number' && end > start) {
        return active.value.slice(start, end);
      }
      return active.value;
    }
    return '';
  }

  function patchClipboardWriteText(target) {
    if (!target || typeof target.writeText !== 'function' || target.writeText.__vdlPatched) return;
    const orig = target.writeText;
    const wrapped = function (text) {
      const str = String(text == null ? '' : text);
      const hintCode = getRecentClickedCode();
      const res = orig.apply(this, arguments);
      if (LINK_RE.test(str)) {
        Promise.resolve(res).then(
          () => handleCapturedText(str, hintCode),
          () => handleCapturedText(str, hintCode)
        );
      }
      return res;
    };
    wrapped.__vdlPatched = true;
    try { target.writeText = wrapped; } catch { }
  }

  patchClipboardWriteText(pageWin.Clipboard && pageWin.Clipboard.prototype);
  patchClipboardWriteText(pageWin.navigator && pageWin.navigator.clipboard);
  if (window !== pageWin) {
    patchClipboardWriteText(window.Clipboard && window.Clipboard.prototype);
    patchClipboardWriteText(navigator.clipboard);
  }

  if (pageWin.Document && pageWin.Document.prototype && typeof pageWin.Document.prototype.execCommand === 'function' && !pageWin.Document.prototype.execCommand.__vdlPatched) {
    const origExec = pageWin.Document.prototype.execCommand;
    const wrappedExec = function (cmd) {
      const isCopy = String(cmd || '').toLowerCase() === 'copy';
      const preText = isCopy ? getSelectionOrActiveText() : '';
      const ok = origExec.apply(this, arguments);
      if (isCopy && ok) {
        const txt = preText || getSelectionOrActiveText();
        if (txt && LINK_RE.test(txt)) handleCapturedText(txt, getRecentClickedCode());
      }
      return ok;
    };
    wrappedExec.__vdlPatched = true;
    try { pageWin.Document.prototype.execCommand = wrappedExec; } catch { }
  }

  document.addEventListener('copy', e => {
    const text = getSelectionOrActiveText() || (e.clipboardData && e.clipboardData.getData('text')) || '';
    if (text && LINK_RE.test(text)) handleCapturedText(text, getRecentClickedCode());
  }, true);

  const isOwnUI = n => !!(n && (n.nodeType === 1 ? n : n.parentElement))?.closest('#vdl-wrap,#vdl-fab,#vdl-toast,#vdl-quickbar,#vdl-filter-bar,.vdl-mark-done');

  document.addEventListener('click', e => {
    if (!e.isTrusted || isOwnUI(e.target)) return;
    const btn = e.target.closest('button, a');
    if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true'
      || btn.classList.contains('code') || btn.classList.contains('more-btn')) return;
    const cardCode = getCardCodeFromEl(btn);
    if (btn.classList.contains('copy-multi')) {
      if (cardCode) lastDialogCardCode = cardCode;
      return;
    }
    const directText = btn.getAttribute('href') || btn.getAttribute('data-clipboard-text') || btn.getAttribute('title') || btn.textContent || '';
    if (LINK_RE.test(directText)) {
      handleCapturedText(directText, cardCode);
      return;
    }
    const title = btn.getAttribute('title') || '';
    const label = `${btn.textContent || ''} ${btn.getAttribute('aria-label') || ''} ${title}`;
    const isCopyLinkBtn = btn.classList.contains('copy-btn') || btn.classList.contains('copy-act')
      || /复制\s*(ed2k|磁力|magnet)/i.test(label);
    const isAddDownloadBtn = (btn.classList.contains('add-btn') || btn.classList.contains('add-act')
      || /添加到下载/i.test(label)) && !/请先设置下载方式/.test(title);
    if ((isCopyLinkBtn || isAddDownloadBtn) && cardCode) {
      lastClickedCard = { code: cardCode, time: Date.now() };
      setTimeout(() => {
        if (!wasRecentlyCaptured(cardCode)) handleCapturedCodeFallback(cardCode);
      }, 450);
    }
  }, true);

  async function processCapturedCode(code) {
    const c = normCode(code);
    if (!c) return { changed: false, nasToastShown: false };
    recentCaptures.set(c, Date.now());
    const aAdded = addItems(KEYS.A, [c]);
    let bAdded = 0;
    if (!inSet(getSet(KEYS.B), c)) {
      const r = addItems(KEYS.B, [c]);
      if (r < 0) return { changed: false, nasToastShown: false };
      bAdded = r;
    }
    if (aAdded < 0) return { changed: false, nasToastShown: false };
    const changed = (aAdded + bAdded) > 0;
    const res = await appendToLtxDownloaded(c);
    let nasToastShown = false;
    if (res.status === 'added') { showToast(`📝 ${c} 已添加到 ${LTX_DL_FILE}`); nasToastShown = true; }
    else if (res.status === 'exists') { showToast(`ℹ️ ${c} 已存在于 ${LTX_DL_FILE}`); nasToastShown = true; }
    else if (res.status === 'fallback') { showToast(`⚠️ NAS 写入失败，${c} 已暂存本地${res.error ? '（' + res.error + '）' : ''}`); nasToastShown = true; }
    else if (res.status === 'temp') { showToast(`📴 ${c} 已暂存本地（回到局域网后可同步）`); nasToastShown = true; }
    else if (res.status === 'temp-error') { showToast(`❌ ${c} 暂存失败，请检查本地存储空间`); nasToastShown = true; }
    updateSyncUI();
    return { changed, nasToastShown };
  }

  async function handleCapturedCodeFallback(code) {
    if (!markCaptured(normCode(code))) return;
    const { changed, nasToastShown } = await processCapturedCode(code);
    if (changed && !nasToastShown) showToast(`🔗 ${code} 已自动同步到管理中心`);
  }

  async function handleCapturedText(text, fallbackCode) {
    const links = parseLinks(text);
    if (!links.length) return;
    let changed = false;
    let nasToastShown = false;
    const freshLinks = links.filter(link => markCaptured(link));
    if (!freshLinks.length) return;

    const boardAdded = addItems(KEYS.M, freshLinks);
    if (boardAdded > 0) changed = true;
    else if (boardAdded < 0) return;

    const seenCodes = new Set();
    for (const link of freshLinks) {
      const code = extractCode(link) || (fallbackCode ? normCode(fallbackCode) : null);
      if (!code || seenCodes.has(code)) continue;
      seenCodes.add(code);
      const res = await processCapturedCode(code);
      if (res.changed) changed = true;
      if (res.nasToastShown) nasToastShown = true;
    }
    if (changed && !nasToastShown) showToast('🔗 已自动同步到管理中心');
  }

  // ===== 12. 初始化 UI =====
  function initUI() {
    injectCSS();
    if (!byId('vdl-fab')) {
      const fab = document.createElement('div');
      fab.id = 'vdl-fab';
      fab.innerHTML = `🎬<span class="vdl-fab-dot" aria-hidden="true"></span>`;
      fab.title = '打开管理中心';
      fab.classList.toggle('has-temp', getTempLtxList().length > 0);
      fab.onclick = () => togglePanel();
      document.body.appendChild(fab);
    }
    if (!byId('vdl-quickbar')) {
      const bar = document.createElement('div');
      bar.id = 'vdl-quickbar';
      bar.innerHTML = `
        <button type="button" class="vdl-quick-item vdl-quick-btn" id="vdl-q-sync" title="同步浏览器与 NAS 数据">🔄 同步 NAS</button>
        <button type="button" class="vdl-quick-item vdl-quick-btn danger" id="vdl-q-clean" title="清理不存在于 NAS 记录中的无效番号">🧹 清理无效视频</button>
        <label class="vdl-quick-item"><input type="checkbox" id="vdl-q-hide"><span class="vdl-qdot" aria-hidden="true"></span><span>🙈 隐藏已下载</span><span class="vdl-qbadge" id="vdl-hide-count"></span></label>
        <label class="vdl-quick-item"><input type="checkbox" id="vdl-q-swap"><span class="vdl-qdot" aria-hidden="true"></span><span>✨ 只看可替换</span><span class="vdl-qbadge" id="vdl-swap-count"></span></label>`;
      bar.querySelector('#vdl-q-sync').onclick = () => syncFromNAS();
      bar.querySelector('#vdl-q-clean').onclick = () => cleanInvalidVideos();
      bar.querySelector('#vdl-q-hide').onchange = e => {
        settings.hideDone = e.target.checked;
        if (settings.hideDone) settings.onlySwap = false;
        saveSettings();
      };
      bar.querySelector('#vdl-q-swap').onchange = e => {
        settings.onlySwap = e.target.checked;
        if (settings.onlySwap) settings.hideDone = false;
        saveSettings();
      };
      document.body.appendChild(bar);
      updateSyncUI();
    }
    if (!byId('vdl-filter-bar')) {
      const fbar = document.createElement('div');
      fbar.id = 'vdl-filter-bar';
      fbar.innerHTML = `
        <span class="vdl-fstatus" aria-hidden="true"><span class="vdl-spin"></span><span class="vdl-dot"></span></span>
        <span class="vdl-fmeta" id="vdl-f-info"></span>
        <button type="button" class="vdl-fbtn" id="vdl-f-toggle">⏸ 暂停</button>
        <button type="button" class="vdl-fbtn" id="vdl-f-prev">⬆️ 上一批</button>
        <button type="button" class="vdl-fbtn" id="vdl-f-next">⬇️ 下一批</button>
        <button type="button" class="vdl-fbtn" id="vdl-f-clear">🗑️ 清空保留</button>`;
      fbar.querySelector('#vdl-f-toggle').onclick = () => {
        if (filterCtrl.paused) {
          filterCtrl.paused = false;
          updateFilterBar();
          if (shouldAutoLoad()) scheduleAutoLoad(0);
          else showToast('已恢复自动滚动加载');
        } else {
          stopAutoLoad(true);
          showToast('已暂停自动加载');
        }
      };
      fbar.querySelector('#vdl-f-prev').onclick = async () => {
        const res = await triggerBatchLoad('prev');
        if (!res.loaded && res.reason === 'timeout') showToast('暂无更多上一批内容');
      };
      fbar.querySelector('#vdl-f-next').onclick = async () => {
        const res = await triggerBatchLoad('next');
        if (!res.loaded && res.reason === 'timeout') {
          filterCtrl.autoEnded = true;
          updateFilterBar();
          showToast('✅ 已加载至列表末尾');
        }
      };
      fbar.querySelector('#vdl-f-clear').onclick = () => {
        clearSwapArchive();
        applyHighlight();
        showToast('已清空前序保留的可替换卡片');
      };
      document.body.appendChild(fbar);
    }
  }

  function updateQuickBar() {
    const h = byId('vdl-q-hide'), s = byId('vdl-q-swap');
    if (h) {
      h.checked = settings.hideDone;
      h.closest('.vdl-quick-item')?.classList.toggle('active', settings.hideDone);
    }
    if (s) {
      s.checked = settings.onlySwap;
      s.closest('.vdl-quick-item')?.classList.toggle('active', settings.onlySwap);
    }
    const hc = byId('vdl-hide-count');
    if (hc) hc.textContent = settings.hideDone ? `${stats.hidden}` : '';
    const sc = byId('vdl-swap-count');
    if (sc) sc.textContent = settings.onlySwap ? `${stats.swapShown}` : '';
  }

  function updateFilterBar() {
    const fbar = byId('vdl-filter-bar');
    if (!fbar) return;
    const show = isFilterActive() && hasWaterfallSentinel();
    fbar.style.display = show ? 'flex' : 'none';
    if (!show) return;

    fbar.dataset.state = (filterCtrl.autoRunning || filterCtrl.loading)
      ? 'loading'
      : filterCtrl.autoEnded ? 'done' : filterCtrl.paused ? 'paused' : 'idle';

    const info = byId('vdl-f-info');
    const toggleBtn = byId('vdl-f-toggle');
    const prevBtn = byId('vdl-f-prev');
    const nextBtn = byId('vdl-f-next');
    const clearBtn = byId('vdl-f-clear');

    if (info) {
      if (filterCtrl.autoRunning || filterCtrl.loading) {
        info.textContent = `自动加载中（已查 ${filterCtrl.batchesLoaded} 批）· 共 ${stats.swapShown} 个可替换`;
      } else if (filterCtrl.autoEnded) {
        info.textContent = filterCtrl.endReason === 'age' ? `已到 ${settings.maxAgeDays} 天前 · 共发现 ${stats.swapShown} 个可替换` : `已到底部 · 共发现 ${stats.swapShown} 个可替换`;
      } else {
        const detail = stats.swapArchived ? `（保留 ${stats.swapArchived} + 当前 ${stats.swapLive}）` : '';
        info.textContent = `${filterCtrl.paused ? '已暂停 · ' : ''}共 ${stats.swapShown} 个可替换${detail}`;
      }
    }

    if (toggleBtn) {
      const resumeState = filterCtrl.paused;
      toggleBtn.style.display = filterCtrl.autoEnded ? 'none' : '';
      toggleBtn.textContent = resumeState ? '▶️ 继续加载' : '⏸ 暂停';
      toggleBtn.classList.toggle('primary', resumeState);
    }

    if (prevBtn) {
      prevBtn.style.display = 'none';
      prevBtn.disabled = filterCtrl.loading || filterCtrl.autoRunning;
    }
    if (nextBtn) {
      nextBtn.style.display = filterCtrl.autoEnded ? 'none' : '';
      nextBtn.disabled = filterCtrl.loading || filterCtrl.autoRunning;
    }
    if (clearBtn) {
      clearBtn.style.display = (settings.onlySwap && stats.swapArchived > 0) ? '' : 'none';
    }
  }

  let toastTimer;
  function showToast(msg) {
    injectCSS();
    let el = byId('vdl-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'vdl-toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    requestAnimationFrame(() => el.classList.add('show'));
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
  }

  function makeDraggable(wrap, handle) {
    let drag = false, sx, sy, ox, oy;
    handle.onpointerdown = e => {
      if (e.target.closest('#vdl-x')) return;
      const r = wrap.getBoundingClientRect();
      ox = r.left; oy = r.top; sx = e.clientX; sy = e.clientY;
      wrap.style.left = ox + 'px'; wrap.style.top = oy + 'px';
      wrap.style.right = 'auto'; wrap.style.bottom = 'auto';
      drag = true;
      handle.setPointerCapture(e.pointerId);
    };
    handle.onpointermove = e => {
      if (!drag) return;
      wrap.style.left = Math.min(Math.max(ox + e.clientX - sx, 0), window.innerWidth - 80) + 'px';
      wrap.style.top = Math.min(Math.max(oy + e.clientY - sy, 0), window.innerHeight - 80) + 'px';
    };
    const stop = () => drag = false;
    handle.onpointerup = stop;
    handle.onpointercancel = stop;
  }

  const isOwn = n => !!(n.nodeType === 1 ? n : n.parentElement)?.closest('#vdl-wrap,#vdl-fab,#vdl-toast,#vdl-quickbar,#vdl-filter-bar,#vdl-swap-archive,.vdl-mark-done');
  const isOwnMutation = m => {
    if (isOwn(m.target)) return true;
    if (m.type !== 'childList') return false;
    const nodes = [...m.addedNodes, ...m.removedNodes];
    return nodes.length > 0 && nodes.every(isOwn);
  };
  new MutationObserver(muts => {
    if (muts.every(isOwnMutation)) return;
    scheduleRefresh();
  }).observe(document.body, { childList: true, subtree: true, characterData: true });

  window.addEventListener('scroll', () => {
    if (!isFilterActive() || filterCtrl.paused || filterCtrl.autoEnded
      || filterCtrl.autoRunning || filterCtrl.loading) return;
    if (hasWaterfallSentinel() && shouldAutoLoad()) scheduleAutoLoad(120);
  }, { passive: true });

  // 看门狗：自动加载的触发原本只挂在 DOM 变化/滚动/高亮刷新上，
  // 任一时机错过（如哨兵晚渲染、页面高度判断瞬间不成立）就会一直不触发，
  // 必须手动滑动才恢复。每秒兜底检查一次，条件成立就补触发。
  setInterval(() => {
    if (!isFilterActive() || filterCtrl.paused || filterCtrl.autoEnded
      || filterCtrl.autoRunning || filterCtrl.loading) return;
    if (hasWaterfallSentinel() && shouldAutoLoad()) scheduleAutoLoad(0);
  }, 1000);

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('打开下载管理中心', () => togglePanel(true));
    GM_registerMenuCommand('立即同步 NAS', () => syncFromNAS());
    GM_registerMenuCommand('清理无效 Ltx 视频', () => cleanInvalidVideos());
    GM_registerMenuCommand('测试 NAS 连接', () => testConnection());
    GM_registerMenuCommand('同步临时列表到 NAS', () => flushTempToNAS());
  }

  initUI();
  applyHighlight();
  setTimeout(autoFlushTempSilent, 1500);
})();