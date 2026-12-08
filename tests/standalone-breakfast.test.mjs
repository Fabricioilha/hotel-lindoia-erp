import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const postcss = require('postcss');

function createMockDb() {
  const store = {};
  const parts = (p) => String(p || '').split('/').filter(Boolean);
  const readPath = (p) => {
    let node = store;
    for (const seg of parts(p)) {
      if (node == null || typeof node !== 'object') return undefined;
      node = node[seg];
    }
    return node === undefined ? null : structuredClone(node);
  };
  const writePath = (p, val) => {
    const segs = parts(p);
    if (!segs.length) return;
    let node = store;
    for (const seg of segs.slice(0, -1)) {
      if (node[seg] == null || typeof node[seg] !== 'object') node[seg] = {};
      node = node[seg];
    }
    const last = segs[segs.length - 1];
    if (val === null || val === undefined) delete node[last];
    else node[last] = structuredClone(val);
  };

  const realtime = {
    db: {},
    ref: (_db, p = '') => ({ path: p }),
    get: async (r) => {
      const val = readPath(r.path);
      return {
        exists: () => val !== null && val !== undefined,
        val: () => val,
        versions: {},
      };
    },
    set: async (r, val) => { writePath(r.path, val); },
    remove: async (r) => { writePath(r.path, null); },
    update: async (_r, updates) => {
      for (const [k, v] of Object.entries(updates)) writePath(k, v);
    },
    runTransaction: async (r, updater) => {
      const cur = readPath(r.path);
      const next = updater(cur);
      if (next === undefined) return { committed: false };
      writePath(r.path, next);
      return { committed: true, snapshot: { val: () => next } };
    },
    increment: (n) => ({ __inc: n }),
    onValue: () => () => {},
    query: (r) => r,
    orderByChild: () => ({}),
    startAt: () => ({}),
    endAt: () => ({}),
    equalTo: () => ({}),
  };

  return { store, readPath, writePath, realtime };
}

function loadWithMockDb(mockDb) {
  const cache = new Map();
  function loadTs(relPath) {
    const full = path.resolve(relPath);
    if (cache.has(full)) return cache.get(full).exports;
    const source = fs.readFileSync(full, 'utf8');
    const transpiled = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
      fileName: full,
    }).outputText;
    const mod = { exports: {} };
    cache.set(full, mod);
    const localRequire = (spec) => {
      if (spec.includes('pocketbaseRealtime')) return mockDb.realtime;
      if (spec.includes('config/pocketbase')) return { pb: { authStore: { record: { id: 'admin-1' }, token: 'tok' } } };
      if (spec.includes('pocketbaseTransactions')) {
        return { withTransactionData: async (p, fn) => fn({ path: p }) };
      }
      if (spec.includes('frigobarStore')) {
        return { withStockProductLocks: async (_ids, fn) => fn() };
      }
      if (spec.includes('financeTransactions')) {
        return { withFinanceWriteLock: async (fn) => fn() };
      }
      if (spec.includes('staffStore')) {
        return { staffReference: () => ({}) };
      }
      if (spec.startsWith('.')) {
        const base = path.resolve(path.dirname(full), spec);
        for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
          if (fs.existsSync(candidate)) return loadTs(candidate);
        }
      }
      return require(spec);
    };
    new Function('require', 'module', 'exports', transpiled)(localRequire, mod, mod.exports);
    return mod.exports;
  }
  return {
    receptionStore: loadTs('src/services/receptionStore.ts'),
    cashEdits: loadTs('src/services/cashEdits.ts'),
    forecast: loadTs('src/services/breakfastForecast.ts'),
    ledger: loadTs('src/services/operationalLedger.ts'),
    envelopes: loadTs('src/services/cashEnvelopes.ts'),
    overview: loadTs('src/services/financeOverview.ts'),
    checkoutPolicy: loadTs('src/services/checkoutPolicy.ts'),
  };
}

test('saveRoomCharge saves standalone avulso breakfast without an active room, supporting arbitrary price and split payment', async () => {
  const mock = createMockDb();
  const { receptionStore } = loadWithMockDb(mock);

  // Arbitrary unit rate (e.g., R$ 18.50 half-price kid x 2 = R$ 37.00) paid cash + pix
  await receptionStore.saveRoomCharge({
    id: 'bk-walkin-1',
    roomNumber: '999', // must be normalized to ''
    sourceType: 'avulso',
    sourceId: 'ignored',
    kind: 'cafe_avulso',
    guestName: 'Família Silva',
    amount: 37,
    days: 1,
    quantity: 2,
    dailyRate: 18.5,
    date: '2026-12-08',
    validFrom: '2026-12-09',
    validThrough: '2026-12-09',
    payments: {
      part1: { method: 'cash', amount: 20 },
      part2: { method: 'pix', amount: 17 },
    },
    attendant: 'Ana',
    createdAt: '2026-12-08T18:30:00-03:00',
    note: '2 crianças meia',
  });

  const saved = mock.readPath('erp_geral/recepcao/roomCharges/bk-walkin-1');
  assert.ok(saved);
  assert.equal(saved.roomNumber, '');
  assert.equal(saved.sourceType, 'avulso');
  assert.equal(saved.sourceId, 'avulso');
  assert.equal(saved.quantity, 2);
  assert.equal(saved.amount, 37);
  assert.equal(saved.note, '2 crianças meia');

  // Mismatched payment sum must be rejected
  await assert.rejects(
    () => receptionStore.saveRoomCharge({
      id: 'bk-bad',
      roomNumber: '',
      sourceType: 'avulso',
      sourceId: 'avulso',
      kind: 'cafe_avulso',
      guestName: 'Cliente balcão',
      amount: 35,
      days: 1,
      quantity: 1,
      date: '2026-12-08',
      payments: { part1: { method: 'cash', amount: 30 } },
      attendant: 'Ana',
      createdAt: '2026-12-08T08:00:00-03:00',
    }),
    /forma completa de pagamento/,
  );
});

test('breakfastBreakdownOnDate sums guests + walk-ins by quantity (today & tomorrow) and excludes voided walk-ins', () => {
  const mock = createMockDb();
  const { forecast } = loadWithMockDb(mock);

  const stays = {
    s1: {
      id: 's1',
      kind: 'hospede',
      status: 'hospedado',
      roomNumber: '101',
      guestName: 'Carlos',
      checkInDate: '2026-12-08',
      nights: 2,
      checkOutDate: '2026-12-10',
      hasBreakfast: true,
      breakfastCount: 2,
      breakfastDays: 2,
      breakfastRate: 30,
      dailyRate: 180,
      dailyMethod: 'pix',
      taxAmount: 0,
      taxMethod: 'pix',
      extras: [],
      note: '',
      attendant: 'Ana',
      createdAt: '2026-12-08T14:00:00-03:00',
    },
  };

  const charges = {
    walk1: {
      id: 'walk1',
      roomNumber: '',
      sourceType: 'avulso',
      sourceId: 'avulso',
      kind: 'cafe_avulso',
      guestName: 'Passante manhã',
      amount: 90,
      days: 1,
      quantity: 3,
      date: '2026-12-08',
      validFrom: '2026-12-09',
      validThrough: '2026-12-09',
      payments: { part1: { method: 'cash', amount: 90 } },
      attendant: 'Ana',
      createdAt: '2026-12-08T19:00:00-03:00',
    },
    walkVoided: {
      id: 'walkVoided',
      roomNumber: '',
      sourceType: 'avulso',
      sourceId: 'avulso',
      kind: 'cafe_avulso',
      guestName: 'Cancelado',
      amount: 60,
      days: 1,
      quantity: 2,
      date: '2026-12-08',
      validFrom: '2026-12-09',
      validThrough: '2026-12-09',
      payments: { part1: { method: 'pix', amount: 60 } },
      voidedPayments: { 'room-charge-walkVoided-part1': true },
      attendant: 'Ana',
      createdAt: '2026-12-08T19:05:00-03:00',
    },
  };

  const b = forecast.breakfastBreakdownOnDate('2026-12-09', stays, {}, charges);
  assert.deepEqual(b, { guests: 2, walkIns: 3, total: 5 });
  assert.equal(forecast.breakfastsOnDate('2026-12-09', stays, {}, charges), 5);
  // On Dec 08 neither s1 (check-in Dec 08) nor walk1 (validFrom Dec 09) counts
  assert.deepEqual(forecast.breakfastBreakdownOnDate('2026-12-08', stays, {}, charges), { guests: 0, walkIns: 0, total: 0 });
});

test('operationalLedger, cashEnvelopes, financeOverview, and checkoutPolicy integrate standalone breakfast cleanly', () => {
  const mock = createMockDb();
  const { ledger, envelopes, overview, checkoutPolicy } = loadWithMockDb(mock);

  const charge = {
    id: 'bk-1',
    roomNumber: '',
    sourceType: 'avulso',
    sourceId: 'avulso',
    kind: 'cafe_avulso',
    guestName: 'João Externo',
    amount: 70,
    days: 1,
    quantity: 2,
    dailyRate: 35,
    date: '2026-12-08',
    validFrom: '2026-12-08',
    validThrough: '2026-12-08',
    payments: {
      part1: { method: 'cash', amount: 40 },
      part2: { method: 'pix', amount: 30 },
    },
    attendant: 'Ana',
    createdAt: '2026-12-08T08:15:00-03:00',
    note: 'Visitante',
  };

  const entries = ledger.roomChargeFinanceEntries(charge);
  assert.equal(Object.keys(entries).length, 2);
  assert.equal(entries['room-charge-bk-1-part1'].category, 'Café');
  assert.equal(entries['room-charge-bk-1-part1'].wallet, 'cash');
  assert.equal(entries['room-charge-bk-1-part1'].amount, 40);
  assert.match(entries['room-charge-bk-1-part1'].items[0].description, /Café avulso × 2 pessoas/);
  assert.doesNotMatch(entries['room-charge-bk-1-part1'].note, /Quarto /);
  assert.match(entries['room-charge-bk-1-part1'].note, /Avulso \/ Balcão/);

  const financeData = {
    cardStatements: {},
    creditCards: {},
    vaultConfig: { cutoffDate: '2026-12-01', openingVaultBalance: 0, openingReceptionBalance: 300, updatedAt: '2026-12-01T00:00:00Z' },
    cashEnvelopes: {},
    vaultTransfers: {},
    cardFeeSchedule: {},
    cashAdjustments: {},
    incomes: entries,
    expenses: {},
    transfers: {},
    payroll: {},
    oyoReconciliations: {},
    openingBalances: { cash: 300, bank: 0, oyo: 0 },
    incomeCategories: ['Café'],
    expenseCategories: ['Café da Manhã'],
    suppressed: {},
    auditLog: {},
    roomCharges: { 'bk-1': charge },
    stays: {},
    cashOuts: {},
    sales: {},
    movements: {},
  };

  // Cash portion (R$ 40) flows automatically into Ana's shift envelope!
  const pendingEnvelopes = envelopes.deriveShiftEnvelopes(financeData, '2026-12-08');
  assert.equal(pendingEnvelopes.length, 1);
  assert.equal(pendingEnvelopes[0].attendant, 'Ana');
  assert.equal(pendingEnvelopes[0].cashIn, 40);
  assert.equal(pendingEnvelopes[0].expectedCash, 40);

  // Breakfast revenue, profit, and payment method split in overview count full R$ 70
  const ov = overview.financeOverview(financeData, { from: '2026-12-08', to: '2026-12-08' }, '2026-12-08');
  assert.equal(ov.received, 70);
  assert.equal(ov.sales.breakfast, 70);
  assert.equal(ov.profit.breakfast, 70);
  assert.equal(ov.methods.cash, 40);
  assert.equal(ov.methods.pix, 30);

  // Checkout policy never counts standalone breakfast as a room balance
  const stay = {
    id: 's1', kind: 'hospede', status: 'hospedado', roomNumber: '101', guestName: 'Hóspede',
    checkInDate: '2026-12-07', nights: 1, checkOutDate: '2026-12-08', dailyRate: 100, dailyMethod: 'pix',
    hasBreakfast: false, breakfastRate: 0, taxAmount: 0, taxMethod: 'pix', extras: [], note: '', attendant: 'Ana',
    createdAt: '2026-12-07T14:00:00-03:00',
  };
  assert.equal(checkoutPolicy.checkoutPending({ recepcao: { stays: { s1: stay }, roomCharges: { 'bk-1': charge } } }, { sourceType: 'stay', sourceId: 's1' }), 0);
});

test('manager can edit amount & method on posted standalone breakfast, and delete it cleanly; room-linked amount edit is blocked', async () => {
  const mock = createMockDb();
  const { receptionStore, cashEdits, ledger } = loadWithMockDb(mock);

  const walkin = {
    id: 'bk-edit',
    roomNumber: '',
    sourceType: 'avulso',
    sourceId: 'avulso',
    kind: 'cafe_avulso',
    guestName: 'Cliente balcão',
    amount: 35,
    days: 1,
    quantity: 1,
    dailyRate: 35,
    date: '2026-12-08',
    validFrom: '2026-12-08',
    validThrough: '2026-12-08',
    payments: { part1: { method: 'cash', amount: 35 } },
    attendant: 'Ana',
    createdAt: '2026-12-08T08:00:00-03:00',
  };
  await receptionStore.saveRoomCharge(walkin);
  const initialIncome = ledger.roomChargeFinanceEntries(walkin)['room-charge-bk-edit-part1'];
  mock.writePath('erp_geral/financeiro/incomes/room-charge-bk-edit-part1', initialIncome);

  // Manager edits method (cash -> pix) AND amount (35 -> 40)
  await cashEdits.updateRoomChargePayments('bk-edit', { part1: { method: 'pix', amount: 40 } });
  const updatedCharge = mock.readPath('erp_geral/recepcao/roomCharges/bk-edit');
  const updatedIncome = mock.readPath('erp_geral/financeiro/incomes/room-charge-bk-edit-part1');
  assert.equal(updatedCharge.amount, 40);
  assert.equal(updatedCharge.dailyRate, 40);
  assert.equal(updatedCharge.payments.part1.method, 'pix');
  assert.equal(updatedIncome.amount, 40);
  assert.equal(updatedIncome.wallet, 'bank');

  // Room-linked charge must reject amount edits
  mock.writePath('erp_geral/recepcao/roomCharges/room-c1', {
    id: 'room-c1', roomNumber: '101', sourceType: 'stay', sourceId: 's1', kind: 'cafe_avulso',
    guestName: 'Hóspede', amount: 30, days: 1, date: '2026-12-08',
    payments: { part1: { method: 'cash', amount: 30 } }, attendant: 'Ana', createdAt: '2026-12-08T08:00:00-03:00',
  });
  await assert.rejects(
    () => cashEdits.updateRoomChargePayments('room-c1', { part1: { method: 'cash', amount: 50 } }),
    /vinculados a um quarto/,
  );

  // Manager deletes standalone breakfast -> charge removed and income suppressed
  await receptionStore.deleteRoomCharge(updatedCharge);
  assert.equal(mock.readPath('erp_geral/recepcao/roomCharges/bk-edit'), null);
  assert.equal(mock.readPath('erp_geral/financeiro/incomes/room-charge-bk-edit-part1'), null);
  assert.equal(mock.readPath('erp_geral/financeiro/suppressed/room-charge-bk-edit-part1'), true);
});

test('standaloneBreakfast.css keeps all dark-glass rules properly scoped', () => {
  const css = fs.readFileSync(path.resolve('src/components/reception/standaloneBreakfast.css'), 'utf8');
  assert.ok(css.includes('/* ===== DARK-GLASS'));
  const darkBlock = css.slice(css.indexOf('/* ===== DARK-GLASS'));
  const root = postcss.parse(darkBlock);
  let count = 0;
  root.walkRules((rule) => {
    count += 1;
    for (const sel of rule.selectors) {
      assert.ok(
        sel.trim().startsWith(':where(html[data-manager-theme="dark-glass"])') || sel.trim().startsWith('html[data-manager-theme="dark-glass"]'),
        `Unscoped dark-glass rule: ${sel}`,
      );
    }
  });
  assert.ok(count > 0);
});
