// The site's key-value store (SESSION_CACHE) as a Map, with the four ways of reading a value.
const enc = new TextEncoder();
const dec = new TextDecoder();

export function mapKv() {
  const held = new Map();
  const as = (entry, type) => {
    if (!entry) return null;
    const t = typeof type === "object" ? type?.type : type;
    if (t === "stream") return new Response(entry.bytes).body;
    if (t === "arrayBuffer") return entry.bytes.slice().buffer;
    const text = dec.decode(entry.bytes);
    return t === "json" ? JSON.parse(text) : text;
  };
  return {
    held,
    get: async (key, type) => as(held.get(key), type),
    getWithMetadata: async (key, type) => ({ value: as(held.get(key), type), metadata: held.get(key)?.metadata ?? null }),
    async put(key, value, options) {
      held.set(key, { bytes: typeof value === "string" ? enc.encode(value) : new Uint8Array(value).slice(), metadata: options?.metadata ?? null });
    },
    delete: async (key) => void held.delete(key),
  };
}

const through = async (bytes, stream) => new Uint8Array(await new Response(new Response(bytes).body.pipeThrough(stream)).arrayBuffer());
/** The text of a value stored as gzip, and back. */
export const unzip = async (bytes) => dec.decode(await through(bytes, new DecompressionStream("gzip")));
export const zip = (text) => through(enc.encode(text), new CompressionStream("gzip"));
