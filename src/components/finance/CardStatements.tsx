import { useState, type FormEvent } from 'react';
import {
  isPersonalExpense,
  WALLET_LABELS,
  type CardStatement,
  type CreditCardConfig,
  type FinanceData,
} from '../../types/finance';
import {
  cardPurchasePending,
  cardStatementBreakdown,
  cardStatementPending,
  expenseRegistrationDate,
  groupCardPurchases,
  payCardStatement,
  reopenCardStatement,
  unassignedCardPurchases,
  ungroupCardStatement,
} from '../../services/cardStatements';
import {
  archiveCreditCard,
  cardDisplayCategory,
  findCreditCard,
  listAllCreditCards,
  statementDueDateForPurchase,
  upsertCreditCard,
} from '../../services/creditCards';
import { financeCents } from '../../services/financePayments';
import { formatBRL } from '../../services/money';
import { DateInput } from '../ui/DateInput';

const dateLabel = (date: string) => date.split('-').reverse().join('/');

export function CardStatements({ data, month, today, saving, onCommit }: {
  data: FinanceData;
  month: string;
  today: string;
  saving: boolean;
  onCommit: (update: (current: FinanceData) => FinanceData, message: string) => Promise<boolean>;
}) {
  const [card, setCard] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [paying, setPaying] = useState('');
  const [billAmountDraft, setBillAmountDraft] = useState('');

  // Card management form state
  const [editingCard, setEditingCard] = useState<CreditCardConfig | null>(null);
  const [cardBank, setCardBank] = useState('');
  const [cardHolder, setCardHolder] = useState('');
  const [closingDay, setClosingDay] = useState('20');
  const [dueDay, setDueDay] = useState('28');
  const [mixedPersonal, setMixedPersonal] = useState(true);
  const [cardFormOpen, setCardFormOpen] = useState(false);

  const registeredCards = listAllCreditCards(data, { includeArchived: true });
  const candidates = unassignedCardPurchases(data);
  const candidateCards = [...new Set(candidates.map((expense) => expense.cardCategory!))].sort();
  const purchases = candidates
    .filter((expense) => expense.cardCategory === card)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const selectedPurchases = purchases.filter((expense) => selected.includes(expense.id));
  const selectedAmount = selectedPurchases.reduce((sum, expense) => sum + financeCents(cardPurchasePending(expense)), 0) / 100;
  const statements = Object.values(data.cardStatements ?? {})
    .filter((statement) => !statement.payment || statement.payment.date.startsWith(month) || statement.dueDate.startsWith(month))
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));

  function openNewCardForm() {
    setEditingCard(null);
    setCardBank('');
    setCardHolder('');
    setClosingDay('20');
    setDueDay('28');
    setMixedPersonal(true);
    setCardFormOpen(true);
  }

  function openEditCardForm(item: CreditCardConfig) {
    setEditingCard(item);
    setCardBank(item.bank);
    setCardHolder(item.holder);
    setClosingDay(String(item.closingDay));
    setDueDay(String(item.dueDay));
    setMixedPersonal(Boolean(item.mixedPersonal));
    setCardFormOpen(true);
  }

  async function saveCard(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const saved = await onCommit(
      (current) => upsertCreditCard(current, {
        id: editingCard?.id,
        bank: cardBank,
        holder: cardHolder,
        closingDay: Number(closingDay),
        dueDay: Number(dueDay),
        mixedPersonal,
      }, new Date().toISOString()),
      editingCard ? 'Configuração do cartão atualizada.' : 'Cartão cadastrado com dia de fechamento e vencimento.',
    );
    if (saved) {
      setCardFormOpen(false);
      setEditingCard(null);
    }
  }

  function selectCandidateCard(nextCard: string) {
    setCard(nextCard);
    setSelected([]);
    const cfg = findCreditCard(data, nextCard);
    const firstPurchase = candidates
      .filter((expense) => expense.cardCategory === nextCard)
      .sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0];
    if (cfg && firstPurchase) {
      try {
        setDueDate(statementDueDateForPurchase(cfg, expenseRegistrationDate(data, firstPurchase)));
      } catch {
        setDueDate('');
      }
    } else {
      setDueDate('');
    }
  }

  async function group(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || selectedAmount <= 0) return;
    const input = {
      id: crypto.randomUUID(),
      cardCategory: card,
      dueDate,
      expenseIds: selectedPurchases.map((expense) => expense.id),
      expectedAmount: selectedAmount,
    };
    const saved = await onCommit(
      (current) => groupCardPurchases(current, input, new Date().toISOString()),
      'Fatura criada com o vencimento informado.',
    );
    if (saved) { setSelected([]); setCard(''); setDueDate(''); }
  }

  async function pay(event: FormEvent<HTMLFormElement>, statement: CardStatement, hotelPending: number) {
    event.preventDefault();
    if (saving) return;
    const form = new FormData(event.currentTarget);
    const totalBill = Number(billAmountDraft || hotelPending);
    const wallet = form.get('wallet') === 'cash' ? 'cash' as const : 'bank' as const;
    const paymentDate = String(form.get('date'));
    const hasPersonalDiff = financeCents(totalBill) > financeCents(hotelPending);
    const saved = await onCommit(
      (current) => payCardStatement(
        current,
        statement.id,
        {
          amount: totalBill,
          totalBillAmount: totalBill,
          date: paymentDate,
          wallet,
        },
        new Date().toISOString(),
      ),
      hasPersonalDiff
        ? 'Fatura quitada! Compras do hotel baixadas e diferença registrada como Retirada / Uso pessoal.'
        : 'Pagamento da fatura registrado e compras quitadas.',
    );
    if (saved) {
      setPaying('');
      setBillAmountDraft('');
    }
  }

  return <>
    <section className="finance-panel">
      <div className="finance-panel-heading">
        <div>
          <h2>Cartões cadastrados</h2>
          <p>
            Configure fechamento e vencimento de cada cartão aqui (fora das categorias de despesa). Durante o mês, lance apenas as compras do hotel; ao pagar a fatura abaixo, qualquer valor acima das compras do hotel entra automaticamente como <strong>Retirada / Uso pessoal</strong>.
          </p>
        </div>
        <button type="button" className="finance-button finance-button-dark" disabled={saving} onClick={openNewCardForm}>
          + Novo cartão
        </button>
      </div>

      {cardFormOpen && (
        <form data-guard-unsaved className="finance-settings-form finance-vault-setup" onSubmit={(event) => void saveCard(event)}>
          <label className="finance-field">
            <span>Banco / bandeira *</span>
            <input required maxLength={30} value={cardBank} onChange={(event) => setCardBank(event.target.value)} placeholder="Ex.: Nubank, Itaú, Inter" />
          </label>
          <label className="finance-field">
            <span>Titular *</span>
            <input required maxLength={30} value={cardHolder} onChange={(event) => setCardHolder(event.target.value)} placeholder="Ex.: Fabrício" />
          </label>
          <label className="finance-field">
            <span>Dia de fechamento (1–31) *</span>
            <input type="number" min="1" max="31" required value={closingDay} onChange={(event) => setClosingDay(event.target.value)} />
          </label>
          <label className="finance-field">
            <span>Dia de vencimento (1–31) *</span>
            <input type="number" min="1" max="31" required value={dueDay} onChange={(event) => setDueDay(event.target.value)} />
          </label>
          <label className="finance-confirm-date">
            <input type="checkbox" checked={mixedPersonal} onChange={(event) => setMixedPersonal(event.target.checked)} />
            Este cartão também é usado para gastos pessoais (permitir fechar fatura com diferença em Retirada / Uso pessoal)
          </label>
          <div className="finance-heading-actions">
            <button type="submit" className="finance-button finance-button-primary" disabled={saving}>
              {editingCard ? 'Salvar cartão' : 'Cadastrar cartão'}
            </button>
            <button type="button" className="finance-button finance-button-soft" disabled={saving} onClick={() => { setCardFormOpen(false); setEditingCard(null); }}>
              Cancelar
            </button>
          </div>
        </form>
      )}

      {registeredCards.length === 0 ? (
        <p className="finance-empty-inline">Nenhum cartão cadastrado ainda. Clique em “+ Novo cartão” para informar fechamento e vencimento.</p>
      ) : (
        <div className="finance-table-wrap">
          <table className="finance-table">
            <thead>
              <tr>
                <th>Cartão</th>
                <th>Fechamento</th>
                <th>Vencimento</th>
                <th>Perfil de uso</th>
                <th>Ações</th>
              </tr>
            </thead>
            <tbody>
              {registeredCards.map((item) => {
                const isLegacy = item.id.startsWith('legacy:');
                return (
                  <tr key={item.id}>
                    <td>
                      <strong>{cardDisplayCategory(item)}</strong>
                      {isLegacy && <small>Cartão antigo: clique em Configurar para definir fechamento e vencimento exatos</small>}
                      {item.active === false && <small>Arquivado</small>}
                    </td>
                    <td>Dia {item.closingDay}</td>
                    <td>Dia {item.dueDay}</td>
                    <td>
                      <span className={item.mixedPersonal ? 'finance-badge-personal' : 'finance-badge-ok'}>
                        {item.mixedPersonal ? 'Hotel + Pessoal' : 'Somente Hotel'}
                      </span>
                    </td>
                    <td>
                      <div className="finance-row-actions">
                        <button type="button" disabled={saving} onClick={() => openEditCardForm(item)}>
                          {isLegacy ? 'Configurar' : 'Editar'}
                        </button>
                        {!isLegacy && (
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => void onCommit(
                              (current) => archiveCreditCard(current, item.id, item.active === false, new Date().toISOString()),
                              item.active === false ? 'Cartão reativado.' : 'Cartão arquivado (histórico preservado).',
                            )}
                          >
                            {item.active === false ? 'Reativar' : 'Arquivar'}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>

    <section className="finance-panel">
      <div className="finance-panel-heading"><div><h2>Compras sem fatura</h2><p>Compras antigas ou sem vencimento definido aguardando agrupamento em uma fatura.</p></div></div>
      {candidateCards.length === 0 ? <p className="finance-empty-inline">Nenhuma compra no cartão aguardando agrupamento.</p> : <form data-guard-unsaved onSubmit={(event) => void group(event)}>
        <div className="finance-settings-form">
          <label className="finance-field"><span>Cartão</span><select required value={card} onChange={(event) => selectCandidateCard(event.target.value)}>
            <option value="">Selecione o cartão</option>{candidateCards.map((name) => <option key={name}>{name}</option>)}
          </select></label>
          <label className="finance-field"><span>Vencimento da fatura</span><DateInput name="dueDate" required value={dueDate} onValueChange={setDueDate} /></label>
        </div>
        {purchases.length > 0 && <div className="finance-table-wrap"><table className="finance-table">
          <thead><tr><th><input type="checkbox" aria-label="Selecionar todas as compras" checked={selectedPurchases.length === purchases.length}
            onChange={(event) => setSelected(event.target.checked ? purchases.map((expense) => expense.id) : [])} /></th><th>Data registrada</th><th>Compra</th><th className="numeric">Em aberto</th></tr></thead>
          <tbody>{purchases.map((expense) => <tr key={expense.id}><td><input type="checkbox" aria-label={'Selecionar ' + (expense.note || expense.category)}
            checked={selected.includes(expense.id)} onChange={(event) => setSelected((current) => event.target.checked ? [...current, expense.id] : current.filter((id) => id !== expense.id))} /></td>
            <td>{dateLabel(expenseRegistrationDate(data, expense))}</td><td>{expense.category}<small>{expense.note}</small></td><td className="numeric">{formatBRL(cardPurchasePending(expense))}</td></tr>)}</tbody>
        </table></div>}
        <div className="finance-heading-actions"><strong>{selectedPurchases.length} compra(s) · {formatBRL(selectedAmount)}</strong>
          <button className="finance-button finance-button-primary" disabled={saving || selectedAmount <= 0}>Criar fatura</button></div>
      </form>}
    </section>

    <section className="finance-panel">
      <div className="finance-panel-heading"><div><h2>Faturas</h2><p>Faturas em aberto e faturas quitadas com vencimento ou pagamento no mês selecionado. Ao pagar, informe o valor total do extrato — a diferença acima das compras do hotel vai automaticamente para Retirada / Uso pessoal.</p></div></div>
      {statements.length === 0 && <p className="finance-empty-inline">Nenhuma fatura para exibir.</p>}
      {statements.map((statement) => {
        const pendingAmount = cardStatementPending(data, statement);
        const breakdown = cardStatementBreakdown(data, statement);
        const displayTotal = statement.payment?.amount ?? pendingAmount;
        const isPaying = paying === statement.id;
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
              {breakdown.personalAmount > 0 && ` (Hotel ${formatBRL(breakdown.hotelAmount)} · Retirada/Uso pessoal ${formatBRL(breakdown.personalAmount)})`}
            </span>
            <button type="button" className="finance-button finance-button-soft" disabled={saving} onClick={() => {
              if (window.confirm('Remover este registro de pagamento e reabrir a fatura? As compras vinculadas voltarão a ficar em aberto e eventual diferença de uso pessoal será removida.')) {
                void onCommit((current) => reopenCardStatement(current, statement, new Date().toISOString()), 'Pagamento corrigido. Fatura reaberta.');
              }
            }}>Reabrir fatura</button>
          </div> : isPaying ? <form data-guard-unsaved className="finance-settings-form" onSubmit={(event) => void pay(event, statement, pendingAmount)}>
            <label className="finance-field">
              <span>Valor total pago na fatura (extrato) (R$) *</span>
              <input
                type="number"
                step="0.01"
                min="0.01"
                required
                value={billAmountDraft}
                onChange={(event) => setBillAmountDraft(event.target.value)}
              />
            </label>
            <label className="finance-field">
              <span>Data efetiva do pagamento</span>
              <DateInput name="date" required max={today} defaultValue={statement.dueDate <= today ? statement.dueDate : today} />
            </label>
            <label className="finance-field">
              <span>Carteira utilizada</span>
              <select name="wallet"><option value="bank">Banco</option><option value="cash">Cofre</option></select>
            </label>
            <div className="finance-bill-preview">
              <div><small>Compras do hotel na fatura</small><strong>{formatBRL(pendingAmount)}</strong></div>
              <div>
                <small>{draftUnder ? 'Atenção: fatura menor que compras!' : 'Diferença → Retirada / Uso pessoal'}</small>
                <strong style={draftUnder ? { color: '#b42336' } : draftDiffCents > 0 ? { color: '#7e22ce' } : undefined}>
                  {draftUnder ? formatBRL(draftDiffCents / 100) : formatBRL(Math.max(0, draftDiffCents) / 100)}
                </strong>
              </div>
              <div><small>Total que sairá do Banco/Cofre</small><strong>{formatBRL(Number.isFinite(draftTotal) ? draftTotal : 0)}</strong></div>
            </div>
            {draftUnder && (
              <p className="finance-alert finance-field-wide" role="alert">
                O valor da fatura está abaixo das compras do hotel agrupadas ({formatBRL(pendingAmount)}). Confira se existe lançamento duplicado, compra na fatura errada ou estorno antes de pagar.
              </p>
            )}
            <div className="finance-heading-actions">
              <button className="finance-button finance-button-primary" disabled={saving || !Number.isFinite(draftTotal) || draftTotal <= 0 || draftUnder}>
                Registrar pagamento de {formatBRL(Number.isFinite(draftTotal) ? draftTotal : pendingAmount)}
              </button>
              <button type="button" className="finance-button finance-button-soft" disabled={saving} onClick={() => { setPaying(''); setBillAmountDraft(''); }}>
                Cancelar
              </button>
            </div>
          </form> : <div className="finance-heading-actions">
            <button
              type="button"
              className="finance-button finance-button-primary"
              disabled={saving}
              onClick={() => {
                setPaying(statement.id);
                setBillAmountDraft(pendingAmount.toFixed(2));
              }}
            >
              Registrar pagamento da fatura
            </button>
            <button type="button" className="finance-button finance-button-soft" disabled={saving} onClick={() => {
              if (window.confirm('Desagrupar esta fatura e devolver suas compras à lista sem fatura?')) {
                void onCommit((current) => ungroupCardStatement(current, statement.id, new Date().toISOString()), 'Compras devolvidas à lista sem fatura.');
              }
            }}>Desagrupar</button>
          </div>}
        </details>;
      })}
    </section>
  </>;
}
