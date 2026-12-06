import type { FinanceData } from '../types/finance';
import type { PurchaseInvoice } from '../types/inventory';
import { MANAGEMENT_COLLECTION_REASON } from '../types/reception';
import { cardStatementPending, expenseRegistrationDate } from './cardStatements';
import { financeCents, isFinanceDateKey } from './financePayments';

export interface DuplicateMatch {
  kind: 'cash_out' | 'expense' | 'invoice' | 'card_statement';
  id: string;
  date: string;
  amount: number;
  title: string;
  detail: string;
  alreadyLinkedInvoiceId?: string;
}

const DAY_MS = 86_400_000;

function normalizeText(value: string): string {
  return value
    .trim()
    .toLocaleLowerCase('pt-BR')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '');
}

function dayDiff(a: string, b: string): number {
  if (!isFinanceDateKey(a) || !isFinanceDateKey(b)) return Infinity;
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS;
}

/**
 * Blocks exact duplicate supplier invoices by 44-digit NF-e accessKey or
 * identical (supplier + invoiceNumber + date).
 */
export function findInvoiceExactDuplicate(
  invoices: Record<string, PurchaseInvoice> | undefined,
  candidate: {
    id?: string;
    accessKey?: string;
    supplierName?: string;
    supplierCnpj?: string;
    invoiceNumber?: string;
    date?: string;
  },
): { reason: string; existing: PurchaseInvoice } | null {
  const list = Object.values(invoices ?? {}).filter((item) => item.id !== candidate.id);
  const cleanKey = (candidate.accessKey ?? '').replace(/\D+/g, '');
  if (cleanKey.length === 44) {
    const byKey = list.find((item) => (item.accessKey ?? '').replace(/\D+/g, '') === cleanKey);
    if (byKey) {
      return {
        reason: `Esta NF-e/NFC-e (chave ${cleanKey.slice(0, 10)}…${cleanKey.slice(-6)}) já foi importada em ${byKey.date.split('-').reverse().join('/')}.`,
        existing: byKey,
      };
    }
  }
  const cleanNum = normalizeText(candidate.invoiceNumber ?? '');
  const cleanSupplier = normalizeText(candidate.supplierCnpj || candidate.supplierName || '');
  if (cleanNum && cleanSupplier && candidate.date) {
    const byNumber = list.find((item) => {
      const itemNum = normalizeText(item.invoiceNumber ?? '');
      const itemSupplier = normalizeText(item.supplierCnpj || item.supplierName || '');
      return itemNum === cleanNum && itemSupplier === cleanSupplier && item.date === candidate.date;
    });
    if (byNumber) {
      return {
        reason: `Já existe uma nota nº ${byNumber.invoiceNumber} de ${byNumber.supplierName} em ${byNumber.date.split('-').reverse().join('/')}.`,
        existing: byNumber,
      };
    }
  }
  return null;
}

/**
 * Cross-module fuzzy duplicate detector (±3 days, ±R$ 0.05 tolerance).
 * Cross-checks Attendant CashOuts, Manual/Card Expenses, Saved Supplier Invoices,
 * and Open Card Statements so the user can link instead of duplicating.
 */
export function findPossibleDuplicateRecords(
  finance: FinanceData,
  invoices: Record<string, PurchaseInvoice> | undefined,
  candidate: {
    date: string;
    amount: number;
    ignoreExpenseId?: string;
    ignoreCashOutId?: string;
    ignoreInvoiceId?: string;
    maxDayDistance?: number;
    toleranceCents?: number;
  },
): DuplicateMatch[] {
  const targetCents = financeCents(candidate.amount);
  if (!Number.isFinite(targetCents) || targetCents <= 0 || !isFinanceDateKey(candidate.date)) return [];
  const maxDays = candidate.maxDayDistance ?? 3;
  const tol = candidate.toleranceCents ?? 5;
  const matches: DuplicateMatch[] = [];

  // 1) Reception attendant cashOuts (excluding management sangrias)
  for (const co of Object.values(finance.cashOuts ?? {})) {
    if (co.id === candidate.ignoreCashOutId) continue;
    if (co.reason === MANAGEMENT_COLLECTION_REASON) continue;
    if (dayDiff(co.date, candidate.date) > maxDays) continue;
    if (Math.abs(financeCents(co.amount) - targetCents) > tol) continue;
    const linked = finance.expenses[`caixa-${co.id}`]?.invoiceId;
    matches.push({
      kind: 'cash_out',
      id: co.id,
      date: co.date,
      amount: co.amount,
      title: `Saída do plantão · ${co.attendant}`,
      detail: [co.reason, co.note].filter(Boolean).join(' · '),
      ...(linked ? { alreadyLinkedInvoiceId: linked } : {}),
    });
  }

  // 2) Saved supplier invoices
  for (const inv of Object.values(invoices ?? {})) {
    if (inv.id === candidate.ignoreInvoiceId) continue;
    if (dayDiff(inv.date, candidate.date) > maxDays) continue;
    if (Math.abs(financeCents(inv.totalAmount) - targetCents) > tol) continue;
    matches.push({
      kind: 'invoice',
      id: inv.id,
      date: inv.date,
      amount: inv.totalAmount,
      title: `Nota de fornecedor · ${inv.supplierName}`,
      detail: [inv.invoiceNumber ? `NF ${inv.invoiceNumber}` : '', `${inv.items.length} item(ns)`, inv.note].filter(Boolean).join(' · '),
    });
  }

  // 3) Existing FinanceExpenses (excluding caixa-* already checked above and suppressed)
  for (const exp of Object.values(finance.expenses)) {
    if (exp.id === candidate.ignoreExpenseId || finance.suppressed[exp.id]) continue;
    if (exp.id.startsWith('caixa-') || exp.generatedFromIncome) continue;
    const regDate = expenseRegistrationDate(finance, exp);
    if (dayDiff(regDate, candidate.date) > maxDays && dayDiff(exp.dueDate, candidate.date) > maxDays) continue;
    if (Math.abs(financeCents(exp.plannedAmount) - targetCents) > tol) continue;
    matches.push({
      kind: 'expense',
      id: exp.id,
      date: regDate,
      amount: exp.plannedAmount,
      title: `${exp.category}${exp.cardCategory ? ` (${exp.cardCategory})` : ''}`,
      detail: exp.note || 'Despesa no Fluxo de caixa',
      ...(exp.invoiceId ? { alreadyLinkedInvoiceId: exp.invoiceId } : {}),
    });
  }

  // 4) Open credit card statements matching the exact value (prevents entering a bill as a manual expense)
  for (const st of Object.values(finance.cardStatements ?? {})) {
    if (st.payment) continue;
    const pending = cardStatementPending(finance, st);
    if (Math.abs(financeCents(pending) - targetCents) > tol) continue;
    matches.push({
      kind: 'card_statement',
      id: st.id,
      date: st.dueDate,
      amount: pending,
      title: `Fatura em aberto · ${st.cardCategory}`,
      detail: `Vence em ${st.dueDate.split('-').reverse().join('/')}`,
    });
  }

  return matches.sort((a, b) => dayDiff(a.date, candidate.date) - dayDiff(b.date, candidate.date));
}
