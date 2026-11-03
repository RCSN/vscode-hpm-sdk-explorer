'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { LanguagePreference, STORAGE_KEY } = require('../src/language-preference');
const { resolveLanguage } = require('../media/i18n');

function fixture({ registered = true, explicit = null, settingsFailure = false, storageFailure = false } = {}) {
  const storage = new Map(); const writes = [];
  const context = { globalState: { get: key => storage.get(key), async update(key, value) { if (storageFailure) throw new Error('storage unavailable'); storage.set(key, value); } } };
  const settings = { inspect: () => registered ? { defaultValue: 'auto', globalValue: explicit ?? undefined } : undefined,
    async update(key, value, target) { writes.push({ key, value, target }); if (!registered || settingsFailure) throw new Error('configuration is not registered'); explicit = value; } };
  const vscode = { ConfigurationTarget: { Global: 1 }, workspace: { getConfiguration: () => settings } };
  return { context, vscode, storage, writes, preference: new LanguagePreference(context, vscode),
    register: () => { registered = true; }, edit: value => { explicit = value; } };
}

test('a fresh user follows VS Code automatically with or without configuration registration', () => {
  for (const registered of [true, false]) {
    const f = fixture({ registered });
    assert.equal(f.preference.read(), 'auto');
    assert.equal(resolveLanguage(f.preference.read(), 'zh-cn'), 'zh-cn');
    assert.equal(resolveLanguage(f.preference.read(), 'en'), 'en');
    assert.equal(resolveLanguage(f.preference.read(), 'ja'), 'en');
    assert.equal(f.writes.length, 0); assert.equal(f.storage.size, 0);
  }
});

test('an unregistered language setting never receives a write and the choice persists after restart', async () => {
  const f = fixture({ registered: false });
  let applied;
  const result = await f.preference.set('en', () => { applied = f.preference.read(); });
  assert.equal(applied, 'en'); assert.equal(result.mirrored, false); assert.equal(result.error, undefined);
  assert.equal(f.writes.length, 0);
  assert.equal(new LanguagePreference(f.context, f.vscode).read(), 'en');
  await f.preference.set('zh-cn'); assert.equal(f.preference.read(), 'zh-cn');
  await f.preference.set('auto'); assert.equal(f.preference.read(), 'auto');
});

test('a choice made before registration survives later schema registration', async () => {
  const f = fixture({ registered: false });
  await f.preference.set('en'); f.register();
  assert.equal(new LanguagePreference(f.context, f.vscode).read(), 'en');
  await f.preference.set('zh-cn');
  assert.deepEqual(f.writes, [{ key: 'language', value: 'zh-cn', target: 1 }]);
  assert.equal(f.preference.read(), 'zh-cn');
});

test('registered settings mirror the choice and external edits and resets remain effective', async () => {
  const f = fixture(); await f.preference.set('en');
  assert.equal(f.preference.read(), 'en'); assert.equal(f.storage.get(STORAGE_KEY).seenConfiguration, 'en');
  f.edit('zh-cn'); assert.equal(f.preference.read(), 'zh-cn');
  f.edit(null); assert.equal(f.preference.read(), 'auto');
});

test('legacy explicit settings are respected before a preference exists', () => {
  const f = fixture({ explicit: 'zh-cn' }); assert.equal(f.preference.read(), 'zh-cn');
});

test('a settings write failure does not fail a successfully persisted language change', async () => {
  const f = fixture({ settingsFailure: true });
  let applied = false;
  const result = await f.preference.set('en', () => { applied = true; });
  assert.equal(applied, true); assert.equal(f.preference.read(), 'en');
  assert.equal(result.mirrored, false); assert.match(result.error, /not registered/);
  assert.equal(new LanguagePreference(f.context, f.vscode).read(), 'en');
});

test('a global storage failure is reported without pretending the preference was saved', async () => {
  const f = fixture({ storageFailure: true }); let applied = false;
  await assert.rejects(f.preference.set('en', () => { applied = true; }), /storage unavailable/);
  assert.equal(applied, false); assert.equal(f.writes.length, 0);
});
