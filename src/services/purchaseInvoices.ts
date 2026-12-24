import {
  PERSONAL_EXPENSE_CATEGORY,
  type ExpenseCategoryAllocation,
  type FinanceData,
  type FinanceExpense,
} from '../types/finance';
import {
  SALES_CATEGORY_ID,
  financeCategoryForStock,
  normalizedStockQuantity,
  stockCategoriesOf,
  type InventoryData,
  type PurchaseInvoice,
  type PurchaseInvoiceItem,
  type PurchasePaymentLine,
  type StockMovement,
  type StockProduct,
  type SupplierProductMapping,
} from '../types/inventory';
import { db, get, ref } from './pocketbaseRealtime';
import { updateFinance } from './financeStore';
import { syncFrigobarCatalog, withStockProductLocks } from './frigobarStore';
import { effectiveStockQuantity, inventoryUnitCost, weightedInventoryCost } from './inventoryCost';
import { normalizeInventory, updateInventory } from './inventoryStore';
import { cardDisplayCategory, createSimplifiedCardPurchase, findCreditCard, scheduleCardPurchaseWithInstallments } from './creditCards';
import { findInvoiceExactDuplicate } from './duplicateDetection';
import { financeCents, financeMoney, isFinanceDateKey, splitCentsByExpenseCategories, withExpensePaymentTotals } from './financePayments';
import { deleteStockMovement } from './inventoryDeletion';
import { deleteFinancialExpense } from './financeDeletion';

export interface ParsedInvoiceItem {
  supplierItemCode?: string;
  ean?: string;
  name: string;
  unit: string;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
}

export interface ParsedInvoiceDraft {
  source: 'xml' | 'photo_ai';
  supplierName: string;
  supplierCnpj?: string;
  invoiceNumber?: string;
  accessKey?: string;
  date?: string;
  totalAmount: number;
  items: ParsedInvoiceItem[];
  boletos?: { dueDate: string; amount: number }[];
  note?: string;
}

function normalizeLookupKey(value: string): string {
  return value
    .trim()
    .toLocaleLowerCase('pt-BR')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function supplierKeyOf(supplierCnpj?: string, supplierName?: string): string {
  const cnpj = (supplierCnpj ?? '').replace(/\D+/g, '');
  if (cnpj.length >= 11) return `cnpj:${cnpj}`;
  const name = normalizeLookupKey(supplierName ?? '');
  return name ? `name:${name}` : 'generic';
}

export function mappingIdFor(supplierKey: string, supplierItemCode?: string, supplierItemName?: string): string {
  const itemKey = (supplierItemCode && supplierItemCode.trim())
    ? `code:${normalizeLookupKey(supplierItemCode)}`
    : `desc:${normalizeLookupKey(supplierItemName ?? '')}`;
  return `${supplierKey}__${itemKey}`.replace(/[.#$/[\]]/g, '_');
}

export function suggestProductMapping(
  inventory: Pick<InventoryData, 'products' | 'supplierMappings'>,
  supplierCnpj: string | undefined,
  supplierName: string | undefined,
  item: { supplierItemCode?: string; ean?: string; name: string },
): { productId: string; conversionFactor: number; toLocation?: string } | null {
  const sKey = supplierKeyOf(supplierCnpj, supplierName);
  const mappings = inventory.supplierMappings ?? {};
  // 1) Exact supplier mapping by code or description
  const candidates = [
    item.supplierItemCode ? mappingIdFor(sKey, item.supplierItemCode, item.name) : '',
    mappingIdFor(sKey, undefined, item.name),
  ].filter(Boolean);
  for (const key of candidates) {
    const found = mappings[key];
    if (found && inventory.products[found.productId] && inventory.products[found.productId].active !== false) {
      return {
        productId: found.productId,
        conversionFactor: found.conversionFactor > 0 ? found.conversionFactor : 1,
        toLocation: found.toLocation,
      };
    }
  }
  // 2) Fallback: match by EAN / SKU or normalized product name
  const products = Object.values(inventory.products).filter((p) => p.active !== false);
  const cleanEan = (item.ean ?? '').replace(/\D+/g, '');
  if (cleanEan.length >= 8) {
    const byEan = products.find((p) => p.sku.replace(/\D+/g, '') === cleanEan);
    if (byEan) return { productId: byEan.id, conversionFactor: 1 };
  }
  const normName = normalizeLookupKey(item.name);
  if (normName) {
    const exactName = products.find((p) => normalizeLookupKey(p.name) === normName);
    if (exactName) return { productId: exactName.id, conversionFactor: 1 };
  }
  return null;
}

/**
 * Extracts structured invoice data from a Brazilian NF-e / NFC-e XML document.
 * Works both in browser (DOMParser) and Node.js (tag parser fallback) with zero dependencies.
 */
export function parseNfeXml(xmlText: string): ParsedInvoiceDraft {
  const xml = xmlText.trim();
  if (!xml || !/<(?:infNFe|NFe|nfeProc)\b/i.test(xml)) {
    throw new Error('O arquivo enviado não parece ser um XML válido de NF-e ou NFC-e.');
  }

  const tagValue = (block: string, tag: string): string => {
    const match = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:[a-zA-Z0-9_-]+:)?${tag}>`, 'i').exec(block);
    return match ? match[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').trim() : '';
  };

  const allBlocks = (block: string, tag: string): string[] => {
    const out: string[] = [];
    const regex = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tag}\\b[^>]*>[\\s\\S]*?</(?:[a-zA-Z0-9_-]+:)?${tag}>`, 'gi');
    let match: RegExpExecArray | null;
    while ((match = regex.exec(block)) !== null) out.push(match[0]);
    return out;
  };

  const idAttr = /<infNFe\b[^>]*\bId=["']NFe(\d{44})["']/i.exec(xml);
  const chNFe = tagValue(xml, 'chNFe').replace(/\D+/g, '');
  const accessKey = idAttr?.[1] || (chNFe.length === 44 ? chNFe : undefined);

  const ideBlock = allBlocks(xml, 'ide')[0] ?? xml;
  const emitBlock = allBlocks(xml, 'emit')[0] ?? '';
  const totalBlock = allBlocks(xml, 'ICMSTot')[0] ?? '';

  const invoiceNumber = tagValue(ideBlock, 'nNF') || undefined;
  const dhEmi = tagValue(ideBlock, 'dhEmi') || tagValue(ideBlock, 'dEmi');
  const dateMatch = /^(\d{4}-\d{2}-\d{2})/.exec(dhEmi);
  const date = dateMatch ? dateMatch[1] : undefined;

  const supplierName = tagValue(emitBlock, 'xFant') || tagValue(emitBlock, 'xNome') || 'Fornecedor da NF-e';
  const supplierCnpj = (tagValue(emitBlock, 'CNPJ') || tagValue(emitBlock, 'CPF')).replace(/\D+/g, '') || undefined;

  const detBlocks = allBlocks(xml, 'det');
  if (detBlocks.length === 0) {
    throw new Error('Nenhum produto (<det>) foi encontrado no XML da nota.');
  }

  const rawItems: ParsedInvoiceItem[] = [];
  for (const det of detBlocks) {
    const prod = allBlocks(det, 'prod')[0] ?? det;
    const name = tagValue(prod, 'xProd');
    if (!name) continue;
    const cProd = tagValue(prod, 'cProd') || undefined;
    const cEAN = tagValue(prod, 'cEAN');
    const ean = cEAN && !/sem gtin/i.test(cEAN) ? cEAN : undefined;
    const unit = tagValue(prod, 'uCom') || 'un.';
    const quantity = Number(tagValue(prod, 'qCom')) || 0;
    const vProd = Number(tagValue(prod, 'vProd')) || 0;
    const vDesc = Number(tagValue(prod, 'vDesc')) || 0;
    const vFrete = Number(tagValue(prod, 'vFrete')) || 0;
    const vOutro = Number(tagValue(prod, 'vOutro')) || 0;
    const totalPrice = financeMoney(Math.max(0, vProd - vDesc + vFrete + vOutro));
    const unitPrice = quantity > 0 ? Math.round((totalPrice / quantity) * 10000) / 10000 : Number(tagValue(prod, 'vUnCom')) || 0;
    rawItems.push({ supplierItemCode: cProd, ean, name, unit, quantity, unitPrice, totalPrice });
  }

  const itemsSum = rawItems.reduce((sum, item) => sum + financeCents(item.totalPrice), 0) / 100;
  const vNF = Number(tagValue(totalBlock, 'vNF')) || itemsSum;

  const dupBlocks = allBlocks(xml, 'dup');
  const boletos = dupBlocks
    .map((dup) => ({
      dueDate: tagValue(dup, 'dVenc').slice(0, 10),
      amount: financeMoney(Number(tagValue(dup, 'vDup')) || 0),
    }))
    .filter((b) => isFinanceDateKey(b.dueDate) && b.amount > 0);

  return {
    source: 'xml',
    supplierName,
    supplierCnpj,
    invoiceNumber,
    accessKey,
    date,
    totalAmount: financeMoney(vNF),
    items: rawItems,
    ...(boletos.length > 0 ? { boletos } : {}),
  };
}

/**
 * Aggregates invoice items into clean category allocations (hotel categories +
 * optional Retirada / Uso pessoal), returning primary category and exact sums.
 */
export function buildInvoiceCategoryBreakdown(items: PurchaseInvoiceItem[]): {
  breakdown: ExpenseCategoryAllocation[];
  primaryCategory: string;
  totalAmount: number;
  hotelAmount: number;
  personalAmount: number;
} {
  const hotelMap = new Map<string, number>();
  let personalCents = 0;
  let hotelCents = 0;

  for (const item of items) {
    const cents = financeCents(item.totalPrice);
    if (!Number.isFinite(cents) || cents <= 0) continue;
    if (item.isPersonal) {
      personalCents += cents;
    } else {
      const cat = (item.financeCategory || 'Estoque').trim() || 'Estoque';
      hotelMap.set(cat, (hotelMap.get(cat) ?? 0) + cents);
      hotelCents += cents;
    }
  }

  const sortedHotel = [...hotelMap.entries()].sort((a, b) => b[1] - a[1]);
  const breakdown: ExpenseCategoryAllocation[] = sortedHotel.map(([category, cents]) => ({
    category,
    amount: cents / 100,
  }));
  if (personalCents > 0) {
    breakdown.push({
      category: PERSONAL_EXPENSE_CATEGORY,
      amount: personalCents / 100,
      isPersonal: true,
    });
  }

  const primaryCategory = sortedHotel[0]?.[0] ?? (personalCents > 0 ? PERSONAL_EXPENSE_CATEGORY : 'Estoque');
  return {
    breakdown,
    primaryCategory,
    totalAmount: (hotelCents + personalCents) / 100,
    hotelAmount: hotelCents / 100,
    personalAmount: personalCents / 100,
  };
}

export function validatePurchaseInvoice(
  inventory: InventoryData,
  invoice: PurchaseInvoice,
): void {
  if (!invoice.id || !isFinanceDateKey(invoice.date)) throw new Error('Informe uma data válida para a nota de compra.');
  if (!invoice.supplierName.trim()) throw new Error('Informe o nome do fornecedor ou estabelecimento.');
  if (!invoice.items.length) throw new Error('Adicione ao menos um item à nota de compra.');
  if (!invoice.payments.length) throw new Error('Informe ao menos uma forma de pagamento para a nota.');

  const dup = findInvoiceExactDuplicate(inventory.invoices, invoice);
  if (dup) throw new Error(dup.reason);

  let itemsTotalCents = 0;
  for (const item of invoice.items) {
    if (!Number.isFinite(item.totalPrice) || item.totalPrice < 0) throw new Error(`Confira o valor do item "${item.productName}".`);
    itemsTotalCents += financeCents(item.totalPrice);
    if (!item.isPersonal) {
      if (!item.productId || !inventory.products[item.productId]) {
        throw new Error(`Selecione ou cadastre o produto para o item "${item.productName}".`);
      }
      if (inventory.products[item.productId].active === false) {
        throw new Error(`O produto "${inventory.products[item.productId].name}" está arquivado.`);
      }
      if (!Number.isFinite(item.invoiceQuantity) || item.invoiceQuantity <= 0 || !Number.isFinite(item.conversionFactor) || item.conversionFactor <= 0) {
        throw new Error(`Informe quantidade e fator de conversão válidos para "${item.productName}".`);
      }
      if (!item.toLocation.trim()) throw new Error(`Informe o local de destino para "${item.productName}".`);
    }
  }

  const paymentsTotalCents = invoice.payments.reduce((sum, p) => sum + financeCents(p.amount), 0);
  if (itemsTotalCents > 0 && Math.abs(paymentsTotalCents - itemsTotalCents) > 1) {
    throw new Error(
      `A soma dos pagamentos (R$ ${(paymentsTotalCents / 100).toFixed(2).replace('.', ',')}) diverge do total dos itens da nota (R$ ${(itemsTotalCents / 100).toFixed(2).replace('.', ',')}).`,
    );
  }
}

/**
 * Pure Inventory state transition for a multi-item PurchaseInvoice:
 * updates every product's locationQuantities, last cost, weighted averageCost,
 * creates StockMovements marked `skipFinanceExpense: true` (preventing per-item
 * duplicate expenses!), saves supplier product mappings, and stores the invoice.
 */
export function applyPurchaseInvoiceToInventory(
  current: InventoryData,
  invoice: PurchaseInvoice,
  receptionQuantities: Record<string, number> = {},
  stamp = invoice.createdAt,
): InventoryData {
  validatePurchaseInvoice(current, invoice);

  const products: Record<string, StockProduct> = { ...current.products };
  const movements: Record<string, StockMovement> = { ...current.movements };
  const supplierMappings: Record<string, SupplierProductMapping> = { ...(current.supplierMappings ?? {}) };
  const sKey = supplierKeyOf(invoice.supplierCnpj, invoice.supplierName);
  const categories = stockCategoriesOf(current);
  const itemsWithMovements: PurchaseInvoiceItem[] = [];

  for (const item of invoice.items) {
    if (item.isPersonal || !item.productId) {
      itemsWithMovements.push(item);
      continue;
    }
    const product = products[item.productId];
    const stockQty = normalizedStockQuantity(item.invoiceQuantity * item.conversionFactor);
    const unitCost = stockQty > 0 ? Math.round((item.totalPrice / stockQty) * 10000) / 10000 : 0;
    const locations = { ...product.locationQuantities };
    const dest = item.toLocation.trim();
    locations[dest] = normalizedStockQuantity(Number(locations[dest] ?? 0) + stockQty);

    const prevAvg = inventoryUnitCost(product);
    const curQty = effectiveStockQuantity(product, receptionQuantities[product.id]);
    const nextAvg = weightedInventoryCost(curQty, prevAvg, stockQty, unitCost);
    const movementId = item.movementId || `inv-${invoice.id}-${item.id}`;

    const movement: StockMovement = {
      id: movementId,
      productId: product.id,
      productName: product.name,
      category: product.category,
      type: 'entrada',
      quantity: stockQty,
      unit: product.unit,
      fromLocation: '',
      toLocation: dest,
      reference: [invoice.supplierName, invoice.invoiceNumber ? `NF ${invoice.invoiceNumber}` : ''].filter(Boolean).join(' · '),
      note: [
        item.conversionFactor !== 1 ? `Nota: ${item.invoiceQuantity} ${item.invoiceUnit} × ${item.conversionFactor}` : '',
        invoice.note,
      ].filter(Boolean).join(' · '),
      actor: invoice.actor,
      unitPrice: unitCost,
      unitCost,
      previousUnitCost: Number(product.cost) || 0,
      previousAverageCost: prevAvg,
      invoiceId: invoice.id,
      skipFinanceExpense: true,
      financeSynced: true,
      createdAt: stamp,
    };

    movements[movementId] = movement;
    products[product.id] = {
      ...product,
      locationQuantities: locations,
      cost: unitCost,
      averageCost: nextAvg,
      updatedAt: stamp,
    };
    // Update running receptionQuantity in case the same product appears twice in one invoice
    if (product.category === SALES_CATEGORY_ID && dest === 'Geladeira - Recepção' && receptionQuantities[product.id] !== undefined) {
      receptionQuantities[product.id] = normalizedStockQuantity(receptionQuantities[product.id] + stockQty);
    }

    if (item.supplierItemName || item.supplierItemCode) {
      const mId = mappingIdFor(sKey, item.supplierItemCode, item.supplierItemName || product.name);
      supplierMappings[mId] = {
        id: mId,
        supplierKey: sKey,
        ...(item.supplierItemCode ? { supplierItemCode: item.supplierItemCode } : {}),
        supplierItemName: item.supplierItemName || product.name,
        productId: product.id,
        conversionFactor: item.conversionFactor,
        toLocation: dest,
        updatedAt: stamp,
      };
    }

    itemsWithMovements.push({
      ...item,
      stockQuantity: stockQty,
      unitStockCost: unitCost,
      financeCategory: item.financeCategory || financeCategoryForStock(product.category, categories),
      movementId,
    });
  }

  const savedInvoice: PurchaseInvoice = {
    ...invoice,
    items: itemsWithMovements,
    updatedAt: stamp,
  };

  return {
    ...current,
    products,
    movements,
    supplierMappings,
    invoices: { ...(current.invoices ?? {}), [invoice.id]: savedInvoice },
  };
}

/**
 * Pure Finance state transition for a multi-item PurchaseInvoice:
 * - Creates consolidated expense(s) with exact `categoryBreakdown` for Pix, Cofre, Boleto(s), or Card(s)
 * - Links to an existing attendant CashOut (`caixa-*`) or existing FinanceExpense WITHOUT creating a duplicate!
 */
export function applyPurchaseInvoiceToFinance(
  current: FinanceData,
  invoice: PurchaseInvoice,
  stamp = invoice.createdAt,
): { next: FinanceData; updatedPayments: PurchasePaymentLine[] } {
  const { breakdown, primaryCategory } = buildInvoiceCategoryBreakdown(invoice.items);
  const allPersonal = breakdown.length > 0 && breakdown.every((b) => Boolean(b.isPersonal));
  const summaryNote = [
    invoice.supplierName,
    invoice.invoiceNumber ? `NF ${invoice.invoiceNumber}` : '',
    `${invoice.items.length} item(ns)`,
    invoice.note,
  ].filter(Boolean).join(' · ');

  let next: FinanceData = { ...current, expenses: { ...current.expenses } };
  const updatedPayments: PurchasePaymentLine[] = [];

  // Track remaining exact cents per category across all payment lines so the sum
  // across mixed/split payments ALWAYS matches every category total to 0 cents!
  const remainingBreakdown = breakdown.map((b) => ({
    category: b.category,
    isPersonal: Boolean(b.isPersonal),
    cents: financeCents(b.amount),
  }));

  const takeBreakdownForCents = (targetCents: number): ExpenseCategoryAllocation[] => {
    const active = remainingBreakdown.filter((item) => item.cents > 0);
    if (active.length === 0 || targetCents <= 0) return [];
    const totalRemaining = active.reduce((sum, item) => sum + item.cents, 0);
    if (targetCents >= totalRemaining) {
      const taken = active.map((item) => ({
        category: item.category,
        amount: item.cents / 100,
        ...(item.isPersonal ? { isPersonal: true } : {}),
      }));
      active.forEach((item) => { item.cents = 0; });
      return taken;
    }
    const slices = splitCentsByExpenseCategories(
      {
        category: primaryCategory,
        plannedAmount: totalRemaining / 100,
        isPersonal: allPersonal,
        categoryBreakdown: active.map((item) => ({ category: item.category, amount: item.cents / 100, isPersonal: item.isPersonal })),
      },
      targetCents,
    );
    const out: ExpenseCategoryAllocation[] = [];
    for (let i = 0; i < active.length; i += 1) {
      const take = Math.min(active[i].cents, Math.max(0, slices[i]?.cents ?? 0));
      active[i].cents -= take;
      if (take > 0) {
        out.push({
          category: active[i].category,
          amount: take / 100,
          ...(active[i].isPersonal ? { isPersonal: true } : {}),
        });
      }
    }
    return out;
  };

  for (const pay of invoice.payments) {
    const payCents = financeCents(pay.amount);
    if (!Number.isFinite(payCents) || payCents <= 0) continue;

    const lineBreakdown = takeBreakdownForCents(payCents);
    const linePrimary = lineBreakdown.find((b) => !b.isPersonal)?.category ?? lineBreakdown[0]?.category ?? primaryCategory;
    const lineAllPersonal = lineBreakdown.length > 0 && lineBreakdown.every((b) => Boolean(b.isPersonal));
    const lineNote = [summaryNote, pay.note].filter(Boolean).join(' · ');

    if (pay.kind === 'attendant_cash_out') {
      if (!pay.linkedCashOutId) throw new Error('Selecione a saída do caixa do plantonista para vincular.');
      const expId = `caixa-${pay.linkedCashOutId}`;
      const existing = next.expenses[expId];
      if (!existing || next.suppressed[expId]) {
        throw new Error('A saída do caixa do plantonista selecionada não foi encontrada no Financeiro.');
      }
      // Enrich existing CashOut expense with invoiceId & categoryBreakdown (if amounts align) — ZERO new expense created!
      const sameAmount = Math.abs(financeCents(existing.plannedAmount) - payCents) <= 5;
      next.expenses[expId] = {
        ...existing,
        invoiceId: invoice.id,
        ...(sameAmount && lineBreakdown.length > 0 ? { categoryBreakdown: lineBreakdown } : {}),
        updatedAt: stamp,
      };
      updatedPayments.push({ ...pay, generatedExpenseIds: [] });
      continue;
    }

    if (pay.kind === 'existing_expense') {
      if (!pay.linkedExpenseId) throw new Error('Selecione a despesa existente para vincular.');
      const existing = next.expenses[pay.linkedExpenseId];
      if (!existing || next.suppressed[pay.linkedExpenseId]) {
        throw new Error('A despesa selecionada para vínculo não foi encontrada.');
      }
      const sameAmount = Math.abs(financeCents(existing.plannedAmount) - payCents) <= 5;
      next.expenses[pay.linkedExpenseId] = {
        ...existing,
        invoiceId: invoice.id,
        ...(sameAmount && !existing.categoryBreakdown?.length && lineBreakdown.length > 0 ? { categoryBreakdown: lineBreakdown } : {}),
        updatedAt: stamp,
      };
      updatedPayments.push({ ...pay, generatedExpenseIds: [] });
      continue;
    }

    if (pay.kind === 'pix_bank' || pay.kind === 'cofre') {
      if (!isFinanceDateKey(pay.date)) throw new Error('Informe uma data válida para o pagamento da nota.');
      const expId = `inv-${invoice.id}-${pay.id}`;
      const isCash = pay.kind === 'cofre';
      const base: FinanceExpense = {
        id: expId,
        dueDate: pay.date,
        ...(invoice.date <= pay.date ? { purchaseDate: invoice.date } : {}),
        category: linePrimary,
        ...(lineAllPersonal ? { isPersonal: true } : {}),
        ...(lineBreakdown.length > 0 ? { categoryBreakdown: lineBreakdown } : {}),
        invoiceId: invoice.id,
        purchaseMethod: isCash ? 'cash' : 'pix',
        plannedAmount: payCents / 100,
        paidCash: isCash ? payCents / 100 : 0,
        paidBank: isCash ? 0 : payCents / 100,
        paidOyo: 0,
        note: lineNote,
        createdAt: stamp,
        updatedAt: stamp,
      };
      next.expenses[expId] = withExpensePaymentTotals(undefined, base, pay.date, expId);
      updatedPayments.push({ ...pay, generatedExpenseIds: [expId] });
      continue;
    }

    if (pay.kind === 'boleto') {
      const dueDates = (pay.dueDates?.length ? pay.dueDates : [pay.date]).filter(isFinanceDateKey);
      if (dueDates.length === 0) throw new Error('Informe ao menos um vencimento válido para o boleto.');
      const count = dueDates.length;
      const basePart = Math.floor(payCents / count);
      const rem = payCents - basePart * count;
      const generated: string[] = [];
      const boletoRemaining = lineBreakdown.map((b) => ({
        category: b.category,
        isPersonal: Boolean(b.isPersonal),
        cents: financeCents(b.amount),
      }));
      for (let i = 0; i < count; i += 1) {
        const partCents = basePart + (i === 0 ? rem : 0);
        const expId = count === 1 ? `inv-${invoice.id}-${pay.id}` : `inv-${invoice.id}-${pay.id}-b${i + 1}`;
        const activeRem = boletoRemaining.filter((item) => item.cents > 0);
        const remSum = activeRem.reduce((sum, item) => sum + item.cents, 0);
        let partBreakdown: ExpenseCategoryAllocation[] = [];
        if (i === count - 1 || partCents >= remSum) {
          partBreakdown = activeRem.map((item) => ({ category: item.category, amount: item.cents / 100, ...(item.isPersonal ? { isPersonal: true } : {}) }));
          activeRem.forEach((item) => { item.cents = 0; });
        } else if (activeRem.length > 0) {
          const partSlices = splitCentsByExpenseCategories(
            { category: linePrimary, plannedAmount: remSum / 100, isPersonal: lineAllPersonal, categoryBreakdown: activeRem.map((item) => ({ category: item.category, amount: item.cents / 100, isPersonal: item.isPersonal })) },
            partCents,
          );
          for (let j = 0; j < activeRem.length; j += 1) {
            const take = Math.min(activeRem[j].cents, Math.max(0, partSlices[j]?.cents ?? 0));
            activeRem[j].cents -= take;
            if (take > 0) partBreakdown.push({ category: activeRem[j].category, amount: take / 100, ...(activeRem[j].isPersonal ? { isPersonal: true } : {}) });
          }
        }
        next.expenses[expId] = {
          id: expId,
          dueDate: dueDates[i],
          ...(invoice.date <= dueDates[i] ? { purchaseDate: invoice.date } : {}),
          category: linePrimary,
          ...(lineAllPersonal ? { isPersonal: true } : {}),
          ...(partBreakdown.length > 0 ? { categoryBreakdown: partBreakdown } : {}),
          ...(count > 1 ? { installment: { groupId: `inv-${invoice.id}-${pay.id}`, index: i + 1, total: count } } : {}),
          invoiceId: invoice.id,
          plannedAmount: partCents / 100,
          paidCash: 0,
          paidBank: 0,
          paidOyo: 0,
          note: [lineNote, count > 1 ? `Boleto ${i + 1}/${count}` : 'Boleto'].filter(Boolean).join(' · '),
          createdAt: stamp,
          updatedAt: stamp,
        };
        generated.push(expId);
      }
      updatedPayments.push({ ...pay, dueDates, generatedExpenseIds: generated });
      continue;
    }

    if (pay.kind === 'card') {
      const cardRef = pay.cardId || pay.cardCategory;
      const card = cardRef ? findCreditCard(next, cardRef) : undefined;
      if (cardRef && !card) throw new Error('Selecione um cartão cadastrado para o pagamento da nota.');
      if (card) {
        const res = scheduleCardPurchaseWithInstallments(
          next,
          {
            baseId: `inv-${invoice.id}-${pay.id}`,
            cardRef: cardDisplayCategory(card),
            category: linePrimary,
            purchaseDate: invoice.date,
            totalAmount: payCents / 100,
            installments: Math.max(1, Math.trunc(pay.installments || 1)),
            firstDueDate: pay.dueDates?.[0],
            isPersonal: lineAllPersonal,
            categoryBreakdown: lineBreakdown,
            invoiceId: invoice.id,
            note: lineNote,
          },
          stamp,
        );
        next = res.next;
        updatedPayments.push({
          ...pay,
          cardId: card.id,
          cardCategory: cardDisplayCategory(card),
          generatedExpenseIds: res.expenseIds,
        });
      } else {
        const res = createSimplifiedCardPurchase(
          next,
          {
            baseId: `inv-${invoice.id}-${pay.id}`,
            category: linePrimary,
            purchaseDate: invoice.date,
            totalAmount: payCents / 100,
            installments: Math.max(1, Math.trunc(pay.installments || 1)),
            firstInstallmentDate: pay.dueDates?.[0],
            isPersonal: lineAllPersonal,
            categoryBreakdown: lineBreakdown,
            invoiceId: invoice.id,
            note: lineNote,
          },
          stamp,
        );
        next = res.next;
        updatedPayments.push({
          ...pay,
          generatedExpenseIds: res.expenseIds,
        });
      }
    }
  }

  return { next, updatedPayments };
}

/**
 * Saves a PurchaseInvoice end-to-end: commits Finance first (so any validation error
 * like paid statement or missing CashOut aborts cleanly without touching stock),
 * then commits Inventory under product locks (syncing Geladeira if needed).
 */
export async function savePurchaseInvoice(invoice: PurchaseInvoice): Promise<void> {
  const stamp = new Date().toISOString();
  // Pre-validate inventory side before writing Finance
  const invSnap = normalizeInventory((await get(ref(db, 'erp_geral/estoque'))).val());
  validatePurchaseInvoice(invSnap, invoice);

  let savedPayments = invoice.payments;
  await updateFinance((current) => {
    const result = applyPurchaseInvoiceToFinance(current, invoice, stamp);
    savedPayments = result.updatedPayments;
    return result.next;
  });

  const finalInvoice: PurchaseInvoice = { ...invoice, payments: savedPayments, updatedAt: stamp };
  const productIds = [...new Set(finalInvoice.items.filter((i) => !i.isPersonal && i.productId).map((i) => i.productId!))];

  const applyStock = async () => {
    const receptionQuantities: Record<string, number> = {};
    const hasFrigobar = productIds.some((pid) => invSnap.products[pid]?.category === SALES_CATEGORY_ID);
    if (hasFrigobar) {
      await syncFrigobarCatalog(normalizeInventory((await get(ref(db, 'erp_geral/estoque'))).val()));
      for (const pid of productIds) {
        if (invSnap.products[pid]?.category === SALES_CATEGORY_ID) {
          receptionQuantities[pid] = Number((await get(ref(db, `erp_geral/frigobar/operations/stock/${pid}`))).val() ?? 0);
        }
      }
    }
    await updateInventory((current) => applyPurchaseInvoiceToInventory(current, finalInvoice, receptionQuantities, stamp));
    if (hasFrigobar) {
      await syncFrigobarCatalog(normalizeInventory((await get(ref(db, 'erp_geral/estoque'))).val()));
    }
  };

  try {
    if (productIds.length > 0) {
      await withStockProductLocks(productIds, applyStock);
    } else {
      await applyStock();
    }
  } catch (stockError) {
    // Compensating rollback so finance never keeps orphan entries if inventory commit fails
    try {
      const generatedIds = savedPayments.flatMap((p) => p.generatedExpenseIds ?? []);
      const linkedIds = [
        ...savedPayments.filter((p) => p.linkedCashOutId).map((p) => `caixa-${p.linkedCashOutId}`),
        ...savedPayments.filter((p) => p.linkedExpenseId).map((p) => p.linkedExpenseId!),
      ];
      await updateFinance((current) => {
        const expenses = { ...current.expenses };
        const cardStatements = { ...(current.cardStatements ?? {}) };
        for (const expId of generatedIds) {
          const exp = expenses[expId];
          if (exp?.cardStatementId && cardStatements[exp.cardStatementId]) {
            const st = { ...cardStatements[exp.cardStatementId], originalDueDates: { ...cardStatements[exp.cardStatementId].originalDueDates } };
            delete st.originalDueDates[expId];
            if (Object.keys(st.originalDueDates).length === 0) delete cardStatements[exp.cardStatementId];
            else cardStatements[exp.cardStatementId] = st;
          }
          delete expenses[expId];
        }
        for (const linkedId of linkedIds) {
          if (expenses[linkedId]?.invoiceId === invoice.id) {
            const cleaned = { ...expenses[linkedId] };
            delete cleaned.invoiceId;
            delete cleaned.categoryBreakdown;
            expenses[linkedId] = cleaned;
          }
        }
        return { ...current, expenses, cardStatements };
      });
    } catch { /* best-effort rollback */ }
    throw stockError;
  }
}

/**
 * Reverses a PurchaseInvoice cleanly: reverses its stock movements, deletes ONLY
 * expenses generated by this invoice, and unlinks (without deleting!) any linked
 * attendant CashOut or pre-existing manual expense.
 */
export async function deletePurchaseInvoice(invoice: PurchaseInvoice): Promise<void> {
  // 0) Pre-check available stock across all items so we never half-reverse a multi-item invoice
  const invSnap = normalizeInventory((await get(ref(db, 'erp_geral/estoque'))).val());
  const requiredByProductLocation = new Map<string, { productId: string; location: string; qty: number; name: string }>();
  for (const item of invoice.items) {
    if (!item.movementId) continue;
    const mov = invSnap.movements[item.movementId];
    if (!mov || !mov.toLocation) continue;
    const key = `${mov.productId}::${mov.toLocation}`;
    const existing = requiredByProductLocation.get(key);
    requiredByProductLocation.set(key, {
      productId: mov.productId,
      location: mov.toLocation,
      qty: (existing?.qty ?? 0) + mov.quantity,
      name: mov.productName || item.productName,
    });
  }
  for (const req of requiredByProductLocation.values()) {
    const product = invSnap.products[req.productId];
    if (!product) continue;
    let available = Number(product.locationQuantities?.[req.location] ?? 0);
    if (product.category === SALES_CATEGORY_ID && req.location === 'Geladeira - Recepção') {
      await syncFrigobarCatalog(invSnap);
      available = Number((await get(ref(db, `erp_geral/frigobar/operations/stock/${req.productId}`))).val() ?? 0);
    }
    if (available + 1e-9 < req.qty) {
      throw new Error(`Não foi possível estornar a nota: parte do item "${req.name}" em "${req.location}" já foi consumida ou transferida.`);
    }
  }

  // 1) Reverse all generated stock movements
  for (const item of invoice.items) {
    if (item.movementId) {
      await deleteStockMovement(item.movementId, { allowInvoiceMovement: true });
    }
  }
  // 2) Delete expenses generated by this invoice; unlink existing expenses/cashOuts
  const generatedIds = invoice.payments.flatMap((p) => p.generatedExpenseIds ?? []);
  for (const expId of generatedIds) {
    const snap = await get(ref(db, `erp_geral/financeiro/expenses/${expId}`));
    if (snap.exists()) {
      await deleteFinancialExpense(snap.val() as FinanceExpense);
    }
  }
  const linkedIds = [
    ...invoice.payments.filter((p) => p.linkedCashOutId).map((p) => `caixa-${p.linkedCashOutId}`),
    ...invoice.payments.filter((p) => p.linkedExpenseId).map((p) => p.linkedExpenseId!),
  ];
  if (linkedIds.length > 0) {
    await updateFinance((current) => {
      const expenses = { ...current.expenses };
      for (const id of linkedIds) {
        const exp = expenses[id];
        if (exp && exp.invoiceId === invoice.id) {
          const cleaned = { ...exp };
          delete cleaned.invoiceId;
          delete cleaned.categoryBreakdown;
          cleaned.updatedAt = new Date().toISOString();
          expenses[id] = cleaned;
        }
      }
      return { ...current, expenses };
    });
  }
  // 3) Remove invoice record from inventory
  await updateInventory((current) => {
    const invoices = { ...(current.invoices ?? {}) };
    delete invoices[invoice.id];
    return { ...current, invoices };
  });
}
