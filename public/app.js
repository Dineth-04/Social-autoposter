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

let activeFilter = 'all';
let cachedPosts = [];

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
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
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

  tokenHealthBanner.textContent = `${prefix} — ${parts.join(' · ')}`;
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
  } catch {
    setOffline(true);
  }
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

refreshBtn.addEventListener('click', () => {
  clearAlert();
  loadDashboard();
});

loadDashboard();
setInterval(loadDashboard, REFRESH_INTERVAL_MS);
