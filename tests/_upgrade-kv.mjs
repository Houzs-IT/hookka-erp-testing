// The site's key-value store with list(), for the maintenance switch.
const enc = new TextEncoder();
const dec = new TextDecoder();

export function listKv() {
  const held = new Map();
  const as = (entry, options) => {
    if (!entry) return null;
    const type = options?.type ?? options;
    if (type === "arrayBuffer") return entry.bytes.slice().buffer;
    const text = dec.decode(entry.bytes);
    return type === "json" ? JSON.parse(text) : text;
  };
  return {
    held,
    get: async (key, type) => as(held.get(key), type),
    getWithMetadata: async (key, type) => ({ value: as(held.get(key), type), metadata: held.get(key)?.metadata ?? null }),
    async put(key, value, options) {
      held.set(key, { bytes: typeof value === "string" ? enc.encode(value) : new Uint8Array(value).slice(), metadata: options?.metadata ?? null });
    },
    delete: async (key) => void held.delete(key),
    async list({ prefix }) {
      const keys = [...held.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name, metadata: held.get(name).metadata ?? undefined }));
      return { keys, list_complete: true };
    },
  };
}
