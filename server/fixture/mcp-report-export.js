const panel = document.querySelector('.report-export');
const workspace = panel.closest('main');
const menuButton = panel.querySelector('[data-export-menu]');
const menu = panel.querySelector('[role="menu"]');
const options = Array.from(menu.querySelectorAll('[role="menuitem"]'));
const reportPath = '/api/v1/reports/' + encodeURIComponent(panel.dataset.report);
const denial = new Set([401, 403, 404]);
const formats = {
  pdf: ['PDF', 'PDF', 'application/pdf'],
  docx: ['Word', 'Word document', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
};
const access = new AbortController();
let checking;
let invalidated = false;

function closeMenu(restoreFocus) {
  menu.hidden = true;
  menuButton.setAttribute('aria-expanded', 'false');
  if (restoreFocus) menuButton.focus();
}

function showMenu(option = options[0]) {
  menu.hidden = false;
  menuButton.setAttribute('aria-expanded', 'true');
  option.focus();
}

menuButton.addEventListener('click', () => {
  if (menu.hidden) showMenu();
  else closeMenu(true);
});
menuButton.addEventListener('keydown', event => {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    showMenu(event.key === 'ArrowUp' ? options.at(-1) : options[0]);
  }
});
menu.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeMenu(true);
  } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
    event.preventDefault();
    const index = options.indexOf(document.activeElement);
    const next = {
      ArrowDown: (index + 1) % options.length,
      ArrowUp: (index + options.length - 1) % options.length,
      Home: 0,
      End: options.length - 1,
    };
    options[next[event.key]].focus();
  }
});
panel.addEventListener('focusout', event => {
  if (!menu.hidden && !menu.contains(event.relatedTarget) && event.relatedTarget !== menuButton) closeMenu(false);
});
document.addEventListener('pointerdown', event => {
  if (!menu.hidden && !event.target.closest('.report-export-menu')) closeMenu(false);
});

function bindExport(option) {
  const { format } = option.dataset;
  const [name, documentName, mediaType] = formats[format];
  const row = panel.querySelector('[data-export-format="' + format + '"]');
  const status = row.querySelector('[data-export-status]');
  const deadline = row.querySelector('[data-export-deadline]');
  const download = row.querySelector('[data-export-download]');
  const recover = row.querySelector('[data-export-recover]');
  const storageKey = 'rafiq.' + format + '.' + panel.dataset.session + '.' + panel.dataset.report;
  let requestKey;
  let statusPath;
  let timer;
  let pollTimer;
  let pollDelay = 2000;
  let pending = false;
  let busy = false;
  let downloading = false;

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

  function announce(message) {
    if (status.textContent !== message) status.textContent = message;
  }

  function preparing() {
    option.setAttribute('aria-disabled', 'true');
    recover.hidden = true;
    announce('Preparing ' + documentName + '…');
  }

  function needsAction(message, action, preserveKey = false) {
    const hadFocus = document.activeElement === download;
    deadline.hidden = true;
    download.hidden = true;
    download.removeAttribute('href');
    pending = false;
    clearTimeout(timer);
    pollDelay = 2000;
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
      needsAction(name + ' download link expired', 'Get new ' + name + ' link');
      return;
    }
    timer = setTimeout(() => scheduleExpiry(expiry), remaining);
  }

  function showReady(grant) {
    rememberPendingKey(null);
    if (!grant) {
      needsAction(name + ' download link expired', 'Get new ' + name + ' link');
      return;
    }
    const expiry = Date.parse(grant.expiresAt);
    if (!Number.isFinite(expiry) || !validPath(grant.path)) throw new Error('Incomplete download grant');
    const until = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium', timeZone: 'UTC' }).format(expiry);
    deadline.textContent = 'Link expires at ' + until + ' UTC. Download links last five minutes.';
    deadline.hidden = false;
    download.href = grant.path;
    download.hidden = false;
    announce(documentName + ' ready to download');
    scheduleExpiry(expiry);
  }

  async function updateExport(checkStatus) {
    if (busy || invalidated || (checkStatus && document.hidden)) return;
    clearTimeout(pollTimer);
    pollTimer = undefined;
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
          body: JSON.stringify({ format }),
        }),
        signal: AbortSignal.any([access.signal, AbortSignal.timeout(8000)]),
      });
      if (invalidated) return;
      if (denial.has(response.status)) {
        invalidate();
        return;
      }
      if (!response.ok) throw new Error('Export state unavailable');
      const result = await response.json();
      if (invalidated) return;
      if (result.format && result.format !== format) throw new Error('Unexpected export format');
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
          schedulePoll(interval);
          break;
        }
        case 'ready':
          pending = false;
          showReady(result.download);
          break;
        case 'failed':
          needsAction(name + ' preparation failed.', 'Retry ' + name + ' export');
          break;
        default:
          throw new Error('Unknown export status');
      }
    } catch {
      if (!invalidated) needsAction(name + ' status could not be confirmed.', 'Check ' + name + ' status', true);
    } finally {
      busy = false;
    }
  }

  function schedulePoll(delay) {
    if (!document.hidden && pending && pollTimer === undefined) {
      pollTimer = setTimeout(() => {
        pollTimer = undefined;
        void updateExport(true);
      }, delay);
    }
  }

  option.addEventListener('click', () => {
    if (option.getAttribute('aria-disabled') === 'true') return;
    closeMenu(true);
    void updateExport(false);
  });
  recover.addEventListener('click', () => void updateExport(Boolean(statusPath)));
  download.addEventListener('click', async event => {
    event.preventDefault();
    if (downloading || invalidated || !download.hasAttribute('href')) return;
    downloading = true;
    try {
      const response = await fetch(download.href, {
        signal: AbortSignal.any([access.signal, AbortSignal.timeout(20_000)]),
      });
      if (denial.has(response.status)) {
        // The report may remain available when its download link has expired.
        await revalidate();
        if (!invalidated) needsAction(name + ' download link is unavailable.', 'Get new ' + name + ' link');
        return;
      }
      if (!response.ok || response.headers.get('Content-Type') !== mediaType) throw new Error('Download failed');
      const content = await response.blob();
      // A response can have been authorized before an account switch or a source withdrawal.
      if (checking) await checking;
      if (!await revalidate() || invalidated) return;
      const address = URL.createObjectURL(content);
      const save = document.createElement('a');
      save.href = address;
      save.download = 'rafiq-report.' + format;
      save.click();
      setTimeout(() => URL.revokeObjectURL(address), 1000);
      if (!download.hidden) announce(name + ' download started');
    } catch {
      if (!invalidated && !download.hidden) announce(name + ' download was interrupted. Select ' + download.textContent + ' to try again.');
    } finally {
      downloading = false;
    }
  });

  function pause() {
    clearTimeout(pollTimer);
    pollTimer = undefined;
  }

  return {
    restore() {
      if (restorePendingKey()) void updateExport(false);
    },
    resume() {
      schedulePoll(pollDelay);
    },
    pause,
    invalidate(forgetRequest) {
      clearTimeout(timer);
      pause();
      if (forgetRequest) rememberPendingKey(null);
    },
  };
}

const exportsByFormat = options.map(bindExport);

function invalidate(forgetRequest = true) {
  if (invalidated) return;
  invalidated = true;
  access.abort();
  for (const format of exportsByFormat) format.invalidate(forgetRequest);
  workspace.replaceChildren();
  location.reload();
}

async function checkAccess() {
  try {
    const response = await fetch(reportPath, {
      signal: AbortSignal.any([access.signal, AbortSignal.timeout(8000)]),
    });
    if (denial.has(response.status) ||
        (response.ok && response.headers.get('X-RAFIQ-Review') !== panel.dataset.session)) invalidate();
    else if (!response.ok) invalidate(false);
    else for (const format of exportsByFormat) format.resume();
    return response.ok && !invalidated;
  } catch {
    if (!document.hidden) invalidate(false);
    return false;
  } finally {
    checking = undefined;
  }
}

function revalidate() {
  if (invalidated) return Promise.resolve(false);
  checking ??= checkAccess();
  return checking;
}

function watchExpiry() {
  if (invalidated) return;
  const remaining = Date.parse(panel.dataset.expires) - Date.now();
  if (remaining <= 0) {
    void revalidate();
  } else {
    setTimeout(watchExpiry, Math.min(remaining, 2_147_483_647));
  }
}

window.addEventListener('focus', () => void revalidate());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    for (const format of exportsByFormat) format.pause();
  } else {
    void revalidate();
  }
});
setInterval(() => {
  if (!document.hidden) void revalidate();
}, 10_000);
for (const format of exportsByFormat) format.restore();
watchExpiry();
