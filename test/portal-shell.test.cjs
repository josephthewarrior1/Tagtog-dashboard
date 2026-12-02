'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');

test('EMS settings keep the clone shortcut when only legacy settings are available', () => {
  const nav = {
    hidden: true,
    innerHTML: '',
    querySelector(selector) {
      const markup = selector === 'details' ? '<details>' : 'href="/office/ems"';
      return this.innerHTML.includes(markup) ? {} : null;
    },
    querySelectorAll() { return []; },
    replaceChildren() { this.innerHTML = ''; },
  };
  const window = {};
  const document = {
    querySelector: selector => selector === '.application-settings-nav' ? nav : null,
    getElementById: () => null,
    querySelectorAll: () => [],
  };
  runInNewContext(readFileSync(require.resolve('../portal-shell.js'), 'utf8'), {document,window});
  const render = window.renderTagtogSettingsNavigation;
  const legacy = {officeEmsSettingsEnabled:true};
  const managesRoles = {...legacy,officeEmsRoleAdminEnabled:true};

  render(legacy, true);
  assert.equal(nav.hidden, false);
  assert.match(nav.innerHTML, /href="\/office\/ems"/);
  assert.doesNotMatch(nav.innerHTML, /<details>|\/office\/ems\/admin/);

  render(managesRoles, true);
  assert.equal(nav.hidden, false);
  assert.match(nav.innerHTML, /<details>/);
  assert.match(nav.innerHTML, /href="\/office\/ems\/admin\/roles"/);

  render(legacy, true);
  assert.match(nav.innerHTML, /href="\/office\/ems"/);
  assert.doesNotMatch(nav.innerHTML, /<details>/);

  render(legacy, false);
  assert.equal(nav.hidden, true);
  assert.equal(nav.innerHTML, '');

  render({}, true);
  assert.equal(nav.hidden, true);
});
