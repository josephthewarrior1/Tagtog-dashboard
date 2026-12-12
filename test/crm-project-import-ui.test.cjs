'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = name => readFileSync(path.join(__dirname, '..', name), 'utf8');
const html = read('crm-project-import.html'), script = read('crm-project-import.js');
const projects = [
  { id: 4, name: 'Pertemuan', addOn: 'Telemarketing', dateStart: null, dateEnd: null },
  { id: 8, name: 'Pertemuan', addOn: 'WhatsApp', dateStart: '2026-12-22', dateEnd: '2026-12-23' },
];
const response = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });
const list = (items = projects) => response({ companyId: 7, projects: items, csrfToken: 'csrf-fixture' });
const preview = (extra = {}) => response({ companyId: 7, project: { ...projects[1], name: 'Nama terbaru di PMS', addOn: 'WhatsApp + Telemarketing' },
  destination: 'PARTICIPANT', action: 'CREATE', eventId: null, previewToken: 'token-1',
  expiresAt: new Date(Date.now() + 60000).toISOString(), ...extra });
const imported = (action = 'CREATE') => response({ companyId: 7, projectId: 8, destination: 'PARTICIPANT', action, eventId: 12 });

async function picker(replies) {
  const elements = new Map(), calls = [], messages = [];
  for (const match of html.matchAll(/<[^>]+\bid="([\w-]+)"[^>]*>/g)) {
    elements.set(match[1], { hidden: /\bhidden\b/.test(match[0]), disabled: /\bdisabled\b/.test(match[0]),
      textContent: '', value: '', dataset: {}, options: [], focus() {}, add(item) { this.options.push(item); },
      replaceChildren(...items) { this.options = items; this.value = ''; } });
  }
  const el = id => { assert.ok(elements.has(id), 'missing HTML control ' + id); return elements.get(id); };
  const window = { parent: { postMessage(message, target) { messages.push({ ...message, target }); } } };
  vm.runInNewContext(script, {
    location: { search: '?crmClientId=crm-local' }, URLSearchParams, AbortSignal, window,
    document: { getElementById: el, querySelector: () => ({ content: 'https://crm.example.test' }) },
    Option: class { constructor(text, value) { Object.assign(this, { text, value }); } },
    setTimeout: (...args) => setTimeout(...args).unref(), clearTimeout,
    fetch: async (route, init) => {
      calls.push({ route, method: init.method || 'GET', body: init.body && JSON.parse(init.body), csrf: init.headers['X-CSRF-Token'] });
      assert.ok(replies.length, 'unexpected request ' + route);
      return replies.shift()();
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  function select(id) {
    el('project').value = String(id);
    el('project-form').onchange();
    el('database').value = 'PARTICIPANT';
    el('project-form').onchange();
  }
  return { el, select, calls, messages, review: () => el('project-form').onsubmit({ preventDefault() {} }), apply: () => el('apply').onclick() };
}

test('choosing one of two same-name projects previews authoritative dates, then confirms only that project', async () => {
  let finish;
  const ui = await picker([list, preview, () => new Promise(resolve => { finish = resolve; })]);
  assert.deepEqual(ui.el('project').options.map(option => option.text), ['Pilih proyek', 'Pertemuan · Telemarketing · #4', 'Pertemuan · WhatsApp · #8']);
  assert.equal(ui.el('preview').disabled, true);
  ui.select(8);
  assert.equal(ui.calls.length, 1);
  await ui.review();
  assert.equal(ui.el('review').hidden, false);
  assert.equal(ui.el('project-name').textContent, 'Nama terbaru di PMS');
  assert.equal(ui.el('project-addon').textContent, 'WhatsApp + Telemarketing');
  assert.equal(ui.el('date-start').textContent, '22 Desember 2026');
  assert.equal(ui.el('date-end').textContent, '23 Desember 2026');
  assert.equal(ui.el('database-name').textContent, 'Database Peserta');
  assert.deepEqual(ui.calls[1], { route: '/api/project-import/preview', method: 'POST', csrf: 'csrf-fixture',
    body: { crmClientId: 'crm-local', projectId: 8, destination: 'PARTICIPANT' } });
  const pending = ui.apply();
  await ui.apply();
  assert.deepEqual(ui.calls[2], { route: '/api/project-import/apply', method: 'POST', csrf: 'csrf-fixture', body: { previewToken: 'token-1' } });
  assert.equal(ui.calls.length, 3);
  finish(imported());
  await pending;
  assert.equal(ui.el('apply').disabled, true);
  assert.deepEqual(ui.messages.filter(m => m.type.endsWith('.completed')), [
    { type: 'tagtog.crm-project-import.completed', crmEventId: 12, target: 'https://crm.example.test' },
  ]);
});

test('changing the selection discards its preview, and a changed or malformed target cannot be confirmed', async () => {
  const ui = await picker([list, preview, preview]);
  ui.select(8);
  await ui.review();
  ui.select(4);
  assert.equal(ui.el('review').hidden, true);
  await ui.apply();
  assert.equal(ui.calls.length, 2);
  await ui.review(); // simulated upstream still returns project 8
  assert.equal(ui.el('apply').disabled, true);
  assert.match(ui.el('notice').textContent, /diverifikasi/);
  assert.equal(ui.messages.length, 0);
});

test('missing access and empty projects offer a reload and never permit confirmation', async () => {
  const ui = await picker([() => response({}, 403), () => list([])]);
  assert.match(ui.el('notice').textContent, /izin impor di CRM dan paket PMS/);
  assert.equal(ui.el('reload').hidden, false);
  await ui.el('reload').onclick();
  assert.match(ui.el('notice').textContent, /Pilih dan simpan add-on pada proyek di PMS/);
  assert.match(ui.el('notice').textContent, /Admin PMS memeriksa akses/);
  assert.equal(ui.el('project').disabled, true);
  assert.equal(ui.el('preview').disabled, true);
  await ui.apply();
  assert.equal(ui.calls.length, 2);
});

test('an uncertain result requires a fresh preview and can open an already-imported event', async () => {
  const ui = await picker([list, preview, () => { throw new Error('Terputus.'); },
    () => preview({ action: 'EXISTING', eventId: 12, previewToken: 'token-2' }), () => imported('EXISTING')]);
  ui.select(8);
  await ui.review();
  await ui.apply();
  await ui.apply();
  assert.equal(ui.calls.length, 3);
  assert.equal(ui.messages.some(m => m.type.endsWith('.completed')), false);
  assert.match(ui.el('notice').textContent, /Tinjau kembali proyek/);
  await ui.review();
  assert.equal(ui.el('apply').textContent, 'Buka event CRM');
  await ui.apply();
  assert.equal(ui.calls[4].body.previewToken, 'token-2');
  assert.equal(ui.messages.filter(m => m.type.endsWith('.completed')).length, 1);
});

test('a PMS preview with an unassigned project add-on cannot be confirmed', async () => {
  const ui = await picker([list, () => preview({ project: { ...projects[1], addOn: ' - ' } })]);
  ui.select(8);
  await ui.review();
  assert.equal(ui.el('apply').disabled, true);
  assert.equal(ui.el('review').hidden, true);
  await ui.apply();
  assert.equal(ui.calls.length, 2);
});
