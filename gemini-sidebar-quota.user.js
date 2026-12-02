// ==UserScript==
// @name         Gemini 侧边栏额度显示 (Sidebar Quota)
// @namespace    https://github.com/MillioApaski/gemini-sidebar-quota
// @version      2.1.3
// @description  将 Gemini 网页版 5 小时与每周用量额度无缝融入左下角「Pro」副标题行（Pro · ● 1% / 14%），原生 Material 3 展开卡片，对话结束后自动静默刷新。
// @author       MillioApaski
// @homepageURL  https://github.com/MillioApaski/gemini-sidebar-quota
// @supportURL   https://github.com/MillioApaski/gemini-sidebar-quota/issues
// @downloadURL  https://raw.githubusercontent.com/MillioApaski/gemini-sidebar-quota/main/gemini-sidebar-quota.user.js
// @updateURL    https://raw.githubusercontent.com/MillioApaski/gemini-sidebar-quota/main/gemini-sidebar-quota.user.js
// @match        https://gemini.google.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  if (window.top !== window) return;
  if (window.__GEMINI_SIDEBAR_QUOTA_LOADED__) return;
  window.__GEMINI_SIDEBAR_QUOTA_LOADED__ = true;

  const STORAGE_KEY_PREFIX = 'gsq_quota_cache_v2_';
  const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
  const POST_REPLY_DELAY_MS = 3500;
  const MIN_FETCH_GAP_MS = 8000;

  // Gemini internal persisted GraphQL query (same endpoint used by gemini.google.com/usage)
  const GRAPHQL_SIGNATURE = '2/dWbCvkVB0X16r9NPnxifeOAAqdCqMf0xeWvau9yPy7g=';
  const GRAPHQL_VARIABLES = JSON.stringify({
    g1Request: { entrypoints: ['GEMINI_USAGE_SETTINGS_UPGRADE_BANNER'] },
    workspaceRequest: { recommendationsForSurfaceRequests: [] },
  });

  // Fallback batchexecute RPC ID
  const BATCH_RPC_ID = 'jSf9Qc';

  const TIER_TEXT_RE = /^(?:Google\s+AI\s+|AI\s+)?(?:Pro|Ultra|Plus|Free|Advanced|免费版?|高级版?)$/i;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const state = {
    fiveHour: null, // { percent: number, resetAt: number | null }
    weekly: null,   // { percent: number, resetAt: number | null }
    tier: null,
    updatedAt: null,
    loading: false,
    error: null,
    lastFetchAttempt: 0,
    mountMode: 'inline-plan', // 'inline-plan' | 'subtitle-row'
  };

  let hostEl = null;
  let shadowRoot = null;
  let popoverHost = null;
  let popoverShadow = null;
  let globalStyleEl = null;
  let activeFooterRow = null;
  let popoverVisible = false;
  let hidePopoverTimer = null;
  let tooltipMuteTimers = [];
  let currentAccountKey = getAccountKey();
  const suppressedTitles = new Map();
  const mutedOverlays = new Set();

  // ----------------------------- Account Helpers -----------------------------

  function getAccountIndex() {
    const pathMatch = location.pathname.match(/^\/u\/(\d+)(?:\/|$)/);
    if (pathMatch) return pathMatch[1];
    const q = new URLSearchParams(location.search).get('authuser');
    if (q && /^\d+$/.test(q)) return q;
    return '0';
  }

  function getAccountPrefix() {
    const idx = getAccountIndex();
    return idx === '0' ? '' : `/u/${idx}`;
  }

  function getAccountKey() {
    return `u_${getAccountIndex()}`;
  }

  function loadCache() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_PREFIX + getAccountKey());
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (saved && saved.updatedAt) {
        state.fiveHour = saved.fiveHour || null;
        state.weekly = saved.weekly || null;
        state.tier = saved.tier || null;
        state.updatedAt = saved.updatedAt || null;
      }
    } catch (_) {
      // ignore storage errors
    }
  }

  function saveCache() {
    try {
      localStorage.setItem(
        STORAGE_KEY_PREFIX + getAccountKey(),
        JSON.stringify({
          fiveHour: state.fiveHour,
          weekly: state.weekly,
          tier: state.tier,
          updatedAt: state.updatedAt,
        })
      );
    } catch (_) {
      // ignore storage errors
    }
  }

  // ----------------------------- Data Fetching -------------------------------

  async function fetchViaGraphQL() {
    const idx = getAccountIndex();
    const prefix = getAccountPrefix();
    const url = new URL(
      `${prefix}/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery`,
      location.origin
    );
    url.searchParams.set('query_signature', GRAPHQL_SIGNATURE);
    url.searchParams.set('variables', GRAPHQL_VARIABLES);

    const headers = { Accept: 'application/json' };
    if (prefix) headers['X-Goog-AuthUser'] = idx;

    const res = await fetch(url.toString(), {
      method: 'GET',
      mode: 'same-origin',
      credentials: 'same-origin',
      cache: 'no-store',
      headers,
    });

    if (res.status === 401 || res.status === 403) {
      throw new Error('未登录或登录已过期');
    }
    if (!res.ok) {
      throw new Error(`GraphQL HTTP ${res.status}`);
    }

    const rawText = (await res.text()).trimStart().replace(/^\)\]\}'\s*/, '');
    const parsed = JSON.parse(rawText);
    if (!Array.isArray(parsed)) throw new Error('GraphQL 格式变更');

    const usageInfo = parsed.find((item) => item?.data?.viewer?.rpcs?.getUsageInfo)
      ?.data?.viewer?.rpcs?.getUsageInfo;

    if (!usageInfo || !Array.isArray(usageInfo.pools)) {
      throw new Error('未找到用量数据');
    }

    const parsePool = (poolType) => {
      const pool = usageInfo.pools.find((p) => p && p.poolType === poolType);
      if (!pool || typeof pool.percentageUsed !== 'number' || !Number.isFinite(pool.percentageUsed)) {
        return null;
      }
      const rawReset = pool.gxu?.windowRefreshesAt;
      const resetMs = typeof rawReset === 'string' ? Date.parse(rawReset) : NaN;
      return {
        percent: Math.max(0, Math.min(100, Math.round(pool.percentageUsed * 100))),
        resetAt: Number.isFinite(resetMs) ? resetMs : null,
      };
    };

    const fiveHour = parsePool('GXU_FIVE_HOURLY');
    const weekly = parsePool('GXU_WEEKLY');
    if (!fiveHour && !weekly) throw new Error('无可用窗口数据');

    return {
      fiveHour,
      weekly,
      tier: usageInfo.subscriptionTier || null,
    };
  }

  function decodeBatchExecute(text) {
    const results = [];
    const cleaned = String(text || '').replace(/^\)\]\}'\s*/, '');
    const lines = cleaned.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('[')) continue;
      try {
        const outer = JSON.parse(trimmed);
        if (!Array.isArray(outer)) continue;
        for (const entry of outer) {
          if (Array.isArray(entry) && entry[0] === 'wrb.fr' && typeof entry[2] === 'string') {
            try {
              results.push({ rpcid: entry[1], payload: JSON.parse(entry[2]) });
            } catch (_) {
              // ignore malformed inner payload
            }
          }
        }
      } catch (_) {
        // ignore chunk length lines
      }
    }
    return results;
  }

  function extractBatchUsage(payload) {
    if (!Array.isArray(payload)) return null;
    const readMetric = (m) => {
      if (!Array.isArray(m) || m.length < 4) return null;
      const fraction = m[1];
      const period = m[2];
      const resetWrap = m[3];
      if (typeof fraction !== 'number' || fraction < 0 || fraction > 1.5) return null;
      if (typeof period !== 'number') return null;
      if (!Array.isArray(resetWrap) || !Array.isArray(resetWrap[0])) return null;
      const epochSec = resetWrap[0][0];
      if (typeof epochSec !== 'number' || epochSec < 1600000000) return null;
      return {
        period,
        metric: {
          percent: Math.max(0, Math.min(100, Math.round(fraction * 100))),
          resetAt: epochSec * 1000,
        },
      };
    };

    const metricsArr = payload.find(
      (arr) => Array.isArray(arr) && arr.some((item) => readMetric(item) !== null)
    );
    if (!metricsArr) return null;
    const metrics = metricsArr.map(readMetric).filter(Boolean);
    const fiveHour = metrics.find((m) => m.period === 1)?.metric || null;
    const weekly = metrics.find((m) => m.period === 2)?.metric || null;
    return fiveHour || weekly ? { fiveHour, weekly, tier: null } : null;
  }

  async function fetchViaBatchExecute() {
    const wiz = window.WIZ_global_data || {};
    const at = wiz.SNlM0e;
    if (!at) throw new Error('缺少 WIZ token');

    const prefix = getAccountPrefix();
    const sourcePath = `${prefix}/usage`;
    const reqid = 100000 + (Math.floor(performance.now()) % 800000);
    const url =
      `${location.origin}${prefix}/_/BardChatUi/data/batchexecute` +
      `?rpcids=${encodeURIComponent(BATCH_RPC_ID)}` +
      `&source-path=${encodeURIComponent(sourcePath)}` +
      `&bl=${encodeURIComponent(wiz.cfb2h || '')}` +
      `&f.sid=${encodeURIComponent(wiz.FdrFJe || '')}` +
      `&hl=zh-CN&_reqid=${reqid}&rt=c`;

    const freq = JSON.stringify([[[BATCH_RPC_ID, '[]', null, 'generic']]]);
    const body = `f.req=${encodeURIComponent(freq)}&at=${encodeURIComponent(at)}&`;

    const res = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body,
    });
    if (!res.ok) throw new Error(`BatchExecute HTTP ${res.status}`);
    const text = await res.text();
    for (const item of decodeBatchExecute(text)) {
      const parsed = extractBatchUsage(item.payload);
      if (parsed) return parsed;
    }
    throw new Error('BatchExecute 解析失败');
  }

  async function refreshQuota(force = false) {
    const now = Date.now();
    if (state.loading) return;
    if (!force && now - state.lastFetchAttempt < MIN_FETCH_GAP_MS) return;

    state.loading = true;
    state.lastFetchAttempt = now;
    renderUI();

    try {
      let data;
      try {
        data = await fetchViaGraphQL();
      } catch (_graphqlErr) {
        data = await fetchViaBatchExecute();
      }

      state.fiveHour = data.fiveHour;
      state.weekly = data.weekly;
      if (data.tier) state.tier = data.tier;
      state.updatedAt = Date.now();
      state.error = null;
      saveCache();
    } catch (err) {
      state.error = err && err.message ? err.message : '获取失败';
    } finally {
      state.loading = false;
      renderUI();
    }
  }

  // ----------------------------- Formatting ----------------------------------

  function isDarkTheme() {
    try {
      const bg = getComputedStyle(document.body).backgroundColor;
      const m = bg.match(/\d+/g);
      if (m && m.length >= 3) {
        const lum = 0.299 * Number(m[0]) + 0.587 * Number(m[1]) + 0.114 * Number(m[2]);
        return lum < 128;
      }
    } catch (_) {
      // fallback
    }
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  function getAccentColor(pct, dark) {
    if (pct == null) return dark ? '#9aa0a6' : '#5f6368';
    if (pct >= 80) return dark ? '#f28b82' : '#d93025';
    if (pct >= 55) return dark ? '#fdd663' : '#e37400';
    return dark ? '#a8c7fa' : '#0b57d0';
  }

  function formatResetTime(ms) {
    if (!ms || !Number.isFinite(ms)) return '重置时间未知';
    const d = new Date(ms);
    const now = new Date();
    const diffMs = ms - now.getTime();

    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();

    const pad = (n) => String(n).padStart(2, '0');
    const timeStr = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const datePart = sameDay ? `今天 ${timeStr}` : `${d.getMonth() + 1}月${d.getDate()}日 ${timeStr}`;

    if (diffMs > 0 && diffMs < 24 * 3600 * 1000) {
      const totalMin = Math.ceil(diffMs / 60000);
      const h = Math.floor(totalMin / 60);
      const m = totalMin % 60;
      const remain = h > 0 ? `${h} 小时${m > 0 ? ' ' + m + ' 分钟' : ''}` : `${m} 分钟`;
      return `${datePart} 重置 · 约 ${remain}后`;
    }
    return `${datePart} 重置`;
  }

  function formatUpdatedAgo(ms) {
    if (!ms) return '尚未更新';
    const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (sec < 60) return '刚刚更新';
    if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前更新`;
    return `${Math.floor(sec / 3600)} 小时前更新`;
  }

  // -------------------- Suppress Native Account Tooltip ----------------------

  function ensureGlobalSuppressionStyle() {
    if (globalStyleEl && globalStyleEl.isConnected) return;
    globalStyleEl = document.createElement('style');
    globalStyleEl.id = 'gsq-tooltip-suppress-style';
    globalStyleEl.textContent = `
      body.gsq-popover-open .cdk-overlay-container [role="tooltip"],
      body.gsq-popover-open .cdk-overlay-container .mdc-tooltip,
      body.gsq-popover-open .cdk-overlay-container .mat-mdc-tooltip,
      body.gsq-popover-open [role="tooltip"] {
        opacity: 0 !important;
        visibility: hidden !important;
        pointer-events: none !important;
      }
      [data-gsq-muted-tooltip="1"] {
        opacity: 0 !important;
        visibility: hidden !important;
        pointer-events: none !important;
      }
    `;
    (document.head || document.documentElement).appendChild(globalStyleEl);
  }

  const ACCOUNT_TIP_RE = /@[a-z0-9.-]+\.[a-z]{2,}|google\s*one|google\s*(账号|帳戶|account)/i;

  function findFloatingAccountTooltipBox(startNode) {
    let cur = startNode;
    let steps = 0;
    while (cur && cur !== document.body && cur !== document.documentElement && steps < 8) {
      if (cur === popoverHost || cur === hostEl || (hostEl && cur.contains(hostEl))) {
        return null;
      }
      if (
        cur.matches &&
        (cur.matches('[role="menu"], [role="dialog"], .mat-mdc-menu-panel, .mat-mdc-dialog-container') ||
          cur.querySelector('[role="menu"], [role="dialog"], .mat-mdc-menu-panel, .mat-mdc-dialog-container'))
      ) {
        return null;
      }
      const r = cur.getBoundingClientRect();
      if (r.width > 60 && r.width < 460 && r.height > 20 && r.height < 220) {
        const st = getComputedStyle(cur);
        if (
          (st.position === 'fixed' || st.position === 'absolute') &&
          st.display !== 'none' &&
          st.visibility !== 'hidden' &&
          ACCOUNT_TIP_RE.test(cur.textContent || '')
        ) {
          return cur;
        }
      }
      cur = cur.parentElement;
      steps++;
    }
    return null;
  }

  function tryMuteCandidate(node) {
    if (!node || node === popoverHost || node === hostEl) return;
    if (hostEl && node.contains && node.contains(hostEl)) return;
    const box = findFloatingAccountTooltipBox(node);
    if (box && !box.hasAttribute('data-gsq-muted-tooltip')) {
      box.setAttribute('data-gsq-muted-tooltip', '1');
      mutedOverlays.add(box);
    }
  }

  function muteVisibleAccountTooltips() {
    if (!popoverVisible) return;

    // 1. Targeted selector scan (Angular CDK overlays, OneBar gb_* tooltips, generic tooltips)
    const candidates = document.querySelectorAll(
      '.cdk-overlay-container .cdk-overlay-pane, [role="tooltip"], .mdc-tooltip, .mat-mdc-tooltip, [class*="tooltip" i], [class*="gb_"]'
    );
    for (const el of candidates) {
      tryMuteCandidate(el);
    }

    // 2. Hit-test points around the bottom-left footer where Google's account tooltip floats
    if (activeFooterRow && isElementVisible(activeFooterRow)) {
      const fr = activeFooterRow.getBoundingClientRect();
      const probePoints = [
        [fr.left + 120, fr.top - 12],
        [fr.left + 200, fr.top - 12],
        [fr.right + 20, fr.top - 12],
        [fr.right + 60, fr.top - 24],
        [fr.right + 20, fr.top + 8],
        [fr.left + 180, fr.top - 48],
      ];
      for (const [px, py] of probePoints) {
        if (px < 0 || py < 0 || px >= window.innerWidth || py >= window.innerHeight) continue;
        const hits = document.elementsFromPoint(px, py);
        for (const hit of hits) {
          tryMuteCandidate(hit);
        }
      }
    }
  }

  function clearTooltipMuteTimers() {
    for (const t of tooltipMuteTimers) clearTimeout(t);
    tooltipMuteTimers = [];
  }

  function dismissAccountTooltips() {
    if (!document.body.classList.contains('gsq-popover-open')) {
      document.body.classList.add('gsq-popover-open');
    }

    // Temporarily strip native HTML title attributes on ancestors while hovered
    if (hostEl && suppressedTitles.size === 0) {
      let p = hostEl.parentElement;
      let steps = 0;
      while (p && p !== document.body && steps < 8) {
        if (p.hasAttribute('title')) {
          suppressedTitles.set(p, p.getAttribute('title'));
          p.removeAttribute('title');
        }
        p = p.parentElement;
        steps++;
      }
    }

    muteVisibleAccountTooltips();

    // Catch delayed Angular/OneBar tooltips after hover delay (one-shot timers only)
    clearTooltipMuteTimers();
    for (const delay of [120, 350, 700]) {
      tooltipMuteTimers.push(setTimeout(muteVisibleAccountTooltips, delay));
    }
  }

  function restoreAccountTooltips() {
    clearTooltipMuteTimers();
    document.body.classList.remove('gsq-popover-open');
    for (const [node, title] of suppressedTitles.entries()) {
      if (node && node.isConnected && title != null) {
        node.setAttribute('title', title);
      }
    }
    suppressedTitles.clear();

    for (const pane of mutedOverlays) {
      if (pane && pane.isConnected) {
        pane.removeAttribute('data-gsq-muted-tooltip');
      }
    }
    mutedOverlays.clear();
  }

  // ----------------------------- Sidebar Mounting ----------------------------

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const st = getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
  }

  function findSidebarSettingsButton() {
    const navRoot =
      document.querySelector('bard-sidenav') ||
      document.querySelector('side-navigation-content') ||
      document.querySelector('nav');

    const scope = navRoot || document;
    const buttons = Array.from(scope.querySelectorAll('button, a[role="button"]'));

    let best = null;
    let bestScore = -1;

    for (const btn of buttons) {
      if (!isElementVisible(btn)) continue;
      const rect = btn.getBoundingClientRect();
      if (rect.left > 420 || rect.bottom < window.innerHeight - 160) continue;

      const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
      const matTooltip = (btn.getAttribute('mattooltip') || '').toLowerCase();
      const testId = (btn.getAttribute('data-test-id') || '').toLowerCase();
      const iconEl = btn.querySelector('mat-icon, [fonticon], [data-mat-icon-name]');
      const iconName = (
        iconEl?.getAttribute('fonticon') ||
        iconEl?.getAttribute('data-mat-icon-name') ||
        iconEl?.textContent ||
        ''
      )
        .trim()
        .toLowerCase();

      let score = 0;
      if (iconName === 'settings' || iconName === 'settings_outlined') score += 50;
      if (/settings|设置|設定|偏好|账号|account/.test(aria) || /settings|设置|設定/.test(matTooltip)) score += 40;
      if (testId.includes('settings')) score += 40;
      if (
        btn.getAttribute('aria-haspopup') === 'menu' ||
        /menu-trigger/.test(btn.className || '')
      ) {
        score += 25;
      }
      if (rect.width <= 56 && rect.height <= 56) score += 10;
      if (rect.bottom > window.innerHeight - 80) score += 10;

      if (score >= 40 && score > bestScore) {
        bestScore = score;
        best = btn;
      }
    }

    return best;
  }

  function findFooterRow(gearBtn) {
    let cur = gearBtn.parentElement;
    while (cur && cur !== document.body) {
      const r = cur.getBoundingClientRect();
      if (r.width >= 160 && r.height >= 36 && r.height <= 110) {
        return cur;
      }
      if (r.height > 140) break;
      cur = cur.parentElement;
    }
    return gearBtn.parentElement;
  }

  function getOwnText(node) {
    let text = '';
    for (const child of node.childNodes) {
      if (child === hostEl) continue;
      if (child.nodeType === Node.TEXT_NODE) {
        text += child.textContent || '';
      } else if (child.nodeType === Node.ELEMENT_NODE && child.id !== 'gsq-sidebar-quota-host') {
        text += getOwnText(child);
      }
    }
    return text.trim();
  }

  function findPlanSubtitleElement(footerRow, gearBtn) {
    const gearRect = gearBtn.getBoundingClientRect();
    const candidates = Array.from(footerRow.querySelectorAll('span, div, p'));
    let best = null;
    let bestDepth = -1;

    for (const node of candidates) {
      if (node === hostEl || node.id === 'gsq-sidebar-quota-host') continue;
      if (gearBtn.contains(node) || node.contains(gearBtn)) continue;
      if (!isElementVisible(node)) continue;

      const r = node.getBoundingClientRect();
      if (r.right > gearRect.left + 8) continue;

      const text = getOwnText(node);
      if (!text || !TIER_TEXT_RE.test(text)) continue;

      let depth = 0;
      let p = node;
      while (p && p !== footerRow) {
        depth++;
        p = p.parentElement;
      }
      if (depth > bestDepth) {
        bestDepth = depth;
        best = node;
      }
    }

    return best;
  }

  function findProfileNameElement(footerRow, gearBtn) {
    const gearRect = gearBtn.getBoundingClientRect();
    const candidates = Array.from(footerRow.querySelectorAll('span, div, p'));
    let best = null;

    for (const node of candidates) {
      if (node === hostEl || node.id === 'gsq-sidebar-quota-host') continue;
      if (gearBtn.contains(node) || node.contains(gearBtn)) continue;
      if (!isElementVisible(node)) continue;
      if (node.querySelector('img, svg, mat-icon')) continue;

      const r = node.getBoundingClientRect();
      if (r.right > gearRect.left + 8 || r.height > 32) continue;

      const text = getOwnText(node);
      if (text.length >= 2 && text.length <= 40) {
        const hasChildTextEl = Array.from(node.children).some(
          (ch) => ch !== hostEl && getOwnText(ch).length > 0
        );
        if (!hasChildTextEl) {
          best = node;
          break;
        }
      }
    }

    return best;
  }

  function ensureHostElements() {
    ensureGlobalSuppressionStyle();

    if (!hostEl) {
      hostEl = document.createElement('span');
      hostEl.id = 'gsq-sidebar-quota-host';
      hostEl.style.display = 'inline-flex';
      hostEl.style.alignItems = 'center';
      hostEl.style.verticalAlign = 'middle';
      hostEl.style.flexShrink = '0';

      // Stop hover events from bubbling up to Google's account tooltip trigger
      for (const evtName of ['mouseover', 'pointerover', 'mousemove']) {
        hostEl.addEventListener(evtName, (e) => {
          e.stopPropagation();
        });
      }

      shadowRoot = hostEl.attachShadow({ mode: 'open' });
    }

    if (!popoverHost) {
      popoverHost = document.createElement('div');
      popoverHost.id = 'gsq-quota-popover-host';
      popoverHost.style.position = 'fixed';
      popoverHost.style.zIndex = '2147483640';
      popoverHost.style.pointerEvents = 'none';
      popoverHost.style.top = '0';
      popoverHost.style.left = '0';
      popoverShadow = popoverHost.attachShadow({ mode: 'open' });
      document.body.appendChild(popoverHost);
    }
  }

  function mountWidget() {
    ensureHostElements();
    const gearBtn = findSidebarSettingsButton();

    if (!gearBtn || !gearBtn.parentElement) {
      if (hostEl.isConnected) hostEl.style.display = 'none';
      return;
    }

    gearBtn.style.flexShrink = '0';

    const sidebarEl =
      gearBtn.closest('bard-sidenav, side-navigation-content') || gearBtn.parentElement;
    const sidebarWidth = sidebarEl.getBoundingClientRect().width;

    if (sidebarWidth < 160) {
      if (hostEl.isConnected) hostEl.style.display = 'none';
      return;
    }

    const footerRow = findFooterRow(gearBtn);
    activeFooterRow = footerRow;
    const planEl = footerRow ? findPlanSubtitleElement(footerRow, gearBtn) : null;

    if (planEl) {
      const modeChanged = state.mountMode !== 'inline-plan';
      const needsMount = hostEl.parentElement !== planEl;
      state.mountMode = 'inline-plan';
      hostEl.style.display = 'inline-flex';
      hostEl.style.marginLeft = '5px';

      const computed = getComputedStyle(planEl);
      if (computed.display !== 'inline-flex' && computed.display !== 'flex') {
        planEl.style.display = 'inline-flex';
        planEl.style.alignItems = 'center';
      }
      planEl.style.whiteSpace = 'nowrap';

      if (needsMount) {
        planEl.appendChild(hostEl);
      }
      if (needsMount || modeChanged || !shadowRoot.firstChild) {
        renderUI();
      }
      return;
    }

    const nameEl = footerRow ? findProfileNameElement(footerRow, gearBtn) : null;
    if (nameEl && nameEl.parentElement) {
      const modeChanged = state.mountMode !== 'subtitle-row';
      const needsMount =
        hostEl.parentElement !== nameEl.parentElement || hostEl.previousSibling !== nameEl;
      state.mountMode = 'subtitle-row';
      hostEl.style.display = 'inline-flex';
      hostEl.style.marginLeft = '0';
      if (needsMount) {
        nameEl.parentElement.insertBefore(hostEl, nameEl.nextSibling);
      }
      if (needsMount || modeChanged || !shadowRoot.firstChild) {
        renderUI();
      }
      return;
    }

    if (hostEl.isConnected) hostEl.style.display = 'none';
  }

  // ----------------------------- SVG Helpers (Trusted-Types Safe) ------------

  function createSvgIcon(paths, size = 16) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    for (const d of paths) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      svg.appendChild(path);
    }
    return svg;
  }

  function createRefreshIcon() {
    return createSvgIcon([
      'M21 12a9 9 0 1 1-2.64-6.36',
      'M21 3v6h-6',
    ], 15);
  }

  function createExternalIcon() {
    return createSvgIcon([
      'M7 17L17 7',
      'M9 7h8v8',
    ], 15);
  }

  function createClockIcon() {
    const svg = createSvgIcon([
      'M12 7v5l3 2',
    ], 15);
    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('cx', '12');
    circle.setAttribute('cy', '12');
    circle.setAttribute('r', '9');
    svg.appendChild(circle);
    return svg;
  }

  // ----------------------------- Rendering (Trusted-Types Safe) --------------

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function renderUI() {
    if (!shadowRoot) return;
    const dark = isDarkTheme();

    while (shadowRoot.firstChild) shadowRoot.removeChild(shadowRoot.firstChild);

    const style = document.createElement('style');
    style.textContent = `
      :host {
        display: inline-flex;
        align-items: center;
        font-family: "Google Sans", "PingFang SC", "Microsoft YaHei", Roboto, sans-serif;
        -webkit-font-smoothing: antialiased;
        user-select: none;
        line-height: 1;
      }
      .wrap {
        display: inline-flex;
        align-items: center;
        gap: 1px;
      }
      .sep {
        font-size: 12px;
        line-height: 1;
        color: ${dark ? '#9aa0a6' : '#5f6368'};
        opacity: 0.45;
      }
      .chip {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 5px;
        height: 20px;
        padding: 0 7px;
        margin: -2px 0;
        border-radius: 999px;
        font-size: 12px;
        font-weight: 400;
        line-height: 1;
        color: ${dark ? '#9aa0a6' : '#5f6368'};
        cursor: pointer;
        transition: background-color 0.15s ease, color 0.15s ease;
        white-space: nowrap;
        box-sizing: border-box;
      }
      .chip:hover {
        background: ${dark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(0, 0, 0, 0.06)'};
        color: ${dark ? '#e3e3e3' : '#1f1f1f'};
      }
      .dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        flex-shrink: 0;
        transition: background-color 0.25s ease, opacity 0.25s ease;
      }
      .dot.loading {
        animation: gsqPulse 1s ease-in-out infinite;
      }
      .nums {
        display: inline-block;
        line-height: 1;
        font-variant-numeric: tabular-nums;
        letter-spacing: -0.01em;
      }
      @keyframes gsqPulse {
        0%, 100% { opacity: 1; }
        50% { opacity: 0.3; }
      }
    `;
    shadowRoot.appendChild(style);

    const wrap = el('span', 'wrap');

    if (state.mountMode === 'inline-plan') {
      wrap.appendChild(el('span', 'sep', '·'));
    }

    const chip = el('span', 'chip');
    chip.setAttribute('role', 'button');
    chip.setAttribute('tabindex', '0');
    chip.setAttribute('aria-label', 'Gemini 用量额度（点击刷新）');

    const hasData = state.fiveHour || state.weekly;

    if (!hasData) {
      const dot = el('span', state.loading ? 'dot loading' : 'dot');
      dot.style.backgroundColor = dark ? '#9aa0a6' : '#5f6368';
      chip.appendChild(dot);
      chip.appendChild(
        el('span', 'nums', state.loading ? '加载中…' : state.error ? '重试' : '--')
      );
    } else {
      const p5 = state.fiveHour ? state.fiveHour.percent : null;
      const pw = state.weekly ? state.weekly.percent : null;
      const peak = Math.max(p5 ?? 0, pw ?? 0);

      const dot = el('span', state.loading ? 'dot loading' : 'dot');
      dot.style.backgroundColor = getAccentColor(peak, dark);
      chip.appendChild(dot);

      const label =
        p5 != null && pw != null
          ? `${p5}% / ${pw}%`
          : p5 != null
          ? `${p5}%`
          : `${pw}%`;
      const nums = el('span', 'nums', label);
      if (peak >= 80) {
        nums.style.color = getAccentColor(peak, dark);
      }
      chip.appendChild(nums);
    }

    chip.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      refreshQuota(true);
    });

    chip.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        refreshQuota(true);
      }
    });

    chip.addEventListener('mouseenter', () => {
      cancelHidePopover();
      showPopover();
      dismissAccountTooltips();
    });

    chip.addEventListener('mouseleave', () => {
      scheduleHidePopover();
    });

    wrap.appendChild(chip);
    shadowRoot.appendChild(wrap);

    if (popoverVisible) {
      renderPopover();
    }
  }

  function cancelHidePopover() {
    if (hidePopoverTimer) {
      clearTimeout(hidePopoverTimer);
      hidePopoverTimer = null;
    }
  }

  function scheduleHidePopover() {
    cancelHidePopover();
    hidePopoverTimer = setTimeout(() => {
      popoverVisible = false;
      restoreAccountTooltips();
      renderPopover();
    }, 200);
  }

  function showPopover() {
    popoverVisible = true;
    renderPopover();
  }

  function renderPopover() {
    if (!popoverShadow || !hostEl) return;
    while (popoverShadow.firstChild) popoverShadow.removeChild(popoverShadow.firstChild);

    if (!popoverVisible || !isElementVisible(hostEl)) return;

    const dark = isDarkTheme();
    const anchorRect =
      activeFooterRow && isElementVisible(activeFooterRow)
        ? activeFooterRow.getBoundingClientRect()
        : hostEl.getBoundingClientRect();

    const style = document.createElement('style');
    style.textContent = `
      .panel {
        position: fixed;
        width: 256px;
        padding: 12px 0 8px;
        border-radius: 16px;
        background: ${dark ? '#1e1f20' : '#f8fafd'};
        color: ${dark ? '#e3e3e3' : '#1f1f1f'};
        border: 1px solid ${dark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.07)'};
        box-shadow: ${
          dark
            ? '0 6px 28px rgba(0, 0, 0, 0.58), 0 1px 4px rgba(0, 0, 0, 0.36)'
            : '0 6px 24px rgba(0, 0, 0, 0.14), 0 1px 3px rgba(0, 0, 0, 0.08)'
        };
        font-family: "Google Sans", "PingFang SC", "Microsoft YaHei", Roboto, sans-serif;
        font-size: 13px;
        pointer-events: auto;
        box-sizing: border-box;
        animation: gsqFadeIn 0.14s cubic-bezier(0.2, 0, 0, 1);
      }
      @keyframes gsqFadeIn {
        from { opacity: 0; transform: translateY(4px); }
        to { opacity: 1; transform: translateY(0); }
      }
      .hdr {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 2px 12px 8px 16px;
      }
      .hdr-title {
        font-size: 12px;
        font-weight: 500;
        color: ${dark ? '#8e918f' : '#5f6368'};
        letter-spacing: 0.01em;
      }
      .hdr-actions {
        display: flex;
        align-items: center;
        gap: 2px;
      }
      .icon-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        border: none;
        border-radius: 50%;
        background: transparent;
        color: ${dark ? '#c4c7c5' : '#444746'};
        cursor: pointer;
        text-decoration: none;
        transition: background-color 0.15s ease, color 0.15s ease;
      }
      .icon-btn:hover {
        background: ${dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.06)'};
        color: ${dark ? '#e3e3e3' : '#1f1f1f'};
      }
      .icon-btn.spinning svg {
        animation: gsqSpin 0.8s linear infinite;
      }
      @keyframes gsqSpin {
        to { transform: rotate(360deg); }
      }
      .metrics {
        padding: 2px 16px 6px;
        display: flex;
        flex-direction: column;
        gap: 14px;
      }
      .metric-top {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        margin-bottom: 7px;
      }
      .metric-name {
        font-size: 13px;
        font-weight: 400;
        color: ${dark ? '#e3e3e3' : '#1f1f1f'};
      }
      .metric-val {
        font-size: 12px;
        font-weight: 500;
        font-variant-numeric: tabular-nums;
      }
      .track {
        height: 4px;
        border-radius: 999px;
        background: ${dark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(0, 0, 0, 0.09)'};
        overflow: hidden;
        margin-bottom: 6px;
      }
      .fill {
        height: 100%;
        border-radius: 999px;
        transition: width 0.3s cubic-bezier(0.2, 0, 0, 1);
      }
      .reset-txt {
        font-size: 11.5px;
        color: ${dark ? '#8e918f' : '#5f6368'};
      }
      .divider {
        height: 1px;
        margin: 8px 0 4px;
        background: ${dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.07)'};
      }
      .menu-link {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 8px 16px;
        color: ${dark ? '#e3e3e3' : '#1f1f1f'};
        text-decoration: none;
        font-size: 13px;
        cursor: pointer;
        transition: background-color 0.14s ease;
      }
      .menu-link:hover {
        background: ${dark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.05)'};
      }
      .menu-link-left {
        display: inline-flex;
        align-items: center;
        gap: 10px;
      }
      .menu-link-icon {
        color: ${dark ? '#c4c7c5' : '#444746'};
        display: inline-flex;
      }
      .menu-link-sub {
        font-size: 11px;
        color: ${dark ? '#8e918f' : '#5f6368'};
      }
      .err {
        padding: 0 16px 8px;
        font-size: 12px;
        color: ${dark ? '#f28b82' : '#d93025'};
      }
    `;
    popoverShadow.appendChild(style);

    const panel = el('div', 'panel');
    const left = Math.max(12, Math.min(window.innerWidth - 268, anchorRect.left));
    const bottom = Math.max(12, window.innerHeight - anchorRect.top + 8);
    panel.style.left = `${left}px`;
    panel.style.bottom = `${bottom}px`;

    panel.addEventListener('mouseenter', cancelHidePopover);
    panel.addEventListener('mouseleave', scheduleHidePopover);

    // Header (native Material 3 menu section style)
    const hdr = el('div', 'hdr');
    hdr.appendChild(el('span', 'hdr-title', '用量限额'));

    const actions = el('div', 'hdr-actions');
    const refreshBtn = el('button', state.loading ? 'icon-btn spinning' : 'icon-btn');
    refreshBtn.type = 'button';
    refreshBtn.setAttribute('aria-label', '立即刷新');
    refreshBtn.appendChild(createRefreshIcon());
    refreshBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      refreshQuota(true);
    });

    const extLink = el('a', 'icon-btn');
    extLink.href = `${location.origin}${getAccountPrefix()}/usage`;
    extLink.target = '_blank';
    extLink.rel = 'noopener noreferrer';
    extLink.setAttribute('aria-label', '打开完整用量页');
    extLink.appendChild(createExternalIcon());

    actions.append(refreshBtn, extLink);
    hdr.appendChild(actions);
    panel.appendChild(hdr);

    if (state.error) {
      panel.appendChild(el('div', 'err', `获取失败：${state.error}`));
    }

    // Metrics
    const metricsWrap = el('div', 'metrics');
    const addMetric = (name, metric) => {
      if (!metric) return;
      const box = el('div');
      const top = el('div', 'metric-top');
      top.appendChild(el('span', 'metric-name', name));

      const color = getAccentColor(metric.percent, dark);
      const val = el('span', 'metric-val', `已用 ${metric.percent}%`);
      val.style.color = metric.percent >= 55 ? color : dark ? '#c4c7c5' : '#444746';
      top.appendChild(val);

      const track = el('div', 'track');
      const fill = el('div', 'fill');
      fill.style.width = `${metric.percent > 0 ? Math.max(metric.percent, 2) : 0}%`;
      fill.style.backgroundColor = color;
      track.appendChild(fill);

      box.append(top, track, el('div', 'reset-txt', formatResetTime(metric.resetAt)));
      metricsWrap.appendChild(box);
    };

    addMetric('5 小时窗口', state.fiveHour);
    addMetric('每周限额', state.weekly);

    if (!state.fiveHour && !state.weekly && !state.error) {
      metricsWrap.appendChild(el('div', 'reset-txt', '暂无数据，请点击右上角刷新。'));
    }
    panel.appendChild(metricsWrap);

    // Native-style menu action row at bottom
    panel.appendChild(el('div', 'divider'));

    const usageRow = el('a', 'menu-link');
    usageRow.href = `${location.origin}${getAccountPrefix()}/usage`;
    usageRow.target = '_blank';
    usageRow.rel = 'noopener noreferrer';

    const leftPart = el('span', 'menu-link-left');
    const iconSpan = el('span', 'menu-link-icon');
    iconSpan.appendChild(createClockIcon());
    leftPart.append(iconSpan, el('span', '', '查看用量详情'));

    usageRow.append(leftPart, el('span', 'menu-link-sub', formatUpdatedAgo(state.updatedAt)));
    panel.appendChild(usageRow);

    popoverShadow.appendChild(panel);
  }

  // ----------------------- Auto-Refresh After Replies ------------------------

  let wasGenerating = false;
  let replyRefreshTimer = null;
  let genCheckThrottle = null;

  function isGeminiGenerating() {
    return !!document.querySelector(
      [
        'button[aria-label*="停止"]',
        'button[aria-label*="Stop" i]',
        'button[data-test-id="stop-button"]',
        'button.stop',
      ].join(', ')
    );
  }

  function scheduleReplyRefresh() {
    if (replyRefreshTimer) clearTimeout(replyRefreshTimer);
    replyRefreshTimer = setTimeout(() => {
      replyRefreshTimer = null;
      if (document.visibilityState === 'visible') {
        refreshQuota(true);
      }
    }, POST_REPLY_DELAY_MS);
  }

  function observePage() {
    let mountThrottle = null;

    const observer = new MutationObserver(() => {
      const nextAcc = getAccountKey();
      if (nextAcc !== currentAccountKey) {
        currentAccountKey = nextAcc;
        state.fiveHour = null;
        state.weekly = null;
        state.updatedAt = null;
        loadCache();
        refreshQuota(true);
      }

      if (!mountThrottle) {
        mountThrottle = setTimeout(() => {
          mountThrottle = null;
          mountWidget();
        }, 300);
      }

      if (!genCheckThrottle) {
        genCheckThrottle = setTimeout(() => {
          genCheckThrottle = null;
          const generating = isGeminiGenerating();
          if (generating) {
            wasGenerating = true;
          } else if (wasGenerating) {
            wasGenerating = false;
            scheduleReplyRefresh();
          }
        }, 300);
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-label'],
    });
  }

  // ----------------------------- Bootstrap -----------------------------------

  function init() {
    loadCache();
    mountWidget();
    observePage();

    setTimeout(() => {
      if (document.visibilityState === 'visible') {
        refreshQuota(true);
      }
    }, 1500);

    setInterval(() => {
      if (document.visibilityState === 'visible') {
        refreshQuota(false);
      }
    }, REFRESH_INTERVAL_MS);

    document.addEventListener('visibilitychange', () => {
      if (
        document.visibilityState === 'visible' &&
        (!state.updatedAt || Date.now() - state.updatedAt > REFRESH_INTERVAL_MS)
      ) {
        refreshQuota(false);
      }
    });

    window.addEventListener('resize', () => mountWidget());
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
