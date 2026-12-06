import {
  financeReceiptItems,
  incomePaymentWallet,
  type CashAdjustment,
  type CashEnvelopeReceipt,
  type FinanceData,
  type VaultConfig,
  type VaultTransfer,
} from '../types/finance';
import {
  FLOAT_AMOUNT,
  MANAGEMENT_COLLECTION_REASON,
  roomChargePayments,
  stayPayments,
  type CashOut,
} from '../types/reception';
import { balancesAtDate } from './financeAnalytics';
import { cashShiftDate } from './cashShiftDate';
import { cashCollectionSignature } from './cashCollections';
import { expensePaymentEvents, financeCents, financeMoney, isFinanceDateKey, payrollPaymentEvents } from './financePayments';
import { existingStayReceipts } from './stayReceipts';

export interface DerivedShiftEnvelope {
  id: string;
  date: string;
  attendant: string;
  cashIn: number;
  expenseCashOuts: (CashOut & { linkedInvoiceId?: string })[];
  advanceSangrias: CashOut[];
  totalExpenseOut: number;
  totalSangrias: number;
  netCashDelta: number;
  expectedCash: number;
  floatDeficit: number;
  hasReceiptsOnly: boolean;
  status: 'pending' | 'confirmed' | 'open_today';
  receipt?: CashEnvelopeReceipt;
}

export interface VaultBalancesSummary {
  configured: boolean;
  cutoffDate: string;
  totalCash: number;
  vault: number;
  receptionTotal: number;
  pendingEnvelopesCount: number;
  pendingEnvelopesCash: number;
  pendingSangriasCount: number;
  pendingSangriasCash: number;
  estimatedDrawer: number;
}

const RECEPTION_INCOME_PREFIX = /^(recepcao-|room-charge-|frigobar-|minibar-|reservation-)/;

export function normalizeAttendantKey(name: string): string {
  return name
    .trim()
    .toLocaleLowerCase('pt-BR')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'plantao';
}

export function envelopeIdFor(date: string, attendant: string): string {
  return `${date}::${normalizeAttendantKey(attendant)}`;
}

function previousDateKey(date: string): string {
  const dt = new Date(`${date}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

function addDaysKey(date: string, days: number): string {
  const dt = new Date(`${date}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

/**
 * Derives shift envelopes directly from operational cash receipts and cashOuts
 * grouped by (operationalDate, attendant). Never depends on the attendant clicking "Encerrar turno".
 */
export function deriveShiftEnvelopes(
  data: FinanceData,
  today: string,
  options: { fromDate?: string; includeConfirmed?: boolean } = {},
): DerivedShiftEnvelope[] {
  const minDate = options.fromDate
    ?? data.vaultConfig?.cutoffDate
    ?? addDaysKey(today, -30);

  interface Bucket {
    date: string;
    attendant: string;
    cashInCents: number;
    expenseCashOuts: (CashOut & { linkedInvoiceId?: string })[];
    advanceSangrias: CashOut[];
  }

  const buckets = new Map<string, Bucket>();
  const ensure = (date: string, attendantRaw: string): Bucket | null => {
    if (!date || !isFinanceDateKey(date) || date < minDate) return null;
    const attendant = (attendantRaw || '').trim() || 'Plantão';
    const key = envelopeIdFor(date, attendant);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { date, attendant, cashInCents: 0, expenseCashOuts: [], advanceSangrias: [] };
      buckets.set(key, bucket);
    }
    return bucket;
  };

  // 1) Stays cash receipts
  for (const stay of Object.values(data.stays ?? {})) {
    if (stay.receiptsInitialized || stay.receipts) {
      for (const receipt of Object.values(stay.receipts ?? {})) {
        if (stay.voidedPayments?.[receipt.id] || receipt.method !== 'cash') continue;
        if (data.suppressed[receipt.id]) continue;
        const shiftDate = receipt.receivedAt ? cashShiftDate(receipt.receivedAt) : receipt.date;
        const bucket = ensure(shiftDate, receipt.attendant || stay.attendant);
        if (bucket) bucket.cashInCents += financeCents(receipt.amount);
      }
    } else {
      const shiftDate = stay.createdAt ? cashShiftDate(stay.createdAt) : stay.checkInDate;
      for (const payment of stayPayments(stay)) {
        if (payment.method !== 'cash' || data.suppressed[payment.id]) continue;
        const bucket = ensure(shiftDate, stay.attendant);
        if (bucket) bucket.cashInCents += financeCents(payment.amount);
      }
      // Fallback: if stay had explicit receipts generated via existingStayReceipts without receiptsInitialized
      void existingStayReceipts;
    }
  }

  // 2) Room charges cash payments
  for (const charge of Object.values(data.roomCharges ?? {})) {
    const shiftDate = charge.createdAt ? cashShiftDate(charge.createdAt) : charge.date;
    for (const payment of roomChargePayments(charge)) {
      if (payment.method !== 'cash') continue;
      const bucket = ensure(shiftDate, charge.attendant);
      if (bucket) bucket.cashInCents += financeCents(payment.amount);
    }
  }

  // 3) Frigobar operational sales paid in cash
  for (const sale of Object.values(data.sales ?? {})) {
    if (sale.settlement === 'cobrar_no_checkout' || sale.paymentMethod !== 'dinheiro') continue;
    if (data.suppressed[`frigobar-${sale.id}`]) continue;
    const when = sale.settledAt ?? sale.createdAt;
    if (!when) continue;
    const shiftDate = cashShiftDate(when);
    const bucket = ensure(shiftDate, sale.settledBy ?? sale.actor);
    if (bucket) bucket.cashInCents += financeCents(sale.amount);
  }

  // 4) Legacy minibar movements paid in cash
  for (const movement of Object.values(data.movements ?? {})) {
    if (movement.type !== 'consumo_frigobar' || movement.paymentMethod !== 'dinheiro') continue;
    if (!['pago_na_recepcao', 'pago_no_checkout'].includes(movement.settlement ?? '')) continue;
    if (data.suppressed[`minibar-${movement.id}`]) continue;
    const when = movement.settledAt ?? movement.createdAt;
    if (!when) continue;
    const shiftDate = cashShiftDate(when);
    const amount = movement.quantity * movement.unitPrice;
    const bucket = ensure(shiftDate, movement.settledBy ?? movement.actor);
    if (bucket && Number.isFinite(amount) && amount > 0) bucket.cashInCents += financeCents(amount);
  }

  // 5) Cash outs (expenses vs advance sangrias)
  for (const cashOut of Object.values(data.cashOuts ?? {})) {
    const bucket = ensure(cashOut.date, cashOut.attendant);
    if (!bucket) continue;
    if (cashOut.reason === MANAGEMENT_COLLECTION_REASON) {
      bucket.advanceSangrias.push(cashOut);
    } else {
      const linkedInvoiceId = data.expenses[`caixa-${cashOut.id}`]?.invoiceId;
      bucket.expenseCashOuts.push({ ...cashOut, ...(linkedInvoiceId ? { linkedInvoiceId } : {}) });
    }
  }

  // Also include already-confirmed envelopes >= minDate even if operational records weren't loaded for them
  for (const receipt of Object.values(data.cashEnvelopes ?? {})) {
    if (receipt.date >= minDate && !buckets.has(receipt.id)) {
      buckets.set(receipt.id, {
        date: receipt.date,
        attendant: receipt.attendant,
        cashInCents: financeCents(receipt.expectedCash),
        expenseCashOuts: [],
        advanceSangrias: [],
      });
    }
  }

  const envelopes: DerivedShiftEnvelope[] = [];
  for (const [id, bucket] of buckets.entries()) {
    const totalExpenseOutCents = bucket.expenseCashOuts.reduce((sum, item) => sum + financeCents(item.amount), 0);
    const totalSangriasCents = bucket.advanceSangrias.reduce((sum, item) => sum + financeCents(item.amount), 0);
    const netCashDeltaCents = bucket.cashInCents - totalExpenseOutCents - totalSangriasCents;
    const expectedCashCents = Math.max(0, netCashDeltaCents);
    const floatDeficitCents = netCashDeltaCents < 0 ? Math.abs(netCashDeltaCents) : 0;
    const hasReceiptsOnly = expectedCashCents === 0 && bucket.expenseCashOuts.length > 0;

    const receipt = data.cashEnvelopes?.[id];
    // Skip completely empty shifts (no cash to envelope, no expense receipts, no float deficit, and not confirmed)
    if (!receipt && expectedCashCents === 0 && bucket.expenseCashOuts.length === 0 && floatDeficitCents === 0) {
      continue;
    }

    const status: DerivedShiftEnvelope['status'] = receipt
      ? 'confirmed'
      : bucket.date >= today
        ? 'open_today'
        : 'pending';

    if (options.includeConfirmed === false && status === 'confirmed') continue;

    bucket.expenseCashOuts.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    bucket.advanceSangrias.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    envelopes.push({
      id,
      date: bucket.date,
      attendant: bucket.attendant,
      cashIn: bucket.cashInCents / 100,
      expenseCashOuts: bucket.expenseCashOuts,
      advanceSangrias: bucket.advanceSangrias,
      totalExpenseOut: totalExpenseOutCents / 100,
      totalSangrias: totalSangriasCents / 100,
      netCashDelta: netCashDeltaCents / 100,
      expectedCash: expectedCashCents / 100,
      floatDeficit: floatDeficitCents / 100,
      hasReceiptsOnly,
      status,
      receipt,
    });
  }

  return envelopes.sort((a, b) => b.date.localeCompare(a.date) || a.attendant.localeCompare(b.attendant, 'pt-BR'));
}

export function derivePendingSangrias(data: FinanceData): CashOut[] {
  const acks = data.cashCollectionAcks ?? {};
  const cutoff = data.vaultConfig?.cutoffDate;
  return Object.values(data.cashOuts ?? {})
    .filter((item) => item.reason === MANAGEMENT_COLLECTION_REASON
      && (!cutoff || item.date >= cutoff)
      && acks[item.id]?.signature !== cashCollectionSignature(item))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Computes the exact 2-layer cash decomposition:
 *   totalCash === vault (Cofre) + receptionTotal (Recepção + Envelopes a conferir)
 */
export function vaultBalancesAtDate(data: FinanceData, asOf: string, today = asOf): VaultBalancesSummary {
  const totalCash = balancesAtDate(data, asOf).cash;
  const cfg = data.vaultConfig;
  const envelopes = deriveShiftEnvelopes(data, today, { includeConfirmed: false });
  const pendingEnvelopes = envelopes.filter((item) => item.status === 'pending' && item.date <= asOf);
  const pendingEnvelopesCash = pendingEnvelopes.reduce((sum, item) => sum + financeCents(item.expectedCash), 0) / 100;
  const pendingSangrias = derivePendingSangrias(data).filter((item) => item.date <= asOf);
  const pendingSangriasCash = pendingSangrias.reduce((sum, item) => sum + financeCents(item.amount), 0) / 100;

  if (!cfg || !isFinanceDateKey(cfg.cutoffDate) || asOf < cfg.cutoffDate) {
    return {
      configured: Boolean(cfg && isFinanceDateKey(cfg.cutoffDate)),
      cutoffDate: cfg?.cutoffDate ?? '',
      totalCash,
      vault: totalCash,
      receptionTotal: 0,
      pendingEnvelopesCount: pendingEnvelopes.length,
      pendingEnvelopesCash,
      pendingSangriasCount: pendingSangrias.length,
      pendingSangriasCash,
      estimatedDrawer: 0,
    };
  }

  const cutoff = cfg.cutoffDate;
  let vaultCents = financeCents(cfg.openingVaultBalance);
  let receptionCents = financeCents(cfg.openingReceptionBalance);

  // 1) Incomes paid in cash on [cutoff, asOf]
  for (const income of Object.values(data.incomes)) {
    if (data.suppressed[income.id] || income.date < cutoff || income.date > asOf) continue;
    const isReception = RECEPTION_INCOME_PREFIX.test(income.id);
    for (const item of financeReceiptItems(income)) {
      if (incomePaymentWallet(item.paymentMethod) !== 'cash' || !Number.isFinite(item.amount)) continue;
      if (isReception) receptionCents += financeCents(item.amount);
      else vaultCents += financeCents(item.amount);
    }
  }

  // 2) Expenses paid in cash on [cutoff, asOf]
  for (const expense of Object.values(data.expenses)) {
    if (data.suppressed[expense.id]) continue;
    const isReception = expense.id.startsWith('caixa-');
    for (const event of expensePaymentEvents(expense)) {
      if (event.wallet !== 'cash' || event.date < cutoff || event.date > asOf || !Number.isFinite(event.amount)) continue;
      if (isReception) receptionCents -= financeCents(event.amount);
      else vaultCents -= financeCents(event.amount);
    }
  }

  // 3) Payroll paid in cash on [cutoff, asOf] -> always paid from Cofre (management)
  for (const payroll of Object.values(data.payroll)) {
    for (const event of payrollPaymentEvents(payroll)) {
      if (event.wallet !== 'cash' || event.date < cutoff || event.date > asOf || !Number.isFinite(event.amount)) continue;
      vaultCents -= financeCents(event.amount);
    }
  }

  // 4) External wallet transfers (cash <-> bank / oyo) on [cutoff, asOf] -> always Cofre
  for (const transfer of Object.values(data.transfers)) {
    if (transfer.date < cutoff || transfer.date > asOf || !Number.isFinite(transfer.amount)) continue;
    if (transfer.from === 'cash') vaultCents -= financeCents(transfer.amount);
    if (transfer.to === 'cash') vaultCents += financeCents(transfer.amount);
  }

  // 5) Cash adjustments on [cutoff, asOf]
  for (const adj of Object.values(data.cashAdjustments ?? {})) {
    if (adj.date < cutoff || adj.date > asOf || !Number.isFinite(adj.amount)) continue;
    if (adj.scope === 'reception') receptionCents += financeCents(adj.amount);
    else vaultCents += financeCents(adj.amount);
  }

  // 6) Internal transfers between Reception/Envelopes and Cofre
  const handledSangriaIds = new Set<string>();
  for (const vt of Object.values(data.vaultTransfers ?? {})) {
    if (vt.date < cutoff || vt.date > asOf || !Number.isFinite(vt.amount) || vt.amount <= 0) continue;
    if (vt.sourceKind === 'sangria' && vt.sourceId) handledSangriaIds.add(vt.sourceId);
    const amount = financeCents(vt.amount);
    if (vt.direction === 'reception_to_vault') {
      receptionCents -= amount;
      vaultCents += amount;
    } else {
      vaultCents -= amount;
      receptionCents += amount;
    }
  }

  // Backward compat: if a sangria >= cutoff was acknowledged via Dashboard without a VaultTransfer entry
  for (const cashOut of Object.values(data.cashOuts ?? {})) {
    if (cashOut.reason !== MANAGEMENT_COLLECTION_REASON) continue;
    if (cashOut.date < cutoff || cashOut.date > asOf || handledSangriaIds.has(cashOut.id)) continue;
    const ack = data.cashCollectionAcks?.[cashOut.id];
    if (ack && ack.signature === cashCollectionSignature(cashOut)) {
      const amount = financeCents(cashOut.amount);
      receptionCents -= amount;
      vaultCents += amount;
    }
  }

  const vault = vaultCents / 100;
  const receptionTotal = receptionCents / 100;
  const estimatedDrawer = financeMoney(receptionTotal - pendingEnvelopesCash - pendingSangriasCash);

  return {
    configured: true,
    cutoffDate: cutoff,
    totalCash,
    vault,
    receptionTotal,
    pendingEnvelopesCount: pendingEnvelopes.length,
    pendingEnvelopesCash,
    pendingSangriasCount: pendingSangrias.length,
    pendingSangriasCash,
    estimatedDrawer,
  };
}

export function configureVaultCutoff(
  data: FinanceData,
  input: {
    cutoffDate: string;
    openingVaultBalance: number;
    openingReceptionBalance?: number;
    alignBookCash?: boolean;
  },
  stamp: string,
): FinanceData {
  if (!isFinanceDateKey(input.cutoffDate)) {
    throw new Error('Informe uma data de início válida para a separação do Cofre.');
  }
  const openingVaultBalance = financeMoney(input.openingVaultBalance);
  const openingReceptionBalance = financeMoney(input.openingReceptionBalance ?? FLOAT_AMOUNT);
  if (!Number.isFinite(openingVaultBalance) || !Number.isFinite(openingReceptionBalance) || openingReceptionBalance < 0) {
    throw new Error('Informe valores válidos para o saldo inicial do Cofre e da Recepção.');
  }

  const vaultConfig: VaultConfig = {
    cutoffDate: input.cutoffDate,
    openingVaultBalance,
    openingReceptionBalance,
    updatedAt: stamp,
  };

  const cashAdjustments = data.cashAdjustments ? { ...data.cashAdjustments } : {};
  const alignId = 'vault-cutoff-alignment';
  if (input.alignBookCash) {
    // Compare legacy cash right before cutoffDate with the declared physical total (vault + reception)
    const beforeCutoff = previousDateKey(input.cutoffDate);
    const cleanedData: FinanceData = {
      ...data,
      cashAdjustments: Object.fromEntries(Object.entries(cashAdjustments).filter(([key]) => key !== alignId)),
    };
    const bookCashBefore = balancesAtDate(cleanedData, beforeCutoff).cash;
    const declaredTotal = financeMoney(openingVaultBalance + openingReceptionBalance);
    const diff = financeMoney(declaredTotal - bookCashBefore);
    if (diff !== 0) {
      cashAdjustments[alignId] = {
        id: alignId,
        date: beforeCutoff,
        amount: diff,
        note: `Ajuste de implantação do Cofre em ${input.cutoffDate.split('-').reverse().join('/')} (Cofre ${openingVaultBalance.toFixed(2)} + Recepção ${openingReceptionBalance.toFixed(2)})`,
        scope: 'vault',
        createdAt: data.cashAdjustments?.[alignId]?.createdAt ?? stamp,
        updatedAt: stamp,
      };
    } else {
      delete cashAdjustments[alignId];
    }
  }

  return { ...data, vaultConfig, cashAdjustments };
}

export function confirmEnvelopeReceipt(
  data: FinanceData,
  input: {
    envelope: Pick<DerivedShiftEnvelope, 'id' | 'date' | 'attendant' | 'expectedCash' | 'expenseCashOuts'>;
    countedCash: number;
    confirmDate: string;
    differenceNote?: string;
    checkedCashOutIds?: string[];
    confirmedBy?: string;
  },
  stamp: string,
): FinanceData {
  const { envelope, confirmDate } = input;
  if (!isFinanceDateKey(confirmDate)) throw new Error('Informe uma data válida para a conferência do envelope.');
  if (confirmDate < envelope.date) throw new Error('A data da conferência não pode ser anterior à data do plantão.');
  const countedCash = financeMoney(input.countedCash);
  if (!Number.isFinite(countedCash) || countedCash < 0) throw new Error('Informe um valor contado válido (zero ou positivo).');
  if (data.cashEnvelopes?.[envelope.id]) throw new Error('Este envelope já foi conferido e guardado no Cofre.');

  const expectedCash = financeMoney(envelope.expectedCash);
  const difference = financeMoney(countedCash - expectedCash);
  const differenceNote = (input.differenceNote ?? '').trim();
  if (difference !== 0 && !differenceNote) {
    throw new Error('Informe o motivo quando o valor contado no envelope diferir do valor esperado.');
  }

  const cashAdjustments = { ...(data.cashAdjustments ?? {}) };
  let adjustmentId: string | undefined;
  if (difference !== 0) {
    adjustmentId = `env-diff-${envelope.id}`;
    const adj: CashAdjustment = {
      id: adjustmentId,
      date: envelope.date,
      amount: difference,
      scope: 'reception',
      note: `Diferença na conferência do envelope (${envelope.date.split('-').reverse().join('/')} · ${envelope.attendant}): ${differenceNote}`,
      createdAt: stamp,
      updatedAt: stamp,
    };
    cashAdjustments[adjustmentId] = adj;
  }

  const vaultTransfers = { ...(data.vaultTransfers ?? {}) };
  if (countedCash > 0) {
    const transferId = `env-${envelope.id}`;
    vaultTransfers[transferId] = {
      id: transferId,
      date: confirmDate,
      direction: 'reception_to_vault',
      amount: countedCash,
      note: `Envelope conferido · ${envelope.date.split('-').reverse().join('/')} · ${envelope.attendant}`,
      sourceKind: 'envelope',
      sourceId: envelope.id,
      createdAt: stamp,
    };
  }

  const receipt: CashEnvelopeReceipt = {
    id: envelope.id,
    date: envelope.date,
    attendant: envelope.attendant,
    expectedCash,
    countedCash,
    difference,
    ...(differenceNote ? { differenceNote } : {}),
    cashOutIds: envelope.expenseCashOuts.map((item) => item.id),
    ...(input.checkedCashOutIds ? { checkedCashOutIds: input.checkedCashOutIds } : {}),
    confirmedAt: stamp,
    ...(input.confirmedBy ? { confirmedBy: input.confirmedBy } : {}),
    ...(adjustmentId ? { adjustmentId } : {}),
  };

  return {
    ...data,
    cashEnvelopes: { ...(data.cashEnvelopes ?? {}), [envelope.id]: receipt },
    vaultTransfers,
    cashAdjustments,
  };
}

export function reopenEnvelopeReceipt(data: FinanceData, envelopeId: string): FinanceData {
  const existing = data.cashEnvelopes?.[envelopeId];
  if (!existing) throw new Error('Este envelope não está marcado como conferido.');
  const cashEnvelopes = { ...(data.cashEnvelopes ?? {}) };
  delete cashEnvelopes[envelopeId];
  const vaultTransfers = { ...(data.vaultTransfers ?? {}) };
  delete vaultTransfers[`env-${envelopeId}`];
  const cashAdjustments = { ...(data.cashAdjustments ?? {}) };
  if (existing.adjustmentId) delete cashAdjustments[existing.adjustmentId];
  delete cashAdjustments[`env-diff-${envelopeId}`];
  return { ...data, cashEnvelopes, vaultTransfers, cashAdjustments };
}

export function confirmSangriaIntoVault(
  data: FinanceData,
  cashOut: CashOut,
  actorUid: string,
  confirmDate: string,
  stamp: string,
): FinanceData {
  if (cashOut.reason !== MANAGEMENT_COLLECTION_REASON) {
    throw new Error('Somente recolhimentos da gerência podem ser confirmados como sangria no Cofre.');
  }
  if (!isFinanceDateKey(confirmDate) || confirmDate < cashOut.date) {
    throw new Error('Informe uma data válida igual ou posterior à sangria.');
  }
  const transferId = `sangria-${cashOut.id}`;
  const transfer: VaultTransfer = {
    id: transferId,
    date: confirmDate,
    direction: 'reception_to_vault',
    amount: financeMoney(cashOut.amount),
    note: [`Sangria antecipada · ${cashOut.attendant}`, cashOut.note].filter(Boolean).join(' · '),
    sourceKind: 'sangria',
    sourceId: cashOut.id,
    createdAt: stamp,
  };
  return {
    ...data,
    cashCollectionAcks: {
      ...(data.cashCollectionAcks ?? {}),
      [cashOut.id]: {
        signature: cashCollectionSignature(cashOut),
        acknowledgedAt: stamp,
        acknowledgedBy: actorUid || 'admin',
        amount: financeMoney(cashOut.amount),
        date: confirmDate,
        attendant: cashOut.attendant,
      },
    },
    vaultTransfers: {
      ...(data.vaultTransfers ?? {}),
      [transferId]: transfer,
    },
  };
}

export function recordVaultDrawerTransfer(
  data: FinanceData,
  input: {
    id: string;
    date: string;
    direction: 'reception_to_vault' | 'vault_to_reception';
    amount: number;
    note: string;
  },
  stamp: string,
): FinanceData {
  if (!isFinanceDateKey(input.date)) throw new Error('Informe uma data válida.');
  const amount = financeMoney(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Informe um valor maior que zero.');
  const note = input.note.trim();
  if (!note) throw new Error('Informe uma observação para o movimento entre Cofre e Recepção.');
  const transfer: VaultTransfer = {
    id: input.id,
    date: input.date,
    direction: input.direction,
    amount,
    note,
    sourceKind: 'manual',
    createdAt: stamp,
  };
  return {
    ...data,
    vaultTransfers: { ...(data.vaultTransfers ?? {}), [transfer.id]: transfer },
  };
}

export function removeVaultDrawerTransfer(data: FinanceData, transferId: string): FinanceData {
  const existing = data.vaultTransfers?.[transferId];
  if (!existing) throw new Error('Movimento não encontrado.');
  if (existing.sourceKind === 'envelope') {
    throw new Error('Desfaça a conferência do envelope correspondente para remover esta transferência.');
  }
  const vaultTransfers = { ...(data.vaultTransfers ?? {}) };
  delete vaultTransfers[transferId];
  return { ...data, vaultTransfers };
}
