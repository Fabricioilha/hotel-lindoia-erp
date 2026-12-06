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
      return { pb: { authStore: { record: { id: 'admin-1' } } }, db: {}, ref: () => ({}), set: async () => {}, onValue: () => () => {} };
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

const creditCards = loadTs('src/services/creditCards.ts');
const statements = loadTs('src/services/cardStatements.ts');
const overviewMod = loadTs('src/services/financeOverview.ts');
const analytics = loadTs('src/services/financeAnalytics.ts');
const accounting = loadTs('src/services/accounting/monthlyAccounting.ts');
const customReports = loadTs('src/services/customReportEngine.ts');

function emptyFinance(overrides = {}) {
  return {
    cardStatements: {},
    creditCards: {},
    vaultConfig: null,
    cashEnvelopes: {},
    vaultTransfers: {},
    cashAdjustments: {},
    incomes: {},
    expenses: {},
    transfers: {},
    payroll: {},
    openingBalances: { cash: 1000, bank: 10000, oyo: 0 },
    incomeCategories: ['Diária'],
    expenseCategories: ['Café da Manhã', 'Material de limpeza', 'Estoque', 'Manutenção', 'Outros'],
    auditLog: {},
    suppressed: {},
    ...overrides,
  };
}

test('statementDueDateForPurchase handles closing/due cycles and month-end clamping accurately', () => {
  // Closing day 20, due day 28 (same month)
  assert.equal(creditCards.statementDueDateForPurchase({ closingDay: 20, dueDay: 28 }, '2026-12-19'), '2026-12-28');
  assert.equal(creditCards.statementDueDateForPurchase({ closingDay: 20, dueDay: 28 }, '2026-12-20'), '2027-01-28');
  // Closing day 25, due day 5 (next month)
  assert.equal(creditCards.statementDueDateForPurchase({ closingDay: 25, dueDay: 5 }, '2026-12-10'), '2027-01-05');
  assert.equal(creditCards.statementDueDateForPurchase({ closingDay: 25, dueDay: 5 }, '2026-12-25'), '2027-02-05');
  // 31st clamped in February (non-leap 2027 -> Feb 28; leap 2028 -> Feb 29)
  assert.equal(creditCards.statementDueDateForPurchase({ closingDay: 15, dueDay: 31 }, '2027-02-10'), '2027-02-28');
  assert.equal(creditCards.statementDueDateForPurchase({ closingDay: 15, dueDay: 31 }, '2028-02-10'), '2028-02-29');
});

test('scheduleCardPurchaseWithInstallments splits exact cents and categoryBreakdown across 3 monthly statements', () => {
  const stamp = '2026-12-06T12:00:00Z';
  let data = emptyFinance();
  data = creditCards.upsertCreditCard(data, {
    id: 'nubank-1', bank: 'Nubank', holder: 'Fabrício', closingDay: 20, dueDay: 28, mixedPersonal: true,
  }, stamp);

  const { next, expenseIds } = creditCards.scheduleCardPurchaseWithInstallments(data, {
    baseId: 'buy-1',
    cardRef: 'nubank-1',
    category: 'Estoque',
    purchaseDate: '2026-12-05',
    totalAmount: 100.00,
    installments: 3,
    categoryBreakdown: [
      { category: 'Café da Manhã', amount: 40.00 },
      { category: 'Material de limpeza', amount: 60.00 },
    ],
    note: 'Atacadão',
  }, stamp);

  assert.equal(expenseIds.length, 3);
  const parts = expenseIds.map((id) => next.expenses[id]);
  assert.deepEqual(parts.map((p) => p.plannedAmount), [33.34, 33.33, 33.33]);
  assert.deepEqual(parts.map((p) => p.dueDate), ['2026-12-28', '2027-01-28', '2027-02-28']);
  assert.deepEqual(parts.map((p) => p.installment), [
    { groupId: 'buy-1', index: 1, total: 3 },
    { groupId: 'buy-1', index: 2, total: 3 },
    { groupId: 'buy-1', index: 3, total: 3 },
  ]);
  // Breakdown sums equal each installment amount to the cent
  for (const part of parts) {
    const sum = Math.round(part.categoryBreakdown.reduce((s, b) => s + b.amount, 0) * 100);
    assert.equal(sum, Math.round(part.plannedAmount * 100));
  }
  assert.equal(Object.keys(next.cardStatements).length, 3);
  statements.validateCardStatements(next);
});

test('mixed card bill pays exact bank total, isolates personal diff as non-operational, reconciles accounting and reopens cleanly', () => {
  const stamp = '2026-12-28T14:00:00Z';
  let data = emptyFinance();
  data = creditCards.upsertCreditCard(data, {
    id: 'nubank-1', bank: 'Nubank', holder: 'Fabrício', closingDay: 20, dueDay: 28, mixedPersonal: true,
  }, stamp);

  // Two hotel purchases totaling R$ 2.100,00
  data = creditCards.scheduleCardPurchaseWithInstallments(data, {
    baseId: 'h1', cardRef: 'nubank-1', category: 'Café da Manhã', purchaseDate: '2026-12-02',
    totalAmount: 900, installments: 1, note: 'Mercado',
  }, stamp).next;
  data = creditCards.scheduleCardPurchaseWithInstallments(data, {
    baseId: 'h2', cardRef: 'nubank-1', category: 'Manutenção', purchaseDate: '2026-12-05',
    totalAmount: 1200, installments: 1, note: 'Elétrica',
  }, stamp).next;

  const stmtId = Object.keys(data.cardStatements)[0];
  assert.equal(statements.cardStatementPending(data, data.cardStatements[stmtId]), 2100);

  // Reject bill smaller than hotel purchases (duplicate/refund safeguard)
  assert.throws(
    () => statements.payCardStatement(data, stmtId, { date: '2026-12-28', wallet: 'bank', amount: 1900, totalBillAmount: 1900 }, stamp),
    /menor que a soma das compras lançadas/i,
  );

  // Pay real bank statement of R$ 3.500,00 (R$ 2.100 hotel + R$ 1.400 personal)
  const paid = statements.payCardStatement(data, stmtId, {
    date: '2026-12-28', wallet: 'bank', amount: 3500, totalBillAmount: 3500,
  }, stamp);

  statements.validateCardStatements(paid);
  assert.equal(analytics.balancesAtDate(paid, '2026-12-31').bank, 6500); // 10000 - 3500 exact!

  const breakdown = statements.cardStatementBreakdown(paid, paid.cardStatements[stmtId]);
  assert.deepEqual(breakdown, { hotelAmount: 2100, personalAmount: 1400, totalAmount: 3500 });

  // Hotel operational expenses stay pure at R$ 2.100; personal tracked separately at R$ 1.400
  const ov = overviewMod.financeOverview(paid, { from: '2026-12-01', to: '2026-12-31' }, '2026-12-31');
  assert.equal(ov.expenses, 2100);
  assert.equal(ov.expensesPaid, 2100);
  assert.equal(ov.personalTotal, 1400);
  assert.equal(ov.personalPaid, 1400);
  assert.equal(ov.outflow, 3500); // Full cash outflow matches bank drop!

  // Accounting export reconciles to 0.00 difference
  const report = accounting.buildMonthlyAccountingReport(paid, '2026-12');
  assert.equal(report.wallets.find((w) => w.wallet === 'bank').difference, 0);
  assert.equal(report.payments.length, 1);
  assert.equal(report.payments[0].amount, 3500);

  // Reopen removes the auto-generated personal diff cleanly
  const reopened = statements.reopenCardStatement(paid, paid.cardStatements[stmtId], stamp);
  statements.validateCardStatements(reopened);
  assert.equal(reopened.expenses[`card-personal-${stmtId}`], undefined);
  assert.equal(statements.cardStatementPending(reopened, reopened.cardStatements[stmtId]), 2100);
  assert.equal(analytics.balancesAtDate(reopened, '2026-12-31').bank, 10000);
});

test('personal Pix/Cofre expenses and multi-category breakdown split cleanly across overview, breakfast profit and custom reports', () => {
  const data = emptyFinance({
    expenses: {
      mixedInvoice: {
        id: 'mixedInvoice',
        dueDate: '2026-12-05',
        category: 'Estoque',
        plannedAmount: 500,
        paidCash: 0,
        paidBank: 500,
        paidDate: '2026-12-05',
        payments: { p1: { id: 'p1', date: '2026-12-05', wallet: 'bank', amount: 500, dateSource: 'informed' } },
        categoryBreakdown: [
          { category: 'Café da Manhã', amount: 180 },
          { category: 'Material de limpeza', amount: 120 },
          { category: 'Estoque', amount: 150 },
          { category: 'Retirada / Uso pessoal', amount: 50, isPersonal: true },
        ],
        note: 'Atacadão NF 123',
        createdAt: '2026-12-05T10:00:00Z',
        updatedAt: '2026-12-05T10:00:00Z',
      },
      personalPix: {
        id: 'personalPix',
        dueDate: '2026-12-06',
        category: 'Retirada / Uso pessoal',
        isPersonal: true,
        plannedAmount: 300,
        paidCash: 300,
        paidBank: 0,
        paidDate: '2026-12-06',
        payments: { p2: { id: 'p2', date: '2026-12-06', wallet: 'cash', amount: 300, dateSource: 'informed' } },
        note: 'Retirada pessoal do cofre',
        createdAt: '2026-12-06T10:00:00Z',
        updatedAt: '2026-12-06T10:00:00Z',
      },
    },
  });

  const ov = overviewMod.financeOverview(data, { from: '2026-12-01', to: '2026-12-31' }, '2026-12-31');
  // Hotel expenses = 180 + 120 + 150 = 450 (excludes 50 from mixed invoice and 300 personalPix)
  assert.equal(ov.expenses, 450);
  assert.equal(ov.expensesPaid, 450);
  assert.equal(ov.personalTotal, 350);
  assert.equal(ov.personalPaid, 350);
  // Breakfast cost gets ONLY the R$ 180 breakfast slice!
  assert.equal(ov.costs.breakfast, 180);
  // Balances reflect ALL outflows (bank -500, cofre -300)
  assert.equal(ov.balances.bank, 9500);
  assert.equal(ov.balances.cash, 700);

  // Custom report engine splits categories cleanly and excludes personal from operational expense breakdown
  const chart = customReports.evaluateChartWidget(
    {
      id: 'c1', title: 'Despesas', chartType: 'bar', dimension: 'expense_category',
      series: [{ id: 's1', metricId: 'expense_by_category', label: 'Despesas', color: '#000', basis: 'cash' }],
      style: { showComparison: false, showValues: false, showLegend: true, showGrid: true },
    },
    { data, range: { from: '2026-12-01', to: '2026-12-31' }, today: '2026-12-31', granularity: 'day' },
  );
  const byCat = Object.fromEntries(chart.rows.map((r) => [r.label, r.values.s1]));
  assert.equal(byCat['Café da Manhã'], 180);
  assert.equal(byCat['Material de limpeza'], 120);
  assert.equal(byCat['Estoque'], 150);
  assert.equal(byCat['Retirada / Uso pessoal'], undefined);
});
