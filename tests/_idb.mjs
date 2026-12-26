// The part of IndexedDB that src/lib/big-copies.ts uses, in memory. `rows` outlives a re-import of the module, as the
// real store outlives a closed app.
export const tables = new Map();

globalThis.IDBKeyRange = { bound: (lower, upper) => ({ has: (k) => k >= lower && k <= upper }) };

const request = (run) => {
  const rq = { result: undefined, error: null, onsuccess: null, onerror: null };
  setTimeout(() => {
    rq.result = run();
    rq.onsuccess?.();
  }, 0);
  return rq;
};

const objectStore = (name) => {
  const rows = tables.get(name);
  return {
    get: (key) => request(() => structuredClone(rows.get(key))),
    getAll: () => request(() => structuredClone([...rows.values()])),
    put: (row) => request(() => void rows.set(row.url, structuredClone(row))),
    clear: () => request(() => rows.clear()),
    delete: (key) => request(() => {
      for (const k of [...rows.keys()]) if (typeof key === "string" ? k === key : key.has(k)) rows.delete(k);
    }),
  };
};

globalThis.indexedDB = {
  open() {
    const rq = { result: { createObjectStore: (n) => tables.set(n, new Map()), transaction: () => ({ objectStore }) } };
    setTimeout(() => {
      if (!tables.size) rq.onupgradeneeded?.();
      rq.onsuccess?.();
    }, 0);
    return rq;
  },
};
