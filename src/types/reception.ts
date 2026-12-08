import type { FinancePaymentMethod } from './finance';

export interface Attendant {
  id: string;
  name: string;
}

export type StayKind = 'hospede' | 'periodo';
export type ExtraMode = 'fixo' | 'por_diaria';
export type ExtraType = 'cama_extra' | 'checkin_antecipado' | 'checkout_tardio' | 'hospede_extra' | 'outros';
export type WeekdayKey = 'sunday' | 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday';

export const WEEKDAYS: { key: WeekdayKey; label: string }[] = [
  { key: 'monday', label: 'Segunda' },
  { key: 'tuesday', label: 'Terça' },
  { key: 'wednesday', label: 'Quarta' },
  { key: 'thursday', label: 'Quinta' },
  { key: 'friday', label: 'Sexta' },
  { key: 'saturday', label: 'Sábado' },
  { key: 'sunday', label: 'Domingo' },
];

export interface ReceptionRateSettings {
  roomRates: Record<string, Partial<Record<WeekdayKey | 'holiday' | 'holidayWeekday' | 'holidayWeekend', number>>>;
  roomRatesByGuests?: Record<string, Record<number, Partial<Record<WeekdayKey | 'holiday' | 'holidayWeekday' | 'holidayWeekend', number>>>>;
  addOnRates: Partial<Record<'breakfast' | ExtraType, number>>;
  holidays: Record<string, string>;
}

export function emptyReceptionRateSettings(): ReceptionRateSettings {
  return { roomRates: {}, roomRatesByGuests: {}, addOnRates: {}, holidays: {} };
}

export const EXTRA_LABELS: Record<ExtraType, string> = {
  cama_extra: 'Cama extra',
  checkin_antecipado: 'Check-in antecipado',
  checkout_tardio: 'Check-out tardio',
  hospede_extra: 'Hóspede extra',
  outros: 'Outros',
};

export interface StayExtra {
  id: string;
  type: ExtraType;
  label: string;
  amount: number;
  mode?: ExtraMode;
  method?: FinancePaymentMethod;
}

export const SELECTABLE_EXTRAS: ExtraType[] = ['cama_extra', 'hospede_extra', 'checkin_antecipado', 'checkout_tardio', 'outros'];

export interface StayRenewal {
  id: string;
  startDate: string;
  endDate: string;
  nights: number;
  dailyAmount: number;
  dailyMethod: FinancePaymentMethod;
  hasBreakfast: boolean;
  breakfastDays: number;
  breakfastCount: number;
  breakfastAmount: number;
  breakfastMethod: FinancePaymentMethod;
  attendant: string;
  createdAt: string;
}

export interface GuestStay {
  receiptsInitialized?: boolean;
  receipts?: Record<string, StayReceipt>;
  lastReceiptAt?: string;
  checkedOutAt?: string;
  renewals?: Record<string, StayRenewal>;
  /** Valores e período originais, preservados quando uma hospedagem recebe renovações. */
  baseNights?: number;
  baseCheckOutDate?: string;
  baseBreakfastDays?: number;
  employeeId?: string;
  voidedPayments?: Record<string, boolean>;
  /** Hospedagem de cortesia concedida pela gerência: diária e café não são cobrados. */
  courtesy?: boolean;
  /** Pré-cadastro: o hóspede ainda não chegou e só ocupa o quarto após o check-in. */
  awaitingArrival?: boolean;
  /** Exige check-out explícito: o quarto não volta a ficar livre/limpo automaticamente após o horário previsto. */
  checkoutRequired?: boolean;
  id: string;
  kind: StayKind;
  checkInDate: string;
  nights: number;
  hours?: number;
  roomNumber: string;
  guestName: string;
  hasAdditionalGuests?: boolean;
  guestCount?: number;
  dailyRate: number;
  nightlyRates?: number[];
  lodgingTotal?: number;
  creditApplied?: number;
  convertedFromStayId?: string;
  dailyMethod: FinancePaymentMethod;
  dailySplit?: { method: FinancePaymentMethod; amount: number };
  hasBreakfast: boolean;
  breakfastCount?: number;
  breakfastDays?: number;
  breakfastRate: number;
  breakfastMethod?: FinancePaymentMethod;
  breakfastSplit?: { method: FinancePaymentMethod; amount: number };
  taxAmount: number;
  taxMethod: FinancePaymentMethod;
  taxSplit?: { method: FinancePaymentMethod; amount: number };
  extras: StayExtra[];
  note: string;
  attendant: string;
  status: 'hospedado' | 'encerrado';
  checkOutDate?: string;
  createdAt: string;
}

export interface StayReceipt {
  billingLineId?: string;
  cardFeeRate?: number;
  cardFeeAmount?: number;
  netAmount?: number;
  id: string;
  date: string;
  receivedAt: string;
  createdAt: string;
  attendant: string;
  amount: number;
  method: FinancePaymentMethod;
  label: string;
  category: string;
}

export type RoomChargeKind = 'hospede_extra' | 'cafe_avulso' | 'cama_extra' | 'bebida';

export interface RoomChargePayment {
  method: FinancePaymentMethod;
  amount: number;
}

export interface RoomCharge {
  employeeId?: string;
  voidedPayments?: Record<string, boolean>;
  id: string;
  roomNumber: string;
  sourceType: 'stay' | 'reservation' | 'avulso';
  sourceId: string;
  kind: RoomChargeKind;
  guestName: string;
  amount: number;
  days?: number;
  dailyRate?: number;
  quantity?: number;
  productId?: string;
  productName?: string;
  note?: string;
  date: string;
  payments: Record<string, RoomChargePayment>;
  attendant: string;
  createdAt: string;
  validFrom?: string;
  validThrough?: string;
}

export function isStandaloneBreakfast(charge: Pick<RoomCharge, 'kind' | 'sourceType'>): boolean {
  return charge.kind === 'cafe_avulso' && charge.sourceType === 'avulso';
}

export interface CashOut {
  employeeId?: string;
  id: string;
  amount: number;
  reason: string;
  note: string;
  attendant: string;
  date: string;
  createdAt: string;
}

export const BREAKFAST_EXPENSE_CATEGORY = 'Café da Manhã';
export const MANAGEMENT_COLLECTION_REASON = 'Recolhido pela Gerência';
export const CASH_OUT_REASONS = [BREAKFAST_EXPENSE_CATEGORY, 'Farmácia', 'Material de limpeza', 'Manutenção', 'Outros', MANAGEMENT_COLLECTION_REASON];
// Motivos antigos que passaram a ser registrados como Café da Manhã.
export const LEGACY_BREAKFAST_CATEGORIES = ['Mercado', 'Padaria'];

export const FLOAT_AMOUNT = 300;

export interface FloatCheck {
  employeeId?: string;
  id: string;
  attendant: string;
  previousAttendant: string;
  expected: number;
  counted: number;
  justification: string;
  createdAt: string;
}

export interface ShiftHandoff {
  id: string;
  fromAttendant: string;
  toAttendant: string;
  expectedCash: number;
  cashLeft: number;
  justification: string;
  createdAt: string;
  endsAt: string;
}

export interface ReceptionData {
  attendants: Record<string, Attendant>;
  stays: Record<string, GuestStay>;
  roomCharges: Record<string, RoomCharge>;
  rooms: Record<string, ReceptionRoom>;
  cashOuts: Record<string, CashOut>;
  floatChecks: Record<string, FloatCheck>;
}

export type RoomType = 'casal' | 'casal_twin' | 'solteiro' | 'triplo_casal_solteiro' | 'triplo_solteiros' | 'triplo';

export const ROOM_TYPE_LABELS: Record<RoomType, string> = {
  casal: 'Casal · 1 cama de casal',
  casal_twin: 'Casal (Twin) · 2 camas de solteiro',
  solteiro: 'Solteiro · 1 cama de solteiro',
  triplo_casal_solteiro: 'Triplo · 2 camas: 1 de casal e 1 de solteiro',
  triplo_solteiros: 'Triplo · 3 camas de solteiro',
  triplo: 'Triplo · 3 camas (configuração não informada)',
};

const WEEKDAY_BY_INDEX: WeekdayKey[] = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

export function weekdayKey(date: string): WeekdayKey | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return undefined;
  const day = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getDay();
  return WEEKDAY_BY_INDEX[day];
}

export function stayRenewalNights(stay: Pick<GuestStay, 'renewals'>): number {
  return Object.values(stay.renewals ?? {}).reduce((sum, renewal) => sum + Math.max(0, Math.floor(renewal.nights || 0)), 0);
}

export function stayBaseNights(stay: Pick<GuestStay, 'nights' | 'baseNights' | 'renewals'>): number {
  return Math.max(1, Math.floor(stay.baseNights ?? (stay.nights - stayRenewalNights(stay))));
}

export function stayBaseDailyAmount(stay?: Pick<GuestStay, 'dailyRate' | 'nights' | 'baseNights' | 'renewals' | 'nightlyRates' | 'lodgingTotal' | 'courtesy'>): number {
  if (!stay || stay.courtesy) return 0;
  if (stay.lodgingTotal !== undefined) return Math.round(stay.lodgingTotal * 100) / 100;
  const baseNights = stayBaseNights(stay);
  const rates = stay.nightlyRates;
  const amount = rates && rates.length === baseNights
    ? rates.reduce((total, rate) => total + rate, 0)
    : stay.dailyRate * baseNights;
  return Math.round(amount * 100) / 100;
}

export function stayDailyAmount(stay?: Pick<GuestStay, 'dailyRate' | 'nights' | 'baseNights' | 'renewals' | 'nightlyRates' | 'lodgingTotal' | 'courtesy'>): number {
  if (!stay) return 0;
  const renewals = Object.values(stay.renewals ?? {}).reduce((sum, renewal) => sum + Math.max(0, renewal.dailyAmount), 0);
  return Math.round((stayBaseDailyAmount(stay) + renewals) * 100) / 100;
}

export const SELECTABLE_ROOM_TYPES: RoomType[] = ['casal', 'casal_twin', 'solteiro', 'triplo_casal_solteiro', 'triplo_solteiros'];

// 'd' = cama de casal, 's' = cama de solteiro
export const ROOM_BEDS: Record<RoomType, ('d' | 's')[]> = {
  casal: ['d'],
  casal_twin: ['s', 's'],
  solteiro: ['s'],
  triplo_casal_solteiro: ['d', 's'],
  triplo_solteiros: ['s', 's', 's'],
  triplo: ['s', 's', 's'],
};

export interface ReceptionRoom {
  id: string;
  number: string;
  type: RoomType;
}

export const ATTENDANT_STORAGE_KEY = 'hotel-lindoia:plantonista';

export const DEFAULT_ATTENDANTS = ['Luana', 'Tatiana', 'Cevani', 'Paulo'];

export const FOLIO_PAYMENT_METHODS: FinancePaymentMethod[] = ['cash', 'pix', 'bank_transfer', 'debit', 'credit', 'prepaid'];

export const extraTotal = (extra: StayExtra, nights: number) => extra.mode === 'por_diaria' ? extra.amount * nights : extra.amount;

export function stayBreakfastDays(stay: Pick<GuestStay, 'hasBreakfast' | 'breakfastDays' | 'nights' | 'baseNights' | 'renewals' | 'baseBreakfastDays'>): number {
  const renewalDays = Object.values(stay.renewals ?? {}).reduce((sum, renewal) => sum + (renewal.hasBreakfast ? Math.max(0, Math.floor(renewal.breakfastDays || 0)) : 0), 0);
  const baseDays = stayBaseBreakfastDays(stay);
  return Math.min(stay.nights, baseDays + renewalDays);
}

export function stayBaseBreakfastDays(stay: Pick<GuestStay, 'hasBreakfast' | 'breakfastDays' | 'nights' | 'baseNights' | 'renewals' | 'baseBreakfastDays'>): number {
  if (!stay.hasBreakfast) return 0;
  const renewedDays = Object.values(stay.renewals ?? {}).reduce((sum, renewal) => sum + (renewal.hasBreakfast ? renewal.breakfastDays : 0), 0);
  const days = Math.floor(stay.baseBreakfastDays ?? ((stay.breakfastDays ?? stay.nights) - renewedDays));
  return Math.min(stayBaseNights(stay), Math.max(1, days));
}

function addStayDays(date: string, days: number) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function stayBreakfastCountOnDate(stay: GuestStay, date: string): number {
  let count = 0;
  const baseDays = stayBaseBreakfastDays(stay);
  if (baseDays > 0 && date > stay.checkInDate && date <= addStayDays(stay.checkInDate, baseDays)) {
    count += Math.max(1, Math.floor(stay.breakfastCount ?? 1));
  }
  Object.values(stay.renewals ?? {}).forEach((renewal) => {
    if (!renewal.hasBreakfast || date <= renewal.startDate || date > addStayDays(renewal.startDate, renewal.breakfastDays)) return;
    count += Math.max(1, Math.floor(renewal.breakfastCount ?? 1));
  });
  return count;
}

export function stayBaseBreakfastTotal(stay: Pick<GuestStay, 'hasBreakfast' | 'breakfastRate' | 'breakfastCount' | 'breakfastDays' | 'nights' | 'baseNights' | 'baseBreakfastDays' | 'renewals' | 'courtesy'>): number {
  if (!stay.hasBreakfast || stay.courtesy) return 0;
  return stay.breakfastRate * (stay.breakfastCount ?? 1) * stayBaseBreakfastDays(stay);
}

export function stayBreakfastTotal(stay: Pick<GuestStay, 'hasBreakfast' | 'breakfastRate' | 'breakfastCount' | 'breakfastDays' | 'nights' | 'baseNights' | 'baseBreakfastDays' | 'renewals' | 'courtesy'>): number {
  const base = stayBaseBreakfastTotal(stay);
  const renewed = Object.values(stay.renewals ?? {}).reduce((sum, renewal) => sum + (renewal.hasBreakfast ? Math.max(0, renewal.breakfastAmount) : 0), 0);
  return Math.round((base + renewed) * 100) / 100;
}

export function stayTaxPayments(stay: Pick<GuestStay, 'taxAmount' | 'taxMethod' | 'taxSplit'>): { id: string; method: FinancePaymentMethod; amount: number }[] {
  const split = stay.taxSplit && stay.taxSplit.amount > 0 && stay.taxSplit.amount < stay.taxAmount && stay.taxSplit.method !== stay.taxMethod
    ? stay.taxSplit
    : undefined;
  const parts = [{ id: 'taxa', method: stay.taxMethod, amount: stay.taxAmount - (split?.amount ?? 0) }];
  if (split) parts.push({ id: 'taxa-2', method: split.method, amount: split.amount });
  return parts;
}

const EXTRA_FINANCE_CATEGORIES: Record<ExtraType, string> = {
  cama_extra: 'Cama extra',
  checkin_antecipado: 'Check-in antecipado',
  checkout_tardio: 'Checkout tardio',
  hospede_extra: 'Adicional de hóspede',
  outros: 'Extras',
};

interface StayBillingLine {
  id: string;
  method: FinancePaymentMethod;
  amount: number;
  label: string;
  description: string;
  category: string;
}

export function stayBillingLines(stay: GuestStay): StayBillingLine[] {
  const list: StayBillingLine[] = [];
  const add = (suffix: string, method: FinancePaymentMethod, amount: number, label: string, category = label, description = label) => {
    const id = `recepcao-${stay.id}-${suffix}`;
    if (Number.isFinite(amount) && amount > 0) list.push({ id, method, amount: Math.round(amount * 100) / 100, label, category, description });
  };
  const dailyTotal = Math.max(0, stayBaseDailyAmount(stay) - (stay.creditApplied ?? 0));
  const split = stay.dailySplit && stay.dailySplit.amount > 0 && stay.dailySplit.amount < dailyTotal ? stay.dailySplit : undefined;
  const dailyLabel = stay.kind === 'periodo' ? 'Rotativo' : 'Diária';
  const dailyDescription = stay.kind === 'periodo' ? `Rotativo (${stay.hours ?? 4}h)` : `Diária × ${stay.nights}`;
  add('diaria', stay.dailyMethod, dailyTotal - (split?.amount ?? 0), dailyLabel, dailyLabel, dailyDescription);
  if (split) add('diaria-2', split.method, split.amount, `${dailyLabel} (2ª forma)`, dailyLabel, `${dailyDescription} (2ª forma)`);
  if (stay.hasBreakfast) {
    const total = Math.round(stayBaseBreakfastTotal(stay) * 100) / 100;
    const split = stay.breakfastSplit && stay.breakfastSplit.amount > 0 && stay.breakfastSplit.amount < total ? stay.breakfastSplit : undefined;
    const description = `${stay.breakfastCount ?? 1} café(s) por dia × ${stayBaseBreakfastDays(stay)} dia(s)`;
    add('cafe', stay.breakfastMethod ?? stay.dailyMethod, total - (split?.amount ?? 0), 'Café', 'Café', description);
    if (split) add('cafe-2', split.method, split.amount, 'Café (2ª forma)', 'Café', `${description} (2ª forma)`);
  }
  Object.values(stay.renewals ?? {}).sort((a, b) => a.startDate.localeCompare(b.startDate)).forEach((renewal) => {
    const dailyDescription = `Renovação de diária × ${renewal.nights} (${renewal.startDate} a ${renewal.endDate})`;
    add(`renovacao-${renewal.id}-diaria`, renewal.dailyMethod, renewal.dailyAmount, 'Diária (renovação)', 'Diária', dailyDescription);
    if (renewal.hasBreakfast) {
      add(`renovacao-${renewal.id}-cafe`, renewal.breakfastMethod, renewal.breakfastAmount, 'Café (renovação)', 'Café',
        `Café da renovação · ${renewal.breakfastCount} por dia × ${renewal.breakfastDays} dia(s)`);
    }
  });
  // A parte pré-paga já foi paga diretamente à OYO, não é um valor a cobrar no caixa do hotel.
  stayTaxPayments(stay).filter((payment) => payment.method !== 'prepaid')
    .forEach((payment) => add(payment.id, payment.method, payment.amount, 'Taxa', 'Taxas', payment.id === 'taxa' ? 'Taxa' : 'Taxa (2ª forma)'));
  (stay.extras ?? []).forEach((extra) => add(`extra-${extra.id}`, extra.method ?? stay.dailyMethod, extraTotal(extra, stay.nights), extra.label, EXTRA_FINANCE_CATEGORIES[extra.type] ?? 'Extras'));
  return list;
}

export function stayPayments(stay: GuestStay): { id: string; method: FinancePaymentMethod; amount: number; label: string }[] {
  const lines = stay.receiptsInitialized || stay.receipts ? Object.values(stay.receipts ?? {}) : stayBillingLines(stay);
  return lines.filter((line) => line.method !== 'courtesy' && !stay.voidedPayments?.[line.id]);
}

export function stayAmountDue(stay: GuestStay): number {
  const expected = stayBillingLines(stay).filter((line) => line.method !== 'courtesy').reduce((sum, line) => sum + Math.round(line.amount * 100), 0);
  const paid = stayPayments(stay).reduce((sum, payment) => sum + Math.round(payment.amount * 100), 0);
  return Math.max(0, expected - paid) / 100;
}

export function roomChargePayments(charge: RoomCharge): RoomChargePayment[] {
  return Object.entries(charge.payments ?? {}).filter(([id]) => !charge.voidedPayments?.[`room-charge-${charge.id}-${id}`]).map(([, payment]) => payment);
}

export function stayTotals(stay: GuestStay) {
  const daily = Math.max(0, stayDailyAmount(stay) - (stay.creditApplied ?? 0));
  const breakfast = stayBreakfastTotal(stay);
  const extras = (stay.extras ?? []).reduce((total, extra) => total + extraTotal(extra, stay.nights), 0);
  return { daily, breakfast, extras, total: stayPayments(stay).reduce((sum, payment) => sum + payment.amount, 0) };
}
