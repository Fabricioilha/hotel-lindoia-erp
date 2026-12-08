import { addStayReceipt, existingStayReceipts, initializeStayReceipts, withSyncedReceiptMethods } from './stayReceipts';
import { snapshotStayCardFees } from './cardFeeStore';
import type { FinancePaymentMethod } from '../types/finance';
import { db, endAt, equalTo, get, increment, onValue, orderByChild, query, ref, remove, runTransaction, set, startAt, update } from './pocketbaseRealtime';
import { commitDeletion, removeChargeUpdates, removeFinanceEntries } from './deletionStore';
import { stayFinanceEntries, stayFinanceEntryIds, stayOyoFeeExpense } from './operationalLedger';
import { roomChargeFinanceEntries } from './operationalLedger';
import { reservationIncomeContext } from './reservationFinance';
import { roomCleaningTaskUpdates } from './cleaningStore';
import { withStockProductLocks } from './frigobarStore';
import { withTransactionData } from './pocketbaseTransactions';
import { withFinanceWriteLock } from './financeTransactions';
import { buildAuditEvents } from '../types/audit';
import type { FinanceIncome } from '../types/finance';
import type { HousekeepingRoom } from '../types/housekeeping';
import { emptyReceptionRateSettings, FOLIO_PAYMENT_METHODS, stayBaseNights, stayBillingLines, type CashOut, type FloatCheck, type GuestStay, type ReceptionData, type ReceptionRateSettings, type ReceptionRoom, type RoomCharge, type StayRenewal } from '../types/reception';
import { cashShiftDate, operationalDateKey } from './cashShiftDate';
import { financeDateKeyFromTimestamp, isFinanceDateKey } from './financePayments';
import { staffReference } from './staffStore';
import { stayAmountDue } from '../types/reception';
import { pb } from '../config/pocketbase';
import { checkStayRenewalAvailability } from './checkoutClient';

const PATH = 'erp_geral/recepcao';
const RATE_PATH = `${PATH}/rates`;

export function localDateKey(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function fiveYearsAgoDateKey(): string {
  const cutoff = new Date();
  cutoff.setFullYear(cutoff.getFullYear() - 5);
  return localDateKey(cutoff);
}

export function emptyReception(): ReceptionData {
  return { attendants: {}, stays: {}, roomCharges: {}, rooms: {}, cashOuts: {}, floatChecks: {} };
}

export function subscribeReception(onChange: (data: ReceptionData) => void, onError: (error: Error) => void): () => void {
  const keys: (keyof ReceptionData)[] = ['stays', 'roomCharges', 'rooms', 'cashOuts', 'floatChecks'];
  const cutoff = fiveYearsAgoDateKey();
  const loaded = new Set<keyof ReceptionData>();
  const current = { ...emptyReception() } as unknown as Record<string, unknown>;
  const stops = keys.map((key) => {
    const dataRef = ref(db, `${PATH}/${key}`);
    const orderField = key === 'stays' ? 'checkInDate'
      : key === 'roomCharges' || key === 'cashOuts' ? 'date'
        : key === 'floatChecks' ? 'createdAt' : '';
    const dataQuery = orderField ? query(dataRef, orderByChild(orderField), startAt(cutoff)) : dataRef;
    return onValue(dataQuery, (snapshot) => {
      current[key] = snapshot.val() ?? {};
      loaded.add(key);
      if (loaded.size === keys.length) onChange({ ...current } as unknown as ReceptionData);
    }, onError);
  });
  return () => stops.forEach((stop) => stop());
}

export interface ReceptionStayDirectoryData {
  stays: Record<string, GuestStay>;
  rooms: Record<string, ReceptionRoom>;
}

export function subscribeReceptionRooms(onChange: (rooms: Record<string, ReceptionRoom>) => void, onError: (error: Error) => void): () => void {
  return onValue(ref(db, `${PATH}/rooms`), (snapshot) => onChange(snapshot.val() ?? {}), onError);
}

export function subscribeReceptionStayDirectory(
  onChange: (data: ReceptionStayDirectoryData) => void,
  onError: (error: Error) => void,
  dateRange?: { from: string; to: string },
): () => void {
  let stays: Record<string, GuestStay> | undefined;
  let rooms: Record<string, ReceptionRoom> | undefined;
  const publish = () => {
    if (stays !== undefined && rooms !== undefined) onChange({ stays, rooms });
  };
  const staysRef = ref(db, PATH + '/stays');
  const staysQuery = dateRange
    ? query(staysRef, orderByChild('checkInDate'), startAt(dateRange.from), endAt(dateRange.to))
    : query(staysRef, orderByChild('checkInDate'), startAt(fiveYearsAgoDateKey()));
  const stopStays = onValue(staysQuery, (snapshot) => {
    stays = snapshot.val() ?? {};
    publish();
  }, onError);
  const stopRooms = subscribeReceptionRooms((next) => {
    rooms = next;
    publish();
  }, onError);
  return () => {
    stopStays();
    stopRooms();
  };
}

export function subscribeTodayCashOuts(onChange: (cashOuts: Record<string, CashOut>) => void, onError: (error: Error) => void): () => void {
  const today = operationalDateKey();
  const todayCashOuts = query(ref(db, `${PATH}/cashOuts`), orderByChild('date'), equalTo(today));
  return onValue(todayCashOuts, (snapshot) => onChange(snapshot.val() ?? {}), onError);
}

export function subscribeFloatCheck(id: string, onChange: (exists: boolean) => void, onError: (error: Error) => void): () => void {
  return onValue(ref(db, `${PATH}/floatChecks/${id}`), (snapshot) => onChange(snapshot.exists()), onError);
}

export function subscribeReceptionRates(onChange: (settings: ReceptionRateSettings) => void, onError: (error: Error) => void): () => void {
  return onValue(ref(db, RATE_PATH), (snapshot) => {
    const value = snapshot.val() as Partial<ReceptionRateSettings> | null;
    onChange({ ...emptyReceptionRateSettings(), ...value,
      roomRates: value?.roomRates ?? {}, roomRatesByGuests: value?.roomRatesByGuests ?? {},
      addOnRates: value?.addOnRates ?? {}, holidays: value?.holidays ?? {},
    });
  }, onError);
}

export async function saveReceptionRates(settings: ReceptionRateSettings): Promise<void> {
  const roomRates = Object.values(settings.roomRates).flatMap((rates) => Object.values(rates ?? {}));
  const roomRatesByGuests = Object.values(settings.roomRatesByGuests ?? {}).flatMap((guestRates) =>
    Object.values(guestRates).flatMap((rates) => Object.values(rates ?? {})));
  const addOnRates = Object.values(settings.addOnRates);
  if ([...roomRates, ...roomRatesByGuests, ...addOnRates].some((rate) => !Number.isFinite(rate) || rate! < 0)) {
    throw new Error('Os valores das diárias e adicionais devem ser números iguais ou maiores que zero.');
  }
  if (Object.entries(settings.holidays).some(([date, label]) => !/^\d{4}-\d{2}-\d{2}$/.test(date) || !label.trim())) {
    throw new Error('Confira as datas e os nomes dos feriados cadastrados.');
  }
  await set(ref(db, RATE_PATH), settings);
}

export interface ReceptionBoardData {
  stays: Record<string, GuestStay>;
  roomCharges: Record<string, RoomCharge>;
  rooms: Record<string, ReceptionRoom>;
}

export function subscribeReceptionBoard(onChange: (data: ReceptionBoardData) => void, onError: (error: Error) => void, options: { includeRoomCharges?: boolean; includeUpcomingBreakfastCharges?: boolean } = {}): () => void {
  const today = new Date();
  const tomorrow = new Date(today);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const from = new Date(today);
  from.setDate(from.getDate() - 60);
  const loaded = new Set<keyof ReceptionBoardData>();
  let stays: Record<string, GuestStay> = {};
  let rangeStays: Record<string, GuestStay> = {};
  let activeStays: Record<string, GuestStay> = {};
  let rangeLoaded = false;
  let activeLoaded = false;
  let roomCharges: Record<string, RoomCharge> = {};
  let recentCharges: Record<string, RoomCharge> | undefined;
  const includeUpcoming = options.includeRoomCharges !== false && options.includeUpcomingBreakfastCharges === true;
  let upcomingBreakfasts: Record<string, RoomCharge> | undefined = includeUpcoming ? undefined : {};
  let rooms: Record<string, ReceptionRoom> = {};
  if (options.includeRoomCharges === false) loaded.add('roomCharges');
  const emit = (key: keyof ReceptionBoardData) => {
    loaded.add(key);
    if (loaded.size === 3) onChange({ stays, roomCharges, rooms });
  };
  const staysQuery = query(
    ref(db, `${PATH}/stays`),
    orderByChild('checkInDate'),
    startAt(localDateKey(from)),
    endAt(localDateKey(tomorrow)),
  );
  const stopStays = onValue(staysQuery, (snapshot) => {
    rangeStays = snapshot.val() ?? {};
    rangeLoaded = true;
    stays = { ...rangeStays, ...activeStays };
    if (activeLoaded) emit('stays');
  }, onError);
  const activeQuery = query(ref(db, `${PATH}/stays`), orderByChild('status'), equalTo('hospedado'));
  const stopActiveStays = onValue(activeQuery, (snapshot) => {
    activeStays = snapshot.val() ?? {};
    activeLoaded = true;
    stays = { ...rangeStays, ...activeStays };
    if (rangeLoaded) emit('stays');
  }, onError);
  const stopRooms = onValue(ref(db, `${PATH}/rooms`), (snapshot) => {
    rooms = snapshot.val() ?? {};
    emit('rooms');
  }, onError);
  const roomChargesQuery = query(
    ref(db, `${PATH}/roomCharges`),
    orderByChild('date'),
    startAt(localDateKey(from)),
    endAt(localDateKey(includeUpcoming ? tomorrow : today)),
  );
  const emitCharges = () => {
    if (!recentCharges || !upcomingBreakfasts) return;
    roomCharges = { ...upcomingBreakfasts, ...recentCharges };
    emit('roomCharges');
  };
  const stopRoomCharges = options.includeRoomCharges === false ? () => {} : onValue(roomChargesQuery, (snapshot) => {
    recentCharges = snapshot.val() ?? {};
    emitCharges();
  }, onError);
  const stopUpcoming = includeUpcoming ? onValue(query(
    ref(db, `${PATH}/roomCharges`), orderByChild('validThrough'), startAt(localDateKey(tomorrow)),
  ), (snapshot) => {
    const charges = snapshot.val<Record<string, RoomCharge>>() ?? {};
    upcomingBreakfasts = Object.fromEntries(Object.entries(charges).filter(([, charge]) => charge.kind === 'cafe_avulso'));
    emitCharges();
  }, onError) : undefined;
  return () => {
    stopStays();
    stopActiveStays();
    stopRooms();
    stopRoomCharges();
    stopUpcoming?.();
  };
}

export function saveRoom(room: ReceptionRoom): Promise<void> {
  return set(ref(db, `${PATH}/rooms/${room.id}`), room);
}

export function deleteRoom(id: string): Promise<void> {
  return remove(ref(db, `${PATH}/rooms/${id}`));
}

export function saveFloatCheck(check: FloatCheck): Promise<void> {
  return set(ref(db, `${PATH}/floatChecks/${check.id}`), { ...check, ...staffReference(check.attendant) });
}

export function deleteFloatCheck(id: string): Promise<void> { return remove(ref(db, `${PATH}/floatChecks/${id}`)); }

export function saveCashOut(cashOut: CashOut): Promise<void> {
  return set(ref(db, `${PATH}/cashOuts/${cashOut.id}`), { ...cashOut, ...staffReference(cashOut.attendant) });
}

function sameRoomNumber(left: string | undefined, right: string | undefined): boolean {
  return (left ?? '').trim().toLocaleLowerCase('pt-BR') === (right ?? '').trim().toLocaleLowerCase('pt-BR');
}

async function assertRoomReadyForCheckIn(roomNumber: string): Promise<void> {
  const [roomsSnapshot, activeCleaningSnapshot] = await Promise.all([
    get(ref(db, 'erp_geral/quartos/rooms')),
    get(ref(db, 'erp_geral/limpeza/activeRooms')),
  ]);
  const rooms = Object.values((roomsSnapshot.val() ?? {}) as Record<string, HousekeepingRoom>);
  const activeRooms = (activeCleaningSnapshot.val() ?? {}) as Record<string, unknown>;
  const room = rooms.find((item) => sameRoomNumber(item.number, roomNumber));
  if (!room) return;
  if (room.maintenanceStatus === 'em_manutencao') {
    throw new Error(`O quarto ${room.number} está em manutenção e indisponível para hospedagem.`);
  }
  if (room.cleaningStatus !== 'limpo' || Boolean(activeRooms[room.id])) {
    throw new Error(`O quarto ${room.number} está ${room.cleaningStatus === 'em_limpeza' || activeRooms[room.id] ? 'em limpeza' : 'sujo (aguardando limpeza)'}. Conclua a limpeza antes de liberar para o próximo hóspede.`);
  }
}

export async function saveStay(stay: GuestStay): Promise<void> {
  const immediateCheckIn = !stay.awaitingArrival && stay.status === 'hospedado' && stay.checkInDate <= localDateKey();
  if (immediateCheckIn) {
    await assertRoomReadyForCheckIn(stay.roomNumber);
  }
  const normalizedStay: GuestStay = !stay.awaitingArrival && stay.status === 'hospedado'
    ? { ...stay, checkoutRequired: true }
    : stay;
  return set(ref(db, `${PATH}/stays/${normalizedStay.id}`), { ...await snapshotStayCardFees(normalizedStay), ...staffReference(normalizedStay.attendant) });
}

/** Confirma a chegada de um hóspede pré-cadastrado: o quarto passa a ficar ocupado. */
export async function confirmStayArrival(stayId: string): Promise<void> {
  const staySnapshot = await get(ref(db, `${PATH}/stays/${stayId}`));
  const stay = staySnapshot.val() as GuestStay | null;
  if (!stay || stay.status !== 'hospedado') {
    throw new Error('Esta hospedagem não está mais disponível para check-in.');
  }
  await assertRoomReadyForCheckIn(stay.roomNumber);
  await update(ref(db), {
    [`${PATH}/stays/${stayId}/awaitingArrival`]: null,
    [`${PATH}/stays/${stayId}/checkoutRequired`]: true,
  });
}

export function updateStayAndFinance(stay: GuestStay, expected?: GuestStay): Promise<void> {
  return withFinanceWriteLock(() => commitStayAndFinance(stay, expected));
}

function addDateDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export interface StayRenewalDraft extends Omit<StayRenewal, 'id' | 'startDate' | 'endDate' | 'createdAt'> {
  id?: string;
  startDate?: string;
  payNow?: { date: string; method: FinancePaymentMethod };
}

/** Extends an occupied stay and writes its charge and any immediate receipts to the same folio. */
export async function saveStayRenewal(stayId: string, draft: StayRenewalDraft, expected?: GuestStay): Promise<void> {
  const { role } = await pb.send<{ role: 'admin' | 'viewer' }>('/api/hotel/me', {});
  if (role !== 'admin' && role !== 'viewer') throw new Error('Entre novamente para renovar a hospedagem.');
  if (role === 'viewer' && draft.id) throw new Error('Somente a gerência pode editar uma renovação existente.');
  const save = async () => {
    const stayRef = ref(db, `${PATH}/stays/${stayId}`);
    const snapshot = await get(stayRef);
    const current = snapshot.val() as GuestStay | null;
    if (!current || current.status !== 'hospedado' || current.kind !== 'hospede' || current.awaitingArrival) {
      throw new Error('A renovação só pode ser feita para um hóspede já hospedado. Atualize o quarto e tente novamente.');
    }
    if (expected && staySnapshotSignature(current) !== staySnapshotSignature(expected)) {
      throw new Error('Esta hospedagem mudou enquanto você editava. Reabra a renovação e tente novamente.');
    }
    if (!Number.isInteger(draft.nights) || draft.nights < 1 || draft.nights > 60
      || !Number.isFinite(draft.dailyAmount) || draft.dailyAmount <= 0
      || !FOLIO_PAYMENT_METHODS.includes(draft.dailyMethod) || !FOLIO_PAYMENT_METHODS.includes(draft.breakfastMethod)
      || !draft.attendant.trim()
      || (draft.hasBreakfast && (!Number.isInteger(draft.breakfastDays) || draft.breakfastDays < 1 || draft.breakfastDays > draft.nights
        || !Number.isInteger(draft.breakfastCount) || draft.breakfastCount < 1 || draft.breakfastCount > (current.guestCount ?? 1)
        || !Number.isFinite(draft.breakfastAmount) || draft.breakfastAmount < 0))) {
      throw new Error('Confira a quantidade de diárias e os valores da renovação.');
    }
    if (draft.payNow && (!isFinanceDateKey(draft.payNow.date) || draft.payNow.date > financeDateKeyFromTimestamp(new Date().toISOString())
      || !FOLIO_PAYMENT_METHODS.includes(draft.payNow.method))) {
      throw new Error('Informe uma data de recebimento válida, que não seja futura.');
    }
    const renewals = { ...(current.renewals ?? {}) };
    const existing = draft.id ? renewals[draft.id] : undefined;
    if (draft.id && !existing) throw new Error('Esta renovação não existe mais. Atualize a conta da hospedagem.');
    const baseNights = stayBaseNights(current);
    const baseCheckOutDate = current.baseCheckOutDate ?? current.checkOutDate ?? addDateDays(current.checkInDate, baseNights);
    const today = operationalDateKey();
    const previousEnd = Object.values(renewals).filter((item) => item.id !== draft.id).map((item) => item.endDate).sort().at(-1) ?? baseCheckOutDate;
    const startDate = draft.startDate ?? (previousEnd < today ? today : previousEnd);
    if (!isFinanceDateKey(startDate)) throw new Error('Informe uma data válida para iniciar a renovação.');
    const id = draft.id ?? crypto.randomUUID();
    const createdAt = existing?.createdAt ?? new Date().toISOString();
    const renewal: StayRenewal = {
      id, startDate, endDate: addDateDays(startDate, draft.nights), nights: draft.nights,
      dailyAmount: Math.round(draft.dailyAmount * 100) / 100, dailyMethod: draft.dailyMethod,
      hasBreakfast: draft.hasBreakfast, breakfastDays: draft.hasBreakfast ? draft.breakfastDays : 0,
      breakfastCount: draft.hasBreakfast ? draft.breakfastCount : 0,
      breakfastAmount: draft.hasBreakfast ? Math.round(draft.breakfastAmount * 100) / 100 : 0,
      breakfastMethod: draft.breakfastMethod, attendant: draft.attendant, createdAt,
    };
    renewals[id] = renewal;
    const allRenewals = Object.values(renewals);
    const renewedNights = allRenewals.reduce((sum, item) => sum + item.nights, 0);
    if (baseNights + renewedNights > 365) throw new Error('A hospedagem não pode ultrapassar 365 diárias.');
    const renewalEnd = allRenewals.map((item) => item.endDate).sort().at(-1) ?? baseCheckOutDate;
    const checkOutDate = renewalEnd > baseCheckOutDate ? renewalEnd : baseCheckOutDate;
    const baseBreakfastDays = current.baseBreakfastDays ?? (current.hasBreakfast ? Math.max(0, (current.breakfastDays ?? baseNights) - Object.values(current.renewals ?? {}).reduce((sum, item) => sum + (item.hasBreakfast ? item.breakfastDays : 0), 0)) : 0);
    const renewedBreakfastDays = allRenewals.reduce((sum, item) => sum + (item.hasBreakfast ? item.breakfastDays : 0), 0);
    const next: GuestStay = { ...current, renewals, baseNights, baseCheckOutDate,
      baseBreakfastDays, nights: baseNights + renewedNights, checkOutDate,
      breakfastDays: baseBreakfastDays + renewedBreakfastDays };

    const available = await checkStayRenewalAvailability({ roomNumber: current.roomNumber, from: startDate, to: renewal.endDate, sourceId: current.id });
    if (!available) throw new Error(`O quarto ${current.roomNumber} já tem outra hospedagem ou reserva nesse período.`);

    if (draft.payNow && !existing) {
      const receipts = { ...(current.receipts ?? {}) };
      const now = new Date().toISOString();
      const receivedAt = draft.payNow.date === operationalDateKey() ? now : new Date(`${draft.payNow.date}T12:00:00-03:00`).toISOString();
      const addReceipt = (suffix: string, amount: number, category: string, label: string) => {
        if (amount <= 0) return;
        const receiptId = `recepcao-${current.id}-renovacao-${id}-${suffix}`;
        receipts[receiptId] = { id: receiptId, billingLineId: receiptId, date: draft.payNow!.date, receivedAt, createdAt: now,
          attendant: draft.attendant, amount: Math.round(amount * 100) / 100, method: draft.payNow!.method, label, category };
      };
      addReceipt('diaria', renewal.dailyAmount, 'Diária', `Renovação de diária × ${renewal.nights}`);
      if (renewal.hasBreakfast) addReceipt('cafe', renewal.breakfastAmount, 'Café', `Café da renovação · ${renewal.breakfastCount} por dia × ${renewal.breakfastDays} dia(s)`);
      next.receipts = receipts;
      next.receiptsInitialized = true;
      next.lastReceiptAt = receivedAt;
    }
    if (role === 'admin') {
      await commitStayAndFinance(next, current);
    } else {
      const prepared = await snapshotStayCardFees({ ...next, ...staffReference(next.attendant) });
      const result = await runTransaction<GuestStay>(stayRef, (value) =>
        value && staySnapshotSignature(value) === staySnapshotSignature(current) ? prepared : undefined, { applyLocally: false });
      if (!result.committed) throw new Error('Esta hospedagem mudou enquanto você renovava. Atualize a conta e tente novamente.');
    }
  };
  return role === 'admin' ? withFinanceWriteLock(save) : save();
}

function staySnapshotSignature(stay: GuestStay): string {
  // A leitura da lista e a leitura individual podem devolver as chaves em ordens diferentes.
  return JSON.stringify(stay, (_key, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const fields = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(fields).sort().map((key) => [key, fields[key]]));
  });
}

async function commitStayAndFinance(stay: GuestStay, expected?: GuestStay): Promise<void> {
  const stayRef = ref(db, `${PATH}/stays/${stay.id}`);
  const snapshot = await get(stayRef);
  if (!snapshot.exists()) throw new Error('Esta hospedagem já foi excluída. Atualize a lista antes de editar.');

  const previous = snapshot.val() as GuestStay;
  if (expected && staySnapshotSignature(previous) !== staySnapshotSignature(expected)) {
    throw new Error('Esta hospedagem mudou enquanto você editava. Reabra o lançamento e tente novamente.');
  }
  const previousReceipts = existingStayReceipts(previous);
  const voidedPayments = { ...previous.voidedPayments, ...stay.voidedPayments };
  if (stay.courtesy && !previous.courtesy) {
    for (const receipt of Object.values(previousReceipts)) {
      if (receipt.category === 'Diária' || receipt.category === 'Café') voidedPayments[receipt.id] = true;
    }
  }
  const updatedStay = await snapshotStayCardFees(withSyncedReceiptMethods(previous, { ...stay, ...staffReference(stay.attendant),
    ...(Object.keys(voidedPayments).length ? { voidedPayments } : {}) }));
  const methodChangedIds = new Set(Object.values(updatedStay.receipts ?? {}).filter((receipt) => previousReceipts[receipt.id]?.method !== receipt.method).map((receipt) => receipt.id));
  const courtesyIds = new Set([...stayBillingLines(updatedStay), ...Object.values(updatedStay.receipts ?? {})].filter((line) => line.method === 'courtesy').map((line) => line.id));
  const courtesyTaxIds = (record: GuestStay) => stayBillingLines(record).filter((line) => line.category === 'Taxas' && line.method === 'courtesy').map((line) => line.id);
  const taxCourtesyChanged = JSON.stringify(courtesyTaxIds(previous)) !== JSON.stringify(courtesyTaxIds(updatedStay));
  const previousIds = stayFinanceEntryIds({ ...previous, voidedPayments: undefined });
  const nextEntries = stayFinanceEntries(updatedStay);
  const allIncomeIds = new Set([...previousIds, ...stayFinanceEntryIds({ ...updatedStay, voidedPayments: undefined })]);
  const incomeIds = [...allIncomeIds];
  const suppressedSnapshot = await get(ref(db, 'erp_geral/financeiro/suppressed'));
  const [savedIncomeSnapshots, savedFeeSnapshot, chargesSnapshot, roomsSnapshot] = await Promise.all([
    Promise.all(incomeIds.map((id) => get(ref(db, `erp_geral/financeiro/incomes/${id}`)))),
    get(ref(db, `erp_geral/financeiro/expenses/recepcao-${stay.id}-oyo-fee`)),
    get(ref(db, `${PATH}/roomCharges`)),
    get(ref(db, 'erp_geral/quartos/rooms')),
  ]);
  const savedIncomes: Record<string, FinanceIncome | null> = {};
  incomeIds.forEach((id, index) => { savedIncomes[id] = savedIncomeSnapshots[index].val() as FinanceIncome | null; });
  const suppressed = (suppressedSnapshot.val() ?? {}) as Record<string, boolean>;
  const timestamp = new Date().toISOString();
  const updates: Record<string, unknown> = { [`${PATH}/stays/${stay.id}`]: updatedStay };
  const removedIncomes: Record<string, FinanceIncome> = {};
  const editedIncomesBefore: Record<string, FinanceIncome> = {};
  const editedIncomesAfter: Record<string, FinanceIncome> = {};

  allIncomeIds.forEach((id) => {
    const entry = nextEntries[id];
    if (entry) {
      if (suppressed[id] || voidedPayments[id]) return;
      const saved = savedIncomes[id];
      const nextIncome = saved?.operationalOverride && !methodChangedIds.has(id)
        ? { ...reservationIncomeContext(saved, previous, updatedStay), updatedAt: timestamp }
        : { ...entry, createdAt: saved?.createdAt ?? entry.createdAt, updatedAt: timestamp };
      updates[`erp_geral/financeiro/incomes/${id}`] = nextIncome;
      if (JSON.stringify(saved ?? undefined) !== JSON.stringify(nextIncome)) {
        if (saved) editedIncomesBefore[id] = saved;
        editedIncomesAfter[id] = nextIncome;
      }
    } else if (savedIncomes[id]) {
      updates[`erp_geral/financeiro/incomes/${id}`] = null;
      if (courtesyIds.has(id)) {
        removedIncomes[id] = savedIncomes[id]!;
        updates[`erp_geral/financeiro/expenses/card-fee-${id}`] = null;
        updates[`erp_geral/financeiro/expenses/oyo-fee-${id}`] = null;
      }
    }
  });

  const feeId = `recepcao-${stay.id}-oyo-fee`;
  const fee = stayOyoFeeExpense(updatedStay);
  const feeHasManagerOverride = Boolean(fee && (savedFeeSnapshot.val() as { operationalOverride?: boolean } | null)?.operationalOverride);
  if ((!feeHasManagerOverride || taxCourtesyChanged) && !suppressed[feeId]) {
    updates[`erp_geral/financeiro/expenses/${feeId}`] = fee ? { ...fee, updatedAt: timestamp } : null;
  }
  const audit = buildAuditEvents(crypto.randomUUID(), timestamp, [
    { entity: 'finance-income', before: removedIncomes, after: {} },
    { entity: 'finance-income', before: editedIncomesBefore, after: editedIncomesAfter },
    { entity: 'stay-renewal', before: previous.renewals ?? {}, after: updatedStay.renewals ?? {} },
  ]);
  for (const [id, event] of Object.entries(audit)) updates[`erp_geral/financeiro/auditLog/${id}`] = event;
  const linkedCharges = (Object.values(chargesSnapshot.val() ?? {}) as RoomCharge[]).filter((charge) => charge.sourceType === 'stay' && charge.sourceId === stay.id);
  for (const charge of linkedCharges) {
    const nextCharge = { ...charge, roomNumber: updatedStay.roomNumber,
      guestName: charge.guestName === previous.guestName ? updatedStay.guestName || charge.guestName : charge.guestName };
    updates[`${PATH}/roomCharges/${charge.id}`] = nextCharge;
    for (const entry of Object.values(roomChargeFinanceEntries(nextCharge))) {
      if (suppressed[entry.id]) continue;
      const savedSnapshot = await get(ref(db, `erp_geral/financeiro/incomes/${entry.id}`));
      const saved = savedSnapshot.val() as FinanceIncome | null;
      updates[`erp_geral/financeiro/incomes/${entry.id}`] = saved?.operationalOverride
        ? { ...reservationIncomeContext(saved, previous, updatedStay), updatedAt: timestamp }
        : { ...entry, updatedAt: timestamp };
    }
  }
  if (previous.status === 'hospedado' && !sameRoomNumber(previous.roomNumber, updatedStay.roomNumber)) {
    const roomsList = Object.values(roomsSnapshot.val() ?? {}) as HousekeepingRoom[];
    const destinationRoom = roomsList.find((room) => sameRoomNumber(room.number, updatedStay.roomNumber));
    if (!updatedStay.awaitingArrival && destinationRoom && (destinationRoom.maintenanceStatus === 'em_manutencao' || destinationRoom.cleaningStatus !== 'limpo')) {
      throw new Error(`O quarto ${destinationRoom.number} precisa estar limpo e liberado para transferir a hospedagem.`);
    }
    const previousRoom = roomsList.find((room) => sameRoomNumber(room.number, previous.roomNumber));
    if (previousRoom) {
      updates[`erp_geral/quartos/rooms/${previousRoom.id}/cleaningStatus`] = 'sujo';
      Object.assign(updates, await roomCleaningTaskUpdates(previousRoom, 'sujo', 'Gerência'));
    }
  }
  await update(ref(db), updates, { ...snapshot.versions, ...suppressedSnapshot.versions });
}

export async function saveRoomCharge(charge: RoomCharge): Promise<void> {
  charge = { ...charge, ...staffReference(charge.attendant) };
  const paymentLines = Object.values(charge.payments ?? {});
  const paidAmount = Math.round(paymentLines.reduce((total, payment) => total + payment.amount, 0) * 100) / 100;
  const isAvulso = charge.sourceType === 'avulso' && charge.kind === 'cafe_avulso';
  if (isAvulso) {
    const qty = charge.quantity ?? 1;
    const days = charge.days ?? 1;
    const validFrom = charge.validFrom ?? charge.date;
    const validThrough = charge.validThrough ?? validFrom;
    if (!charge.id || !charge.guestName.trim() || !charge.attendant.trim()
      || !Number.isFinite(charge.amount) || charge.amount <= 0 || paymentLines.length === 0
      || paymentLines.some((payment) => !Number.isFinite(payment.amount) || payment.amount <= 0)
      || paidAmount !== Math.round(charge.amount * 100) / 100
      || !Number.isInteger(qty) || qty < 1 || !Number.isInteger(days) || days < 1
      || !isFinanceDateKey(charge.date) || !isFinanceDateKey(validFrom) || !isFinanceDateKey(validThrough)
      || validFrom > validThrough) {
      throw new Error('Informe o cliente, a quantidade, a data, o valor e a forma completa de pagamento do café avulso.');
    }
    const normalized: RoomCharge = {
      ...charge,
      roomNumber: '',
      sourceId: 'avulso',
      guestName: charge.guestName.trim(),
      quantity: qty,
      days,
      validFrom,
      validThrough,
      ...(charge.note?.trim() ? { note: charge.note.trim() } : {}),
    };
    if (!normalized.note) delete normalized.note;
    const chargeRef = ref(db, `${PATH}/roomCharges/${normalized.id}`);
    if ((await get(chargeRef)).exists()) return;
    await withStockProductLocks([`charge-${normalized.id}`], async () => {
      if (!(await get(chargeRef)).exists()) await set(chargeRef, normalized);
    });
    return;
  }
  if (!charge.id || !charge.roomNumber.trim() || !charge.sourceId.trim() || !charge.guestName.trim()
    || !Number.isFinite(charge.amount) || charge.amount <= 0 || paymentLines.length === 0
    || paymentLines.some((payment) => !Number.isFinite(payment.amount) || payment.amount <= 0)
    || paidAmount !== Math.round(charge.amount * 100) / 100
    || !Number.isInteger(charge.days) || (charge.days ?? 0) < 1
    || (charge.kind === 'bebida' && (!charge.productId || !Number.isInteger(charge.quantity) || (charge.quantity ?? 0) < 1))) {
    throw new Error('Informe o hóspede, o valor e a forma completa de pagamento.');
  }
  const chargeRef = ref(db, `${PATH}/roomCharges/${charge.id}`);
  if ((await get(chargeRef)).exists()) return;
  if (charge.sourceType !== 'stay' && charge.sourceType !== 'reservation') throw new Error('Selecione uma hospedagem válida antes de registrar o adicional.');
  const sourcePath = charge.sourceType === 'stay' ? `${PATH}/stays/${charge.sourceId}` : `erp_geral/quartos/reservationIndex/${charge.sourceId}`;
  const source = (await get(ref(db, sourcePath))).val() as { roomNumber?: string; guestName?: string; status?: string } | null;
  if (!source || source.status !== 'hospedado' || source.roomNumber !== charge.roomNumber) throw new Error('Esta hospedagem foi alterada ou encerrada. Atualize o quarto antes de cobrar o adicional.');
  if (charge.kind !== 'bebida') {
    await withStockProductLocks([`charge-${charge.id}`], async () => {
      if (!(await get(chargeRef)).exists()) await set(chargeRef, charge);
    });
    return;
  }

  await withStockProductLocks([charge.productId!, `charge-${charge.id}`], async () => {
    if ((await get(chargeRef)).exists()) return;
    let availableAtFailure = 0;
    const stockResult = await withTransactionData('erp_geral/frigobar/operations/stock', (stockRef) => runTransaction(stockRef, (value) => {
      const stock = { ...(value as Record<string, unknown> | null ?? {}) };
      const available = Number(stock[charge.productId!] ?? 0);
      availableAtFailure = available;
      if (available < charge.quantity!) return;
      stock[charge.productId!] = available - charge.quantity!;
      return stock;
    }, { applyLocally: false }));
    if (!stockResult.committed) {
      if (availableAtFailure < (charge.quantity ?? 0)) throw new Error(`Saldo insuficiente da bebida. Disponível: ${availableAtFailure}.`);
      throw new Error('Não foi possível reservar o saldo da bebida. Atualize a tela e tente novamente.');
    }
    try {
      await set(chargeRef, charge);
    } catch (cause) {
      const savedCharge = await get(chargeRef);
      if (!savedCharge.exists()) {
        await withTransactionData('erp_geral/frigobar/operations/stock', (stockRef) => runTransaction(stockRef, (value) => {
          const stock = { ...(value as Record<string, unknown> | null ?? {}) };
          stock[charge.productId!] = Number(stock[charge.productId!] ?? 0) + (charge.quantity ?? 0);
          return stock;
        }, { applyLocally: false }));
      } else {
        return;
      }
      throw cause;
    }
  });
}

export async function convertRotativoToDaily(rotativo: GuestStay, dailyStay: GuestStay): Promise<void> {
  if (stayAmountDue(rotativo) > 0) throw new Error('Receba o saldo pendente do rotativo antes de convertê-lo em diária.');
  if (rotativo.kind !== 'periodo' || rotativo.status !== 'hospedado'
    || dailyStay.kind !== 'hospede' || dailyStay.status !== 'hospedado'
    || rotativo.roomNumber !== dailyStay.roomNumber || rotativo.id === dailyStay.id) {
    throw new Error('Não foi possível converter este rotativo em diária. Atualize os quartos e tente novamente.');
  }
  await update(ref(db), {
    [`${PATH}/stays/${rotativo.id}/status`]: 'encerrado',
    [`${PATH}/stays/${dailyStay.id}`]: { ...await snapshotStayCardFees(initializeStayReceipts({ ...dailyStay, checkoutRequired: true }, localDateKey(), true)), ...staffReference(dailyStay.attendant), convertedFromStayId: rotativo.id },
  });
}

export async function deleteStay(stay: GuestStay): Promise<void> {
  const [staySnapshot, chargeSnapshot] = await Promise.all([get(ref(db, `${PATH}/stays`)), get(ref(db, `${PATH}/roomCharges`))]);
  const stays = Object.values(staySnapshot.val() ?? {}) as GuestStay[];
  if (!stays.some((item) => item.id === stay.id)) throw new Error('Esta hospedagem não existe mais. Atualize a tela antes de excluir.');
  const ids = new Set([stay.id]);
  let previousSize = 0;
  while (previousSize !== ids.size) {
    previousSize = ids.size;
    stays.filter((item) => item.convertedFromStayId && ids.has(item.convertedFromStayId)).forEach((item) => ids.add(item.id));
  }
  const charges = (Object.values(chargeSnapshot.val() ?? {}) as RoomCharge[]).filter((item) => item.sourceType === 'stay' && ids.has(item.sourceId));
  const updates: Record<string, unknown> = {};
  stays.filter((item) => ids.has(item.id)).forEach((item) => {
    updates[`${PATH}/stays/${item.id}`] = null;
    removeFinanceEntries(updates, stayFinanceEntryIds({ ...item, voidedPayments: undefined }));
    removeFinanceEntries(updates, [`recepcao-${item.id}-oyo-fee`], 'expenses');
  });
  const stock: Record<string, number> = {};
  charges.forEach((charge) => {
    removeChargeUpdates(updates, charge);
    if (charge.kind === 'bebida' && charge.productId) stock[charge.productId] = (stock[charge.productId] ?? 0) + (charge.quantity ?? 0);
  });
  Object.entries(stock).forEach(([id, quantity]) => { updates[`erp_geral/frigobar/operations/stock/${id}`] = increment(quantity); });
  await commitDeletion([...ids].map((id) => `stay-${id}`).concat(charges.map((item) => `charge-${item.id}`)), updates);
}

export async function deleteCashOut(id: string): Promise<void> {
  const updates: Record<string, unknown> = { [`${PATH}/cashOuts/${id}`]: null };
  removeFinanceEntries(updates, [`caixa-${id}`], 'expenses');
  await commitDeletion([`cash-out-${id}`], updates);
}

export async function deleteRoomCharge(charge: RoomCharge): Promise<void> {
  const snapshot = await get(ref(db, `${PATH}/roomCharges/${charge.id}`));
  if (!snapshot.exists()) return;
  const current = snapshot.val() as RoomCharge;
  const updates: Record<string, unknown> = {};
  removeChargeUpdates(updates, current);
  if (current.kind === 'bebida' && current.productId) updates[`erp_geral/frigobar/operations/stock/${current.productId}`] = increment(current.quantity ?? 0);
  await commitDeletion([`charge-${current.id}`], updates);
}


export async function saveStayReceipt(stayId: string, input: { id: string; amount: number; method: FinancePaymentMethod; date: string; attendant: string }): Promise<void> {
  const now = new Date().toISOString();
  await withTransactionData(`${PATH}/stays/${stayId}`, async (stayRef) => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const stay = (await get(stayRef)).val() as GuestStay | null;
      if (!stay) throw new Error('Hospedagem não encontrada.');
      const next = addStayReceipt(stay, input, now);
      if (next === stay) return;
      const prepared = await snapshotStayCardFees(next);
      const result = await runTransaction<GuestStay>(stayRef, (current) =>
        JSON.stringify(current) === JSON.stringify(stay) ? prepared : undefined, { applyLocally: false });
      if (result.committed) return;
    }
    throw new Error('A conta da hospedagem mudou. Confira o saldo e tente registrar o recebimento novamente.');
  });
}

export async function transferOperationalCashRecords(date: string, fromAttendant: string, toAttendant: string): Promise<{ stays: number; receipts: number; roomCharges: number; cashOuts: number; floatChecks: number; sales: number; reservationCollections: number }> {
  if (!isFinanceDateKey(date) || !fromAttendant.trim() || !toAttendant.trim() || fromAttendant === toAttendant) {
    throw new Error('Informe uma data e plantonistas válidos e diferentes.');
  }
  const [staysSnapshot, chargesSnapshot, cashOutsSnapshot, floatChecksSnapshot, salesSnapshot, collectionsSnapshot] = await Promise.all([
    get(ref(db, `${PATH}/stays`)),
    get(ref(db, `${PATH}/roomCharges`)),
    get(ref(db, `${PATH}/cashOuts`)),
    get(ref(db, `${PATH}/floatChecks`)),
    get(ref(db, 'erp_geral/frigobar/operations/sales')),
    get(ref(db, 'erp_geral/reservationCollections')),
  ]);
  const updates: Record<string, unknown> = {};
  const counts = { stays: 0, receipts: 0, roomCharges: 0, cashOuts: 0, floatChecks: 0, sales: 0, reservationCollections: 0 };
  const shiftMatches = (timestamp: unknown) => typeof timestamp === 'string' && cashShiftDate(timestamp) === date;
  const staffPatch = (attendant: string) => ({ attendant, ...staffReference(attendant) });

  Object.entries(staysSnapshot.val() ?? {}).forEach(([id, value]) => {
    const stay = value as GuestStay;
    let next = stay;
    let changed = false;
    if (stay.receiptsInitialized || stay.receipts) {
      const receipts = { ...(stay.receipts ?? {}) };
      Object.entries(receipts).forEach(([receiptId, receipt]) => {
        if (receipt.attendant === fromAttendant && shiftMatches(receipt.receivedAt)) {
          receipts[receiptId] = { ...receipt, attendant: toAttendant };
          counts.receipts += 1;
          changed = true;
        }
      });
      if (changed) next = { ...stay, receipts };
    } else if (stay.attendant === fromAttendant && shiftMatches(stay.createdAt)) {
      next = { ...stay, ...staffPatch(toAttendant) };
      counts.stays += 1;
      changed = true;
    }
    if (changed) updates[`${PATH}/stays/${id}`] = next;
  });
  Object.entries(chargesSnapshot.val() ?? {}).forEach(([id, value]) => {
    const charge = value as RoomCharge;
    if (charge.attendant === fromAttendant && shiftMatches(charge.createdAt)) {
      updates[`${PATH}/roomCharges/${id}`] = { ...charge, ...staffPatch(toAttendant) };
      counts.roomCharges += 1;
    }
  });
  Object.entries(cashOutsSnapshot.val() ?? {}).forEach(([id, value]) => {
    const cashOut = value as CashOut;
    if (cashOut.attendant === fromAttendant && shiftMatches(cashOut.createdAt)) {
      updates[`${PATH}/cashOuts/${id}`] = { ...cashOut, ...staffPatch(toAttendant) };
      counts.cashOuts += 1;
    }
  });
  Object.entries(floatChecksSnapshot.val() ?? {}).forEach(([id, value]) => {
    const check = value as FloatCheck;
    if (check.attendant === fromAttendant && shiftMatches(check.createdAt)) {
      updates[`${PATH}/floatChecks/${id}`] = { ...check, ...staffPatch(toAttendant) };
      counts.floatChecks += 1;
    }
  });
  Object.entries(salesSnapshot.val() ?? {}).forEach(([id, value]) => {
    const sale = value as Record<string, unknown>;
    const timestamp = typeof sale.settledAt === 'string' ? sale.settledAt : sale.createdAt;
    if (shiftMatches(timestamp) && (sale.actor === fromAttendant || sale.settledBy === fromAttendant)) {
      updates[`erp_geral/frigobar/operations/sales/${id}`] = {
        ...sale,
        ...(sale.actor === fromAttendant ? { actor: toAttendant } : {}),
        ...(sale.settledBy === fromAttendant ? { settledBy: toAttendant } : {}),
        ...staffPatch(toAttendant),
      };
      counts.sales += 1;
    }
  });
  Object.entries(collectionsSnapshot.val() ?? {}).forEach(([id, value]) => {
    const collection = value as Record<string, unknown>;
    if (collection.actor === fromAttendant && shiftMatches(collection.createdAt)) {
      updates[`erp_geral/reservationCollections/${id}`] = { ...collection, actor: toAttendant, ...staffPatch(toAttendant) };
      counts.reservationCollections += 1;
    }
  });
  if (Object.keys(updates).length) await update(ref(db), updates);
  return counts;
}
