import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { FinancePaymentMethod } from '../../types/finance';
import type { RoomCharge } from '../../types/reception';
import { breakfastForecastDay } from '../../services/breakfastForecast';
import { cashShiftDate } from '../../services/cashShiftDate';
import { hotelDate } from '../../services/hotelSchedule';
import { saveRoomCharge, subscribeReceptionRates } from '../../services/receptionStore';
import './standaloneBreakfast.css';

const money = (value: number) => value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

const parseMoneyInput = (value: string): number => {
  const cleaned = value.trim().replace(/[R$\s]/g, '');
  if (!cleaned) return 0;
  const normalized = cleaned.includes(',') ? cleaned.replace(/\./g, '').replace(',', '.') : cleaned;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 100) / 100 : 0;
};

const formatRateInput = (value: number | undefined): string =>
  value !== undefined && Number.isFinite(value) && value > 0 ? value.toFixed(2).replace('.', ',') : '';

const addDaysKey = (dateKey: string, delta: number): string => {
  const dt = new Date(`${dateKey}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
};

const formatBrDate = (dateKey: string): string => dateKey.split('-').reverse().join('/');

const PAYMENT_OPTIONS: { value: FinancePaymentMethod; label: string }[] = [
  { value: 'cash', label: 'Dinheiro' },
  { value: 'pix', label: 'Pix' },
  { value: 'debit', label: 'Débito' },
  { value: 'credit', label: 'Crédito' },
];

export interface StandaloneBreakfastModalProps {
  attendant: string;
  defaultRate?: number;
  onClose: () => void;
  onSaved: (message: string) => void;
}

export function StandaloneBreakfastModal({ attendant, defaultRate, onClose, onSaved }: StandaloneBreakfastModalProps) {
  const [loadedRate, setLoadedRate] = useState<number | undefined>(defaultRate);
  useEffect(() => {
    if (defaultRate !== undefined) return;
    return subscribeReceptionRates(
      (settings) => setLoadedRate(settings.addOnRates.breakfast),
      () => undefined,
    );
  }, [defaultRate]);

  const effectiveDefaultRate = defaultRate ?? loadedRate;
  const defaultRateText = formatRateInput(effectiveDefaultRate);

  const { todayKey, tomorrowKey, initialServiceDate } = useMemo(() => {
    const now = new Date();
    const today = hotelDate(now);
    const tomorrow = addDaysKey(today, 1);
    const forecast = breakfastForecastDay(now);
    return { todayKey: today, tomorrowKey: tomorrow, initialServiceDate: forecast.date };
  }, []);

  const [chargeId] = useState(() => crypto.randomUUID());
  const [quantity, setQuantity] = useState(1);
  const [customUnitRate, setCustomUnitRate] = useState<string | null>(null);
  const [serviceDate, setServiceDate] = useState(initialServiceDate);
  const [guestName, setGuestName] = useState('');
  const [note, setNote] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<FinancePaymentMethod>('cash');
  const [splitPayment, setSplitPayment] = useState(false);
  const [splitMethod, setSplitMethod] = useState<FinancePaymentMethod>('pix');
  const [splitAmount, setSplitAmount] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const unitRateText = customUnitRate ?? defaultRateText;
  const unitRate = parseMoneyInput(unitRateText);
  const totalAmount = Math.round(unitRate * quantity * 100) / 100;
  const secondAmount = splitPayment ? parseMoneyInput(splitAmount) : 0;
  const firstAmount = splitPayment ? Math.round((totalAmount - secondAmount) * 100) / 100 : totalAmount;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, saving]);

  function selectFirstMethod(method: FinancePaymentMethod) {
    setPaymentMethod(method);
    if (splitMethod === method) {
      const other = PAYMENT_OPTIONS.find((item) => item.value !== method)?.value ?? 'pix';
      setSplitMethod(other);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setError('');
    if (!attendant.trim()) {
      setError('Não há plantonista ativo para registrar este recebimento.');
      return;
    }
    if (!Number.isInteger(quantity) || quantity < 1) {
      setError('Informe uma quantidade válida de pessoas.');
      return;
    }
    if (!unitRate || totalAmount <= 0) {
      setError('Informe um valor unitário maior que zero.');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(serviceDate)) {
      setError('Selecione uma data válida para o café da manhã.');
      return;
    }
    if (splitPayment) {
      if (!secondAmount || secondAmount >= totalAmount || firstAmount <= 0) {
        setError('Informe um valor válido para a 2ª forma (menor que o total).');
        return;
      }
      if (splitMethod === paymentMethod) {
        setError('Escolha duas formas de pagamento diferentes.');
        return;
      }
    }

    const now = new Date();
    const clientLabel = guestName.trim() || 'Cliente balcão';
    const charge: RoomCharge = {
      id: chargeId,
      roomNumber: '',
      sourceType: 'avulso',
      sourceId: 'avulso',
      kind: 'cafe_avulso',
      guestName: clientLabel,
      amount: totalAmount,
      days: 1,
      quantity,
      dailyRate: unitRate,
      date: cashShiftDate(now),
      validFrom: serviceDate,
      validThrough: serviceDate,
      payments: {
        part1: { method: paymentMethod, amount: firstAmount },
        ...(splitPayment ? { part2: { method: splitMethod, amount: secondAmount } } : {}),
      },
      attendant: attendant.trim(),
      createdAt: now.toISOString(),
      ...(note.trim() ? { note: note.trim() } : {}),
    };

    setSaving(true);
    try {
      await saveRoomCharge(charge);
      const dayLabel = serviceDate === todayKey ? 'hoje' : serviceDate === tomorrowKey ? 'amanhã' : formatBrDate(serviceDate);
      onSaved(`Café avulso registrado (${quantity} ${quantity === 1 ? 'pessoa' : 'pessoas'} · ${money(totalAmount)} · ${dayLabel}).`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível registrar o café avulso.');
    } finally {
      setSaving(false);
    }
  }

  const serviceDayCaption = serviceDate === todayKey
    ? `Hoje (${formatBrDate(serviceDate)})`
    : serviceDate === tomorrowKey
      ? `Amanhã (${formatBrDate(serviceDate)})`
      : formatBrDate(serviceDate);

  return (
    <div
      className="modal-backdrop sbm-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <form
        className="sbm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sbm-title"
        onSubmit={(event) => void handleSubmit(event)}
      >
        <div className="sbm-header">
          <div className="sbm-header-copy">
            <p className="sbm-eyebrow">PONTO DE VENDA · RECEPÇÃO</p>
            <h2 id="sbm-title">Café da manhã avulso</h2>
            <p>Venda rápida no balcão (não hóspede ou visitante). Entra no caixa do plantão e na categoria Café.</p>
          </div>
          <button type="button" className="sbm-close" onClick={onClose} disabled={saving} aria-label="Fechar">×</button>
        </div>

        <div className="sbm-body">
          {error && <p className="sbm-error" role="alert">{error}</p>}

          <div className="sbm-row-2">
            <label className="sbm-field">
              <span>Quantidade de pessoas *</span>
              <div className="sbm-stepper">
                <button
                  type="button"
                  disabled={saving || quantity <= 1}
                  onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                  aria-label="Diminuir pessoas"
                >
                  −
                </button>
                <input
                  type="number"
                  min={1}
                  max={50}
                  step={1}
                  value={quantity}
                  onChange={(event) => {
                    const parsed = Math.trunc(Number(event.target.value));
                    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 50) setQuantity(parsed);
                  }}
                  required
                />
                <button
                  type="button"
                  disabled={saving || quantity >= 50}
                  onClick={() => setQuantity((q) => Math.min(50, q + 1))}
                  aria-label="Aumentar pessoas"
                >
                  +
                </button>
              </div>
            </label>

            <label className="sbm-field">
              <span>
                Valor por pessoa (R$) *
                {customUnitRate !== null && defaultRateText && customUnitRate !== defaultRateText && (
                  <button type="button" className="sbm-reset-rate" onClick={() => setCustomUnitRate(null)}>
                    Padrão ({money(effectiveDefaultRate!)})
                  </button>
                )}
              </span>
              <input
                inputMode="decimal"
                placeholder="0,00"
                value={unitRateText}
                onChange={(event) => setCustomUnitRate(event.target.value)}
                required
              />
            </label>
          </div>

          <div className="sbm-field">
            <span>Data do café (entra na previsão da padaria) *</span>
            <div className="sbm-date-row">
              <button
                type="button"
                className={`sbm-chip${serviceDate === todayKey ? ' is-active' : ''}`}
                onClick={() => setServiceDate(todayKey)}
              >
                Hoje ({formatBrDate(todayKey).slice(0, 5)})
              </button>
              <button
                type="button"
                className={`sbm-chip${serviceDate === tomorrowKey ? ' is-active' : ''}`}
                onClick={() => setServiceDate(tomorrowKey)}
              >
                Amanhã ({formatBrDate(tomorrowKey).slice(0, 5)})
              </button>
              <input
                type="date"
                className="sbm-date-input"
                aria-label="Escolher outra data do café"
                value={serviceDate}
                onChange={(event) => {
                  if (event.target.value) setServiceDate(event.target.value);
                }}
                required
              />
            </div>
          </div>

          <div className="sbm-row-2">
            <label className="sbm-field">
              <span>Cliente / identificação</span>
              <input
                type="text"
                maxLength={80}
                placeholder="Cliente balcão (opcional)"
                value={guestName}
                onChange={(event) => setGuestName(event.target.value)}
              />
            </label>

            <label className="sbm-field">
              <span>Observação</span>
              <input
                type="text"
                maxLength={120}
                placeholder="Ex.: criança meia, visitante qto 104"
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
            </label>
          </div>

          <div className="sbm-field">
            <span>Forma de pagamento *</span>
            <div className="sbm-methods" role="radiogroup" aria-label="Forma de pagamento">
              {PAYMENT_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={paymentMethod === option.value}
                  className={`sbm-method-btn${paymentMethod === option.value ? ' is-active' : ''}`}
                  onClick={() => selectFirstMethod(option.value)}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>

          <label className="sbm-split-toggle">
            <input
              type="checkbox"
              checked={splitPayment}
              onChange={(event) => {
                setSplitPayment(event.target.checked);
                if (!event.target.checked) setSplitAmount('');
              }}
            />
            <span>Dividir em 2 formas de pagamento</span>
          </label>

          {splitPayment && (
            <div className="sbm-split-box">
              <label className="sbm-field">
                <span>2ª forma de pagamento *</span>
                <select value={splitMethod} onChange={(event) => setSplitMethod(event.target.value as FinancePaymentMethod)}>
                  {PAYMENT_OPTIONS.filter((opt) => opt.value !== paymentMethod).map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </label>
              <label className="sbm-field">
                <span>Valor na 2ª forma (R$) *</span>
                <input
                  inputMode="decimal"
                  placeholder="0,00"
                  value={splitAmount}
                  onChange={(event) => setSplitAmount(event.target.value)}
                  required
                />
              </label>
            </div>
          )}

          <div className="sbm-summary">
            <div className="sbm-summary-meta">
              <strong>
                {quantity} {quantity === 1 ? 'café avulso' : 'cafés avulsos'} · {serviceDayCaption}
              </strong>
              <small>
                {splitPayment && secondAmount > 0 && firstAmount > 0
                  ? `${PAYMENT_OPTIONS.find((o) => o.value === paymentMethod)?.label}: ${money(firstAmount)} + ${PAYMENT_OPTIONS.find((o) => o.value === splitMethod)?.label}: ${money(secondAmount)}`
                  : `Plantão: ${attendant || 'não definido'} · ${unitRate > 0 ? `${money(unitRate)} / pessoa` : 'informe o valor'}`}
              </small>
            </div>
            <span className="sbm-summary-total">{money(totalAmount)}</span>
          </div>
        </div>

        <div className="sbm-footer">
          <button type="button" className="sbm-secondary" disabled={saving} onClick={onClose}>Cancelar</button>
          <button type="submit" className="sbm-primary" disabled={saving || totalAmount <= 0}>
            {saving ? 'Registrando…' : `Confirmar · ${money(totalAmount)}`}
          </button>
        </div>
      </form>
    </div>
  );
}
