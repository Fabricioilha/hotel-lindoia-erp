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
      return { pb: { authStore: { record: { id: 'admin-1' } } }, db: {}, ref: () => ({}), get: async () => ({ exists: () => false, val: () => null }), set: async () => {}, onValue: () => () => {} };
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

const invoicesMod = loadTs('src/services/purchaseInvoices.ts');
const dupMod = loadTs('src/services/duplicateDetection.ts');
const ledger = loadTs('src/services/operationalLedger.ts');
const creditCards = loadTs('src/services/creditCards.ts');
const statements = loadTs('src/services/cardStatements.ts');
const overviewMod = loadTs('src/services/financeOverview.ts');

function sampleInventory() {
  return {
    revision: 1,
    products: {
      coca: {
        id: 'coca', name: 'Coca-Cola lata 350ml', sku: '7894900011517', category: 'frigobar', unit: 'un.',
        minimumQuantity: 12, cost: 2.5, averageCost: 2.5, salePrice: 7,
        locationQuantities: { 'Geladeira - Recepção': 10 }, supplierId: '', expiresAt: '', description: '', active: true,
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      },
      leite: {
        id: 'leite', name: 'Leite Integral 1L', sku: '', category: 'cafe_manha', unit: 'L',
        minimumQuantity: 6, cost: 4.5, averageCost: 4.5, salePrice: 0,
        locationQuantities: { 'Almoxarifado central': 0 }, supplierId: '', expiresAt: '', description: '', active: true,
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      },
      detergente: {
        id: 'detergente', name: 'Detergente 5L', sku: '', category: 'limpeza', unit: 'galão',
        minimumQuantity: 2, cost: 20, averageCost: 20, salePrice: 0,
        locationQuantities: { 'Almoxarifado central': 1 }, supplierId: '', expiresAt: '', description: '', active: true,
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      },
    },
    suppliers: {},
    movements: {},
    assets: {},
    invoices: {},
    supplierMappings: {},
  };
}

function sampleFinance(overrides = {}) {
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
    openingBalances: { cash: 1000, bank: 5000, oyo: 0 },
    incomeCategories: ['Diária'],
    expenseCategories: ['Café da Manhã', 'Material de limpeza', 'Estoque', 'Manutenção', 'Outros'],
    auditLog: {},
    suppressed: {},
    ...overrides,
  };
}

test('parseNfeXml extracts accessKey, supplier, items with discounts, and boleto installments', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <nfeProc><NFe><infNFe Id="NFe35261212345678000199550010000012341000001234">
    <ide><nNF>1234</nNF><dhEmi>2026-12-05T10:30:00-03:00</dhEmi></ide>
    <emit><CNPJ>12345678000199</CNPJ><xNome>Atacadão Distribuidora LTDA</xNome><xFant>Atacadão Lindoia</xFant></emit>
    <det nItem="1"><prod><cProd>COCA-FD12</cProd><cEAN>7894900011517</cEAN><xProd>REFRIGERANTE COCA 350ML FD12</xProd><uCom>FD</uCom><qCom>2.0000</qCom><vUnCom>38.00</vUnCom><vProd>76.00</vProd><vDesc>4.00</vDesc></prod></det>
    <det nItem="2"><prod><cProd>LEITE-CX12</cProd><cEAN>SEM GTIN</cEAN><xProd>LEITE INTEGRAL CX 12X1L</xProd><uCom>CX</uCom><qCom>1.0000</qCom><vUnCom>60.00</vUnCom><vProd>60.00</vProd></prod></det>
    <total><ICMSTot><vNF>132.00</vNF></ICMSTot></total>
    <cobr>
      <dup><nDup>001</nDup><dVenc>2027-01-05</dVenc><vDup>66.00</vDup></dup>
      <dup><nDup>002</nDup><dVenc>2027-02-05</dVenc><vDup>66.00</vDup></dup>
    </cobr>
  </infNFe></NFe></nfeProc>`;

  const parsed = invoicesMod.parseNfeXml(xml);
  assert.equal(parsed.accessKey, '35261212345678000199550010000012341000001234');
  assert.equal(parsed.invoiceNumber, '1234');
  assert.equal(parsed.date, '2026-12-05');
  assert.equal(parsed.supplierName, 'Atacadão Lindoia');
  assert.equal(parsed.supplierCnpj, '12345678000199');
  assert.equal(parsed.totalAmount, 132);
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].totalPrice, 72); // 76 - 4 discount
  assert.equal(parsed.items[0].ean, '7894900011517');
  assert.equal(parsed.items[1].ean, undefined); // SEM GTIN ignored
  assert.deepEqual(parsed.boletos, [
    { dueDate: '2027-01-05', amount: 66 },
    { dueDate: '2027-02-05', amount: 66 },
  ]);
});

test('multi-item invoice applies packaging conversion, remembers supplier mapping, skips per-item stock expenses and splits mixed Pix + Boleto payments by category', () => {
  const stamp = '2026-12-05T14:00:00Z';
  let inv = sampleInventory();
  let fin = sampleFinance();

  const invoice = {
    id: 'nf-1',
    date: '2026-12-05',
    supplierName: 'Atacadão Lindoia',
    supplierCnpj: '12345678000199',
    invoiceNumber: '1234',
    accessKey: '35261212345678000199550010000012341000001234',
    source: 'xml',
    totalAmount: 202,
    hotelAmount: 172,
    personalAmount: 30,
    items: [
      {
        id: 'i1', productId: 'coca', productName: 'Coca-Cola lata 350ml',
        supplierItemCode: 'COCA-FD12', supplierItemName: 'REFRIGERANTE COCA 350ML FD12',
        category: 'frigobar', financeCategory: 'Estoque', toLocation: 'Geladeira - Recepção',
        invoiceQuantity: 2, invoiceUnit: 'FD', conversionFactor: 12, stockQuantity: 24, stockUnit: 'un.',
        totalPrice: 72, unitStockCost: 3,
      },
      {
        id: 'i2', productId: 'leite', productName: 'Leite Integral 1L',
        supplierItemCode: 'LEITE-CX12', supplierItemName: 'LEITE INTEGRAL CX 12X1L',
        category: 'cafe_manha', financeCategory: 'Café da Manhã', toLocation: 'Almoxarifado central',
        invoiceQuantity: 1, invoiceUnit: 'CX', conversionFactor: 12, stockQuantity: 12, stockUnit: 'L',
        totalPrice: 60, unitStockCost: 5,
      },
      {
        id: 'i3', productId: 'detergente', productName: 'Detergente 5L',
        category: 'limpeza', financeCategory: 'Material de limpeza', toLocation: 'Almoxarifado central',
        invoiceQuantity: 2, invoiceUnit: 'galão', conversionFactor: 1, stockQuantity: 2, stockUnit: 'galão',
        totalPrice: 40, unitStockCost: 20,
      },
      {
        id: 'i4', productName: 'Vinho pessoal', supplierItemName: 'VINHO TINTO',
        category: 'outros', financeCategory: 'Retirada / Uso pessoal', toLocation: '',
        invoiceQuantity: 1, invoiceUnit: 'un.', conversionFactor: 1, stockQuantity: 1, stockUnit: 'un.',
        totalPrice: 30, unitStockCost: 30, isPersonal: true,
      },
    ],
    payments: [
      { id: 'p1', kind: 'pix_bank', amount: 102, date: '2026-12-05' },
      { id: 'p2', kind: 'boleto', amount: 100, date: '2027-01-05', dueDates: ['2027-01-05', '2027-02-05'] },
    ],
    note: 'Compra mensal',
    actor: 'Gerência',
    createdAt: stamp,
    updatedAt: stamp,
  };

  inv = invoicesMod.applyPurchaseInvoiceToInventory(inv, invoice, { coca: 10 }, stamp);
  // Coca: had 10 @ 2.50, added 24 @ 3.00 -> 34 total!
  assert.equal(inv.products.coca.locationQuantities['Geladeira - Recepção'], 34);
  assert.equal(inv.products.coca.cost, 3);
  // Leite: added 12L @ 5.00
  assert.equal(inv.products.leite.locationQuantities['Almoxarifado central'], 12);
  assert.equal(inv.products.leite.cost, 5);
  // Personal item created NO stock movement!
  assert.equal(Object.keys(inv.movements).length, 3);
  // Operational ledger MUST NOT create per-item stock-entry-* expenses!
  for (const m of Object.values(inv.movements)) {
    assert.equal(ledger.stockPurchaseExpense(m), undefined);
  }

  // Supplier mapping memory works on the next invoice!
  const suggested = invoicesMod.suggestProductMapping(inv, '12345678000199', 'Atacadão Lindoia', {
    supplierItemCode: 'COCA-FD12', name: 'REFRIGERANTE COCA 350ML FD12',
  });
  assert.deepEqual(suggested, { productId: 'coca', conversionFactor: 12, toLocation: 'Geladeira - Recepção' });

  // Exact duplicate accessKey is BLOCKED!
  assert.throws(() => invoicesMod.validatePurchaseInvoice(inv, { ...invoice, id: 'nf-dup' }), /já foi importada/i);

  // Finance side: 1 paid Pix expense (102) + 2 pending Boleto expenses (50 + 50) = 202 total
  const finRes = invoicesMod.applyPurchaseInvoiceToFinance(fin, invoice, stamp);
  fin = finRes.next;
  assert.equal(Object.keys(fin.expenses).length, 3);
  const ov = overviewMod.financeOverview(fin, { from: '2026-12-01', to: '2027-03-01' }, '2026-12-31');
  assert.equal(ov.balances.bank, 4898); // 5000 - 102 paid via Pix; 100 in boletos still unpaid!
  // Hotel operational total across the invoice (172) vs Personal (30)
  assert.equal(ov.expenses, 172);
  assert.equal(ov.personalTotal, 30);
  // Breakfast cost gets exact R$ 60!
  assert.equal(ov.costs.breakfast, 60);
});

test('linking supplier invoice to an attendant CashOut enters stock WITHOUT creating any duplicate expense', () => {
  const stamp = '2026-12-05T16:00:00Z';
  let inv = sampleInventory();
  const cashOuts = {
    co1: { id: 'co1', amount: 85, reason: 'Café da Manhã', note: 'mercado', attendant: 'Luana', date: '2026-12-05', createdAt: '2026-12-05T09:00:00-03:00' },
  };
  let fin = ledger.withOperationalFinance(sampleFinance(), { stays: {}, roomCharges: {}, cashOuts, sales: {}, movements: {} });
  fin = { ...fin, cashOuts };
  assert.equal(Object.keys(fin.expenses).length, 1);
  assert.ok(fin.expenses['caixa-co1']);

  // Fuzzy duplicate detector spots the attendant cashOut immediately!
  const matches = dupMod.findPossibleDuplicateRecords(fin, inv.invoices, { date: '2026-12-05', amount: 85 });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].kind, 'cash_out');
  assert.equal(matches[0].id, 'co1');

  // Now link the invoice directly to co1
  const invoice = {
    id: 'nf-env-1',
    date: '2026-12-05',
    supplierName: 'Mercado Esquina',
    source: 'manual',
    totalAmount: 85,
    hotelAmount: 85,
    personalAmount: 0,
    items: [
      {
        id: 'i1', productId: 'leite', productName: 'Leite Integral 1L',
        category: 'cafe_manha', financeCategory: 'Café da Manhã', toLocation: 'Almoxarifado central',
        invoiceQuantity: 10, invoiceUnit: 'L', conversionFactor: 1, stockQuantity: 10, stockUnit: 'L',
        totalPrice: 45, unitStockCost: 4.5,
      },
      {
        id: 'i2', productId: 'detergente', productName: 'Detergente 5L',
        category: 'limpeza', financeCategory: 'Material de limpeza', toLocation: 'Almoxarifado central',
        invoiceQuantity: 2, invoiceUnit: 'galão', conversionFactor: 1, stockQuantity: 2, stockUnit: 'galão',
        totalPrice: 40, unitStockCost: 20,
      },
    ],
    payments: [{ id: 'p1', kind: 'attendant_cash_out', amount: 85, date: '2026-12-05', linkedCashOutId: 'co1' }],
    note: '',
    actor: 'Gerência',
    createdAt: stamp,
    updatedAt: stamp,
  };

  inv = invoicesMod.applyPurchaseInvoiceToInventory(inv, invoice, {}, stamp);
  fin = invoicesMod.applyPurchaseInvoiceToFinance(fin, invoice, stamp).next;

  // STILL ONLY 1 EXPENSE! Zero duplication, cash deducted only ONCE (1000 - 85 = 915)!
  assert.equal(Object.keys(fin.expenses).length, 1);
  assert.equal(fin.expenses['caixa-co1'].invoiceId, 'nf-env-1');
  assert.equal(fin.expenses['caixa-co1'].categoryBreakdown.length, 2);
  const ov = overviewMod.financeOverview(fin, { from: '2026-12-01', to: '2026-12-31' }, '2026-12-31');
  assert.equal(ov.balances.cash, 915);
  assert.equal(ov.expenses, 85);
  assert.equal(ov.costs.breakfast, 45); // Splits R$ 45 breakfast from R$ 40 cleaning!
  // Stock entered cleanly
  assert.equal(inv.products.leite.locationQuantities['Almoxarifado central'], 10);
  assert.equal(inv.products.detergente.locationQuantities['Almoxarifado central'], 3);
});

test('supplier invoice paid by credit card 2x schedules statements cleanly with exact breakdown', () => {
  const stamp = '2026-12-05T16:00:00Z';
  let fin = sampleFinance();
  fin = creditCards.upsertCreditCard(fin, {
    id: 'c1', bank: 'Itaú', holder: 'Fabrício', closingDay: 20, dueDay: 28, mixedPersonal: true,
  }, stamp);

  const invoice = {
    id: 'nf-card-1',
    date: '2026-12-05',
    supplierName: 'Distribuidora',
    source: 'manual',
    totalAmount: 150,
    hotelAmount: 150,
    personalAmount: 0,
    items: [
      {
        id: 'i1', productId: 'leite', productName: 'Leite Integral 1L',
        category: 'cafe_manha', financeCategory: 'Café da Manhã', toLocation: 'Almoxarifado central',
        invoiceQuantity: 30, invoiceUnit: 'L', conversionFactor: 1, stockQuantity: 30, stockUnit: 'L',
        totalPrice: 150, unitStockCost: 5,
      },
    ],
    payments: [{ id: 'p1', kind: 'card', amount: 150, date: '2026-12-05', installments: 2, cardId: 'c1' }],
    note: '',
    actor: 'Gerência',
    createdAt: stamp,
    updatedAt: stamp,
  };

  const { next, updatedPayments } = invoicesMod.applyPurchaseInvoiceToFinance(fin, invoice, stamp);
  assert.equal(updatedPayments[0].generatedExpenseIds.length, 2);
  assert.equal(Object.keys(next.cardStatements).length, 2);
  statements.validateCardStatements(next);
});

test('supplier invoice paid by simplified credit card 3x splits installments without requiring a registered card', () => {
  const stamp = '2026-12-05T16:00:00Z';
  const fin = sampleFinance();
  const invoice = {
    id: 'nf-card-simple',
    date: '2026-12-05',
    supplierName: 'Atacadão',
    source: 'manual',
    totalAmount: 300,
    hotelAmount: 300,
    personalAmount: 0,
    items: [
      {
        id: 'i1', productId: 'leite', productName: 'Leite Integral 1L',
        category: 'cafe_manha', financeCategory: 'Café da Manhã', toLocation: 'Almoxarifado central',
        invoiceQuantity: 60, invoiceUnit: 'L', conversionFactor: 1, stockQuantity: 60, stockUnit: 'L',
        totalPrice: 300, unitStockCost: 5,
      },
    ],
    payments: [{ id: 'p1', kind: 'card', amount: 300, date: '2026-12-05', installments: 3, dueDates: ['2026-12-05'] }],
    note: '',
    actor: 'Gerência',
    createdAt: stamp,
    updatedAt: stamp,
  };

  const { next, updatedPayments } = invoicesMod.applyPurchaseInvoiceToFinance(fin, invoice, stamp);
  assert.equal(updatedPayments[0].generatedExpenseIds.length, 3);
  assert.equal(Object.keys(next.cardStatements).length, 0);
  const ovDec = overviewMod.financeOverview(next, { from: '2026-12-01', to: '2026-12-31' }, '2026-12-31');
  const ovJan = overviewMod.financeOverview(next, { from: '2027-01-01', to: '2027-01-31' }, '2027-01-31');
  assert.equal(ovDec.costs.breakfast, 100);
  assert.equal(ovJan.costs.breakfast, 100);
  assert.equal(ovDec.balances.bank, 5000);
});
