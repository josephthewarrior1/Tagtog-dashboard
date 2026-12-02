(() => {
  'use strict';

  const lock = '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>';
  const eye = '<path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6-10-6-10-6Z"/><circle cx="12" cy="12" r="2.5"/>';
  const eyeOff = '<path d="m3 3 18 18M10.6 6.1C17.8 5.2 22 12 22 12a15 15 0 0 1-2.1 2.6M6.4 7.8A16 16 0 0 0 2 12s3.6 6 10 6a10.9 10.9 0 0 0 4.2-.8"/>';
  const svg = paths => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const encoder = new TextEncoder();
  const maxPasswordBytes = 72;
  const field = (name, label, autocomplete, details = '') => `
    <div class="account-password-field">
      <div class="account-password-label">
        <label for="${name}">${label}<span aria-hidden="true">*</span></label>
        ${name === 'confirm-password' ? '<button class="account-password-clear" type="button" hidden>Kosongkan<span class="password-sr-only"> konfirmasi</span></button>' : ''}
      </div>
      <div class="account-password-input">
        <input id="${name}" name="${name}" type="password" autocomplete="${autocomplete}" required ${details}>
        <button class="account-password-reveal" type="button" aria-label="Tampilkan ${label.toLowerCase()}" aria-controls="${name}" aria-pressed="false">${svg(eye)}</button>
      </div>
    </div>`;

  window.createTagtogPasswordForm = function (dialog, session, returnTo) {
    const form = document.createElement('form');
    form.className = 'account-password-form';
    form.noValidate = true;
    form.innerHTML = `
      <div class="account-password-heading">
        <span class="account-password-lock">${svg(lock)}</span>
        <div>
          <h2>Ubah password</h2>
          <p>Setelah disimpan, kamu akan masuk lagi.</p>
        </div>
      </div>
      ${field('current-password', 'Password saat ini', 'current-password', 'data-autofocus')}
      ${field('new-password', 'Password baru', 'new-password', 'minlength="12" aria-describedby="password-requirements"')}
      ${field('confirm-password', 'Konfirmasi password baru', 'new-password')}
      <div class="account-password-requirements" id="password-requirements">
        <div class="account-password-meter" aria-hidden="true"><span></span><span></span><span></span></div>
        <p class="account-password-status" aria-live="polite">Syarat password baru</p>
        <ul class="account-password-checks">
          <li><span class="account-password-check" aria-hidden="true"></span>Minimal 12 karakter</li>
          <li><span class="account-password-check" aria-hidden="true"></span>Berbeda dari password saat ini</li>
          <li><span class="account-password-check" aria-hidden="true"></span>Konfirmasi cocok</li>
        </ul>
      </div>
      <p id="password-error" class="account-password-error" role="alert" hidden></p>
      <div class="account-password-actions">
        <button class="secondary-button" type="button" data-cancel-password>Batal</button>
        <button class="primary-button" type="submit">Simpan password</button>
      </div>`;
    form.querySelector('h2').id = dialog.getAttribute('aria-labelledby');
    const current = form.elements.namedItem('current-password');
    const next = form.elements.namedItem('new-password');
    const confirm = form.elements.namedItem('confirm-password');
    const inputs = [current, next, confirm];
    const reveals = [...form.querySelectorAll('.account-password-reveal')];
    const clear = form.querySelector('.account-password-clear');
    const cancel = form.querySelector('[data-cancel-password]');
    const save = form.querySelector('[type=submit]');
    const error = form.querySelector('[role=alert]');
    const status = form.querySelector('.account-password-status');
    const checks = [...form.querySelectorAll('.account-password-checks li')];
    const bars = [...form.querySelectorAll('.account-password-meter span')];
    let invalidField;

    function setVisibility(input, button, visible) {
      input.type = visible ? 'text' : 'password';
      button.setAttribute('aria-pressed', String(visible));
      button.innerHTML = svg(visible ? eyeOff : eye);
    }

    function passwordChecks() {
      return [
        next.value.trim().length > 0 && next.value.length >= 12,
        current.value.length > 0 && next.value.length > 0 && current.value !== next.value,
        confirm.value.length > 0 && confirm.value === next.value,
      ];
    }

    function updateChecks() {
      const passed = passwordChecks();
      const count = passed.filter(Boolean).length;
      const tooLong = encoder.encode(next.value).length > maxPasswordBytes;
      checks.forEach((item, index) => item.classList.toggle('is-met', passed[index]));
      bars.forEach((bar, index) => bar.classList.toggle('is-met', index < count));
      form.dataset.rules = String(count);
      form.toggleAttribute('data-password-too-long', tooLong);
      let message = next.value ? `${count} dari ${checks.length} syarat terpenuhi` : 'Syarat password baru';
      if (tooLong) message = 'Password baru terlalu panjang. Coba pendekkan.';
      if (status.textContent !== message) status.textContent = message;
      clear.hidden = confirm.value.length === 0;
    }

    function clearError() {
      if (invalidField) {
        invalidField.removeAttribute('aria-invalid');
        if (invalidField === next) invalidField.setAttribute('aria-describedby', 'password-requirements');
        else invalidField.removeAttribute('aria-describedby');
        invalidField = null;
      }
      error.hidden = true;
    }

    function showError(message, input) {
      clearError();
      error.textContent = message;
      error.hidden = false;
      if (input) {
        invalidField = input;
        input.setAttribute('aria-invalid', 'true');
        input.setAttribute('aria-describedby', input === next ? 'password-requirements password-error' : 'password-error');
        input.focus();
      }
    }

    reveals.forEach((button, index) => {
      button.addEventListener('click', () => {
        setVisibility(inputs[index], button, inputs[index].type === 'password');
      });
    });
    form.addEventListener('input', () => {
      clearError();
      updateChecks();
    });
    clear.addEventListener('click', () => {
      confirm.value = '';
      setVisibility(confirm, reveals[2], false);
      clearError();
      updateChecks();
      confirm.focus();
    });
    cancel.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => {
      form.reset();
      inputs.forEach((input, index) => setVisibility(input, reveals[index], false));
      clearError();
      updateChecks();
    }, { once: true });

    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled) return;
      clearError();
      const [longEnough, different, confirmed] = passwordChecks();
      if (!current.value.trim()) return showError('Masukkan password saat ini.', current);
      if (encoder.encode(current.value).length > maxPasswordBytes) return showError('Password saat ini terlalu panjang. Periksa kembali isinya.', current);
      if (!longEnough) return showError('Password baru harus memiliki minimal 12 karakter.', next);
      if (encoder.encode(next.value).length > maxPasswordBytes) {
        updateChecks();
        next.focus();
        return;
      }
      if (!different) return showError('Gunakan password baru yang berbeda.', next);
      if (!confirmed) return showError('Konfirmasi harus sama dengan password baru.', confirm);

      save.disabled = true;
      form.setAttribute('aria-busy', 'true');
      inputs.forEach((input, index) => {
        input.readOnly = true;
        setVisibility(input, reveals[index], false);
      });
      const auxiliaryButtons = [...reveals, clear, cancel];
      auxiliaryButtons.forEach(button => { button.disabled = true; });
      try {
        const response = await fetch('/api/me/password', {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          signal: AbortSignal.timeout(20000),
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken },
          body: JSON.stringify({ currentPassword: current.value, newPassword: next.value })
        });
        const data = await response.json().catch(() => null);
        if (!response.ok) {
          if (data?.error?.code === 'CURRENT_PASSWORD_INVALID') {
            return showError('Password saat ini salah.', current);
          }
          throw new Error(response.status === 401 ? 'Sesi berakhir. Masuk lagi untuk mengubah password.'
            : data?.error?.message || 'Password belum dapat diubah. Coba lagi.');
        }
        if (data?.passwordChanged !== true) throw new Error('Perubahan password belum dapat dikonfirmasi.');
        form.reset();
        try { sessionStorage.setItem('tagtog:password-changed', '1'); } catch {}
        const login = new URL('/login', location.origin);
        login.searchParams.set('returnTo', returnTo);
        if (session.signInWorkspace === 'pms') login.searchParams.set('workspace', 'pms');
        const companyId = session.user?.company?.id;
        if (Number.isSafeInteger(companyId) && companyId>0 && session.officeLoginPath==='/login?office='+companyId &&
            data.loginPath===session.officeLoginPath) login.searchParams.set('office', companyId);
        location.replace(login.pathname + login.search);
      } catch (failure) {
        showError(failure instanceof TypeError || failure?.name === 'TimeoutError'
          ? 'Portal belum dapat mengonfirmasi perubahan password. Coba lagi.'
          : failure.message);
      } finally {
        current.value = '';
        inputs.forEach(input => { input.readOnly = false; });
        auxiliaryButtons.forEach(button => { button.disabled = false; });
        save.disabled = false;
        form.removeAttribute('aria-busy');
        updateChecks();
      }
    });
    return form;
  };
})();
