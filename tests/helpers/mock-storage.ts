export interface MockLocalStorage {
  map: Map<string, string>;
  restore: () => void;
}

/** Installs a Map-backed localStorage stand-in on `globalThis`. */
export function installMockLocalStorage(initial: Record<string, string> = {}): MockLocalStorage {
  const globals = globalThis as Record<string, unknown>;
  const prevStorage = globals['localStorage'];
  const map = new Map<string, string>(Object.entries(initial));
  globals['localStorage'] = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
  return {
    map,
    restore: () => {
      if (prevStorage === undefined) delete globals['localStorage'];
      else globals['localStorage'] = prevStorage;
    },
  };
}
