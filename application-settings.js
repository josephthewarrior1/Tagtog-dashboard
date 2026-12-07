(() => {
  'use strict';
  const view = document.querySelector('.application-settings-view');
  if (!view) return;

  const tabs = [...view.querySelectorAll('[role="tab"]')];
  if (!tabs.length) return;
  const panels = tabs.map(tab => document.getElementById(tab.getAttribute('aria-controls')));

  function select(index, focus = false) {
    const panel = panels[index];
    const frame = panel.querySelector('iframe');
    tabs.forEach((tab, i) => {
      tab.setAttribute('aria-selected', String(i === index));
      tab.tabIndex = i === index ? 0 : -1;
      panels[i].hidden = i !== index;
    });
    if (!frame.hasAttribute('src')) frame.src = frame.dataset.settingsSrc;
    if (focus) tabs[index].focus();
  }

  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => select(index));
    tab.addEventListener('keydown', event => {
      const targets = {
        ArrowRight: (index + 1) % tabs.length,
        ArrowLeft: (index + tabs.length - 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      };
      const next = targets[event.key];
      if (typeof next !== 'number') return;
      event.preventDefault();
      select(next, true);
    });
  });

  window.addEventListener('message', event => {
    if (event.data?.type !== 'tagtog-open-office-users') return;
    const frame = view.querySelector('[role="tabpanel"]:not([hidden]) iframe');
    if (!frame || event.source !== frame.contentWindow ||
        event.origin !== new URL(frame.dataset.settingsSrc).origin) return;
    location.assign('/office');
  });

  select(0);
})();
