const focusTargets = document.querySelectorAll('[data-focus]');
focusTargets[focusTargets.length - 1]?.focus();

const consent = document.querySelector('#consent');
if (consent) {
  const allow = consent.querySelector('[value="allow"]');
  const decline = consent.querySelector('[value="decline"]');
  const fieldset = consent.querySelector('fieldset');
  const status = consent.querySelector('#decision-status');
  const resolve = consent.querySelector('#resolve-decision');
  const update = () => { allow.disabled = !consent.querySelector('input:checked'); };
  consent.addEventListener('change', update);
  consent.addEventListener('submit', async event => {
    event.preventDefault();
    if (fieldset.disabled) return;
    const body = new URLSearchParams(new FormData(consent, event.submitter));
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
