import {
  CARD_PAYMENT_CATEGORY,
  cardCategoryName,
  expenseCategoryAllocations,
  isCardCategory,
  isCardPaymentExpense,
  isPersonalExpense,
  isSimplifiedCardPurchase,
  type CreditCardConfig,
  type FinanceData,
  type FinanceExpense,
} from '../types/finance';
import {
  expensePaymentEvents,
  financeCents,
  financeDateKeyFromTimestamp,
  isFinanceDateKey,
  splitCentsByExpenseCategories,
} from './financePayments';
import { expenseRegistrationDate, scheduleCardPurchase } from './cardStatements';

function daysInMonth(year: number, month1To12: number): number {
  return new Date(Date.UTC(year, month1To12, 0)).getUTCDate();
}

function addMonths(year: number, month1To12: number, offset: number): { year: number; month: number } {
  const zeroBased = year * 12 + (month1To12 - 1) + offset;
  return {
    year: Math.floor(zeroBased / 12),
    month: (zeroBased % 12) + 1,
  };
}

function clampedDate(year: number, month1To12: number, day: number): string {
  const clamped = Math.max(1, Math.min(day, daysInMonth(year, month1To12)));
  return `${String(year).padStart(4, '0')}-${String(month1To12).padStart(2, '0')}-${String(clamped).padStart(2, '0')}`;
}

/**
 * Computes the statement due date for a credit card purchase using the card's
 * closingDay and dueDay (standard Brazilian billing cycle).
 *
 * - Purchases strictly before closingDay enter the cycle closing in that month.
 * - Purchases on or after closingDay enter the next month's closing cycle.
 * - If dueDay > closingDay, the bill is due in the same month it closes;
 *   otherwise (dueDay <= closingDay), it is due in the following month.
 * - `installmentIndex` (0-based) shifts the due date forward by N months.
 */
export function statementDueDateForPurchase(
  card: Pick<CreditCardConfig, 'closingDay' | 'dueDay'>,
  purchaseDate: string,
  installmentIndex = 0,
): string {
  if (!isFinanceDateKey(purchaseDate)) {
    throw new Error('Data da compra inválida para cálculo de fatura.');
  }
  const closingDay = Math.max(1, Math.min(31, Math.trunc(card.closingDay || 1)));
  const dueDay = Math.max(1, Math.min(31, Math.trunc(card.dueDay || 10)));
  const py = Number(purchaseDate.slice(0, 4));
  const pm = Number(purchaseDate.slice(5, 7));

  const closingInPurchaseMonth = clampedDate(py, pm, closingDay);
  const closingMonthOffset = purchaseDate < closingInPurchaseMonth ? 0 : 1;
  const closingPeriod = addMonths(py, pm, closingMonthOffset);

  const dueMonthOffset = dueDay > closingDay ? 0 : 1;
  const duePeriod = addMonths(closingPeriod.year, closingPeriod.month, dueMonthOffset + Math.max(0, Math.trunc(installmentIndex)));
  return clampedDate(duePeriod.year, duePeriod.month, dueDay);
}

export function cardDisplayCategory(card: Pick<CreditCardConfig, 'legacyCategory' | 'bank' | 'holder' | 'name'>): string {
  if (card.legacyCategory && isCardCategory(card.legacyCategory)) return card.legacyCategory;
  if (card.bank && card.holder) return cardCategoryName(card.bank, card.holder);
  return card.name;
}

/**
 * Lists all credit cards: structured cards in `data.creditCards` PLUS any legacy
 * `Cartão Banco · Titular` categories not yet migrated, so old records stay seamless.
 */
export function listAllCreditCards(data: Pick<FinanceData, 'creditCards' | 'expenseCategories'>, options: { includeArchived?: boolean } = {}): CreditCardConfig[] {
  const structured = Object.values(data.creditCards ?? {});
  const knownCategories = new Set(structured.map((card) => cardDisplayCategory(card).toLocaleLowerCase('pt-BR')));
  const legacy: CreditCardConfig[] = [];
  for (const cat of data.expenseCategories ?? []) {
    if (!isCardCategory(cat)) continue;
    if (knownCategories.has(cat.toLocaleLowerCase('pt-BR'))) continue;
    const withoutPrefix = cat.slice('Cartão '.length);
    const [bank = '', holder = ''] = withoutPrefix.split(' · ');
    legacy.push({
      id: `legacy:${cat}`,
      name: cat,
      bank: bank.trim(),
      holder: holder.trim(),
      closingDay: 20,
      dueDay: 28,
      mixedPersonal: true,
      active: true,
      legacyCategory: cat,
      createdAt: '',
      updatedAt: '',
    });
  }
  return [...structured, ...legacy]
    .filter((card) => options.includeArchived || card.active !== false)
    .sort((a, b) => cardDisplayCategory(a).localeCompare(cardDisplayCategory(b), 'pt-BR'));
}

export function findCreditCard(
  data: Pick<FinanceData, 'creditCards' | 'expenseCategories'>,
  ref: string | undefined,
): CreditCardConfig | undefined {
  if (!ref) return undefined;
  const all = listAllCreditCards(data, { includeArchived: true });
  return all.find((card) => card.id === ref || cardDisplayCategory(card) === ref || card.name === ref);
}

export function upsertCreditCard(
  data: FinanceData,
  input: {
    id?: string;
    bank: string;
    holder: string;
    name?: string;
    closingDay: number;
    dueDay: number;
    mixedPersonal: boolean;
    active?: boolean;
  },
  stamp: string,
): FinanceData {
  const bank = input.bank.trim();
  const holder = input.holder.trim();
  if (!bank || !holder) throw new Error('Informe o banco e o titular do cartão.');
  const closingDay = Math.trunc(Number(input.closingDay));
  const dueDay = Math.trunc(Number(input.dueDay));
  if (!Number.isFinite(closingDay) || closingDay < 1 || closingDay > 31) {
    throw new Error('Informe um dia de fechamento entre 1 e 31.');
  }
  if (!Number.isFinite(dueDay) || dueDay < 1 || dueDay > 31) {
    throw new Error('Informe um dia de vencimento entre 1 e 31.');
  }

  const isLegacyUpgrade = Boolean(input.id?.startsWith('legacy:'));
  const existing = input.id && !isLegacyUpgrade ? data.creditCards?.[input.id] : undefined;
  const legacyCategory = existing?.legacyCategory
    ?? (isLegacyUpgrade ? input.id!.slice('legacy:'.length) : cardCategoryName(bank, holder));
  const id = existing?.id ?? (isLegacyUpgrade ? `card-${crypto.randomUUID().slice(0, 8)}` : input.id || `card-${crypto.randomUUID().slice(0, 8)}`);
  const name = input.name?.trim() || cardCategoryName(bank, holder);

  // Prevent duplicate bank+holder cards (except when updating self or upgrading its legacy counterpart)
  const conflict = Object.values(data.creditCards ?? {}).find(
    (card) => card.id !== id && cardDisplayCategory(card).toLocaleLowerCase('pt-BR') === legacyCategory.toLocaleLowerCase('pt-BR'),
  );
  if (conflict) throw new Error('Já existe um cartão cadastrado com este banco e titular.');

  const card: CreditCardConfig = {
    id,
    name,
    bank,
    holder,
    closingDay,
    dueDay,
    mixedPersonal: Boolean(input.mixedPersonal),
    active: input.active ?? existing?.active ?? true,
    legacyCategory,
    createdAt: existing?.createdAt ?? stamp,
    updatedAt: stamp,
  };

  return {
    ...data,
    creditCards: { ...(data.creditCards ?? {}), [id]: card },
  };
}

export function archiveCreditCard(data: FinanceData, cardId: string, active: boolean, stamp: string): FinanceData {
  const existing = data.creditCards?.[cardId];
  if (!existing) throw new Error('Cartão não encontrado no cadastro.');
  return {
    ...data,
    creditCards: {
      ...(data.creditCards ?? {}),
      [cardId]: { ...existing, active, updatedAt: stamp },
    },
  };
}

/**
 * Splits a card purchase into 1..12 exact-cent installment expenses and schedules
 * every installment onto its respective monthly CardStatement automatically.
 */
export function scheduleCardPurchaseWithInstallments(
  data: FinanceData,
  input: {
    baseId: string;
    cardRef: string;
    category: string;
    purchaseDate: string;
    totalAmount: number;
    installments: number;
    firstDueDate?: string;
    isPersonal?: boolean;
    categoryBreakdown?: FinanceExpense['categoryBreakdown'];
    invoiceId?: string;
    note: string;
  },
  stamp: string,
): { next: FinanceData; expenseIds: string[] } {
  const card = findCreditCard(data, input.cardRef);
  if (!card) throw new Error('Selecione um cartão cadastrado.');
  if (!isFinanceDateKey(input.purchaseDate) || input.purchaseDate > financeDateKeyFromTimestamp(stamp)) {
    throw new Error('Informe uma data de compra válida até hoje.');
  }
  const totalCents = financeCents(input.totalAmount);
  if (!Number.isFinite(totalCents) || totalCents <= 0) {
    throw new Error('Informe um valor maior que zero para a compra no cartão.');
  }
  const count = Math.trunc(Number(input.installments) || 1);
  if (count < 1 || count > 24) {
    throw new Error('Informe um número de parcelas entre 1 e 24.');
  }

  const cardCat = cardDisplayCategory(card);
  const baseCents = Math.floor(totalCents / count);
  const remainder = totalCents - baseCents * count;
  const firstDue = input.firstDueDate && isFinanceDateKey(input.firstDueDate)
    ? input.firstDueDate
    : statementDueDateForPurchase(card, input.purchaseDate, 0);

  if (firstDue < input.purchaseDate) {
    throw new Error('O vencimento da primeira fatura deve ser igual ou posterior à data da compra.');
  }

  const baseYear = Number(firstDue.slice(0, 4));
  const baseMonth = Number(firstDue.slice(5, 7));
  const baseDay = Number(firstDue.slice(8, 10));

  let current = data;
  const expenseIds: string[] = [];
  const remainingBreakdown = (input.categoryBreakdown ?? []).map((b) => ({
    category: b.category,
    isPersonal: Boolean(b.isPersonal),
    cents: financeCents(b.amount),
  }));

  for (let i = 0; i < count; i += 1) {
    const partCents = baseCents + (i === 0 ? remainder : 0);
    const duePeriod = addMonths(baseYear, baseMonth, i);
    const dueDate = i === 0 ? firstDue : clampedDate(duePeriod.year, duePeriod.month, baseDay);
    const expenseId = count === 1 ? input.baseId : `${input.baseId}-p${i + 1}`;
    const statementId = `stmt-${input.baseId}-${i + 1}`;

    let breakdown: FinanceExpense['categoryBreakdown'];
    if (remainingBreakdown.length > 0) {
      const active = remainingBreakdown.filter((item) => item.cents > 0);
      const remSum = active.reduce((sum, item) => sum + item.cents, 0);
      if (i === count - 1 || partCents >= remSum) {
        breakdown = active.map((item) => ({ category: item.category, amount: item.cents / 100, ...(item.isPersonal ? { isPersonal: true } : {}) }));
        active.forEach((item) => { item.cents = 0; });
      } else if (active.length > 0) {
        const slices = splitCentsByExpenseCategories(
          {
            category: input.category,
            plannedAmount: remSum / 100,
            isPersonal: input.isPersonal,
            categoryBreakdown: active.map((item) => ({ category: item.category, amount: item.cents / 100, isPersonal: item.isPersonal })),
          },
          partCents,
        );
        breakdown = [];
        for (let j = 0; j < active.length; j += 1) {
          const take = Math.min(active[j].cents, Math.max(0, slices[j]?.cents ?? 0));
          active[j].cents -= take;
          if (take > 0) breakdown.push({ category: active[j].category, amount: take / 100, ...(active[j].isPersonal ? { isPersonal: true } : {}) });
        }
      }
    }

    const noteParts = [
      input.note.trim(),
      count > 1 ? `Parcela ${i + 1}/${count}` : '',
    ].filter(Boolean);

    const expense: FinanceExpense = {
      id: expenseId,
      dueDate,
      purchaseDate: input.purchaseDate,
      category: input.category,
      plannedAmount: partCents / 100,
      paidCash: 0,
      paidBank: 0,
      paidOyo: 0,
      purchaseMethod: 'card',
      cardCategory: cardCat,
      cardId: card.id,
      ...(input.isPersonal ? { isPersonal: true } : {}),
      ...(breakdown && breakdown.length > 0 ? { categoryBreakdown: breakdown } : {}),
      ...(count > 1 ? { installment: { groupId: input.baseId, index: i + 1, total: count } } : {}),
      ...(input.invoiceId ? { invoiceId: input.invoiceId } : {}),
      note: noteParts.join(' · '),
      createdAt: stamp,
      updatedAt: stamp,
    };

    current = scheduleCardPurchase(current, expense, statementId, stamp);
    expenseIds.push(expenseId);
  }

  return { next: current, expenseIds };
}

/**
 * Registers a hotel purchase made on any credit card (simplified flow):
 * - No specific card/holder or statement grouping required.
 * - Splits exact cents and optional multi-category breakdown across 1..24 monthly installments.
 * - Never debits Bank or Cash wallets; enters hotel operational costs by installment month.
 */
export function createSimplifiedCardPurchase(
  data: FinanceData,
  input: {
    baseId: string;
    category: string;
    purchaseDate: string;
    totalAmount: number;
    installments: number;
    firstInstallmentDate?: string;
    isPersonal?: boolean;
    categoryBreakdown?: FinanceExpense['categoryBreakdown'];
    invoiceId?: string;
    note: string;
  },
  stamp: string,
): { next: FinanceData; expenseIds: string[] } {
  const category = input.category.trim();
  if (!category) throw new Error('Selecione a categoria da compra.');
  if (!isFinanceDateKey(input.purchaseDate) || input.purchaseDate > financeDateKeyFromTimestamp(stamp)) {
    throw new Error('Informe uma data de compra válida até hoje.');
  }
  const totalCents = financeCents(input.totalAmount);
  if (!Number.isFinite(totalCents) || totalCents <= 0) {
    throw new Error('Informe um valor maior que zero para a compra no cartão.');
  }
  const count = Math.trunc(Number(input.installments) || 1);
  if (count < 1 || count > 24) {
    throw new Error('Informe um número de parcelas entre 1 e 24.');
  }
  const firstDue = input.firstInstallmentDate && isFinanceDateKey(input.firstInstallmentDate)
    ? input.firstInstallmentDate
    : input.purchaseDate;
  if (firstDue < input.purchaseDate) {
    throw new Error('A data da 1ª parcela deve ser igual ou posterior à data da compra.');
  }

  const baseCents = Math.floor(totalCents / count);
  const remainder = totalCents - baseCents * count;
  const baseYear = Number(firstDue.slice(0, 4));
  const baseMonth = Number(firstDue.slice(5, 7));
  const baseDay = Number(firstDue.slice(8, 10));

  const expenses = { ...data.expenses };
  const expenseIds: string[] = [];
  const remainingBreakdown = (input.categoryBreakdown ?? []).map((b) => ({
    category: b.category,
    isPersonal: Boolean(b.isPersonal),
    cents: financeCents(b.amount),
  }));

  for (let i = 0; i < count; i += 1) {
    const partCents = baseCents + (i === 0 ? remainder : 0);
    const duePeriod = addMonths(baseYear, baseMonth, i);
    const dueDate = i === 0 ? firstDue : clampedDate(duePeriod.year, duePeriod.month, baseDay);
    const expenseId = count === 1 ? input.baseId : `${input.baseId}-p${i + 1}`;

    let breakdown: FinanceExpense['categoryBreakdown'];
    if (remainingBreakdown.length > 0) {
      const active = remainingBreakdown.filter((item) => item.cents > 0);
      const remSum = active.reduce((sum, item) => sum + item.cents, 0);
      if (i === count - 1 || partCents >= remSum) {
        breakdown = active.map((item) => ({ category: item.category, amount: item.cents / 100, ...(item.isPersonal ? { isPersonal: true } : {}) }));
        active.forEach((item) => { item.cents = 0; });
      } else if (active.length > 0) {
        const slices = splitCentsByExpenseCategories(
          {
            category,
            plannedAmount: remSum / 100,
            isPersonal: input.isPersonal,
            categoryBreakdown: active.map((item) => ({ category: item.category, amount: item.cents / 100, isPersonal: item.isPersonal })),
          },
          partCents,
        );
        breakdown = [];
        for (let j = 0; j < active.length; j += 1) {
          const take = Math.min(active[j].cents, Math.max(0, slices[j]?.cents ?? 0));
          active[j].cents -= take;
          if (take > 0) breakdown.push({ category: active[j].category, amount: take / 100, ...(active[j].isPersonal ? { isPersonal: true } : {}) });
        }
      }
    }

    const noteParts = [
      input.note.trim(),
      count > 1 ? `Parcela ${i + 1}/${count}` : '',
    ].filter(Boolean);

    expenses[expenseId] = {
      id: expenseId,
      dueDate,
      purchaseDate: input.purchaseDate,
      category,
      plannedAmount: partCents / 100,
      paidCash: 0,
      paidBank: 0,
      paidOyo: 0,
      purchaseMethod: 'card',
      simplifiedCard: true,
      ...(input.isPersonal ? { isPersonal: true } : {}),
      ...(breakdown && breakdown.length > 0 ? { categoryBreakdown: breakdown } : {}),
      ...(count > 1 ? { installment: { groupId: input.baseId, index: i + 1, total: count } } : {}),
      ...(input.invoiceId ? { invoiceId: input.invoiceId } : {}),
      note: noteParts.join(' · '),
      createdAt: stamp,
      updatedAt: stamp,
    };
    expenseIds.push(expenseId);
  }

  return { next: { ...data, expenses }, expenseIds };
}

/**
 * Records or updates a credit card bill payment leaving Bank or Vault (Cash).
 * Debits the selected wallet immediately so balances stay exact, without counting
 * as hotel operational expense (avoiding double-counting with hotel card purchases
 * and isolating mixed family/personal card spending).
 */
export function recordCardBillPayment(
  data: FinanceData,
  input: {
    id?: string;
    date: string;
    wallet: 'cash' | 'bank';
    amount: number;
    note?: string;
  },
  stamp: string,
): FinanceData {
  if (!isFinanceDateKey(input.date) || input.date > financeDateKeyFromTimestamp(stamp)) {
    throw new Error('Informe uma data válida até hoje para o pagamento do cartão.');
  }
  if (input.wallet !== 'cash' && input.wallet !== 'bank') {
    throw new Error('Selecione Banco ou Cofre para o pagamento do cartão.');
  }
  const amountCents = financeCents(input.amount);
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    throw new Error('Informe um valor maior que zero para o pagamento do cartão.');
  }

  const recordId = input.id?.trim() || `card-pay-${crypto.randomUUID().slice(0, 12)}`;
  const existing = data.expenses[recordId];
  const amount = amountCents / 100;
  const eventId = `card-pay-ev-${recordId}`;

  const expense: FinanceExpense = {
    id: recordId,
    dueDate: input.date,
    paidDate: input.date,
    category: CARD_PAYMENT_CATEGORY,
    isCardPayment: true,
    plannedAmount: amount,
    paidCash: input.wallet === 'cash' ? amount : 0,
    paidBank: input.wallet === 'bank' ? amount : 0,
    paidOyo: 0,
    payments: {
      [eventId]: {
        id: eventId,
        date: input.date,
        wallet: input.wallet,
        amount,
        dateSource: 'informed',
      },
    },
    note: (input.note ?? '').trim(),
    createdAt: existing?.createdAt ?? stamp,
    updatedAt: stamp,
  };

  return {
    ...data,
    expenses: {
      ...data.expenses,
      [recordId]: expense,
    },
  };
}

export interface CardPeriodSummary {
  cardPaymentsPaid: number;
  hotelCardPurchases: number;
  cardNetDifference: number;
  cardPersonalEstimated: number;
  futureHotelCardInstallments: number;
  directPersonalPaid: number;
  totalPersonalEstimated: number;
}

/**
 * Computes the Credit Card X-Ray and Personal Spending summary for a date range.
 * - `cardPaymentsPaid`: cash+bank outflows from credit card bill payments in range.
 * - `hotelCardPurchases`: hotel purchases/installments registered on card in range.
 * - `cardNetDifference`: signed `cardPaymentsPaid - hotelCardPurchases`.
 * - `cardPersonalEstimated`: `max(0, cardNetDifference)` (estimated family/personal share paid via cards).
 * - `directPersonalPaid`: direct personal withdrawals/expenses paid from Bank/Cofre (plus legacy card-personal diffs).
 * - `totalPersonalEstimated`: `directPersonalPaid + cardPersonalEstimated`.
 */
export function cardPeriodSummary(
  data: FinanceData,
  range: { from: string; to: string },
): CardPeriodSummary {
  let cardPaymentsCents = 0;
  let hotelCardCents = 0;
  let futureInstallmentsCents = 0;
  let directPersonalCents = 0;

  const inRange = (date: string) => date >= range.from && date <= range.to;

  for (const expense of Object.values(data.expenses)) {
    if (data.suppressed[expense.id]) continue;

    if (isCardPaymentExpense(expense)) {
      for (const ev of expensePaymentEvents(expense)) {
        if (inRange(ev.date) && (ev.wallet === 'cash' || ev.wallet === 'bank')) {
          cardPaymentsCents += financeCents(ev.amount);
        }
      }
      continue;
    }

    if (isSimplifiedCardPurchase(expense)) {
      const compDate = expenseRegistrationDate(data, expense);
      for (const alloc of expenseCategoryAllocations(expense)) {
        if (alloc.isPersonal) continue;
        const c = financeCents(alloc.amount);
        if (inRange(compDate)) hotelCardCents += c;
        else if (compDate > range.to) futureInstallmentsCents += c;
      }
      continue;
    }

    // Direct personal withdrawals (Pix/Cofre/Banco) and legacy closed-statement personal diffs
    for (const ev of expensePaymentEvents(expense)) {
      if (!inRange(ev.date) || ev.wallet === 'oyo') continue;
      for (const slice of splitCentsByExpenseCategories(expense, financeCents(ev.amount))) {
        if (slice.isPersonal || isPersonalExpense(expense)) {
          directPersonalCents += slice.cents;
        }
      }
    }
  }

  const netDiffCents = cardPaymentsCents - hotelCardCents;
  const cardPersonalCents = Math.max(0, netDiffCents);

  return {
    cardPaymentsPaid: cardPaymentsCents / 100,
    hotelCardPurchases: hotelCardCents / 100,
    cardNetDifference: netDiffCents / 100,
    cardPersonalEstimated: cardPersonalCents / 100,
    futureHotelCardInstallments: futureInstallmentsCents / 100,
    directPersonalPaid: directPersonalCents / 100,
    totalPersonalEstimated: (directPersonalCents + cardPersonalCents) / 100,
  };
}
