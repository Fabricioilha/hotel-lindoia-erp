import { cashShiftDate } from '../../services/cashShiftDate';
import { subscribeCashDay, subscribeCashSales } from '../../services/cashHistory';
import { useStaff } from '../../services/staffStore';
import { findStaff, staffMembers } from '../../types/staff';
import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type { UserRole } from '../../types';
import { PAYMENT_METHOD_LABELS, incomePaymentWallet, type FinancePaymentMethod } from '../../types/finance';
import { updateCashOut, updateFrigobarSaleMethod, updateRoomChargePayment, updateRoomChargePayments, updateStayReceipts } from '../../services/cashEdits';
import { existingStayReceipts } from '../../services/stayReceipts';
import type { MinibarPaymentMethod } from '../../types/inventory';
import { CASH_OUT_REASONS, FLOAT_AMOUNT, isStandaloneBreakfast, roomChargePayments, stayPayments, stayTotals, type CashOut, type ReceptionData } from '../../types/reception';
import type { FrigobarData } from '../../types/frigobar';
import { deleteFrigobarSale, emptyFrigobar } from '../../services/frigobarStore';
import { deleteCashOut, deleteStay, deleteRoomCharge, deleteFloatCheck, emptyReception, localDateKey, saveCashOut, transferOperationalCashRecords } from '../../services/receptionStore';
import { emptySchedule, subscribeSchedule, type ScheduleStoreData } from '../../services/scheduleStore';
import { BackToPanel } from '../../components/ui/BackToPanel';
import { useAttendant, useDuty } from '../../services/useAttendant';
import { nextScheduledDuty } from '../../services/dutyRoster';
import { deleteShiftHandoff, saveShiftHandoff, subscribeShiftHandoffs } from '../../services/shiftHandoffStore';
import type { ShiftHandoff } from '../../types/reception';
import './caixa.css';

const money = (value: number) => value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
const dateLabel = (key: string) => new Date(`${key}T12:00:00`).toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' });
const FRIGOBAR_METHODS: Record<MinibarPaymentMethod, FinancePaymentMethod> = { dinheiro: 'cash', pix: 'pix', cartao_debito: 'debit', cartao_credito: 'credit' };
const parseMoney = (value: string) => {
  const trimmed = value.trim();
  return Number(trimmed.includes(',') ? trimmed.replace(/\./g, '').replace(',', '.') : trimmed);
};

interface EditLine { id: string; label: string; method: FinancePaymentMethod; amount: number; date: string }
interface EditTarget {
  title: string;
  lines: EditLine[];
  editAmount: boolean;
  editDate: boolean;
  methods: FinancePaymentMethod[];
  save: (lines: EditLine[]) => Promise<void>;
}
interface Entry { time: string; kind: 'stay' | 'sale' | 'room-charge'; remove?: () => void; edit?: EditTarget; title: string; detail: string; total: number; payments: { method: FinancePaymentMethod; amount: number }[] }
interface CashOutRow { id: string; time: string; reason: string; note: string; amount: number; remove?: () => void; edit?: () => void }
interface Day { date: string; entries: Entry[]; cashOuts: CashOutRow[] }
const ALL_METHODS = (Object.keys(PAYMENT_METHOD_LABELS) as FinancePaymentMethod[]).filter((method) => incomePaymentWallet(method));
const SALE_METHODS: FinancePaymentMethod[] = ['cash', 'pix', 'debit', 'credit'];

export function ConferirCaixa({ userRole }: { userRole: UserRole }) {
  const { data: staff } = useStaff();
  const isAdmin = userRole === 'admin';
  const [data, setData] = useState<ReceptionData>(emptyReception());
  const [frigobar, setFrigobar] = useState<FrigobarData>(emptyFrigobar());
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const sessionAttendant = useAttendant();
  const dutyState = useDuty();
  const [selectedDate, setSelectedDate] = useState('');
  const [clock, setClock] = useState(() => new Date());
  useEffect(() => { const timer = window.setInterval(() => setClock(new Date()), 30_000); return () => window.clearInterval(timer); }, []);
  const queryDate = selectedDate || cashShiftDate(clock);
  const [loadedDate, setLoadedDate] = useState('');
  const [salesLoadedDate, setSalesLoadedDate] = useState('');
  const cashLoaded = loadedDate === queryDate && salesLoadedDate === queryDate;
  const [chosen, setChosen] = useState('');
  const [handoffs, setHandoffs] = useState<Record<string, ShiftHandoff>>({});
  const [endingTurn, setEndingTurn] = useState(false);
  const [cashLeft, setCashLeft] = useState(String(FLOAT_AMOUNT));
  const [handoffJustification, setHandoffJustification] = useState('');
  const [savingHandoff, setSavingHandoff] = useState(false);
  const [transferFrom, setTransferFrom] = useState('Tatiana');
  const [transferTo, setTransferTo] = useState('Luana');
  const [transferring, setTransferring] = useState(false);
  const [correctionAmount, setCorrectionAmount] = useState('');
  const [correctionReason, setCorrectionReason] = useState('');
  const [correctionNote, setCorrectionNote] = useState('');
  const [savingCorrection, setSavingCorrection] = useState(false);
  const [editing, setEditing] = useState<EditTarget | null>(null);
  const [editLines, setEditLines] = useState<EditLine[]>([]);
  const [cashOutEdit, setCashOutEdit] = useState<{ id: string; amount: string; reason: string; note: string } | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  function openEdit(target: EditTarget) {
    setError('');
    setNotice('');
    setEditLines(target.lines.map((line) => ({ ...line })));
    setEditing(target);
  }

  async function runEdit(action: () => Promise<void>, close: () => void) {
    setSavingEdit(true);
    setError('');
    setNotice('');
    try {
      await action();
      close();
      setNotice('Lançamento corrigido. O Fluxo de caixa já reflete a alteração.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível salvar a correção.');
    } finally {
      setSavingEdit(false);
    }
  }

  function submitEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (editing) void runEdit(() => editing.save(editLines), () => setEditing(null));
  }

  function submitCashOutEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!cashOutEdit) return;
    const amount = parseMoney(cashOutEdit.amount);
    void runEdit(() => updateCashOut(cashOutEdit.id, { amount, reason: cashOutEdit.reason, note: cashOutEdit.note }), () => setCashOutEdit(null));
  }
  function removeRecord(message: string, action: () => Promise<void>) {
    if (!window.confirm(message)) return;
    setError('');
    void action().catch((cause: unknown) => setError(cause instanceof Error ? cause.message : 'Não foi possível excluir o registro.'));
  }

  async function transferRecords() {
    if (!window.confirm(`Transferir todos os registros do plantão de ${dateLabel(queryDate)} de ${transferFrom} para ${transferTo}?`)) return;
    setTransferring(true);
    setError('');
    setNotice('');
    try {
      const counts = await transferOperationalCashRecords(queryDate, transferFrom, transferTo);
      setNotice(`Transferência concluída: ${counts.receipts} recebimentos, ${counts.roomCharges} adicionais, ${counts.cashOuts} saídas, ${counts.floatChecks} conferências, ${counts.sales} vendas e ${counts.reservationCollections} reservas.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível transferir os lançamentos.');
    } finally {
      setTransferring(false);
    }
  }

  async function saveCorrection() {
      const amount = parseMoney(correctionAmount);
      if (!Number.isFinite(amount) || amount <= 0) {
        setError('Informe um valor positivo para a saída.');
        return;
      }
      if (!correctionReason) {
        setError('Escolha o motivo da saída.');
        return;
      }
      const cashOut: CashOut = {
        id: crypto.randomUUID(),
        amount: Math.round(amount * 100) / 100,
        reason: correctionReason,
        note: correctionNote.trim(),
        attendant,
        date: queryDate,
        createdAt: new Date().toISOString(),
      };
      if (!window.confirm(`Lançar saída de ${money(cashOut.amount)} no caixa de ${attendant} em ${dateLabel(queryDate)}?`)) return;
      setSavingCorrection(true);
      setError('');
      setNotice('');
      try {
        await saveCashOut(cashOut);
        setCorrectionAmount('');
        setCorrectionReason('');
        setCorrectionNote('');
        setNotice(`Saída de ${money(cashOut.amount)} lançada no caixa de ${attendant} em ${dateLabel(queryDate)}.`);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : 'Não foi possível registrar a saída.');
      } finally {
        setSavingCorrection(false);
    }
  }

  useEffect(() => subscribeCashDay(queryDate, (next) => { setData(next); setLoadedDate(queryDate); }, (cause) => setError(cause.message)), [queryDate]);
  const [schedule, setSchedule] = useState<ScheduleStoreData>(emptySchedule());
  useEffect(() => subscribeSchedule(setSchedule, () => undefined), []);
  useEffect(() => subscribeCashSales(queryDate, (sales) => { setFrigobar({ ...emptyFrigobar(), sales }); setSalesLoadedDate(queryDate); }, (cause) => setError(cause.message)), [queryDate]);
  useEffect(() => subscribeShiftHandoffs(setHandoffs, (cause) => setError(cause.message)), []);

  const receptionNames = staffMembers(staff, 'reception').map((member) => member.name);
  const names = [...new Set([...receptionNames, ...Object.values(data.stays).map((item) => findStaff(staff, item.attendant, item.employeeId)?.name ?? item.attendant), ...Object.values(data.cashOuts).map((item) => findStaff(staff, item.attendant, item.employeeId)?.name ?? item.attendant), ...Object.values(data.roomCharges).map((item) => findStaff(staff, item.attendant, item.employeeId)?.name ?? item.attendant), ...Object.values(frigobar.sales).map((item) => findStaff(staff, item.settledBy ?? item.actor)?.name ?? item.settledBy ?? item.actor)])].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  const attendant = isAdmin ? chosen || names[0] : sessionAttendant;
  const nextDuty = !isAdmin && dutyState.duty ? nextScheduledDuty(schedule.days, receptionNames, new Date(), attendant) : null;

  if (!attendant) {
    return <div className="cx-page"><div className="cx-panel"><h1>Conferir caixa</h1><p>Não há plantonista na escala neste horário. O plantonista é definido automaticamente pela escala; avise a gerência para ajustá-la.</p><Link className="cx-primary" to="/">Voltar ao Painel principal</Link></div></div>;
  }

  const days = new Map<string, Day>();
  const dayOf = (date: string) => {
    if (!days.has(date)) days.set(date, { date, entries: [], cashOuts: [] });
    return days.get(date) as Day;
  };
  dayOf(queryDate);
  // Plantões noturnos atravessam a meia-noite: o movimento conta no dia em que o turno começou.
  const shiftDay = cashShiftDate;

  const stayEdit = (stay: (typeof data.stays)[string], receipts: ReturnType<typeof existingStayReceipts>[string][]): EditTarget => ({
    title: `Corrigir recebimento · Quarto ${stay.roomNumber}`,
    lines: receipts.map((receipt) => ({ id: receipt.id, label: receipt.label, method: receipt.method, amount: receipt.amount, date: receipt.date })),
    editAmount: true,
    editDate: true,
    methods: ALL_METHODS,
    save: (lines) => updateStayReceipts(stay.id, Object.fromEntries(lines.map((line) => [line.id, { method: line.method, amount: line.amount, date: line.date }]))),
  });

  Object.values(data.stays).forEach((stay) => {
    if (stay.receiptsInitialized || stay.receipts) {
      Object.values(stay.receipts ?? {}).filter((receipt) => receipt.method !== 'courtesy' && !stay.voidedPayments?.[receipt.id] && (findStaff(staff, receipt.attendant)?.name ?? receipt.attendant) === attendant).forEach((receipt) => {
        dayOf(shiftDay(receipt.receivedAt)).entries.push({ time: receipt.receivedAt, kind: 'stay', edit: isAdmin ? stayEdit(stay, [receipt]) : undefined, title: 'Recebimento · Quarto ' + stay.roomNumber, detail: stay.guestName + ' · ' + receipt.label, total: receipt.amount, payments: [{ method: receipt.method, amount: receipt.amount }] });
      });
      return;
    }
    if ((findStaff(staff, stay.attendant, stay.employeeId)?.name ?? stay.attendant) !== attendant) return;
    dayOf(shiftDay(stay.createdAt)).entries.push({
      time: stay.createdAt,
      kind: 'stay',
      edit: isAdmin ? stayEdit(stay, Object.values(existingStayReceipts(stay))) : undefined,
      remove: isAdmin ? () => removeRecord(`Excluir o lançamento do quarto ${stay.roomNumber}? As diárias convertidas, adicionais e receitas relacionadas também serão removidos.`, () => deleteStay(stay)) : undefined,
      title: `${stay.kind === 'periodo' ? 'Rotativo' : 'Hóspede'} · Quarto ${stay.roomNumber}`,
      detail: stay.kind === 'periodo' ? `${stay.hours ?? 4} hora(s)` : stay.guestName,
      total: stayTotals(stay).total,
      payments: stayPayments(stay),
    });
  });
  Object.values(data.roomCharges).filter((charge) => (findStaff(staff, charge.attendant, charge.employeeId)?.name ?? charge.attendant) === attendant).forEach((charge) => {
    const standalone = isStandaloneBreakfast(charge);
    const qty = Math.max(1, Math.trunc(charge.quantity ?? 1));
    dayOf(shiftDay(charge.createdAt)).entries.push({
      time: charge.createdAt,
      kind: 'room-charge',
      edit: isAdmin ? {
        title: standalone ? 'Corrigir café da manhã avulso' : `Corrigir pagamento do adicional · Quarto ${charge.roomNumber}`,
        lines: Object.entries(charge.payments ?? {}).filter(([id]) => !charge.voidedPayments?.[`room-charge-${charge.id}-${id}`])
          .map(([id, payment], index) => ({ id, label: `Pagamento ${index + 1}`, method: payment.method, amount: payment.amount, date: charge.date })),
        editAmount: standalone,
        editDate: false,
        methods: standalone ? SALE_METHODS : ALL_METHODS,
        save: async (lines) => {
          if (standalone) {
            await updateRoomChargePayments(charge.id, Object.fromEntries(lines.map((line) => [line.id, { method: line.method, amount: line.amount }])));
            return;
          }
          for (const line of lines) await updateRoomChargePayment(charge.id, line.id, line.method);
        },
      } : undefined,
      remove: isAdmin ? () => removeRecord(
        standalone
          ? 'Excluir esta venda de café da manhã avulso? A receita no Financeiro e a previsão de cafés serão recalculadas.'
          : 'Excluir este adicional do quarto? O financeiro será recalculado e bebidas serão devolvidas ao estoque.',
        () => deleteRoomCharge(charge),
      ) : undefined,
      title: standalone
        ? 'Café da manhã avulso · Balcão'
        : `${charge.kind === 'cafe_avulso' ? 'Café da manhã' : charge.kind === 'cama_extra' ? 'Cama extra' : charge.kind === 'bebida' ? (charge.productName ?? 'Bebida') : 'Hóspede extra'} · Quarto ${charge.roomNumber}`,
      detail: standalone
        ? [
            charge.guestName,
            `${qty} ${qty === 1 ? 'pessoa' : 'pessoas'}`,
            charge.validFrom && charge.validFrom !== charge.date ? `para ${charge.validFrom.split('-').reverse().join('/')}` : '',
            charge.note ?? '',
          ].filter(Boolean).join(' · ')
        : charge.kind === 'bebida'
          ? `${charge.guestName} · ${charge.quantity ?? 1} unidade(s) em ${charge.days ?? 1} dia(s)`
          : `${charge.guestName} · ${charge.days ?? 1} dia(s)`,
      total: roomChargePayments(charge).reduce((sum, payment) => sum + payment.amount, 0),
      payments: roomChargePayments(charge),
    });
  });
  Object.values(frigobar.sales).filter((sale) => (isAdmin || (sale.settlement !== 'cobrar_no_checkout' && sale.paymentMethod)) && (findStaff(staff, sale.settledBy ?? sale.actor)?.name ?? sale.settledBy ?? sale.actor) === attendant).forEach((sale) => {
    const when = sale.settledAt ?? sale.createdAt;
    dayOf(shiftDay(when)).entries.push({
      time: when,
      kind: 'sale',
      edit: isAdmin && sale.settlement !== 'cobrar_no_checkout' && sale.paymentMethod ? {
        title: 'Corrigir pagamento da geladeira',
        lines: [{ id: sale.id, label: 'Venda da geladeira', method: FRIGOBAR_METHODS[sale.paymentMethod as MinibarPaymentMethod], amount: sale.amount, date: shiftDay(when) }],
        editAmount: false,
        editDate: false,
        methods: SALE_METHODS,
        save: (lines) => updateFrigobarSaleMethod(sale.id, lines[0].method),
      } : undefined,
      remove: isAdmin ? () => removeRecord(`Excluir esta venda da geladeira (${money(sale.amount)})? Os itens voltam ao saldo da geladeira e a receita no Financeiro também será removida.`, () => deleteFrigobarSale(sale)) : undefined,
      title: sale.settlement === 'cobrar_no_checkout' ? 'Geladeira · a cobrar no checkout' : 'Venda da geladeira',
      detail: sale.items.map((item) => `${item.quantity}× ${item.productName}`).join(', ') + (sale.settlement === 'cobrar_no_checkout' ? ` · pendente ${money(sale.amount)}` : ''),
      total: sale.settlement === 'cobrar_no_checkout' ? 0 : sale.amount,
      payments: sale.settlement === 'cobrar_no_checkout' ? [] : [{ method: FRIGOBAR_METHODS[sale.paymentMethod as MinibarPaymentMethod], amount: sale.amount }],
    });
  });
  Object.values(data.cashOuts).filter((item) => (findStaff(staff, item.attendant, item.employeeId)?.name ?? item.attendant) === attendant).forEach((item) => {
    dayOf(item.date).cashOuts.push({ id: item.id, time: item.createdAt, reason: item.reason, note: item.note, amount: item.amount, edit: isAdmin ? () => { setError(''); setNotice(''); setCashOutEdit({ id: item.id, amount: item.amount.toFixed(2).replace('.', ','), reason: item.reason, note: item.note }); } : undefined, remove: isAdmin ? () => removeRecord(`Excluir a saída de caixa de ${money(item.amount)} (${item.reason})? A despesa no Financeiro também será removida.`, () => deleteCashOut(item.id)) : undefined });
  });
  const currentKey = shiftDay(clock);
  dayOf(currentKey);
  const currentDay = days.get(currentKey);
  const currentCheck = Object.values(data.floatChecks).find((item) => (findStaff(staff, item.attendant, item.employeeId)?.name ?? item.attendant) === attendant && shiftDay(item.createdAt) === currentKey);
  const expectedOpening = currentCheck?.counted ?? FLOAT_AMOUNT;
  const currentCashIn = currentDay?.entries.reduce((sum, entry) => sum + entry.payments.filter((payment) => payment.method === 'cash').reduce((subtotal, payment) => subtotal + payment.amount, 0), 0) ?? 0;
  const currentCashOut = currentDay?.cashOuts.reduce((sum, item) => sum + item.amount, 0) ?? 0;
  const expectedCashAtClose = expectedOpening + currentCashIn - currentCashOut;
  const ordered = [...days.values()].filter((day) => day.date === queryDate).sort((a, b) => b.date.localeCompare(a.date));

  async function submitHandoff(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!cashLoaded || queryDate !== currentKey) {
      setError('Volte ao plantão atual e aguarde a consulta antes de encerrar o turno.');
      return;
    }
    if (!dutyState.duty || !nextDuty) {
      setError('Não foi possível localizar o próximo plantonista na escala.');
      return;
    }
    const counted = parseMoney(cashLeft);
    if (!Number.isFinite(counted) || counted < 0) {
      setError('Informe um valor válido para o dinheiro deixado no caixa.');
      return;
    }
    if (counted !== FLOAT_AMOUNT && !handoffJustification.trim()) {
      setError('Informe uma justificativa quando o troco deixado for diferente de R$ 300,00.');
      return;
    }
    setSavingHandoff(true);
    setError('');
    try {
      const handoff: ShiftHandoff = {
        id: crypto.randomUUID(),
        fromAttendant: attendant,
        toAttendant: nextDuty.name,
        expectedCash: Math.max(0, Math.round(expectedCashAtClose * 100) / 100),
        cashLeft: Math.round(counted * 100) / 100,
        justification: handoffJustification.trim(),
        createdAt: new Date().toISOString(),
        endsAt: nextDuty.end.toISOString(),
      };
      await saveShiftHandoff(handoff);
      setEndingTurn(false);
      setNotice(`Turno encerrado. ${nextDuty.name} pode assumir agora.`);
      setCashLeft(String(FLOAT_AMOUNT));
      setHandoffJustification('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível encerrar o turno.');
    } finally {
      setSavingHandoff(false);
    }
  }

  return (
    <div className="cx-page">
      <BackToPanel />
      <header className="cx-title">
        <p className="cx-eyebrow">PLANTÃO <span>/</span> CAIXA</p>
        <h1>Conferir caixa</h1>
        <p>{isAdmin ? 'Resumo de tudo que o plantonista lançou em cada dia: entradas por forma de pagamento, retiradas e dinheiro que deve estar no caixa.' : 'Confira as retiradas, o dinheiro no caixa e o valor a guardar ao encerrar o turno.'}</p>
      </header>
      {error && <div className="cx-alert" role="alert">{error}</div>}
      {notice && <div className="cx-success" role="status">{notice}</div>}

      <div className="cx-panel cx-who-row"><label className="cx-field">Dia de início do plantão<input type="date" value={queryDate} onChange={(event) => { if (event.target.value) { setSelectedDate(event.target.value); setError(''); } }} /></label><button type="button" onClick={() => setSelectedDate('')}>Plantão atual</button>
        {isAdmin ? <label className="cx-field">Plantonista
          <select value={attendant} onChange={(event) => setChosen(event.target.value)}>{names.map((name) => <option key={name} value={name}>{name}</option>)}</select>
        </label> : <p className="cx-who">Plantonista: <strong>{attendant}</strong></p>}
        {isAdmin && <div className="cx-transfer"><strong>Corrigir plantão</strong><select aria-label="Plantonista de origem" value={transferFrom} onChange={(event) => setTransferFrom(event.target.value)}>{names.map((name) => <option key={name}>{name}</option>)}</select><span>→</span><select aria-label="Plantonista de destino" value={transferTo} onChange={(event) => setTransferTo(event.target.value)}>{names.map((name) => <option key={name}>{name}</option>)}</select><button type="button" disabled={transferring || transferFrom === transferTo} onClick={() => void transferRecords()}>{transferring ? 'Transferindo…' : 'Transferir registros'}</button></div>}
        {isAdmin && <div className="cx-correction"><strong>Lançar saída de correção</strong><label className="cx-field">Valor (R$)<input inputMode="decimal" value={correctionAmount} onChange={(event) => setCorrectionAmount(event.target.value)} placeholder="0,00" /></label><label className="cx-field">Motivo<select value={correctionReason} onChange={(event) => setCorrectionReason(event.target.value)}><option value="">Selecione</option>{CASH_OUT_REASONS.map((reason) => <option key={reason}>{reason}</option>)}</select></label><label className="cx-field">Observação<input value={correctionNote} onChange={(event) => setCorrectionNote(event.target.value)} placeholder="Ex.: compra de mercado" maxLength={300} /></label><button type="button" disabled={savingCorrection} onClick={() => void saveCorrection()}>{savingCorrection ? 'Lançando…' : `Lançar no caixa de ${attendant}`}</button></div>}
      </div>

      <p className="cx-muted">O plantão noturno das 19h às 7h pertence à data em que começou. Movimentos após a meia-noite e antes das 7h ficam no caixa do dia anterior.</p>
      {!isAdmin && queryDate === currentKey && <div className="cx-handoff-panel">
        <div><strong>Próximo plantonista</strong><span>{nextDuty?.name ?? 'Não encontrado na escala dos próximos 60 dias'}</span></div>
        <button type="button" className="cx-primary" disabled={!cashLoaded || !dutyState.duty || !nextDuty} onClick={() => { setCashLeft(String(FLOAT_AMOUNT)); setHandoffJustification(''); setError(''); setEndingTurn(true); }}>Encerrar turno</button>
      </div>}

      {!cashLoaded && <p role="status">Consultando os registros do dia selecionado…</p>}
      {cashLoaded && ordered.map((day, index) => {
        const byMethod = new Map<FinancePaymentMethod, number>();
        day.entries.forEach((entry) => entry.payments.forEach((payment) => byMethod.set(payment.method, (byMethod.get(payment.method) ?? 0) + payment.amount)));
        const income = [...byMethod.entries()].filter(([method]) => method !== 'prepaid').reduce((sum, [, amount]) => sum + amount, 0);
        const prepaid = byMethod.get('prepaid') ?? 0;
        const outs = day.cashOuts.reduce((sum, item) => sum + item.amount, 0);
        const cashIn = byMethod.get('cash') ?? 0;
        const check = Object.values(data.floatChecks).find((item) => (findStaff(staff, item.attendant, item.employeeId)?.name ?? item.attendant) === attendant && shiftDay(item.createdAt) === day.date);
        const opening = check?.counted ?? FLOAT_AMOUNT;
        const expectedCash = opening + cashIn - outs;
        const toStore = Math.max(0, expectedCash - FLOAT_AMOUNT);
        return (
          <details key={day.date} className="cx-day" open={index === 0}>
            <summary>
              <span className="cx-day-date">{day.date === localDateKey() ? 'Hoje · ' : ''}{dateLabel(day.date)}</span>
              <span className="cx-day-total">{isAdmin ? `Entradas ${money(income)} · ` : ''}Dinheiro no caixa {money(expectedCash)}</span>
            </summary>
            <div className="cx-day-body">
              <div className="cx-stats">
                {isAdmin && <div className="cx-stat"><small>Total de entradas</small><strong>{money(income)}</strong></div>}
                <div className="cx-stat is-out"><small>Saídas de caixa</small><strong>− {money(outs)}</strong></div>
                <div className="cx-stat is-cash"><small>Dinheiro que deve estar no caixa</small><strong>{money(expectedCash)}</strong></div>
                <div className="cx-stat is-store"><small>Guardar ao fechar (manter {money(FLOAT_AMOUNT)} de troco)</small><strong>{money(toStore)}</strong></div>
              </div>
              <p className={`cx-float ${check && check.counted !== check.expected ? 'is-diff' : ''}`}>
                Troco ao assumir: <strong>{money(opening)}</strong>{check ? (check.counted === check.expected ? ' (conferido, sem diferença)' : ` — diferença de ${money(check.counted - check.expected)} em relação a ${money(check.expected)}${check.previousAttendant ? `, deixado por ${check.previousAttendant}` : ''}. Justificativa: ${check.justification}`) : ' (não conferido)'}.
                {isAdmin && check && <button onClick={() => removeRecord('Excluir esta conferência de troco? O caixa será recalculado a partir do troco padrão.', () => deleteFloatCheck(check.id))}>Excluir conferência</button>}
              </p>

              {isAdmin && <><h3>Recebimentos no hotel por forma de pagamento</h3>
              {prepaid > 0 && <p className="cx-muted">Pré-pagos recebidos pela OYO: <strong>{money(prepaid)}</strong> · fora das entradas do hotel.</p>}
              {[...byMethod.keys()].filter((method) => method !== 'prepaid').length === 0 ? <p className="cx-muted">Nenhuma entrada neste dia.</p> : <ul className="cx-methods">
                {[...byMethod.entries()].filter(([method]) => method !== 'prepaid').map(([method, value]) => <li key={method}><span>{PAYMENT_METHOD_LABELS[method]}</span><strong>{money(value)}</strong></li>)}
              </ul>}
              </>}

              <h3>{isAdmin ? 'Lançamentos' : 'Entradas do plantão'}</h3>
              {day.entries.length === 0 ? <p className="cx-muted">Nenhum lançamento neste dia.</p> : <ul className="cx-list">
                {day.entries.sort((a, b) => a.time.localeCompare(b.time)).map((entry, position) => <li key={`${entry.time}-${position}`}>
                  <span className="cx-time">{timeOf(entry.time)}</span>
                  <span><strong>{entry.title}</strong><small>{entry.detail}{entry.payments.length > 0 ? ` · ${entry.payments.map((payment) => `${PAYMENT_METHOD_LABELS[payment.method]} ${money(payment.amount)}`).join(' + ')}` : ''}</small></span>
                  <strong>{money(entry.total)}{entry.edit && <button type="button" className="cx-edit" onClick={() => openEdit(entry.edit!)}>Editar</button>}{entry.remove && <button type="button" className="cx-delete" onClick={entry.remove}>Excluir</button>}</strong>
                </li>)}
              </ul>}

              <h3>Saídas de caixa</h3>
              {day.cashOuts.length === 0 ? <p className="cx-muted">Nenhuma retirada neste dia.</p> : <ul className="cx-list">
                {day.cashOuts.sort((a, b) => a.time.localeCompare(b.time)).map((item) => <li key={item.id}><span className="cx-time">{timeOf(item.time)}</span><span>{item.reason}{item.note ? ` · ${item.note}` : ''}</span><strong>− {money(item.amount)}{item.edit && <button type="button" className="cx-edit" onClick={item.edit}>Editar</button>}{item.remove && <button type="button" className="cx-delete" onClick={item.remove}>Excluir</button>}</strong></li>)}
              </ul>}
            </div>
          </details>
        );
      })}

      {isAdmin && <section className="cx-panel"><h2>Passagens de turno</h2>{Object.values(handoffs).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((item) => <p key={item.id}>{new Date(item.createdAt).toLocaleString('pt-BR')} · {item.fromAttendant} → {item.toAttendant} · {money(item.cashLeft)} <button onClick={() => removeRecord('Excluir esta passagem de turno? A escala volta a definir o plantonista nesse período.', () => deleteShiftHandoff(item.id))}>Excluir</button></p>)}</section>}

      {endingTurn && nextDuty && <div className="cx-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !savingHandoff) setEndingTurn(false); }}>
        <form className="cx-handoff-modal" role="dialog" aria-modal="true" aria-labelledby="cx-handoff-title" onSubmit={(event) => void submitHandoff(event)}>
          <div><p className="cx-eyebrow">PASSAGEM DE PLANTÃO</p><h2 id="cx-handoff-title">Encerrar turno</h2><p>O próximo plantonista será <strong>{nextDuty.name}</strong>. Após confirmar, o sistema libera a conferência de entrada para ele.</p></div>
          <div className="cx-handoff-balance"><span>Dinheiro esperado no caixa agora</span><strong>{money(expectedCashAtClose)}</strong><small>Considere o valor físico que ficará para o próximo turno; o padrão de troco é R$ 300,00.</small></div>
          <label className="cx-field">Dinheiro deixado no caixa (R$)<input inputMode="decimal" value={cashLeft} onChange={(event) => setCashLeft(event.target.value)} required autoFocus /></label>
          {parseMoney(cashLeft) !== FLOAT_AMOUNT && <label className="cx-field">Justificativa da diferença<textarea rows={3} value={handoffJustification} onChange={(event) => setHandoffJustification(event.target.value)} maxLength={300} required /></label>}
          <footer><button type="button" className="cx-secondary" disabled={savingHandoff} onClick={() => setEndingTurn(false)}>Continuar no turno</button><button type="submit" className="cx-primary" disabled={savingHandoff}>{savingHandoff ? 'Encerrando…' : 'Confirmar encerramento'}</button></footer>
        </form>
      </div>}
      {editing && <div className="cx-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !savingEdit) setEditing(null); }}>
        <form className="cx-handoff-modal" role="dialog" aria-modal="true" aria-labelledby="cx-edit-title" onSubmit={submitEdit}>
          <div><p className="cx-eyebrow">CORREÇÃO DA GERÊNCIA</p><h2 id="cx-edit-title">{editing.title}</h2><p>A alteração é gravada no lançamento original e refletida no Fluxo de caixa.</p></div>
          {editLines.map((line, index) => <fieldset key={line.id} className="cx-edit-line">
            <legend>{line.label}</legend>
            <label className="cx-field">Forma de pagamento<select value={line.method} onChange={(event) => setEditLines(editLines.map((item, position) => position === index ? { ...item, method: event.target.value as FinancePaymentMethod } : item))}>{editing.methods.map((method) => <option key={method} value={method}>{PAYMENT_METHOD_LABELS[method]}</option>)}</select></label>
            {editing.editAmount && <label className="cx-field">Valor (R$)<input inputMode="decimal" defaultValue={line.amount.toFixed(2).replace('.', ',')} onChange={(event) => { const amount = parseMoney(event.target.value); setEditLines(editLines.map((item, position) => position === index ? { ...item, amount } : item)); }} required /></label>}
            {editing.editDate && <label className="cx-field">Data do recebimento<input type="date" max={localDateKey()} value={line.date} onChange={(event) => setEditLines(editLines.map((item, position) => position === index ? { ...item, date: event.target.value } : item))} required /></label>}
          </fieldset>)}
          <footer><button type="button" className="cx-secondary" disabled={savingEdit} onClick={() => setEditing(null)}>Cancelar</button><button type="submit" className="cx-primary" disabled={savingEdit}>{savingEdit ? 'Salvando…' : 'Salvar correção'}</button></footer>
        </form>
      </div>}
      {cashOutEdit && <div className="cx-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !savingEdit) setCashOutEdit(null); }}>
        <form className="cx-handoff-modal" role="dialog" aria-modal="true" aria-labelledby="cx-cashout-edit-title" onSubmit={submitCashOutEdit}>
          <div><p className="cx-eyebrow">CORREÇÃO DA GERÊNCIA</p><h2 id="cx-cashout-edit-title">Corrigir saída de caixa</h2><p>A despesa correspondente no Fluxo de caixa é atualizada junto.</p></div>
          <label className="cx-field">Valor (R$)<input inputMode="decimal" value={cashOutEdit.amount} onChange={(event) => setCashOutEdit({ ...cashOutEdit, amount: event.target.value })} required /></label>
          <label className="cx-field">Motivo<select value={cashOutEdit.reason} onChange={(event) => setCashOutEdit({ ...cashOutEdit, reason: event.target.value })}>{CASH_OUT_REASONS.map((reason) => <option key={reason}>{reason}</option>)}</select></label>
          <label className="cx-field">Observação<input value={cashOutEdit.note} maxLength={300} onChange={(event) => setCashOutEdit({ ...cashOutEdit, note: event.target.value })} /></label>
          <footer><button type="button" className="cx-secondary" disabled={savingEdit} onClick={() => setCashOutEdit(null)}>Cancelar</button><button type="submit" className="cx-primary" disabled={savingEdit}>{savingEdit ? 'Salvando…' : 'Salvar correção'}</button></footer>
        </form>
      </div>}
    </div>
  );
}
