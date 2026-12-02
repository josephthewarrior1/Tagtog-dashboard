(() => {
  'use strict';
  const setup = document.querySelector('#password-setup');
  const status = document.querySelector('#password-setup-status');

  async function showPasswordSetup() {
    try {
      const response = await fetch('/api/session', {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: AbortSignal.timeout(15000),
      });
      if (response.status === 401) {
        location.replace('/login');
        return;
      }
      if (!response.ok) throw new Error('Akun belum bisa dimuat. Muat ulang halaman untuk mencoba lagi.');
      const session = await response.json();
      if (session.passwordChangeRequired !== true) {
        location.replace('/admin');
        return;
      }
      const form = window.createTagtogPasswordForm(setup, session, '/admin');
      form.querySelector('h2').textContent = 'Ganti password sementara';
      form.querySelector('.account-password-heading p').textContent = 'Isi password sementara, lalu buat password yang akan kamu pakai untuk masuk.';
      form.querySelector('[data-cancel-password]').hidden = true;
      setup.replaceChildren(form);
      form.querySelector('[data-autofocus]').focus({ preventScroll: true });
    } catch (error) {
      status.textContent = error.message;
      status.setAttribute('role', 'alert');
      status.classList.add('auth-error');
    }
  }

  showPasswordSetup();
})();
