(() => {
  'use strict';

  const form = document.querySelector('#activation-form');
  const title = document.querySelector('#activation-title');
  const intro = document.querySelector('#activation-intro');
  const email = document.querySelector('#activation-email');
  const code = document.querySelector('#activation-code');
  const password = document.querySelector('#activation-password');
  const toggle = document.querySelector('#activation-password-toggle');
  const submit = document.querySelector('#activation-submit');
  const error = document.querySelector('#activation-error');
  const login = document.querySelector('#activation-login');

  toggle.addEventListener('click', () => {
    const show = password.type === 'password';
    password.type = show ? 'text' : 'password';
    toggle.setAttribute('aria-pressed', String(show));
    toggle.setAttribute('aria-label', show ? 'Sembunyikan password' : 'Tampilkan password');
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    error.hidden = true;
    submit.disabled = true;
    submit.textContent = 'Mengaktifkan…';
    form.setAttribute('aria-busy', 'true');
    try {
      const response = await fetch('/api/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.value.trim(), code: code.value.trim(), password: password.value }),
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000)
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || result?.activated !== true) {
        error.textContent = result?.error?.message || 'Aktivasi sedang tidak tersedia. Coba lagi sebentar.';
        error.hidden = false;
        return;
      }
      form.reset();
      password.type = 'password';
      form.hidden = true;
      title.textContent = 'Akun sudah aktif';
      intro.textContent = 'Masuk dengan email kerja dan password yang baru dibuat.';
      login.textContent = 'Masuk ke TAGTOG';
      login.href = '/login?workspace=pms';
      title.focus();
    } catch {
      error.textContent = 'Aktivasi sedang tidak tersedia. Coba lagi sebentar.';
      error.hidden = false;
    } finally {
      submit.disabled = false;
      submit.textContent = 'Aktifkan akun';
      form.setAttribute('aria-busy', 'false');
    }
  });
})();
