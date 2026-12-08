import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { findOwningModule } from './module-layout.ts';

describe('module-layout', () => {
  test('maps exact and split test names to the owning runtime module', () => {
    const modules = ['sponsorblock', 'sponsorblock-actions', 'clock'];
    assert.equal(findOwningModule('clock', modules), 'clock');
    assert.equal(findOwningModule('sponsorblock-actions', modules), 'sponsorblock-actions');
    assert.equal(findOwningModule('sponsorblock-actions-extra', modules), 'sponsorblock-actions');
    assert.equal(findOwningModule('sponsorblocker', modules), null);
    assert.equal(findOwningModule('unknown-extra', modules), null);
  });
});
