import { useMemo, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { pb } from '../../config/pocketbase';
import type { FinanceData } from '../../types/finance';
import { FLOAT_AMOUNT, type CashOut } from '../../types/reception';
import {
  configureVaultCutoff,
  confirmEnvelopeReceipt,
  confirmSangriaIntoVault,
  derivePendingSangrias,
  deriveShiftEnvelopes,
  recordVaultDrawerTransfer,
  removeVaultDrawerTransfer,
  reopenEnvelopeReceipt,
  vaultBalancesAtDate,
  type DerivedShiftEnvelope,
} from '../../services/cashEnvelopes';
import { balancesAtDate } from '../../services/financeAnalytics';
import { financeDateLabel } from '../../services/financePayments';
import { formatBRL as money } from '../../services/money';
import { DateInput } from '../ui/DateInput';
import { FinanceMetric as Metric } from './FinanceMetric';

const parseMoney = (value: string) => {
  const cleaned = value.trim().replace(/\./g, '').replace(',', '.');
  return Number(cleaned);
};

export function CashEnvelopesPanel({
  data,
  today,
  saving,
  onCommit,
  onEditCashOut,
}: {
  data: FinanceData;
  today: string;
  saving: boolean;
  onCommit: (update: (current: FinanceData) => FinanceData, message: string) => Promise<boolean>;
  onEditCashOut: (cashOutId: string) => void;
}) {
  const navigate = useNavigate();
  const [setupOpen, setSetupOpen] = useState(!data.vaultConfig);
  const [cutoffDate, setCutoffDate] = useState(data.vaultConfig?.cutoffDate ?? today);
  const [openingVault, setOpeningVault] = useState(() => {
    if (data.vaultConfig) return String(data.vaultConfig.openingVaultBalance);
    const currentCash = balancesAtDate(data, today).cash;
    return String(Math.max(0, Math.round((currentCash - FLOAT_AMOUNT) * 100) / 100));
  });
  const [openingReception, setOpeningReception] = useState(
    String(data.vaultConfig?.openingReceptionBalance ?? FLOAT_AMOUNT),
  );
  const [alignBookCash, setAlignBookCash] = useState(false);

  const [countedDrafts, setCountedDrafts] = useState<Record<string, string>>({});
  const [dateDrafts, setDateDrafts] = useState<Record<string, string>>({});
  const [diffNoteDrafts, setDiffNoteDrafts] = useState<Record<string, string>>({});
  const [localError, setLocalError] = useState('');

  const [transferDir, setTransferDir] = useState<'vault_to_reception' | 'reception_to_vault'>('vault_to_reception');
  const [transferAmount, setTransferAmount] = useState('');
  const [transferDate, setTransferDate] = useState(today);
  const [transferNote, setTransferNote] = useState('');

  const summary = useMemo(() => vaultBalancesAtDate(data, today, today), [data, today]);
  const allEnvelopes = useMemo(() => deriveShiftEnvelopes(data, today, { includeConfirmed: true }), [data, today]);
  const pendingEnvelopes = useMemo(() => allEnvelopes.filter((item) => item.status === 'pending'), [allEnvelopes]);
  const todayEnvelopes = useMemo(() => allEnvelopes.filter((item) => item.status === 'open_today'), [allEnvelopes]);
  const confirmedEnvelopes = useMemo(() => allEnvelopes.filter((item) => item.status === 'confirmed'), [allEnvelopes]);
  const pendingSangrias = useMemo(() => derivePendingSangrias(data), [data]);
  const manualTransfers = useMemo(
    () => Object.values(data.vaultTransfers ?? {})
      .filter((item) => item.sourceKind === 'manual')
      .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt)),
    [data.vaultTransfers],
  );

  async function saveCutoff(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLocalError('');
    const vaultVal = Number(openingVault);
    const receptionVal = Number(openingReception);
    if (!Number.isFinite(vaultVal) || !Number.isFinite(receptionVal) || receptionVal < 0) {
      setLocalError('Informe valores numéricos válidos para Cofre e Recepção.');
      return;
    }
    const ok = await onCommit(
      (current) => configureVaultCutoff(current, {
        cutoffDate,
        openingVaultBalance: vaultVal,
        openingReceptionBalance: receptionVal,
        alignBookCash,
      }, new Date().toISOString()),
      'Separação entre Cofre e Caixa da recepção configurada.',
    );
    if (ok) setSetupOpen(false);
  }

  async function handleConfirmSangria(item: CashOut) {
    setLocalError('');
    const actor = pb.authStore.record?.id || 'admin';
    await onCommit(
      (current) => confirmSangriaIntoVault(current, item, actor, today, new Date().toISOString()),
      `Sangria de ${money(item.amount)} (${item.attendant}) confirmada e guardada no Cofre.`,
    );
  }

  async function handleConfirmEnvelope(event: FormEvent<HTMLFormElement>, envelope: DerivedShiftEnvelope) {
    event.preventDefault();
    setLocalError('');
    const rawCounted = countedDrafts[envelope.id] ?? envelope.expectedCash.toFixed(2).replace('.', ',');
    const countedCash = parseMoney(rawCounted);
    if (!Number.isFinite(countedCash) || countedCash < 0) {
      setLocalError('Informe um valor contado válido para o envelope.');
      return;
    }
    const confirmDate = dateDrafts[envelope.id] ?? today;
    const differenceNote = (diffNoteDrafts[envelope.id] ?? '').trim();
    const diff = Math.round((countedCash - envelope.expectedCash) * 100) / 100;
    if (diff !== 0 && !differenceNote) {
      setLocalError('Informe o motivo da diferença entre o valor esperado e o valor contado no envelope.');
      return;
    }
    const actor = pb.authStore.record?.id || 'admin';
    const ok = await onCommit(
      (current) => confirmEnvelopeReceipt(current, {
        envelope,
        countedCash,
        confirmDate,
        differenceNote,
        checkedCashOutIds: envelope.expenseCashOuts.map((co) => co.id),
        confirmedBy: actor,
      }, new Date().toISOString()),
      `Envelope de ${financeDateLabel(envelope.date)} (${envelope.attendant}) conferido e guardado no Cofre.`,
    );
    if (ok) {
      setCountedDrafts((prev) => { const next = { ...prev }; delete next[envelope.id]; return next; });
      setDiffNoteDrafts((prev) => { const next = { ...prev }; delete next[envelope.id]; return next; });
    }
  }

  async function handleManualTransfer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLocalError('');
    const amount = Number(transferAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      setLocalError('Informe um valor maior que zero.');
      return;
    }
    const ok = await onCommit(
      (current) => recordVaultDrawerTransfer(current, {
        id: crypto.randomUUID(),
        date: transferDate,
        direction: transferDir,
        amount,
        note: transferNote,
      }, new Date().toISOString()),
      'Movimento entre Cofre e Caixa físico da recepção registrado.',
    );
    if (ok) {
      setTransferAmount('');
      setTransferNote('');
    }
  }

  function renderEnvelopeCard(envelope: DerivedShiftEnvelope) {
    const rawCounted = countedDrafts[envelope.id] ?? envelope.expectedCash.toFixed(2).replace('.', ',');
    const countedNum = parseMoney(rawCounted);
    const diff = Number.isFinite(countedNum) ? Math.round((countedNum - envelope.expectedCash) * 100) / 100 : 0;
    const confirmDate = dateDrafts[envelope.id] ?? today;
    const isConfirmed = envelope.status === 'confirmed';

    return (
      <details key={envelope.id} className="finance-panel finance-envelope-card" open={envelope.status === 'pending'}>
        <summary>
          <strong>
            {financeDateLabel(envelope.date)} · {envelope.attendant}
          </strong>
          {' · '}
          {isConfirmed ? (
            <span>
              Guardado no Cofre: <strong>{money(envelope.receipt?.countedCash ?? envelope.expectedCash)}</strong>
              {envelope.receipt?.difference ? ` (diferença ${envelope.receipt.difference > 0 ? '+' : ''}${money(envelope.receipt.difference)})` : ''}
            </span>
          ) : (
            <span>
              {envelope.hasReceiptsOnly
                ? `Somente notinhas (${envelope.expenseCashOuts.length})`
                : `Esperado no envelope: ${money(envelope.expectedCash)}`}
              {envelope.expenseCashOuts.length > 0 && !envelope.hasReceiptsOnly ? ` · ${envelope.expenseCashOuts.length} notinha(s)` : ''}
              {envelope.floatDeficit > 0 ? ` · Troco desfalcado em ${money(envelope.floatDeficit)}` : ''}
            </span>
          )}
        </summary>

        <div className="finance-envelope-body">
          <div className="finance-envelope-stats">
            <div><small>Entrou em dinheiro</small><strong>{money(envelope.cashIn)}</strong></div>
            <div><small>Notinhas (saídas)</small><strong>− {money(envelope.totalExpenseOut)}</strong></div>
            <div><small>Sangrias antecipadas</small><strong>− {money(envelope.totalSangrias)}</strong></div>
            <div><small>Esperado no envelope</small><strong>{money(envelope.expectedCash)}</strong></div>
          </div>

          {envelope.floatDeficit > 0 && (
            <p className="finance-form-hint">
              Atenção: as saídas deste plantão superaram as entradas em dinheiro em <strong>{money(envelope.floatDeficit)}</strong>, reduzindo o troco padrão de {money(FLOAT_AMOUNT)}. Se você repôs dinheiro do Cofre na gaveta, registre em “Reposição de troco” abaixo.
            </p>
          )}

          <div className="finance-envelope-receipts">
            <h3>Notinhas dentro do envelope ({envelope.expenseCashOuts.length})</h3>
            {envelope.expenseCashOuts.length === 0 ? (
              <p className="finance-empty-inline">Nenhuma saída de caixa registrada neste plantão.</p>
            ) : (
              <div className="finance-table-wrap">
                <table className="finance-table">
                  <thead>
                    <tr>
                      <th>Motivo</th>
                      <th>Observação</th>
                      <th className="numeric">Valor</th>
                      <th>Estoque / Ações</th>
                    </tr>
                  </thead>
                  <tbody>
                    {envelope.expenseCashOuts.map((co) => (
                      <tr key={co.id}>
                        <td><strong>{co.reason}</strong></td>
                        <td>{co.note || '—'}</td>
                        <td className="numeric">{money(co.amount)}</td>
                        <td>
                          <div className="finance-row-actions">
                            <button type="button" onClick={() => onEditCashOut(co.id)}>Editar notinha</button>
                            {co.linkedInvoiceId ? (
                              <span className="finance-badge-ok">✓ Estoque vinculado</span>
                            ) : (
                              <button
                                type="button"
                                className="finance-button finance-button-soft"
                                onClick={() => navigate(`/estoque?vincularSaida=${encodeURIComponent(co.id)}`)}
                              >
                                Lançar produtos no estoque
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {isConfirmed ? (
            <div className="finance-heading-actions">
              <span>
                Conferido em {financeDateLabel(envelope.receipt!.confirmedAt.slice(0, 10))} · Guardado no Cofre: <strong>{money(envelope.receipt!.countedCash)}</strong>
                {envelope.receipt?.differenceNote ? ` · Motivo da diferença: ${envelope.receipt.differenceNote}` : ''}
              </span>
              <button
                type="button"
                className="finance-button finance-button-soft"
                disabled={saving}
                onClick={() => {
                  if (window.confirm('Desfazer a conferência deste envelope? O valor volta a aparecer como pendente na recepção até ser conferido novamente.')) {
                    void onCommit((current) => reopenEnvelopeReceipt(current, envelope.id), 'Conferência do envelope desfeita.');
                  }
                }}
              >
                Desfazer conferência
              </button>
            </div>
          ) : (
            <form className="finance-settings-form" onSubmit={(event) => void handleConfirmEnvelope(event, envelope)}>
              <label className="finance-field">
                <span>Valor contado no envelope (R$)</span>
                <input
                  inputMode="decimal"
                  required
                  value={rawCounted}
                  onChange={(event) => setCountedDrafts((prev) => ({ ...prev, [envelope.id]: event.target.value }))}
                />
              </label>
              <label className="finance-field">
                <span>Data em que guardou no Cofre</span>
                <DateInput
                  name={`confirmDate-${envelope.id}`}
                  required
                  min={envelope.date}
                  max={today}
                  value={confirmDate}
                  onValueChange={(value) => setDateDrafts((prev) => ({ ...prev, [envelope.id]: value }))}
                />
              </label>
              {diff !== 0 && (
                <label className="finance-field finance-field-wide">
                  <span>
                    Diferença detectada ({diff > 0 ? `+${money(diff)} sobra` : `${money(diff)} falta`}) — informe o motivo *
                  </span>
                  <input
                    required
                    maxLength={240}
                    placeholder="Ex.: notinha de mercado de R$ 5 não lançada ou quebra de caixa"
                    value={diffNoteDrafts[envelope.id] ?? ''}
                    onChange={(event) => setDiffNoteDrafts((prev) => ({ ...prev, [envelope.id]: event.target.value }))}
                  />
                </label>
              )}
              <div className="finance-heading-actions">
                <button type="submit" className="finance-button finance-button-primary" disabled={saving}>
                  {countedNum > 0
                    ? `Confirmar e guardar ${money(Math.max(0, countedNum))} no Cofre`
                    : 'Confirmar conferência das notinhas'}
                </button>
              </div>
            </form>
          )}
        </div>
      </details>
    );
  }

  return (
    <>
      {localError && <div className="finance-alert" role="alert">{localError}</div>}

      <section className="finance-panel">
        <div className="finance-panel-heading">
          <div>
            <h2>Cofre e Envelopes da Recepção</h2>
            <p>
              Os envelopes são detectados automaticamente a partir dos movimentos de cada plantonista — mesmo sem clicar em “Encerrar turno”.
              O dinheiro só entra no saldo do <strong>Cofre</strong> quando você confere e confirma aqui.
            </p>
          </div>
          <button type="button" className="finance-button finance-button-soft" onClick={() => setSetupOpen((v) => !v)}>
            {data.vaultConfig ? (setupOpen ? 'Fechar data de corte' : `Data de corte: ${financeDateLabel(data.vaultConfig.cutoffDate)}`) : 'Configurar separação Cofre × Recepção'}
          </button>
        </div>

        <div className="finance-metrics finance-metrics-four">
          <Metric
            label="Saldo no Cofre"
            value={money(summary.vault)}
            tone="gold"
            negative={summary.vault < 0}
            detail={summary.configured ? `Conferido e guardado desde ${financeDateLabel(summary.cutoffDate)}` : 'Configure a data de corte para separar da recepção'}
            help="Dinheiro sob responsabilidade da gerência já conferido e guardado no cofre, descontando pagamentos feitos pelo cofre e depósitos no banco."
          />
          <Metric
            label="Envelopes a conferir"
            value={money(summary.pendingEnvelopesCash)}
            tone={summary.pendingEnvelopesCount > 0 ? 'coral' : 'green'}
            detail={`${summary.pendingEnvelopesCount} envelope(s) aguardando conferência`}
            help="Dinheiro excedente acima de R$ 300 de plantões anteriores já encerrados que ainda está nos envelopes aguardando sua conferência."
          />
          <Metric
            label="Sangrias a confirmar"
            value={money(summary.pendingSangriasCash)}
            tone={summary.pendingSangriasCount > 0 ? 'navy' : 'gray'}
            detail={`${summary.pendingSangriasCount} recolhimento(s) antecipado(s)`}
            help="Dinheiro recolhido por segurança durante o plantão (Recolhido pela Gerência) aguardando sua confirmação de entrada no Cofre."
          />
          <Metric
            label="Recepção + Envelopes"
            value={money(summary.configured ? summary.receptionTotal : summary.pendingEnvelopesCash + summary.pendingSangriasCash)}
            tone="blue"
            detail={summary.configured ? `Estimativa na gaveta: ${money(summary.estimatedDrawer)}` : 'Ative a data de corte para separar a gaveta'}
            help="Total em espécie ainda fora do Cofre (troco da gaveta + movimento do turno atual + envelopes e sangrias pendentes). Cofre + Recepção = Dinheiro total do hotel."
          />
        </div>

        {setupOpen && (
          <form className="finance-settings-form finance-vault-setup" onSubmit={(event) => void saveCutoff(event)}>
            <p className="finance-form-hint finance-field-wide">
              <strong>Implantação segura sem mexer no histórico passado:</strong> informe a partir de qual data o ERP deve separar o <strong>Cofre</strong> do <strong>Caixa físico da recepção</strong>, junto com o dinheiro real existente em cada um no início dessa data.
            </p>
            <label className="finance-field">
              <span>Data de início da separação *</span>
              <DateInput name="cutoffDate" required max={today} value={cutoffDate} onValueChange={setCutoffDate} />
            </label>
            <label className="finance-field">
              <span>Saldo real no Cofre nesta data (R$) *</span>
              <input type="number" step="0.01" required value={openingVault} onChange={(event) => setOpeningVault(event.target.value)} />
            </label>
            <label className="finance-field">
              <span>Dinheiro na recepção / envelopes nesta data (R$) *</span>
              <input type="number" min="0" step="0.01" required value={openingReception} onChange={(event) => setOpeningReception(event.target.value)} />
            </label>
            <label className="finance-confirm-date">
              <input type="checkbox" checked={alignBookCash} onChange={(event) => setAlignBookCash(event.target.checked)} />
              Alinhar o saldo total histórico do sistema à soma contada (Cofre + Recepção) criando um ajuste histórico transparente na véspera
            </label>
            <div className="finance-heading-actions">
              <button type="submit" className="finance-button finance-button-primary" disabled={saving}>Salvar separação do Cofre</button>
              {data.vaultConfig && <button type="button" className="finance-button finance-button-soft" onClick={() => setSetupOpen(false)}>Cancelar</button>}
            </div>
          </form>
        )}
      </section>

      {pendingSangrias.length > 0 && (
        <section className="finance-panel">
          <div className="finance-panel-heading">
            <div>
              <h2>Sangrias antecipadas aguardando entrada no Cofre ({pendingSangrias.length})</h2>
              <p>Valores recolhidos durante o plantão por segurança (“Recolhido pela Gerência”). Confirme após guardar no Cofre.</p>
            </div>
          </div>
          <div className="finance-table-wrap">
            <table className="finance-table">
              <thead>
                <tr><th>Data</th><th>Plantonista</th><th>Observação</th><th className="numeric">Valor</th><th>Ação</th></tr>
              </thead>
              <tbody>
                {pendingSangrias.map((item) => (
                  <tr key={item.id}>
                    <td>{financeDateLabel(item.date)}</td>
                    <td><strong>{item.attendant}</strong></td>
                    <td>{item.note || '—'}</td>
                    <td className="numeric"><strong>{money(item.amount)}</strong></td>
                    <td>
                      <button type="button" className="finance-button finance-button-primary" disabled={saving} onClick={() => void handleConfirmSangria(item)}>
                        Confirmar e guardar no Cofre
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="finance-panel">
        <div className="finance-panel-heading">
          <div>
            <h2>Envelopes aguardando conferência ({pendingEnvelopes.length})</h2>
            <p>Confira o dinheiro e as notinhas de cada envelope. Se alguma notinha for compra de estoque, clique em “Lançar produtos no estoque” para entrar os itens sem duplicar despesa.</p>
          </div>
        </div>
        {pendingEnvelopes.length === 0 ? (
          <p className="finance-empty-inline">Nenhum envelope de dias anteriores pendente de conferência.</p>
        ) : (
          pendingEnvelopes.map(renderEnvelopeCard)
        )}
      </section>

      {todayEnvelopes.length > 0 && (
        <section className="finance-panel">
          <div className="finance-panel-heading">
            <div>
              <h2>Plantão de hoje em andamento ({todayEnvelopes.length})</h2>
              <p>Turnos da data operacional atual ({financeDateLabel(today)}). Você pode acompanhar ou conferir antecipadamente se o turno já encerrou.</p>
            </div>
          </div>
          {todayEnvelopes.map(renderEnvelopeCard)}
        </section>
      )}

      <section className="finance-panel">
        <div className="finance-panel-heading">
          <div>
            <h2>Reposição de troco / movimento manual (Cofre ↔ Recepção)</h2>
            <p>Use quando você tirar dinheiro do Cofre para repor o troco de R$ 300,00 na recepção (ou registrar uma entrada manual no Cofre vinda da gaveta).</p>
          </div>
        </div>
        <form className="finance-settings-form" onSubmit={(event) => void handleManualTransfer(event)}>
          <label className="finance-field">
            <span>Direção</span>
            <select value={transferDir} onChange={(event) => setTransferDir(event.target.value as 'vault_to_reception' | 'reception_to_vault')}>
              <option value="vault_to_reception">Cofre → Caixa da recepção (repor troco)</option>
              <option value="reception_to_vault">Caixa da recepção → Cofre (recolhimento avulso)</option>
            </select>
          </label>
          <label className="finance-field">
            <span>Data</span>
            <DateInput name="vaultTransferDate" required max={today} value={transferDate} onValueChange={setTransferDate} />
          </label>
          <label className="finance-field">
            <span>Valor (R$)</span>
            <input type="number" min="0.01" step="0.01" required value={transferAmount} onChange={(event) => setTransferAmount(event.target.value)} placeholder="0,00" />
          </label>
          <label className="finance-field">
            <span>Observação *</span>
            <input required maxLength={200} value={transferNote} onChange={(event) => setTransferNote(event.target.value)} placeholder="Ex.: reposição de troco para plantão" />
          </label>
          <div className="finance-heading-actions">
            <button type="submit" className="finance-button finance-button-dark" disabled={saving}>Registrar movimento</button>
          </div>
        </form>
        {manualTransfers.length > 0 && (
          <div className="finance-table-wrap">
            <table className="finance-table">
              <thead><tr><th>Data</th><th>Movimento</th><th>Observação</th><th className="numeric">Valor</th><th>Ação</th></tr></thead>
              <tbody>
                {manualTransfers.map((item) => (
                  <tr key={item.id}>
                    <td>{financeDateLabel(item.date)}</td>
                    <td>{item.direction === 'vault_to_reception' ? 'Cofre → Recepção' : 'Recepção → Cofre'}</td>
                    <td>{item.note}</td>
                    <td className="numeric">{money(item.amount)}</td>
                    <td>
                      <button
                        type="button"
                        className="danger"
                        disabled={saving}
                        onClick={() => {
                          if (window.confirm('Excluir este movimento entre Cofre e Recepção?')) {
                            void onCommit((current) => removeVaultDrawerTransfer(current, item.id), 'Movimento removido.');
                          }
                        }}
                      >
                        Excluir
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {confirmedEnvelopes.length > 0 && (
        <details className="finance-panel">
          <summary>Histórico de envelopes já conferidos ({confirmedEnvelopes.length})</summary>
          <div className="finance-envelope-history">{confirmedEnvelopes.map(renderEnvelopeCard)}</div>
        </details>
      )}
    </>
  );
}
