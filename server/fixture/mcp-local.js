const focusTargets = document.querySelectorAll('[data-focus]');
focusTargets[focusTargets.length - 1]?.focus();

const consent = document.querySelector('#consent');
if (consent) {
  const allow = consent.querySelector('[value="allow"]');
  const decline = consent.querySelector('[value="decline"]');
  const fieldset = consent.querySelector('fieldset');
  const attempt = consent.querySelector('[name="attempt"]');
  const status = consent.querySelector('#decision-status');
  const resolve = consent.querySelector('#resolve-decision');
  let submittedWith;
  let checking = false;
  const update = () => { allow.disabled = !consent.querySelector('input:checked'); };
  consent.addEventListener('change', update);
  consent.addEventListener('submit', async event => {
    event.preventDefault();
    if (fieldset.disabled) return;
    submittedWith = event.submitter;
    const body = new URLSearchParams(new FormData(consent, submittedWith));
    fieldset.disabled = allow.disabled = decline.disabled = true;
    status.textContent = 'Saving your decision…';
    try {
      const response = await fetch(location.pathname, {
        method: 'POST', body, signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error('Decision not confirmed');
      location.reload();
    } catch {
      status.textContent = 'The decision could not be confirmed. Check its status before trying again.';
      resolve.hidden = false;
      resolve.focus();
    }
  });
  resolve.addEventListener('click', async event => {
    event.preventDefault();
    if (checking) return;
    checking = true;
    status.textContent = 'Checking your decision…';
    try {
      const response = await fetch(resolve.href + '/resolve', {
        method: 'POST', body: new URLSearchParams({ attempt: attempt.value }),
        redirect: 'error', signal: AbortSignal.timeout(8000),
      });
      if ([204, 404, 409].includes(response.status)) {
        location.reload();
        return;
      }
      if (!response.ok) throw new Error('Decision status unavailable');
      const current = await response.json();
      attempt.value = current.attempt;
      fieldset.disabled = decline.disabled = false;
      update();
      status.textContent = 'RAFIQ hasn’t recorded this decision. Review your selection and try again.';
      resolve.hidden = true;
      (submittedWith ?? decline).focus();
    } catch {
      status.textContent = 'Couldn’t check your decision. Check its status again.';
    } finally {
      checking = false;
    }
  });
  update();
}

document.querySelector('#copy-endpoint')?.addEventListener('click', async () => {
  const status = document.querySelector('#copy-status');
  try {
    await navigator.clipboard.writeText(document.querySelector('#endpoint').textContent);
    status.textContent = 'Endpoint copied';
  } catch {
    status.textContent = 'Couldn’t copy. Select and copy the endpoint.';
  }
});

for (const opener of document.querySelectorAll('[data-revoke]')) {
  const dialog = document.getElementById(opener.dataset.revoke);
  const form = dialog.querySelector('form');
  opener.addEventListener('click', () => dialog.showModal());
  dialog.querySelector('[data-cancel]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => opener.focus());
  dialog.addEventListener('cancel', event => {
    if (form.dataset.pending) event.preventDefault();
  });
  form.addEventListener('submit', event => {
    if (form.dataset.pending) {
      event.preventDefault();
      return;
    }
    form.dataset.pending = 'true';
    for (const button of form.querySelectorAll('button')) button.disabled = true;
    dialog.querySelector('[data-revoke-status]').textContent = 'Revoking…';
  });
}

window.addEventListener('pageshow', event => {
  if (event.persisted && document.querySelector('dialog form[data-pending]')) {
    location.replace('/account/connections');
  }
});

const reportWorkspace = document.querySelector('.reports-workspace');
if (reportWorkspace) {
  const reportFocus = new URLSearchParams(location.search).get('focus');
  if (reportFocus) {
    const target = document.getElementById('report-' + reportFocus) || document.querySelector('#report-list-heading');
    target?.focus();
  }
  const list = document.querySelector('[data-report-list]');
  const paging = document.querySelector('[data-report-paging]');
  const refresh = document.querySelector('[data-report-refresh]');
  const status = document.querySelector('[data-report-status]');
  let pages = 1;
  let loading = false;
  list?.addEventListener('click', event => {
    const link = event.target.closest('a[id^="report-"]');
    if (!link || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const destination = new URL(link.href);
    destination.pathname = '/account/reports';
    destination.searchParams.set('focus', link.id.slice('report-'.length));
    history.replaceState(null, '', destination);
  });

  async function updateReports(loadMore, interactive) {
    if (loading) return;
    loading = true;
    if (interactive) status.textContent = loadMore ? 'Loading more reports…' : 'Checking report status…';
    list.setAttribute('aria-busy', 'true');
    try {
      const previous = new Map([...list.children].map(row => [row.dataset.job, row]));
      const updated = new Map();
      const limit = pages + Number(loadMore);
      const signal = AbortSignal.timeout(8000);
      let nextUrl = refresh.href;
      let nextLink;
      let pageCount = 0;
      while (nextUrl && pageCount < limit) {
        const response = await fetch(nextUrl, { signal });
        const next = new DOMParser().parseFromString(await response.text(), 'text/html');
        const rows = next.querySelector('[data-report-list]');
        if ([400, 401, 403].includes(response.status) ||
            (response.ok && rows?.dataset.reportList !== list.dataset.reportList)) {
          clearReports();
          return;
        }
        if (!response.ok) throw new Error('Report page unavailable');
        for (const row of rows.children) updated.set(row.dataset.job, row);
        nextLink = next.querySelector('[data-report-next]');
        nextUrl = nextLink ? new URL(nextLink.getAttribute('href'), response.url).href : undefined;
        pageCount++;
      }
      pages = pageCount;
      const active = document.activeElement;
      const activeRow = active?.closest('[data-job]')?.dataset.job;
      const pagingFocused = paging.contains(active);
      const added = [...updated.values()].filter(row => !previous.has(row.dataset.job));
      const changes = [];
      for (const [id, row] of updated) {
        const prior = previous.get(id);
        const oldState = prior?.querySelector('[data-job-state]').textContent;
        const newState = row.querySelector('[data-job-state]').textContent;
        if (oldState && oldState !== newState) changes.push(row.querySelector('h3').textContent + ' · ' + newState);
        if (row.isEqualNode(prior ?? null)) updated.set(id, prior);
      }
      const removed = [...previous.keys()].some(id => !updated.has(id));
      if (removed || [...updated].some(([id, row]) => row !== previous.get(id))) {
        list.replaceChildren(...updated.values());
      }
      const currentMore = paging.querySelector('[data-report-next]');
      if (currentMore?.href !== nextLink?.href) paging.replaceChildren(...(nextLink ? [nextLink] : []));
      const heading = document.querySelector('#report-list-heading');
      if (loadMore && added.length && pagingFocused) {
        const newHeading = added[0].querySelector('h3');
        newHeading.focus();
      } else if (activeRow && !list.contains(active)) {
        const currentRow = updated.get(activeRow);
        const target = currentRow?.querySelector('a') || currentRow?.querySelector('h3') || heading;
        target.focus({ preventScroll: true });
      } else if (pagingFocused && !paging.contains(active)) {
        (paging.querySelector('a') || heading).focus();
      }
      if (changes.length) status.textContent = changes.slice(0, 3).join('. ');
      else if (removed) status.textContent = 'Report access changed.';
      else if (interactive) status.textContent = loadMore
        ? (added.length ? 'More reports loaded.' : 'No additional reports.') : 'Reports refreshed.';
    } catch {
      if (loadMore) status.textContent = 'Couldn’t load more reports.';
      else {
        const active = document.activeElement;
        if (list.contains(active) || paging.contains(active)) refresh.focus();
        list.replaceChildren();
        paging.replaceChildren();
        pages = 1;
        status.textContent = 'Status unavailable. Refresh reports to check again.';
      }
    } finally {
      loading = false;
      list.removeAttribute('aria-busy');
    }
  }

  function clearReports() {
    reportWorkspace.replaceChildren();
    location.replace('/account/reports');
  }
  if (list) {
    const activate = (event, loadMore) => {
      if (!event.target.closest('a') || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      void updateReports(loadMore, true);
    };
    paging.addEventListener('click', event => activate(event, true));
    refresh.addEventListener('click', event => activate(event, false));
    window.addEventListener('focus', () => void updateReports(false, false));
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) void updateReports(false, false);
    });
    setInterval(() => {
      if (!document.hidden) void updateReports(false, false);
    }, 10_000);
  }

  const narrow = matchMedia('(max-width: 46rem)');
  const outline = document.querySelector('.report-document nav details');
  if (outline && narrow.matches) outline.open = false;
  document.querySelector('.report-document')?.addEventListener('click', event => {
    const link = event.target.closest('a[href^="#"]');
    if (!link) return;
    const target = document.getElementById(link.hash.slice(1));
    if (!target) return;
    if (narrow.matches && outline?.contains(link)) outline.open = false;
    target.focus({ preventScroll: true });
  });
  // Recheck owner and source eligibility when the browser restores a cached document.
  window.addEventListener('pagehide', event => {
    if (event.persisted) reportWorkspace.hidden = true;
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
  });
}
