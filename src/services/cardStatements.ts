import {
  isCardCategory,
  isPersonalExpense,
  isSimplifiedCardPurchase,
  PERSONAL_EXPENSE_CATEGORY,
  type CardStatement,
  type FinanceData,
  type FinanceExpense,
  type FinancePaymentEvent,
} from '../types/finance';
import { canonicalJson } from './canonicalJson';
import { expensePaymentEvents, financeCents, financeDateKeyFromTimestamp, isFinanceDateKey, paymentEventTotals } from './financePayments';

export function cardPurchasePending(expense: FinanceExpense): number {
  return (financeCents(expense.plannedAmount) - expensePaymentEvents(expense).reduce((sum, event) => sum + financeCents(event.amount), 0)) / 100;
}

export function expenseRegistrationDate(data: FinanceData, expense: FinanceExpense): string {
  // Multi-installment credit card purchases allocate each installment's cost to its respective month (dueDate).
  if (expense.purchaseMethod === 'card' && expense.installment && expense.installment.total > 1) {
    return expense.dueDate;
  }
  const statement = expense.cardStatementId ? data.cardStatements?.[expense.cardStatementId] : undefined;
  return expense.purchaseDate ?? statement?.originalDueDates[expense.id] ?? expense.dueDate;
}

export function unassignedCardPurchases(data: FinanceData) {
  return Object.values(data.expenses).filter((expense) => expense.purchaseMethod === 'card'
    && !isSimplifiedCardPurchase(expense)
    && expense.cardCategory
    && !expense.cardStatementId && !data.suppressed[expense.id] && cardPurchasePending(expense) > 0);
}

export function cardStatementPending(data: FinanceData, statement: CardStatement) {
  return Object.keys(statement.originalDueDates).reduce((sum, id) => {
    const expense = data.expenses[id];
    return sum + (expense ? financeCents(cardPurchasePending(expense)) : 0);
  }, 0) / 100;
}

function saveStatement(data: FinanceData, statement: CardStatement, expenses: FinanceData['expenses']): FinanceData {
  return { ...data, expenses, cardStatements: { ...data.cardStatements, [statement.id]: statement } };
}

export function groupCardPurchases(data: FinanceData, input: {
  id: string; cardCategory: string; dueDate: string; expenseIds: string[]; expectedAmount: number;
}, stamp: string, append = false): FinanceData {
  const { id, cardCategory, dueDate, expenseIds, expectedAmount } = input;
  if (!isFinanceDateKey(dueDate) || !cardCategory || !expenseIds.length || new Set(expenseIds).size !== expenseIds.length) {
    throw new Error('Selecione as compras de um cartão e informe o vencimento da fatura.');
  }
  const existing = data.cardStatements?.[id];
  if (existing && (!append || existing.payment || existing.cardCategory !== cardCategory || existing.dueDate !== dueDate)) {
    throw new Error('Esta fatura já foi registrada.');
  }
  const statement: CardStatement = { id, cardCategory, dueDate, originalDueDates: { ...existing?.originalDueDates } };
  const expenses = { ...data.expenses };
  let pending = 0;
  for (const expenseId of expenseIds) {
    const expense = expenses[expenseId];
    if (!expense || data.suppressed[expenseId] || expense.cardStatementId || expense.purchaseMethod !== 'card'
      || expense.cardCategory !== cardCategory || cardPurchasePending(expense) <= 0) {
      throw new Error('Uma das compras mudou ou já está em outra fatura. Confira a seleção.');
    }
    if (expense.purchaseDate && expense.purchaseDate > dueDate) throw new Error('O vencimento da fatura deve ser na data da compra ou depois dela.');
    statement.originalDueDates[expenseId] = expense.purchaseDate ?? expense.dueDate;
    pending += financeCents(cardPurchasePending(expense));
    // Mantém a data usada pelos pagamentos antigos ao trocar o vencimento.
    const payments = Object.fromEntries(expensePaymentEvents(expense).map((event) => [event.id, event]));
    expenses[expenseId] = { ...expense, cardStatementId: id, dueDate, payments, updatedAt: stamp };
  }
  if (pending !== financeCents(expectedAmount)) throw new Error('O valor das compras mudou. Confira o total antes de salvar.');
  return saveStatement(data, statement, expenses);
}

export function cardStatementBreakdown(data: FinanceData, statement: CardStatement): {
  hotelAmount: number;
  personalAmount: number;
  totalAmount: number;
} {
  let hotelCents = 0;
  let personalCents = 0;
  for (const id of Object.keys(statement.originalDueDates)) {
    const expense = data.expenses[id];
    if (!expense || data.suppressed[id]) continue;
    const value = statement.payment ? financeCents(expense.plannedAmount) : financeCents(cardPurchasePending(expense));
    if (isPersonalExpense(expense)) personalCents += value;
    else hotelCents += value;
  }
  return {
    hotelAmount: hotelCents / 100,
    personalAmount: personalCents / 100,
    totalAmount: (hotelCents + personalCents) / 100,
  };
}

function isKnownRegisteredCard(data: FinanceData, cardCategory: string): boolean {
  if (data.expenseCategories.includes(cardCategory)) return true;
  return Object.values(data.creditCards ?? {}).some((card) => {
    const label = card.legacyCategory || card.name;
    return label === cardCategory || card.name === cardCategory;
  });
}

export function scheduleCardPurchase(data: FinanceData, expense: FinanceExpense, statementId: string, stamp: string): FinanceData {
  const { purchaseDate, dueDate, cardCategory } = expense;
  if (expense.purchaseMethod !== 'card' || !cardCategory || (!isCardCategory(cardCategory) && !isKnownRegisteredCard(data, cardCategory)) || !isKnownRegisteredCard(data, cardCategory)) {
    throw new Error('Selecione um cartão cadastrado.');
  }
  if (!purchaseDate || !isFinanceDateKey(purchaseDate) || purchaseDate > financeDateKeyFromTimestamp(stamp)
    || !isFinanceDateKey(dueDate) || dueDate < purchaseDate) {
    throw new Error('Confira a data da compra e o vencimento da fatura.');
  }
  const statements = Object.values(data.cardStatements ?? {}).filter((statement) => statement.cardCategory === cardCategory && statement.dueDate === dueDate);
  const open = statements.find((statement) => !statement.payment);
  if (!open && statements.length) throw new Error('A fatura deste vencimento está quitada. Reabra a fatura para incluir a compra.');
  return groupCardPurchases({ ...data, expenses: { ...data.expenses, [expense.id]: expense } }, {
    id: open?.id ?? statementId, cardCategory, dueDate, expenseIds: [expense.id], expectedAmount: cardPurchasePending(expense),
  }, stamp, true);
}

function withEvents(expense: FinanceExpense, events: FinancePaymentEvent[], stamp: string): FinanceExpense {
  const totals = paymentEventTotals(events);
  const next = { ...expense, payments: Object.fromEntries(events.map((event) => [event.id, event])),
    paidCash: totals.cash, paidBank: totals.bank, paidOyo: totals.oyo, updatedAt: stamp };
  const last = events.map((event) => event.date).sort().at(-1);
  if (last) next.paidDate = last;
  else delete next.paidDate;
  return next;
}

export function payCardStatement(
  data: FinanceData,
  id: string,
  payment: NonNullable<CardStatement['payment']> & { totalBillAmount?: number },
  stamp: string,
): FinanceData {
  const statement = data.cardStatements?.[id];
  if (!statement || statement.payment) throw new Error('Esta fatura já está paga ou foi desagrupada.');
  if (!isFinanceDateKey(payment.date) || payment.date > financeDateKeyFromTimestamp(stamp) || !['cash', 'bank'].includes(payment.wallet)) {
    throw new Error('Informe a carteira e a data efetiva do pagamento.');
  }
  const pendingAmount = cardStatementPending(data, statement);
  const pendingCents = financeCents(pendingAmount);
  const hasExplicitBill = payment.totalBillAmount !== undefined;
  const totalBillCents = hasExplicitBill ? financeCents(payment.totalBillAmount!) : financeCents(payment.amount);

  if (totalBillCents <= 0) throw new Error('Informe um valor válido maior que zero para o pagamento da fatura.');
  if (hasExplicitBill) {
    if (totalBillCents < pendingCents) {
      throw new Error(
        `O total informado da fatura (R$ ${(totalBillCents / 100).toFixed(2).replace('.', ',')}) é menor que a soma das compras lançadas (R$ ${(pendingCents / 100).toFixed(2).replace('.', ',')}). Verifique se há compra duplicada, parcela em fatura errada ou estorno.`,
      );
    }
  } else if (pendingCents <= 0 || pendingCents !== totalBillCents) {
    throw new Error('O saldo da fatura mudou. Confira as compras.');
  }

  const expenses = { ...data.expenses };
  const originalDueDates = { ...statement.originalDueDates };
  const personalDiffCents = totalBillCents - pendingCents;
  if (hasExplicitBill && personalDiffCents > 0) {
    const personalId = `card-personal-${statement.id}`;
    const purchaseDate = statement.dueDate <= payment.date ? statement.dueDate : payment.date;
    expenses[personalId] = {
      id: personalId,
      dueDate: statement.dueDate,
      purchaseDate,
      category: PERSONAL_EXPENSE_CATEGORY,
      isPersonal: true,
      personalDiffForStatementId: statement.id,
      plannedAmount: personalDiffCents / 100,
      paidCash: 0,
      paidBank: 0,
      paidOyo: 0,
      purchaseMethod: 'card',
      cardCategory: statement.cardCategory,
      cardStatementId: statement.id,
      note: 'Uso pessoal na fatura (diferença entre valor pago no extrato e compras do hotel)',
      createdAt: stamp,
      updatedAt: stamp,
    };
    originalDueDates[personalId] = purchaseDate;
  }

  for (const expenseId of Object.keys(originalDueDates)) {
    const expense = expenses[expenseId];
    if (!expense || data.suppressed[expenseId] || expense.cardStatementId !== id) throw new Error('Há uma compra sem vínculo com a fatura.');
    const events = expensePaymentEvents(expense);
    const pending = cardPurchasePending(expense);
    if (pending <= 0 || (expense.purchaseDate && expense.purchaseDate > payment.date) || events.some((event) => event.date > payment.date)) {
      throw new Error('O pagamento da fatura deve ocorrer na data das compras e dos pagamentos anteriores ou depois deles.');
    }
    events.push({ id: 'card-statement-' + id, cardStatementId: id, date: payment.date, wallet: payment.wallet, amount: pending, dateSource: 'informed' });
    expenses[expenseId] = withEvents(expense, events, stamp);
  }
  const cleanPayment: NonNullable<CardStatement['payment']> = {
    date: payment.date,
    wallet: payment.wallet,
    amount: totalBillCents / 100,
  };
  return saveStatement(data, { ...statement, originalDueDates, payment: cleanPayment }, expenses);
}

export function reopenCardStatement(data: FinanceData, expected: CardStatement, stamp: string): FinanceData {
  const statement = data.cardStatements?.[expected.id];
  if (!statement?.payment || canonicalJson(statement) !== canonicalJson(expected)) throw new Error('A fatura foi alterada. Atualize a consulta.');
  const expenses = { ...data.expenses };
  const originalDueDates = { ...statement.originalDueDates };
  for (const expenseId of Object.keys(statement.originalDueDates)) {
    const expense = expenses[expenseId];
    if (!expense || expense.cardStatementId !== statement.id) throw new Error('Há uma compra sem vínculo com a fatura.');
    if (expense.personalDiffForStatementId === statement.id || expenseId === `card-personal-${statement.id}`) {
      delete expenses[expenseId];
      delete originalDueDates[expenseId];
      continue;
    }
    expenses[expenseId] = withEvents(expense, expensePaymentEvents(expense).filter((event) => event.cardStatementId !== statement.id), stamp);
  }
  const reopened: CardStatement = { ...statement, originalDueDates };
  delete reopened.payment;
  return saveStatement(data, reopened, expenses);
}

export function ungroupCardStatement(data: FinanceData, id: string, stamp: string): FinanceData {
  const statement = data.cardStatements?.[id];
  if (!statement || statement.payment) throw new Error('Apenas faturas em aberto podem ser desagrupadas.');
  const expenses = { ...data.expenses };
  for (const [expenseId, dueDate] of Object.entries(statement.originalDueDates)) {
    const expense = expenses[expenseId];
    if (!expense || expense.cardStatementId !== id) throw new Error('Há uma compra sem vínculo com a fatura.');
    const restored = { ...expense, dueDate, updatedAt: stamp };
    delete restored.cardStatementId;
    expenses[expenseId] = restored;
  }
  const cardStatements = { ...data.cardStatements };
  delete cardStatements[id];
  return { ...data, expenses, cardStatements };
}

export function validateCardStatements(data: FinanceData) {
  const members = new Set<string>();
  for (const statement of Object.values(data.cardStatements ?? {})) {
    let paid = 0;
    for (const expenseId of Object.keys(statement.originalDueDates)) {
      const expense = data.expenses[expenseId];
      if (members.has(expenseId) || !expense || data.suppressed[expenseId] || expense.cardStatementId !== statement.id
        || expense.purchaseMethod !== 'card' || expense.cardCategory !== statement.cardCategory || expense.dueDate !== statement.dueDate) {
        throw new Error('A compra está vinculada a uma fatura. Corrija o vínculo na aba Faturas.');
      }
      members.add(expenseId);
      const events = expensePaymentEvents(expense).filter((event) => event.cardStatementId === statement.id);
      if (statement.payment ? events.length !== 1 || events[0].amount <= 0 || cardPurchasePending(expense) !== 0
        || events[0].wallet !== statement.payment.wallet || events[0].date !== statement.payment.date : events.length || cardPurchasePending(expense) <= 0) {
        throw new Error('Os pagamentos das compras precisam corresponder à fatura.');
      }
      paid += events.reduce((total, event) => total + financeCents(event.amount), 0);
    }
    if (paid !== financeCents(statement.payment?.amount ?? 0)) throw new Error('O total pago diverge do valor da fatura.');
  }
  if (Object.values(data.expenses).some((expense) => expense.cardStatementId && !members.has(expense.id))) {
    throw new Error('Há compra vinculada a uma fatura que não foi encontrada.');
  }
}

type ExpenseCashMovement =
  | { expense: FinanceExpense; payment: FinancePaymentEvent; statement?: undefined }
  | { statement: CardStatement; payment: NonNullable<CardStatement['payment']>; expense?: undefined };

// A fatura é uma única saída nos extratos. Os rateios ficam nas compras para dar baixa nas obrigações.
export function expenseCashMovements(data: FinanceData, expenses = Object.values(data.expenses)): ExpenseCashMovement[] {
  const rows: ExpenseCashMovement[] = [];
  const seen = new Set<string>();
  for (const expense of expenses) {
    if (data.suppressed[expense.id]) continue;
    for (const payment of expensePaymentEvents(expense)) {
      const statement = payment.cardStatementId ? data.cardStatements?.[payment.cardStatementId] : undefined;
      if (!statement?.payment) rows.push({ expense, payment });
      else if (!seen.has(statement.id)) {
        rows.push({ statement, payment: statement.payment });
        seen.add(statement.id);
      }
    }
  }
  return rows;
}
