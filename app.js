/**
 * Merciful Health CRM  ·  v3  ·  Frontend
 * ═══════════════════════════════════════════════════════════
 * Architecture:
 *  • Single-file vanilla JS, no build step required
 *  • Centralised state object — single source of truth
 *  • API module — consistent envelope parsing + error handling
 *  • Router — hash-free view switching with history entries
 *  • Chart manager — lazy init, proper destroy before re-render
 *  • Accessibility: focus trapping in modals, live regions for toasts,
 *    keyboard navigation, aria-busy on loading states
 *  • XSS: all dynamic content via textContent / createElement,
 *    never innerHTML with user data
 * ═══════════════════════════════════════════════════════════
 */

'use strict';

/* ── DOM shortcuts ─────────────────────────────────────── */
const $  = (sel, ctx = document) => ctx.querySelector(sel);
const $$ = (sel, ctx = document) => [...ctx.querySelectorAll(sel)];

/* ══════════════════════════════════════════════════════════
   STATE
══════════════════════════════════════════════════════════ */
const state = {
  view:          'dashboard',
  page:          1,
  statusFilter:  '',
  priorityFilter:'',
  searchTerm:    '',
  sortBy:        'created_at',
  sortDir:       'desc',
  tagFilter:     '',
  totalPatients: 0,
  overdueCount:  0,

  // modal state
  editId:    null,
  deleteId:  null,
  deleteName:'',
  detailId:  null,

  // charts
  statusChart: null,
  trendChart:  null,

  // tags being built in the add-patient form
  addFormTags: [],
  editFormTags: [],
};

/* ══════════════════════════════════════════════════════════
   API
══════════════════════════════════════════════════════════ */
const API = {
  async call(path, options = {}) {
    try {
      const res  = await fetch(path, {
        headers: { 'Content-Type': 'application/json' },
        ...options,
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        const msg = body?.error || `HTTP ${res.status}`;
        throw Object.assign(new Error(msg), { status: res.status, details: body?.details });
      }
      return body;
    } catch (e) {
      if (!(e instanceof Error)) throw e;
      // Surface to UI
      if (e.status !== 404) Toast.show(e.message, 'error');
      throw e;
    }
  },

  get:    (path)         => API.call(path),
  post:   (path, data)   => API.call(path, { method: 'POST',   body: JSON.stringify(data) }),
  patch:  (path, data)   => API.call(path, { method: 'PATCH',  body: JSON.stringify(data) }),
  delete: (path)         => API.call(path, { method: 'DELETE' }),
};

/* ══════════════════════════════════════════════════════════
   TOAST
══════════════════════════════════════════════════════════ */
const Toast = (() => {
  const area = $('#toast-area');
  const ICONS = { success: '✓', error: '✕', info: 'ℹ' };

  return {
    show(msg, type = 'info', duration = 3500) {
      const el = document.createElement('div');
      el.className = `toast ${type}`;
      el.setAttribute('role', 'status');

      const icon = document.createElement('span');
      icon.className = 'toast-icon';
      icon.textContent = ICONS[type] ?? ICONS.info;

      const text = document.createElement('span');
      text.className = 'toast-msg';
      text.textContent = msg;

      el.append(icon, text);
      area.appendChild(el);

      setTimeout(() => {
        el.style.opacity = '0';
        el.style.transform = 'translateX(20px)';
        el.style.transition = 'opacity .3s, transform .3s';
        setTimeout(() => el.remove(), 320);
      }, duration);
    },
  };
})();

/* ══════════════════════════════════════════════════════════
   MODAL MANAGER
══════════════════════════════════════════════════════════ */
const Modal = (() => {
  let _lastFocus = null;

  function open(id) {
    _lastFocus = document.activeElement;
    const overlay = $(`#${id}`);
    overlay.classList.add('open');
    document.body.style.overflow = 'hidden';
    // Focus first focusable element
    requestAnimationFrame(() => {
      const first = overlay.querySelector('input,select,textarea,button:not(.modal-close)');
      first?.focus();
    });
    _trapFocus(overlay);
  }

  function close(id) {
    $(`#${id}`)?.classList.remove('open');
    document.body.style.overflow = '';
    _lastFocus?.focus();
  }

  function _trapFocus(overlay) {
    const focusable = () => [
      ...overlay.querySelectorAll(
        'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'
      ),
    ];
    overlay._trapHandler = e => {
      if (e.key !== 'Tab') return;
      const els = focusable();
      if (!els.length) return;
      const first = els[0], last = els[els.length - 1];
      if (e.shiftKey ? document.activeElement === first : document.activeElement === last) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    overlay.addEventListener('keydown', overlay._trapHandler);
  }

  // Escape closes any open modal
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      $$('.modal-overlay.open').forEach(m => close(m.id));
    }
  });

  // Backdrop click closes
  $$('.modal-overlay').forEach(overlay => {
    overlay.addEventListener('click', e => {
      if (e.target === overlay) close(overlay.id);
    });
  });

  return { open, close };
})();

/* ══════════════════════════════════════════════════════════
   ROUTER  (view switcher)
══════════════════════════════════════════════════════════ */
const Router = {
  VIEW_TITLES: {
    dashboard:   'Dashboard',
    patients:    'Patient Registry',
    'add-patient':'New Patient',
  },

  navigate(view, opts = {}) {
    state.view = view;

    // Apply optional filter preset
    if (opts.statusFilter !== undefined) {
      state.statusFilter = opts.statusFilter;
      const sf = $('#status-filter');
      if (sf) sf.value = state.statusFilter;
    }
    state.page = 1;

    // Toggle visible view
    $$('.view').forEach(v => {
      const active = v.id === `view-${view}`;
      v.classList.toggle('active', active);
      v.setAttribute('aria-hidden', !active);
    });

    // Sidebar active state
    $$('.nav-item').forEach(btn => {
      const match =
        btn.dataset.view === view &&
        (!btn.dataset.status || btn.dataset.status === state.statusFilter);
      btn.classList.toggle('active', match);
      btn.setAttribute('aria-current', match ? 'page' : 'false');
    });

    // Breadcrumb
    const bc = $('#breadcrumb-current');
    if (bc) bc.textContent = this.VIEW_TITLES[view] ?? view;

    // Load data for view
    if (view === 'dashboard') Dash.load();
    if (view === 'patients')  Patients.load();

    // Mobile: close sidebar
    Sidebar.close();
  },
};

/* ══════════════════════════════════════════════════════════
   SIDEBAR
══════════════════════════════════════════════════════════ */
const Sidebar = {
  el:      $('#sidebar'),
  overlay: $('#mob-overlay'),

  open()  {
    this.el.classList.add('open');
    this.overlay.classList.add('show');
  },
  close() {
    this.el.classList.remove('open');
    this.overlay.classList.remove('show');
  },
  toggle(){ this.el.classList.contains('open') ? this.close() : this.open(); },
};

$('#menu-btn')?.addEventListener('click', () => Sidebar.toggle());
$('#mob-overlay')?.addEventListener('click', () => Sidebar.close());

/* ══════════════════════════════════════════════════════════
   UTILS
══════════════════════════════════════════════════════════ */
function fmtDate(str) {
  if (!str) return '—';
  try {
    const [y, m, d] = str.slice(0, 10).split('-');
    const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    return `${parseInt(d)} ${months[parseInt(m) - 1]} ${y}`;
  } catch { return str; }
}

function timeAgo(iso) {
  if (!iso) return '';
  const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60)    return 'just now';
  if (s < 3600)  return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function badgeClass(status) {
  return 'badge b-' + status.replace(/\s+/g, '').toLowerCase();
}

function priorityClass(p) {
  return 'priority ' + (p || 'medium').toLowerCase();
}

function isOverdue(patient) {
  return (
    patient.next_follow_up &&
    patient.status !== 'Closed' &&
    patient.next_follow_up < new Date().toISOString().slice(0, 10)
  );
}

/** Safely create a text node — never innerHTML with user data */
function txt(str) { return document.createTextNode(str ?? ''); }

/** Build a DOM element with optional props */
function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('data-')) e.dataset[k.slice(5)] = v;
    else e.setAttribute(k, v);
  }
  children.flat().forEach(c => e.append(typeof c === 'string' ? txt(c) : c));
  return e;
}

/* Animated number counter */
function animateNumber(element, target) {
  const start    = parseInt(element.textContent) || 0;
  const duration = 600;
  const startTs  = performance.now();
  function step(now) {
    const progress = Math.min((now - startTs) / duration, 1);
    const eased    = 1 - Math.pow(1 - progress, 3);
    element.textContent = Math.round(start + (target - start) * eased);
    if (progress < 1) requestAnimationFrame(step);
    else { element.textContent = target; element.classList.add('updated'); }
  }
  requestAnimationFrame(step);
}

/* ══════════════════════════════════════════════════════════
   TAGS INPUT  (reusable)
══════════════════════════════════════════════════════════ */
function TagsInput(wrapEl, stateArray) {
  const inputEl = wrapEl.querySelector('.tags-input-bare');

  function render() {
    // Remove old tag pills (keep input)
    wrapEl.querySelectorAll('.tag').forEach(t => t.remove());
    stateArray.forEach((tag, i) => {
      const pill = el('span', { class: 'tag' },
        tag,
        el('span', { class: 'tag-remove', 'aria-label': `Remove ${tag}` }, '×')
      );
      pill.querySelector('.tag-remove').addEventListener('click', () => {
        stateArray.splice(i, 1);
        render();
      });
      wrapEl.insertBefore(pill, inputEl);
    });
  }

  inputEl.addEventListener('keydown', e => {
    if ((e.key === 'Enter' || e.key === ',') && inputEl.value.trim()) {
      e.preventDefault();
      const t = inputEl.value.trim().replace(/,/g, '').slice(0, 40);
      if (t && !stateArray.includes(t)) {
        stateArray.push(t);
        render();
      }
      inputEl.value = '';
    }
    if (e.key === 'Backspace' && !inputEl.value && stateArray.length) {
      stateArray.pop();
      render();
    }
  });

  wrapEl.addEventListener('click', () => inputEl.focus());
  render();
  return { render };
}

/* ══════════════════════════════════════════════════════════
   DASHBOARD
══════════════════════════════════════════════════════════ */
const Dash = {
  async load() {
    const dashEl = $('#view-dashboard');
    dashEl?.setAttribute('aria-busy', 'true');

    try {
      const res  = await API.get('/api/dashboard');
      const data = res.data;
      this._renderKPIs(data.summary);
      this._renderActivity(data.recent_activity);
      this._renderStatusChart(data.summary);
      this._renderTrendChart(data.trend);
      this._renderAlert(data.summary);
    } finally {
      dashEl?.removeAttribute('aria-busy');
    }
  },

  _renderKPIs(s) {
    const fields = [
      ['m-total',    s.total_patients    ?? 0, 'All time'],
      ['m-new',      s.new_patients      ?? 0, 'Awaiting intake'],
      ['m-treat',    s.in_treatment      ?? 0, 'Active cases'],
      ['m-followup', s.follow_up_needed  ?? 0, 'Pending review'],
      ['m-closed',   s.closed_cases      ?? 0, 'Cases resolved'],
    ];
    fields.forEach(([id, val, sub]) => {
      const valEl = $(`#${id}`);
      const subEl = $(`#${id}-sub`);
      if (valEl) animateNumber(valEl, val);
      if (subEl) subEl.textContent = sub;
    });

    state.overdueCount  = s.overdue_followups ?? 0;
    state.totalPatients = s.total_patients    ?? 0;

    // Update sidebar follow-up badge
    const badge = $('#nav-followup-badge');
    if (badge) {
      badge.textContent = state.overdueCount;
      badge.classList.toggle('visible', state.overdueCount > 0);
    }
  },

  _renderAlert(s) {
    const bar   = $('#overdue-alert');
    const count = s.overdue_followups ?? 0;
    if (!bar) return;
    if (count > 0) {
      const span = bar.querySelector('#overdue-count');
      if (span) span.textContent = count;
      bar.classList.remove('hidden');
    } else {
      bar.classList.add('hidden');
    }

    const today = $('#today-alert');
    if (today) {
      if ((s.due_today ?? 0) > 0) {
        const span = today.querySelector('#today-count');
        if (span) span.textContent = s.due_today;
        today.classList.remove('hidden');
      } else {
        today.classList.add('hidden');
      }
    }
  },

  _renderActivity(items) {
    const container = $('#activity-feed');
    if (!container) return;
    container.innerHTML = '';

    if (!items?.length) {
      container.appendChild(
        el('div', { class: 'empty' },
          el('div', { class: 'empty-icon' }, '◎'),
          el('div', { class: 'empty-title' }, 'No activity yet'),
          el('p',   { class: 'empty-sub' },  'Patient updates will appear here')
        )
      );
      return;
    }

    items.forEach(item => {
      const actionType = (item.action || '').toLowerCase();
      const icon = { create: '＋', update: '↻', delete: '−' }[actionType] ?? '·';

      const entry = el('div', { class: 'feed-item' },
        el('div', { class: `feed-dot ${actionType}` }, icon),
        el('div', {},
          el('div', { class: 'feed-desc' }, item.description),
          el('div', { class: 'feed-time' }, timeAgo(item.created_at))
        )
      );
      container.appendChild(entry);
    });
  },

  _renderStatusChart(s) {
    const canvas = $('#statusChart');
    if (!canvas) return;

    if (state.statusChart) {
      state.statusChart.destroy();
      state.statusChart = null;
    }

    const data = [
      s.new_patients     ?? 0,
      s.in_treatment     ?? 0,
      s.follow_up_needed ?? 0,
      s.closed_cases     ?? 0,
    ];

    // Don't render empty chart
    if (data.every(d => d === 0)) {
      canvas.parentElement.innerHTML =
        '<div class="empty" style="height:240px;display:flex;flex-direction:column;align-items:center;justify-content:center"><div class="empty-icon">◎</div><p class="empty-sub">No patient data yet</p></div>';
      return;
    }

    state.statusChart = new Chart(canvas, {
      type: 'doughnut',
      data: {
        labels:   ['New', 'In Treatment', 'Follow-up Needed', 'Closed'],
        datasets: [{
          data,
          backgroundColor: ['#1d6fa4', '#7b4f00', '#8a3000', '#2d6a4f'],
          borderColor:     '#faf9f6',
          borderWidth:     3,
          hoverOffset:     10,
        }],
      },
      options: {
        responsive:        true,
        maintainAspectRatio: false,
        cutout:            '68%',
        animation:         { duration: 700, easing: 'easeOutQuart' },
        plugins: {
          legend: {
            position: 'bottom',
            labels: {
              color:        '#4a4a46',
              padding:      16,
              usePointStyle: true,
              pointStyleWidth: 8,
              font:         { family: 'Syne', size: 11, weight: '600' },
            },
          },
          tooltip: {
            backgroundColor: '#1a1a18',
            titleColor:      '#faf9f6',
            bodyColor:       '#8a8a84',
            borderColor:     '#333',
            borderWidth:     1,
            padding:         10,
            callbacks: {
              label: ctx => ` ${ctx.parsed} patients`,
            },
          },
        },
      },
    });
  },

  _renderTrendChart(trend) {
    const canvas = $('#trendChart');
    if (!canvas) return;

    if (state.trendChart) {
      state.trendChart.destroy();
      state.trendChart = null;
    }

    // Fill in missing days with 0
    const today    = new Date();
    const dayMap   = Object.fromEntries((trend || []).map(r => [r.day, r.count]));
    const labels   = [], values = [];
    for (let i = 29; i >= 0; i--) {
      const d   = new Date(today);
      d.setDate(d.getDate() - i);
      const key = d.toISOString().slice(0, 10);
      labels.push(key.slice(5));   // MM-DD
      values.push(dayMap[key] ?? 0);
    }

    state.trendChart = new Chart(canvas, {
      type: 'bar',
      data: {
        labels,
        datasets: [{
          label:           'New patients',
          data:            values,
          backgroundColor: 'rgba(45,106,79,.25)',
          borderColor:     'rgba(45,106,79,.7)',
          borderWidth:     1.5,
          borderRadius:    3,
          hoverBackgroundColor: 'rgba(45,106,79,.5)',
        }],
      },
      options: {
        responsive:          true,
        maintainAspectRatio: false,
        animation:           { duration: 600 },
        scales: {
          x: {
            ticks: {
              color:    '#8a8a84',
              maxRotation: 0,
              font:     { family: 'Syne', size: 10 },
              maxTicksLimit: 10,
            },
            grid: { display: false },
            border: { color: '#e2ddd6' },
          },
          y: {
            beginAtZero: true,
            ticks: {
              color:     '#8a8a84',
              font:      { family: 'Syne', size: 10 },
              precision: 0,
            },
            grid:   { color: 'rgba(0,0,0,.06)' },
            border: { display: false },
          },
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: '#1a1a18',
            titleColor:      '#faf9f6',
            bodyColor:       '#8a8a84',
            padding:         10,
            callbacks: {
              title: ctx => ctx[0].label,
              label: ctx => ` ${ctx.parsed.y} patient${ctx.parsed.y !== 1 ? 's' : ''} registered`,
            },
          },
        },
      },
    });
  },
};

/* ══════════════════════════════════════════════════════════
   PATIENTS LIST
══════════════════════════════════════════════════════════ */
const Patients = {
  _debounceTimer: null,

  async load() {
    const tbody  = $('#patient-tbody');
    const params = new URLSearchParams({
      page:     state.page,
      status:   state.statusFilter,
      priority: state.priorityFilter,
      search:   state.searchTerm,
      sort:     state.sortBy,
      dir:      state.sortDir,
      tag:      state.tagFilter,
    });

    if (tbody) {
      tbody.innerHTML = '';
      const loadRow = document.createElement('tr');
      const loadCell = document.createElement('td');
      loadCell.colSpan = 7;
      loadCell.style.textAlign = 'center';
      loadCell.style.padding = '40px';
      loadCell.appendChild(el('div', { class: 'spinner' }));
      loadRow.appendChild(loadCell);
      tbody.appendChild(loadRow);
    }

    try {
      const res      = await API.get(`/api/patients?${params}`);
      const patients = res.data;
      const meta     = res.meta;

      this._renderTable(patients);
      this._renderPagination(meta);
      this._renderCount(meta);
    } catch {
      if (tbody) {
        tbody.innerHTML = '';
        const errRow = document.createElement('tr');
        const errCell = document.createElement('td');
        errCell.colSpan = 7;
        errCell.appendChild(
          el('div', { class: 'empty' },
            el('div', { class: 'empty-icon' }, '⚠'),
            el('div', { class: 'empty-title' }, 'Failed to load patients'),
            el('p',   { class: 'empty-sub' },  'Check your connection and try again')
          )
        );
        errRow.appendChild(errCell);
        tbody.appendChild(errRow);
      }
    }
  },

  _renderTable(patients) {
    const tbody = $('#patient-tbody');
    if (!tbody) return;
    tbody.innerHTML = '';

    if (!patients.length) {
      const emptyRow = document.createElement('tr');
      const emptyCell = document.createElement('td');
      emptyCell.colSpan = 7;
      emptyCell.appendChild(
        el('div', { class: 'empty' },
          el('div', { class: 'empty-icon' }, '◎'),
          el('div', { class: 'empty-title' }, 'No patients found'),
          el('p',   { class: 'empty-sub' },
            state.searchTerm || state.statusFilter
              ? 'Try adjusting your search or filters'
              : 'Add your first patient to get started'
          )
        )
      );
      emptyRow.appendChild(emptyCell);
      tbody.appendChild(emptyRow);
      return;
    }

    const today = new Date().toISOString().slice(0, 10);

    patients.forEach(p => {
      const overdue = isOverdue(p);

      // Name cell
      const nameCell = el('td', { class: 'td-name' }, p.full_name);

      // Phone cell
      const phoneCell = el('td', {}, p.phone);

      // Status cell
      const statusCell = el('td', {});
      const badge = el('span', { class: badgeClass(p.status) }, p.status);
      statusCell.appendChild(badge);

      // Priority
      const prioCell = el('td', {});
      const prioSpan = el('span', { class: priorityClass(p.priority) }, p.priority || 'Medium');
      prioCell.appendChild(prioSpan);

      // Follow-up
      const fuCell = el('td', {});
      if (p.next_follow_up) {
        const fuBadge = el('span',
          { class: overdue ? 'badge b-overdue' : '' },
          fmtDate(p.next_follow_up) + (overdue ? ' ⚠' : '')
        );
        fuCell.appendChild(fuBadge);
      } else {
        fuCell.appendChild(el('span', { style: 'color:var(--ink-3)' }, '—'));
      }

      // Tags
      const tagsCell = el('td', { class: 'td-tags' });
      const tagList  = el('div', { class: 'tag-list' });
      (p.tags || []).slice(0, 3).forEach(t => tagList.appendChild(el('span', { class: 'tag' }, t)));
      if ((p.tags || []).length > 3) tagList.appendChild(el('span', { class: 'tag' }, `+${p.tags.length - 3}`));
      tagsCell.appendChild(tagList);

      // Actions
      const actionsCell = el('td', {});
      const actionDiv   = el('div', { class: 'row-actions' });

      const viewBtn = el('button', { class: 'btn btn-ghost btn-sm', title: 'View details' }, '↗ View');
      viewBtn.addEventListener('click', () => Detail.open(p.id));

      const editBtn = el('button', { class: 'btn btn-secondary btn-sm', title: 'Edit patient' }, '✎ Edit');
      editBtn.addEventListener('click', () => EditModal.open(p.id));

      const delBtn = el('button', { class: 'btn btn-danger btn-sm', title: 'Delete patient' }, '✕');
      delBtn.addEventListener('click', () => DeleteModal.open(p.id, p.full_name));

      actionDiv.append(viewBtn, editBtn, delBtn);
      actionsCell.appendChild(actionDiv);

      const row = document.createElement('tr');
      row.append(nameCell, phoneCell, statusCell, prioCell, fuCell, tagsCell, actionsCell);
      tbody.appendChild(row);
    });
  },

  _renderPagination(meta) {
    const bar  = $('#pagination-bar');
    if (!bar) return;

    const info  = $('#pagination-info');
    const btns  = $('#page-btns');
    if (!info || !btns) return;

    const { total, page, pages } = meta;
    info.textContent = total ? `${total} patient${total !== 1 ? 's' : ''}` : '';

    btns.innerHTML = '';
    if (pages <= 1) return;

    const prev = el('button', { class: 'page-btn' }, '‹');
    if (page <= 1) prev.disabled = true;
    prev.addEventListener('click', () => { state.page--; Patients.load(); });
    btns.appendChild(prev);

    for (let i = 1; i <= pages; i++) {
      if (pages > 7 && Math.abs(i - page) > 2 && i !== 1 && i !== pages) {
        if (i === 2 || i === pages - 1) {
          const dots = el('button', { class: 'page-btn' }, '…');
          dots.disabled = true;
          btns.appendChild(dots);
        }
        continue;
      }
      const btn = el('button', { class: `page-btn${i === page ? ' active' : ''}` }, String(i));
      if (i === page) btn.setAttribute('aria-current', 'page');
      btn.addEventListener('click', () => { state.page = i; Patients.load(); });
      btns.appendChild(btn);
    }

    const next = el('button', { class: 'page-btn' }, '›');
    if (page >= pages) next.disabled = true;
    next.addEventListener('click', () => { state.page++; Patients.load(); });
    btns.appendChild(next);
  },

  _renderCount(meta) {
    const el = $('#patient-count');
    if (el) el.textContent = `${meta.total ?? 0} patient${meta.total !== 1 ? 's' : ''}`;
  },

  _handleSort(col) {
    if (state.sortBy === col) {
      state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
    } else {
      state.sortBy  = col;
      state.sortDir = 'asc';
    }
    state.page = 1;
    this._updateSortUI();
    this.load();
  },

  _updateSortUI() {
    $$('th.sortable').forEach(th => {
      const col   = th.dataset.sort;
      const arrow = th.querySelector('.sort-arrow');
      th.classList.toggle('sorted', col === state.sortBy);
      if (arrow) arrow.textContent = col === state.sortBy
        ? (state.sortDir === 'asc' ? '↑' : '↓')
        : '↕';
    });
  },
};

/* ══════════════════════════════════════════════════════════
   ADD PATIENT FORM
══════════════════════════════════════════════════════════ */
const AddForm = {
  form:    null,
  tagsWrap:null,

  init() {
    this.form     = $('#add-patient-form');
    this.tagsWrap = $('#add-tags-wrap');
    if (!this.form) return;

    // Tags input
    if (this.tagsWrap) {
      TagsInput(this.tagsWrap, state.addFormTags);
    }

    // Character counter for notes
    const notes   = $('#add-notes');
    const counter = $('#add-notes-counter');
    notes?.addEventListener('input', () => {
      if (counter) counter.textContent = notes.value.length;
    });

    // Form submit
    this.form.addEventListener('submit', async e => {
      e.preventDefault();
      await this._submit();
    });
  },

  async _submit() {
    const btn      = $('#add-submit-btn');
    const original = btn?.textContent ?? 'Save Patient';

    // Client-side validation
    const errors = this._validate();
    this._showErrors(errors);
    if (errors.length) return;

    if (btn) { btn.textContent = 'Saving…'; btn.disabled = true; }

    const payload = Object.fromEntries(new FormData(this.form).entries());
    // Remove empty optional fields
    Object.keys(payload).forEach(k => { if (!payload[k]) delete payload[k]; });
    payload.tags = [...state.addFormTags];

    try {
      await API.post('/api/patients', payload);
      this.form.reset();
      state.addFormTags.length = 0;
      if (this.tagsWrap) TagsInput(this.tagsWrap, state.addFormTags);
      const counter = $('#add-notes-counter');
      if (counter) counter.textContent = '0';
      Toast.show('Patient registered successfully', 'success');
      Router.navigate('patients');
    } finally {
      if (btn) { btn.textContent = original; btn.disabled = false; }
    }
  },

  _validate() {
    const errors = [];
    const name  = $('#add-name')?.value.trim();
    const phone = $('#add-phone')?.value.trim();
    const status= $('#add-status')?.value;
    if (!name)   errors.push({ field: 'add-name',   msg: 'Full name is required' });
    if (!phone)  errors.push({ field: 'add-phone',  msg: 'Phone number is required' });
    if (!status) errors.push({ field: 'add-status', msg: 'Status is required' });
    return errors;
  },

  _showErrors(errors) {
    // Clear previous
    $$('.form-error').forEach(e => e.remove());
    errors.forEach(({ field, msg }) => {
      const input = $(`#${field}`);
      if (!input) return;
      const errEl = el('span', { class: 'form-error', role: 'alert' }, msg);
      input.parentElement.appendChild(errEl);
      input.setAttribute('aria-invalid', 'true');
    });
    if (errors.length) $(`#${errors[0].field}`)?.focus();
  },
};

/* ══════════════════════════════════════════════════════════
   EDIT MODAL
══════════════════════════════════════════════════════════ */
const EditModal = {
  tagsWrap: null,

  async open(id) {
    state.editId = id;
    const res = await API.get(`/api/patients/${id}`).catch(() => null);
    if (!res) return;
    const p = res.data;

    $('#edit-modal-name').textContent = p.full_name;
    $('#edit-phone').value    = p.phone        || '';
    $('#edit-status').value   = p.status       || 'New';
    $('#edit-priority').value = p.priority     || 'Medium';
    $('#edit-followup').value = p.next_follow_up || '';
    $('#edit-dob').value      = p.date_of_birth || '';
    $('#edit-email').value    = p.email         || '';
    $('#edit-notes').value    = p.notes         || '';

    // Tags
    state.editFormTags = [...(p.tags || [])];
    this.tagsWrap = $('#edit-tags-wrap');
    if (this.tagsWrap) TagsInput(this.tagsWrap, state.editFormTags);

    Modal.open('edit-modal');
  },

  async submit() {
    const btn = $('#edit-submit-btn');
    const orig = btn?.textContent ?? 'Save Changes';
    if (btn) { btn.textContent = 'Saving…'; btn.disabled = true; }

    const payload = {
      phone:          $('#edit-phone')?.value.trim(),
      status:         $('#edit-status')?.value,
      priority:       $('#edit-priority')?.value,
      next_follow_up: $('#edit-followup')?.value,
      date_of_birth:  $('#edit-dob')?.value,
      email:          $('#edit-email')?.value.trim(),
      notes:          $('#edit-notes')?.value.trim(),
      tags:           [...state.editFormTags],
    };
    // Remove empty strings for optional fields (except tags)
    ['next_follow_up','date_of_birth','email'].forEach(k => {
      if (!payload[k]) delete payload[k];
    });

    try {
      await API.patch(`/api/patients/${state.editId}`, payload);
      Modal.close('edit-modal');
      Toast.show('Patient updated successfully', 'success');
      if (state.view === 'patients')  Patients.load();
      if (state.view === 'dashboard') Dash.load();
    } finally {
      if (btn) { btn.textContent = orig; btn.disabled = false; }
    }
  },
};

/* ══════════════════════════════════════════════════════════
   DELETE MODAL
══════════════════════════════════════════════════════════ */
const DeleteModal = {
  open(id, name) {
    state.deleteId   = id;
    state.deleteName = name;
    const nameEl = $('#delete-patient-name');
    if (nameEl) nameEl.textContent = name;
    Modal.open('delete-modal');
  },

  async confirm() {
    if (!state.deleteId) return;
    const btn = $('#delete-confirm-btn');
    const orig = btn?.textContent ?? 'Delete Patient';
    if (btn) { btn.textContent = 'Deleting…'; btn.disabled = true; }

    try {
      await API.delete(`/api/patients/${state.deleteId}`);
      Modal.close('delete-modal');
      Toast.show(`${state.deleteName} removed from registry`, 'info');
      state.deleteId = null;
      Patients.load();
      Dash.load();
    } finally {
      if (btn) { btn.textContent = orig; btn.disabled = false; }
    }
  },
};

/* ══════════════════════════════════════════════════════════
   PATIENT DETAIL PANEL
══════════════════════════════════════════════════════════ */
const Detail = {
  async open(id) {
    state.detailId = id;
    Modal.open('detail-modal');

    const body = $('#detail-body');
    if (body) {
      body.innerHTML = '';
      body.appendChild(el('div', { style: 'text-align:center;padding:32px' },
        el('div', { class: 'spinner' })
      ));
    }

    const [pRes, hRes] = await Promise.all([
      API.get(`/api/patients/${id}`).catch(() => null),
      API.get(`/api/patients/${id}/history`).catch(() => null),
    ]);

    if (!pRes || !body) return;
    const p = pRes.data;
    const history = hRes?.data ?? [];

    // Update modal title
    const title = $('#detail-modal-title');
    if (title) title.textContent = p.full_name;

    // Add "Edit" shortcut button
    const editShortcut = $('#detail-edit-btn');
    if (editShortcut) {
      editShortcut.onclick = () => {
        Modal.close('detail-modal');
        EditModal.open(id);
      };
    }

    body.innerHTML = '';

    // ── Patient info section ──
    const infoSection = el('div', { class: 'detail-section' },
      el('div', { class: 'detail-section-title' }, 'Patient Information')
    );
    const grid = el('div', { class: 'detail-grid' });

    const fields = [
      ['Status',       el('span', { class: badgeClass(p.status) }, p.status)],
      ['Priority',     el('span', { class: priorityClass(p.priority) }, p.priority || 'Medium')],
      ['Phone',        p.phone || '—'],
      ['Email',        p.email || '—'],
      ['Date of Birth',p.date_of_birth ? fmtDate(p.date_of_birth) : '—'],
      ['Next Follow-up', p.next_follow_up
        ? (isOverdue(p) ? `${fmtDate(p.next_follow_up)} ⚠ Overdue` : fmtDate(p.next_follow_up))
        : '—'],
      ['Registered',   fmtDate(p.created_at)],
      ['Last Updated', fmtDate(p.updated_at)],
    ];

    fields.forEach(([label, value]) => {
      const item = el('div', { class: 'detail-item' },
        el('div', { class: 'detail-item-label' }, label)
      );
      const valEl = el('div', { class: 'detail-item-value' });
      if (typeof value === 'string') valEl.textContent = value;
      else valEl.appendChild(value);
      item.appendChild(valEl);
      grid.appendChild(item);
    });

    infoSection.appendChild(grid);
    body.appendChild(infoSection);

    // Tags
    if ((p.tags || []).length) {
      const tagSec = el('div', { class: 'detail-section' },
        el('div', { class: 'detail-section-title' }, 'Tags')
      );
      const tagList = el('div', { class: 'tag-list' });
      p.tags.forEach(t => tagList.appendChild(el('span', { class: 'tag' }, t)));
      tagSec.appendChild(tagList);
      body.appendChild(tagSec);
    }

    // Notes
    if (p.notes) {
      const notesSec = el('div', { class: 'detail-section' },
        el('div', { class: 'detail-section-title' }, 'Clinical Notes'),
        el('p', { style: 'font-family:var(--font-body);font-size:.875rem;color:var(--ink-2);line-height:1.7;white-space:pre-wrap' },
          p.notes
        )
      );
      body.appendChild(notesSec);
    }

    // History
    const histSec = el('div', { class: 'detail-section' },
      el('div', { class: 'detail-section-title' }, `Activity History (${history.length})`)
    );

    if (!history.length) {
      histSec.appendChild(el('p', { style: 'color:var(--ink-3);font-size:.84rem' }, 'No history recorded'));
    } else {
      history.forEach(h => {
        const actionType = (h.action || '').toLowerCase();
        const entry = el('div', { class: 'history-entry' },
          el('span', { class: `history-action ha-${actionType}` }, h.action),
          el('div', {},
            el('div', { class: 'history-desc' }, h.description),
            el('div', { class: 'history-time' }, fmtDate(h.created_at) + ' · ' + timeAgo(h.created_at))
          )
        );
        histSec.appendChild(entry);
      });
    }

    body.appendChild(histSec);
  },
};

/* ══════════════════════════════════════════════════════════
   GLOBAL EVENT WIRING
══════════════════════════════════════════════════════════ */

// ── Navigation ────────────────────────────────────────────
document.addEventListener('click', e => {
  const navBtn = e.target.closest('[data-view]');
  if (!navBtn || navBtn.closest('.modal-overlay')) return;
  Router.navigate(navBtn.dataset.view, {
    statusFilter: navBtn.dataset.status ?? undefined,
  });
});

// ── Sort headers ──────────────────────────────────────────
document.addEventListener('click', e => {
  const th = e.target.closest('th.sortable');
  if (!th) return;
  Patients._handleSort(th.dataset.sort);
});

// ── Search & filters ──────────────────────────────────────
$('#search-input')?.addEventListener('input', e => {
  clearTimeout(Patients._debounceTimer);
  Patients._debounceTimer = setTimeout(() => {
    state.searchTerm = e.target.value.trim();
    state.page = 1;
    Patients.load();
  }, 280);
});

$('#status-filter')?.addEventListener('change', e => {
  state.statusFilter = e.target.value;
  state.page = 1;
  Patients.load();
});

$('#priority-filter')?.addEventListener('change', e => {
  state.priorityFilter = e.target.value;
  state.page = 1;
  Patients.load();
});

// ── Edit modal ────────────────────────────────────────────
$('#edit-form')?.addEventListener('submit', e => {
  e.preventDefault();
  EditModal.submit();
});
$('#edit-modal-close')?.addEventListener('click', () => Modal.close('edit-modal'));
$('#edit-cancel-btn')?.addEventListener('click',  () => Modal.close('edit-modal'));

// ── Delete modal ──────────────────────────────────────────
$('#delete-confirm-btn')?.addEventListener('click', () => DeleteModal.confirm());
$('#delete-modal-close')?.addEventListener('click', () => Modal.close('delete-modal'));
$('#delete-cancel-btn')?.addEventListener('click',  () => Modal.close('delete-modal'));

// ── Detail modal ──────────────────────────────────────────
$('#detail-modal-close')?.addEventListener('click', () => Modal.close('detail-modal'));

// ── Refresh ───────────────────────────────────────────────
$('#refresh-btn')?.addEventListener('click', () => {
  if (state.view === 'dashboard') Dash.load();
  if (state.view === 'patients')  Patients.load();
  Toast.show('Data refreshed', 'info');
});

// ── Clear filters ─────────────────────────────────────────
$('#clear-filters-btn')?.addEventListener('click', () => {
  state.statusFilter   = '';
  state.priorityFilter = '';
  state.searchTerm     = '';
  state.tagFilter      = '';
  state.page           = 1;
  const si = $('#search-input');     if (si) si.value = '';
  const sf = $('#status-filter');    if (sf) sf.value = '';
  const pf = $('#priority-filter');  if (pf) pf.value = '';
  Patients.load();
});

/* ══════════════════════════════════════════════════════════
   BOOT
══════════════════════════════════════════════════════════ */
document.addEventListener('DOMContentLoaded', () => {
  AddForm.init();
  Patients._updateSortUI();

  // Set initial aria-hidden on inactive views
  $$('.view').forEach(v => {
    if (!v.classList.contains('active')) v.setAttribute('aria-hidden', 'true');
  });

  // Load dashboard
  Dash.load();
});
