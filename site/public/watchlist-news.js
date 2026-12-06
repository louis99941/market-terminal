/**
 * Watchlist News Drawer UI
 * - Pure helpers: filterAndCapNewsItems, formatRelativeTime, sanitizeExternalUrl, escapeHtml
 * - Drawer controller: init, open, close, refresh, scheduleBootPreload, onWatchlistChanged, onActiveSymbolChanged
 * - Vanilla JS IIFE module, zero npm dependencies
 */
(function (global) {
  'use strict';

  // ============================================================
  // Pure Domain Helpers (no DOM/fetch side effects)
  // ============================================================

  /**
   * Filter and cap news items per symbol.
   * @param {Array} items - Raw news items from API
   * @param {Object} opts - Filter options
   * @param {string} opts.market - 'ALL' | 'TW' | 'TWO' | 'US' | 'JP'
   * @param {string} opts.symbol - 'ALL' | specific symbol
   * @param {number} opts.days - 1 | 3 | 7
   * @param {boolean} opts.majorOnly - true/false
   * @param {number} opts.nowMs - Current timestamp for relative time filtering
   * @param {number} opts.maxPerSymbol - Max items per symbol (default 3 for ALL view)
   * @returns {Array} Filtered and capped items
   */
  function toEpochMs(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value < 1e12 ? value * 1000 : value;
    }
    if (typeof value === 'string' && value.trim()) {
      const num = Number(value);
      if (Number.isFinite(num)) return num < 1e12 ? num * 1000 : num;
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) ? parsed : NaN;
    }
    return NaN;
  }

  function filterAndCapNewsItems(items, opts) {
    if (!Array.isArray(items)) return [];
    const {
      market = 'ALL',
      symbol = 'ALL',
      days = 7,
      majorOnly = false,
      nowMs = Date.now(),
      maxPerSymbol = 3
    } = opts || {};

    const dayMs = 86400000;
    const cutoffMs = nowMs - days * dayMs;

    // First pass: filter by time, market, major flag
    let filtered = items.filter((it) => {
      if (!it || typeof it !== 'object') return false;
      const pubMs = toEpochMs(it.publishedAt);
      if (!Number.isFinite(pubMs) || pubMs < cutoffMs) return false;
      if (majorOnly && !it.isMajor) return false;
      if (market !== 'ALL') {
        const mkts = Array.isArray(it.markets) && it.markets.length
          ? it.markets
          : [it.market].filter(Boolean);
        if (!mkts.includes(market)) return false;
      }
      return true;
    });

    // Sort by publishedAt desc (newest first)
    filtered.sort((a, b) => (toEpochMs(b.publishedAt) || 0) - (toEpochMs(a.publishedAt) || 0));

    // When symbol === 'ALL', cap each symbol to maxPerSymbol while keeping co-tagged items as single row
    if (symbol === 'ALL') {
      const perSymbolCount = new Map();
      const result = [];
      const coTaggedSeen = new Set();

      for (const it of filtered) {
        const symbols = Array.isArray(it.symbols) && it.symbols.length ? it.symbols : [it.symbol].filter(Boolean);
        const isCoTagged = symbols.length > 1;
        const coTagKey = isCoTagged ? symbols.sort().join(',') : null;

        if (isCoTagged) {
          // Co-tagged: keep as single row if not seen before
          if (!coTaggedSeen.has(coTagKey)) {
            coTaggedSeen.add(coTagKey);
            result.push(it);
            // Still count toward individual symbol caps
            for (const sym of symbols) {
              perSymbolCount.set(sym, (perSymbolCount.get(sym) || 0) + 1);
            }
          }
        } else {
          const sym = symbols[0];
          const count = perSymbolCount.get(sym) || 0;
          if (count < maxPerSymbol) {
            perSymbolCount.set(sym, count + 1);
            result.push(it);
          }
        }
      }
      return result;
    }

    // Single symbol view: no cap, return all matching
    return filtered.filter((it) => {
      const symbols = Array.isArray(it.symbols) && it.symbols.length ? it.symbols : [it.symbol].filter(Boolean);
      return symbols.includes(symbol);
    });
  }

  /**
   * Format relative time for compact terminal display.
   * @param {string|number} isoString - ISO timestamp or ms
   * @param {number} nowMs - Current timestamp
   * @returns {string} Fixed-width compact format: '剛剛', 'Xm', 'Xh', 'Xd'
   */
  function formatRelativeTime(isoString, nowMs) {
    const ts = toEpochMs(isoString);
    if (!Number.isFinite(ts)) return '  --';
    const diffMs = nowMs - ts;
    if (diffMs < 0) return '  --';
    const diffSec = Math.floor(diffMs / 1000);
    if (diffSec < 60) return '剛剛';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m`;
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return `${diffHour}h`;
    const diffDay = Math.floor(diffHour / 24);
    return `${diffDay}d`;
  }

  /**
   * Sanitize external URL - only allow http: or https:
   * @param {string} url
   * @returns {string} Sanitized URL or empty string
   */
  function sanitizeExternalUrl(url) {
    if (!url || typeof url !== 'string') return '';
    try {
      const u = new URL(url);
      return (u.protocol === 'http:' || u.protocol === 'https:') ? u.toString() : '';
    } catch (_) {
      return '';
    }
  }

  /**
   * Escape HTML for safe rendering
   * @param {string} str
   * @returns {string}
   */
  function escapeHtml(str) {
    if (!str || typeof str !== 'string') return '';
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // ============================================================
  // Drawer UI Controller
  // ============================================================

  const WatchlistNews = {
    // Pure helpers exposed for testing
    filterAndCapNewsItems,
    formatRelativeTime,
    sanitizeExternalUrl,
    escapeHtml,

    // State
    _state: {
      isOpen: false,
      items: [],
      updatedAt: null,
      stale: false,
      partialFailure: false,
      degradedSources: [],
      count24h: 0,
      loading: false,
      error: null,
      expandedId: null,
      summaryCache: new Map(), // id -> { translatedText, translated, fallbackReason, loading, showOriginal }
      filters: {
        market: 'ALL',
        symbol: 'ALL',
        days: 7,
        majorOnly: false
      },
      activeSymbol: null
    },

    _elements: {
      drawer: null,
      triggerBtn: null,
      badge: null,
      degradedDot: null,
      sidebar: null,
      content: null,
      header: null,
      list: null,
      filterBar: null,
      statusPill: null,
      degradedPopover: null,
      refreshBtn: null,
      closeBtn: null,
      updatedAtEl: null,
      countBadge: null
    },

    _config: {
      onSelectSymbol: null,
      getWatchlist: null,
      getActiveSymbol: null
    },

    _pollTimer: null,
    _bootPreloadTimer: null,
    _lastFetchPromise: null,

    // --------------------------------------------------------------------
    // Initialization
    // --------------------------------------------------------------------
    init(config) {
      const {
        drawerEl,
        triggerBtn,
        badgeEl,
        degradedDotEl,
        sidebarEl,
        onSelectSymbol,
        getWatchlist,
        getActiveSymbol
      } = config || {};

      this._elements = {
        drawer: drawerEl,
        triggerBtn: triggerBtn,
        badge: badgeEl,
        degradedDot: degradedDotEl,
        sidebar: sidebarEl,
        content: null,
        header: null,
        list: null,
        filterBar: null,
        statusPill: null,
        degradedPopover: null,
        refreshBtn: null,
        closeBtn: null,
        updatedAtEl: null,
        countBadge: null
      };

      this._config = {
        onSelectSymbol: onSelectSymbol || (() => {}),
        getWatchlist: getWatchlist || (() => []),
        getActiveSymbol: getActiveSymbol || (() => null)
      };

      if (!drawerEl || !triggerBtn) {
        console.warn('[WatchlistNews] init: missing required elements');
        return;
      }

      this._renderDrawerStructure();
      this._bindEvents();
      this._state.activeSymbol = this._config.getActiveSymbol();
    },

    _renderDrawerStructure() {
      const drawer = this._elements.drawer;
      drawer.innerHTML = `
        <header class="wn-head">
          <div class="wn-head-left">
            <span class="wn-head-title">自選股重大新聞</span>
            <span class="wn-head-updated mono" id="wnUpdatedAt">尚未載入</span>
          </div>
          <div class="wn-head-right">
            <button type="button" class="wn-btn-refresh mono" id="wnRefreshBtn" title="手動重新整理" aria-label="重新整理">⟳</button>
            <button type="button" class="wn-btn-close mono" id="wnCloseBtn" aria-label="關閉">×</button>
          </div>
        </header>
        <div class="wn-filters" id="wnFilters">
          <div class="wn-filter-row" role="group" aria-label="市場與標的篩選">
            <div class="wn-market-seg" role="group" aria-label="市場">
              <button type="button" class="wn-seg-btn active" data-market="ALL">全部</button>
              <button type="button" class="wn-seg-btn" data-market="TW">TW</button>
              <button type="button" class="wn-seg-btn" data-market="TWO">TWO</button>
              <button type="button" class="wn-seg-btn" data-market="US">US</button>
              <button type="button" class="wn-seg-btn" data-market="JP">JP</button>
            </div>
            <select class="wn-symbol-select mono" id="wnSymbolSelect" aria-label="自選股">
              <option value="ALL">全部自選股</option>
            </select>
          </div>
          <div class="wn-filter-row" role="group" aria-label="時間與重大事件">
            <div class="wn-time-seg" role="group" aria-label="時間範圍">
              <button type="button" class="wn-seg-btn" data-days="1">24h</button>
              <button type="button" class="wn-seg-btn" data-days="3">3d</button>
              <button type="button" class="wn-seg-btn active" data-days="7">7d</button>
            </div>
            <label class="wn-major-toggle">
              <input type="checkbox" id="wnMajorOnly" />
              <span>僅看重大</span>
            </label>
            <span class="wn-matched-count mono" id="wnMatchedCount">0 則</span>
          </div>
        </div>
        <div class="wn-status-pill-wrap">
          <button type="button" class="wn-status-pill" id="wnStatusPill" hidden>
            <span class="wn-status-dot" aria-hidden="true"></span>
            <span class="wn-status-text mono" id="wnStatusText">部分來源降級</span>
            <span class="wn-status-chevron mono">▾</span>
          </button>
          <div class="wn-degraded-popover" id="wnDegradedPopover" hidden role="dialog" aria-label="降級來源詳情">
            <div class="wn-degraded-list" id="wnDegradedList"></div>
            <button type="button" class="wn-btn-retry mono" id="wnRetryDegraded">重試失敗來源</button>
          </div>
        </div>
        <div class="wn-list" id="wnList" role="feed" aria-label="新聞列表"></div>
        <div class="wn-empty" id="wnEmpty" hidden>
          <span class="wn-empty-text"></span>
          <button type="button" class="wn-btn-retry mono" id="wnEmptyRetry">重新整理</button>
        </div>
      `;

      // Cache element references
      this._elements.content = drawer;
      this._elements.header = drawer.querySelector('.wn-head');
      this._elements.list = drawer.querySelector('#wnList');
      this._elements.filterBar = drawer.querySelector('#wnFilters');
      this._elements.statusPill = drawer.querySelector('#wnStatusPill');
      this._elements.degradedPopover = drawer.querySelector('#wnDegradedPopover');
      this._elements.refreshBtn = drawer.querySelector('#wnRefreshBtn');
      this._elements.closeBtn = drawer.querySelector('#wnCloseBtn');
      this._elements.updatedAtEl = drawer.querySelector('#wnUpdatedAt');
      this._elements.countBadge = drawer.querySelector('#wnMatchedCount');
      this._elements.symbolSelect = drawer.querySelector('#wnSymbolSelect');
      this._elements.majorOnlyChk = drawer.querySelector('#wnMajorOnly');
      this._elements.emptyEl = drawer.querySelector('#wnEmpty');
      this._elements.emptyTextEl = drawer.querySelector('.wn-empty-text');
      this._elements.emptyRetryBtn = drawer.querySelector('#wnEmptyRetry');
      this._elements.degradedListEl = drawer.querySelector('#wnDegradedList');
      this._elements.retryDegradedBtn = drawer.querySelector('#wnRetryDegraded');
      this._elements.statusTextEl = drawer.querySelector('#wnStatusText');

      // Populate symbol dropdown
      this._updateSymbolDropdown();
    },

    _bindEvents() {
      const { triggerBtn, drawer, refreshBtn, closeBtn, statusPill, degradedPopover, symbolSelect, majorOnlyChk, emptyRetryBtn, retryDegradedBtn } = this._elements;

      // Trigger button: toggle drawer
      triggerBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.toggle();
      });

      // Close button
      closeBtn.addEventListener('click', () => this.close());

      // Refresh button
      refreshBtn.addEventListener('click', () => this.refresh({ manual: true }));

      // Outside click to close
      document.addEventListener('click', (e) => {
        if (this._state.isOpen && !drawer.contains(e.target) && !triggerBtn.contains(e.target)) {
          this.close();
        }
        if (!degradedPopover.hidden && !degradedPopover.contains(e.target) && !statusPill.contains(e.target)) {
          degradedPopover.hidden = true;
        }
      });

      // ESC to close
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && this._state.isOpen) {
          this.close();
        }
      });

      // Market segment buttons
      this._elements.filterBar.querySelectorAll('[data-market]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this._elements.filterBar.querySelectorAll('[data-market]').forEach(b => b.classList.remove('active'));
          btn.classList.add('active');
          this._state.filters.market = btn.dataset.market;
          this._renderList();
        });
      });

      // Time segment buttons
      this._elements.filterBar.querySelectorAll('[data-days]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this._elements.filterBar.querySelectorAll('[data-days]').forEach(b => b.classList.remove('active'));
          btn.classList.add('active');
          this._state.filters.days = Number(btn.dataset.days);
          this._renderList();
        });
      });

      // Symbol select
      symbolSelect.addEventListener('change', () => {
        this._state.filters.symbol = symbolSelect.value;
        this._renderList();
      });

      // Major only toggle
      majorOnlyChk.addEventListener('change', () => {
        this._state.filters.majorOnly = majorOnlyChk.checked;
        this._renderList();
      });

      // Status pill - show degraded popover
      statusPill.addEventListener('click', (e) => {
        e.stopPropagation();
        degradedPopover.hidden = !degradedPopover.hidden;
        if (!degradedPopover.hidden) {
          this._renderDegradedPopover();
        }
      });

      // Retry degraded sources
      retryDegradedBtn.addEventListener('click', () => {
        this.refresh({ manual: true, retryDegraded: true });
        degradedPopover.hidden = true;
      });

      // Empty state retry
      emptyRetryBtn.addEventListener('click', () => this.refresh({ manual: true }));

      // Prevent drawer clicks from closing
      drawer.addEventListener('click', (e) => e.stopPropagation());
    },

    _updateSymbolDropdown() {
      const select = this._elements.symbolSelect;
      if (!select) return;
      const watchlist = this._config.getWatchlist() || [];
      const currentValue = select.value;
      select.innerHTML = '<option value="ALL">全部自選股</option>' +
        watchlist.map(it => `<option value="${this.escapeHtml(it.symbol)}">${this.escapeHtml(it.symbol)}</option>`).join('');
      if ([...select.options].some(o => o.value === currentValue)) {
        select.value = currentValue;
      } else {
        select.value = 'ALL';
        this._state.filters.symbol = 'ALL';
      }
    },

    // --------------------------------------------------------------------
    // Public API
    // --------------------------------------------------------------------
    open() {
      if (this._state.isOpen) return;
      this._state.isOpen = true;
      this._state.filters.symbol = 'ALL'; // Reset to ALL on open per D-02
      this._elements.drawer.hidden = false;
      this._elements.triggerBtn.classList.add('active');
      this._updateSymbolDropdown();
      this._renderList();
      // Focus trap: not needed per D-04 (no full-screen backdrop)
    },

    close() {
      if (!this._state.isOpen) return;
      this._state.isOpen = false;
      this._elements.drawer.hidden = true;
      this._elements.triggerBtn.classList.remove('active');
      this._elements.degradedPopover.hidden = true;
    },

    toggle() {
      if (this._state.isOpen) this.close(); else this.open();
    },

    refresh(opts = {}) {
      if (this._state.loading && !opts.manual) return;
      this._fetchNews(opts);
    },

    scheduleBootPreload() {
      // Wait 4 seconds after initial load, then silently fetch once for 24h badge
      if (this._bootPreloadTimer) clearTimeout(this._bootPreloadTimer);
      this._bootPreloadTimer = setTimeout(() => {
        this._fetchNews({ silent: true, bootPreload: true });
        // Start 12-minute polling
        this._startPolling();
      }, 4000);
    },

    onWatchlistChanged(items, meta = {}) {
      this._updateSymbolDropdown();
      // If a new symbol was added, immediately refresh
      if (meta.addedSymbol) {
        this.refresh({ manual: false, addedSymbol: meta.addedSymbol });
      }
    },

    onActiveSymbolChanged(sym) {
      this._state.activeSymbol = sym;
      if (this._state.isOpen) {
        this._renderList(); // Re-render to update active tag highlights
      }
    },

    // --------------------------------------------------------------------
    // Internal: Fetch & Render
    // --------------------------------------------------------------------
    async _fetchNews(opts = {}) {
      const { silent, manual, bootPreload, addedSymbol, retryDegraded } = opts;
      if (this._state.loading && !manual && !retryDegraded) return;

      this._state.loading = true;
      if (!silent) this._setLoadingState(true);

      const params = new URLSearchParams();
      if (manual || retryDegraded) params.set('refresh', '1');
      if (retryDegraded) params.set('retry_degraded', '1');
      if (addedSymbol) params.set('added_symbol', addedSymbol);
      // Pass current filters to backend for server-side filtering
      if (this._state.filters.market && this._state.filters.market !== 'ALL') {
        params.set('market', this._state.filters.market);
      }
      if (this._state.filters.symbol && this._state.filters.symbol !== 'ALL') {
        params.set('symbol', this._state.filters.symbol);
      }
      params.set('days', String(this._state.filters.days));
      params.set('major_only', this._state.filters.majorOnly ? '1' : '0');

      try {
        const res = await fetch(`/api/watchlist/news?${params.toString()}`, { cache: 'no-store' });
        const data = await res.json().catch(() => ({}));

        if (!res.ok || !data.ok) {
          throw new Error(data.error || `HTTP ${res.status}`);
        }

        this._state.items = data.items || [];
        this._state.updatedAt = data.updatedAt || Date.now();
        this._state.stale = Boolean(data.stale);
        this._state.partialFailure = Boolean(data.partialFailure);
        this._state.degradedSources = data.degradedSources || [];
        this._state.count24h = Number(data.count24h) || 0;
        this._state.error = null;

        this._renderHeader();
        this._renderList();
        this._updateBadge();

      } catch (err) {
        this._state.error = String(err);
        this._state.stale = false;
        this._state.partialFailure = true;
        if (!silent) {
          this._renderHeader();
          this._renderList();
        }
        console.warn('[WatchlistNews] fetch failed:', err);
      } finally {
        this._state.loading = false;
        if (!silent) this._setLoadingState(false);
      }
    },

    _startPolling() {
      if (this._pollTimer) clearInterval(this._pollTimer);
      this._pollTimer = setInterval(() => {
        if (!this._state.isOpen && !document.hidden) {
          this._fetchNews({ silent: true });
        }
      }, 720000); // 12 minutes
    },

    _setLoadingState(isLoading) {
      this._elements.triggerBtn.classList.toggle('is-loading', isLoading);
      this._elements.refreshBtn.classList.toggle('is-loading', isLoading);
    },

    _renderHeader() {
      const { updatedAtEl, statusPill, statusTextEl, degradedPopover } = this._elements;
      const { updatedAt, stale, partialFailure, degradedSources, count24h } = this._state;

      if (updatedAtEl) {
        updatedAtEl.textContent = updatedAt ? `上次更新 ${new Date(updatedAt).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' })}` : '尚未載入';
      }

      const isDegraded = stale || partialFailure;
      if (statusPill) {
        statusPill.hidden = !isDegraded;
        if (isDegraded) {
          const srcNames = [...new Set((degradedSources || []).map(s =>
            typeof s === 'string' ? (s.split(':')[0] || '未知') : (s.source || s.market || '未知')
          ))].join('、');
          statusTextEl.textContent = srcNames ? `部分來源降級：${srcNames}` : '部分來源降級';
        }
      }
    },

    _updateBadge() {
      const { badge, degradedDot } = this._elements;
      if (badge) {
        badge.textContent = String(this._state.count24h);
        badge.hidden = this._state.count24h === 0;
      }
      if (degradedDot) {
        degradedDot.hidden = !(this._state.stale || this._state.partialFailure);
      }
    },

    _renderDegradedPopover() {
      const { degradedListEl } = this._elements;
      const { degradedSources } = this._state;
      if (!degradedListEl) return;

      if (!Array.isArray(degradedSources) || !degradedSources.length) {
        degradedListEl.innerHTML = '<div class="wn-degraded-item">無降級來源資訊</div>';
        return;
      }

      degradedListEl.innerHTML = degradedSources.map(src => {
        if (typeof src === 'string') {
          const parts = src.split(':');
          const source = parts[0] || '未知';
          const sym = parts[1] || '';
          const reason = parts.slice(2).join(':') || '逾時/失敗';
          return `
            <div class="wn-degraded-item">
              <span class="wn-degraded-source mono">${this.escapeHtml(source)}</span>
              <span class="wn-degraded-symbols mono">${this.escapeHtml(sym)}</span>
              <span class="wn-degraded-reason mono">${this.escapeHtml(reason)}</span>
            </div>
          `;
        }
        return `
          <div class="wn-degraded-item">
            <span class="wn-degraded-source mono">${this.escapeHtml(src.source || src.market || '未知')}</span>
            <span class="wn-degraded-symbols mono">${this.escapeHtml((src.symbols || []).join(', '))}</span>
            <span class="wn-degraded-reason mono">${this.escapeHtml(src.reason || '逾時/失敗')}</span>
          </div>
        `;
      }).join('');
    },

    _renderList() {
      const { list, emptyEl, emptyTextEl } = this._elements;
      if (!list) return;

      const { items, filters, activeSymbol, summaryCache, expandedId } = this._state;
      const nowMs = Date.now();

      // Apply filters
      const filtered = this.filterAndCapNewsItems(items, {
        ...filters,
        nowMs
      });

      if (!filtered.length) {
        list.innerHTML = '';
        emptyEl.hidden = false;
        let msg = '此條件下無符合新聞';
        if ((this._config.getWatchlist() || []).length === 0) msg = '尚無自選股';
        else if (this._state.error) msg = '暫時無法取得新聞';
        emptyTextEl.textContent = msg;
        this._elements.countBadge.textContent = '0 則';
        return;
      }

      emptyEl.hidden = true;
      this._elements.countBadge.textContent = `${filtered.length} 則`;

      list.innerHTML = filtered.map((it, idx) => this._renderRow(it, idx, nowMs, activeSymbol, expandedId, summaryCache)).join('');

      // Bind row events
      list.querySelectorAll('.wn-row').forEach((row) => {
        const id = row.dataset.newsId;
        // Row click toggles accordion
        row.addEventListener('click', (e) => {
          // Ignore clicks on tags/buttons inside
          if (e.target.closest('.wn-sym-tag, .wn-event-tag, .wn-btn-open, .wn-lang-toggle, .wn-detail')) return;
          this._toggleExpanded(id);
        });
      });

      // Symbol tag clicks - switch main chart
      list.querySelectorAll('.wn-sym-tag').forEach((tag) => {
        tag.addEventListener('click', (e) => {
          e.stopPropagation();
          const sym = tag.dataset.symbol;
          if (sym && this._config.onSelectSymbol) {
            this._config.onSelectSymbol(sym);
          }
        });
      });

      // Open original button
      list.querySelectorAll('.wn-btn-open').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const url = btn.dataset.url;
          if (url) window.open(url, '_blank', 'noopener,noreferrer');
        });
      });

      // Language toggle
      list.querySelectorAll('.wn-lang-toggle').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const id = btn.dataset.newsId;
          const cache = summaryCache.get(id);
          if (cache) {
            cache.showOriginal = !cache.showOriginal;
            this._renderList(); // Re-render to show original/translated
          }
        });
      });

      // Trigger on-demand translation for expanded items
      if (expandedId) {
        const item = filtered.find(it => this._getItemId(it) === expandedId);
        if (item && !item.isZhHant) {
          this._ensureTranslation(expandedId, item);
        }
      }
    },

    _getItemId(item) {
      return item.id || item.link || `${item.symbol}|${item.title}|${item.publishedAt}`;
    },

    _renderRow(item, index, nowMs, activeSymbol, expandedId, summaryCache) {
      const id = this._getItemId(item);
      const isExpanded = expandedId === id;
      const isMajor = Boolean(item.isMajor);
      const symbols = Array.isArray(item.symbols) && item.symbols.length ? item.symbols : [item.symbol].filter(Boolean);
      const relTime = this.formatRelativeTime(item.publishedAt, nowMs);
      const cache = summaryCache.get(id) || {};
      const showOriginal = cache.showOriginal !== false; // default to original

      const pubMs = toEpochMs(item.publishedAt);
      const isoDatetime = Number.isFinite(pubMs) ? new Date(pubMs).toISOString() : '';
      let rowHtml = `
        <article class="wn-row${isMajor ? ' is-major' : ''}" data-news-id="${this.escapeHtml(id)}">
          <time class="wn-time mono" datetime="${this.escapeHtml(isoDatetime)}">${relTime}</time>
          <div class="wn-tags">
      `;

      // Symbol tags
      symbols.forEach((sym) => {
        const isActive = sym === activeSymbol;
        rowHtml += `<span class="wn-sym-tag${isActive ? ' is-active-chart' : ''}" data-symbol="${this.escapeHtml(sym)}">${this.escapeHtml(sym)}</span>`;
      });

      // Event tag (major)
      const eventText = item.eventLabel || item.eventType;
      if (isMajor && eventText) {
        rowHtml += `<span class="wn-event-tag">${this.escapeHtml(eventText)}</span>`;
      }

      rowHtml += `
          </div>
          <h3 class="wn-title">${this.escapeHtml(item.title || '')}</h3>
          <span class="wn-chevron mono">${isExpanded ? '▼' : '▶'}</span>
        </article>
      `;

      // Expanded detail
      if (isExpanded) {
        const summary = showOriginal ? (item.summary || '') : (cache.translatedText || '');
        const isTranslated = !showOriginal && cache.translated;
        const fallbackReason = cache.fallbackReason;
        const srcs = Array.isArray(item.relatedSources) ? item.relatedSources : [];
        const safeUrl = this.sanitizeExternalUrl(item.url || item.link);
        const mergedSrcLabels = srcs
          .map(s => this.escapeHtml(typeof s === 'string' ? s : ((s && s.publisher) || '')))
          .filter(Boolean)
          .join(', ');

        rowHtml += `
          <div class="wn-detail" data-news-id="${this.escapeHtml(id)}">
            <div class="wn-detail-meta">
              <span class="wn-publisher mono">${this.escapeHtml(item.publisher || '未知來源')}</span>
              ${mergedSrcLabels ? `<span class="wn-sources mono">合併來源: ${mergedSrcLabels}</span>` : ''}
            </div>
            <div class="wn-summary-wrap">
              ${!item.isZhHant && cache.loading ? `
                <div class="wn-skeleton">
                  <div class="wn-skeleton-line"></div>
                  <div class="wn-skeleton-line"></div>
                </div>
              ` : ''}
              <div class="wn-summary-text ${!item.isZhHant && cache.loading ? 'hidden' : ''}">${this.escapeHtml(summary)}</div>
              ${!item.isZhHant ? `
                <div class="wn-lang-toggle-wrap">
                  <button type="button" class="wn-lang-toggle mono" data-news-id="${this.escapeHtml(id)}">
                    ${showOriginal ? '看翻譯' : '看原文'}
                  </button>
                  ${fallbackReason ? `<span class="wn-fallback-notice mono">${this.escapeHtml(fallbackReason)}</span>` : ''}
                </div>
              ` : ''}
            </div>
            ${safeUrl ? `
              <a class="wn-btn-open mono" href="${safeUrl}" target="_blank" rel="noopener noreferrer" data-url="${safeUrl}">閱讀原文 ↗</a>
            ` : ''}
          </div>
        `;
      }

      return rowHtml;
    },

    _toggleExpanded(id) {
      this._state.expandedId = this._state.expandedId === id ? null : id;
      this._renderList();
    },

    async _ensureTranslation(newsId, item) {
      const cache = this._state.summaryCache.get(newsId) || { loading: false };
      if (cache.loading || cache.translated) return;

      cache.loading = true;
      this._state.summaryCache.set(newsId, cache);
      this._renderList(); // Show skeleton

      try {
        const res = await fetch('/api/watchlist/news/translate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: newsId, text: item.summary || item.title, lang: 'zh-Hant' })
        });
        const data = await res.json().catch(() => ({}));

        if (data.ok && data.translated && data.text) {
          cache.translatedText = data.text;
          cache.translated = true;
          cache.showOriginal = false;
          cache.fallbackReason = data.fallbackReason || null;
        } else {
          cache.fallbackReason = data.fallbackReason || '翻譯暫時不可用，顯示原文';
        }
      } catch (err) {
        cache.fallbackReason = '翻譯請求失敗，顯示原文';
      } finally {
        cache.loading = false;
        this._state.summaryCache.set(newsId, cache);
        this._renderList();
      }
    },

    // Cleanup
    destroy() {
      if (this._pollTimer) clearInterval(this._pollTimer);
      if (this._bootPreloadTimer) clearTimeout(this._bootPreloadTimer);
      this._elements.drawer.innerHTML = '';
      this._elements = {};
      this._config = {};
    }
  };

  // Export for browser and Node (testing)
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = WatchlistNews;
  } else {
    global.WatchlistNews = WatchlistNews;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);