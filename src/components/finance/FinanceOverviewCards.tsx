import { FinanceMetric as Metric } from './FinanceMetric';
import type { financeOverview } from '../../services/financeOverview';
import { vaultBalancesAtDate } from '../../services/cashEnvelopes';
import { financeDateLabel } from '../../services/financePayments';
import { formatBRL as money } from '../../services/money';
import { oyoClosingAt, oyoEstimatedPosition, type OyoClosingRecords } from '../../services/oyoReconciliation';
import type { FinanceData } from '../../types/finance';

export function FinanceOverviewCards({ data, overview, closings, oyoReadError, onOpenEnvelopes }: {
  data: FinanceData;
  overview: ReturnType<typeof financeOverview>;
  closings: OyoClosingRecords | null;
  oyoReadError: string;
  onOpenEnvelopes?: () => void;
}) {
  const closing = closings && !oyoReadError ? oyoClosingAt(closings, overview.asOf) : null;
  const simulated = closing ? oyoEstimatedPosition(data, closing, overview.asOf) : null;
  const reference = closing ? `RECOM ${closing.month.split('-').reverse().join('/')}`
    : oyoReadError ? 'Consulta indisponível' : closings ? 'Sem RECOM de referência' : 'Carregando RECOM';
  const cutoff = financeDateLabel(overview.asOf);
  const vaultSummary = vaultBalancesAtDate(data, overview.asOf, overview.asOf);
  const pendingVaultCount = vaultSummary.pendingEnvelopesCount + vaultSummary.pendingSangriasCount;
  return <div className="finance-overview-cards" role="group" aria-label="Indicadores de recebimentos, vendas e saldos">
    <section className="finance-summary-section" aria-labelledby="overview-cash-heading">
      <h2 id="overview-cash-heading">Recebimentos e despesas</h2>
      <div className="finance-metrics">
        <Metric label="Entrou em dinheiro" value={money(overview.incomingCash)} tone="green" detail="Recebimentos em espécie no período"
          help="Soma os pagamentos em espécie (recepção e cofre) e os repasses da OYO em dinheiro no período. Depósitos entre cofre e banco são movimentos internos." />
        <Metric label="Entrou em cartão" value={money(overview.cardGross)} tone="blue" detail={`${money(overview.cardNet)} após taxas registradas`}
          help="Soma crédito e débito na data registrada do recebimento. A linha de baixo mostra o valor líquido após as taxas da máquina registradas. A data de crédito pode diferir no extrato." />
        <Metric label="Despesas do hotel" value={money(overview.expenses)} tone="coral" detail={`${money(overview.expensesPaid)} pagos direto${overview.hotelCardPurchases ? ` · ${money(overview.hotelCardPurchases)} no cartão` : ''}`}
          help="Soma os custos operacionais reais do hotel: despesas diretas, folha e compras/parcelas do hotel no cartão (divididas por parcela). Pagamentos de faturas e retiradas pessoais ficam separados abaixo." />
      </div>
    </section>
    <section className="finance-summary-section" aria-labelledby="overview-card-personal-heading">
      <h2 id="overview-card-personal-heading">Cartões e gastos pessoais</h2>
      <div className="finance-metrics">
        <Metric
          label="Pagamentos de cartão (Caixa)"
          value={money(overview.cardPaymentsPaid)}
          tone="navy"
          detail={overview.hotelCardPurchases > 0 ? `Compras do hotel no cartão: ${money(overview.hotelCardPurchases)}` : 'Saída do Banco/Cofre com cartões'}
          help="Total pago em faturas de cartão saindo do Banco ou Cofre no período. Já reduz o saldo das carteiras, sem contar duas vezes nas despesas operacionais do hotel."
        />
        <Metric
          label="Uso pessoal estimado (Cartão)"
          value={money(overview.cardPersonalEstimated)}
          tone={overview.cardPersonalEstimated > 0 ? 'coral' : 'green'}
          detail={
            overview.cardNetDifference < 0
              ? `Compras superaram pagamentos em ${money(Math.abs(overview.cardNetDifference))}`
              : 'Pagamentos de cartão − compras do hotel'
          }
          help="Diferença positiva entre o total pago em cartões e as compras do hotel registradas no cartão no período. No gráfico de Gastos Pessoais, o acumulado de vários meses elimina o descompasso do fechamento das faturas."
        />
        <Metric
          label="Gastos pessoais totais (estimado)"
          value={money(overview.personalEstimatedTotal)}
          tone={overview.personalEstimatedTotal > 0 ? 'gold' : 'gray'}
          detail={`Retiradas diretas ${money(overview.personalPaid)} + Cartão ${money(overview.cardPersonalEstimated)}`}
          help="Soma as retiradas e gastos pessoais pagos diretamente pelo Banco/Cofre com a estimativa de consumo familiar nos cartões pagos pelo hotel."
        />
      </div>
    </section>
    <section className="finance-summary-section" aria-labelledby="overview-sales-heading">
      <h2 id="overview-sales-heading">Vendas do período</h2>
      <div className="finance-metrics">
        <Metric label="Geladeira" value={money(overview.sales.geladeira)} tone="navy" detail="Inclui vendas a cobrar no checkout"
          help="Soma as vendas da Geladeira e do frigobar pela data da venda, inclusive as que aguardam pagamento, e as bebidas lançadas como adicionais. Um pagamento posterior da mesma venda entra apenas nos recebimentos." />
        <Metric label="Café da manhã" value={money(overview.sales.breakfast)} tone="gold" detail="Recebimentos identificados como café"
          help="Soma os cafés registrados separadamente nos recebimentos, inclusive os pré-pagos que pertencem ao hotel. Café incluído em uma diária sem preço separado segue no valor da hospedagem." />
        <Metric label="Extras" value={money(overview.sales.extras)} tone="gray" detail="Adicionais registrados nas hospedagens"
          help="Soma os recebimentos identificados como extras, incluindo cama ou colchão adicional, hóspede extra e alterações de entrada ou saída. Geladeira e café têm totais próprios." />
      </div>
    </section>
    <section className="finance-summary-section" aria-labelledby="overview-breakfast-heading">
      <h2 id="overview-breakfast-heading">Resultado do café da manhã</h2>
      <div className="finance-metrics">
        <Metric label="Receita atribuída ao café" value={money(overview.sales.breakfast)} tone="gold" detail="Recebimentos registrados como café"
          help="Soma os recebimentos e pré-pagos classificados como café da manhã no período." />
        <Metric label="Custo do café" value={money(overview.costs.breakfast)} tone="coral" detail="Compras de suprimentos e pagamentos à I9"
          help="Considera compras de mercado registradas para o estoque de café da manhã pela data da compra, além dos pagamentos efetivamente lançados para a empresa I9 no período." />
        <Metric label="Lucro do café" value={money(overview.profit.breakfast)} tone={overview.profit.breakfast < 0 ? 'coral' : 'green'} negative={overview.profit.breakfast < 0}
          detail="Receita atribuída menos custo registrado" help="Diferença entre a receita atribuída ao café da manhã e os custos de suprimentos e pagamentos à I9." />
      </div>
    </section>
    <section className="finance-summary-section" aria-labelledby="overview-oyo-heading">
      <h2 id="overview-oyo-heading">Acerto com a OYO</h2>
      <div className="finance-metrics finance-metrics-four">
        <Metric label="Taxas OYO recebidas no hotel" value={money(overview.counterFees)} tone="gold" detail="Taxas cobradas no balcão no período"
          help="Soma as taxas que pertencem à OYO e foram recebidas pelo hotel no período. O acerto com a OYO registra a compensação. As taxas pagas diretamente à OYO ficam fora deste total." />
        <Metric label="Pré-pagos recebidos pela OYO" value={money(overview.prepaid)} tone="blue" detail="Parte que pertence ao hotel"
          help="Soma a parte do hotel nos pagamentos que hóspedes fizeram diretamente à OYO no período, excluídas as taxas da própria OYO." />
        <Metric label="Dívida oficial com a OYO" value={closing ? money(Math.max(0, -closing.balance)) : '—'} tone="coral"
          detail={closing && closing.balance > 0 ? `${reference} · ${money(closing.balance)} a receber` : reference}
          help={`Valor a pagar informado na última RECOM com competência encerrada até ${cutoff}. Quando a RECOM indica crédito do hotel, a dívida é zero e o crédito aparece abaixo.`} />
        <Metric label="Dívida simulada com a OYO" value={simulated ? money(Math.max(0, -simulated.balance)) : '—'} tone="navy"
          detail={simulated ? simulated.balance > 0 ? `${money(simulated.balance)} a receber na simulação` : `${money(simulated.prepaid)} em pré-pagos após a RECOM` : reference}
          help={`Parte da RECOM e considera os movimentos ainda fora do fechamento até ${cutoff}. Pré-pagos do hotel e pagamentos à OYO reduzem a dívida. Repasses já recebidos e despesas compensadas reduzem o crédito que o hotel tem na OYO.`} />
      </div>
    </section>
    <section className="finance-summary-section" aria-labelledby="overview-balances-heading">
      <h2 id="overview-balances-heading">Saldos acumulados</h2>
      <div className={`finance-metrics ${vaultSummary.configured ? '' : 'finance-metrics-two'}`}>
        <Metric
          label="Cofre acumulado"
          value={money(vaultSummary.configured ? vaultSummary.vault : overview.balances.cash)}
          detail={vaultSummary.configured ? `Cofre conferido até ${cutoff}` : `Cofre até ${cutoff}${pendingVaultCount ? ` · ${pendingVaultCount} envelope(s)/sangria(s) a conferir` : ''}`}
          tone="gold"
          negative={(vaultSummary.configured ? vaultSummary.vault : overview.balances.cash) < 0}
          onOpen={onOpenEnvelopes}
          actionLabel={onOpenEnvelopes ? 'Conferir envelopes' : undefined}
          help="Saldo guardado no Cofre sob responsabilidade da gerência, incluindo recolhimentos confirmados, pagamentos feitos pelo cofre, ajustes e depósitos no banco."
        />
        {vaultSummary.configured && (
          <Metric
            label="Recepção e envelopes"
            value={money(vaultSummary.receptionTotal)}
            detail={`${vaultSummary.pendingEnvelopesCount} envelope(s) (${money(vaultSummary.pendingEnvelopesCash)})${vaultSummary.pendingSangriasCount ? ` · ${vaultSummary.pendingSangriasCount} sangria(s)` : ''}`}
            tone={pendingVaultCount > 0 ? 'coral' : 'blue'}
            onOpen={onOpenEnvelopes}
            actionLabel={onOpenEnvelopes ? 'Abrir conferência' : undefined}
            help="Dinheiro ainda fora do Cofre: troco da gaveta da recepção, movimento do turno aberto e envelopes/sangrias aguardando sua conferência."
          />
        )}
        <Metric label="Banco acumulado" value={money(overview.balances.bank)} detail={`Carteira Banco até ${cutoff}`} tone="navy" negative={overview.balances.bank < 0}
          help="Saldo inicial mais entradas, menos saídas, com transferências da carteira Banco. O cálculo inclui o histórico anterior ao início do período e usa as datas lançadas no ERP." />
      </div>
    </section>
  </div>;
}
