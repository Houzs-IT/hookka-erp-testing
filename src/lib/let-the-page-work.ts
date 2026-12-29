/**
 * Lets the page paint and answer clicks between two pieces of long work (many documents,
 * many codes). Not a timer: those wait up to a second in a hidden tab.
 */
export function letThePageWork(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); resolve(); };
    port2.postMessage(0);
  });
}
