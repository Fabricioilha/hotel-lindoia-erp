import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';
import PocketBase from 'pocketbase';

const root = new URL('../', import.meta.url).pathname;
function loadWorker() {
  const cache = new Map();
  function load(file) {
    const filename = resolve(root, file);
    if (cache.has(filename)) return cache.get(filename).exports;
    const module = { exports: {} }; cache.set(filename, module);
    const output = ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS },
    }).outputText;
    new Function('module', 'exports', 'require', output)(module, module.exports, (name) => {
      if (name === 'pocketbase') return { __esModule: true, default: PocketBase };
      assert.ok(name.startsWith('.'), `Unexpected dependency ${name}`);
      return load(resolve(dirname(filename), `${name}.ts`));
    });
    return module.exports;
  }
  return { worker: load('cloudflare/worker.ts').default };
}
const { worker } = loadWorker();
const env = {
  POCKETBASE_URL: 'https://pb.test', POCKETBASE_SUPERUSER_EMAIL: 'technical@test.invalid',
  POCKETBASE_SUPERUSER_PASSWORD: 'test-only', ASSETS: { fetch: async () => new Response('SPA') },
};
const url = 'https://hotel.workers.dev/api/checkout';
const headers = { Authorization: 'Bearer user-token', 'Content-Type': 'application/json' };
const target = { sourceType: 'reservation', sourceId: 'r1' };
const noon = new Date('2026-11-02T15:00:00Z');
function fixture(paid = 200) {
  return {
    quartos: {
      reservations: { r1: { id: 'r1', roomId: 'room1', roomNumber: '101', guestName: 'Teste', checkInDate: '2026-11-01', checkOutDate: '2026-11-02', status: 'hospedado', channel: 'balcao', reservationAmount: 200, tax: 0, extras: [], adults: 1, children: 0 } },
      reservationIndex: {}, reservationSlots: { room1: { '2026-11-01': 'r1' } },
      rooms: { room1: { id: 'room1', number: '101', cleaningStatus: 'limpo', maintenanceStatus: 'normal' } },
    },
    financeiro: { incomes: { 'reservation-r1-initial': { id: 'reservation-r1-initial', amount: paid } }, suppressed: {} },
    recepcao: { stays: {}, roomCharges: {} }, frigobar: { operations: { sales: {} } },
  };
}
function backend(t, { state = fixture(), role = 'admin', conflicts = 0, failure = false } = {}) {
  const calls = []; let commits = 0; let revision = 1;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input); const method = init?.method ?? 'GET';
    assert.equal(url.origin, env.POCKETBASE_URL, 'All server traffic must go directly to PocketBase');
    calls.push({ path: url.pathname, method, headers: new Headers(init?.headers) });
    if (url.pathname === '/api/hotel/me') {
      if (role === 'invalid') return Response.json({ message: 'Unauthorized' }, { status: 401 });
      assert.equal(new Headers(init.headers).get('Authorization'), 'user-token');
      return Response.json({ id: 'employee', role });
    }
    if (url.pathname === '/api/collections/_superusers/auth-with-password') {
      assert.deepEqual(JSON.parse(init.body), { identity: env.POCKETBASE_SUPERUSER_EMAIL, password: env.POCKETBASE_SUPERUSER_PASSWORD });
      return Response.json({ token: 'super-token', record: { id: 'technical' } });
    }
    if (failure) return Response.json({ message: 'Unavailable' }, { status: 503 });
    if (url.pathname === '/api/hotel/state') {
      const authorization = new Headers(init.headers).get('Authorization');
      assert.ok(authorization === 'super-token' || (role === 'admin' && authorization === 'user-token'));
      return Response.json({ value: structuredClone(state), versions: { erp_geral: revision } });
    }
    if (url.pathname === '/api/hotel/state/commit') {
      assert.equal(new Headers(init.headers).get('Authorization'), 'super-token');
      commits++;
      if (conflicts-- > 0) { revision++; return Response.json({ message: 'Conflict' }, { status: 409 }); }
      const body = JSON.parse(init.body);
      assert.equal(body.expected.erp_geral, revision, 'Retry must reread current revision');
      for (const [path, value] of Object.entries(body.updates)) state[path.split('/')[1]] = value;
      revision++;
      return Response.json({ committed: true });
    }
    assert.fail(`Unexpected request ${url}`);
  });
  return { calls, state, get commits() { return commits; } };
}
function post(body = target) { return new Request(url, { method: 'POST', headers, body: JSON.stringify(body) }); }

test('SPA uses assets; unknown APIs and automatic checkout have no public handler', async (t) => {
  const api = backend(t);
  assert.equal(await (await worker.fetch(new Request('https://hotel.workers.dev/reservas'), env)).text(), 'SPA');
  assert.equal((await worker.fetch(new Request(url + '/automatic'), env)).status, 404);
  assert.equal(api.calls.length, 0);
});
test('missing token, invalid session and forbidden role cannot read privileged state', async (t) => {
  const api = backend(t, { role: 'invalid' });
  assert.equal((await worker.fetch(new Request(url), env)).status, 401);
  assert.equal(api.calls.length, 0);
  assert.equal((await worker.fetch(new Request(url, { headers }), env)).status, 401);
  assert.deepEqual(api.calls.map(c => c.path), ['/api/hotel/me']);
});
test('unknown role returns 403 before superuser authentication', async (t) => {
  const api = backend(t, { role: 'other' });
  assert.equal((await worker.fetch(post(), env)).status, 403);
  assert.equal(api.calls.length, 1);
});
test('history works directly against PocketBase and is never cached', async (t) => {
  backend(t, { role: 'viewer' });
  const response = await worker.fetch(new Request(url + '?action=history&date=2026-11-02', { headers }), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal((await response.json()).reservations.r1.guestName, 'Teste');
});
test('a manager can read checkout status without local superuser credentials', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: noon });
  const api = backend(t, { state: fixture(150) });
  const response = await worker.fetch(new Request(url, { headers }), {
    ...env, POCKETBASE_SUPERUSER_EMAIL: '', POCKETBASE_SUPERUSER_PASSWORD: '',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), [{ ...target, roomNumber: '101', guestName: 'Teste', pending: 50 }]);
  assert.deepEqual(api.calls.map((call) => call.path), ['/api/hotel/me', '/api/hotel/state']);
});
test('the dashboard API shows current balances before noon and drops them after settlement or departure', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-02T14:59:59Z') });
  const api = backend(t, { state: fixture(150), role: 'viewer' });
  const alert = { ...target, roomNumber: '101', guestName: 'Teste', pending: 50 };
  const response = await worker.fetch(new Request(url, { headers }), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await response.json(), [alert]);
  api.state.financeiro.incomes['reservation-r1-initial'].amount = 200;
  const settled = await worker.fetch(new Request(url, { headers }), env);
  assert.deepEqual(await settled.json(), []);
  api.state.financeiro.incomes['reservation-r1-initial'].amount = 150;
  t.mock.timers.setTime(new Date('2026-11-03T08:00:00Z').getTime());
  const historical = await worker.fetch(new Request(url, { headers }), env);
  assert.deepEqual(await historical.json(), []);
  assert.equal(api.commits, 0);
});
test('manual checkout preserves receipts, marks dirty and retries conflicts safely', async (t) => {
  const api = backend(t, { conflicts: 1 });
  const original = structuredClone(api.state.financeiro);
  const response = await worker.fetch(post(), env);
  assert.equal(response.status, 200, await response.text());
  assert.equal(api.commits, 2);
  assert.equal(api.state.quartos.reservations.r1.status, 'encerrada');
  assert.equal(api.state.quartos.rooms.room1.cleaningStatus, 'sujo');
  assert.deepEqual(api.state.financeiro, original);
  assert.equal((await worker.fetch(post(), env)).status, 200);
  assert.equal(api.commits, 2, 'Repeated checkout must not commit again');
});
test('unpaid checkout never writes, and malformed input returns 400', async (t) => {
  const api = backend(t, { state: fixture(150) });
  assert.equal((await worker.fetch(post(), env)).status, 409);
  for (const value of [null, {}, { sourceType: 'stay', sourceId: '../secret' }]) {
    assert.equal((await worker.fetch(post(value), env)).status, 400);
  }
  assert.equal((await worker.fetch(new Request(url, { method: 'POST', headers, body: '{' }), env)).status, 400);
  assert.equal(api.commits, 0);
});
test('configuration routes only API through compute and has no scheduled checkout trigger', () => {
  const config = JSON.parse(readFileSync(resolve(root, 'wrangler.jsonc'), 'utf8'));
  assert.equal(config.main, 'cloudflare/worker.ts');
  assert.deepEqual(config.assets.run_worker_first, ['/api/*']);
  assert.equal(config.assets.not_found_handling, 'single-page-application');
  assert.equal(config.triggers, undefined);
});
test('manual checkout populates null expected revision for newly created branches like checkoutAudit', async (t) => {
  let committedExpected = null;
  let committedUpdates = null;
  const state = fixture();
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const reqUrl = new URL(input);
    if (reqUrl.pathname === '/api/hotel/me') return Response.json({ id: 'employee', role: 'viewer' });
    if (reqUrl.pathname === '/api/collections/_superusers/auth-with-password') return Response.json({ token: 'super-token', record: { id: 'technical' } });
    if (reqUrl.pathname === '/api/hotel/state') {
      return Response.json({
        value: structuredClone(state),
        versions: { 'erp_geral/quartos': 7, 'erp_geral/recepcao': 4, 'erp_geral/limpeza': 2 },
      });
    }
    if (reqUrl.pathname === '/api/hotel/state/commit') {
      const body = JSON.parse(init.body);
      committedExpected = body.expected;
      committedUpdates = body.updates;
      return Response.json({ committed: true });
    }
    assert.fail(`Unexpected request ${reqUrl}`);
  });
  const response = await worker.fetch(post(), env);
  assert.equal(response.status, 200, await response.text());
  assert.ok(committedUpdates && 'erp_geral/checkoutAudit' in committedUpdates);
  assert.equal(committedExpected['erp_geral/quartos'], 7);
  assert.equal(Object.hasOwn(committedExpected, 'erp_geral/checkoutAudit'), true);
  assert.equal(committedExpected['erp_geral/checkoutAudit'], null);
});
test('local Vite dev server middleware serves both GET and POST on /api/checkout', () => {
  const viteConfig = readFileSync(resolve(root, 'vite.config.ts'), 'utf8');
  assert.match(viteConfig, /url\.pathname !== '\/api\/checkout'/);
  assert.doesNotMatch(viteConfig, /req\.method !== 'GET'/);
  assert.match(viteConfig, /readRequestBody/);
  assert.match(viteConfig, /\/api\/parse-invoice/);
});

const parseUrl = 'https://hotel.workers.dev/api/parse-invoice';
const tinyPngBase64 = Buffer.from('fake-png-bytes').toString('base64');

test('parse-invoice enforces POST, valid session, admin role, and payload validation', async (t) => {
  backend(t, { role: 'viewer' });
  assert.equal((await worker.fetch(new Request(parseUrl, { method: 'GET', headers }), env)).status, 405);
  assert.equal((await worker.fetch(new Request(parseUrl, { method: 'POST' }), env)).status, 401);
  // Receptionist (viewer) is blocked with 403
  assert.equal(
    (await worker.fetch(new Request(parseUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mimeType: 'image/png', dataBase64: tinyPngBase64 }),
    }), env)).status,
    403,
  );
});

test('parse-invoice rejects unsupported mime types and returns graceful 503 when GEMINI_API_KEY is unset', async (t) => {
  backend(t, { role: 'admin' });
  const badMime = await worker.fetch(new Request(parseUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ mimeType: 'text/plain', dataBase64: tinyPngBase64 }),
  }), env);
  assert.equal(badMime.status, 400);

  const missingKey = await worker.fetch(new Request(parseUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ mimeType: 'image/jpeg', dataBase64: tinyPngBase64 }),
  }), env);
  assert.equal(missingKey.status, 503);
  assert.match((await missingKey.json()).error, /GEMINI_API_KEY/);
});

test('parse-invoice authenticates admin, calls Gemini with header key, and normalizes Brazilian receipt fields', async (t) => {
  let geminiCall = null;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const reqUrl = new URL(input);
    if (reqUrl.origin === env.POCKETBASE_URL && reqUrl.pathname === '/api/hotel/me') {
      return Response.json({ id: 'manager-1', role: 'admin' });
    }
    if (reqUrl.origin === 'https://generativelanguage.googleapis.com') {
      geminiCall = { url: reqUrl.toString(), headers: new Headers(init.headers), body: JSON.parse(init.body) };
      return Response.json({
        candidates: [{
          content: {
            parts: [{
              text: '```json\n' + JSON.stringify({
                supplierName: 'Atacadão S.A.',
                supplierCnpj: '75.315.333/0001-09',
                invoiceNumber: '004921',
                accessKey: '3526 1275 3153 3300 0109 5500 1000 0049 2110 0004 9215',
                date: '06/12/2026',
                totalAmount: '149,80',
                items: [
                  {
                    supplierItemCode: '0192',
                    ean: '7891000100103',
                    name: 'CAFÉ PILÃO 500G',
                    unit: 'PCT',
                    quantity: '4',
                    unitPrice: 0,
                    totalPrice: '71,60',
                  },
                  {
                    name: 'ÁGUA SANITÁRIA 5L',
                    unit: 'GL',
                    quantity: 2,
                    unitPrice: 39.1,
                    totalPrice: 78.2,
                  },
                ],
                boletos: [
                  { dueDate: '05/01/2027', amount: '149,80' },
                ],
                note: 'Cupom fiscal atacarejo',
              }) + '\n```',
            }],
          },
        }],
      });
    }
    assert.fail(`Unexpected request ${reqUrl}`);
  });

  const response = await worker.fetch(new Request(parseUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ mimeType: 'image/jpg', dataBase64: tinyPngBase64, fileName: 'cupom.jpg' }),
  }), { ...env, GEMINI_API_KEY: 'test-gemini-secret' });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.ok(geminiCall);
  assert.equal(geminiCall.headers.get('x-goog-api-key'), 'test-gemini-secret');
  assert.ok(!geminiCall.url.includes('test-gemini-secret'), 'API key must not be passed in URL query string');
  assert.equal(geminiCall.body.contents[0].parts[0].inline_data.mime_type, 'image/jpeg');

  const { invoice } = await response.json();
  assert.equal(invoice.source, 'photo_ai');
  assert.equal(invoice.supplierName, 'Atacadão S.A.');
  assert.equal(invoice.supplierCnpj, '75315333000109');
  assert.equal(invoice.accessKey, '35261275315333000109550010000049211000049215');
  assert.equal(invoice.date, '2026-12-06');
  assert.equal(invoice.totalAmount, 149.8);
  assert.equal(invoice.items.length, 2);
  assert.equal(invoice.items[0].quantity, 4);
  assert.equal(invoice.items[0].totalPrice, 71.6);
  assert.equal(invoice.items[0].unitPrice, 17.9);
  assert.deepEqual(invoice.boletos, [{ dueDate: '2027-01-05', amount: 149.8 }]);
});
