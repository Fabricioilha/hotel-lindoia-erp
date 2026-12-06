import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');

function loadTs(relPath, cache = new Map()) {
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
    if (spec.includes('pocketbaseRealtime') || spec.includes('config/pocketbase')) {
      return { pb: { authStore: { record: { id: 'admin-1' } } }, db: {}, ref: () => ({}), set: async () => {}, onValue: () => () => {}, query: () => ({}), orderByChild: () => ({}), equalTo: () => ({}) };
    }
    if (spec.startsWith('.')) {
      const base = path.resolve(path.dirname(full), spec);
      for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
        if (fs.existsSync(candidate)) return loadTs(candidate, cache);
      }
    }
    return require(spec);
  };
  new Function('require', 'module', 'exports', transpiled)(localRequire, mod, mod.exports);
  return mod.exports;
}

const envelopes = loadTs('src/services/cashEnvelopes.ts');
const ledger = loadTs('src/services/operationalLedger.ts');
const analytics = loadTs('src/services/financeAnalytics.ts');
const financeTypes = loadTs('src/types/finance.ts');

function baseFinance(overrides = {}) {
  return {
    cardStatements: {},
    creditCards: {},
    vaultConfig: null,
    cashEnvelopes: {},
    vaultTransfers: {},
    cashCollectionAcks: {},
    cashAdjustments: {},
    incomes: {},
    expenses: {},
    transfers: {},
    payroll: {},
    openingBalances: { cash: 2300, bank: 5000, oyo: 0 },
    incomeCategories: ['Diária', 'Consumo'],
    expenseCategories: ['Café da Manhã', 'Estoque', 'Outros'],
    auditLog: {},
    suppressed: {},
    ...overrides,
  };
}

test('WALLET_LABELS renames cash to Cofre', () => {
  assert.equal(financeTypes.WALLET_LABELS.cash, 'Cofre');
  assert.equal(financeTypes.WALLET_LABELS.bank, 'Banco');
});

test('deriveShiftEnvelopes discovers shift envelopes automatically without ShiftHandoff', () => {
  const stays = {
    s1: {
      id: 's1', kind: 'hospede', checkInDate: '2026-12-04', nights: 1, roomNumber: '101', guestName: 'João',
      dailyRate: 800, dailyMethod: 'cash', hasBreakfast: false, breakfastRate: 0, taxAmount: 0, taxMethod: 'cash',
      extras: [], note: '', attendant: 'Luana', status: 'encerrado', createdAt: '2026-12-04T14:00:00-03:00',
    },
    s2: {
      id: 's2', kind: 'hospede', checkInDate: '2026-12-04', nights: 1, roomNumber: '102', guestName: 'Maria',
      dailyRate: 250, dailyMethod: 'cash', hasBreakfast: false, breakfastRate: 0, taxAmount: 0, taxMethod: 'cash',
      extras: [], note: '', attendant: 'Paulo', status: 'encerrado', createdAt: '2026-12-05T02:30:00-03:00', // night shift -> operational date 2026-12-04!
    },
  };
  const cashOuts = {
    c1: { id: 'c1', amount: 120, reason: 'Café da Manhã', note: 'padaria', attendant: 'Luana', date: '2026-12-04', createdAt: '2026-12-04T10:00:00-03:00' },
    c2: { id: 'c2', amount: 400, reason: 'Recolhido pela Gerência', note: 'sangria tarde', attendant: 'Luana', date: '2026-12-04', createdAt: '2026-12-04T15:00:00-03:00' },
  };
  const raw = baseFinance({
    vaultConfig: { cutoffDate: '2026-12-04', openingVaultBalance: 2000, openingReceptionBalance: 300, updatedAt: '2026-12-04T07:00:00Z' },
    stays,
    cashOuts,
    roomCharges: {},
    sales: {},
    movements: {},
  });
  const data = { ...ledger.withOperationalFinance(raw, { stays, roomCharges: {}, cashOuts, sales: {}, movements: {} }), stays, cashOuts, roomCharges: {}, sales: {}, movements: {} };

  const list = envelopes.deriveShiftEnvelopes(data, '2026-12-06');
  assert.equal(list.length, 2);
  const luana = list.find((e) => e.attendant === 'Luana');
  const paulo = list.find((e) => e.attendant === 'Paulo');
  assert.ok(luana && paulo);
  // Luana: 800 cash in - 120 padaria - 400 sangria = 280 expected in envelope
  assert.equal(luana.date, '2026-12-04');
  assert.equal(luana.cashIn, 800);
  assert.equal(luana.totalExpenseOut, 120);
  assert.equal(luana.totalSangrias, 400);
  assert.equal(luana.expectedCash, 280);
  assert.equal(luana.status, 'pending');
  // Paulo's 02:30 receipt belongs to 2026-12-04 operational night shift!
  assert.equal(paulo.date, '2026-12-04');
  assert.equal(paulo.expectedCash, 250);
  assert.equal(paulo.status, 'pending');
});

test('Cofre + Recepção mathematical identity holds across reception sales, sangrias, envelopes, differences, vault spending and reopen', () => {
  const stays = {
    s1: {
      id: 's1', kind: 'hospede', checkInDate: '2026-12-04', nights: 1, roomNumber: '101', guestName: 'João',
      dailyRate: 800, dailyMethod: 'cash', hasBreakfast: false, breakfastRate: 0, taxAmount: 0, taxMethod: 'cash',
      extras: [], note: '', attendant: 'Luana', status: 'encerrado', createdAt: '2026-12-04T14:00:00-03:00',
    },
  };
  const cashOuts = {
    c1: { id: 'c1', amount: 120, reason: 'Café da Manhã', note: 'padaria', attendant: 'Luana', date: '2026-12-04', createdAt: '2026-12-04T10:00:00-03:00' },
    c2: { id: 'c2', amount: 400, reason: 'Recolhido pela Gerência', note: 'sangria', attendant: 'Luana', date: '2026-12-04', createdAt: '2026-12-04T15:00:00-03:00' },
  };
  const raw = baseFinance({
    openingBalances: { cash: 2300, bank: 5000, oyo: 0 }, // 2000 Cofre + 300 Gaveta
    vaultConfig: { cutoffDate: '2026-12-04', openingVaultBalance: 2000, openingReceptionBalance: 300, updatedAt: '2026-12-04T07:00:00Z' },
    stays,
    cashOuts,
    roomCharges: {},
    sales: {},
    movements: {},
    // Manager paid R$ 150 expense directly from Cofre on 2026-12-05
    expenses: {
      m1: {
        id: 'm1', dueDate: '2026-12-05', category: 'Manutenção', plannedAmount: 150, paidCash: 150, paidBank: 0, paidDate: '2026-12-05',
        payments: { p1: { id: 'p1', date: '2026-12-05', wallet: 'cash', amount: 150, dateSource: 'informed' } },
        note: 'encanador', createdAt: '2026-12-05T10:00:00Z', updatedAt: '2026-12-05T10:00:00Z',
      },
    },
    // Manager deposited R$ 500 from Cofre to Bank on 2026-12-05
    transfers: {
      t1: { id: 't1', date: '2026-12-05', from: 'cash', to: 'bank', amount: 500, note: 'depósito', createdAt: '2026-12-05T11:00:00Z' },
    },
  });
  let data = { ...ledger.withOperationalFinance(raw, { stays, roomCharges: {}, cashOuts, sales: {}, movements: {} }), stays, cashOuts, roomCharges: {}, sales: {}, movements: {} };

  // Before confirming sangria or envelope:
  // Cofre = 2000 - 150 (expense) - 500 (deposit) = 1350
  // Reception = 300 + 800 (stay) - 120 (padaria) = 980 (of which 400 is pending sangria + 280 pending envelope + 300 drawer)
  // Total cash = 2300 + 800 - 120 - 150 - 500 = 2330 === 1350 + 980!
  let summary = envelopes.vaultBalancesAtDate(data, '2026-12-06', '2026-12-06');
  assert.equal(summary.vault, 1350);
  assert.equal(summary.receptionTotal, 980);
  assert.equal(summary.totalCash, 2330);
  assert.equal(Math.round((summary.vault + summary.receptionTotal) * 100), Math.round(summary.totalCash * 100));
  assert.equal(summary.estimatedDrawer, 300);

  // Step A: Confirm advance sangria of R$ 400 -> moves from Reception to Cofre
  data = envelopes.confirmSangriaIntoVault(data, cashOuts.c2, 'admin-1', '2026-12-04', '2026-12-04T16:00:00Z');
  summary = envelopes.vaultBalancesAtDate(data, '2026-12-06', '2026-12-06');
  assert.equal(summary.vault, 1750);
  assert.equal(summary.receptionTotal, 580);
  assert.equal(summary.pendingSangriasCount, 0);
  assert.equal(summary.estimatedDrawer, 300);

  // Step B: Confirm envelope of 2026-12-04 with R$ 5 shortage (expected 280, counted 275)
  const env = envelopes.deriveShiftEnvelopes(data, '2026-12-06')[0];
  assert.throws(() => envelopes.confirmEnvelopeReceipt(data, { envelope: env, countedCash: 275, confirmDate: '2026-12-06' }, '2026-12-06T12:00:00Z'), /motivo/i);
  data = envelopes.confirmEnvelopeReceipt(data, {
    envelope: env, countedCash: 275, confirmDate: '2026-12-06', differenceNote: 'Falta de R$ 5 na contagem',
  }, '2026-12-06T12:00:00Z');
  summary = envelopes.vaultBalancesAtDate(data, '2026-12-06', '2026-12-06');
  // Cofre gained exact R$ 275 -> 1750 + 275 = 2025
  // Reception had 580, lost 5 shortage adjustment and transferred 275 -> 300 exact drawer!
  // Total book cash = 2330 - 5 = 2325 === 2025 + 300!
  assert.equal(summary.vault, 2025);
  assert.equal(summary.receptionTotal, 300);
  assert.equal(summary.totalCash, 2325);
  assert.equal(analytics.balancesAtDate(data, '2026-12-06').cash, 2325);
  assert.equal(summary.pendingEnvelopesCount, 0);

  // Step C: Manual drawer replenishment (Cofre -> Recepção R$ 100)
  data = envelopes.recordVaultDrawerTransfer(data, {
    id: 'vt-troco', date: '2026-12-06', direction: 'vault_to_reception', amount: 100, note: 'Reforço de troco',
  }, '2026-12-06T13:00:00Z');
  summary = envelopes.vaultBalancesAtDate(data, '2026-12-06', '2026-12-06');
  assert.equal(summary.vault, 1925);
  assert.equal(summary.receptionTotal, 400);
  assert.equal(summary.totalCash, 2325);

  // Step D: Reopen envelope removes transfer and difference adjustment cleanly
  data = envelopes.reopenEnvelopeReceipt(data, env.id);
  summary = envelopes.vaultBalancesAtDate(data, '2026-12-06', '2026-12-06');
  assert.equal(summary.vault, 1650); // 1750 - 100 manual transfer
  assert.equal(summary.receptionTotal, 680); // 580 + 100 manual transfer
  assert.equal(summary.totalCash, 2330);
});

test('configureVaultCutoff aligns legacy book balance to counted Cofre + Recepção when requested', () => {
  const data = baseFinance({ openingBalances: { cash: 1850, bank: 0, oyo: 0 } });
  const updated = envelopes.configureVaultCutoff(data, {
    cutoffDate: '2026-12-06',
    openingVaultBalance: 1700,
    openingReceptionBalance: 300,
    alignBookCash: true,
  }, '2026-12-06T09:00:00Z');
  // Book was 1850, declared physical is 2000 -> +150 adjustment on 2026-12-05
  assert.equal(updated.cashAdjustments['vault-cutoff-alignment'].amount, 150);
  assert.equal(updated.cashAdjustments['vault-cutoff-alignment'].date, '2026-12-05');
  assert.equal(analytics.balancesAtDate(updated, '2026-12-06').cash, 2000);
  const summary = envelopes.vaultBalancesAtDate(updated, '2026-12-06', '2026-12-06');
  assert.equal(summary.vault, 1700);
  assert.equal(summary.receptionTotal, 300);
});
