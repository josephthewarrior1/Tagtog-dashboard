(() => {
  'use strict';
  const form = document.querySelector('#logout-form');
  const submit = document.querySelector('#logout-submit');
  const status = document.querySelector('#logout-status');
  const error = document.querySelector('#logout-error');
  const officeParams = new URLSearchParams(location.search).getAll('office');
  const officeId = officeParams.length === 1 && /^[1-9]\d{0,15}$/.test(officeParams[0]) ? Number(officeParams[0]) : null;
  const nextOfficeLogin = Number.isSafeInteger(officeId) ? '/login?office=' + officeId : null;
  let session;
  let portalOnly;
  fetch('/api/session', {credentials:'same-origin',cache:'no-store',signal:AbortSignal.timeout(15000)})
    .then(async response => {
      if (response.status === 401) { location.replace(nextOfficeLogin || '/login'); return; }
      if (!response.ok) throw new Error('Unable to check your session. Reload this page to try again.');
      session = await response.json();
      if (typeof session.csrfToken !== 'string') throw new Error('Reload this page to confirm sign-out.');
      portalOnly = session.hasWorkspaceApplications === false;
      document.querySelector('#logout-eyebrow').textContent = portalOnly ? 'TAGTOG' : 'YOUR CONNECTED WORKSPACE';
      document.querySelector('#signout-title').textContent = portalOnly ? 'Sign out of TAGTOG?' : 'Sign out everywhere?';
      document.querySelector('#logout-intro').textContent = portalOnly
        ? 'This ends your TAGTOG session.'
        : 'This ends your TAGTOG, CRM, PMS, and EMS sessions. Your saved work remains available when you sign in again.';
      submit.textContent = portalOnly ? 'Keluar dari TAGTOG' : 'Keluar dari semua aplikasi';
      if (session.browserLogout) {
        document.querySelector('#logout-all-choice').hidden = false;
        const all = document.querySelector('#logout-all');
        const showScope = () => {
          document.querySelector('#signout-title').textContent = all.checked ? 'Keluar di semua perangkat?' : 'Keluar dari TAGTOG?';
          document.querySelector('#logout-intro').textContent = all.checked
            ? 'Kamu akan keluar dari TAGTOG dan aplikasi yang terhubung di semua perangkat.'
            : 'Aplikasi yang dibuka dari sesi ini ikut keluar. Perangkat lain tetap masuk.';
          submit.textContent = all.checked ? 'Keluar di semua perangkat' : 'Keluar';
        };
        all.addEventListener('change',showScope);
        showScope();
      }
      status.textContent = session.user.fullName || session.user.email || 'Signed in';
      submit.disabled = false;
    }).catch(problem => { error.textContent=problem.message;error.hidden=false;status.textContent=''; });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!session || submit.disabled) return;
    submit.disabled=true;error.hidden=true;status.textContent=portalOnly?'Signing out of TAGTOG…':'Signing out of all workspaces…';
    try {
      const here=session.browserLogout && !document.querySelector('#logout-all').checked;
      if (session.browserLogout) {
        document.querySelector('#logout-all').disabled=true;
        status.textContent=here?'Menutup sesi ini…':'Menutup semua sesi…';
      }
      const response=await fetch(here?'/api/auth/logout-browser':'/api/auth/logout',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-CSRF-Token':session.csrfToken},body:'{}',signal:AbortSignal.timeout(20000)});
      const body=await response.json().catch(()=>null);
      if (!response.ok) throw new Error(body?.error?.message || 'Sign-out could not be confirmed.');
      const companyId=session.user?.company?.id;
      const loginPath=Number.isSafeInteger(companyId) && companyId>0 && session.officeLoginPath==='/login?office='+companyId &&
        body?.loginPath===session.officeLoginPath ? body.loginPath : '/login';
      location.replace(nextOfficeLogin || loginPath);
    } catch(problem) {
      if (session.browserLogout) document.querySelector('#logout-all').disabled=false;
      error.textContent=problem.message;error.hidden=false;status.textContent='';submit.disabled=false;
    }
  });
})();
