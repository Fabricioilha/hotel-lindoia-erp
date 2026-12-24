import type { AuditEvent } from './audit';

export type FinanceWallet = 'cash' | 'bank' | 'oyo';
export type FinancePaymentMethod = 'credit' | 'debit' | 'cash' | 'pix' | 'bank_transfer' | 'prepaid' | 'courtesy';

export interface FinanceIncomeItem {
  cardFeeRate?: number;
  cardFeeAmount?: number;
  netAmount?: number;
  id: string;
  description: string;
  amount: number;
  paymentMethod: FinancePaymentMethod;
}

export interface FinanceBalances {
  cash: number;
  bank: number;
  oyo: number;
}

export interface CashAdjustment {
  id: string;
  date: string;
  amount: number;
  note: string;
  scope?: 'vault' | 'reception';
  createdAt: string;
  updatedAt: string;
}

export interface ExpenseCategoryAllocation {
  category: string;
  amount: number;
  isPersonal?: boolean;
}

export interface ExpenseInstallmentMeta {
  groupId: string;
  index: number;
  total: number;
}

export interface CreditCardConfig {
  id: string;
  name: string;
  bank: string;
  holder: string;
  closingDay: number;
  dueDay: number;
  mixedPersonal: boolean;
  active?: boolean;
  legacyCategory?: string;
  createdAt: string;
  updatedAt: string;
}

export interface VaultConfig {
  cutoffDate: string;
  openingVaultBalance: number;
  openingReceptionBalance: number;
  updatedAt: string;
}

export interface CashEnvelopeReceipt {
  id: string;
  date: string;
  attendant: string;
  expectedCash: number;
  countedCash: number;
  difference: number;
  differenceNote?: string;
  cashOutIds: string[];
  checkedCashOutIds?: string[];
  confirmedAt: string;
  confirmedBy?: string;
  adjustmentId?: string;
}

export interface VaultTransfer {
  id: string;
  date: string;
  direction: 'reception_to_vault' | 'vault_to_reception';
  amount: number;
  note: string;
  sourceKind?: 'sangria' | 'envelope' | 'manual';
  sourceId?: string;
  createdAt: string;
}

export interface FinancePaymentEvent {
  id: string;
  date: string;
  wallet: FinanceWallet;
  // Negative amounts record a correction or refund on its own date.
  amount: number;
  note?: string;
  cardStatementId?: string;
  dateSource?: 'informed' | 'legacy_due_date';
}

export interface FinanceIncome {
  id: string;
  date: string;
  category: string;
  amount: number;
  wallet: FinanceWallet;
  items?: FinanceIncomeItem[];
  note: string;
  createdAt: string;
  updatedAt: string;
  operationalOverride?: boolean;
}

export interface FinanceExpense {
  employeeId?: string;
  advanceMonth?: string;
  generatedFromIncome?: string;
  id: string;
  dueDate: string;
  category: string;
  employee?: string;
  plannedAmount: number;
  paidCash: number;
  paidBank: number;
  paidOyo?: number;
  paidDate?: string;
  payments?: Record<string, FinancePaymentEvent>;
  // Forma escolhida na compra; compras no cartão guardam o destino real e não debitam as carteiras na compra.
  purchaseMethod?: PurchaseMethod;
  purchaseDate?: string;
  cardCategory?: string;
  cardId?: string;
  cardStatementId?: string;
  /** Compra no cartão no fluxo simplificado (sem vínculo a um cartão/fatura específicos; debitada via Pagamento de Cartão). */
  simplifiedCard?: boolean;
  /** Pagamento de fatura/cartão saindo do Banco ou Cofre; debita o caixa sem entrar como custo operacional do hotel. */
  isCardPayment?: boolean;
  isPersonal?: boolean;
  categoryBreakdown?: ExpenseCategoryAllocation[];
  installment?: ExpenseInstallmentMeta;
  invoiceId?: string;
  personalDiffForStatementId?: string;
  note: string;
  createdAt: string;
  updatedAt: string;
  operationalOverride?: boolean;
}

export type PurchaseMethod = 'cash' | 'pix' | 'card';

export const PURCHASE_METHOD_LABELS: Record<PurchaseMethod, string> = {
  cash: 'Dinheiro',
  pix: 'Pix',
  card: 'Cartão de crédito',
};

export interface FinanceTransfer {
  id: string;
  date: string;
  from: FinanceWallet;
  to: FinanceWallet;
  amount: number;
  note: string;
  createdAt: string;
  /** Mês do relatório que inclui este movimento. Sem vínculo, vale o mês da transferência. */
  oyoRecomMonth?: string;
}

export interface CardStatement {
  id: string;
  cardCategory: string;
  dueDate: string;
  originalDueDates: Record<string, string>;
  payment?: { date: string; wallet: 'cash' | 'bank'; amount: number };
}

export interface PayrollEntry {
  advances?: Record<string, number>;
  employeeId?: string;
  id: string;
  month: string;
  dueDate: string;
  employee: string;
  position: string;
  basePay: number;
  additions: number;
  deductions: number;
  paidCash: number;
  paidBank: number;
  paidDate?: string;
  payments?: Record<string, FinancePaymentEvent>;
  note: string;
  createdAt: string;
  updatedAt: string;
}

export interface FinanceMonthlySummary {
  summaryKey: string;
  month: string;
  wallet: string;
  category: string;
  incomeDirectCents: number;
  incomePrepaidCents: number;
  expensePaidCents: number;
  payrollPaidCents: number;
  transfersInCents: number;
  transfersOutCents: number;
  adjustmentsNetCents: number;
  netChangeCents: number;
  closingCashCents: number;
  closingBankCents: number;
  closingOyoCents: number;
  entryCount: number;
  breakdown?: {
    opening?: { cash: number; bank: number; oyo: number };
    incoming?: { cash: number; bank: number; oyo: number };
    outgoing?: { cash: number; bank: number; oyo: number };
    closing?: { cash: number; bank: number; oyo: number };
    byCategory?: { incomes?: Record<string, number>; expenses?: Record<string, number> };
    counts?: Record<string, number>;
  };
  rebuiltAt?: string;
}

export interface FinanceData {
  /** Vendas operacionais pela data da venda, inclusive quando o recebimento ainda está pendente. */
  geladeiraSales?: Record<string, { date: string; amount: number }>;
  cardStatements?: Record<string, CardStatement>;
  creditCards?: Record<string, CreditCardConfig>;
  vaultConfig?: VaultConfig | null;
  cashEnvelopes?: Record<string, CashEnvelopeReceipt>;
  vaultTransfers?: Record<string, VaultTransfer>;
  cashCollectionAcks?: Record<string, { signature: string; acknowledgedAt: string; acknowledgedBy: string; amount?: number; date?: string; attendant?: string }>;
  /** Fontes operacionais para o rateio da receita, conferência de envelopes e ocupação histórica. */
  stays?: Record<string, import('./reception').GuestStay>;
  reservations?: Record<string, import('./housekeeping').Reservation>;
  cashOuts?: Record<string, import('./reception').CashOut>;
  roomCharges?: Record<string, import('./reception').RoomCharge>;
  sales?: Record<string, import('./frigobar').FrigobarSale>;
  movements?: Record<string, import('./inventory').StockMovement>;
  cardFeeSchedule?: Record<string, { effectiveAt: string; credit: number; debit: number }>;
  cashAdjustments?: Record<string, CashAdjustment>;
  incomes: Record<string, FinanceIncome>;
  expenses: Record<string, FinanceExpense>;
  transfers: Record<string, FinanceTransfer>;
  payroll: Record<string, PayrollEntry>;
  openingBalances: FinanceBalances;
  incomeCategories: string[];
  expenseCategories: string[];
  auditLog: Record<string, AuditEvent>;
  // Ids de lançamentos automáticos excluídos pela gerência; a sincronização não os recria.
  suppressed: Record<string, boolean>;
  deletions?: Record<string, { token: string; status: string }>;
  categoryAliases?: { income: Record<string, string>; expense: Record<string, string> };
  /** Resumos mensais pré-consolidados (finance_monthly_summaries) para consultas históricas rápidas. */
  monthlySummaries?: Record<string, FinanceMonthlySummary>;
  /** Quando definido, indica que apenas o período especificado foi carregado em detalhe. */
  loadedPeriod?: { from: string; to: string };
  /** IDs persistidos no PocketBase dentro do snapshot (permite diferenciar persistidos vs operacionais puros). */
  persistedIds?: { incomes: string[]; expenses: string[] };
  /** IDs operacionais persistidos anteriores a loadedPeriod.from (já consolidados em monthlySummaries). */
  priorPersistedIds?: string[];
}

export const INCOME_CATEGORIES = [
  'Diária',
  'Rotativo',
  'Consumo',
  'Café',
  'Taxas',
  'Extras',
  'Cama extra',
  'Adicional de hóspede',
  'Check-in antecipado',
  'Checkout tardio',
];

export const DAILY_INCOME_ITEMS = [
  'Diária',
  'Taxa',
  'Colchão extra',
  'Adicional de troca de quarto',
  'Adicional de hóspede',
  'Check-in antecipado',
  'Checkout tardio',
  'Modificação de reserva',
];

export const PAYMENT_METHOD_LABELS: Record<FinancePaymentMethod, string> = {
  credit: 'Cartão de crédito',
  debit: 'Cartão de débito',
  cash: 'Dinheiro',
  pix: 'Pix',
  bank_transfer: 'Transferência bancária',
  prepaid: 'Pré-pago (pago à OYO)',
  courtesy: 'Cortesia',
};

export function incomePaymentWallet(method: FinancePaymentMethod): FinanceWallet | null {
  if (method === 'cash') return 'cash';
  // Preserva as chaves dos lançamentos e repasses existentes durante a migração.
  if (method === 'prepaid') return 'oyo';
  return ['credit', 'debit', 'pix', 'bank_transfer'].includes(method) ? 'bank' : null;
}

export function incomeItems(entry: FinanceIncome): FinanceIncomeItem[] {
  const items = entry.items && typeof entry.items === 'object' ? Object.values(entry.items).filter(Boolean) : [];
  if (items.length) return items;
  const paymentMethod: FinancePaymentMethod = entry.wallet === 'cash'
    ? 'cash'
    : entry.wallet === 'oyo' ? 'prepaid' : 'bank_transfer';
  return [{ id: entry.id, description: entry.category, amount: entry.amount, paymentMethod }];
}

export function isOyoFeeItem(entry: FinanceIncome, item: FinanceIncomeItem): boolean {
  return entry.category === 'Taxas' || (entry.category === 'Diária' && item.description === 'Taxa')
    || (entry.id.startsWith('reservation-') && item.description.startsWith('Taxa · quarto '));
}

export function financeReceiptItems(entry: FinanceIncome): FinanceIncomeItem[] {
  return incomeItems(entry).filter((item) => item.paymentMethod !== 'prepaid' || !isOyoFeeItem(entry, item));
}

export const EXPENSE_CATEGORIES = [
  'Aluguel',
  'Água',
  'Antena',
  'Cartões',
  'Contador',
  'Consumo',
  'Empréstimos',
  'Energia elétrica',
  'Estoque',
  'Ecad',
  'Faculdade',
  'FGTS',
  'GPS',
  'Gás',
  'IPTU',
  'Internet',
  'Material de limpeza',
  'Café da Manhã',
  'Farmácia',
  'Manutenção',
  'OYO',
  'Plano de saúde',
  'Simples',
  'Vale-transporte',
  'Adiantamento de salário',
  'Folha de pagamento',
  'Outros',
];

export const CARD_CATEGORY_PREFIX = 'Cartão';
export const PERSONAL_EXPENSE_CATEGORY = 'Retirada / Uso pessoal';
export const CARD_PAYMENT_CATEGORY = 'Pagamento de Cartão';

export function cardCategoryName(bank: string, holder: string) {
  return `${CARD_CATEGORY_PREFIX} ${bank.trim()} · ${holder.trim()}`;
}

export function isCardCategory(category: string) {
  return category.startsWith(`${CARD_CATEGORY_PREFIX} `) && category.includes(' · ');
}

export function isLegacyCardExpenseCategory(category: string) {
  const normalized = category.trim().toLocaleLowerCase('pt-BR');
  return isCardCategory(category)
    || normalized === 'cartões'
    || normalized === CARD_PAYMENT_CATEGORY.toLocaleLowerCase('pt-BR');
}

export function isCardPaymentExpense(expense: Pick<FinanceExpense, 'category' | 'isCardPayment'>) {
  return Boolean(expense.isCardPayment || expense.category === CARD_PAYMENT_CATEGORY);
}

export function isSimplifiedCardPurchase(
  expense: Pick<FinanceExpense, 'purchaseMethod' | 'simplifiedCard' | 'cardCategory' | 'cardStatementId'>,
) {
  return expense.purchaseMethod === 'card'
    && Boolean(expense.simplifiedCard || (!expense.cardCategory && !expense.cardStatementId));
}

export function isPersonalExpense(expense: Pick<FinanceExpense, 'category' | 'isPersonal'>) {
  return Boolean(expense.isPersonal || expense.category === PERSONAL_EXPENSE_CATEGORY);
}

/**
 * Returns the category allocations of an expense, respecting multi-category
 * supplier invoice breakdowns while defaulting to 100% in `expense.category`.
 */
export function expenseCategoryAllocations(
  expense: Pick<FinanceExpense, 'category' | 'plannedAmount' | 'isPersonal' | 'categoryBreakdown'>,
): ExpenseCategoryAllocation[] {
  const rows = (expense.categoryBreakdown ?? []).filter((item) => item && item.category && Number.isFinite(item.amount) && item.amount > 0);
  if (rows.length > 0) {
    return rows.map((item) => ({
      category: item.category,
      amount: Math.round(item.amount * 100) / 100,
      isPersonal: Boolean(item.isPersonal || item.category === PERSONAL_EXPENSE_CATEGORY || expense.isPersonal),
    }));
  }
  return [{
    category: expense.category,
    amount: Math.round(expense.plannedAmount * 100) / 100,
    isPersonal: isPersonalExpense(expense),
  }];
}

export const WALLET_LABELS: Record<FinanceWallet, string> = {
  cash: 'Cofre',
  bank: 'Banco',
  oyo: 'Pré-Pagos (Retidos - OYO)',
};

export function payrollNet(entry: Pick<PayrollEntry, 'basePay' | 'additions' | 'deductions' | 'advances'>) {
  return Math.max(0, Math.round((entry.basePay + entry.additions - entry.deductions - Object.values(entry.advances ?? {}).reduce((sum, amount) => sum + amount, 0)) * 100) / 100);
}

// Remuneração registrada na folha: o líquido pago no contracheque mais os vales já adiantados (que não saem do caixa de novo).
export function payrollRegistered(entry: Pick<PayrollEntry, 'basePay' | 'additions' | 'deductions'>) {
  return Math.round((entry.basePay + entry.additions - entry.deductions) * 100) / 100;
}
