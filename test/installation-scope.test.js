import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/db.js';
import { bindInstallationScope } from '../src/installation-scope.js';

test('a data directory binds each source once, retaining its binding while disabled', () => {
  const store = new Store(':memory:');
  try {
    bindInstallationScope(store, {});
    bindInstallationScope(store, { githubRepo: 'sample/first' });
    bindInstallationScope(store, { githubRepo: 'Sample/First' });
    bindInstallationScope(store, {});
    assert.throws(() => bindInstallationScope(store, { githubRepo: 'sample/other' }), { code: 'installation_scope_changed' });
    bindInstallationScope(store, { githubRepo: 'sample/first' });
  } finally { store.close(); }
});

test('scope binding omits credentials and does not stop credential rotation', () => {
  const store = new Store(':memory:');
  try {
    bindInstallationScope(store, { liveUsageUri: 'mongodb+srv://reader:fakepass@cluster.example.invalid/', liveUsageDb: 'demo' });
    bindInstallationScope(store, { liveUsageUri: 'mongodb+srv://reader:newfakepass@cluster.example.invalid/', liveUsageDb: 'demo' });
    assert.throws(() => bindInstallationScope(store, { liveUsageUri: 'mongodb+srv://reader:fakepass@second.example.invalid/', liveUsageDb: 'demo' }), { code: 'installation_scope_changed' });
    assert.equal(store.all("SELECT value FROM meta WHERE key LIKE 'install_scope:%'").every(row => /^[a-f0-9]{64}$/.test(row.value)), true);
  } finally { store.close(); }
});
