import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { getLocalStorage } from '../../mods/utils/storage.ts';

describe('getLocalStorage', () => {
  test('returns the global localStorage when defined, null when missing or unreadable', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevDesc = Object.getOwnPropertyDescriptor(globals, 'localStorage');

    t.after(() => {
      if (prevDesc) Object.defineProperty(globals, 'localStorage', prevDesc);
      else delete globals['localStorage'];
    });

    // Defined: returns the storage object itself.
    const store = new Map<string, string>();
    const mockStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };
    globals['localStorage'] = mockStorage;
    assert.equal(getLocalStorage(), mockStorage);

    // Missing: returns null.
    delete globals['localStorage'];
    assert.equal(getLocalStorage(), null);

    // Unreadable (throwing getter): returns null.
    Object.defineProperty(globals, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });
    assert.equal(getLocalStorage(), null);
  });
});
