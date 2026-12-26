// Postgres asked the way node:sqlite is asked: the call waits for the answer.
// The test factories prepare and inspect their rows like that. The app itself
// never comes through here, it gets its own adapter (see _pg-d1.mjs).
import { MessageChannel, Worker, receiveMessageOnPort } from "node:worker_threads";

let line = null;
function started() {
  if (line) return line;
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL("./_sync-worker.mjs", import.meta.url), { workerData: { port: port2, flag }, transferList: [port2], execArgv: [] });
  worker.unref();
  port1.unref();
  return (line = { flag, port1 });
}

function ask(message) {
  const { flag, port1 } = started();
  Atomics.store(flag, 0, 0);
  port1.postMessage(message);
  // The wake-up of the answer before can still arrive here: only the flag counts.
  while (Atomics.load(flag, 0) === 0) {
    if (Atomics.wait(flag, 0, 0, 60_000) === "timed-out") throw new Error(`no answer from Postgres: ${message.text?.slice(0, 200)}`);
  }
  const out = receiveMessageOnPort(port1).message;
  if (out.failed) throw Object.assign(new Error(`${out.error}${out.detail ? ` (${out.detail})` : ""} :: ${message.text.replace(/\s+/g, " ").slice(0, 300)}`), { code: out.code });
  return out;
}

export const runSync = (database, text) => ask({ database, text });
export const closeSync = (database) => ask({ database, close: true, text: "" });
