import { expenseCategoryAllocations, financeReceiptItems, isCardPaymentExpense, isOyoFeeItem, isSimplifiedCardPurchase, type FinanceData, type FinanceExpense, type FinanceIncome, type FinanceIncomeItem, type FinancePaymentMethod, type FinancePaymentEvent } from '../types/finance';
import { balancesAtDate, personalRegisteredExpenses, registeredExpenses } from './financeAnalytics';
import { expenseRegistrationDate } from './cardStatements';
import { expensePaymentEvents, financeCents, financeDateBuckets, payrollPaymentEvents, splitCentsByExpenseCategories, type FinanceGranularity } from './financePayments';
import { LEGACY_BREAKFAST_CATEGORIES } from '../types/reception';

export type FinanceRange = { from: string; to: string };

function normalizedLabel(value: string) {
  return value.toLocaleLowerCase('pt-BR').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function isI9Expense(expense: FinanceExpense) {
  return /\bi\s*9\b/i.test(`${expense.category} ${expense.note ?? ''}`);
}

function isBreakfastCategoryLabel(label: string) {
  const category = normalizedLabel(label);
  return category === 'cafe da manha' || LEGACY_BREAKFAST_CATEGORIES.some((item) => category === normalizedLabel(item));
}

function isBreakfastSupplyExpense(expense: FinanceExpense) {
  const note = normalizedLabel(expense.note ?? '');
  return isBreakfastCategoryLabel(expense.category)
    || /cafe da manha|suprimento do cafe|insumo(s)? do cafe/.test(note);
}

/** Breakfast supplies use the purchase date; I9 costs use the dates of payments actually recorded. */
export function breakfastCostRows(data: FinanceData, range: FinanceRange): { date: string; amount: number }[] {
  const rows: { date: string; amount: number }[] = [];
  for (const expense of Object.values(data.expenses)) {
    if (data.suppressed[expense.id] || isCardPaymentExpense(expense)) continue;
    if (isI9Expense(expense)) {
      expensePaymentEvents(expense).filter((payment) => payment.date >= range.from && payment.date <= range.to)
        .forEach((payment) => rows.push({ date: payment.date, amount: payment.amount }));
      continue;
    }
    const date = expenseRegistrationDate(data, expense);
    if (date < range.from || date > range.to) continue;
    if (expense.categoryBreakdown?.length) {
      for (const alloc of expenseCategoryAllocations(expense)) {
        if (!alloc.isPersonal && isBreakfastCategoryLabel(alloc.category) && Number.isFinite(alloc.amount) && alloc.amount > 0) {
          rows.push({ date, amount: alloc.amount });
        }
      }
      continue;
    }
    if (!isBreakfastSupplyExpense(expense)) continue;
    if (!expense.isPersonal && Number.isFinite(expense.plannedAmount)) rows.push({ date, amount: expense.plannedAmount });
  }
  return rows;
}

const extraLabels = new Set(['Extras', 'Cama extra', 'Colchão extra', 'Adicional de hóspede', 'Adicional de troca de quarto', 'Check-in antecipado', 'Checkout tardio', 'Modificação de reserva']);

function saleGroup(entry: FinanceIncome, item: FinanceIncomeItem) {
  const description = (item.description ?? '').split(' · ')[0];
  if (/^(frigobar|minibar)-/.test(entry.id)
    || (entry.category === 'Consumo' && (entry.id.startsWith('room-charge-') || /geladeira|frigobar/i.test(item.description + ' ' + entry.note)))
    || /^(Geladeira|Frigobar)$/.test(entry.category)) return 'geladeira';
  if (entry.category === 'Café' || entry.category === 'Café da manhã' || description === 'Café da manhã') return 'breakfast';
  if (extraLabels.has(entry.category) || extraLabels.has(description)) return 'extras';
}

export function financeOverview(data: FinanceData, range: FinanceRange, today: string, granularity?: FinanceGranularity) {
  const asOf = range.to < today ? range.to : today;
  const { periods, indexOf } = financeDateBuckets(range.from, asOf, granularity);
  const timeline = periods.map((period) => ({ ...period, incoming: 0, outgoing: 0 }));
  const inPeriod = (date: string) => date >= range.from && date <= asOf;
  const dueInPeriod = (date: string) => date >= range.from && date <= range.to;
  const bucket = (date: string) => timeline[indexOf(date)];
  const methods: Record<Exclude<FinancePaymentMethod, 'courtesy'>, number> = { cash: 0, credit: 0, debit: 0, pix: 0, bank_transfer: 0, prepaid: 0 };
  const sales = { geladeira: 0, breakfast: 0, extras: 0 };
  let counterFees = 0;
  let cardFees = 0;
  let repasses = 0;
  let cashRepasses = 0;
  let sentToOyo = 0;
  const paid = { cash: 0, bank: 0, oyo: 0 };
  let personalPaidCents = 0;
  let cardPaymentsPaidCents = 0;
  let hotelCardPurchasesCents = 0;
  const categories = new Map<string, number>();

  for (const [id, sale] of Object.entries(data.geladeiraSales ?? {})) {
    if (!data.suppressed[id] && inPeriod(sale.date)) sales.geladeira += financeCents(sale.amount);
  }
  for (const entry of Object.values(data.incomes)) {
    if (data.suppressed[entry.id] || !inPeriod(entry.date)) continue;
    const day = bucket(entry.date);
    if (!day) continue;
    for (const item of financeReceiptItems(entry)) {
      if (item.paymentMethod === 'courtesy' || !Object.hasOwn(methods, item.paymentMethod) || !Number.isFinite(item.amount)) continue;
      const amount = financeCents(item.amount);
      const oyoFee = isOyoFeeItem(entry, item);
      methods[item.paymentMethod] += amount;
      if (item.paymentMethod !== 'prepaid') {
        day.incoming += amount;
        if (oyoFee) counterFees += amount;
      }
      if (item.paymentMethod === 'credit' || item.paymentMethod === 'debit') cardFees += financeCents(item.cardFeeAmount ?? 0);
      const group = oyoFee ? undefined : saleGroup(entry, item);
      if (group && (group !== 'geladeira' || !data.geladeiraSales?.[entry.id])) sales[group] += amount;
    }
  }
  for (const transfer of Object.values(data.transfers)) {
    if (!inPeriod(transfer.date) || !Number.isFinite(transfer.amount)) continue;
    const day = bucket(transfer.date);
    if (!day) continue;
    const amount = financeCents(transfer.amount);
    if (transfer.from === 'oyo' && transfer.to !== 'oyo') {
      repasses += amount;
      if (transfer.to === 'cash') cashRepasses += amount;
      day.incoming += amount;
    } else if (transfer.to === 'oyo' && transfer.from !== 'oyo') {
      sentToOyo += amount;
      day.outgoing += amount;
    }
  }

  function collectPayments(
    entry: Pick<FinanceExpense, 'category' | 'plannedAmount' | 'isPersonal' | 'isCardPayment' | 'categoryBreakdown'> | string,
    events: FinancePaymentEvent[],
  ) {
    for (const event of events) {
      if (!inPeriod(event.date) || !Object.hasOwn(paid, event.wallet) || !Number.isFinite(event.amount)) continue;
      const day = bucket(event.date);
      if (!day) continue;
      const amount = financeCents(event.amount);
      paid[event.wallet] += amount;
      if (event.wallet !== 'oyo') day.outgoing += amount;
      if (typeof entry === 'string') {
        categories.set(entry, (categories.get(entry) ?? 0) + amount);
      } else if (isCardPaymentExpense(entry)) {
        cardPaymentsPaidCents += amount;
      } else {
        for (const slice of splitCentsByExpenseCategories(entry, amount)) {
          if (slice.isPersonal) personalPaidCents += slice.cents;
          else categories.set(slice.category, (categories.get(slice.category) ?? 0) + slice.cents);
        }
      }
    }
  }
  for (const entry of Object.values(data.expenses)) {
    if (data.suppressed[entry.id]) continue;
    if (isSimplifiedCardPurchase(entry)) {
      const regDate = expenseRegistrationDate(data, entry);
      if (inPeriod(regDate)) {
        for (const alloc of expenseCategoryAllocations(entry)) {
          if (!alloc.isPersonal && Number.isFinite(alloc.amount)) {
            hotelCardPurchasesCents += financeCents(alloc.amount);
          }
        }
      }
    }
    collectPayments(entry, expensePaymentEvents(entry));
  }
  for (const entry of Object.values(data.payroll)) {
    collectPayments('Folha de pagamento', payrollPaymentEvents(entry));
  }
  const plannedExpenses = registeredExpenses(data).reduce((sum, entry) => dueInPeriod(entry.date) && Number.isFinite(entry.amount) ? sum + financeCents(entry.amount) : sum, 0);
  const personalRegistered = personalRegisteredExpenses(data).reduce((sum, entry) => dueInPeriod(entry.date) && Number.isFinite(entry.amount) ? sum + financeCents(entry.amount) : sum, 0);
  const breakfastCosts = breakfastCostRows(data, { from: range.from, to: asOf }).reduce((sum, entry) => sum + financeCents(entry.amount), 0);
  const cardNetDifferenceCents = cardPaymentsPaidCents - hotelCardPurchasesCents;
  const cardPersonalEstimatedCents = Math.max(0, cardNetDifferenceCents);

  return {
    asOf,
    balances: balancesAtDate(data, asOf),
    methods: { cash: methods.cash / 100, credit: methods.credit / 100, debit: methods.debit / 100, pix: methods.pix / 100, bankTransfer: methods.bank_transfer / 100 },
    incomingCash: (methods.cash + cashRepasses) / 100,
    cardGross: (methods.credit + methods.debit) / 100,
    cardNet: (methods.credit + methods.debit - cardFees) / 100,
    sales: { geladeira: sales.geladeira / 100, breakfast: sales.breakfast / 100, extras: sales.extras / 100 },
    costs: { breakfast: breakfastCosts / 100 },
    profit: { breakfast: (sales.breakfast - breakfastCosts) / 100 },
    expenses: plannedExpenses / 100,
    expensesPaid: (paid.cash + paid.bank + paid.oyo - personalPaidCents - cardPaymentsPaidCents) / 100,
    personalTotal: personalRegistered / 100,
    personalPaid: personalPaidCents / 100,
    cardPaymentsPaid: cardPaymentsPaidCents / 100,
    hotelCardPurchases: hotelCardPurchasesCents / 100,
    cardNetDifference: cardNetDifferenceCents / 100,
    cardPersonalEstimated: cardPersonalEstimatedCents / 100,
    personalEstimatedTotal: (personalPaidCents + cardPersonalEstimatedCents) / 100,
    compensated: paid.oyo / 100,
    received: (methods.cash + methods.credit + methods.debit + methods.pix + methods.bank_transfer + repasses) / 100,
    outflow: (paid.cash + paid.bank + sentToOyo) / 100,
    counterFees: counterFees / 100,
    prepaid: methods.prepaid / 100,
    repasses: repasses / 100,
    timeline: timeline.map((point) => ({ ...point, incoming: point.incoming / 100, outgoing: point.outgoing / 100 })),
    expenseCategories: [...categories].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).map(([label, cents]) => ({ label, value: cents / 100 })),
  };
}
