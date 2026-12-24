import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import {
  isCardPaymentExpense,
  isPersonalExpense,
  isSimplifiedCardPurchase,
  WALLET_LABELS,
  type CardStatement,
  type FinanceData,
  type FinanceExpense,
} from '../../types/finance';
import {
  cardPurchasePending,
  cardStatementBreakdown,
  cardStatementPending,
  expenseRegistrationDate,
  payCardStatement,
  reopenCardStatement,
  unassignedCardPurchases,
  ungroupCardStatement,
} from '../../services/cardStatements';
import {
  cardPeriodSummary,
  recordCardBillPayment,
} from '../../services/creditCards';
import { expensePaymentEvents, financeCents, financeMonthRange } from '../../services/financePayments';
import { formatBRL } from '../../services/money';
import { DateInput } from '../ui/DateInput';
import { FinanceMetric as Metric } from './FinanceMetric';

const dateLabel = (date: string) => date.split('-').reverse().join('/');
const monthLabel = (month: string) => month.split('-').reverse().join('/');

export function CardStatements({
  data,
  month,
  today,
  saving,
  onCommit,
  onNewCardPurchase,
  onEditExpense,
  onDeleteExpense,
}: {
  data: FinanceData;
  month: string;
  today: string;
  saving: boolean;
  onCommit: (update: (current: FinanceData) => FinanceData, message: string) => Promise<boolean>;
  onNewCardPurchase?: () => void;
  onEditExpense?: (expenseId: string) => void;
  onDeleteExpense?: (expenseId: string) => void;
}) {
  const monthRange = financeMonthRange(month);
  const defaultPayDate = today.startsWith(month) ? today : (monthRange.to <= today ? monthRange.to : today);

  // Simplified card bill payment form state
  const [editingPaymentId, setEditingPaymentId] = useState('');
  const [payDate, setPayDate] = useState(defaultPayDate);
  const [payWallet, setPayWallet] = useState<'bank' | 'cash'>('bank');
  const [payAmount, setPayAmount] = useState('');
  const [payNote, setPayNote] = useState('');

  // Legacy statement payment state (only used when legacy statements still exist)
  const [payingLegacy, setPayingLegacy] = useState('');
  const [billAmountDraft, setBillAmountDraft] = useState('');

  const summary = cardPeriodSummary(data, monthRange);

  // Card bill payments recorded in the selected month
  const cardPayments = Object.values(data.expenses)
    .filter((exp) => !data.suppressed[exp.id] && isCardPaymentExpense(exp))
    .map((exp) => {
      const ev = expensePaymentEvents(exp)[0];
      const date = ev?.date ?? exp.paidDate ?? exp.dueDate;
      const wallet = (ev?.wallet === 'cash' ? 'cash' : 'bank') as 'cash' | 'bank';
      const amount = ev?.amount ?? exp.plannedAmount;
      return { exp, date, wallet, amount };
    })
    .filter((row) => row.date >= monthRange.from && row.date <= monthRange.to)
    .sort((a, b) => b.date.localeCompare(a.date) || b.exp.createdAt.localeCompare(a.exp.createdAt));

  // Simplified hotel card purchases in the selected month + future installments
  const allSimplifiedPurchases = Object.values(data.expenses)
    .filter((exp) => !data.suppressed[exp.id] && isSimplifiedCardPurchase(exp))
    .map((exp) => ({ exp, compDate: expenseRegistrationDate(data, exp) }));

  const monthCardPurchases = allSimplifiedPurchases
    .filter((row) => row.compDate >= monthRange.from && row.compDate <= monthRange.to)
    .sort((a, b) => b.compDate.localeCompare(a.compDate) || b.exp.createdAt.localeCompare(a.exp.createdAt));

  const futureCardPurchases = allSimplifiedPurchases
    .filter((row) => row.compDate > monthRange.to)
    .sort((a, b) => a.compDate.localeCompare(b.compDate));

  // Legacy statements & unassigned legacy purchases (collapsed if present)
  const legacyCandidates = unassignedCardPurchases(data);
  const legacyStatements = Object.values(data.cardStatements ?? {})
    .filter((statement) => !statement.payment || statement.payment.date.startsWith(month) || statement.dueDate.startsWith(month))
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const hasLegacy = legacyStatements.length > 0 || legacyCandidates.length > 0;

  function startEditPayment(exp: FinanceExpense, date: string, wallet: 'cash' | 'bank', amount: number) {
    setEditingPaymentId(exp.id);
    setPayDate(date);
    setPayWallet(wallet);
    setPayAmount(amount.toFixed(2));
    setPayNote(exp.note ?? '');
  }

  function resetPaymentForm() {
    setEditingPaymentId('');
    setPayDate(defaultPayDate);
    setPayWallet('bank');
    setPayAmount('');
    setPayNote('');
  }

  async function saveCardPayment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const numeric = Number(payAmount);
    if (!Number.isFinite(numeric) || numeric <= 0) return;
    const saved = await onCommit(
      (current) => recordCardBillPayment(
        current,
        {
          id: editingPaymentId || undefined,
          date: payDate,
          wallet: payWallet,
          amount: numeric,
          note: payNote,
        },
        new Date().toISOString(),
      ),
      editingPaymentId ? 'Pagamento de cartão atualizado.' : 'Pagamento de cartão registrado e debitado do caixa.',
    );
    if (saved) resetPaymentForm();
  }

  async function deleteCardPurchaseWithInstallments(exp: FinanceExpense) {
    if (saving) return;
    const groupId = exp.installment?.groupId;
    if (groupId) {
      const siblings = Object.values(data.expenses).filter((item) => item.installment?.groupId === groupId && !data.suppressed[item.id]);
      if (siblings.length > 1) {
        const removeAll = window.confirm(
          `Esta compra faz parte de um parcelamento (${exp.installment!.index}/${exp.installment!.total}).\n\nClique em OK para excluir TODAS as ${siblings.length} parcelas, ou em Cancelar para excluir apenas esta parcela.`,
        );
        if (removeAll) {
          await onCommit((current) => {
            const expenses = { ...current.expenses };
            for (const s of siblings) delete expenses[s.id];
            return { ...current, expenses };
          }, `Todas as ${siblings.length} parcelas da compra no cartão foram excluídas.`);
          return;
        }
      }
    }
    if (onDeleteExpense) {
      onDeleteExpense(exp.id);
    } else if (window.confirm('Excluir esta compra no cartão?')) {
      await onCommit((current) => {
        const expenses = { ...current.expenses };
        delete expenses[exp.id];
        return { ...current, expenses };
      }, 'Compra no cartão excluída.');
    }
  }

  async function payLegacy(event: FormEvent<HTMLFormElement>, statement: CardStatement, hotelPending: number) {
    event.preventDefault();
    if (saving) return;
    const form = new FormData(event.currentTarget);
    const totalBill = Number(billAmountDraft || hotelPending);
    const wallet = form.get('wallet') === 'cash' ? 'cash' as const : 'bank' as const;
    const paymentDate = String(form.get('date'));
    const saved = await onCommit(
      (current) => payCardStatement(
        current,
        statement.id,
        { amount: totalBill, totalBillAmount: totalBill, date: paymentDate, wallet },
        new Date().toISOString(),
      ),
      'Pagamento da fatura legado registrado.',
    );
    if (saved) {
      setPayingLegacy('');
      setBillAmountDraft('');
    }
  }

  return <>
    <section className="finance-summary-section" aria-labelledby="card-xray-heading">
      <div className="finance-panel-heading">
        <div>
          <h2 id="card-xray-heading">Cartão de crédito · {monthLabel(month)}</h2>
          <p>
            Compras do hotel no cartão entram nas categorias reais (Café da Manhã, Manutenção, Estoque...) sem debitar o caixa.
            Quando pagar qualquer fatura pela conta do hotel, lance apenas o valor total pago abaixo — a diferença sobre as compras do hotel aparece como estimativa de uso pessoal/família.
          </p>
        </div>
        <div className="finance-heading-actions">
          <Link className="finance-button finance-button-soft" to="/financeiro/relatorios?painel=pessoal-cartoes">
            Gráficos de gastos pessoais →
          </Link>
          {onNewCardPurchase && (
            <button type="button" className="finance-button finance-button-primary" disabled={saving} onClick={onNewCardPurchase}>
              + Compra do hotel no cartão
            </button>
          )}
        </div>
      </div>
      <div className="finance-metrics finance-metrics-four">
        <Metric
          label="Pago em cartões (Caixa)"
          value={formatBRL(summary.cardPaymentsPaid)}
          tone="navy"
          detail={`${cardPayments.length} pagamento(s) no mês`}
          help="Valor total que saiu do Banco ou Cofre pagando faturas de cartão neste mês. Mantém o saldo bancário exato sem contar em dobro nas despesas do hotel."
        />
        <Metric
          label="Compras do hotel no cartão"
          value={formatBRL(summary.hotelCardPurchases)}
          tone="blue"
          detail={`${monthCardPurchases.length} lançamento(s) / parcela(s)`}
          help="Soma das compras e parcelas do hotel registradas no cartão neste mês (pela categoria real de cada compra). Entra no custo operacional do hotel."
        />
        <Metric
          label="Uso pessoal estimado (Cartão)"
          value={formatBRL(summary.cardPersonalEstimated)}
          tone={summary.cardPersonalEstimated > 0 ? 'coral' : 'green'}
          detail={
            summary.cardNetDifference < 0
              ? `Compras superaram pagamentos em ${formatBRL(Math.abs(summary.cardNetDifference))}`
              : 'Pagamentos − compras do hotel'
          }
          help="Estimativa de gastos familiares/pessoais pagos via cartão no mês. Em meses isolados pode oscilar pelo fechamento das faturas; no relatório Pessoal & Cartões o acumulado trimestral/anual mostra o valor real."
        />
        <Metric
          label="Parcelas futuras do hotel"
          value={formatBRL(summary.futureHotelCardInstallments)}
          tone="gold"
          detail={`${futureCardPurchases.length} parcela(s) nos próximos meses`}
          help="Total de parcelas de compras do hotel no cartão já programadas para os meses seguintes."
        />
      </div>
    </section>

    <section className="finance-panel">
      <div className="finance-panel-heading">
        <div>
          <h2>{editingPaymentId ? 'Editar pagamento de cartão' : 'Registrar pagamento de cartão'}</h2>
          <p>Informe o valor total pago em qualquer fatura saindo do Banco ou Cofre do hotel (sem precisar separar qual é o cartão ou os itens).</p>
        </div>
      </div>
      <form data-guard-unsaved className="finance-settings-form" onSubmit={(event) => void saveCardPayment(event)}>
        <label className="finance-field">
          <span>Data do pagamento *</span>
          <DateInput name="cardPayDate" required max={today} value={payDate} onValueChange={setPayDate} />
        </label>
        <label className="finance-field">
          <span>Carteira utilizada *</span>
          <select value={payWallet} onChange={(event) => setPayWallet(event.target.value === 'cash' ? 'cash' : 'bank')}>
            <option value="bank">Banco</option>
            <option value="cash">Cofre</option>
          </select>
        </label>
        <label className="finance-field">
          <span>Valor total pago (R$) *</span>
          <input
            type="number"
            min="0.01"
            step="0.01"
            required
            placeholder="0,00"
            value={payAmount}
            onChange={(event) => setPayAmount(event.target.value)}
          />
        </label>
        <label className="finance-field">
          <span>Observação (opcional)</span>
          <input
            type="text"
            maxLength={120}
            placeholder="Ex.: Fatura principal, cartão família"
            value={payNote}
            onChange={(event) => setPayNote(event.target.value)}
          />
        </label>
        <div className="finance-heading-actions">
          <button type="submit" className="finance-button finance-button-dark" disabled={saving || !Number(payAmount)}>
            {editingPaymentId ? 'Salvar pagamento' : 'Registrar pagamento'}
          </button>
          {editingPaymentId && (
            <button type="button" className="finance-button finance-button-soft" disabled={saving} onClick={resetPaymentForm}>
              Cancelar
            </button>
          )}
        </div>
      </form>

      {cardPayments.length === 0 ? (
        <p className="finance-empty-inline">Nenhum pagamento de cartão registrado em {monthLabel(month)}.</p>
      ) : (
        <div className="finance-table-wrap">
          <table className="finance-table">
            <thead>
              <tr>
                <th>Data</th>
                <th>Carteira</th>
                <th>Observação</th>
                <th className="numeric">Valor pago</th>
                <th>Ações</th>
              </tr>
            </thead>
            <tbody>
              {cardPayments.map(({ exp, date, wallet, amount }) => (
                <tr key={exp.id}>
                  <td>{dateLabel(date)}</td>
                  <td>{WALLET_LABELS[wallet]}</td>
                  <td>{exp.note || 'Pagamento de cartão de crédito'}</td>
                  <td className="numeric"><strong>{formatBRL(amount)}</strong></td>
                  <td>
                    <div className="finance-row-actions">
                      <button type="button" disabled={saving} onClick={() => startEditPayment(exp, date, wallet, amount)}>Editar</button>
                      <button
                        type="button"
                        className="danger"
                        disabled={saving}
                        onClick={() => {
                          if (window.confirm('Excluir este pagamento de cartão? O saldo da carteira será recalculado.')) {
                            if (onDeleteExpense) onDeleteExpense(exp.id);
                            else void onCommit((current) => {
                              const expenses = { ...current.expenses };
                              delete expenses[exp.id];
                              return { ...current, expenses };
                            }, 'Pagamento de cartão excluído.');
                          }
                        }}
                      >
                        Excluir
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>

    <section className="finance-panel">
      <div className="finance-panel-heading">
        <div>
          <h2>Compras do hotel no cartão em {monthLabel(month)}</h2>
          <p>Discriminadas por categoria real para apurar o custo operacional do hotel (divididas por parcela quando parceladas).</p>
        </div>
        {onNewCardPurchase && (
          <button type="button" className="finance-button finance-button-soft" disabled={saving} onClick={onNewCardPurchase}>
            + Lançar compra
          </button>
        )}
      </div>
      {monthCardPurchases.length === 0 ? (
        <p className="finance-empty-inline">Nenhuma compra ou parcela do hotel no cartão neste mês.</p>
      ) : (
        <div className="finance-table-wrap">
          <table className="finance-table">
            <thead>
              <tr>
                <th>Data da compra</th>
                <th>Categoria (destino)</th>
                <th>Motivo / observação</th>
                <th className="numeric">Valor</th>
                <th>Ações</th>
              </tr>
            </thead>
            <tbody>
              {monthCardPurchases.map(({ exp, compDate }) => (
                <tr key={exp.id}>
                  <td>
                    {dateLabel(exp.purchaseDate ?? compDate)}
                    {exp.installment && <small>Parcela {exp.installment.index}/{exp.installment.total} · {monthLabel(compDate.slice(0, 7))}</small>}
                  </td>
                  <td>
                    <strong>{exp.category}</strong>
                    {exp.categoryBreakdown && exp.categoryBreakdown.length > 1 && (
                      <small>{exp.categoryBreakdown.map((b) => `${b.category} ${formatBRL(b.amount)}`).join(' · ')}</small>
                    )}
                  </td>
                  <td>{exp.note || '—'}</td>
                  <td className="numeric"><strong>{formatBRL(exp.plannedAmount)}</strong></td>
                  <td>
                    <div className="finance-row-actions">
                      {onEditExpense && <button type="button" disabled={saving} onClick={() => onEditExpense(exp.id)}>Editar</button>}
                      <button type="button" className="danger" disabled={saving} onClick={() => void deleteCardPurchaseWithInstallments(exp)}>Excluir</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {futureCardPurchases.length > 0 && (
        <details className="finance-panel" style={{ marginTop: '1rem' }}>
          <summary>
            <strong>Parcelas futuras do hotel ({futureCardPurchases.length}) · {formatBRL(summary.futureHotelCardInstallments)}</strong>
          </summary>
          <div className="finance-table-wrap">
            <table className="finance-table">
              <thead>
                <tr>
                  <th>Competência</th>
                  <th>Categoria</th>
                  <th>Motivo / parcela</th>
                  <th className="numeric">Valor</th>
                  <th>Ações</th>
                </tr>
              </thead>
              <tbody>
                {futureCardPurchases.map(({ exp, compDate }) => (
                  <tr key={exp.id}>
                    <td>{dateLabel(compDate)}</td>
                    <td><strong>{exp.category}</strong></td>
                    <td>{exp.note || '—'}</td>
                    <td className="numeric">{formatBRL(exp.plannedAmount)}</td>
                    <td>
                      <div className="finance-row-actions">
                        {onEditExpense && <button type="button" disabled={saving} onClick={() => onEditExpense(exp.id)}>Editar</button>}
                        <button type="button" className="danger" disabled={saving} onClick={() => void deleteCardPurchaseWithInstallments(exp)}>Excluir</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>

    {hasLegacy && (
      <details className="finance-panel">
        <summary>
          <strong>Histórico de faturas antigas (modelo anterior · {legacyStatements.length} fatura(s){legacyCandidates.length ? ` · ${legacyCandidates.length} compra(s) sem fatura` : ''})</strong>
        </summary>
        <p className="finance-form-hint">
          Registros criados antes da simplificação do cartão permanecem preservados aqui para manter os saldos históricos intactos.
        </p>
        {legacyStatements.map((statement) => {
          const pendingAmount = cardStatementPending(data, statement);
          const breakdown = cardStatementBreakdown(data, statement);
          const displayTotal = statement.payment?.amount ?? pendingAmount;
          const isPaying = payingLegacy === statement.id;
          const draftTotal = Number(billAmountDraft || 0);
          const draftDiffCents = financeCents(draftTotal) - financeCents(pendingAmount);
          const draftUnder = isPaying && Number.isFinite(draftTotal) && draftTotal > 0 && draftDiffCents < 0;

          return <details key={statement.id} className="finance-panel" open={!statement.payment}>
            <summary>
              <strong>{statement.cardCategory} · {formatBRL(displayTotal)}</strong>
              {breakdown.personalAmount > 0 && ` (Hotel ${formatBRL(breakdown.hotelAmount)} + Pessoal ${formatBRL(breakdown.personalAmount)})`}
              {' · '}vence {dateLabel(statement.dueDate)} · {statement.payment ? 'Quitada' : statement.dueDate < today ? 'Vencida' : 'Em aberto'}
            </summary>
            <ul>{Object.keys(statement.originalDueDates).map((id) => {
              const expense = data.expenses[id];
              const personal = expense ? isPersonalExpense(expense) : false;
              return <li key={id}>
                {expense ? (
                  <>
                    {personal && <span className="finance-badge-personal">Uso pessoal</span>}{' '}
                    {[dateLabel(expenseRegistrationDate(data, expense)), expense.category, expense.note, formatBRL(expense.plannedAmount)].filter(Boolean).join(' · ')}
                  </>
                ) : 'Compra indisponível'}
              </li>;
            })}</ul>
            {statement.payment ? <div className="finance-heading-actions">
              <span>
                Pagamento total de <strong>{formatBRL(displayTotal)}</strong> em {dateLabel(statement.payment.date)} · {WALLET_LABELS[statement.payment.wallet]}
              </span>
              <button type="button" className="finance-button finance-button-soft" disabled={saving} onClick={() => {
                if (window.confirm('Remover este pagamento e reabrir a fatura antiga?')) {
                  void onCommit((current) => reopenCardStatement(current, statement, new Date().toISOString()), 'Fatura antiga reaberta.');
                }
              }}>Reabrir fatura</button>
            </div> : isPaying ? <form data-guard-unsaved className="finance-settings-form" onSubmit={(event) => void payLegacy(event, statement, pendingAmount)}>
              <label className="finance-field">
                <span>Valor total pago (R$) *</span>
                <input type="number" step="0.01" min="0.01" required value={billAmountDraft} onChange={(event) => setBillAmountDraft(event.target.value)} />
              </label>
              <label className="finance-field">
                <span>Data efetiva do pagamento</span>
                <DateInput name="date" required max={today} defaultValue={statement.dueDate <= today ? statement.dueDate : today} />
              </label>
              <label className="finance-field">
                <span>Carteira</span>
                <select name="wallet"><option value="bank">Banco</option><option value="cash">Cofre</option></select>
              </label>
              <div className="finance-heading-actions">
                <button className="finance-button finance-button-primary" disabled={saving || !Number.isFinite(draftTotal) || draftTotal <= 0 || draftUnder}>
                  Registrar pagamento
                </button>
                <button type="button" className="finance-button finance-button-soft" disabled={saving} onClick={() => { setPayingLegacy(''); setBillAmountDraft(''); }}>
                  Cancelar
                </button>
              </div>
            </form> : <div className="finance-heading-actions">
              <button type="button" className="finance-button finance-button-primary" disabled={saving} onClick={() => { setPayingLegacy(statement.id); setBillAmountDraft(pendingAmount.toFixed(2)); }}>
                Registrar pagamento da fatura
              </button>
              <button type="button" className="finance-button finance-button-soft" disabled={saving} onClick={() => {
                if (window.confirm('Desagrupar esta fatura antiga?')) {
                  void onCommit((current) => ungroupCardStatement(current, statement.id, new Date().toISOString()), 'Fatura antiga desagrupada.');
                }
              }}>Desagrupar</button>
            </div>}
          </details>;
        })}
        {legacyCandidates.length > 0 && (
          <p className="finance-form-hint">
            Há {legacyCandidates.length} compra(s) antiga(s) de cartão ({formatBRL(legacyCandidates.reduce((s, e) => s + cardPurchasePending(e), 0))}) sem fatura vinculada. Você pode editá-las na aba Despesas.
          </p>
        )}
      </details>
    )}
  </>;
}
