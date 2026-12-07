(() => {
  const cfg = window.__GORM_STUDIO_CONFIG__ || { apiBase: '/studio/api', title: 'GORM Studio' };

  const state = {
    info: null,
    models: [],
    currentTable: null,
    currentModel: null,
    activeTab: 'data',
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
  };

  const $ = (id) => document.getElementById(id);

  async function api(path, options = {}) {
    const res = await fetch(cfg.apiBase + path, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options,
    });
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
      state.pageSize = info.defaultPageSize || 25;
      $('pageSizeSelect').value = String(state.pageSize);
      $('brandTitle').textContent = info.title || 'GORM Studio';
      $('dialectBadge').textContent = info.database ? `${info.dialect} · ${info.database}` : info.dialect;
      $('versionLabel').textContent = `v${info.version}`;

      if (info.readOnly) {
        $('readOnlyBadge').classList.remove('hidden');
        $('btnAddRecord').classList.add('hidden');
        $('btnImportModal').classList.add('hidden');
      }
      if (info.disableSQLConsole) $('tabSQL').classList.add('hidden');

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

    // Dropdowns & Popover outside click
    $('btnColumnsMenu').addEventListener('click', (e) => {
      e.stopPropagation();
      $('exportDropdown').classList.add('hidden');
      $('columnsDropdown').classList.toggle('hidden');
    });
    $('btnExportMenu').addEventListener('click', (e) => {
      e.stopPropagation();
      $('columnsDropdown').classList.add('hidden');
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
      const pop = $('cellPopover');
      if (!pop.classList.contains('hidden') && !pop.contains(e.target) && !e.target.closest('.date-picker-trigger')) {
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
    $('sqlInput').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runSQL(); }
    });

    // Command Palette
    $('btnCmdPalette').addEventListener('click', openCmdPalette);
    $('cmdBackdrop').addEventListener('click', (e) => {
      if (e.target === $('cmdBackdrop')) closeCmdPalette();
    });
    $('cmdInput').addEventListener('input', renderCmdList);

    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if ($('cmdBackdrop').classList.contains('hidden')) openCmdPalette();
        else closeCmdPalette();
      }
      if (e.key === 'Escape') {
        closePopover();
        closeDrawer();
        closeImportModal();
        closeCmdPalette();
        $('jsonModalBackdrop').classList.add('hidden');
      }
    });
  }

  function switchTab(tab) {
    closePopover();
    state.activeTab = tab;
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    $('viewData').classList.toggle('hidden', tab !== 'data');
    $('viewSchema').classList.toggle('hidden', tab !== 'schema');
    $('viewERD').classList.toggle('hidden', tab !== 'erd');
    $('viewSQL').classList.toggle('hidden', tab !== 'sql');
    if (tab === 'schema') renderSchemaView();
    if (tab === 'erd') renderERD();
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
    $('currentTableName').textContent = model.tableName;

    renderSidebar();
    renderColumnsDropdown();
    renderSchemaView();
    updateBulkDeleteUI();

    if (state.activeTab === 'sql' || state.activeTab === 'erd') switchTab('data');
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
    try {
      const qs = buildRecordsQueryString();
      const resp = await api(`/models/${encodeURIComponent(state.currentTable)}/records?${qs}`);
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
    const readOnly = state.info && state.info.readOnly;
    const hasPK = !!model.primaryKey;

    const tr = document.createElement('tr');
    if (!readOnly && hasPK) {
      const thCb = document.createElement('th');
      thCb.className = 'col-checkbox';
      thCb.innerHTML = `<input type="checkbox" id="selectAllRows" />`;
      tr.appendChild(thCb);
    }

    cols.forEach((col) => {
      const th = document.createElement('th');
      th.className = 'sortable';
      const arrow = state.sortBy === col.name ? (state.sortDir === 'asc' ? ' ↑' : ' ↓') : '';
      th.innerHTML = `
        <div class="th-inner">
          ${col.primaryKey ? '<span class="pk-tag">PK</span>' : ''}
          ${col.foreignKey ? `<span class="fk-tag" title="FK → ${escapeHtml(col.foreignKey)}">FK</span>` : ''}
          <span>${escapeHtml(col.name)}${arrow}</span>
          <span class="col-type-tag">${escapeHtml(col.dataType)}</span>
        </div>
      `;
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
        tdCb.className = 'col-checkbox';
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
        const canEdit = !readOnly && hasPK && !col.primaryKey;
        if (canEdit) td.classList.add('editable-cell');

        renderCellContent(td, rec, col, canEdit);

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

    if (col.dataType === 'bool' && val !== null && val !== undefined) {
      const truthy = val === true || val === 1 || val === 'true' || val === '1';
      const sw = document.createElement('span');
      sw.className = `bool-switch ${truthy ? 'on' : ''}`;
      sw.title = canEdit ? 'Click to toggle' : '';
      sw.innerHTML = `<span class="bool-track"><span class="bool-thumb"></span></span><span>${truthy ? 'true' : 'false'}</span>`;
      if (canEdit) {
        sw.addEventListener('click', (e) => {
          e.stopPropagation();
          saveCellUpdate(rec, col, !truthy, () => renderCellContent(td, rec, col, canEdit));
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
    td.textContent = str;
    td.title = canEdit ? `${str}\n(Double-click to edit)` : str;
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
    $('btnBulkDelete').classList.toggle('hidden', count === 0);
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
    window.open(`${cfg.apiBase}/models/${encodeURIComponent(state.currentTable)}/export?format=${format}&${qs}`, '_blank');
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
        nullCb.addEventListener('change', () => { inputEl.disabled = nullCb.checked; });
      }

      form.appendChild(field);
    });

    $('drawerBackdrop').classList.remove('hidden');
    $('recordDrawer').classList.remove('hidden');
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

  // ER Diagram
  function setERDZoom(z) {
    state.erdZoom = Math.min(1.5, Math.max(0.5, Math.round(z * 10) / 10));
    $('erdCanvas').style.transform = `scale(${state.erdZoom})`;
    $('erdZoomLabel').textContent = `${Math.round(state.erdZoom * 100)}%`;
  }

  function renderERD() {
    const nodesEl = $('erdNodes');
    nodesEl.innerHTML = '';
    setERDZoom(state.erdZoom);

    const colsPerRow = 3;
    state.models.forEach((m, idx) => {
      if (!state.erdPositions[m.tableName]) {
        state.erdPositions[m.tableName] = { x: 40 + (idx % colsPerRow) * 310, y: 40 + Math.floor(idx / colsPerRow) * 300 };
      }
      const pos = state.erdPositions[m.tableName];

      const node = document.createElement('div');
      node.className = 'erd-node';
      node.dataset.table = m.tableName;
      node.style.left = pos.x + 'px';
      node.style.top = pos.y + 'px';

      const colsHtml = m.columns.slice(0, 12).map((c) => `
        <div class="erd-col-row">
          <span class="erd-col-left">
            ${c.primaryKey ? '<span class="pk-tag">PK</span>' : ''}
            ${c.foreignKey ? '<span class="fk-tag">FK</span>' : ''}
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
          pos.x = Math.max(10, origX + (ev.clientX - startX) / state.erdZoom);
          pos.y = Math.max(10, origY + (ev.clientY - startY) / state.erdZoom);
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

      nodesEl.appendChild(node);
    });

    requestAnimationFrame(drawERDLines);
  }

  function drawERDLines() {
    const svg = $('erdLines');
    svg.innerHTML = '';
    const nodeMap = {};
    $('erdNodes').querySelectorAll('.erd-node').forEach((el) => {
      nodeMap[el.dataset.table] = {
        x: parseFloat(el.style.left), y: parseFloat(el.style.top),
        w: el.offsetWidth, h: el.offsetHeight,
      };
    });

    const drawn = new Set();
    state.models.forEach((m) => {
      m.columns.forEach((c) => {
        if (!c.foreignKey) return;
        const [targetTbl] = c.foreignKey.split('.');
        const a = nodeMap[m.tableName], b = nodeMap[targetTbl];
        if (!a || !b) return;
        const key = `${m.tableName}.${c.name}->${targetTbl}`;
        if (drawn.has(key)) return;
        drawn.add(key);

        const x1 = a.x + a.w / 2, y1 = a.y + a.h / 2;
        const x2 = b.x + b.w / 2, y2 = b.y + b.h / 2;
        const cx = (x1 + x2) / 2;
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`);
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke', '#a78bfa');
        path.setAttribute('stroke-width', '1.8');
        path.setAttribute('stroke-dasharray', '5 4');
        svg.appendChild(path);
      });
    });
  }

  // SQL Console
  async function runSQL() {
    const sql = $('sqlInput').value.trim();
    if (!sql) return;
    $('sqlStatus').textContent = 'Running...';
    pushSQLHistory(sql);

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
      { label: 'View: Data Browser', hint: 'Tab', action: () => switchTab('data') },
      { label: 'View: Schema & Indexes', hint: 'Tab', action: () => switchTab('schema') },
      { label: 'View: ER Diagram', hint: 'Tab', action: () => switchTab('erd') },
      { label: 'View: SQL Console', hint: 'Tab', action: () => switchTab('sql') },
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
