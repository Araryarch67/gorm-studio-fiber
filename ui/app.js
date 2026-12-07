(() => {
  const cfg = window.__GORM_STUDIO_CONFIG__ || { apiBase: '/studio/api', title: 'GORM Studio' };

  const state = {
    info: null,
    activeDB: '',
    models: [],
    currentTable: null,
    currentModel: null,
    activeTab: 'data',
    compact: false,
    queryAutoTimer: null,
    records: [],
    total: 0,
    page: 1,
    pageSize: 25,
    totalPages: 1,
    sortBy: '',
    sortDir: 'asc',
    search: '',
    softDelete: 'all',
    filters: [],
    hiddenColumns: new Set(),
    selectedIds: new Set(),
    drawerMode: null,
    editingRecord: null,
    lastSQLResult: null,
    sqlHistory: [],
    erdZoom: 1,
    erdPositions: {},
    erdFocusedTable: null,
    openTabs: [],
    sqlTabs: [{ id: 1, name: 'Query 1', sql: '' }],
    activeSQLTabId: 1,
    sqlParams: {},
  };

  const $ = (id) => document.getElementById(id);

  let recordsAbortController = null;

  async function api(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    if (state.activeDB) headers['X-Studio-DB'] = state.activeDB;

    let res;
    try {
      res = await fetch(cfg.apiBase + path, {
        ...options,
        headers,
      });
    } catch (netErr) {
      if (netErr && netErr.name === 'AbortError') throw netErr;
      throw new Error('Cannot reach Fiber server — verify your app is running');
    }

    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { error: text }; }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  function escapeHtml(val) {
    return String(val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // =========================================================================
  // Sonner-Style Stacked Toasts (with optional Undo action)
  // =========================================================================
  const TOAST_ICONS = {
    success: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6"><polyline points="20 6 9 17 4 12"/></svg>',
    error: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
  };

  function toast(title, opts = {}) {
    if (typeof opts === 'string') opts = { type: opts };
    const type = opts.type || 'success';
    const duration = opts.duration || (opts.onAction ? 5000 : 3400);

    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.innerHTML = `
      <span class="toast-icon">${TOAST_ICONS[type] || TOAST_ICONS.info}</span>
      <div class="toast-content">
        <div class="toast-title">${escapeHtml(title)}</div>
        ${opts.description ? `<div class="toast-desc">${escapeHtml(opts.description)}</div>` : ''}
      </div>
      ${opts.actionLabel ? `<button type="button" class="toast-action">${escapeHtml(opts.actionLabel)}</button>` : ''}
      <button type="button" class="toast-close" aria-label="Close">&times;</button>
    `;

    let closed = false;
    const dismiss = () => {
      if (closed) return;
      closed = true;
      el.classList.add('leaving');
      setTimeout(() => el.remove(), 190);
    };

    if (opts.actionLabel && opts.onAction) {
      el.querySelector('.toast-action').addEventListener('click', () => {
        opts.onAction();
        dismiss();
      });
    }
    el.querySelector('.toast-close').addEventListener('click', dismiss);

    const container = $('toastContainer');
    container.appendChild(el);
    while (container.children.length > 4) container.firstElementChild.remove();
    setTimeout(dismiss, duration);
  }

  // =========================================================================
  // Date / Time Formatting Helpers
  // =========================================================================
  const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const MONTHS_FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  function pad2(n) { return String(n).padStart(2, '0'); }

  function parseDateValue(val) {
    if (!val) return null;
    const d = new Date(val);
    return isNaN(d.getTime()) ? null : d;
  }

  function formatRFC3339Local(d) {
    const tzOffset = -d.getTimezoneOffset();
    const sign = tzOffset >= 0 ? '+' : '-';
    const abs = Math.abs(tzOffset);
    const offH = pad2(Math.floor(abs / 60));
    const offM = pad2(abs % 60);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}${sign}${offH}:${offM}`;
  }

  function formatHumanDate(val) {
    const d = parseDateValue(val);
    if (!d) return { dateStr: String(val), timeStr: '' };
    const dateStr = `${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
    const timeStr = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    return { dateStr, timeStr };
  }

  // =========================================================================
  // Floating Smart Cell Picker Popover Engine
  // =========================================================================
  function closePopover() {
    const pop = $('cellPopover');
    pop.classList.add('hidden');
    pop.innerHTML = '';
  }

  function positionPopover(anchorEl) {
    const pop = $('cellPopover');
    pop.classList.remove('hidden');
    const rect = anchorEl.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();

    let top = rect.bottom + 6;
    let left = rect.left;

    if (top + popRect.height > window.innerHeight - 12) {
      top = Math.max(12, rect.top - popRect.height - 6);
    }
    if (left + popRect.width > window.innerWidth - 12) {
      left = Math.max(12, window.innerWidth - popRect.width - 12);
    }
    pop.style.top = `${top}px`;
    pop.style.left = `${left}px`;
  }

  async function saveCellUpdate(rec, col, newVal, onSaved) {
    const oldVal = rec[col.name];
    if (String(newVal) === String(oldVal) && (newVal === null) === (oldVal === null)) {
      closePopover();
      return;
    }
    try {
      const pk = rec[state.currentModel.primaryKey];
      const updated = await api(`/models/${encodeURIComponent(state.currentTable)}/records/${encodeURIComponent(pk)}`, {
        method: 'PUT',
        body: JSON.stringify({ [col.name]: newVal }),
      });
      Object.assign(rec, updated);
      closePopover();
      if (onSaved) onSaved();

      const preview = newVal === null ? 'NULL' : (col.dataType === 'datetime' ? formatHumanDate(newVal).dateStr + ' ' + formatHumanDate(newVal).timeStr : String(newVal));
      toast(`Updated ${col.name}`, {
        type: 'success',
        description: preview,
        actionLabel: 'Undo',
        onAction: async () => {
          try {
            const reverted = await api(`/models/${encodeURIComponent(state.currentTable)}/records/${encodeURIComponent(pk)}`, {
              method: 'PUT',
              body: JSON.stringify({ [col.name]: oldVal }),
            });
            Object.assign(rec, reverted);
            if (onSaved) onSaved();
            toast(`Reverted ${col.name}`, { type: 'info' });
          } catch (e) {
            toast('Undo failed', { type: 'error', description: e.message });
          }
        },
      });
    } catch (err) {
      toast(`Failed to update ${col.name}`, { type: 'error', description: err.message });
    }
  }

  // 1. Custom Calendar + Time Picker Popover
  function openDateTimePicker(anchorEl, initialVal, col, onCommit) {
    const pop = $('cellPopover');
    const parsed = parseDateValue(initialVal) || new Date();
    let viewYear = parsed.getFullYear();
    let viewMonth = parsed.getMonth();
    let selected = new Date(parsed.getTime());

    function render() {
      const today = new Date();
      const firstDay = new Date(viewYear, viewMonth, 1).getDay();
      const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
      const prevMonthDays = new Date(viewYear, viewMonth, 0).getDate();

      let daysHtml = '';
      for (let i = firstDay - 1; i >= 0; i--) {
        daysHtml += `<button type="button" class="cal-day other-month" data-offset="-1" data-day="${prevMonthDays - i}">${prevMonthDays - i}</button>`;
      }
      for (let d = 1; d <= daysInMonth; d++) {
        const isToday = d === today.getDate() && viewMonth === today.getMonth() && viewYear === today.getFullYear();
        const isSel = d === selected.getDate() && viewMonth === selected.getMonth() && viewYear === selected.getFullYear();
        daysHtml += `<button type="button" class="cal-day ${isToday ? 'today' : ''} ${isSel ? 'selected' : ''}" data-offset="0" data-day="${d}">${d}</button>`;
      }
      const totalCells = firstDay + daysInMonth;
      const remaining = (7 - (totalCells % 7)) % 7;
      for (let d = 1; d <= remaining; d++) {
        daysHtml += `<button type="button" class="cal-day other-month" data-offset="1" data-day="${d}">${d}</button>`;
      }

      pop.innerHTML = `
        <div class="popover-header">
          <span class="popover-title">${escapeHtml(col.name)} <span class="col-type-tag">datetime</span></span>
          <button type="button" class="toast-close" id="popClose">&times;</button>
        </div>
        <div class="cal-nav">
          <button type="button" class="icon-btn" id="calPrev" style="width:24px;height:24px;">&lsaquo;</button>
          <span class="cal-month-label">${MONTHS_FULL[viewMonth]} ${viewYear}</span>
          <button type="button" class="icon-btn" id="calNext" style="width:24px;height:24px;">&rsaquo;</button>
        </div>
        <div class="cal-weekdays"><span>Su</span><span>Mo</span><span>Tu</span><span>We</span><span>Th</span><span>Fr</span><span>Sa</span></div>
        <div class="cal-grid">${daysHtml}</div>
        <div class="time-row">
          <span class="muted" style="font-size:11px;margin-right:4px;">Time</span>
          <input type="number" class="time-input" id="calH" min="0" max="23" value="${pad2(selected.getHours())}" />
          <span>:</span>
          <input type="number" class="time-input" id="calM" min="0" max="59" value="${pad2(selected.getMinutes())}" />
          <span>:</span>
          <input type="number" class="time-input" id="calS" min="0" max="59" value="${pad2(selected.getSeconds())}" />
        </div>
        <div class="preset-chips">
          <button type="button" class="preset-chip" data-preset="now">Now</button>
          <button type="button" class="preset-chip" data-preset="today0">Today 00:00</button>
          <button type="button" class="preset-chip" data-preset="-1d">-1 day</button>
          <button type="button" class="preset-chip" data-preset="+1d">+1 day</button>
          <button type="button" class="preset-chip" data-preset="+7d">+7 days</button>
        </div>
        <div class="popover-footer">
          ${col.nullable ? '<button type="button" class="btn btn-ghost btn-sm" id="popNull">Set NULL</button>' : ''}
          <div class="popover-footer-right">
            <button type="button" class="btn btn-secondary btn-sm" id="popCancel">Cancel</button>
            <button type="button" class="btn btn-primary btn-sm" id="popSave">Apply</button>
          </div>
        </div>
      `;

      pop.querySelector('#popClose').addEventListener('click', closePopover);
      pop.querySelector('#popCancel').addEventListener('click', closePopover);
      pop.querySelector('#calPrev').addEventListener('click', () => {
        viewMonth--;
        if (viewMonth < 0) { viewMonth = 11; viewYear--; }
        render();
      });
      pop.querySelector('#calNext').addEventListener('click', () => {
        viewMonth++;
        if (viewMonth > 11) { viewMonth = 0; viewYear++; }
        render();
      });

      const syncTimeInputs = () => {
        const h = Math.min(23, Math.max(0, parseInt(pop.querySelector('#calH').value, 10) || 0));
        const m = Math.min(59, Math.max(0, parseInt(pop.querySelector('#calM').value, 10) || 0));
        const s = Math.min(59, Math.max(0, parseInt(pop.querySelector('#calS').value, 10) || 0));
        selected.setHours(h, m, s, 0);
      };

      pop.querySelectorAll('.cal-day').forEach((btn) => {
        btn.addEventListener('click', () => {
          syncTimeInputs();
          const off = parseInt(btn.dataset.offset, 10);
          const day = parseInt(btn.dataset.day, 10);
          selected = new Date(viewYear, viewMonth + off, day, selected.getHours(), selected.getMinutes(), selected.getSeconds());
          viewYear = selected.getFullYear();
          viewMonth = selected.getMonth();
          render();
        });
      });

      pop.querySelectorAll('.preset-chip').forEach((btn) => {
        btn.addEventListener('click', () => {
          const p = btn.dataset.preset;
          if (p === 'now') selected = new Date();
          else if (p === 'today0') { selected = new Date(); selected.setHours(0, 0, 0, 0); }
          else if (p === '-1d') selected = new Date(selected.getTime() - 86400000);
          else if (p === '+1d') selected = new Date(selected.getTime() + 86400000);
          else if (p === '+7d') selected = new Date(selected.getTime() + 7 * 86400000);
          viewYear = selected.getFullYear();
          viewMonth = selected.getMonth();
          render();
        });
      });

      const nullBtn = pop.querySelector('#popNull');
      if (nullBtn) nullBtn.addEventListener('click', () => onCommit(null));

      pop.querySelector('#popSave').addEventListener('click', () => {
        syncTimeInputs();
        onCommit(formatRFC3339Local(selected));
      });

      positionPopover(anchorEl);
    }

    render();
  }

  // 2. Smart Searchable Foreign Key Picker Popover
  function openFKPicker(anchorEl, rec, col, onSaved) {
    const [targetTable, targetCol] = col.foreignKey.split('.');
    const pop = $('cellPopover');
    pop.innerHTML = `
      <div class="popover-header">
        <span class="popover-title">${escapeHtml(col.name)} <span class="fk-tag">FK → ${escapeHtml(targetTable)}</span></span>
        <button type="button" class="toast-close" id="popClose">&times;</button>
      </div>
      <div class="search-box">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
        <input type="text" id="fkSearch" placeholder="Search ${escapeHtml(targetTable)}..." autocomplete="off" />
      </div>
      <div id="fkList" class="fk-picker-list"><div class="muted" style="padding:12px;text-align:center;">Loading...</div></div>
      <div class="popover-footer">
        ${col.nullable ? '<button type="button" class="btn btn-ghost btn-sm" id="popNull">Set NULL</button>' : ''}
        <div class="popover-footer-right">
          <button type="button" class="btn btn-secondary btn-sm" id="popCancel">Cancel</button>
        </div>
      </div>
    `;
    pop.querySelector('#popClose').addEventListener('click', closePopover);
    pop.querySelector('#popCancel').addEventListener('click', closePopover);
    const nullBtn = pop.querySelector('#popNull');
    if (nullBtn) nullBtn.addEventListener('click', () => saveCellUpdate(rec, col, null, onSaved));

    positionPopover(anchorEl);
    const searchInput = pop.querySelector('#fkSearch');
    searchInput.focus();

    async function loadOptions(q = '') {
      try {
        const res = await api(`/models/${encodeURIComponent(targetTable)}/records?pageSize=20&search=${encodeURIComponent(q)}`);
        const list = pop.querySelector('#fkList');
        list.innerHTML = '';
        if (!res.records || res.records.length === 0) {
          list.innerHTML = '<div class="muted" style="padding:12px;text-align:center;">No matching records</div>';
          return;
        }
        res.records.forEach((item) => {
          const val = item[targetCol];
          const labelKey = Object.keys(item).find((k) => ['name', 'title', 'email', 'username', 'label'].includes(k.toLowerCase()));
          const label = labelKey && item[labelKey] ? `${item[labelKey]}` : '';
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `fk-picker-item ${String(val) === String(rec[col.name]) ? 'selected' : ''}`;
          btn.innerHTML = `<span><strong>#${escapeHtml(val)}</strong> ${label ? '· ' + escapeHtml(label) : ''}</span><span class="muted" style="font-size:11px;">Select</span>`;
          btn.addEventListener('click', () => saveCellUpdate(rec, col, val, onSaved));
          list.appendChild(btn);
        });
      } catch (err) {
        pop.querySelector('#fkList').innerHTML = `<div class="muted" style="padding:10px;">${escapeHtml(err.message)}</div>`;
      }
    }

    let timer = null;
    searchInput.addEventListener('input', (e) => {
      clearTimeout(timer);
      timer = setTimeout(() => loadOptions(e.target.value), 180);
    });
    loadOptions();
  }

  // 3. Number Stepper / Text / JSON Popover
  function openValuePopover(anchorEl, rec, col, onSaved) {
    const pop = $('cellPopover');
    const curVal = rec[col.name];
    const isNum = col.dataType === 'int' || col.dataType === 'float';
    const isJson = col.dataType === 'json';
    const isLong = isJson || (curVal && String(curVal).length > 36);

    let editorHtml = '';
    if (isNum) {
      editorHtml = `
        <div class="num-stepper">
          <button type="button" class="btn btn-secondary btn-sm" id="numDec">&minus;</button>
          <input type="number" id="popVal" step="${col.dataType === 'float' ? 'any' : '1'}" value="${curVal !== null && curVal !== undefined ? escapeHtml(curVal) : ''}" />
          <button type="button" class="btn btn-secondary btn-sm" id="numInc">+</button>
        </div>
      `;
    } else if (isLong) {
      editorHtml = `<textarea id="popVal" class="form-input" rows="5" style="resize:vertical;">${curVal !== null && curVal !== undefined ? escapeHtml(curVal) : ''}</textarea>`;
    } else {
      editorHtml = `<input type="text" id="popVal" class="form-input" value="${curVal !== null && curVal !== undefined ? escapeHtml(curVal) : ''}" />`;
    }

    pop.innerHTML = `
      <div class="popover-header">
        <span class="popover-title">${escapeHtml(col.name)} <span class="col-type-tag">${escapeHtml(col.dataType)}</span></span>
        <button type="button" class="toast-close" id="popClose">&times;</button>
      </div>
      ${editorHtml}
      <div class="popover-footer">
        <div style="display:flex;gap:4px;">
          ${col.nullable ? '<button type="button" class="btn btn-ghost btn-sm" id="popNull">NULL</button>' : ''}
          ${isJson ? '<button type="button" class="btn btn-ghost btn-sm" id="popFmtJson">Format</button>' : ''}
        </div>
        <div class="popover-footer-right">
          <button type="button" class="btn btn-secondary btn-sm" id="popCancel">Cancel</button>
          <button type="button" class="btn btn-primary btn-sm" id="popSave">Save</button>
        </div>
      </div>
    `;

    positionPopover(anchorEl);
    const input = pop.querySelector('#popVal');
    input.focus();
    if (input.select) input.select();

    const commit = () => {
      const raw = input.value;
      if (raw === '' && col.nullable && col.dataType !== 'string') {
        saveCellUpdate(rec, col, null, onSaved);
        return;
      }
      if (col.dataType === 'int' && raw !== '') saveCellUpdate(rec, col, parseInt(raw, 10), onSaved);
      else if (col.dataType === 'float' && raw !== '') saveCellUpdate(rec, col, parseFloat(raw), onSaved);
      else saveCellUpdate(rec, col, raw, onSaved);
    };

    pop.querySelector('#popClose').addEventListener('click', closePopover);
    pop.querySelector('#popCancel').addEventListener('click', closePopover);
    pop.querySelector('#popSave').addEventListener('click', commit);

    const nullBtn = pop.querySelector('#popNull');
    if (nullBtn) nullBtn.addEventListener('click', () => saveCellUpdate(rec, col, null, onSaved));

    if (isNum) {
      const step = col.dataType === 'float' ? 0.5 : 1;
      pop.querySelector('#numDec').addEventListener('click', () => { input.value = String((parseFloat(input.value) || 0) - step); });
      pop.querySelector('#numInc').addEventListener('click', () => { input.value = String((parseFloat(input.value) || 0) + step); });
    }
    if (isJson) {
      pop.querySelector('#popFmtJson').addEventListener('click', () => {
        try { input.value = JSON.stringify(JSON.parse(input.value), null, 2); }
        catch (e) { toast('Invalid JSON', { type: 'error', description: e.message }); }
      });
    }

    // Smart Distinct / Enum suggestions for string columns
    if (col.dataType === 'string' && !isLong) {
      api(`/models/${encodeURIComponent(state.currentTable)}/distinct?column=${encodeURIComponent(col.name)}`)
        .then((res) => {
          const vals = (res.values || []).slice(0, 8);
          if (vals.length > 0 && vals.length <= 8 && !pop.classList.contains('hidden')) {
            const chips = document.createElement('div');
            chips.className = 'preset-chips';
            vals.forEach((v) => {
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'preset-chip';
              btn.textContent = String(v);
              btn.addEventListener('click', () => { input.value = String(v); commit(); });
              chips.appendChild(btn);
            });
            pop.querySelector('.popover-footer').before(chips);
            positionPopover(anchorEl);
          }
        })
        .catch(() => {});
    }

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closePopover();
      if (e.key === 'Enter' && (!isLong || e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        commit();
      }
    });
  }

  // =========================================================================
  // Theme & SQL History
  // =========================================================================
  function initTheme() {
    const saved = localStorage.getItem('gorm-studio-theme') || 'dark';
    applyTheme(saved);
    $('btnThemeToggle').addEventListener('click', toggleTheme);
  }

  function toggleTheme() {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    localStorage.setItem('gorm-studio-theme', next);
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    $('iconSun').classList.toggle('hidden', theme !== 'dark');
    $('iconMoon').classList.toggle('hidden', theme === 'dark');
  }

  function loadSQLHistory() {
    try { state.sqlHistory = JSON.parse(localStorage.getItem('gorm-studio-sql-history') || '[]'); }
    catch (_) { state.sqlHistory = []; }
    renderSQLHistory();
  }

  function pushSQLHistory(sql) {
    const clean = sql.trim();
    if (!clean) return;
    state.sqlHistory = [clean, ...state.sqlHistory.filter((q) => q !== clean)].slice(0, 8);
    localStorage.setItem('gorm-studio-sql-history', JSON.stringify(state.sqlHistory));
    renderSQLHistory();
  }

  function renderSQLHistory() {
    const container = $('sqlHistoryChips');
    container.innerHTML = '';
    state.sqlHistory.forEach((q) => {
      const btn = document.createElement('button');
      btn.className = 'history-chip';
      btn.textContent = q;
      btn.title = q;
      btn.addEventListener('click', () => { $('sqlInput').value = q; $('sqlInput').focus(); });
      container.appendChild(btn);
    });
  }

  // =========================================================================
  // Init & Event Bindings
  // =========================================================================
  async function init() {
    initTheme();
    loadSQLHistory();
    bindEvents();

    try {
      const [info, modelsResp] = await Promise.all([api('/info'), api('/models')]);
      state.info = info;
      state.activeDB = info.activeDB || '';
      state.pageSize = info.defaultPageSize || 25;
      $('pageSizeSelect').value = String(state.pageSize);
      $('brandTitle').textContent = info.title || 'GORM Studio';
      $('dialectBadge').textContent = info.database ? `${info.dialect} · ${info.database}` : info.dialect;
      $('versionLabel').textContent = `v${info.version}`;

      // Multi-DB Switcher
      if (info.databases && info.databases.length > 1) {
        const sw = $('dbSwitcher');
        sw.innerHTML = info.databases.map((d) => `<option value="${escapeHtml(d)}" ${d === info.activeDB ? 'selected' : ''}>DB: ${escapeHtml(d)}</option>`).join('');
        sw.classList.remove('hidden');
      }

      if (info.readOnly) {
        $('readOnlyBadge').classList.remove('hidden');
        $('btnAddRecord').classList.add('hidden');
        $('btnImportModal').classList.add('hidden');
      }
      if (info.disableSQLConsole) $('tabSQL').classList.add('hidden');
      if (!info.queryLogEnabled) $('tabQueries').classList.add('hidden');

      state.models = modelsResp.models || [];
      renderSidebar();

      if (state.models.length > 0) selectModel(state.models[0].tableName);
      else {
        $('emptyState').classList.remove('hidden');
        $('viewData').classList.add('hidden');
      }
    } catch (err) {
      toast('Connection error', { type: 'error', description: err.message });
    }
  }

  function bindEvents() {
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    $('modelSearch').addEventListener('input', () => renderSidebar());

    $('btnRefreshSchema').addEventListener('click', async () => {
      try {
        const res = await api('/refresh', { method: 'POST' });
        state.models = res.models || [];
        renderSidebar();
        if (state.currentTable) {
          const found = state.models.find((m) => m.tableName === state.currentTable);
          if (found) {
            state.currentModel = found;
            await loadRecords();
            renderSchemaView();
          }
        }
        if (state.activeTab === 'erd') renderERD();
        toast('Schema synced', { description: `${state.models.length} models loaded` });
      } catch (err) {
        toast('Refresh failed', { type: 'error', description: err.message });
      }
    });

    let searchTimer = null;
    $('recordSearch').addEventListener('input', (e) => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.search = e.target.value;
        state.page = 1;
        loadRecords();
      }, 220);
    });

    $('softDeleteSelect').addEventListener('change', (e) => {
      state.softDelete = e.target.value;
      state.page = 1;
      loadRecords();
    });

    $('btnReloadRecords').addEventListener('click', () => loadRecords());

    // Filters
    $('btnToggleFilters').addEventListener('click', () => {
      $('filterPanel').classList.toggle('hidden');
      if (!$('filterPanel').classList.contains('hidden') && $('filterRows').children.length === 0) addFilterRow();
    });
    $('btnAddFilterRow').addEventListener('click', () => addFilterRow());
    $('btnClearFilters').addEventListener('click', () => {
      state.filters = [];
      $('filterRows').innerHTML = '';
      updateFilterBadge();
      state.page = 1;
      loadRecords();
    });
    $('btnApplyFilters').addEventListener('click', () => {
      state.filters = collectFilters();
      updateFilterBadge();
      state.page = 1;
      loadRecords();
    });

    // Multi-DB switcher
    $('dbSwitcher').addEventListener('change', async (e) => {
      state.activeDB = e.target.value;
      try {
        const [info, modelsResp] = await Promise.all([api('/info'), api('/models')]);
        state.info = info;
        $('dialectBadge').textContent = info.database ? `${info.dialect} · ${info.database}` : info.dialect;
        state.models = modelsResp.models || [];
        state.erdPositions = {};
        renderSidebar();
        if (state.models.length > 0) await selectModel(state.models[0].tableName);
        if (state.activeTab === 'overview') loadOverview();
        toast(`Switched database`, { description: state.activeDB });
      } catch (err) {
        toast('Switch failed', { type: 'error', description: err.message });
      }
    });

    // Density toggle
    $('btnDensityToggle').addEventListener('click', () => {
      state.compact = !state.compact;
      $('dataTable').classList.toggle('compact', state.compact);
      $('btnDensityToggle').textContent = state.compact ? 'Comfortable' : 'Compact';
    });

    // Saved Views dropdown
    $('btnViewsMenu').addEventListener('click', (e) => {
      e.stopPropagation();
      $('columnsDropdown').classList.add('hidden');
      $('exportDropdown').classList.add('hidden');
      renderViewsDropdown();
      $('viewsDropdown').classList.toggle('hidden');
    });
    $('viewsDropdown').addEventListener('click', (e) => e.stopPropagation());

    // Bulk Edit modal
    $('btnBulkEdit').addEventListener('click', openBulkEditModal);
    $('btnCloseBulkEdit').addEventListener('click', () => $('bulkEditBackdrop').classList.add('hidden'));
    $('btnCancelBulkEdit').addEventListener('click', () => $('bulkEditBackdrop').classList.add('hidden'));
    $('bulkEditNull').addEventListener('change', (e) => { $('bulkEditVal').disabled = e.target.checked; });
    $('btnApplyBulkEdit').addEventListener('click', applyBulkEdit);

    // Overview Full DB Backup
    $('btnExportAllSQL').addEventListener('click', () => {
      const dbParam = state.activeDB ? `?db=${encodeURIComponent(state.activeDB)}` : '';
      window.open(`${cfg.apiBase}/export-all${dbParam}`, '_blank');
    });

    // Seed mock data
    $('btnSeedModal').addEventListener('click', async () => {
      if (!state.currentTable) return;
      const raw = prompt(`How many realistic mock rows to insert into "${state.currentTable}"? (1–500)`, '10');
      const count = parseInt(raw || '', 10);
      if (!count || count < 1) return;
      try {
        const res = await api(`/models/${encodeURIComponent(state.currentTable)}/seed`, {
          method: 'POST',
          body: JSON.stringify({ count }),
        });
        toast(`Seeded ${res.inserted} mock row(s)`, { description: state.currentTable });
        await loadRecords();
      } catch (err) {
        toast('Seed failed', { type: 'error', description: err.message });
      }
    });

    // Audit Log controls
    $('btnRefreshAudit').addEventListener('click', loadAuditLogs);
    $('btnClearAudit').addEventListener('click', async () => {
      await api('/audit', { method: 'DELETE' });
      loadAuditLogs();
      toast('Audit log cleared');
    });

    // ERD Export Mermaid
    $('btnERDExportMermaid').addEventListener('click', exportERDMermaid);

    // SQL Multi-Tab init
    renderSQLTabs();

    // Schema Go Struct, DDL & Truncate
    $('btnCopyGoStruct').addEventListener('click', openGoStructModal);
    $('btnViewDDL').addEventListener('click', openDDLModal);
    $('btnTruncateTable').addEventListener('click', truncateCurrentTable);

    // ERD Export SVG
    $('btnERDExportSVG').addEventListener('click', exportERDSVG);

    // SQL Format & Save Snippet
    $('btnSQLFormat').addEventListener('click', formatSQLInput);
    $('btnSQLSave').addEventListener('click', saveSQLSnippet);

    // Keyboard Shortcuts Modal
    $('btnShortcuts').addEventListener('click', () => $('shortcutsBackdrop').classList.remove('hidden'));
    $('btnCloseShortcuts').addEventListener('click', () => $('shortcutsBackdrop').classList.add('hidden'));
    $('shortcutsBackdrop').addEventListener('click', (e) => {
      if (e.target === $('shortcutsBackdrop')) $('shortcutsBackdrop').classList.add('hidden');
    });

    // Explain SQL
    $('btnExplainSQL').addEventListener('click', explainSQL);

    // Query Logger controls
    $('btnRefreshLogs').addEventListener('click', loadQueryLogs);
    $('btnClearLogs').addEventListener('click', async () => {
      await api('/logs', { method: 'DELETE' });
      loadQueryLogs();
      toast('Query log cleared');
    });
    $('queryLogFilter').addEventListener('change', loadQueryLogs);
    $('queryLogSearch').addEventListener('input', loadQueryLogs);
    $('queryAutoRefresh').addEventListener('change', (e) => {
      clearInterval(state.queryAutoTimer);
      if (e.target.checked) state.queryAutoTimer = setInterval(loadQueryLogs, 2000);
    });

    // Dropdowns & Popover outside click
    $('btnColumnsMenu').addEventListener('click', (e) => {
      e.stopPropagation();
      $('exportDropdown').classList.add('hidden');
      $('viewsDropdown').classList.add('hidden');
      $('columnsDropdown').classList.toggle('hidden');
    });
    $('btnExportMenu').addEventListener('click', (e) => {
      e.stopPropagation();
      $('columnsDropdown').classList.add('hidden');
      $('viewsDropdown').classList.add('hidden');
      $('exportDropdown').classList.toggle('hidden');
    });
    $('exportDropdown').querySelectorAll('[data-export]').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('exportDropdown').classList.add('hidden');
        exportCurrentTable(btn.dataset.export);
      });
    });

    document.addEventListener('click', (e) => {
      $('columnsDropdown').classList.add('hidden');
      $('exportDropdown').classList.add('hidden');
      $('viewsDropdown').classList.add('hidden');
      $('cellContextMenu').classList.add('hidden');
      const pop = $('cellPopover');
      if (!pop.classList.contains('hidden') && !pop.contains(e.target) && !e.target.closest('.date-picker-trigger') && !e.target.closest('.th-stats-btn')) {
        closePopover();
      }
    });
    $('columnsDropdown').addEventListener('click', (e) => e.stopPropagation());
    $('cellPopover').addEventListener('click', (e) => e.stopPropagation());

    // CRUD & Import
    $('btnAddRecord').addEventListener('click', () => openDrawer('create', null));
    $('btnBulkDelete').addEventListener('click', bulkDeleteSelected);
    $('btnImportModal').addEventListener('click', openImportModal);
    $('btnCloseImport').addEventListener('click', closeImportModal);
    $('btnCancelImport').addEventListener('click', closeImportModal);
    $('btnRunImport').addEventListener('click', submitImport);
    $('importFileInput').addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (!file) return;
      $('importFormat').value = file.name.toLowerCase().endsWith('.csv') ? 'csv' : 'json';
      const reader = new FileReader();
      reader.onload = () => { $('importText').value = reader.result || ''; };
      reader.readAsText(file);
    });

    // Pagination
    $('pageSizeSelect').addEventListener('change', (e) => {
      state.pageSize = parseInt(e.target.value, 10) || 25;
      state.page = 1;
      loadRecords();
    });
    $('btnPageFirst').addEventListener('click', () => goToPage(1));
    $('btnPagePrev').addEventListener('click', () => goToPage(state.page - 1));
    $('btnPageNext').addEventListener('click', () => goToPage(state.page + 1));
    $('btnPageLast').addEventListener('click', () => goToPage(state.totalPages));

    // Drawer
    $('btnCloseDrawer').addEventListener('click', closeDrawer);
    $('btnCancelDrawer').addEventListener('click', closeDrawer);
    $('drawerBackdrop').addEventListener('click', closeDrawer);
    $('recordForm').addEventListener('submit', handleDrawerSubmit);

    // JSON Modal
    $('btnCloseJSON').addEventListener('click', () => $('jsonModalBackdrop').classList.add('hidden'));
    $('jsonModalBackdrop').addEventListener('click', (e) => {
      if (e.target === $('jsonModalBackdrop')) $('jsonModalBackdrop').classList.add('hidden');
    });
    $('btnCopyJSON').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText($('jsonModalBody').textContent);
        toast('Copied to clipboard');
      } catch (_) {
        toast('Copy failed', { type: 'error' });
      }
    });

    // ER Diagram
    $('btnERDZoomIn').addEventListener('click', () => setERDZoom(state.erdZoom + 0.1));
    $('btnERDZoomOut').addEventListener('click', () => setERDZoom(state.erdZoom - 0.1));
    $('btnERDReset').addEventListener('click', () => {
      state.erdPositions = {};
      state.erdZoom = 1;
      renderERD();
    });

    // =========================================================================
  // Context-Aware SQL Autocomplete Engine (Tables, Columns, Dot-Completion, Keywords)
  // =========================================================================
  const SQL_KEYWORDS = [
    'SELECT', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'IS NULL', 'IS NOT NULL',
    'ORDER BY', 'GROUP BY', 'HAVING', 'LIMIT', 'OFFSET', 'ASC', 'DESC', 'DISTINCT',
    'INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'ON', 'AS', 'LIKE', 'ILIKE', 'BETWEEN',
    'INSERT INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE FROM', 'CASE WHEN', 'THEN', 'ELSE', 'END', 'UNION',
  ];
  const SQL_FUNCS = [
    'COUNT(*)', 'COUNT()', 'SUM()', 'AVG()', 'MIN()', 'MAX()', 'COALESCE()', 'LOWER()', 'UPPER()', 'NOW()',
  ];
  let acItems = [];
  let acIndex = 0;

  function hideSQLAutocomplete() {
    $('sqlAutocomplete').classList.add('hidden');
    acItems = [];
    acIndex = 0;
  }

  function updateSQLAutocomplete(forceShow = false) {
    const ta = $('sqlInput');
    const pos = ta.selectionStart;
    const before = ta.value.slice(0, pos);
    const fullSQL = ta.value;

    // Detect token being typed (supports "table.col" dot notation)
    const tokenMatch = before.match(/([a-zA-Z_][a-zA-Z0-9_]*\.)?([a-zA-Z0-9_]*)$/);
    const prefixTable = tokenMatch && tokenMatch[1] ? tokenMatch[1].slice(0, -1) : '';
    const partial = tokenMatch ? tokenMatch[2] : '';

    if (!forceShow && !prefixTable && partial.length < 1) {
      hideSQLAutocomplete();
      return;
    }

    const low = partial.toLowerCase();
    const candidates = [];
    const seen = new Set();
    const pushItem = (label, insert, kind, meta = '') => {
      const k = `${kind}:${label}`;
      if (seen.has(k)) return;
      seen.add(k);
      candidates.push({ label, insert, kind, meta });
    };

    // Case 1: Dot completion ("users." -> columns of users)
    if (prefixTable) {
      const m = state.models.find((x) => x.tableName.toLowerCase() === prefixTable.toLowerCase());
      if (m) {
        m.columns.forEach((c) => {
          if (!low || c.name.toLowerCase().includes(low)) {
            pushItem(c.name, c.name, 'column', c.dataType);
          }
        });
      }
    } else {
      // Check clause right before current word
      const beforeWord = before.slice(0, before.length - partial.length).trimEnd();
      const expectTable = /\b(FROM|JOIN|INTO|UPDATE|TABLE)\s*$/i.test(beforeWord);

      // Tables mentioned anywhere in the query get prioritized columns
      const referencedTables = new Set();
      state.models.forEach((m) => {
        if (new RegExp(`\\b${m.tableName}\\b`, 'i').test(fullSQL)) referencedTables.add(m.tableName);
      });

      if (expectTable) {
        state.models.forEach((m) => {
          if (!low || m.tableName.toLowerCase().includes(low)) {
            pushItem(m.tableName, m.tableName, 'table', `${m.rowCount} rows`);
          }
        });
      } else {
        // Columns from referenced tables first, then all tables
        state.models.forEach((m) => {
          if (referencedTables.size === 0 || referencedTables.has(m.tableName)) {
            m.columns.forEach((c) => {
              if (!low || c.name.toLowerCase().includes(low)) {
                pushItem(c.name, c.name, 'column', `${m.tableName}.${c.dataType}`);
              }
            });
          }
        });
        state.models.forEach((m) => {
          if (!low || m.tableName.toLowerCase().includes(low)) {
            pushItem(m.tableName, m.tableName, 'table', `${m.rowCount} rows`);
          }
        });
        SQL_FUNCS.forEach((fn) => {
          if (!low || fn.toLowerCase().includes(low)) pushItem(fn, fn, 'func', 'fn');
        });
        SQL_KEYWORDS.forEach((kw) => {
          if (!low || kw.toLowerCase().startsWith(low)) pushItem(kw, kw + ' ', 'keyword', 'sql');
        });
      }
    }

    acItems = candidates.slice(0, 14);
    acIndex = 0;
    if (acItems.length === 0) {
      hideSQLAutocomplete();
      return;
    }
    renderSQLAutocomplete();
  }

  function renderSQLAutocomplete() {
    const box = $('sqlAutocomplete');
    box.innerHTML = '';
    acItems.forEach((it, idx) => {
      const row = document.createElement('div');
      row.className = `sql-ac-item ${idx === acIndex ? 'active' : ''}`;
      row.innerHTML = `
        <span>${escapeHtml(it.label)} <span class="muted" style="font-size:10.5px;">${escapeHtml(it.meta)}</span></span>
        <span class="sql-ac-kind ${it.kind}">${it.kind}</span>
      `;
      row.addEventListener('mousedown', (e) => {
        e.preventDefault();
        applySQLCompletion(it);
      });
      box.appendChild(row);
    });
    box.classList.remove('hidden');
  }

  function applySQLCompletion(item) {
    const ta = $('sqlInput');
    const pos = ta.selectionStart;
    const before = ta.value.slice(0, pos);
    const after = ta.value.slice(pos);
    const partialMatch = before.match(/[a-zA-Z0-9_]*$/);
    const partialLen = partialMatch ? partialMatch[0].length : 0;
    const newBefore = before.slice(0, before.length - partialLen) + item.insert;
    ta.value = newBefore + after;
    const cursorPos = item.insert.endsWith('()') ? newBefore.length - 1 : newBefore.length;
    ta.setSelectionRange(cursorPos, cursorPos);
    ta.focus();
    hideSQLAutocomplete();
  }

  function handleSQLKeydown(e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      hideSQLAutocomplete();
      runSQL();
      return;
    }
    if (e.ctrlKey && e.code === 'Space') {
      e.preventDefault();
      updateSQLAutocomplete(true);
      return;
    }
    const visible = !$('sqlAutocomplete').classList.contains('hidden') && acItems.length > 0;
    if (!visible) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      acIndex = (acIndex + 1) % acItems.length;
      renderSQLAutocomplete();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      acIndex = (acIndex - 1 + acItems.length) % acItems.length;
      renderSQLAutocomplete();
    } else if (e.key === 'Tab' || e.key === 'Enter') {
      e.preventDefault();
      applySQLCompletion(acItems[acIndex]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      hideSQLAutocomplete();
    }
  }

  // SQL Console
    $('btnRunSQL').addEventListener('click', runSQL);
    $('btnSQLTemplate').addEventListener('click', () => {
      const tbl = state.currentTable || (state.models[0] && state.models[0].tableName) || 'users';
      $('sqlInput').value = `SELECT * FROM ${tbl} LIMIT 25;`;
      $('sqlInput').focus();
    });
    $('btnSQLCount').addEventListener('click', () => {
      const tbl = state.currentTable || (state.models[0] && state.models[0].tableName) || 'users';
      $('sqlInput').value = `SELECT COUNT(*) AS total FROM ${tbl};`;
      $('sqlInput').focus();
    });
    $('btnSQLExportCSV').addEventListener('click', () => exportSQLResult('csv'));
    $('btnSQLExportJSON').addEventListener('click', () => exportSQLResult('json'));
    $('sqlInput').addEventListener('keydown', handleSQLKeydown);
    $('sqlInput').addEventListener('input', () => {
      saveActiveSQLTab();
      syncSQLParams();
      updateSQLAutocomplete(false);
    });
    $('sqlInput').addEventListener('blur', () => setTimeout(hideSQLAutocomplete, 140));

    // Command Palette
    $('btnCmdPalette').addEventListener('click', openCmdPalette);
    $('cmdBackdrop').addEventListener('click', (e) => {
      if (e.target === $('cmdBackdrop')) closeCmdPalette();
    });
    $('cmdInput').addEventListener('input', renderCmdList);

    document.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName || '').toLowerCase();
      const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select';

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if ($('cmdBackdrop').classList.contains('hidden')) openCmdPalette();
        else closeCmdPalette();
        return;
      }
      if (e.key === 'Escape') {
        closePopover();
        closeDrawer();
        closeImportModal();
        closeCmdPalette();
        $('jsonModalBackdrop').classList.add('hidden');
        $('bulkEditBackdrop').classList.add('hidden');
        $('shortcutsBackdrop').classList.add('hidden');
        return;
      }
      if (isTyping || e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key === '?') {
        e.preventDefault();
        $('shortcutsBackdrop').classList.toggle('hidden');
      } else if (e.key === '/') {
        e.preventDefault();
        if (state.activeTab !== 'data') switchTab('data');
        $('recordSearch').focus();
      } else if (e.key === 'r') {
        if (state.activeTab === 'data') loadRecords();
        else if (state.activeTab === 'queries') loadQueryLogs();
        else if (state.activeTab === 'overview') loadOverview();
      } else if (e.key === 'n') {
        if (state.activeTab === 'data' && state.currentModel && !state.currentModel.readOnly && !(state.info && state.info.readOnly)) {
          e.preventDefault();
          openDrawer('create', null);
        }
      } else if (['1', '2', '3', '4', '5', '6'].includes(e.key)) {
        const tabs = ['overview', 'data', 'schema', 'erd', 'sql', 'queries'];
        switchTab(tabs[parseInt(e.key, 10) - 1]);
      }
    });
  }

  function switchTab(tab) {
    closePopover();
    state.activeTab = tab;
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    $('viewOverview').classList.toggle('hidden', tab !== 'overview');
    $('viewData').classList.toggle('hidden', tab !== 'data');
    $('viewSchema').classList.toggle('hidden', tab !== 'schema');
    $('viewERD').classList.toggle('hidden', tab !== 'erd');
    $('viewSQL').classList.toggle('hidden', tab !== 'sql');
    $('viewQueries').classList.toggle('hidden', tab !== 'queries');
    $('viewAudit').classList.toggle('hidden', tab !== 'audit');
    if (tab === 'overview') loadOverview();
    if (tab === 'schema') renderSchemaView();
    if (tab === 'erd') renderERD();
    if (tab === 'queries') loadQueryLogs();
    if (tab === 'audit') loadAuditLogs();
  }

  function renderSidebar() {
    const q = ($('modelSearch').value || '').toLowerCase();
    const list = $('modelList');
    list.innerHTML = '';

    const filtered = state.models.filter((m) =>
      m.name.toLowerCase().includes(q) || m.tableName.toLowerCase().includes(q)
    );
    $('modelCountBadge').textContent = String(state.models.length);

    filtered.forEach((m) => {
      const btn = document.createElement('button');
      btn.className = `model-item ${m.tableName === state.currentTable ? 'active' : ''}`;
      btn.innerHTML = `
        <span class="model-item-left">
          <span class="model-dot"></span>
          <span class="model-item-name" title="${escapeHtml(m.tableName)}">${escapeHtml(m.name)}</span>
        </span>
        <span class="count-pill">${m.rowCount}</span>
      `;
      btn.addEventListener('click', () => selectModel(m.tableName));
      list.appendChild(btn);
    });
  }

  async function selectModel(tableName, initialFilters = []) {
    closePopover();
    const model = state.models.find((m) => m.tableName === tableName);
    if (!model) return;

    state.currentTable = tableName;
    state.currentModel = model;
    state.page = 1;
    state.sortBy = model.primaryKey || '';
    state.sortDir = 'asc';
    state.search = '';
    state.softDelete = 'all';
    state.filters = initialFilters;
    state.hiddenColumns = new Set();
    state.selectedIds = new Set();

    $('recordSearch').value = '';
    $('softDeleteSelect').value = 'all';
    $('softDeleteSelect').classList.toggle('hidden', !model.hasSoftDelete);
    $('filterRows').innerHTML = '';
    initialFilters.forEach((f) => addFilterRow(f));
    $('filterPanel').classList.toggle('hidden', initialFilters.length === 0);
    updateFilterBadge();

    $('emptyState').classList.add('hidden');
    $('currentModelName').textContent = model.name;
    $('currentTableName').textContent = model.readOnly ? `${model.tableName} · read-only` : model.tableName;
    $('btnAddRecord').classList.toggle('hidden', model.readOnly);
    $('btnImportModal').classList.toggle('hidden', model.readOnly);
    $('btnSeedModal').classList.toggle('hidden', model.readOnly);
    $('btnTruncateTable').classList.toggle('hidden', model.readOnly);

    // Track in Multi-Tab Workspace
    if (!state.openTabs.includes(tableName)) state.openTabs.push(tableName);
    renderWorkspaceTabs();

    renderSidebar();
    renderColumnsDropdown();
    renderSchemaView();
    updateBulkDeleteUI();

    if (state.activeTab !== 'data' && state.activeTab !== 'schema') switchTab('data');
    await loadRecords();
  }

  function renderColumnsDropdown() {
    const menu = $('columnsDropdown');
    menu.innerHTML = '';
    if (!state.currentModel) return;
    state.currentModel.columns.forEach((col) => {
      const label = document.createElement('label');
      label.className = 'dropdown-item';
      const checked = !state.hiddenColumns.has(col.name);
      label.innerHTML = `<input type="checkbox" ${checked ? 'checked' : ''} /> <span>${escapeHtml(col.name)}</span>`;
      label.querySelector('input').addEventListener('change', (e) => {
        if (e.target.checked) state.hiddenColumns.delete(col.name);
        else state.hiddenColumns.add(col.name);
        renderDataTable();
      });
      menu.appendChild(label);
    });
  }

  function addFilterRow(initial = null) {
    if (!state.currentModel) return;
    const row = document.createElement('div');
    row.className = 'filter-row';

    const colOptions = state.currentModel.columns
      .map((c) => `<option value="${escapeHtml(c.name)}" ${initial && initial.column === c.name ? 'selected' : ''}>${escapeHtml(c.name)}</option>`)
      .join('');
    const ops = [
      ['eq', '='], ['neq', '!='], ['contains', 'contains'],
      ['starts_with', 'starts with'], ['ends_with', 'ends with'],
      ['gt', '>'], ['gte', '>='], ['lt', '<'], ['lte', '<='],
      ['is_null', 'is null'], ['is_not_null', 'is not null'],
    ];
    const opOptions = ops
      .map(([v, label]) => `<option value="${v}" ${initial && initial.operator === v ? 'selected' : ''}>${label}</option>`)
      .join('');

    row.innerHTML = `
      <select class="f-col">${colOptions}</select>
      <select class="f-op">${opOptions}</select>
      <input type="text" class="f-val" placeholder="Value..." value="${initial ? escapeHtml(initial.value || '') : ''}" />
      <button type="button" class="icon-btn f-remove" title="Remove">&times;</button>
    `;
    const opSel = row.querySelector('.f-op');
    const valInput = row.querySelector('.f-val');
    const toggleVal = () => valInput.classList.toggle('hidden', opSel.value === 'is_null' || opSel.value === 'is_not_null');
    opSel.addEventListener('change', toggleVal);
    toggleVal();
    row.querySelector('.f-remove').addEventListener('click', () => row.remove());
    $('filterRows').appendChild(row);
  }

  function collectFilters() {
    const out = [];
    $('filterRows').querySelectorAll('.filter-row').forEach((row) => {
      const column = row.querySelector('.f-col').value;
      const operator = row.querySelector('.f-op').value;
      const value = row.querySelector('.f-val').value;
      if (column) out.push({ column, operator, value });
    });
    return out;
  }

  function updateFilterBadge() {
    const badge = $('filterCountBadge');
    badge.textContent = String(state.filters.length);
    badge.classList.toggle('hidden', state.filters.length === 0);
  }

  function buildRecordsQueryString() {
    const params = new URLSearchParams();
    params.set('page', String(state.page));
    params.set('pageSize', String(state.pageSize));
    if (state.sortBy) {
      params.set('sortBy', state.sortBy);
      params.set('sortDir', state.sortDir);
    }
    if (state.search.trim()) params.set('search', state.search.trim());
    if (state.currentModel && state.currentModel.hasSoftDelete) params.set('softDelete', state.softDelete);
    if (state.filters.length > 0) params.set('filters', JSON.stringify(state.filters));
    return params.toString();
  }

  async function loadRecords() {
    if (!state.currentTable) return;
    if (recordsAbortController) recordsAbortController.abort();
    recordsAbortController = new AbortController();
    const tableAtRequest = state.currentTable;

    try {
      const qs = buildRecordsQueryString();
      const resp = await api(`/models/${encodeURIComponent(tableAtRequest)}/records?${qs}`, {
        signal: recordsAbortController.signal,
      });
      if (tableAtRequest !== state.currentTable) return;
      state.records = resp.records || [];
      state.total = resp.total || 0;
      state.page = resp.page || 1;
      state.totalPages = resp.totalPages || 1;
      state.selectedIds.clear();
      updateBulkDeleteUI();
      renderDataTable();
      renderPagination();

      if (!state.search.trim() && state.filters.length === 0 && state.softDelete === 'all' && state.currentModel) {
        state.currentModel.rowCount = state.total;
        renderSidebar();
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      toast('Failed to load records', { type: 'error', description: err.message });
    }
  }

  function visibleColumns() {
    if (!state.currentModel) return [];
    return state.currentModel.columns.filter((c) => !state.hiddenColumns.has(c.name));
  }

  function renderDataTable() {
    const thead = $('dataTableHead');
    const model = state.currentModel;
    if (!model) return;

    const cols = visibleColumns();
    const readOnly = (state.info && state.info.readOnly) || model.readOnly;
    const hasPK = !!model.primaryKey;

    const tr = document.createElement('tr');
    if (!readOnly && hasPK) {
      const thCb = document.createElement('th');
      thCb.className = 'col-checkbox sticky-col-0';
      thCb.innerHTML = `<input type="checkbox" id="selectAllRows" />`;
      tr.appendChild(thCb);
    }

    cols.forEach((col) => {
      const th = document.createElement('th');
      th.className = `sortable ${col.primaryKey && !readOnly ? 'sticky-pk' : ''}`;
      const arrow = state.sortBy === col.name ? (state.sortDir === 'asc' ? ' ↑' : ' ↓') : '';
      th.innerHTML = `
        <div class="th-inner">
          ${col.primaryKey ? '<span class="pk-tag">PK</span>' : ''}
          ${col.foreignKey ? `<span class="fk-tag" title="FK → ${escapeHtml(col.foreignKey)}">FK</span>` : ''}
          <span>${escapeHtml(col.name)}${arrow}</span>
          <span class="col-type-tag">${escapeHtml(col.dataType)}</span>
          <button type="button" class="th-stats-btn" title="Column stats (Σ)">Σ</button>
        </div>
        <span class="th-resize"></span>
      `;
      th.querySelector('.th-stats-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        openColumnStatsPopover(th, col);
      });
      // Column resize drag
      th.querySelector('.th-resize').addEventListener('mousedown', (e) => {
        e.stopPropagation();
        const startX = e.clientX;
        const startW = th.offsetWidth;
        const onMove = (ev) => { th.style.minWidth = Math.max(80, startW + (ev.clientX - startX)) + 'px'; };
        const onUp = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      });
      th.addEventListener('click', () => {
        if (state.sortBy === col.name) state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
        else { state.sortBy = col.name; state.sortDir = 'asc'; }
        state.page = 1;
        loadRecords();
      });
      tr.appendChild(th);
    });

    const thAct = document.createElement('th');
    thAct.className = 'col-actions';
    thAct.textContent = 'Actions';
    tr.appendChild(thAct);

    thead.innerHTML = '';
    thead.appendChild(tr);

    const selectAll = $('selectAllRows');
    if (selectAll) {
      selectAll.addEventListener('change', (e) => {
        state.selectedIds.clear();
        if (e.target.checked) state.records.forEach((r) => state.selectedIds.add(r[model.primaryKey]));
        renderDataTableBody(cols, readOnly, hasPK);
        updateBulkDeleteUI();
      });
    }

    renderDataTableBody(cols, readOnly, hasPK);
  }

  function renderDataTableBody(cols, readOnly, hasPK) {
    const tbody = $('dataTableBody');
    const model = state.currentModel;
    tbody.innerHTML = '';

    if (state.records.length === 0) {
      const emptyTr = document.createElement('tr');
      const colspan = cols.length + (!readOnly && hasPK ? 2 : 1);
      emptyTr.innerHTML = `<td colspan="${colspan}" style="text-align:center; padding:42px; color: var(--text-muted); font-family: var(--font-sans);">No records found</td>`;
      tbody.appendChild(emptyTr);
      return;
    }

    state.records.forEach((rec) => {
      const pkVal = hasPK ? rec[model.primaryKey] : null;
      const isTrashed = model.hasSoftDelete && rec.deleted_at !== null && rec.deleted_at !== undefined && rec.deleted_at !== '';
      const tr = document.createElement('tr');
      if (hasPK && state.selectedIds.has(pkVal)) tr.classList.add('selected');
      if (isTrashed) tr.classList.add('trashed');

      if (!readOnly && hasPK) {
        const tdCb = document.createElement('td');
        tdCb.className = 'col-checkbox sticky-col-0';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = state.selectedIds.has(pkVal);
        cb.addEventListener('change', () => {
          if (cb.checked) state.selectedIds.add(pkVal);
          else state.selectedIds.delete(pkVal);
          tr.classList.toggle('selected', cb.checked);
          updateBulkDeleteUI();
        });
        tdCb.appendChild(cb);
        tr.appendChild(tdCb);
      }

      cols.forEach((col) => {
        const td = document.createElement('td');
        if (col.primaryKey && !readOnly) td.classList.add('sticky-pk');
        const canEdit = !readOnly && hasPK && !col.primaryKey;
        if (canEdit) td.classList.add('editable-cell');

        renderCellContent(td, rec, col, canEdit);

        // Right-click Context Menu
        td.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          openCellContextMenu(e, rec, col, canEdit, () => renderCellContent(td, rec, col, canEdit));
        });

        if (canEdit && col.dataType !== 'bool') {
          td.addEventListener('dblclick', (e) => {
            e.stopPropagation();
            const rerender = () => renderCellContent(td, rec, col, canEdit);
            if (col.dataType === 'datetime') {
              openDateTimePicker(td, rec[col.name], col, (newVal) => saveCellUpdate(rec, col, newVal, rerender));
            } else if (col.foreignKey) {
              openFKPicker(td, rec, col, rerender);
            } else {
              openValuePopover(td, rec, col, rerender);
            }
          });
        }
        tr.appendChild(td);
      });

      const tdAct = document.createElement('td');
      tdAct.className = 'col-actions';
      const wrap = document.createElement('div');
      wrap.className = 'row-actions-wrap';

      const btnJSON = document.createElement('button');
      btnJSON.className = 'row-action-btn';
      btnJSON.textContent = '{ }';
      btnJSON.title = 'Inspect JSON';
      btnJSON.addEventListener('click', () => openJSONModal(rec, pkVal));
      wrap.appendChild(btnJSON);

      if (model.relations && model.relations.length > 0 && hasPK) {
        const btnRel = document.createElement('button');
        btnRel.className = 'row-action-btn';
        btnRel.textContent = 'Rel';
        btnRel.title = 'Inspect related records';
        btnRel.addEventListener('click', () => openRelationInspector(rec, pkVal));
        wrap.appendChild(btnRel);
      }

      if (!readOnly && hasPK) {
        const btnClone = document.createElement('button');
        btnClone.className = 'row-action-btn';
        btnClone.textContent = 'Dup';
        btnClone.title = 'Duplicate record';
        btnClone.addEventListener('click', () => openDrawer('create', rec));
        wrap.appendChild(btnClone);

        const btnEdit = document.createElement('button');
        btnEdit.className = 'row-action-btn';
        btnEdit.textContent = 'Edit';
        btnEdit.addEventListener('click', () => openDrawer('edit', rec));
        wrap.appendChild(btnEdit);

        if (isTrashed) {
          const btnRestore = document.createElement('button');
          btnRestore.className = 'row-action-btn restore';
          btnRestore.textContent = 'Restore';
          btnRestore.addEventListener('click', () => restoreSingleRecord(pkVal));
          wrap.appendChild(btnRestore);

          const btnForce = document.createElement('button');
          btnForce.className = 'row-action-btn delete';
          btnForce.textContent = 'Purge';
          btnForce.addEventListener('click', () => deleteSingleRecord(pkVal, true));
          wrap.appendChild(btnForce);
        } else {
          const btnDel = document.createElement('button');
          btnDel.className = 'row-action-btn delete';
          btnDel.textContent = 'Del';
          btnDel.addEventListener('click', () => deleteSingleRecord(pkVal, false));
          wrap.appendChild(btnDel);
        }
      }

      tdAct.appendChild(wrap);
      tr.appendChild(tdAct);
      tbody.appendChild(tr);
    });
  }

  function renderCellContent(td, rec, col, canEdit) {
    const val = rec[col.name];
    td.innerHTML = '';

    if (col.dataType === 'bool') {
      const isNull = val === null || val === undefined;
      const truthy = val === true || val === 1 || val === 'true' || val === '1';
      const sw = document.createElement('span');
      sw.className = `bool-switch ${truthy ? 'on' : ''}`;
      sw.title = canEdit ? 'Click to toggle' : '';
      sw.innerHTML = `<span class="bool-track"><span class="bool-thumb"></span></span><span>${isNull ? 'null' : (truthy ? 'true' : 'false')}</span>`;
      if (canEdit) {
        sw.addEventListener('click', (e) => {
          e.stopPropagation();
          saveCellUpdate(rec, col, isNull ? true : !truthy, () => renderCellContent(td, rec, col, canEdit));
        });
      }
      td.appendChild(sw);
      return;
    }

    if (val === null || val === undefined) {
      td.innerHTML = '<span class="null-pill">NULL</span>';
      if (canEdit) td.title = 'Double-click to set value';
      return;
    }

    if (col.dataType === 'datetime') {
      const { dateStr, timeStr } = formatHumanDate(val);
      td.title = `${val}${canEdit ? ' · Double-click to open calendar picker' : ''}`;
      td.innerHTML = `
        <span class="date-cell">
          <svg class="date-cell-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
          <span>${escapeHtml(dateStr)}</span>
          ${timeStr ? `<span class="date-cell-time">${escapeHtml(timeStr)}</span>` : ''}
        </span>
      `;
      return;
    }

    if (col.foreignKey) {
      const [targetTable, targetCol] = col.foreignKey.split('.');
      const wrap = document.createElement('span');
      wrap.className = 'fk-cell';
      wrap.innerHTML = `<span>${escapeHtml(val)}</span>`;
      const jump = document.createElement('span');
      jump.className = 'fk-jump';
      jump.textContent = '↗';
      jump.title = `Jump to ${targetTable}.${targetCol} = ${val}`;
      jump.addEventListener('click', (e) => {
        e.stopPropagation();
        selectModel(targetTable, [{ column: targetCol, operator: 'eq', value: String(val) }]);
      });
      wrap.appendChild(jump);
      td.title = canEdit ? 'Double-click to pick relation · Click ↗ to inspect' : `Jump to ${targetTable}`;
      td.appendChild(wrap);
      return;
    }

    const str = typeof val === 'object' ? JSON.stringify(val) : String(val);
    if (/^#[0-9a-fA-F]{6}$/.test(str)) {
      td.innerHTML = `<span class="color-swatch" style="background:${escapeHtml(str)}"></span><span>${escapeHtml(str)}</span>`;
    } else if (/^https?:\/\/\S+$/i.test(str)) {
      td.innerHTML = `<a class="url-pill" href="${escapeHtml(str)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">${escapeHtml(str)}</a>`;
    } else {
      td.textContent = str;
    }
    td.title = canEdit ? `${str}\n(Double-click to edit · Right-click for menu)` : str;
  }

  function renderPagination() {
    const start = state.total === 0 ? 0 : (state.page - 1) * state.pageSize + 1;
    const end = Math.min(state.page * state.pageSize, state.total);
    $('paginationInfo').textContent = `Showing ${start}–${end} of ${state.total} records`;
    $('pageIndicator').textContent = `Page ${state.page} of ${state.totalPages}`;
    $('btnPageFirst').disabled = state.page <= 1;
    $('btnPagePrev').disabled = state.page <= 1;
    $('btnPageNext').disabled = state.page >= state.totalPages;
    $('btnPageLast').disabled = state.page >= state.totalPages;
  }

  function goToPage(p) {
    if (p < 1 || p > state.totalPages || p === state.page) return;
    state.page = p;
    loadRecords();
  }

  function updateBulkDeleteUI() {
    const count = state.selectedIds.size;
    $('selectedCount').textContent = String(count);
    $('selectedCountEdit').textContent = String(count);
    $('btnBulkDelete').classList.toggle('hidden', count === 0);
    $('btnBulkEdit').classList.toggle('hidden', count === 0);
  }

  async function deleteSingleRecord(pkVal, force = false) {
    const verb = force ? 'Permanently delete' : (state.currentModel.hasSoftDelete ? 'Soft-delete' : 'Delete');
    if (!confirm(`${verb} record ${state.currentModel.primaryKey} = ${pkVal}?`)) return;
    try {
      const qs = force ? '?force=true' : '';
      await api(`/models/${encodeURIComponent(state.currentTable)}/records/${encodeURIComponent(pkVal)}${qs}`, { method: 'DELETE' });
      toast(force ? 'Record purged' : 'Record deleted', {
        description: `${state.currentModel.name} #${pkVal}`,
        actionLabel: (!force && state.currentModel.hasSoftDelete) ? 'Restore' : null,
        onAction: () => restoreSingleRecord(pkVal),
      });
      await loadRecords();
    } catch (err) {
      toast('Delete failed', { type: 'error', description: err.message });
    }
  }

  async function restoreSingleRecord(pkVal) {
    try {
      await api(`/models/${encodeURIComponent(state.currentTable)}/records/${encodeURIComponent(pkVal)}/restore`, { method: 'POST' });
      toast('Record restored', { description: `${state.currentModel.name} #${pkVal}` });
      await loadRecords();
    } catch (err) {
      toast('Restore failed', { type: 'error', description: err.message });
    }
  }

  async function bulkDeleteSelected() {
    const ids = Array.from(state.selectedIds);
    if (ids.length === 0) return;
    if (!confirm(`Delete ${ids.length} selected record(s)?`)) return;
    try {
      const res = await api(`/models/${encodeURIComponent(state.currentTable)}/records/bulk-delete`, {
        method: 'POST',
        body: JSON.stringify({ ids }),
      });
      toast(`Deleted ${res.deleted} record(s)`);
      await loadRecords();
    } catch (err) {
      toast('Bulk delete failed', { type: 'error', description: err.message });
    }
  }

  function exportCurrentTable(format) {
    if (!state.currentTable) return;
    const qs = buildRecordsQueryString();
    const dbParam = state.activeDB ? `&db=${encodeURIComponent(state.activeDB)}` : '';
    window.open(`${cfg.apiBase}/models/${encodeURIComponent(state.currentTable)}/export?format=${format}&${qs}${dbParam}`, '_blank');
  }

  // =========================================================================
  // Overview, Saved Views, Bulk Edit, Column Stats, Go Struct, Explain & Logs
  // =========================================================================
  async function loadOverview() {
    try {
      const [stats, logs, diffResp] = await Promise.all([api('/stats'), api('/logs'), api('/schema-diff').catch(() => ({ diffs: [] }))]);
      $('overviewSubtitle').textContent = `${stats.dialect}${stats.database ? ' · ' + stats.database : ''} · Active DB: ${state.activeDB || 'default'}`;

      const diffSection = $('schemaDiffSection');
      const diffList = $('schemaDiffList');
      const diffs = diffResp.diffs || [];
      if (diffs.length > 0) {
        diffSection.classList.remove('hidden');
        diffList.innerHTML = diffs.map((d) => `
          <div class="overview-bar-row" style="cursor:default;">
            <span class="overview-bar-name">${escapeHtml(d.model)} <span class="muted">(${escapeHtml(d.tableName)})</span></span>
            <span style="flex:1;font-size:12px;">${d.inSync ? '<span style="color:var(--accent);">In sync with DB</span>' : `${d.missingInDB.length ? 'Missing in DB: ' + escapeHtml(d.missingInDB.join(', ')) : ''} ${d.extraInDB.length ? 'Extra in DB: ' + escapeHtml(d.extraInDB.join(', ')) : ''}`}</span>
          </div>
        `).join('');
      } else {
        diffSection.classList.add('hidden');
      }

      $('overviewCards').innerHTML = `
        <div class="stat-card"><div class="stat-card-label">Tables</div><div class="stat-card-value">${stats.totalTables}</div><div class="stat-card-sub">${stats.totalColumns} total columns</div></div>
        <div class="stat-card"><div class="stat-card-label">Total Rows</div><div class="stat-card-value">${stats.totalRows.toLocaleString()}</div><div class="stat-card-sub">Across all tables</div></div>
        <div class="stat-card"><div class="stat-card-label">Captured Queries</div><div class="stat-card-value">${logs.total}</div><div class="stat-card-sub">Avg ${logs.avgDurationMs.toFixed(1)} ms</div></div>
        <div class="stat-card"><div class="stat-card-label">Slow Queries</div><div class="stat-card-value" style="color:${logs.slowCount > 0 ? 'var(--warning)' : 'var(--accent)'}">${logs.slowCount}</div><div class="stat-card-sub">Threshold &gt; ${logs.slowThresholdMs} ms</div></div>
      `;

      const sorted = [...(stats.tables || [])].sort((a, b) => b.rowCount - a.rowCount);
      const maxRows = Math.max(1, ...sorted.map((t) => t.rowCount));
      const bars = $('overviewTableBars');
      bars.innerHTML = '';
      sorted.forEach((t) => {
        const pct = Math.max(2, Math.round((t.rowCount / maxRows) * 100));
        const row = document.createElement('div');
        row.className = 'overview-bar-row';
        row.innerHTML = `
          <span class="overview-bar-name">${escapeHtml(t.name)} <span class="muted" style="font-size:11px;">(${escapeHtml(t.tableName)})</span></span>
          <div class="overview-bar-track"><div class="overview-bar-fill" style="width:${pct}%"></div></div>
          <span class="overview-bar-meta">${t.rowCount.toLocaleString()} rows · ${t.columns} cols</span>
        `;
        row.addEventListener('click', () => { selectModel(t.tableName); switchTab('data'); });
        bars.appendChild(row);
      });
    } catch (err) {
      toast('Failed to load overview', { type: 'error', description: err.message });
    }
  }

  // Saved Views (per table in localStorage)
  function viewsKey() { return `gorm-studio-views:${state.activeDB || 'default'}:${state.currentTable}`; }
  function getSavedViews() {
    try { return JSON.parse(localStorage.getItem(viewsKey()) || '[]'); } catch (_) { return []; }
  }
  function saveCurrentView() {
    const name = prompt('Name this view (e.g. "Active Admins"):');
    if (!name || !name.trim()) return;
    const views = getSavedViews().filter((v) => v.name !== name.trim());
    views.push({
      name: name.trim(),
      search: state.search,
      filters: state.filters,
      sortBy: state.sortBy,
      sortDir: state.sortDir,
      softDelete: state.softDelete,
      hiddenColumns: Array.from(state.hiddenColumns),
    });
    localStorage.setItem(viewsKey(), JSON.stringify(views));
    toast('View saved', { description: name.trim() });
  }
  function renderViewsDropdown() {
    const menu = $('viewsDropdown');
    menu.innerHTML = '';
    const saveBtn = document.createElement('button');
    saveBtn.className = 'dropdown-item';
    saveBtn.innerHTML = '<strong>+ Save current view</strong>';
    saveBtn.addEventListener('click', () => { $('viewsDropdown').classList.add('hidden'); saveCurrentView(); });
    menu.appendChild(saveBtn);

    const views = getSavedViews();
    if (views.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.style.cssText = 'padding:6px 9px;font-size:11px;';
      empty.textContent = 'No saved views yet';
      menu.appendChild(empty);
      return;
    }
    views.forEach((v) => {
      const row = document.createElement('div');
      row.className = 'dropdown-item';
      row.style.justifyContent = 'space-between';
      row.innerHTML = `<span>${escapeHtml(v.name)}</span><span class="toast-close" title="Delete view">&times;</span>`;
      row.addEventListener('click', () => {
        state.search = v.search || '';
        state.filters = v.filters || [];
        state.sortBy = v.sortBy || '';
        state.sortDir = v.sortDir || 'asc';
        state.softDelete = v.softDelete || 'all';
        state.hiddenColumns = new Set(v.hiddenColumns || []);
        $('recordSearch').value = state.search;
        $('softDeleteSelect').value = state.softDelete;
        $('filterRows').innerHTML = '';
        state.filters.forEach((f) => addFilterRow(f));
        updateFilterBadge();
        renderColumnsDropdown();
        $('viewsDropdown').classList.add('hidden');
        state.page = 1;
        loadRecords();
        toast('Applied view', { description: v.name });
      });
      row.querySelector('.toast-close').addEventListener('click', (e) => {
        e.stopPropagation();
        const next = getSavedViews().filter((x) => x.name !== v.name);
        localStorage.setItem(viewsKey(), JSON.stringify(next));
        renderViewsDropdown();
      });
      menu.appendChild(row);
    });
  }

  // Bulk Edit
  function openBulkEditModal() {
    if (!state.currentModel) return;
    $('bulkEditTitle').textContent = `Bulk Edit ${state.selectedIds.size} ${state.currentModel.name}(s)`;
    const sel = $('bulkEditCol');
    sel.innerHTML = state.currentModel.columns
      .filter((c) => !c.primaryKey)
      .map((c) => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)} (${escapeHtml(c.dataType)})</option>`)
      .join('');
    $('bulkEditNull').checked = false;
    $('bulkEditVal').disabled = false;
    $('bulkEditVal').value = '';
    $('bulkEditBackdrop').classList.remove('hidden');
  }
  async function applyBulkEdit() {
    const col = $('bulkEditCol').value;
    const isNull = $('bulkEditNull').checked;
    const val = isNull ? null : $('bulkEditVal').value;
    try {
      const res = await api(`/models/${encodeURIComponent(state.currentTable)}/records/bulk-update`, {
        method: 'POST',
        body: JSON.stringify({ ids: Array.from(state.selectedIds), data: { [col]: val } }),
      });
      $('bulkEditBackdrop').classList.add('hidden');
      toast(`Updated ${res.updated} record(s)`, { description: `${col} = ${val === null ? 'NULL' : val}` });
      await loadRecords();
    } catch (err) {
      toast('Bulk edit failed', { type: 'error', description: err.message });
    }
  }

  // Column Quick Stats Popover
  async function openColumnStatsPopover(anchorEl, col) {
    const pop = $('cellPopover');
    pop.innerHTML = `<div class="muted" style="padding:12px;">Analyzing ${escapeHtml(col.name)}...</div>`;
    positionPopover(anchorEl);
    try {
      const st = await api(`/models/${encodeURIComponent(state.currentTable)}/column-stats?column=${encodeURIComponent(col.name)}`);
      const nullPct = st.totalRows > 0 ? Math.round((st.nullCount / st.totalRows) * 100) : 0;
      const topHtml = (st.topValues || []).map((b) => {
        const pct = st.nonNullCount > 0 ? Math.round((b.count / st.nonNullCount) * 100) : 0;
        return `
          <div class="top-val-row">
            <span class="top-val-label" title="${escapeHtml(b.value)}">${escapeHtml(b.value)}</span>
            <div class="top-val-bar"><div class="top-val-fill" style="width:${pct}%"></div></div>
            <span class="muted">${b.count}</span>
          </div>
        `;
      }).join('');

      pop.innerHTML = `
        <div class="popover-header">
          <span class="popover-title">Σ ${escapeHtml(st.column)} <span class="col-type-tag">${escapeHtml(st.dataType)}</span></span>
          <button type="button" class="toast-close" id="popClose">&times;</button>
        </div>
        <div class="col-stats-grid">
          <div class="col-stat-box"><div class="col-stat-k">Distinct</div><div class="col-stat-v">${st.distinctCount}</div></div>
          <div class="col-stat-box"><div class="col-stat-k">Nulls</div><div class="col-stat-v">${st.nullCount} (${nullPct}%)</div></div>
          ${st.min !== undefined ? `<div class="col-stat-box"><div class="col-stat-k">Min</div><div class="col-stat-v" style="font-size:11px;">${escapeHtml(st.min)}</div></div>` : ''}
          ${st.max !== undefined ? `<div class="col-stat-box"><div class="col-stat-k">Max</div><div class="col-stat-v" style="font-size:11px;">${escapeHtml(st.max)}</div></div>` : ''}
          ${st.avg !== undefined && st.avg !== null ? `<div class="col-stat-box" style="grid-column:span 2;"><div class="col-stat-k">Average</div><div class="col-stat-v">${Number(st.avg).toFixed(2)}</div></div>` : ''}
        </div>
        ${topHtml ? `<div class="col-stat-k" style="margin-bottom:4px;">Top Values</div>${topHtml}` : ''}
      `;
      pop.querySelector('#popClose').addEventListener('click', closePopover);
      positionPopover(anchorEl);
    } catch (err) {
      closePopover();
      toast('Stats failed', { type: 'error', description: err.message });
    }
  }

  // Generate Go Struct, DDL & Truncate
  async function openGoStructModal() {
    if (!state.currentTable) return;
    try {
      const res = await api(`/models/${encodeURIComponent(state.currentTable)}/struct`);
      $('jsonModalTitle').textContent = `Go Struct — ${state.currentModel.name}`;
      $('jsonModalBody').textContent = res.code;
      $('jsonModalBackdrop').classList.remove('hidden');
    } catch (err) {
      toast('Failed to generate struct', { type: 'error', description: err.message });
    }
  }

  async function openDDLModal() {
    if (!state.currentTable) return;
    try {
      const res = await api(`/models/${encodeURIComponent(state.currentTable)}/ddl`);
      $('jsonModalTitle').textContent = `DDL — ${state.currentModel.tableName}`;
      $('jsonModalBody').textContent = res.ddl;
      $('jsonModalBackdrop').classList.remove('hidden');
    } catch (err) {
      toast('Failed to load DDL', { type: 'error', description: err.message });
    }
  }

  async function truncateCurrentTable() {
    if (!state.currentTable) return;
    const typed = prompt(`DANGER: This will permanently remove ALL rows in "${state.currentTable}".\nType "${state.currentTable}" to confirm:`);
    if (typed !== state.currentTable) {
      if (typed !== null) toast('Truncate cancelled', { type: 'info', description: 'Table name did not match' });
      return;
    }
    try {
      await api(`/models/${encodeURIComponent(state.currentTable)}/truncate`, { method: 'POST' });
      toast('Table truncated', { description: `${state.currentTable} is now empty` });
      await loadRecords();
      renderSchemaView();
    } catch (err) {
      toast('Truncate failed', { type: 'error', description: err.message });
    }
  }

  // SQL Formatter & Saved Snippets
  function formatSQLInput() {
    const raw = $('sqlInput').value.trim();
    if (!raw) return;
    const keywords = ['SELECT', 'FROM', 'WHERE', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'JOIN', 'GROUP BY', 'ORDER BY', 'HAVING', 'LIMIT', 'OFFSET', 'VALUES', 'SET'];
    let formatted = raw.replace(/\s+/g, ' ');
    keywords.forEach((kw) => {
      const re = new RegExp(`\\b${kw}\\b`, 'gi');
      formatted = formatted.replace(re, `\n${kw}`);
    });
    $('sqlInput').value = formatted.trim();
    toast('SQL formatted', { type: 'info' });
  }

  function saveSQLSnippet() {
    const sql = $('sqlInput').value.trim();
    if (!sql) return;
    pushSQLHistory(sql);
    toast('Saved to SQL history');
  }

  // Export ER Diagram as standalone SVG
  function exportERDSVG() {
    const svgEl = $('erdLines');
    const w = parseInt(svgEl.getAttribute('width') || '1200', 10);
    const h = parseInt(svgEl.getAttribute('height') || '800', 10);
    let nodesSvg = '';
    $('erdNodes').querySelectorAll('.erd-node').forEach((el) => {
      const x = parseFloat(el.style.left) || 0;
      const y = parseFloat(el.style.top) || 0;
      const nw = el.offsetWidth;
      const nh = el.offsetHeight;
      const tbl = el.dataset.table;
      const m = state.models.find((item) => item.tableName === tbl);
      if (!m) return;
      nodesSvg += `<g transform="translate(${x},${y})">`;
      nodesSvg += `<rect width="${nw}" height="${nh}" rx="10" fill="#141418" stroke="#3f3f46" stroke-width="1.2"/>`;
      nodesSvg += `<rect width="${nw}" height="34" rx="10" fill="#1c1c22"/>`;
      nodesSvg += `<text x="12" y="22" fill="#fafafa" font-family="Space Grotesk,sans-serif" font-size="13" font-weight="600">${escapeHtml(m.name)}</text>`;
      m.columns.forEach((c, idx) => {
        const cy = 54 + idx * 27;
        const prefix = c.primaryKey ? '[PK] ' : (c.foreignKey ? '[FK] ' : '');
        nodesSvg += `<text x="12" y="${cy}" fill="#e4e4e7" font-family="Space Grotesk,sans-serif" font-size="11.5">${escapeHtml(prefix + c.name)}</text>`;
        nodesSvg += `<text x="${nw - 12}" y="${cy}" text-anchor="end" fill="#71717a" font-family="Space Grotesk,sans-serif" font-size="10.5">${escapeHtml(c.dataType)}</text>`;
      });
      nodesSvg += `</g>`;
    });
    const fullSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" style="background:#09090b">${svgEl.innerHTML}${nodesSvg}</svg>`;
    const blob = new Blob([fullSvg], { type: 'image/svg+xml' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `er-diagram-${state.activeDB || 'default'}.svg`;
    a.click();
    toast('ER Diagram exported', { description: 'Saved as SVG' });
  }

  // Explain SQL
  async function explainSQL() {
    const sql = $('sqlInput').value.trim();
    if (!sql) return;
    $('sqlStatus').textContent = 'Explaining...';
    $('explainWarnings').classList.add('hidden');
    try {
      const res = await api('/explain', { method: 'POST', body: JSON.stringify({ sql }) });
      const head = $('sqlResultHead');
      const body = $('sqlResultBody');
      head.innerHTML = '';
      body.innerHTML = '';
      $('sqlStatus').textContent = `EXPLAIN (${res.dialect}) completed in ${res.durationMs.toFixed(2)} ms`;

      if (res.warnings && res.warnings.length > 0) {
        $('explainWarnings').textContent = '⚠ ' + res.warnings.join(' ');
        $('explainWarnings').classList.remove('hidden');
      }

      const trH = document.createElement('tr');
      (res.columns || []).forEach((c) => {
        const th = document.createElement('th');
        th.textContent = c;
        trH.appendChild(th);
      });
      head.appendChild(trH);

      (res.rows || []).forEach((row) => {
        const tr = document.createElement('tr');
        (res.columns || []).forEach((c) => {
          const td = document.createElement('td');
          td.textContent = row[c] === null || row[c] === undefined ? '' : String(row[c]);
          tr.appendChild(td);
        });
        body.appendChild(tr);
      });
    } catch (err) {
      $('sqlStatus').textContent = `Explain error: ${err.message}`;
      toast('Explain failed', { type: 'error', description: err.message });
    }
  }

  // Live Query Inspector
  async function loadQueryLogs() {
    try {
      const res = await api('/logs');
      $('queryLogSummary').textContent = `${res.total} queries · ${res.slowCount} slow · avg ${res.avgDurationMs.toFixed(1)} ms`;
      const n1 = $('nPlusOneBanner');
      if (res.nPlusOneWarnings && res.nPlusOneWarnings.length > 0) {
        n1.textContent = '⚠ ' + res.nPlusOneWarnings.join(' · ');
        n1.classList.remove('hidden');
      } else {
        n1.classList.add('hidden');
      }
      const filter = $('queryLogFilter').value;
      const q = ($('queryLogSearch').value || '').toLowerCase();

      const entries = (res.entries || []).filter((e) => {
        if (filter === 'slow' && !e.slow) return false;
        if (filter === 'errors' && !e.error) return false;
        if (q && !e.sql.toLowerCase().includes(q)) return false;
        return true;
      });

      const tbody = $('queryLogBody');
      tbody.innerHTML = '';
      if (entries.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;padding:36px;color:var(--text-muted);font-family:var(--font-sans);">No matching queries captured yet</td></tr>';
        return;
      }

      entries.forEach((e) => {
        const durClass = e.slow ? 'dur-slow' : (e.durationMs >= 20 ? 'dur-med' : 'dur-fast');
        const t = new Date(e.timestamp);
        const timeStr = `${pad2(t.getHours())}:${pad2(t.getMinutes())}:${pad2(t.getSeconds())}`;
        const tr = document.createElement('tr');
        tr.innerHTML = `
          <td>${timeStr}</td>
          <td><span class="badge badge-dialect">${escapeHtml(e.database || 'default')}</span></td>
          <td><span class="dur-pill ${durClass}">${e.durationMs.toFixed(2)} ms</span></td>
          <td>${e.rowsAffected}</td>
          <td title="${escapeHtml(e.sql)}" style="max-width:460px;">${escapeHtml(e.sql)}${e.error ? ` <span style="color:var(--danger);">(${escapeHtml(e.error)})</span>` : ''}</td>
          <td class="col-actions">
            <button class="row-action-btn q-open">SQL</button>
            <button class="row-action-btn q-copy">Copy</button>
          </td>
        `;
        tr.querySelector('.q-open').addEventListener('click', () => {
          $('sqlInput').value = e.sql;
          switchTab('sql');
        });
        tr.querySelector('.q-copy').addEventListener('click', async () => {
          await navigator.clipboard.writeText(e.sql);
          toast('SQL copied');
        });
        tbody.appendChild(tr);
      });
    } catch (err) {
      toast('Failed to load query logs', { type: 'error', description: err.message });
    }
  }

  // JSON Modal
  function openJSONModal(rec, pkVal) {
    $('jsonModalTitle').textContent = `${state.currentModel.name}${pkVal !== null ? ' #' + pkVal : ''} — JSON`;
    $('jsonModalBody').textContent = JSON.stringify(rec, null, 2);
    $('jsonModalBackdrop').classList.remove('hidden');
  }

  // Import Modal
  function openImportModal() {
    if (!state.currentModel) return;
    $('importModalTitle').textContent = `Import into ${state.currentModel.name} (${state.currentModel.tableName})`;
    $('importFileInput').value = '';
    $('importModalBackdrop').classList.remove('hidden');
  }

  function closeImportModal() { $('importModalBackdrop').classList.add('hidden'); }

  async function submitImport() {
    const format = $('importFormat').value;
    const raw = $('importText').value.trim();
    if (!raw) {
      toast('No data provided', { type: 'error', description: 'Paste or upload CSV/JSON first' });
      return;
    }
    try {
      let body;
      if (format === 'csv') body = { format: 'csv', csv: raw };
      else {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) throw new Error('JSON must be an array of objects');
        body = { format: 'json', records: parsed };
      }
      const res = await api(`/models/${encodeURIComponent(state.currentTable)}/import`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      toast(`Imported ${res.inserted} record(s)`, { description: state.currentTable });
      closeImportModal();
      await loadRecords();
    } catch (err) {
      toast('Import failed', { type: 'error', description: err.message });
    }
  }

  // Drawer (Create / Edit / Duplicate) with built-in Calendar Picker Trigger
  function openDrawer(mode, record) {
    closePopover();
    state.drawerMode = mode;
    state.editingRecord = mode === 'edit' ? record : null;
    $('drawerTitle').textContent = mode === 'create'
      ? (record ? `Duplicate ${state.currentModel.name}` : `Add ${state.currentModel.name}`)
      : `Edit ${state.currentModel.name} #${record[state.currentModel.primaryKey]}`;

    const form = $('recordForm');
    form.innerHTML = '';

    state.currentModel.columns.forEach((col) => {
      const field = document.createElement('div');
      field.className = 'form-field';

      let val = record ? record[col.name] : null;
      if (mode === 'create' && col.autoIncrement) val = null;
      const isNull = record ? (val === null || val === undefined) : col.nullable;
      const disabled = (mode === 'edit' && col.primaryKey);

      const labelRow = document.createElement('div');
      labelRow.className = 'form-label-row';
      labelRow.innerHTML = `
        <label class="form-label">
          <span>${escapeHtml(col.name)}</span>
          ${col.primaryKey ? '<span class="pk-tag">PK</span>' : ''}
          <span class="col-type-tag">${escapeHtml(col.dataType)}</span>
        </label>
        ${col.nullable && !col.primaryKey ? `
          <label class="null-toggle">
            <input type="checkbox" class="null-cb" data-col="${escapeHtml(col.name)}" ${isNull ? 'checked' : ''} />
            NULL
          </label>
        ` : ''}
      `;
      field.appendChild(labelRow);

      let inputEl;
      if (col.dataType === 'bool') {
        inputEl = document.createElement('select');
        inputEl.className = 'form-input';
        const truthy = val === true || val === 1 || val === 'true' || val === '1';
        inputEl.innerHTML = `
          <option value="false" ${!truthy ? 'selected' : ''}>false</option>
          <option value="true" ${truthy ? 'selected' : ''}>true</option>
        `;
      } else if (col.dataType === 'json') {
        inputEl = document.createElement('textarea');
        inputEl.className = 'form-input';
        inputEl.rows = 3;
        inputEl.value = val !== null && val !== undefined ? String(val) : '';
      } else {
        inputEl = document.createElement('input');
        inputEl.className = 'form-input';
        inputEl.type = col.dataType === 'int' || col.dataType === 'float' ? 'number' : 'text';
        if (col.dataType === 'float') inputEl.step = 'any';
        inputEl.value = val !== null && val !== undefined ? String(val) : '';
        if (mode === 'create' && col.autoIncrement) inputEl.placeholder = 'Auto-generated';
      }

      inputEl.name = col.name;
      inputEl.disabled = disabled || (col.nullable && !col.primaryKey && isNull);

      if (col.dataType === 'datetime' && !disabled) {
        const wrap = document.createElement('div');
        wrap.className = 'input-with-btn';
        const pickBtn = document.createElement('button');
        pickBtn.type = 'button';
        pickBtn.className = 'btn btn-secondary btn-sm date-picker-trigger';
        pickBtn.textContent = 'Pick';
        pickBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const nullCb = labelRow.querySelector('.null-cb');
          openDateTimePicker(pickBtn, inputEl.value, col, (newVal) => {
            if (newVal === null) {
              if (nullCb) { nullCb.checked = true; inputEl.disabled = true; }
              inputEl.value = '';
            } else {
              if (nullCb) { nullCb.checked = false; inputEl.disabled = false; }
              inputEl.value = newVal;
            }
            closePopover();
          });
        });
        wrap.appendChild(inputEl);
        wrap.appendChild(pickBtn);
        field.appendChild(wrap);
      } else {
        field.appendChild(inputEl);
      }

      const nullCb = labelRow.querySelector('.null-cb');
      if (nullCb) {
        nullCb.addEventListener('change', () => { inputEl.disabled = nullCb.checked; updateEditDiffCount(); });
      }
      inputEl.addEventListener('input', updateEditDiffCount);
      inputEl.addEventListener('change', updateEditDiffCount);

      form.appendChild(field);
    });

    $('btnSaveRecord').textContent = mode === 'create' ? 'Create' : 'Save';
    $('drawerBackdrop').classList.remove('hidden');
    $('recordDrawer').classList.remove('hidden');
  }

  function updateEditDiffCount() {
    if (state.drawerMode !== 'edit' || !state.editingRecord) return;
    let changed = 0;
    const form = $('recordForm');
    state.currentModel.columns.forEach((col) => {
      if (col.primaryKey) return;
      const input = form.querySelector(`[name="${CSS.escape(col.name)}"]`);
      const nullCb = form.querySelector(`.null-cb[data-col="${CSS.escape(col.name)}"]`);
      if (!input) return;
      const orig = state.editingRecord[col.name];
      const isNowNull = nullCb && nullCb.checked;
      const cur = isNowNull ? null : input.value;
      const isDiff = (orig === null || orig === undefined) ? cur !== null && cur !== '' : String(orig) !== String(cur);
      input.classList.toggle('modified', isDiff);
      if (isDiff) changed++;
    });
    $('btnSaveRecord').textContent = changed > 0 ? `Save (${changed} change${changed > 1 ? 's' : ''})` : 'Save';
  }

  function closeDrawer() {
    $('drawerBackdrop').classList.add('hidden');
    $('recordDrawer').classList.add('hidden');
  }

  async function handleDrawerSubmit(e) {
    e.preventDefault();
    const form = $('recordForm');
    const payload = {};

    state.currentModel.columns.forEach((col) => {
      if (state.drawerMode === 'edit' && col.primaryKey) return;
      const input = form.querySelector(`[name="${CSS.escape(col.name)}"]`);
      const nullCb = form.querySelector(`.null-cb[data-col="${CSS.escape(col.name)}"]`);
      if (!input) return;

      if (nullCb && nullCb.checked) {
        if (state.drawerMode === 'edit') payload[col.name] = null;
        return;
      }

      const raw = input.value;
      if (state.drawerMode === 'create' && col.autoIncrement && raw === '') return;

      if (col.dataType === 'bool') payload[col.name] = raw === 'true';
      else if (col.dataType === 'int' && raw !== '') payload[col.name] = parseInt(raw, 10);
      else if (col.dataType === 'float' && raw !== '') payload[col.name] = parseFloat(raw);
      else payload[col.name] = raw;
    });

    try {
      if (state.drawerMode === 'create') {
        await api(`/models/${encodeURIComponent(state.currentTable)}/records`, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        toast('Record created', { description: state.currentModel.name });
      } else {
        const pk = state.editingRecord[state.currentModel.primaryKey];
        await api(`/models/${encodeURIComponent(state.currentTable)}/records/${encodeURIComponent(pk)}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        toast('Record updated', { description: `${state.currentModel.name} #${pk}` });
      }
      closeDrawer();
      await loadRecords();
    } catch (err) {
      toast('Save failed', { type: 'error', description: err.message });
    }
  }

  // Schema View
  function renderSchemaView() {
    const m = state.currentModel;
    if (!m) return;

    $('schemaModelName').textContent = m.name;
    $('schemaModelMeta').textContent = `Table: ${m.tableName} · ${m.columns.length} columns · ${(m.indexes || []).length} indexes · ${m.rowCount} rows${m.hasSoftDelete ? ' · Soft Delete enabled' : ''}`;

    const tbody = $('schemaColumnsBody');
    tbody.innerHTML = '';

    m.columns.forEach((col) => {
      const badges = [];
      if (col.primaryKey) badges.push('<span class="c-badge pk">PRIMARY KEY</span>');
      if (col.autoIncrement) badges.push('<span class="c-badge">AUTO</span>');
      if (col.unique) badges.push('<span class="c-badge unique">UNIQUE</span>');
      if (!col.nullable) badges.push('<span class="c-badge notnull">NOT NULL</span>');

      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><strong>${escapeHtml(col.name)}</strong></td>
        <td>${escapeHtml(col.fieldName || '—')}</td>
        <td>${escapeHtml(col.dataType)}</td>
        <td>${escapeHtml(col.rawType || '—')}</td>
        <td><div class="constraint-badges">${badges.join('') || '<span class="muted">nullable</span>'}</div></td>
        <td>${col.defaultValue ? escapeHtml(col.defaultValue) : '<span class="muted">—</span>'}</td>
        <td>${col.foreignKey ? `<span class="fk-link" data-fk="${escapeHtml(col.foreignKey)}">${escapeHtml(col.foreignKey)}</span>` : '<span class="muted">—</span>'}</td>
      `;
      const fkEl = tr.querySelector('[data-fk]');
      if (fkEl) fkEl.addEventListener('click', () => selectModel(col.foreignKey.split('.')[0]));
      tbody.appendChild(tr);
    });

    const idxSection = $('indexesSection');
    const idxBody = $('schemaIndexesBody');
    if (m.indexes && m.indexes.length > 0) {
      idxSection.classList.remove('hidden');
      idxBody.innerHTML = '';
      m.indexes.forEach((idx) => {
        const props = [];
        if (idx.primary) props.push('<span class="c-badge pk">PRIMARY</span>');
        if (idx.unique) props.push('<span class="c-badge unique">UNIQUE</span>');
        const tr = document.createElement('tr');
        tr.innerHTML = `
          <td><strong>${escapeHtml(idx.name)}</strong></td>
          <td>${escapeHtml((idx.columns || []).join(', '))}</td>
          <td><div class="constraint-badges">${props.join('') || '<span class="muted">INDEX</span>'}</div></td>
        `;
        idxBody.appendChild(tr);
      });
    } else idxSection.classList.add('hidden');

    const relSection = $('relationsSection');
    const relGrid = $('relationsGrid');
    if (m.relations && m.relations.length > 0) {
      relSection.classList.remove('hidden');
      relGrid.innerHTML = '';
      m.relations.forEach((rel) => {
        const card = document.createElement('div');
        card.className = 'relation-card';
        card.innerHTML = `
          <div class="relation-card-top">
            <strong>${escapeHtml(rel.name)}</strong>
            <span class="badge badge-dialect">${escapeHtml(rel.type)}</span>
          </div>
          <div class="muted">Target: <span class="fk-link">${escapeHtml(rel.targetModel)} (${escapeHtml(rel.targetTable)})</span></div>
          <div class="muted" style="font-family: var(--font-mono); font-size: 11px;">
            ${rel.foreignKey ? `FK: ${escapeHtml(rel.foreignKey)}` : ''} ${rel.referenceField ? `→ ${escapeHtml(rel.referenceField)}` : ''}
          </div>
        `;
        card.querySelector('.fk-link').addEventListener('click', () => {
          selectModel(rel.targetTable);
          switchTab('data');
        });
        relGrid.appendChild(card);
      });
    } else relSection.classList.add('hidden');
  }

  // ER Diagram (Topological Left-to-Right Layout + Exact Column-Anchored Crow's Foot Connectors)
  function setERDZoom(z) {
    state.erdZoom = Math.min(1.5, Math.max(0.5, Math.round(z * 10) / 10));
    $('erdCanvas').style.transform = `scale(${state.erdZoom})`;
    $('erdZoomLabel').textContent = `${Math.round(state.erdZoom * 100)}%`;
  }

  function computeERDLevels() {
    // Parent tables (tables referenced by others but having fewer outgoing FKs) go on the left (depth 0),
    // child tables flow to the right so FK arrows naturally flow without crossing over cards.
    const deps = {};
    state.models.forEach((m) => { deps[m.tableName] = new Set(); });
    state.models.forEach((m) => {
      m.columns.forEach((c) => {
        if (!c.foreignKey) return;
        const [target] = c.foreignKey.split('.');
        if (target && target !== m.tableName && deps[m.tableName]) {
          deps[m.tableName].add(target);
        }
      });
    });

    const levels = {};
    const getDepth = (tbl, visiting = new Set()) => {
      if (levels[tbl] !== undefined) return levels[tbl];
      if (visiting.has(tbl)) return 0;
      visiting.add(tbl);
      let maxD = 0;
      (deps[tbl] || []).forEach((parent) => {
        if (deps[parent]) maxD = Math.max(maxD, getDepth(parent, visiting) + 1);
      });
      levels[tbl] = maxD;
      return maxD;
    };
    state.models.forEach((m) => getDepth(m.tableName));
    return levels;
  }

  function renderERD() {
    const nodesEl = $('erdNodes');
    nodesEl.innerHTML = '';
    setERDZoom(state.erdZoom);

    // Compute initial positions using topological columns
    const levels = computeERDLevels();
    const colBuckets = {};
    state.models.forEach((m) => {
      const lvl = levels[m.tableName] || 0;
      if (!colBuckets[lvl]) colBuckets[lvl] = [];
      colBuckets[lvl].push(m);
    });

    Object.keys(colBuckets).forEach((lvlKey) => {
      const lvl = parseInt(lvlKey, 10);
      let cursorY = 48;
      colBuckets[lvlKey].forEach((m) => {
        if (!state.erdPositions[m.tableName]) {
          state.erdPositions[m.tableName] = { x: 48 + lvl * 350, y: cursorY };
        }
        const estHeight = 46 + Math.min(m.columns.length, 14) * 29 + 36;
        cursorY += estHeight;
      });
    });

    state.models.forEach((m) => {
      const pos = state.erdPositions[m.tableName];
      const node = document.createElement('div');
      node.className = 'erd-node';
      node.dataset.table = m.tableName;
      node.style.left = pos.x + 'px';
      node.style.top = pos.y + 'px';

      const colsHtml = m.columns.map((c) => `
        <div class="erd-col-row" data-col="${escapeHtml(c.name)}">
          <span class="erd-col-left">
            ${c.primaryKey ? '<span class="pk-tag">PK</span>' : ''}
            ${c.foreignKey ? `<span class="fk-tag" title="→ ${escapeHtml(c.foreignKey)}">FK</span>` : ''}
            <span>${escapeHtml(c.name)}</span>
          </span>
          <span class="col-type-tag">${escapeHtml(c.dataType)}</span>
        </div>
      `).join('');

      node.innerHTML = `
        <div class="erd-node-header">
          <span>${escapeHtml(m.name)} <span class="muted" style="font-weight:400;font-size:11px;">(${m.rowCount})</span></span>
          <span class="erd-node-open">Open →</span>
        </div>
        <div>${colsHtml}</div>
      `;

      node.querySelector('.erd-node-open').addEventListener('click', (e) => {
        e.stopPropagation();
        selectModel(m.tableName);
        switchTab('data');
      });

      const header = node.querySelector('.erd-node-header');
      header.addEventListener('mousedown', (e) => {
        if (e.target.classList.contains('erd-node-open')) return;
        const startX = e.clientX, startY = e.clientY, origX = pos.x, origY = pos.y;
        const onMove = (ev) => {
          pos.x = Math.max(12, origX + (ev.clientX - startX) / state.erdZoom);
          pos.y = Math.max(12, origY + (ev.clientY - startY) / state.erdZoom);
          node.style.left = pos.x + 'px';
          node.style.top = pos.y + 'px';
          drawERDLines();
        };
        const onUp = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      });

      node.addEventListener('click', () => {
        state.erdFocusedTable = state.erdFocusedTable === m.tableName ? null : m.tableName;
        applyERDFocus();
      });

      nodesEl.appendChild(node);
    });

    requestAnimationFrame(() => { drawERDLines(); applyERDFocus(); });
  }

  function applyERDFocus() {
    const focused = state.erdFocusedTable;
    const connected = new Set();
    if (focused) {
      connected.add(focused);
      state.models.forEach((m) => {
        m.columns.forEach((c) => {
          if (!c.foreignKey) return;
          const [t] = c.foreignKey.split('.');
          if (m.tableName === focused) connected.add(t);
          if (t === focused) connected.add(m.tableName);
        });
      });
    }
    $('erdNodes').querySelectorAll('.erd-node').forEach((el) => {
      const tbl = el.dataset.table;
      el.classList.toggle('focused', focused === tbl);
      el.classList.toggle('dimmed', !!focused && !connected.has(tbl));
    });
  }

  function exportERDMermaid() {
    let md = 'erDiagram\n';
    state.models.forEach((m) => {
      md += `  ${m.tableName} {\n`;
      m.columns.forEach((c) => {
        const tag = c.primaryKey ? ' PK' : (c.foreignKey ? ' FK' : '');
        md += `    ${c.dataType} ${c.name}${tag}\n`;
      });
      md += `  }\n`;
    });
    state.models.forEach((m) => {
      m.columns.forEach((c) => {
        if (!c.foreignKey) return;
        const [t] = c.foreignKey.split('.');
        md += `  ${t} ||--o{ ${m.tableName} : "${c.name}"\n`;
      });
    });
    $('jsonModalTitle').textContent = 'ER Diagram — Mermaid.js';
    $('jsonModalBody').textContent = md;
    $('jsonModalBackdrop').classList.remove('hidden');
  }

  // Multi-Tab Workspace
  function renderWorkspaceTabs() {
    const bar = $('workspaceTabs');
    if (state.openTabs.length <= 1) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    bar.innerHTML = '';
    state.openTabs.forEach((tbl) => {
      const m = state.models.find((x) => x.tableName === tbl);
      if (!m) return;
      const tab = document.createElement('div');
      tab.className = `ws-tab ${tbl === state.currentTable ? 'active' : ''}`;
      tab.innerHTML = `<span>${escapeHtml(m.name)}</span><span class="ws-tab-close">&times;</span>`;
      tab.addEventListener('click', () => selectModel(tbl));
      tab.querySelector('.ws-tab-close').addEventListener('click', (e) => {
        e.stopPropagation();
        state.openTabs = state.openTabs.filter((x) => x !== tbl);
        if (state.currentTable === tbl && state.openTabs.length > 0) selectModel(state.openTabs[state.openTabs.length - 1]);
        else renderWorkspaceTabs();
      });
      bar.appendChild(tab);
    });
  }

  // Right-Click Cell Context Menu
  function openCellContextMenu(e, rec, col, canEdit, rerender) {
    const menu = $('cellContextMenu');
    const val = rec[col.name];
    const strVal = val === null || val === undefined ? 'NULL' : String(val);

    const items = [
      { label: 'Copy cell value', fn: () => { navigator.clipboard.writeText(strVal); toast('Copied cell value'); } },
      { label: `Filter: ${col.name} = value`, fn: () => {
        state.filters = [{ column: col.name, operator: val === null ? 'is_null' : 'eq', value: strVal }];
        updateFilterBadge(); state.page = 1; loadRecords();
      }},
      { label: `Exclude: ${col.name} != value`, fn: () => {
        state.filters = [{ column: col.name, operator: val === null ? 'is_not_null' : 'neq', value: strVal }];
        updateFilterBadge(); state.page = 1; loadRecords();
      }},
      { sep: true },
      { label: 'Copy row as JSON', fn: () => { navigator.clipboard.writeText(JSON.stringify(rec, null, 2)); toast('Copied row JSON'); } },
      { label: 'Copy as SQL WHERE', fn: () => {
        const expr = val === null ? `${col.name} IS NULL` : `${col.name} = '${strVal.replace(/'/g, "''")}'`;
        navigator.clipboard.writeText(`WHERE ${expr}`);
        toast('Copied SQL WHERE');
      }},
    ];
    if (canEdit && col.nullable && val !== null) {
      items.push({ sep: true });
      items.push({ label: 'Set NULL', danger: true, fn: () => saveCellUpdate(rec, col, null, rerender) });
    }

    menu.innerHTML = '';
    items.forEach((it) => {
      if (it.sep) {
        const s = document.createElement('div');
        s.className = 'ctx-sep';
        menu.appendChild(s);
        return;
      }
      const btn = document.createElement('button');
      btn.className = `ctx-item ${it.danger ? 'danger' : ''}`;
      btn.textContent = it.label;
      btn.addEventListener('click', () => { menu.classList.add('hidden'); it.fn(); });
      menu.appendChild(btn);
    });

    menu.classList.remove('hidden');
    const mw = menu.offsetWidth, mh = menu.offsetHeight;
    menu.style.left = Math.min(e.clientX, window.innerWidth - mw - 10) + 'px';
    menu.style.top = Math.min(e.clientY, window.innerHeight - mh - 10) + 'px';
  }

  // Relation Inspector Modal
  async function openRelationInspector(rec, pkVal) {
    const rels = state.currentModel.relations || [];
    if (rels.length === 0) return;
    const rel = rels[0];
    try {
      const res = await api(`/models/${encodeURIComponent(state.currentTable)}/records/${encodeURIComponent(pkVal)}/relations/${encodeURIComponent(rel.name)}`);
      $('jsonModalTitle').textContent = `${state.currentModel.name} #${pkVal} → ${rel.name} (${res.total} row${res.total === 1 ? '' : 's'})`;
      $('jsonModalBody').textContent = JSON.stringify(res.records || [], null, 2);
      $('jsonModalBackdrop').classList.remove('hidden');
    } catch (err) {
      toast('Failed to load relation', { type: 'error', description: err.message });
    }
  }

  // Audit Log Tab
  async function loadAuditLogs() {
    try {
      const res = await api('/audit');
      const entries = res.entries || [];
      $('auditSummary').textContent = `${entries.length} event(s)`;
      const tbody = $('auditLogBody');
      tbody.innerHTML = '';
      if (entries.length === 0) {
        tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:36px;color:var(--text-muted);">No audit events recorded yet</td></tr>';
        return;
      }
      entries.forEach((ev) => {
        const t = new Date(ev.Timestamp || ev.timestamp);
        const ts = `${pad2(t.getHours())}:${pad2(t.getMinutes())}:${pad2(t.getSeconds())}`;
        const tr = document.createElement('tr');
        tr.innerHTML = `
          <td>${ts}</td>
          <td>${escapeHtml(ev.IP || ev.ip || '')}</td>
          <td><span class="badge badge-dialect">${escapeHtml(ev.Action || ev.action || '')}</span></td>
          <td>${escapeHtml(ev.Table || ev.table || '—')}</td>
          <td>${escapeHtml(ev.Detail || ev.detail || '')}</td>
        `;
        tbody.appendChild(tr);
      });
    } catch (err) {
      toast('Failed to load audit log', { type: 'error', description: err.message });
    }
  }

  // Multi-Tab SQL & Parameterized Variables (:param)
  function renderSQLTabs() {
    const bar = $('sqlTabsBar');
    bar.innerHTML = '';
    state.sqlTabs.forEach((t) => {
      const el = document.createElement('div');
      el.className = `ws-tab ${t.id === state.activeSQLTabId ? 'active' : ''}`;
      el.innerHTML = `<span>${escapeHtml(t.name)}</span>${state.sqlTabs.length > 1 ? '<span class="ws-tab-close">&times;</span>' : ''}`;
      el.addEventListener('click', () => {
        saveActiveSQLTab();
        state.activeSQLTabId = t.id;
        $('sqlInput').value = t.sql;
        renderSQLTabs();
        syncSQLParams();
      });
      const closeBtn = el.querySelector('.ws-tab-close');
      if (closeBtn) {
        closeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          state.sqlTabs = state.sqlTabs.filter((x) => x.id !== t.id);
          if (state.activeSQLTabId === t.id) {
            state.activeSQLTabId = state.sqlTabs[0].id;
            $('sqlInput').value = state.sqlTabs[0].sql;
          }
          renderSQLTabs();
        });
      }
      bar.appendChild(el);
    });
    const addBtn = document.createElement('button');
    addBtn.className = 'btn btn-ghost btn-sm';
    addBtn.textContent = '+';
    addBtn.title = 'New SQL tab';
    addBtn.addEventListener('click', () => {
      saveActiveSQLTab();
      const nextId = Math.max(0, ...state.sqlTabs.map((x) => x.id)) + 1;
      state.sqlTabs.push({ id: nextId, name: `Query ${nextId}`, sql: '' });
      state.activeSQLTabId = nextId;
      $('sqlInput').value = '';
      renderSQLTabs();
      $('sqlInput').focus();
    });
    bar.appendChild(addBtn);
  }

  function saveActiveSQLTab() {
    const cur = state.sqlTabs.find((x) => x.id === state.activeSQLTabId);
    if (cur) cur.sql = $('sqlInput').value;
  }

  function syncSQLParams() {
    const sql = $('sqlInput').value;
    const matches = Array.from(new Set((sql.match(/:([a-zA-Z_][a-zA-Z0-9_]*)/g) || []).map((m) => m.slice(1))));
    const bar = $('sqlParamsBar');
    if (matches.length === 0) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }
    bar.classList.remove('hidden');
    bar.innerHTML = '<span class="muted">Params:</span>';
    matches.forEach((p) => {
      const pill = document.createElement('label');
      pill.className = 'sql-param-pill';
      pill.innerHTML = `<span>:${escapeHtml(p)}</span><input type="text" value="${escapeHtml(state.sqlParams[p] || '')}" placeholder="value" />`;
      pill.querySelector('input').addEventListener('input', (e) => { state.sqlParams[p] = e.target.value; });
      bar.appendChild(pill);
    });
  }

  function resolveSQLParams(rawSQL) {
    return rawSQL.replace(/:([a-zA-Z_][a-zA-Z0-9_]*)/g, (_, name) => {
      const v = state.sqlParams[name] ?? '';
      if (/^-?\d+(\.\d+)?$/.test(v)) return v;
      return `'${String(v).replace(/'/g, "''")}'`;
    });
  }

  function drawERDLines() {
    const svg = $('erdLines');
    const canvas = $('erdCanvas');
    svg.innerHTML = '';

    const nodeMap = {};
    const vp = $('erdViewport');
    let maxRight = Math.max(1200, vp ? vp.clientWidth : 1200);
    let maxBottom = Math.max(760, vp ? vp.clientHeight : 760);

    $('erdNodes').querySelectorAll('.erd-node').forEach((el) => {
      const x = parseFloat(el.style.left) || 0;
      const y = parseFloat(el.style.top) || 0;
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      maxRight = Math.max(maxRight, x + w + 160);
      maxBottom = Math.max(maxBottom, y + h + 160);

      const colOffsets = {};
      el.querySelectorAll('.erd-col-row').forEach((row) => {
        colOffsets[row.dataset.col] = row.offsetTop + row.offsetHeight / 2;
      });
      nodeMap[el.dataset.table] = { x, y, w, h, colOffsets };
    });

    canvas.style.width = maxRight + 'px';
    canvas.style.height = maxBottom + 'px';
    svg.style.width = maxRight + 'px';
    svg.style.height = maxBottom + 'px';
    svg.setAttribute('width', String(maxRight));
    svg.setAttribute('height', String(maxBottom));
    svg.setAttribute('viewBox', `0 0 ${maxRight} ${maxBottom}`);

    const SVG_NS = 'http://www.w3.org/2000/svg';
    const drawn = new Set();

    state.models.forEach((m) => {
      m.columns.forEach((c) => {
        if (!c.foreignKey) return;
        const [targetTbl, targetCol] = c.foreignKey.split('.');
        const child = nodeMap[m.tableName];
        const parent = nodeMap[targetTbl];
        if (!child || !parent) return;

        const key = `${m.tableName}.${c.name}->${targetTbl}.${targetCol}`;
        if (drawn.has(key)) return;
        drawn.add(key);

        const yChild = child.y + (child.colOffsets[c.name] || child.h / 2);
        const yParent = parent.y + (parent.colOffsets[targetCol] || parent.h / 2);

        // Choose left/right side based on relative horizontal position
        let xChild, xParent, dirChild, dirParent;
        if (child.x >= parent.x + parent.w - 20) {
          // Child is to the right of Parent: connect Parent.right -> Child.left
          xParent = parent.x + parent.w;
          dirParent = 1;
          xChild = child.x;
          dirChild = -1;
        } else if (parent.x >= child.x + child.w - 20) {
          // Child is to the left of Parent: connect Child.right -> Parent.left
          xChild = child.x + child.w;
          dirChild = 1;
          xParent = parent.x;
          dirParent = -1;
        } else {
          // Vertically stacked: connect right-to-right
          xParent = parent.x + parent.w;
          dirParent = 1;
          xChild = child.x + child.w;
          dirChild = 1;
        }

        const stub = 16;
        const pxStart = xParent + dirParent * stub;
        const cxEnd = xChild + dirChild * stub;
        const bend = Math.max(48, Math.abs(cxEnd - pxStart) * 0.45);

        const g = document.createElementNS(SVG_NS, 'g');
        const title = document.createElementNS(SVG_NS, 'title');
        title.textContent = `${m.tableName}.${c.name} → ${targetTbl}.${targetCol} (${c.unique ? '1:1' : 'N:1'})`;
        g.appendChild(title);

        // Main smooth orthogonal-bezier connector
        const path = document.createElementNS(SVG_NS, 'path');
        const d = `M ${xParent} ${yParent} L ${pxStart} ${yParent} C ${pxStart + dirParent * bend} ${yParent}, ${cxEnd + dirChild * bend} ${yChild}, ${cxEnd} ${yChild} L ${xChild} ${yChild}`;
        path.setAttribute('d', d);
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke', '#a78bfa');
        path.setAttribute('stroke-width', '1.75');
        path.setAttribute('stroke-opacity', '0.85');
        g.appendChild(path);

        // "1" tick bar on Parent (PK) side
        const oneTick = document.createElementNS(SVG_NS, 'line');
        const tx = xParent + dirParent * 8;
        oneTick.setAttribute('x1', String(tx));
        oneTick.setAttribute('y1', String(yParent - 6));
        oneTick.setAttribute('x2', String(tx));
        oneTick.setAttribute('y2', String(yParent + 6));
        oneTick.setAttribute('stroke', '#a78bfa');
        oneTick.setAttribute('stroke-width', '2');
        g.appendChild(oneTick);

        // Crow's Foot ("N") or "1" bar on Child (FK) side
        if (c.unique) {
          const tick = document.createElementNS(SVG_NS, 'line');
          const fx = xChild + dirChild * 8;
          tick.setAttribute('x1', String(fx));
          tick.setAttribute('y1', String(yChild - 6));
          tick.setAttribute('x2', String(fx));
          tick.setAttribute('y2', String(yChild + 6));
          tick.setAttribute('stroke', '#a78bfa');
          tick.setAttribute('stroke-width', '2');
          g.appendChild(tick);
        } else {
          const forkBase = xChild + dirChild * 12;
          const crow = document.createElementNS(SVG_NS, 'path');
          crow.setAttribute('d', `M ${forkBase} ${yChild} L ${xChild} ${yChild - 6} M ${forkBase} ${yChild} L ${xChild} ${yChild + 6}`);
          crow.setAttribute('fill', 'none');
          crow.setAttribute('stroke', '#a78bfa');
          crow.setAttribute('stroke-width', '1.75');
          g.appendChild(crow);
        }

        // Port anchor dots
        [[xParent, yParent], [xChild, yChild]].forEach(([px, py]) => {
          const dot = document.createElementNS(SVG_NS, 'circle');
          dot.setAttribute('cx', String(px));
          dot.setAttribute('cy', String(py));
          dot.setAttribute('r', '3');
          dot.setAttribute('fill', '#10b981');
          g.appendChild(dot);
        });

        svg.appendChild(g);
      });
    });
  }

  // =========================================================================
  // Context-Aware SQL Autocomplete Engine (Tables, Columns, Dot-Completion, Keywords)
  // =========================================================================
  const SQL_KEYWORDS = [
    'SELECT', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'IS NULL', 'IS NOT NULL',
    'ORDER BY', 'GROUP BY', 'HAVING', 'LIMIT', 'OFFSET', 'ASC', 'DESC', 'DISTINCT',
    'INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'ON', 'AS', 'LIKE', 'ILIKE', 'BETWEEN',
    'INSERT INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE FROM', 'CASE WHEN', 'THEN', 'ELSE', 'END', 'UNION',
  ];
  const SQL_FUNCS = [
    'COUNT(*)', 'COUNT()', 'SUM()', 'AVG()', 'MIN()', 'MAX()', 'COALESCE()', 'LOWER()', 'UPPER()', 'NOW()',
  ];
  let acItems = [];
  let acIndex = 0;

  function hideSQLAutocomplete() {
    $('sqlAutocomplete').classList.add('hidden');
    acItems = [];
    acIndex = 0;
  }

  function updateSQLAutocomplete(forceShow = false) {
    const ta = $('sqlInput');
    const pos = ta.selectionStart;
    const before = ta.value.slice(0, pos);
    const fullSQL = ta.value;

    // Detect token being typed (supports "table.col" dot notation)
    const tokenMatch = before.match(/([a-zA-Z_][a-zA-Z0-9_]*\.)?([a-zA-Z0-9_]*)$/);
    const prefixTable = tokenMatch && tokenMatch[1] ? tokenMatch[1].slice(0, -1) : '';
    const partial = tokenMatch ? tokenMatch[2] : '';

    if (!forceShow && !prefixTable && partial.length < 1) {
      hideSQLAutocomplete();
      return;
    }

    const low = partial.toLowerCase();
    const candidates = [];
    const seen = new Set();
    const pushItem = (label, insert, kind, meta = '') => {
      const k = `${kind}:${label}`;
      if (seen.has(k)) return;
      seen.add(k);
      candidates.push({ label, insert, kind, meta });
    };

    // Case 1: Dot completion ("users." -> columns of users)
    if (prefixTable) {
      const m = state.models.find((x) => x.tableName.toLowerCase() === prefixTable.toLowerCase());
      if (m) {
        m.columns.forEach((c) => {
          if (!low || c.name.toLowerCase().includes(low)) {
            pushItem(c.name, c.name, 'column', c.dataType);
          }
        });
      }
    } else {
      // Check clause right before current word
      const beforeWord = before.slice(0, before.length - partial.length).trimEnd();
      const expectTable = /\b(FROM|JOIN|INTO|UPDATE|TABLE)\s*$/i.test(beforeWord);

      // Tables mentioned anywhere in the query get prioritized columns
      const referencedTables = new Set();
      state.models.forEach((m) => {
        if (new RegExp(`\\b${m.tableName}\\b`, 'i').test(fullSQL)) referencedTables.add(m.tableName);
      });

      if (expectTable) {
        state.models.forEach((m) => {
          if (!low || m.tableName.toLowerCase().includes(low)) {
            pushItem(m.tableName, m.tableName, 'table', `${m.rowCount} rows`);
          }
        });
      } else {
        // Columns from referenced tables first, then all tables
        state.models.forEach((m) => {
          if (referencedTables.size === 0 || referencedTables.has(m.tableName)) {
            m.columns.forEach((c) => {
              if (!low || c.name.toLowerCase().includes(low)) {
                pushItem(c.name, c.name, 'column', `${m.tableName}.${c.dataType}`);
              }
            });
          }
        });
        state.models.forEach((m) => {
          if (!low || m.tableName.toLowerCase().includes(low)) {
            pushItem(m.tableName, m.tableName, 'table', `${m.rowCount} rows`);
          }
        });
        SQL_FUNCS.forEach((fn) => {
          if (!low || fn.toLowerCase().includes(low)) pushItem(fn, fn, 'func', 'fn');
        });
        SQL_KEYWORDS.forEach((kw) => {
          if (!low || kw.toLowerCase().startsWith(low)) pushItem(kw, kw + ' ', 'keyword', 'sql');
        });
      }
    }

    acItems = candidates.slice(0, 14);
    acIndex = 0;
    if (acItems.length === 0) {
      hideSQLAutocomplete();
      return;
    }
    renderSQLAutocomplete();
  }

  function renderSQLAutocomplete() {
    const box = $('sqlAutocomplete');
    box.innerHTML = '';
    acItems.forEach((it, idx) => {
      const row = document.createElement('div');
      row.className = `sql-ac-item ${idx === acIndex ? 'active' : ''}`;
      row.innerHTML = `
        <span>${escapeHtml(it.label)} <span class="muted" style="font-size:10.5px;">${escapeHtml(it.meta)}</span></span>
        <span class="sql-ac-kind ${it.kind}">${it.kind}</span>
      `;
      row.addEventListener('mousedown', (e) => {
        e.preventDefault();
        applySQLCompletion(it);
      });
      box.appendChild(row);
    });
    box.classList.remove('hidden');
  }

  function applySQLCompletion(item) {
    const ta = $('sqlInput');
    const pos = ta.selectionStart;
    const before = ta.value.slice(0, pos);
    const after = ta.value.slice(pos);
    const partialMatch = before.match(/[a-zA-Z0-9_]*$/);
    const partialLen = partialMatch ? partialMatch[0].length : 0;
    const newBefore = before.slice(0, before.length - partialLen) + item.insert;
    ta.value = newBefore + after;
    const cursorPos = item.insert.endsWith('()') ? newBefore.length - 1 : newBefore.length;
    ta.setSelectionRange(cursorPos, cursorPos);
    ta.focus();
    hideSQLAutocomplete();
  }

  function handleSQLKeydown(e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      hideSQLAutocomplete();
      runSQL();
      return;
    }
    if (e.ctrlKey && e.code === 'Space') {
      e.preventDefault();
      updateSQLAutocomplete(true);
      return;
    }
    const visible = !$('sqlAutocomplete').classList.contains('hidden') && acItems.length > 0;
    if (!visible) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      acIndex = (acIndex + 1) % acItems.length;
      renderSQLAutocomplete();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      acIndex = (acIndex - 1 + acItems.length) % acItems.length;
      renderSQLAutocomplete();
    } else if (e.key === 'Tab' || e.key === 'Enter') {
      e.preventDefault();
      applySQLCompletion(acItems[acIndex]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      hideSQLAutocomplete();
    }
  }

  // SQL Console
  async function runSQL() {
    const raw = $('sqlInput').value.trim();
    if (!raw) return;
    const sql = resolveSQLParams(raw);
    $('sqlStatus').textContent = 'Running...';
    pushSQLHistory(raw);

    try {
      const res = await api('/query', { method: 'POST', body: JSON.stringify({ sql }) });
      state.lastSQLResult = res;

      const head = $('sqlResultHead');
      const body = $('sqlResultBody');
      head.innerHTML = '';
      body.innerHTML = '';

      const hasRows = res.isSelect && (res.rows || []).length > 0;
      $('btnSQLExportCSV').classList.toggle('hidden', !hasRows);
      $('btnSQLExportJSON').classList.toggle('hidden', !hasRows);

      if (res.isSelect) {
        $('sqlStatus').textContent = `${res.rowCount} row(s) returned in ${res.durationMs.toFixed(2)} ms`;
        const trH = document.createElement('tr');
        (res.columns || []).forEach((col) => {
          const th = document.createElement('th');
          th.textContent = col;
          trH.appendChild(th);
        });
        head.appendChild(trH);

        (res.rows || []).forEach((row) => {
          const tr = document.createElement('tr');
          (res.columns || []).forEach((col) => {
            const td = document.createElement('td');
            const v = row[col];
            if (v === null || v === undefined) td.innerHTML = '<span class="null-pill">NULL</span>';
            else td.textContent = typeof v === 'object' ? JSON.stringify(v) : String(v);
            tr.appendChild(td);
          });
          body.appendChild(tr);
        });
      } else {
        $('sqlStatus').textContent = `Query executed · ${res.rowsAffected} row(s) affected in ${res.durationMs.toFixed(2)} ms`;
      }
    } catch (err) {
      $('sqlStatus').textContent = `Error: ${err.message}`;
      toast('SQL Error', { type: 'error', description: err.message });
    }
  }

  function exportSQLResult(format) {
    const res = state.lastSQLResult;
    if (!res || !res.rows) return;
    let content, mime, ext;
    if (format === 'json') {
      content = JSON.stringify(res.rows, null, 2);
      mime = 'application/json'; ext = 'json';
    } else {
      const cols = res.columns || [];
      const csvEscape = (v) => {
        if (v === null || v === undefined) return '';
        const s = String(v);
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const lines = [cols.map(csvEscape).join(',')];
      res.rows.forEach((r) => lines.push(cols.map((c) => csvEscape(r[c])).join(',')));
      content = lines.join('\n');
      mime = 'text/csv'; ext = 'csv';
    }
    const blob = new Blob([content], { type: mime });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `query_result.${ext}`;
    a.click();
  }

  // Command Palette
  function openCmdPalette() {
    $('cmdBackdrop').classList.remove('hidden');
    $('cmdInput').value = '';
    renderCmdList();
    $('cmdInput').focus();
  }

  function closeCmdPalette() { $('cmdBackdrop').classList.add('hidden'); }

  function renderCmdList() {
    const q = ($('cmdInput').value || '').toLowerCase();
    const list = $('cmdList');
    list.innerHTML = '';

    const items = [
      ...state.models.map((m) => ({
        label: `Table: ${m.name} (${m.tableName})`,
        hint: `${m.rowCount} rows`,
        action: () => { selectModel(m.tableName); switchTab('data'); },
      })),
      { label: 'View: Database Overview', hint: 'Tab', action: () => switchTab('overview') },
      { label: 'View: Data Browser', hint: 'Tab', action: () => switchTab('data') },
      { label: 'View: Schema & Indexes', hint: 'Tab', action: () => switchTab('schema') },
      { label: 'View: ER Diagram', hint: 'Tab', action: () => switchTab('erd') },
      { label: 'View: SQL Console', hint: 'Tab', action: () => switchTab('sql') },
      { label: 'View: Live Query Inspector', hint: 'Tab', action: () => switchTab('queries') },
      { label: 'Action: Generate Go Struct', hint: 'Code', action: openGoStructModal },
      { label: 'Action: Toggle Light / Dark Theme', hint: 'Theme', action: toggleTheme },
    ];

    items
      .filter((it) => it.label.toLowerCase().includes(q))
      .forEach((it) => {
        const btn = document.createElement('button');
        btn.className = 'cmd-item';
        btn.innerHTML = `<span>${escapeHtml(it.label)}</span><span class="muted">${escapeHtml(it.hint)}</span>`;
        btn.addEventListener('click', () => { closeCmdPalette(); it.action(); });
        list.appendChild(btn);
      });
  }

  init();
})();
