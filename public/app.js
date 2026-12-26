const PLATFORM_LABELS = {
  facebook: 'FB',
  instagram: 'IG',
  linkedin: 'LinkedIn',
  whatsapp: 'WA Channel',
};

const REFRESH_INTERVAL_MS = 15_000;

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

function matchesFilter(post, filter) {
  const s = String(post?.status || '').toLowerCase();
  if (filter === 'all') return true;
  if (filter === 'completed') return s === 'completed' || s === 'ok';
  if (filter === 'attention') return s === 'partial' || s === 'failed' || s === 'missed';
  if (filter === 'scheduled') return s === 'scheduled' || s === 'awaiting_confirmation' || s === 'publishing';
  if (filter === 'closed') return s === 'cancelled' || s === 'deleted';
  return true;
}

function renderTokenHealthBanner(health) {
  if (!tokenHealthBanner || !health) return;
  const status = health.overallStatus || 'unknown';
  if (status === 'unknown') {
    tokenHealthBanner.className = 'alert token-banner hidden';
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
    parts.push(`Meta: ${metaDesc}`);
    if (health.meta.igDeleteSupported === false) {
      parts.push('IG delete scope missing');
    }
  }
  if (health.linkedin?.configured) {
    const liDesc = health.linkedin.error
      ? health.linkedin.error
      : `${health.linkedin.daysRemaining}d left (exp ${health.linkedin.expiresAt})`;
    parts.push(`LinkedIn: ${liDesc}`);
  }

  const prefix =
    status === 'healthy'
      ? 'Tokens Healthy'
      : status === 'warning'
        ? 'Token Warning'
        : 'Token Action Needed';

  tokenHealthBanner.textContent = `${prefix} · ${parts.join(' | ')}`;
  tokenHealthBanner.className = `alert token-banner ${status}`;
}

function setOffline(isOffline) {
  offlineBanner.classList.toggle('hidden', !isOffline);
}

function showAlert(message, kind = 'ok') {
  alertBanner.textContent = message;
  alertBanner.className = `alert ${kind}`;
}

function clearAlert() {
  alertBanner.textContent = '';
  alertBanner.className = 'alert hidden';
}

function formatDateTime(iso) {
  if (!iso) return 'Unknown time';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Unknown time';
  return d.toLocaleString();
}

function createBadge(text, statusClass) {
  const span = document.createElement('span');
  span.className = `badge ${statusClass || 'pending'}`;
  span.textContent = text;
  return span;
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
  const scopeText = Array.isArray(platforms) && platforms.length > 0
    ? platforms.join(', ')
    : 'all live platforms';
  if (!window.confirm(`Delete ${label} from ${scopeText}? This cannot be undone.`)) return;
  button.disabled = true;
  clearAlert();
  try {
    const body = Array.isArray(platforms) && platforms.length > 0
      ? { platforms }
      : {};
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
    showAlert(`Delete completed for ${label}.`, 'ok');
    await loadDashboard();
  } catch {
    setOffline(true);
    showAlert('Network error while deleting post.', 'error');
  } finally {
    button.disabled = false;
  }
}

async function retryPost(postId, platforms, button) {
  button.disabled = true;
  clearAlert();
  try {
    const body = Array.isArray(platforms) && platforms.length > 0
      ? { platforms }
      : {};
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
    showAlert(`Retry completed for ${postId.slice(0, 8)}.`, 'ok');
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
    empty.className = 'empty-state';
    empty.textContent = 'No pending scheduled posts.';
    schedulesList.appendChild(empty);
    return;
  }

  for (const job of pending) {
    const card = document.createElement('article');
    card.className = 'item-card';

    const header = document.createElement('div');
    header.className = 'item-header';

    const meta = document.createElement('span');
    meta.className = 'item-id';
    meta.textContent = `${String(job.id || '').slice(0, 8)} · Run at ${formatDateTime(job.runAt)}`;

    header.appendChild(meta);
    header.appendChild(createBadge(String(job.status || 'scheduled'), job.status));
    card.appendChild(header);

    const caption = document.createElement('p');
    caption.className = 'item-caption';
    caption.textContent = job.captionPreview || '(no caption)';
    card.appendChild(caption);

    schedulesList.appendChild(card);
  }
}

function renderPosts(posts) {
  postsList.replaceChildren();

  const filtered = Array.isArray(posts)
    ? posts.filter((p) => matchesFilter(p, activeFilter))
    : [];

  if (filtered.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty-state';
    empty.textContent =
      Array.isArray(posts) && posts.length > 0
        ? 'No posts match the selected filter.'
        : 'No posts recorded yet.';
    postsList.appendChild(empty);
    return;
  }

  for (const post of filtered) {
    const card = document.createElement('article');
    card.className = 'item-card';

    const header = document.createElement('div');
    header.className = 'item-header';

    const idSpan = document.createElement('span');
    idSpan.className = 'item-id';
    const ts = post.scheduledFor
      ? `Scheduled ${formatDateTime(post.scheduledFor)}`
      : formatDateTime(post.createdAt);
    const labelId = post.code ? `${post.code} (${String(post.id || '').slice(0, 8)})` : String(post.id || '').slice(0, 8);
    idSpan.textContent = `${labelId} · ${ts}`;

    const rightRow = document.createElement('div');
    rightRow.className = 'badge-row';

    const overallStatus = String(post.status || 'pending');
    rightRow.appendChild(createBadge(overallStatus, overallStatus));

    const cleanupStatus = post.cloudinaryCleaned ? 'cleaned' : 'pending';
    rightRow.appendChild(
      createBadge(
        post.cloudinaryCleaned ? 'Cloudinary: Cleaned' : 'Cloudinary: Pending',
        cleanupStatus
      )
    );

    const hasCachedImage = Boolean(post.hasCachedImage ?? post.hasRetryImage);
    const shortLabel = post.code || String(post.id || '').slice(0, 8);
    const platformsObj = post.platforms || {};
    const hasLivePlatform = Object.values(platformsObj).some((p) => p?.status === 'ok');

    if (overallStatus === 'scheduled' || overallStatus === 'awaiting_confirmation') {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn btn-retry';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => cancelPostFromUi(post.id, shortLabel, cancelBtn));
      rightRow.appendChild(cancelBtn);
    }

    if (overallStatus === 'failed' || overallStatus === 'partial') {
      if (hasCachedImage) {
        const retryAllBtn = document.createElement('button');
        retryAllBtn.type = 'button';
        retryAllBtn.className = 'btn btn-retry';
        retryAllBtn.textContent = 'Retry Failed';
        retryAllBtn.addEventListener('click', () => retryPost(post.id, null, retryAllBtn));
        rightRow.appendChild(retryAllBtn);
      } else {
        rightRow.appendChild(createBadge('Image purged', 'skipped'));
      }
    }

    if (hasLivePlatform) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-retry';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', () => deletePostFromUi(post.id, shortLabel, null, delBtn));
      rightRow.appendChild(delBtn);
    }

    header.appendChild(idSpan);
    header.appendChild(rightRow);
    card.appendChild(header);

    const caption = document.createElement('p');
    caption.className = 'item-caption';
    caption.textContent = post.captionPreview || '(no caption)';
    card.appendChild(caption);

    const platformRow = document.createElement('div');
    platformRow.className = 'badge-row';
    const errorReasons = [];

    const platforms = post.platforms || {};
    for (const [key, label] of Object.entries(PLATFORM_LABELS)) {
      const info =
        key === 'whatsapp' && platforms.whatsapp === undefined
          ? platforms.whatsapp_channel
          : platforms[key];
      const status = String(info?.status || 'pending');
      platformRow.appendChild(createBadge(`${label}: ${status}`, status));

      if (status === 'failed' && hasCachedImage) {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'btn btn-retry';
        retryBtn.textContent = `Retry ${label}`;
        retryBtn.addEventListener('click', () => retryPost(post.id, [key], retryBtn));
        platformRow.appendChild(retryBtn);
      }

      const detail = info?.error || info?.reason;
      if (detail) {
        errorReasons.push(`${label}: ${detail}`);
      }
    }

    card.appendChild(platformRow);

    if (errorReasons.length > 0) {
      const errLine = document.createElement('p');
      errLine.className = 'error-line';
      errLine.textContent = errorReasons.join(' | ');
      card.appendChild(errLine);
    }

    postsList.appendChild(card);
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

    statWa.textContent = String(statusData.whatsappState || 'unknown');
    statTotal.textContent = String(statusData.totalPosts ?? 0);
    statSucceeded.textContent = String(statusData.succeededPosts ?? 0);
    statFailed.textContent = String(statusData.failedPosts ?? 0);
    statScheduled.textContent = String(statusData.scheduledCount ?? 0);
    timezoneLabel.textContent = statusData.timezone ? `Timezone: ${statusData.timezone}` : '';
    lastUpdated.textContent = `Updated ${new Date().toLocaleTimeString()}`;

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
