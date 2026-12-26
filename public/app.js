const PLATFORM_LABELS = {
  facebook: 'FB',
  instagram: 'IG',
  linkedin: 'LinkedIn',
  whatsapp_channel: 'WA Channel',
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
const alertBanner = document.getElementById('alert-banner');
const schedulesList = document.getElementById('schedules-list');
const postsList = document.getElementById('posts-list');
const refreshBtn = document.getElementById('refresh-btn');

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

async function retryPost(postId, platform, button) {
  button.disabled = true;
  clearAlert();
  try {
    const res = await fetch(`/api/posts/${encodeURIComponent(postId)}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(platform ? { platform } : {}),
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

  if (!Array.isArray(posts) || posts.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty-state';
    empty.textContent = 'No posts recorded yet.';
    postsList.appendChild(empty);
    return;
  }

  for (const post of posts) {
    const card = document.createElement('article');
    card.className = 'item-card';

    const header = document.createElement('div');
    header.className = 'item-header';

    const idSpan = document.createElement('span');
    idSpan.className = 'item-id';
    const ts = post.scheduledFor
      ? `Scheduled ${formatDateTime(post.scheduledFor)}`
      : formatDateTime(post.createdAt);
    idSpan.textContent = `${String(post.id || '').slice(0, 8)} · ${ts}`;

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

    if (overallStatus === 'failed' || overallStatus === 'partial') {
      const retryAllBtn = document.createElement('button');
      retryAllBtn.type = 'button';
      retryAllBtn.className = 'btn btn-retry';
      retryAllBtn.textContent = 'Retry Failed';
      retryAllBtn.addEventListener('click', () => retryPost(post.id, null, retryAllBtn));
      rightRow.appendChild(retryAllBtn);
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
      const info = platforms[key];
      const status = String(info?.status || 'pending');
      platformRow.appendChild(createBadge(`${label}: ${status}`, status));

      if (status === 'failed') {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'btn btn-retry';
        retryBtn.textContent = `Retry ${label}`;
        retryBtn.addEventListener('click', () => retryPost(post.id, key, retryBtn));
        platformRow.appendChild(retryBtn);
      }

      if (info?.reason) {
        errorReasons.push(`${label}: ${info.reason}`);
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
    const [statusRes, schedulesRes, postsRes] = await Promise.all([
      fetch('/api/status', { cache: 'no-store' }),
      fetch('/api/schedules', { cache: 'no-store' }),
      fetch('/api/posts', { cache: 'no-store' }),
    ]);

    if (!statusRes.ok || !schedulesRes.ok || !postsRes.ok) {
      setOffline(true);
      return;
    }

    const [statusData, schedulesData, postsData] = await Promise.all([
      statusRes.json(),
      schedulesRes.json(),
      postsRes.json(),
    ]);

    setOffline(false);

    statWa.textContent = String(statusData.whatsappState || 'unknown');
    statTotal.textContent = String(statusData.totalPosts ?? 0);
    statSucceeded.textContent = String(statusData.succeededPosts ?? 0);
    statFailed.textContent = String(statusData.failedPosts ?? 0);
    statScheduled.textContent = String(statusData.scheduledCount ?? 0);
    timezoneLabel.textContent = statusData.timezone ? `Timezone: ${statusData.timezone}` : '';
    lastUpdated.textContent = `Updated ${new Date().toLocaleTimeString()}`;

    renderSchedules(schedulesData.schedules || []);
    renderPosts(postsData.posts || []);
  } catch {
    setOffline(true);
  }
}

refreshBtn.addEventListener('click', () => {
  clearAlert();
  loadDashboard();
});

loadDashboard();
setInterval(loadDashboard, REFRESH_INTERVAL_MS);
