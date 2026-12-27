const PLATFORM_LABELS = {
  facebook: 'FB',
  instagram: 'IG',
  linkedin: 'LinkedIn',
  whatsapp: 'WA',
};

const REFRESH_INTERVAL_MS = 15_000;

const headerDot = document.getElementById('header-dot');
const headerState = document.getElementById('header-state');
const statWa = document.getElementById('stat-wa');
const statTotal = document.getElementById('stat-total');
const statSucceeded = document.getElementById('stat-succeeded');
const statFailed = document.getElementById('stat-failed');
const statScheduled = document.getElementById('stat-scheduled');
const timezoneLabel = document.getElementById('timezone-label');
const lastUpdated = document.getElementById('last-updated');
const offlineBanner = document.getElementById('offline-banner');
const tokenHealthBanner = document.getElementById('token-health-banner');
const alertBanner = document.getElementById('alert-banner');
const schedulesList = document.getElementById('schedules-list');
const postsList = document.getElementById('posts-list');
const filterChips = document.getElementById('filter-chips');
const refreshBtn = document.getElementById('refresh-btn');
const resetBtn = document.getElementById('reset-btn');
const exportCsvBtn = document.getElementById('export-csv-btn');
const viewListBtn = document.getElementById('view-list-btn');
const viewCalendarBtn = document.getElementById('view-calendar-btn');
const listView = document.getElementById('list-view');
const calendarView = document.getElementById('calendar-view');
const calWeekBtn = document.getElementById('cal-week-btn');
const calMonthBtn = document.getElementById('cal-month-btn');
const calPrevBtn = document.getElementById('cal-prev-btn');
const calNextBtn = document.getElementById('cal-next-btn');
const calRangeLabel = document.getElementById('cal-range-label');
const calendarGrid = document.getElementById('calendar-grid');
const calendarDetail = document.getElementById('calendar-detail');

const COLOMBO_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

let activeFilter = 'all';
let activeView = 'list';
let calMode = 'week';
let calAnchorMs = Date.now();
let cachedPosts = [];

function isSafeHttpsUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed.startsWith('https://')) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function createSafeExternalLink(url, text = 'View') {
  if (!isSafeHttpsUrl(url)) return null;
  const a = document.createElement('a');
  a.className = 'ext-link';
  a.href = url.trim();
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = text;
  return a;
}

function colomboDateKey(isoOrMs) {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : new Date(isoOrMs).getTime();
  if (!Number.isFinite(ms)) return '';
  const c = new Date(ms + COLOMBO_OFFSET_MS);
  const y = c.getUTCFullYear();
  const m = String(c.getUTCMonth() + 1).padStart(2, '0');
  const d = String(c.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatColomboTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleString(undefined, {
    timeZone: 'Asia/Colombo',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function setConnectionIndicator(state) {
  const safe =
    state === 'connected' || state === 'connecting' ? state : 'disconnected';
  if (headerDot) {
    headerDot.className = `live-pill ${safe}`;
  }
  if (headerState) {
    headerState.textContent =
      safe === 'connected' ? 'Connected' : safe === 'connecting' ? 'Connecting' : 'Offline';
  }
}

function setOffline(isOffline) {
  offlineBanner.classList.toggle('hidden', !isOffline);
  if (isOffline) {
    setConnectionIndicator('disconnected');
  }
}

function showAlert(message, kind = 'ok') {
  alertBanner.textContent = message;
  alertBanner.className = `notice ${kind}`;
}

function clearAlert() {
  alertBanner.textContent = '';
  alertBanner.className = 'notice hidden';
}

function formatDateTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatStatusLabel(status) {
  return String(status || 'pending').replace(/_/g, ' ');
}

function createStatusTag(status) {
  const el = document.createElement('span');
  const safe = String(status || 'pending');
  el.className = `status-tag ${safe}`;
  el.textContent = formatStatusLabel(safe);
  return el;
}

function matchesFilter(post, filter) {
  const s = String(post?.status || '').toLowerCase();
  if (filter === 'all') return true;
  if (filter === 'completed') return s === 'completed' || s === 'ok';
  if (filter === 'attention') return s === 'partial' || s === 'failed' || s === 'missed';
  if (filter === 'scheduled') {
    return s === 'scheduled' || s === 'awaiting_confirmation' || s === 'publishing';
  }
  if (filter === 'closed') return s === 'cancelled' || s === 'deleted';
  return true;
}

function renderTokenHealthBanner(health) {
  if (!tokenHealthBanner || !health) return;
  const status = health.overallStatus || 'unknown';
  if (status === 'unknown') {
    tokenHealthBanner.className = 'notice hidden';
    tokenHealthBanner.textContent = '';
    return;
  }

  const parts = [];
  if (health.meta?.configured) {
    const metaDesc = health.meta.error
      ? health.meta.error
      : health.meta.neverExpires
        ? 'never expires'
        : health.meta.daysRemaining !== null
          ? `${health.meta.daysRemaining}d left`
          : health.meta.status;
    parts.push(`Meta ${metaDesc}`);
    if (health.meta.igDeleteSupported === false) {
      parts.push('IG delete scope missing');
    }
  }
  if (health.linkedin?.configured) {
    const liDesc = health.linkedin.error
      ? health.linkedin.error
      : `${health.linkedin.daysRemaining}d left (exp ${health.linkedin.expiresAt})`;
    parts.push(`LinkedIn ${liDesc}`);
  }

  const prefix =
    status === 'healthy'
      ? 'Tokens healthy'
      : status === 'warning'
        ? 'Token expiring soon'
        : 'Token action required';

  tokenHealthBanner.textContent = `${prefix}: ${parts.join(' · ')}`;
  tokenHealthBanner.className = `notice ${status}`;
}

async function cancelPostFromUi(postId, label, button) {
  if (!window.confirm(`Cancel ${label}? Nothing will be published.`)) return;
  button.disabled = true;
  clearAlert();
  try {
    const res = await fetch(`/api/posts/${encodeURIComponent(postId)}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showAlert(data.error || `Cancel failed (HTTP ${res.status}).`, 'error');
      return;
    }
    showAlert(`Cancelled ${label}.`, 'ok');
    await loadDashboard();
  } catch {
    setOffline(true);
    showAlert('Network error while cancelling post.', 'error');
  } finally {
    button.disabled = false;
  }
}

async function deletePostFromUi(postId, label, platforms, button) {
  const scopeText =
    Array.isArray(platforms) && platforms.length > 0
      ? platforms.join(', ')
      : 'all live platforms';
  if (!window.confirm(`Delete ${label} from ${scopeText}? This cannot be undone.`)) return;
  button.disabled = true;
  clearAlert();
  try {
    const body =
      Array.isArray(platforms) && platforms.length > 0 ? { platforms } : {};
    const res = await fetch(`/api/posts/${encodeURIComponent(postId)}/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showAlert(data.error || `Delete failed (HTTP ${res.status}).`, 'error');
      return;
    }
    showAlert(`Deleted ${label} from ${scopeText}.`, 'ok');
    await loadDashboard();
  } catch {
    setOffline(true);
    showAlert('Network error while deleting post.', 'error');
  } finally {
    button.disabled = false;
  }
}

async function retryPost(postId, label, platforms, button) {
  button.disabled = true;
  clearAlert();
  try {
    const body =
      Array.isArray(platforms) && platforms.length > 0 ? { platforms } : {};
    const res = await fetch(`/api/posts/${encodeURIComponent(postId)}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showAlert(data.error || `Retry failed (HTTP ${res.status}).`, 'error');
      return;
    }
    showAlert(`Retry completed for ${label}.`, 'ok');
    await loadDashboard();
  } catch {
    setOffline(true);
    showAlert('Network error while retrying post.', 'error');
  } finally {
    button.disabled = false;
  }
}

function renderSchedules(schedules) {
  schedulesList.replaceChildren();

  const pending = Array.isArray(schedules)
    ? schedules.filter((j) => j.status === 'scheduled' || j.status === 'running')
    : [];

  if (pending.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = 'No posts scheduled.';
    schedulesList.appendChild(empty);
    return;
  }

  for (const job of pending) {
    const row = document.createElement('article');
    row.className = 'row';

    const top = document.createElement('div');
    top.className = 'row-top';

    const meta = document.createElement('div');
    meta.className = 'row-meta';

    const code = document.createElement('span');
    code.className = 'code';
    code.textContent = String(job.id || '').slice(0, 8);

    const ts = document.createElement('span');
    ts.className = 'timestamp';
    ts.textContent = `Runs ${formatDateTime(job.runAt)}`;

    meta.appendChild(code);
    meta.appendChild(createStatusTag(job.status || 'scheduled'));
    meta.appendChild(ts);

    top.appendChild(meta);
    row.appendChild(top);

    const caption = document.createElement('p');
    caption.className = 'caption';
    caption.textContent = job.captionPreview || '(no caption)';
    row.appendChild(caption);

    schedulesList.appendChild(row);
  }
}

function renderPosts(posts) {
  postsList.replaceChildren();

  const filtered = Array.isArray(posts)
    ? posts.filter((p) => matchesFilter(p, activeFilter))
    : [];

  if (filtered.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent =
      Array.isArray(posts) && posts.length > 0
        ? 'No posts match this filter.'
        : 'No posts yet.';
    postsList.appendChild(empty);
    return;
  }

  for (const post of filtered) {
    const row = document.createElement('article');
    row.className = 'row';

    const overallStatus = String(post.status || 'pending');
    const shortLabel = post.code || String(post.id || '').slice(0, 8);
    const hasCachedImage = Boolean(post.hasCachedImage ?? post.hasRetryImage);
    const platformsObj = post.platforms || {};
    const hasLivePlatform = Object.values(platformsObj).some((p) => p?.status === 'ok');

    // Top line: code, status, timestamp | actions
    const top = document.createElement('div');
    top.className = 'row-top';

    const meta = document.createElement('div');
    meta.className = 'row-meta';

    const code = document.createElement('span');
    code.className = 'code';
    code.textContent = shortLabel;

    const ts = document.createElement('span');
    ts.className = 'timestamp';
    ts.textContent = post.scheduledFor
      ? `Scheduled ${formatDateTime(post.scheduledFor)}`
      : formatDateTime(post.createdAt);

    meta.appendChild(code);
    meta.appendChild(createStatusTag(overallStatus));
    meta.appendChild(ts);

    const actions = document.createElement('div');
    actions.className = 'row-actions';

    if (overallStatus === 'scheduled' || overallStatus === 'awaiting_confirmation') {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn btn-quiet';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => cancelPostFromUi(post.id, shortLabel, cancelBtn));
      actions.appendChild(cancelBtn);
    }

    if (overallStatus === 'failed' || overallStatus === 'partial') {
      if (hasCachedImage) {
        const retryAllBtn = document.createElement('button');
        retryAllBtn.type = 'button';
        retryAllBtn.className = 'btn';
        retryAllBtn.textContent = 'Retry failed';
        retryAllBtn.addEventListener('click', () => retryPost(post.id, shortLabel, null, retryAllBtn));
        actions.appendChild(retryAllBtn);
      } else {
        const purged = document.createElement('span');
        purged.className = 'subtle';
        purged.textContent = 'Image purged';
        actions.appendChild(purged);
      }
    }

    if (hasLivePlatform) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', () => deletePostFromUi(post.id, shortLabel, null, delBtn));
      actions.appendChild(delBtn);
    }

    top.appendChild(meta);
    top.appendChild(actions);
    row.appendChild(top);

    // Caption
    const caption = document.createElement('p');
    caption.className = 'caption';
    caption.textContent = post.captionPreview || '(no caption)';
    row.appendChild(caption);

    // Bottom line: per-platform dots + inline retry links | Cloudinary status
    const bottom = document.createElement('div');
    bottom.className = 'row-bottom';

    const platformList = document.createElement('div');
    platformList.className = 'platforms';
    const errorReasons = [];

    for (const [key, label] of Object.entries(PLATFORM_LABELS)) {
      const info =
        key === 'whatsapp' && platformsObj.whatsapp === undefined
          ? platformsObj.whatsapp_channel
          : platformsObj[key];
      const pStatus = String(info?.status || 'pending');

      const item = document.createElement('span');
      item.className = 'platform-item';

      const dot = document.createElement('span');
      dot.className = `platform-dot ${pStatus}`;
      dot.setAttribute('aria-hidden', 'true');

      const name = document.createElement('span');
      name.className = 'platform-name';
      name.textContent = label;

      const state = document.createElement('span');
      state.className = 'platform-state';
      state.textContent = pStatus;

      item.appendChild(dot);
      item.appendChild(name);
      item.appendChild(state);

      const safeLink = createSafeExternalLink(info?.url ?? info?.extra?.url, 'View');
      if (safeLink) {
        item.appendChild(safeLink);
      }

      if (pStatus === 'failed' && hasCachedImage) {
        const retryLink = document.createElement('button');
        retryLink.type = 'button';
        retryLink.className = 'link-btn';
        retryLink.textContent = 'retry';
        retryLink.addEventListener('click', () => retryPost(post.id, `${shortLabel} ${label}`, [key], retryLink));
        item.appendChild(retryLink);
      }

      platformList.appendChild(item);

      const detail = info?.error || info?.reason;
      if (detail) {
        errorReasons.push(`${label}: ${detail}`);
      }
    }

    const cdnFlag = document.createElement('span');
    cdnFlag.className = `cdn-flag ${post.cloudinaryCleaned ? 'cleaned' : ''}`;
    cdnFlag.textContent = post.cloudinaryCleaned ? 'CDN cleaned' : 'CDN pending';

    bottom.appendChild(platformList);
    bottom.appendChild(cdnFlag);
    row.appendChild(bottom);

    if (errorReasons.length > 0) {
      const errLine = document.createElement('p');
      errLine.className = 'error-line';
      errLine.textContent = errorReasons.join(' · ');
      row.appendChild(errLine);
    }

    postsList.appendChild(row);
  }
}

async function loadDashboard() {
  try {
    const [statusRes, schedulesRes, postsRes, tokensRes] = await Promise.all([
      fetch('/api/status', { cache: 'no-store' }),
      fetch('/api/schedules', { cache: 'no-store' }),
      fetch('/api/posts', { cache: 'no-store' }),
      fetch('/api/health-tokens', { cache: 'no-store' }),
    ]);

    if (!statusRes.ok || !schedulesRes.ok || !postsRes.ok) {
      setOffline(true);
      return;
    }

    const [statusData, schedulesData, postsData, tokensData] = await Promise.all([
      statusRes.json(),
      schedulesRes.json(),
      postsRes.json(),
      tokensRes.ok ? tokensRes.json() : Promise.resolve(null),
    ]);

    setOffline(false);
    setConnectionIndicator(statusData.whatsappState);

    statWa.textContent = String(statusData.whatsappState || 'unknown');
    statTotal.textContent = String(statusData.totalPosts ?? 0);
    statSucceeded.textContent = String(statusData.succeededPosts ?? 0);
    statFailed.textContent = String(statusData.failedPosts ?? 0);
    statScheduled.textContent = String(statusData.scheduledCount ?? 0);
    timezoneLabel.textContent = statusData.timezone || '';
    lastUpdated.textContent = new Date().toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });

    renderTokenHealthBanner(tokensData);
    renderSchedules(schedulesData.schedules || []);
    cachedPosts = postsData.posts || [];
    renderPosts(cachedPosts);
    if (activeView === 'calendar') {
      renderCalendar(cachedPosts);
    }
  } catch {
    setOffline(true);
  }
}

function showCalendarDetail(post) {
  if (!calendarDetail || !post) return;
  calendarDetail.replaceChildren();

  const top = document.createElement('div');
  top.className = 'row-top';

  const meta = document.createElement('div');
  meta.className = 'row-meta';

  const code = document.createElement('span');
  code.className = 'code';
  code.textContent = post.code || String(post.id || '').slice(0, 8);

  const time = document.createElement('span');
  time.className = 'timestamp';
  time.textContent = `${formatColomboTime(post.scheduledFor || post.createdAt)} (Asia/Colombo)`;

  meta.appendChild(code);
  meta.appendChild(createStatusTag(post.status || 'pending'));
  meta.appendChild(time);
  top.appendChild(meta);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn btn-quiet';
  closeBtn.textContent = 'Close';
  closeBtn.addEventListener('click', () => {
    calendarDetail.classList.add('hidden');
  });
  top.appendChild(closeBtn);
  calendarDetail.appendChild(top);

  const caption = document.createElement('p');
  caption.className = 'caption';
  caption.textContent = post.captionPreview || '(no caption)';
  calendarDetail.appendChild(caption);

  const linksRow = document.createElement('div');
  linksRow.className = 'platforms';
  const platformsObj = post.platforms || {};
  for (const [key, label] of Object.entries(PLATFORM_LABELS)) {
    const info = platformsObj[key];
    const link = createSafeExternalLink(info?.url ?? info?.extra?.url, `${label} link`);
    if (link) {
      linksRow.appendChild(link);
    }
  }
  if (linksRow.childElementCount > 0) {
    calendarDetail.appendChild(linksRow);
  }

  calendarDetail.classList.remove('hidden');
  calendarDetail.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function renderCalendar(posts) {
  if (!calendarGrid || !calRangeLabel) return;
  calendarGrid.replaceChildren();

  // Bucket posts by their Asia/Colombo date (scheduledFor takes priority over createdAt)
  const buckets = new Map();
  for (const p of Array.isArray(posts) ? posts : []) {
    const key = colomboDateKey(p.scheduledFor || p.createdAt);
    if (!key) continue;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(p);
  }

  const todayKey = colomboDateKey(Date.now());
  const anchorC = new Date(calAnchorMs + COLOMBO_OFFSET_MS);
  const year = anchorC.getUTCFullYear();
  const month = anchorC.getUTCMonth();
  const day = anchorC.getUTCDate();

  let startUtc;
  let totalDays;
  if (calMode === 'week') {
    const dow = anchorC.getUTCDay();
    startUtc = new Date(Date.UTC(year, month, day - dow));
    totalDays = 7;
    const endUtc = new Date(Date.UTC(year, month, day - dow + 6));
    calRangeLabel.textContent = `${startUtc.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })} – ${endUtc.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}`;
  } else {
    const firstOfMonth = new Date(Date.UTC(year, month, 1));
    const startDow = firstOfMonth.getUTCDay();
    startUtc = new Date(Date.UTC(year, month, 1 - startDow));
    totalDays = 42;
    calRangeLabel.textContent = firstOfMonth.toLocaleDateString(undefined, {
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    });
  }

  for (const name of WEEKDAYS) {
    const h = document.createElement('div');
    h.className = 'cal-weekday';
    h.textContent = name;
    calendarGrid.appendChild(h);
  }

  for (let i = 0; i < totalDays; i += 1) {
    const cellDate = new Date(startUtc.getTime() + i * 86_400_000);
    const y = cellDate.getUTCFullYear();
    const m = String(cellDate.getUTCMonth() + 1).padStart(2, '0');
    const d = String(cellDate.getUTCDate()).padStart(2, '0');
    const cellKey = `${y}-${m}-${d}`;

    const cell = document.createElement('div');
    cell.className = 'cal-cell';
    if (calMode === 'month' && cellDate.getUTCMonth() !== month) {
      cell.classList.add('muted');
    }
    if (cellKey === todayKey) {
      cell.classList.add('today');
    }

    const num = document.createElement('span');
    num.className = 'cal-day-num';
    num.textContent = String(cellDate.getUTCDate());
    cell.appendChild(num);

    const items = buckets.get(cellKey) || [];
    for (const p of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `cal-item ${String(p.status || 'pending')}`;
      btn.textContent = `${p.code || String(p.id || '').slice(0, 6)} ${String(p.captionPreview || '').slice(0, 18)}`;
      btn.addEventListener('click', () => showCalendarDetail(p));
      cell.appendChild(btn);
    }

    calendarGrid.appendChild(cell);
  }
}

async function downloadCsv() {
  if (!exportCsvBtn) return;
  exportCsvBtn.disabled = true;
  clearAlert();
  try {
    const res = await fetch('/api/posts/export.csv', { cache: 'no-store' });
    if (!res.ok) {
      showAlert(`CSV export failed (HTTP ${res.status}).`, 'error');
      return;
    }
    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = 'csess-posts.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(blobUrl);
  } catch {
    setOffline(true);
    showAlert('Network error while exporting CSV.', 'error');
  } finally {
    exportCsvBtn.disabled = false;
  }
}

if (viewListBtn && viewCalendarBtn && listView && calendarView) {
  const switchView = (next) => {
    activeView = next;
    const isList = next === 'list';
    listView.classList.toggle('hidden', !isList);
    calendarView.classList.toggle('hidden', isList);
    viewListBtn.classList.toggle('active', isList);
    viewListBtn.setAttribute('aria-pressed', String(isList));
    viewCalendarBtn.classList.toggle('active', !isList);
    viewCalendarBtn.setAttribute('aria-pressed', String(!isList));
    if (!isList) renderCalendar(cachedPosts);
  };
  viewListBtn.addEventListener('click', () => switchView('list'));
  viewCalendarBtn.addEventListener('click', () => switchView('calendar'));
}

if (calWeekBtn && calMonthBtn) {
  const switchCalMode = (mode) => {
    calMode = mode;
    const isWeek = mode === 'week';
    calWeekBtn.classList.toggle('active', isWeek);
    calWeekBtn.setAttribute('aria-pressed', String(isWeek));
    calMonthBtn.classList.toggle('active', !isWeek);
    calMonthBtn.setAttribute('aria-pressed', String(!isWeek));
    renderCalendar(cachedPosts);
  };
  calWeekBtn.addEventListener('click', () => switchCalMode('week'));
  calMonthBtn.addEventListener('click', () => switchCalMode('month'));
}

if (calPrevBtn) {
  calPrevBtn.addEventListener('click', () => {
    const stepDays = calMode === 'week' ? -7 : -30;
    calAnchorMs += stepDays * 86_400_000;
    renderCalendar(cachedPosts);
  });
}

if (calNextBtn) {
  calNextBtn.addEventListener('click', () => {
    const stepDays = calMode === 'week' ? 7 : 30;
    calAnchorMs += stepDays * 86_400_000;
    renderCalendar(cachedPosts);
  });
}

if (exportCsvBtn) {
  exportCsvBtn.addEventListener('click', downloadCsv);
}

if (filterChips) {
  filterChips.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-filter]');
    if (!btn) return;
    activeFilter = btn.getAttribute('data-filter') || 'all';
    for (const chip of filterChips.querySelectorAll('button[data-filter]')) {
      const isActive = chip === btn;
      chip.classList.toggle('active', isActive);
      chip.setAttribute('aria-pressed', String(isActive));
    }
    renderPosts(cachedPosts);
  });
}

async function resetDashboardState() {
  if (!resetBtn) return;
  const confirmed = window.confirm(
    'Reset all bot state?\n\n' +
      'This will clear post history (next post starts at p1), scheduled queue, pending confirmations, cached flyers, and seen-message cache.\n\n' +
      'Your WhatsApp connection and .env settings will NOT be affected.'
  );
  if (!confirmed) return;

  resetBtn.disabled = true;
  clearAlert();
  try {
    const res = await fetch('/api/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showAlert(data.error || `Reset failed (HTTP ${res.status}).`, 'error');
      return;
    }

    if (calendarDetail) {
      calendarDetail.classList.add('hidden');
      calendarDetail.replaceChildren();
    }
    activeFilter = 'all';
    if (filterChips) {
      for (const chip of filterChips.querySelectorAll('button[data-filter]')) {
        const isAll = chip.getAttribute('data-filter') === 'all';
        chip.classList.toggle('active', isAll);
        chip.setAttribute('aria-pressed', String(isAll));
      }
    }

    const clearedParts = [
      `${data.clearedPosts ?? 0} posts`,
      `${data.clearedJobs ?? 0} scheduled jobs`,
      `${data.removedFiles ?? 0} cached files`,
    ];
    showAlert(`State reset complete (cleared ${clearedParts.join(', ')}).`, 'ok');
    await loadDashboard();
  } catch {
    setOffline(true);
    showAlert('Network error while resetting state.', 'error');
  } finally {
    resetBtn.disabled = false;
  }
}

if (resetBtn) {
  resetBtn.addEventListener('click', resetDashboardState);
}

refreshBtn.addEventListener('click', () => {
  clearAlert();
  loadDashboard();
});

loadDashboard();
setInterval(loadDashboard, REFRESH_INTERVAL_MS);
