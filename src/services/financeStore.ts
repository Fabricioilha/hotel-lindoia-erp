import { withCardFees } from './cardFees';
import { canonicalJson } from './canonicalJson';
import { existingStayReceipts, withReceiptPaymentMethod } from './stayReceipts';
import { validatePayrollAdvances } from './payrollAdvances';
import {
  commitNormalizedFinance,
  hasLivePocketBaseClient,
  isNormalizedFinanceActive,
  loadNormalizedFinanceSnapshot,
  subscribeNormalizedFinance,
  translatePathsToFinanceMutation,
} from './financeRepository';
import { db, endAt, get, limitToLast, onValue, orderByChild, orderByKey, query, ref, startAt, update as updateDatabase } from './pocketbaseRealtime';
import { buildAuditEvents } from '../types/audit';
import { EXPENSE_CATEGORIES, INCOME_CATEGORIES, type FinanceData } from '../types/finance';
import { BREAKFAST_EXPENSE_CATEGORY, LEGACY_BREAKFAST_CATEGORIES } from '../types/reception';
import { withOperationalFinance, withOyoFeeExpenses, type OperationalFinanceSources } from './operationalLedger';
import { financeDateKeyFromTimestamp, financeMonthRange, withExpensePaymentTotals, withPayrollPaymentTotals } from './financePayments';
import { validateFinanceRecords } from './financeValidation';
import { validateCardStatements } from './cardStatements';
import { withFinanceWriteLock } from './financeTransactions';

const DEPRECATED_INCOME_CATEGORIES = ['Rotativo cartão', 'Consumo Cartão', 'Diária Cartão', 'Café da manhã', 'Café da manhã cartão', 'Outros'];

export function emptyFinance(): FinanceData {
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
    openingBalances: { cash: 0, bank: 0, oyo: 0 },
    incomeCategories: [...INCOME_CATEGORIES],
    expenseCategories: [...EXPENSE_CATEGORIES],
    auditLog: {},
    suppressed: {},
  };
}

const LEGACY_EXPENSE_ALIASES: Record<string, string> = Object.fromEntries(LEGACY_BREAKFAST_CATEGORIES.map((category) => [category, BREAKFAST_EXPENSE_CATEGORY]));

function normalizeCategories(value: unknown, defaults: string[]) {
  if (!Array.isArray(value)) return [...defaults];
  const seen = new Set<string>();
  return value.filter((category): category is string => {
    if (typeof category !== 'string') return false;
    const normalized = category.trim();
    const key = normalized.toLocaleLowerCase('pt-BR');
    if (!normalized || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map((category) => category.trim());
}

function normalizeFinance(value: unknown): FinanceData {
  const data = value && typeof value === 'object' ? value as Partial<FinanceData> : {};
  const incomes = { ...data.incomes };
  const expenses = { ...data.expenses };
  Object.entries(data.suppressed ?? {}).forEach(([id, suppressed]) => { if (suppressed) { delete incomes[id]; delete expenses[id]; } });
  const categoryAliases = { income: data.categoryAliases?.income ?? {}, expense: { ...LEGACY_EXPENSE_ALIASES, ...data.categoryAliases?.expense } };
  Object.values(expenses).forEach((entry) => { if (categoryAliases.expense[entry.category]) expenses[entry.id] = { ...entry, category: categoryAliases.expense[entry.category] }; });
  Object.values(incomes).forEach((income) => {
    if (typeof income.category === 'string' && income.category.trim().toLocaleLowerCase('pt-BR') === 'oyo') {
      incomes[income.id] = { ...income, category: 'OYO (histórico)' };
    }
    const entry = incomes[income.id];
    if (categoryAliases.income[entry.category]) incomes[income.id] = { ...entry, category: categoryAliases.income[entry.category] };
  });
  return {
    cardStatements: data.cardStatements ?? {},
    creditCards: data.creditCards ?? {},
    vaultConfig: data.vaultConfig ?? null,
    cashEnvelopes: data.cashEnvelopes ?? {},
    vaultTransfers: data.vaultTransfers ?? {},
    cashCollectionAcks: data.cashCollectionAcks ?? {},
    incomes,
    expenses,
    cardFeeSchedule: data.cardFeeSchedule ?? {},
    transfers: data.transfers ?? {},
    payroll: data.payroll ?? {},
    cashAdjustments: data.cashAdjustments ?? {},
    openingBalances: { ...emptyFinance().openingBalances, ...data.openingBalances },
    incomeCategories: [...new Set([...INCOME_CATEGORIES, ...normalizeCategories(data.incomeCategories, INCOME_CATEGORIES)])]
      .filter((category) => !categoryAliases.income[category] && category.toLocaleLowerCase('pt-BR') !== 'oyo'
        && !DEPRECATED_INCOME_CATEGORIES.some((deprecated) => deprecated.toLocaleLowerCase('pt-BR') === category.toLocaleLowerCase('pt-BR'))),
    expenseCategories: [...new Set([...normalizeCategories(data.expenseCategories, EXPENSE_CATEGORIES).filter((category) => !LEGACY_BREAKFAST_CATEGORIES.includes(category)), 'Adiantamento de salário', BREAKFAST_EXPENSE_CATEGORY])]
      .filter((category) => !categoryAliases.expense[category]),
    auditLog: data.auditLog ?? {},
    suppressed: data.suppressed ?? {},
    deletions: data.deletions ?? {},
    categoryAliases,
  };
}

export const financeStorageMode = 'PocketBase';

const FINANCE_KEYS = ['cardStatements', 'creditCards', 'vaultConfig', 'cashEnvelopes', 'vaultTransfers', 'cashCollectionAcks', 'cardFeeSchedule', 'cashAdjustments', 'incomes', 'expenses', 'transfers', 'payroll', 'openingBalances', 'incomeCategories', 'expenseCategories', 'auditLog', 'suppressed', 'categoryAliases'] as const;
const OPERATIONAL_PATHS = {
  stays: 'erp_geral/recepcao/stays', roomCharges: 'erp_geral/recepcao/roomCharges', cashOuts: 'erp_geral/recepcao/cashOuts',
  sales: 'erp_geral/frigobar/operations/sales', reservationCollections: 'erp_geral/reservationCollections',
  movements: 'erp_geral/estoque/movements', reservations: 'erp_geral/quartos/reservations',
};

// Lê erp_geral/recepcao uma única vez em vez de 3 requisições paralelas para o mesmo blob de 1,35 MB.
async function fetchOperationalSourcesSnapshot(): Promise<Record<string, unknown>> {
  const [recepcaoSnap, salesSnap, collectionsSnap, movementsSnap, reservationsSnap] = await Promise.all([
    get(ref(db, 'erp_geral/recepcao')),
    get(ref(db, OPERATIONAL_PATHS.sales)),
    get(ref(db, OPERATIONAL_PATHS.reservationCollections)),
    get(ref(db, OPERATIONAL_PATHS.movements)),
    get(ref(db, OPERATIONAL_PATHS.reservations)),
  ]);
  const recepcao = (recepcaoSnap.val() ?? {}) as Record<string, unknown>;
  return {
    stays: recepcao.stays ?? {},
    roomCharges: recepcao.roomCharges ?? {},
    cashOuts: recepcao.cashOuts ?? {},
    sales: salesSnap.val() ?? {},
    reservationCollections: collectionsSnap.val() ?? {},
    movements: movementsSnap.val() ?? {},
    reservations: reservationsSnap.val() ?? {},
  };
}

function financeView(
  values: Record<string, unknown>,
  includeOperations: boolean,
  priorPersistedIds?: string[],
): FinanceData {
  const data = normalizeFinance(values);
  const persistedIncomeIds = Object.keys(data.incomes);
  const persistedExpenseIds = Object.keys(data.expenses);
  let merged = data;
  if (includeOperations) {
    const operationalInput = priorPersistedIds?.length
      ? {
        ...data,
        suppressed: {
          ...data.suppressed,
          ...Object.fromEntries(priorPersistedIds.map((id) => [id, true])),
        },
      }
      : data;
    const withOps = withOperationalFinance(operationalInput, {
      stays: values.stays ?? {}, roomCharges: values.roomCharges ?? {}, cashOuts: values.cashOuts ?? {}, sales: values.sales ?? {},
      reservationCollections: values.reservationCollections ?? {}, movements: values.movements ?? {}, reservations: values.reservations ?? {},
    } as OperationalFinanceSources);
    merged = priorPersistedIds?.length ? { ...withOps, suppressed: data.suppressed } : withOps;
  }
  const view = withCardFees(merged);
  return {
    ...view,
    ...(includeOperations ? {
      stays: (values.stays ?? {}) as FinanceData['stays'],
      reservations: (values.reservations ?? {}) as FinanceData['reservations'],
      cashOuts: (values.cashOuts ?? {}) as FinanceData['cashOuts'],
      roomCharges: (values.roomCharges ?? {}) as FinanceData['roomCharges'],
      sales: (values.sales ?? {}) as FinanceData['sales'],
      movements: (values.movements ?? {}) as FinanceData['movements'],
    } : {}),
    persistedIds: { incomes: persistedIncomeIds, expenses: persistedExpenseIds },
    ...(priorPersistedIds?.length ? { priorPersistedIds } : {}),
  };
}

export function subscribeExpenseCategories(onChange: (categories: string[]) => void, onError: (error: Error) => void): () => void {
  let categories: unknown;
  let aliases: unknown;
  const emit = () => {
    if (categories === undefined || aliases === undefined) return;
    onChange(normalizeFinance({ expenseCategories: categories, categoryAliases: aliases }).expenseCategories);
  };
  const stopCategories = onValue(ref(db, 'erp_geral/financeiro/expenseCategories'), (snapshot) => {
    categories = snapshot.val() ?? [];
    emit();
  }, onError);
  const stopAliases = onValue(ref(db, 'erp_geral/financeiro/categoryAliases'), (snapshot) => {
    aliases = snapshot.val() ?? {};
    emit();
  }, onError);
  return () => { stopCategories(); stopAliases(); };
}

export async function loadFinanceForMonth(month: string): Promise<FinanceData> {
  financeMonthRange(month);
  // Opening and closing balances require the complete history, including payments on bills due in other months.
  if (await isNormalizedFinanceActive()) {
    const [snapshot, opEntries] = await Promise.all([
      loadNormalizedFinanceSnapshot({ includeAudit: false, includeSummaries: true }),
      fetchOperationalSourcesSnapshot(),
    ]);
    const view = financeView({ ...snapshot.data, ...opEntries }, true);
    return { ...view, monthlySummaries: snapshot.summaries };
  }
  const paths = [...FINANCE_KEYS.filter((key) => key !== 'auditLog').map((key) => [key, `erp_geral/financeiro/${key}`]), ...Object.entries(OPERATIONAL_PATHS)];
  const snapshots = await Promise.all(paths.map(([, location]) => get(ref(db, location))));
  return financeView(Object.fromEntries(paths.map(([key], index) => [key, snapshots[index].val() ?? {}])), true);
}

export function subscribeFinance(
  onChange: (data: FinanceData) => void,
  onError: (error: Error) => void,
  options: { includeOperations?: boolean; includeAudit?: boolean; transactionRange?: { from: string; to: string }; periodRange?: { from: string; to: string } } = {},
): () => void {
  let active = true;
  let innerStops: (() => void)[] = [];

  const startLegacy = () => {
    const keys = options.includeAudit === false ? FINANCE_KEYS.filter((key) => key !== 'auditLog') : FINANCE_KEYS;
    const paths = [...keys.map((key) => [key, `erp_geral/financeiro/${key}`]), ...(options.includeOperations === false ? [] : Object.entries(OPERATIONAL_PATHS))];
    const scopedOperationalFields: Record<string, string> = {
      roomCharges: 'date',
      cashOuts: 'date',
    };
    const loaded = new Set<string>();
    const values: Record<string, unknown> = {};
    innerStops = paths.map(([key, location]) => {
      const path = ref(db, location);
      const scopedField = options.transactionRange && scopedOperationalFields[key];
      const listener = key === 'auditLog'
        ? query(path, orderByChild('occurredAt'), limitToLast(100))
        : scopedField
          ? query(path, orderByChild(scopedField), startAt(options.transactionRange!.from), endAt(options.transactionRange!.to))
          : path;
      return onValue(listener, (snapshot) => {
        values[key] = snapshot.val() ?? {};
        loaded.add(key);
        if (loaded.size === paths.length && active) {
          onChange(financeView(values, options.includeOperations !== false));
        }
      }, onError);
    });
  };

  const startNormalized = () => {
    const includeOperations = options.includeOperations !== false;
    const opEntries = includeOperations ? Object.entries(OPERATIONAL_PATHS) : [];
    const loaded = new Set<string>();
    const opValues: Record<string, unknown> = {};
    let financeSnap: Awaited<ReturnType<typeof loadNormalizedFinanceSnapshot>> | null = null;

    const emit = () => {
      if (!active || !financeSnap || loaded.size !== opEntries.length) return;
      const view = financeView({ ...financeSnap.data, ...opValues }, includeOperations, financeSnap.priorPersistedIds);
      onChange({
        ...view,
        monthlySummaries: financeSnap.summaries,
        ...(options.periodRange ? { loadedPeriod: options.periodRange } : {}),
      });
    };

    const stopFinance = subscribeNormalizedFinance(
      (snap) => {
        financeSnap = snap;
        emit();
      },
      onError,
      {
        includeAudit: options.includeAudit !== false,
        auditLimit: 100,
        includeSummaries: true,
        ...(options.periodRange ? { from: options.periodRange.from, to: options.periodRange.to } : {}),
      },
    );

    const scopedOperationalFields: Record<string, string> = {
      roomCharges: 'date',
      cashOuts: 'date',
    };
    const opStops = opEntries.map(([key, location]) => {
      const path = ref(db, location);
      const scopedField = options.transactionRange && scopedOperationalFields[key];
      const listener = scopedField
        ? query(path, orderByChild(scopedField), startAt(options.transactionRange!.from), endAt(options.transactionRange!.to))
        : path;
      return onValue(listener, (snapshot) => {
        opValues[key] = snapshot.val() ?? {};
        loaded.add(key);
        emit();
      }, onError);
    });

    innerStops = [stopFinance, ...opStops];
  };

  if (!hasLivePocketBaseClient()) {
    startLegacy();
  } else {
    void isNormalizedFinanceActive().then((normalized) => {
      if (!active) return;
      if (normalized) startNormalized();
      else startLegacy();
    });
  }

  return () => {
    active = false;
    innerStops.forEach((stop) => stop());
  };
}

export function subscribeReservationPaymentIncomes(
  reservationIds: string[],
  onChange: (data: FinanceData) => void,
  onError: (error: Error) => void,
): () => void {
  const ids = [...new Set(reservationIds)];
  if (ids.length === 0) {
    onChange(normalizeFinance({}));
    return () => undefined;
  }
  const groups = new Map<string, FinanceData['incomes']>();
  const suppressedGroups = new Map<string, FinanceData['suppressed']>();
  const loaded = new Set<string>();
  onChange(normalizeFinance({}));
  const publish = () => {
    if (loaded.size !== ids.length * 2) return;
    const suppressed = Object.assign({}, ...suppressedGroups.values()) as FinanceData['suppressed'];
    const incomes = Object.fromEntries(Object.entries(Object.assign({}, ...groups.values()) as FinanceData['incomes'])
      .filter(([id]) => !suppressed[id]));
    onChange(normalizeFinance({ incomes, suppressed }));
  };
  const stops = ids.flatMap((reservationId) => {
    const prefix = `reservation-${reservationId}-`;
    const incomeQuery = query(
      ref(db, 'erp_geral/financeiro/incomes'),
      orderByKey(),
      startAt(prefix),
      endAt(`${prefix}\uf8ff`),
    );
    const suppressedQuery = query(
      ref(db, 'erp_geral/financeiro/suppressed'),
      orderByKey(), startAt(prefix), endAt(`${prefix}\uf8ff`),
    );
    const stopIncomes = onValue(incomeQuery, (snapshot) => {
      groups.set(reservationId, (snapshot.val() ?? {}) as FinanceData['incomes']);
      loaded.add(`incomes:${reservationId}`);
      publish();
    }, onError);
    const stopSuppressed = onValue(suppressedQuery, (snapshot) => {
      suppressedGroups.set(reservationId, (snapshot.val() ?? {}) as FinanceData['suppressed']);
      loaded.add(`suppressed:${reservationId}`);
      publish();
    }, onError);
    return [stopIncomes, stopSuppressed];
  });
  return () => stops.forEach((stop) => stop());
}

export async function updateFinance(
  update: (current: FinanceData) => FinanceData,
): Promise<void> {
  return withFinanceWriteLock(() => commitFinanceUpdate(update));
}

async function commitFinanceUpdate(update: (current: FinanceData) => FinanceData): Promise<void> {
  const operationId = crypto.randomUUID();
  const occurredAt = new Date().toISOString();
  const normalizedActive = await isNormalizedFinanceActive();
  const keys = ['cardStatements', 'creditCards', 'vaultConfig', 'cashEnvelopes', 'vaultTransfers', 'cashCollectionAcks', 'cardFeeSchedule', 'cashAdjustments', 'incomes', 'expenses', 'transfers', 'payroll', 'openingBalances', 'incomeCategories', 'expenseCategories', 'suppressed', 'deletions', 'categoryAliases'] as const;
  let raw: Record<string, unknown>;
  if (normalizedActive) {
    const [financeSnap, opEntries] = await Promise.all([
      loadNormalizedFinanceSnapshot({ includeAudit: false, includeSummaries: false }),
      fetchOperationalSourcesSnapshot(),
    ]);
    raw = {
      ...financeSnap.data,
      ...opEntries,
    };
  } else {
    const [snapshots, opEntries] = await Promise.all([
      Promise.all(keys.map((key) => get(ref(db, `erp_geral/financeiro/${key}`)))),
      fetchOperationalSourcesSnapshot(),
    ]);
    raw = { ...Object.fromEntries(keys.map((key, index) => [key, snapshots[index].val() ?? {}])),
      ...opEntries };
  }
  // The editor sees the same source-only entries as the cash-flow screen; unchanged derived entries are never copied.
  const current = financeView(raw, true);
  const proposed = withOyoFeeExpenses(withCardFees(update(current)), current.stays);
  const next = { ...proposed, incomes: { ...proposed.incomes }, expenses: { ...proposed.expenses }, payroll: { ...proposed.payroll } };
  const paymentDate = financeDateKeyFromTimestamp(occurredAt);
  Object.entries(next.incomes).forEach(([id, entry]) => {
    if (/^(recepcao-|room-charge-|frigobar-|minibar-|reservation-)/.test(id)
      && canonicalJson(entry) !== canonicalJson(current.incomes[id])) next.incomes[id] = { ...entry, operationalOverride: true };
  });
  Object.entries(next.expenses).forEach(([id, entry]) => {
    const previous = current.expenses[id];
    if (canonicalJson(entry) === canonicalJson(previous)) return;
    if (id.startsWith('caixa-') && (raw.cashOuts as Record<string, unknown>)[id.slice('caixa-'.length)]) {
      const stripLinkMeta = (item: typeof entry | undefined) => {
        if (!item) return null;
        const { invoiceId: _inv, categoryBreakdown: _cb, updatedAt: _u, operationalOverride: _o, ...rest } = item;
        void _inv; void _cb; void _u; void _o;
        return rest;
      };
      if (canonicalJson(stripLinkMeta(entry)) !== canonicalJson(stripLinkMeta(previous))) {
        throw new Error('Esta despesa pertence a uma saída do plantão. Corrija a saída pelo formulário próprio para atualizar o caixa e o financeiro juntos.');
      }
      // Linking a supplier invoice only enriches categoryBreakdown/invoiceId; keep operationalOverride false so cashOut edits still sync.
      next.expenses[id] = { ...entry, operationalOverride: previous?.operationalOverride };
      return;
    }
    if (canonicalJson(entry.payments) === canonicalJson(previous?.payments)) {
      next.expenses[id] = withExpensePaymentTotals(previous, entry, entry.paidDate || paymentDate, operationId);
    }
    if (/^(stock-entry-|caixa-|recepcao-)/.test(id)) next.expenses[id] = { ...next.expenses[id], operationalOverride: true };
  });
  Object.entries(next.payroll).forEach(([id, entry]) => {
    const previous = current.payroll[id];
    if (canonicalJson(entry) === canonicalJson(previous)) return;
    if (canonicalJson(entry.payments) === canonicalJson(previous?.payments)) {
      next.payroll[id] = withPayrollPaymentTotals(previous, entry, entry.paidDate || paymentDate, operationId);
    }
  });
  validateFinanceRecords(current, next);
  validateCardStatements(next);
  validatePayrollAdvances(next);
  for (const [id, rate] of Object.entries(current.cardFeeSchedule ?? {})) {
    if (canonicalJson(next.cardFeeSchedule?.[id]) !== canonicalJson(rate)) throw new Error('O histórico das taxas não pode ser alterado. Cadastre uma nova taxa.');
  }
  for (const rate of Object.values(next.cardFeeSchedule ?? {})) {
    if (!Number.isFinite(Date.parse(rate.effectiveAt)) || [rate.credit, rate.debit].some((value) => !Number.isFinite(value) || value < 0 || value >= 100)) throw new Error('Informe taxas de cartão entre 0 e 99,99%.');
  }
  const updates: Record<string, unknown> = {};
  const changedRecords = (path: string, before: Record<string, unknown> | undefined, after: Record<string, unknown> | undefined) => {
    const ids = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
    ids.forEach((id) => {
      const previous = before?.[id];
      const value = after?.[id];
      if (canonicalJson(previous) === canonicalJson(value)) return;
      updates[`erp_geral/financeiro/${path}/${id}`] = value ?? null;
    });
  };
  changedRecords('cardFeeSchedule', current.cardFeeSchedule, next.cardFeeSchedule);
  changedRecords('cardStatements', current.cardStatements, next.cardStatements);
  changedRecords('creditCards', current.creditCards, next.creditCards);
  changedRecords('cashEnvelopes', current.cashEnvelopes, next.cashEnvelopes);
  changedRecords('vaultTransfers', current.vaultTransfers, next.vaultTransfers);
  changedRecords('cashCollectionAcks', current.cashCollectionAcks, next.cashCollectionAcks);
  if (canonicalJson(current.vaultConfig ?? null) !== canonicalJson(next.vaultConfig ?? null)) {
    updates['erp_geral/financeiro/vaultConfig'] = next.vaultConfig ?? null;
  }
  changedRecords('cashAdjustments', current.cashAdjustments, next.cashAdjustments);
  changedRecords('incomes', current.incomes, next.incomes);
  changedRecords('expenses', current.expenses, next.expenses);
  // Materialize card snapshots and their expenses when the manager saves finance.
  // Use canonicalJson so PocketBase key ordering never causes thousands of phantom rewrites!
  const persistedIncomes = (raw.incomes ?? {}) as FinanceData['incomes'];
  const persistedExpenses = (raw.expenses ?? {}) as FinanceData['expenses'];
  for (const entry of Object.values(next.incomes)) {
    if (entry.items?.some((item) => item.cardFeeRate !== undefined) && canonicalJson(persistedIncomes[entry.id]) !== canonicalJson(entry)) updates[`erp_geral/financeiro/incomes/${entry.id}`] = entry;
  }
  for (const entry of Object.values(next.expenses)) {
    if (entry.generatedFromIncome && canonicalJson(persistedExpenses[entry.id]) !== canonicalJson(entry)) updates[`erp_geral/financeiro/expenses/${entry.id}`] = entry;
  }
  for (const entry of Object.values(persistedExpenses)) {
    if (entry.generatedFromIncome && !next.expenses[entry.id]) updates[`erp_geral/financeiro/expenses/${entry.id}`] = null;
  }
  for (const source of Object.values((raw.stays ?? {}) as Record<string, import('../types/reception').GuestStay>)) {
    const sourceReceipts = existingStayReceipts(source);
    let initialized = Boolean(source.receiptsInitialized || source.receipts);
    let updatedMethods = source;
    let receiptsChanged = false;
    for (const receipt of Object.values(sourceReceipts)) {
      const previous = current.incomes[receipt.id];
      const edited = next.incomes[receipt.id];
      if (!edited || canonicalJson(previous) === canonicalJson(edited)) continue;
      const items = edited.items ?? [];
      if (items.length === 0) throw new Error('Informe ao menos uma forma de pagamento.');
      if (!initialized) {
        updates['erp_geral/recepcao/stays/' + source.id + '/receiptsInitialized'] = true;
        for (const [id, existing] of Object.entries(sourceReceipts)) {
          if (id !== receipt.id) updates['erp_geral/recepcao/stays/' + source.id + '/receipts/' + id] = existing;
        }
        initialized = true;
      }
      const receivedAt = edited.date === receipt.date ? receipt.receivedAt : new Date(edited.date + 'T12:00:00-03:00').toISOString();
      sourceReceipts[receipt.id] = { ...receipt, receivedAt };
      receiptsChanged = true;
      const { cardFeeRate: _rate, cardFeeAmount: _fee, netAmount: _net, ...baseReceipt } = receipt;
      void _rate; void _fee; void _net;
      updates['erp_geral/recepcao/stays/' + source.id + '/receipts/' + receipt.id] = { ...baseReceipt, amount: items.length > 1 ? items[0].amount : edited.amount, method: items[0].paymentMethod, date: edited.date, receivedAt, label: items[0].description, category: edited.category,
        ...(items[0].cardFeeRate !== undefined ? { cardFeeRate: items[0].cardFeeRate, cardFeeAmount: items[0].cardFeeAmount, netAmount: items[0].netAmount } : {}) };
      if (items.length === 1 && receipt.method !== items[0].paymentMethod) updatedMethods = withReceiptPaymentMethod(updatedMethods, receipt.id, items[0].paymentMethod);
      // Vários meios de pagamento: o primeiro mantém o recebimento original e os demais viram recebimentos próprios da hospedagem.
      if (items.length > 1) {
        updates['erp_geral/financeiro/incomes/' + receipt.id] = { ...edited, amount: items[0].amount, items: [items[0]] };
        items.slice(1).forEach((item, index) => {
          const extraId = `${receipt.id}-p${index + 2}`;
          updates['erp_geral/recepcao/stays/' + source.id + '/receipts/' + extraId] = { ...baseReceipt, id: extraId, amount: item.amount, method: item.paymentMethod, date: edited.date, receivedAt, label: item.description, category: edited.category,
            ...(item.cardFeeRate !== undefined ? { cardFeeRate: item.cardFeeRate, cardFeeAmount: item.cardFeeAmount, netAmount: item.netAmount } : {}) };
          const { operationalOverride: _o, ...editedBase } = edited;
          void _o;
          updates['erp_geral/financeiro/incomes/' + extraId] = { ...editedBase, id: extraId, amount: item.amount, items: [{ ...item, id: extraId }] };
        });
      }
    }
    if (receiptsChanged) updates[`erp_geral/recepcao/stays/${source.id}/lastReceiptAt`] = Object.values(sourceReceipts)
      .filter((receipt) => !source.voidedPayments?.[receipt.id]).map((receipt) => receipt.receivedAt).sort().at(-1) ?? null;
    for (const key of ['dailyMethod', 'dailySplit', 'breakfastMethod', 'breakfastSplit', 'taxMethod', 'taxSplit', 'extras', 'renewals'] as const) {
      if (canonicalJson(source[key]) !== canonicalJson(updatedMethods[key])) updates[`erp_geral/recepcao/stays/${source.id}/${key}`] = updatedMethods[key] ?? null;
    }
  }
  for (const charge of Object.values((raw.roomCharges ?? {}) as Record<string, import('../types/reception').RoomCharge>)) {
    let changed = false;
    const newPayments = { ...charge.payments };
    for (const [paymentId, payment] of Object.entries(charge.payments ?? {})) {
      const id = `room-charge-${charge.id}-${paymentId}`;
      const edited = next.incomes[id];
      if (!edited || canonicalJson(current.incomes[id]) === canonicalJson(edited)) continue;
      const items = edited.items ?? [];
      if (items.length !== 1) throw new Error('Edite o pagamento do adicional usando uma única forma de pagamento.');
      newPayments[paymentId] = { ...payment, method: items[0].paymentMethod, amount: edited.amount };
      changed = true;
    }
    if (!changed) continue;
    const total = Object.entries(newPayments).reduce((sum, [id, payment]) => charge.voidedPayments?.[`room-charge-${charge.id}-${id}`] ? sum : sum + Math.round(payment.amount * 100), 0);
    if (charge.sourceType === 'avulso') {
      if (total <= 0) throw new Error('O valor do café avulso precisa ser maior que zero.');
      if (total !== Math.round(charge.amount * 100)) {
        updates[`erp_geral/recepcao/roomCharges/${charge.id}/amount`] = total / 100;
        const units = Math.max(1, Math.trunc(charge.quantity ?? 1)) * Math.max(1, Math.trunc(charge.days ?? 1));
        updates[`erp_geral/recepcao/roomCharges/${charge.id}/dailyRate`] = Math.round(total / units) / 100;
      }
    } else if (total > Math.round(charge.amount * 100)) {
      throw new Error('Os pagamentos não podem ultrapassar o valor do adicional.');
    }
    for (const [paymentId, payment] of Object.entries(newPayments)) {
      if (canonicalJson(payment) !== canonicalJson(charge.payments?.[paymentId])) updates[`erp_geral/recepcao/roomCharges/${charge.id}/payments/${paymentId}`] = payment;
    }
  }
  changedRecords('transfers', current.transfers, next.transfers);
  changedRecords('payroll', current.payroll, next.payroll);
  changedRecords('suppressed', current.suppressed, next.suppressed);
  changedRecords('deletions', current.deletions, next.deletions);
  changedRecords('categoryAliases/income', current.categoryAliases?.income, next.categoryAliases?.income);
  changedRecords('categoryAliases/expense', current.categoryAliases?.expense, next.categoryAliases?.expense);
  if (canonicalJson(current.openingBalances) !== canonicalJson(next.openingBalances)) updates['erp_geral/financeiro/openingBalances'] = next.openingBalances;
  if (canonicalJson(current.incomeCategories) !== canonicalJson(next.incomeCategories)) updates['erp_geral/financeiro/incomeCategories'] = next.incomeCategories;
  if (canonicalJson(current.expenseCategories) !== canonicalJson(next.expenseCategories)) updates['erp_geral/financeiro/expenseCategories'] = next.expenseCategories;

  const auditEvents = buildAuditEvents(operationId, occurredAt, [
    { entity: 'cash-adjustment', before: current.cashAdjustments ?? {}, after: next.cashAdjustments ?? {} },
    { entity: 'cash-envelope', before: current.cashEnvelopes ?? {}, after: next.cashEnvelopes ?? {} },
    { entity: 'vault-transfer', before: current.vaultTransfers ?? {}, after: next.vaultTransfers ?? {} },
    { entity: 'credit-card', before: current.creditCards ?? {}, after: next.creditCards ?? {} },
    { entity: 'finance-income', before: current.incomes, after: next.incomes },
    { entity: 'finance-expense', before: current.expenses, after: next.expenses },
    { entity: 'finance-transfer', before: current.transfers, after: next.transfers },
    { entity: 'card-statement', before: current.cardStatements ?? {}, after: next.cardStatements ?? {} },
    { entity: 'payroll', before: current.payroll, after: next.payroll },
    {
      entity: 'finance-settings',
      before: { openingBalances: current.openingBalances, incomeCategories: current.incomeCategories, expenseCategories: current.expenseCategories, vaultConfig: current.vaultConfig ?? null },
      after: { openingBalances: next.openingBalances, incomeCategories: next.incomeCategories, expenseCategories: next.expenseCategories, vaultConfig: next.vaultConfig ?? null },
    },
  ]);
  Object.entries(auditEvents).forEach(([id, event]) => {
    updates[`erp_geral/financeiro/auditLog/${id}`] = event;
  });
  if (Object.keys(updates).length > 0) {
    if (normalizedActive) {
      const { financeMutation, stateUpdates } = translatePathsToFinanceMutation(updates);
      await commitNormalizedFinance(financeMutation, stateUpdates);
    } else {
      await updateDatabase(ref(db), updates);
    }
  }
}
