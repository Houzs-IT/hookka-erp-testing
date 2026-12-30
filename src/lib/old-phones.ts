// The calls that iOS 15.0 to 15.3 does not have and that are used all over the screens (or inside libraries).
// Imported first by main.tsx. Everything else iOS 15 lacks is kept out of src/ by tests/phone-old-ios.test.mjs.

if (typeof crypto !== "undefined" && typeof crypto.randomUUID !== "function") {
  crypto.randomUUID = () => {
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  };
}

if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout !== "function") {
  AbortSignal.timeout = (ms: number) => {
    const c = new AbortController();
    window.setTimeout(() => c.abort(), ms);
    return c.signal;
  };
}
