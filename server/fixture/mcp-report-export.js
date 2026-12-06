const panel = document.querySelector('.report-export');
const workspace = panel.closest('main');
const menuButton = panel.querySelector('[data-export-menu]');
const menu = panel.querySelector('[role="menu"]');
const pdf = menu.querySelector('[role="menuitem"]');
const status = panel.querySelector('[data-export-status]');
const deadline = panel.querySelector('[data-export-deadline]');
const download = panel.querySelector('[data-export-download]');
const recover = panel.querySelector('[data-export-recover]');
const reportPath = '/api/v1/reports/' + encodeURIComponent(panel.dataset.report);
const storageKey = 'rafiq.pdf.' + panel.dataset.session + '.' + panel.dataset.report;
const denial = new Set([401, 403, 404]);
let requestKey;
let statusPath;
let timer;
let pollTimer;
let pollDelay = 2000;
let pending = false;
let checking = false;
let busy = false;
let downloading = false;
let invalidated = false;

function restorePendingKey() {
  try {
    return sessionStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

function rememberPendingKey(key) {
  try {
    if (key) sessionStorage.setItem(storageKey, key);
    else sessionStorage.removeItem(storageKey);
  } catch {
    // Recovery still works in this document when browser storage is unavailable.
  }
}

function closeMenu(restoreFocus) {
  menu.hidden = true;
  menuButton.setAttribute('aria-expanded', 'false');
  if (restoreFocus) menuButton.focus();
}

function showMenu() {
  if (pdf.getAttribute('aria-disabled') === 'true') return;
  menu.hidden = false;
  menuButton.setAttribute('aria-expanded', 'true');
  pdf.focus();
}

menuButton.addEventListener('click', () => {
  if (menu.hidden) showMenu();
  else closeMenu(true);
});
menuButton.addEventListener('keydown', event => {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    showMenu();
  }
});
menu.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeMenu(true);
  } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
    event.preventDefault();
    pdf.focus();
  }
});
panel.addEventListener('focusout', event => {
  if (!menu.hidden && !menu.contains(event.relatedTarget) && event.relatedTarget !== menuButton) closeMenu(false);
});
document.addEventListener('pointerdown', event => {
  if (!menu.hidden && !event.target.closest('.report-export-menu')) closeMenu(false);
});

function announce(message) {
  if (status.textContent !== message) status.textContent = message;
}

function invalidate(forgetRequest = true) {
  if (invalidated) return;
  invalidated = true;
  clearTimeout(timer);
  clearTimeout(pollTimer);
  if (forgetRequest) rememberPendingKey(null);
  workspace.hidden = true;
  location.reload();
}

function preparing() {
  pdf.setAttribute('aria-disabled', 'true');
  menuButton.setAttribute('aria-disabled', 'true');
  recover.hidden = true;
  announce('Preparing PDF…');
}

function needsAction(message, action, preserveKey = false) {
  const hadFocus = document.activeElement === download;
  deadline.hidden = true;
  download.hidden = true;
  download.removeAttribute('href');
  pending = false;
  if (!preserveKey) {
    requestKey = null;
    statusPath = null;
    rememberPendingKey(null);
  }
  announce(message);
  recover.textContent = action;
  recover.hidden = false;
  if (hadFocus) recover.focus();
}

function validPath(path) {
  if (typeof path !== 'string' || !path.startsWith(reportPath + '/exports/')) return false;
  const target = new URL(path, location.origin);
  return target.origin === location.origin && target.pathname.startsWith(reportPath + '/exports/');
}

function scheduleExpiry(expiry) {
  clearTimeout(timer);
  const remaining = expiry - Date.now();
  if (remaining <= 0) {
    needsAction('PDF download link expired', 'Get new PDF link');
    return;
  }
  timer = setTimeout(() => scheduleExpiry(expiry), remaining);
}

function showReady(grant) {
  rememberPendingKey(null);
  if (!grant) {
    needsAction('PDF download link expired', 'Get new PDF link');
    return;
  }
  const expiry = Date.parse(grant.expiresAt);
  if (!Number.isFinite(expiry) || !validPath(grant.path)) throw new Error('Incomplete download grant');
  const until = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium', timeZone: 'UTC' }).format(expiry);
  deadline.textContent = 'Link expires at ' + until + ' UTC. Download links last five minutes.';
  deadline.hidden = false;
  download.href = grant.path;
  download.hidden = false;
  announce('PDF ready to download');
  scheduleExpiry(expiry);
}

async function updateExport(checkStatus) {
  if (busy || invalidated || (checkStatus && document.hidden)) return;
  busy = true;
  if (!checkStatus && !requestKey) requestKey = restorePendingKey() || crypto.randomUUID();
  if (!checkStatus) rememberPendingKey(requestKey);
  if (document.activeElement === recover) menuButton.focus();
  preparing();
  try {
    const response = await fetch(checkStatus ? statusPath : reportPath + '/exports', {
      ...(checkStatus ? {} : {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': requestKey,
          'X-RAFIQ-Review': panel.dataset.session,
        },
        body: JSON.stringify({ format: 'pdf' }),
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (invalidated) return;
    if (denial.has(response.status)) {
      invalidate();
      return;
    }
    if (!response.ok) throw new Error('Export state unavailable');
    const result = await response.json();
    if (invalidated) return;
    if (result.statusPath) {
      if (!validPath(result.statusPath)) throw new Error('Invalid status path');
      statusPath = result.statusPath;
    }
    switch (result.job.state) {
      case 'queued':
      case 'processing': {
        if (!statusPath) throw new Error('Missing status path');
        pending = true;
        const minimum = (Number(response.headers.get('Retry-After')) || 0) * 1000;
        const interval = Math.max(minimum, Math.min(15_000, pollDelay + Math.random() * 350));
        pollDelay = Math.min(15_000, pollDelay * 2);
        if (!document.hidden) pollTimer = setTimeout(() => void updateExport(true), interval);
        break;
      }
      case 'ready':
        pending = false;
        showReady(result.download);
        break;
      case 'failed':
        needsAction('PDF preparation failed.', 'Retry PDF export');
        break;
      default:
        throw new Error('Unknown export status');
    }
  } catch {
    if (!invalidated) needsAction('PDF status could not be confirmed.', 'Check export status', true);
  } finally {
    busy = false;
  }
}

async function revalidate() {
  if (checking || invalidated) return;
  checking = true;
  try {
    const response = await fetch(reportPath, { signal: AbortSignal.timeout(8000) });
    if (denial.has(response.status) ||
        (response.ok && response.headers.get('X-RAFIQ-Review') !== panel.dataset.session)) invalidate();
    else if (!response.ok) invalidate(false);
    else if (pending && !document.hidden) {
      clearTimeout(pollTimer);
      pollTimer = setTimeout(() => void updateExport(true), pollDelay);
    }
  } catch {
    if (!document.hidden) invalidate(false);
  } finally {
    checking = false;
  }
}

pdf.addEventListener('click', () => {
  closeMenu(true);
  void updateExport(false);
});
recover.addEventListener('click', () => void updateExport(Boolean(statusPath)));
download.addEventListener('click', async event => {
  event.preventDefault();
  if (downloading || invalidated || !download.hasAttribute('href')) return;
  downloading = true;
  try {
    const response = await fetch(download.href, { signal: AbortSignal.timeout(20_000) });
    if (denial.has(response.status)) {
      // The report may remain available when its download link has expired.
      await revalidate();
      if (!invalidated) needsAction('PDF download link is unavailable.', 'Get new PDF link');
      return;
    }
    if (!response.ok || response.headers.get('Content-Type') !== 'application/pdf') throw new Error('Download failed');
    const content = await response.blob();
    if (invalidated) return;
    const address = URL.createObjectURL(content);
    const save = document.createElement('a');
    save.href = address;
    save.download = 'rafiq-report.pdf';
    save.click();
    setTimeout(() => URL.revokeObjectURL(address), 1000);
    if (!download.hidden) announce('Download started');
  } catch {
    if (!invalidated && !download.hidden) announce('PDF download was interrupted. Select Download PDF to try again.');
  } finally {
    downloading = false;
  }
});
window.addEventListener('focus', () => void revalidate());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(pollTimer);
  else void revalidate();
});
setInterval(() => {
  if (!document.hidden && !pending) void revalidate();
}, 10_000);
if (restorePendingKey()) void updateExport(false);
