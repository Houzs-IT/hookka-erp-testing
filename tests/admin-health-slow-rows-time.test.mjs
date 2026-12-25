// ---------------------------------------------------------------------------
// admin-health-slow-rows-time.test.mjs — the slow-request and slow-SQL panels
// say WHEN, and a failed read is not shown as "nothing was slow".
//
// On production /long-tasks answered 200 with [] while /slow-sql listed 77 s
// statements in the same window: withAe turns a refused query into null and the
// route turned null into []. The stub refuses the two shapes only that query
// used (a bare `timestamp` column, ORDER BY a raw doubleN) and answers the
// shapes the working panels use. It does not claim to know which one
// Analytics Engine refused.
// ---------------------------------------------------------------------------
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { Hono } from 'hono';

try {
  register('tsx/esm', pathToFileURL('./'));
} catch {
  // Native type-stripping handles it on newer Node.
}
register('./tests/_alias-loader.mjs', pathToFileURL('./'));

const src = (p) => pathToFileURL(resolve(process.cwd(), p)).href;
const { default: adminHealthApp } = await import(src('src/api/routes/admin-health.ts'));

const ENV = { ERP_METRICS: {}, CF_ACCOUNT_ID: 'acc', AE_QUERY_TOKEN: 'test' };
const json = (rows) => new Response(JSON.stringify({ data: rows }), { status: 200 });
const refused = () => new Response('Input was invalid', { status: 422 });

async function get(path, answer) {
  const realFetch = globalThis.fetch;
  const realWarn = console.warn;
  globalThis.fetch = async (_url, init) => answer(String(init.body));
  console.warn = () => {};
  try {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('orgId', 'hookka');
      c.set('userId', 'u-1');
      c.set('userRole', 'SUPER_ADMIN');
      await next();
    });
    app.route('/', adminHealthApp);
    const res = await app.request(path, undefined, ENV);
    assert.equal(res.status, 200);
    return await res.json();
  } finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
  }
}

test('long-tasks returns the slow requests with their times', async () => {
  const body = await get('/long-tasks?range=24h', (sql) => {
    const bareTimestamp = /SELECT[\s\S]*,\s*timestamp\s+FROM/i.test(sql);
    if (bareTimestamp || /ORDER BY double\d/i.test(sql)) return refused();
    return json([
      { route: '/api/dashboard/overview/missed-target', status: '200', trace: '', dur: 25255.4, dbDur: 25249, lastTs: '2026-12-24 10:49:12' },
    ]);
  });
  assert.deepEqual(body.data, [
    { route: '/api/dashboard/overview/missed-target', status: '200', trace: '', dur: 25255, dbDur: 25249, timestamp: '2026-12-24 10:49:12' },
  ]);
  assert.equal(body.unavailable, false);
});

test('long-tasks says so when the read failed', async () => {
  const body = await get('/long-tasks', refused);
  assert.deepEqual(body.data, []);
  assert.equal(body.unavailable, true);
});

const ALTER = 'ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS production_order_id TEXT';
const raw = [
  { route: '/api/a', op: 'run', sqlSnippet: ALTER, dur: 9893, rowsRead: 0 },
  { route: '/api/a', op: 'run', sqlSnippet: ALTER, dur: 25255, rowsRead: 0 },
];
const isTimesQuery = (sql) => /MAX\(timestamp\)/i.test(sql);

test('slow-sql says when each statement was last slow', async () => {
  const body = await get('/slow-sql', (sql) =>
    json(isTimesQuery(sql)
      ? [
          { route: '/api/b', op: 'run', sqlSnippet: ALTER, lastTs: '2026-12-25 01:00:00' },
          { route: '/api/a', op: 'run', sqlSnippet: ALTER, lastTs: '2026-12-24 10:49:12' },
        ]
      : raw));
  assert.equal(body.data.length, 1);
  assert.equal(body.data[0].hits, 2);
  assert.equal(body.data[0].lastSeen, '2026-12-24 10:49:12');
});

test('slow-sql still lists the statements when only the times cannot be read', async () => {
  const body = await get('/slow-sql', (sql) => (isTimesQuery(sql) ? refused() : json(raw)));
  assert.equal(body.data[0].p95, 25255);
  assert.equal(body.data[0].lastSeen, '');
});
