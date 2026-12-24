import { expenseCategoryAllocations, financeReceiptItems, incomeItems, incomePaymentWallet, isCardPaymentExpense, isOyoFeeItem, payrollNet, type FinanceBalances, type FinanceData, type FinanceIncome, type FinanceIncomeItem, type FinanceMonthlySummary } from '../types/finance';
import { expensePaymentEvents, financeCents, financeMoney, financeMonthRange, paymentEventTotals, paymentsInRange, payrollPaymentEvents } from './financePayments';
import { expenseRegistrationDate } from './cardStatements';

/**
 * Consulta saldos acumulados até o fim de um mês diretamente dos resumos mensais
 * pré-consolidados (finance_monthly_summaries), evitando percorrer anos de registros.
 */
export function historicalBalancesFromSummaries(
  summaries: Record<string, FinanceMonthlySummary> | undefined,
  openingBalances: FinanceBalances,
  throughMonth: string,
): FinanceBalances {
  if (!summaries) return { ...openingBalances };
  const months = Object.keys(summaries).filter((m) => m <= throughMonth).sort();
  const latest = months.at(-1);
  if (!latest) return { ...openingBalances };
  const s = summaries[latest];
  return {
    cash: s.closingCashCents / 100,
    bank: s.closingBankCents / 100,
    oyo: s.closingOyoCents / 100,
  };
}

export function registeredExpenses(
  data: FinanceData,
  options: { includePersonal?: boolean } = {},
): { date: string; category: string; amount: number; isPersonal?: boolean }[] {
  const includePersonal = options.includePersonal === true;
  const expenseRows = Object.values(data.expenses)
    .filter((expense) => !data.suppressed[expense.id] && !isCardPaymentExpense(expense))
    .flatMap((expense) => {
      const date = expenseRegistrationDate(data, expense);
      return expenseCategoryAllocations(expense)
        .filter((alloc) => includePersonal || !alloc.isPersonal)
        .map((alloc) => ({ date, category: alloc.category, amount: alloc.amount, ...(alloc.isPersonal ? { isPersonal: true } : {}) }));
    });
  return [
    ...expenseRows,
    ...Object.values(data.payroll).map((entry) => ({ date: entry.dueDate, category: 'Folha de pagamento', amount: payrollNet(entry) })),
  ];
}

export function personalRegisteredExpenses(data: FinanceData): { date: string; category: string; amount: number }[] {
  return Object.values(data.expenses)
    .filter((expense) => !data.suppressed[expense.id] && !isCardPaymentExpense(expense))
    .flatMap((expense) => {
      const date = expenseRegistrationDate(data, expense);
      return expenseCategoryAllocations(expense)
        .filter((alloc) => Boolean(alloc.isPersonal))
        .map((alloc) => ({ date, category: alloc.category, amount: alloc.amount }));
    });
}

export interface PrepaidIncomeEntry {
  income: FinanceIncome;
  items: FinanceIncomeItem[];
  amount: number;
}

// OYO é um controle de pagamentos externos, sem calcular comissões ou o acerto líquido.
export function balancesAt(data: FinanceData, month: string): FinanceBalances {
  return balancesAtDate(data, financeMonthRange(month).to);
}

function previousCalendarDay(dateKey: string): string {
  const dt = new Date(`${dateKey}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

export function balancesAtDate(data: FinanceData, endDate: string): FinanceBalances {
  const cutoff = data.loadedPeriod?.from;
  const prevDay = cutoff && cutoff.endsWith('-01') ? previousCalendarDay(cutoff) : '';
  const useSummaryFastPath = Boolean(cutoff && prevDay && data.monthlySummaries && endDate >= prevDay);

  if (useSummaryFastPath) {
    const prevMonth = prevDay.slice(0, 7);
    const seed = historicalBalancesFromSummaries(data.monthlySummaries, data.openingBalances, prevMonth);
    const balances = { cash: financeCents(seed.cash), bank: financeCents(seed.bank), oyo: financeCents(seed.oyo) };
    const persistedIncomes = new Set(data.persistedIds?.incomes ?? []);
    const persistedExpenses = new Set(data.persistedIds?.expenses ?? []);

    Object.values(data.cashAdjustments ?? {}).filter((item) => item.date >= cutoff! && item.date <= endDate).forEach((item) => {
      if (Number.isFinite(item.amount)) balances.cash += financeCents(item.amount);
    });
    Object.values(data.incomes).filter((item) => {
      if (data.suppressed[item.id] || item.date > endDate) return false;
      return persistedIncomes.has(item.id) ? item.date >= cutoff! : true;
    }).forEach((item) => {
      financeReceiptItems(item).forEach((line) => {
        const wallet = incomePaymentWallet(line.paymentMethod);
        if (wallet && Number.isFinite(line.amount)) balances[wallet] += financeCents(line.amount);
      });
    });
    Object.values(data.expenses).filter((item) => !data.suppressed[item.id]).forEach((item) => {
      const isPersisted = persistedExpenses.has(item.id);
      expensePaymentEvents(item).filter((event) => event.date <= endDate && (!isPersisted || event.date >= cutoff!)).forEach((event) => {
        if (event.wallet in balances && Number.isFinite(event.amount)) balances[event.wallet] -= financeCents(event.amount);
      });
    });
    Object.values(data.payroll).forEach((item) => {
      payrollPaymentEvents(item).filter((event) => event.date >= cutoff! && event.date <= endDate).forEach((event) => {
        if (event.wallet in balances && Number.isFinite(event.amount)) balances[event.wallet] -= financeCents(event.amount);
      });
    });
    Object.values(data.transfers).filter((item) => item.date >= cutoff! && item.date <= endDate).forEach((item) => {
      if (!Number.isFinite(item.amount) || !(item.from in balances) || !(item.to in balances)) return;
      balances[item.from] -= financeCents(item.amount);
      if (item.to !== 'oyo') balances[item.to] += financeCents(item.amount);
    });
    return { cash: balances.cash / 100, bank: balances.bank / 100, oyo: balances.oyo / 100 };
  }

  const balances = { cash: financeCents(data.openingBalances.cash), bank: financeCents(data.openingBalances.bank), oyo: financeCents(data.openingBalances.oyo) };
  Object.values(data.cashAdjustments ?? {}).filter((item) => item.date <= endDate).forEach((item) => {
    if (Number.isFinite(item.amount)) balances.cash += financeCents(item.amount);
  });
  Object.values(data.incomes).filter((item) => item.date <= endDate && !data.suppressed[item.id]).forEach((item) => {
    financeReceiptItems(item).forEach((line) => {
      const wallet = incomePaymentWallet(line.paymentMethod);
      if (wallet && Number.isFinite(line.amount)) balances[wallet] += financeCents(line.amount);
    });
  });
  Object.values(data.expenses).filter((item) => !data.suppressed[item.id]).forEach((item) => {
    expensePaymentEvents(item).filter((event) => event.date <= endDate).forEach((event) => {
      if (event.wallet in balances && Number.isFinite(event.amount)) balances[event.wallet] -= financeCents(event.amount);
    });
  });
  Object.values(data.payroll).forEach((item) => {
    payrollPaymentEvents(item).filter((event) => event.date <= endDate).forEach((event) => {
      if (event.wallet in balances && Number.isFinite(event.amount)) balances[event.wallet] -= financeCents(event.amount);
    });
  });
  Object.values(data.transfers).filter((item) => item.date <= endDate).forEach((item) => {
    if (!Number.isFinite(item.amount) || !(item.from in balances) || !(item.to in balances)) return;
    balances[item.from] -= financeCents(item.amount);
    // Um pagamento do hotel à OYO não é um pré-pago feito por um hóspede.
    if (item.to !== 'oyo') balances[item.to] += financeCents(item.amount);
  });
  return { cash: balances.cash / 100, bank: balances.bank / 100, oyo: balances.oyo / 100 };
}

export function monthlyReceipts(data: FinanceData, month: string) {
  return financeReceiptsInRange(data, financeMonthRange(month));
}

export function financeReceiptsInRange(data: FinanceData, { from, to }: { from: string; to: string }) {
  let directCents = 0;
  let prepaidCents = 0;
  let counterFeeCents = 0;
  let repasseCents = 0;
  let sentToOyoCents = 0;
  Object.values(data.incomes).filter((entry) => entry.date >= from && entry.date <= to && !data.suppressed[entry.id]).forEach((entry) => {
    financeReceiptItems(entry).forEach((item) => {
      if (item.paymentMethod === 'prepaid') prepaidCents += financeCents(item.amount);
      else if (incomePaymentWallet(item.paymentMethod)) {
        directCents += financeCents(item.amount);
        if (isOyoFeeItem(entry, item)) counterFeeCents += financeCents(item.amount);
      }
    });
  });
  Object.values(data.transfers).filter((entry) => entry.date >= from && entry.date <= to).forEach((entry) => {
    if (entry.from === 'oyo' && entry.to !== 'oyo') repasseCents += Math.round(entry.amount * 100);
    if (entry.to === 'oyo' && entry.from !== 'oyo') sentToOyoCents += Math.round(entry.amount * 100);
  });
  return { direct: directCents / 100, prepaid: prepaidCents / 100, counterFees: counterFeeCents / 100, repasses: repasseCents / 100,
    sentToOyo: sentToOyoCents / 100, received: (directCents + repasseCents) / 100,
    registered: (directCents + prepaidCents) / 100 };
}

export function hotelIncomeView(entry: FinanceIncome): FinanceIncome | null {
  const items = incomeItems(entry).filter((item) => item.paymentMethod !== 'prepaid');
  if (!items.length) return null;
  return { ...entry, items, amount: items.reduce((sum, item) => sum + Math.round(item.amount * 100), 0) / 100 };
}

export function oyoPaymentsAt(data: FinanceData, month: string): number {
  return Object.values(data.transfers).filter((item) => item.date <= financeMonthRange(month).to && item.to === 'oyo' && item.from !== 'oyo')
    .reduce((sum, item) => sum + Math.round(item.amount * 100), 0) / 100;
}

// Parte do hotel nos pagamentos feitos pelos hóspedes diretamente à OYO.
export function prepaidEntriesAt(incomes: Record<string, FinanceIncome>, month: string, suppressed: Record<string, boolean> = {}): PrepaidIncomeEntry[] {
  const endDate = financeMonthRange(month).to;
  return Object.values(incomes)
    .filter((income) => income.date <= endDate && !suppressed[income.id])
    .flatMap((income) => {
      const items = financeReceiptItems(income).filter((item) => item.paymentMethod === 'prepaid');
      if (items.length === 0) return [];
      const amount = Math.round(items.reduce((total, item) => total + Math.round(item.amount * 100), 0)) / 100;
      return [{ income, items, amount }];
    })
    .sort((a, b) => b.income.date.localeCompare(a.income.date) || b.income.createdAt.localeCompare(a.income.createdAt));
}

export function prepaidEntriesTotal(entries: PrepaidIncomeEntry[]): number {
  return entries.reduce((total, entry) => total + Math.round(entry.amount * 100), 0) / 100;
}

export function monthlyFinanceSummary(data: FinanceData, month: string) {
  const { from, to } = financeMonthRange(month);
  const previousDay = new Date(`${from}T00:00:00Z`);
  previousDay.setUTCDate(previousDay.getUTCDate() - 1);
  const expenses = Object.values(data.expenses).filter((entry) => !data.suppressed[entry.id]);
  const payroll = Object.values(data.payroll);
  const expenseEvents = expenses.flatMap(expensePaymentEvents);
  const payrollEvents = payroll.flatMap(payrollPaymentEvents);
  const periodEvents = paymentsInRange([...expenseEvents, ...payrollEvents], from, to);
  const payments = paymentEventTotals(periodEvents);
  const outstanding = (planned: number, events: ReturnType<typeof expensePaymentEvents>) => {
    const totals = paymentEventTotals(events.filter((event) => event.date <= to));
    return Math.max(0, financeCents(planned) - financeCents(totals.cash) - financeCents(totals.bank) - financeCents(totals.oyo));
  };
  const dueExpenses = expenses.filter((entry) => entry.dueDate >= from && entry.dueDate <= to);
  const competencePayroll = payroll.filter((entry) => entry.month === month);
  const receipts = monthlyReceipts(data, month);
  const adjustments = Object.values(data.cashAdjustments ?? {}).filter((item) => item.date >= from && item.date <= to && Number.isFinite(item.amount))
    .reduce((sum, item) => sum + financeCents(item.amount), 0) / 100;
  const cashPaidExpenses = (financeCents(payments.cash) + financeCents(payments.bank)) / 100;
  const cashOutflow = financeMoney(cashPaidExpenses + receipts.sentToOyo);
  return {
    month,
    openingBalances: balancesAtDate(data, previousDay.toISOString().slice(0, 10)),
    closingBalances: balancesAtDate(data, to),
    receipts,
    payments,
    expensePayments: paymentEventTotals(paymentsInRange(expenseEvents, from, to)),
    payrollPayments: paymentEventTotals(paymentsInRange(payrollEvents, from, to)),
    cashPaidExpenses,
    cashOutflow,
    oyoPaidExpenses: payments.oyo,
    paidExpenses: (financeCents(cashPaidExpenses) + financeCents(payments.oyo)) / 100,
    plannedExpenses: dueExpenses.reduce((sum, entry) => sum + financeCents(entry.plannedAmount), 0) / 100,
    plannedPayroll: competencePayroll.reduce((sum, entry) => sum + financeCents(payrollNet(entry)), 0) / 100,
    pendingExpenses: dueExpenses.reduce((sum, entry) => sum + outstanding(entry.plannedAmount, expensePaymentEvents(entry)), 0) / 100,
    pendingPayroll: competencePayroll.reduce((sum, entry) => sum + outstanding(payrollNet(entry), payrollPaymentEvents(entry)), 0) / 100,
    overdueExpenses: (expenses.filter((entry) => entry.dueDate < from).reduce((sum, entry) => sum + outstanding(entry.plannedAmount, expensePaymentEvents(entry)), 0)
      + payroll.filter((entry) => entry.dueDate < from && entry.month !== month).reduce((sum, entry) => sum + outstanding(payrollNet(entry), payrollPaymentEvents(entry)), 0)) / 100,
    cashAdjustments: adjustments,
    cashResult: financeMoney(receipts.received - cashOutflow + adjustments),
    internalTransfers: Object.values(data.transfers).filter((entry) => entry.date >= from && entry.date <= to && entry.from !== 'oyo' && entry.to !== 'oyo')
      .reduce((sum, entry) => sum + financeCents(entry.amount), 0) / 100,
    legacyPaymentCount: periodEvents.filter((event) => event.dateSource === 'legacy_due_date').length,
  };
}
