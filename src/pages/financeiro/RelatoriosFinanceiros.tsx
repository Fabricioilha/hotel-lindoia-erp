import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ChartEditorModal } from '../../components/finance/ChartEditorModal';
import { ChartTemplatePickerModal } from '../../components/finance/ChartTemplatePickerModal';
import { CustomizableChartCard } from '../../components/finance/CustomizableChartCard';
import { FinanceMetric, FinanceMetricSkeleton } from '../../components/finance/FinanceMetric';
import { FinanceOverviewCards } from '../../components/finance/FinanceOverviewCards';
import { DateInput } from '../../components/ui/DateInput';
import type { CustomReportContext } from '../../services/customReportEngine';
import { exportCsv } from '../../services/financeCsv';
import type { FinanceRange } from '../../services/financeOverview';
import { financeDateKeyFromTimestamp, financeDateLabel, financeMonthRange, isFinanceDateKey, type FinanceGranularity } from '../../services/financePayments';
import { financeReport, previousReportMonth, previousReportRange, reportChange, reportDays, reportOccupancy, shiftReportDay, type ReportMode } from '../../services/financeReports';
import { subscribeFinance } from '../../services/financeStore';
import { subscribeRoomDirectory } from '../../services/housekeepingStore';
import { formatBRL as money } from '../../services/money';
import { oyoClosingAt, subscribeOyoClosings, type OyoClosingRecords } from '../../services/oyoReconciliation';
import { db, onValue, ref } from '../../services/pocketbaseRealtime';
import { subscribeReceptionRooms } from '../../services/receptionStore';
import {
  createDefaultConfig,
  requiredSourcesForDashboard,
  resetReportDashboards,
  saveReportDashboards,
  subscribeReportDashboards,
} from '../../services/reportDashboardStore';
import type { CleaningTask } from '../../types/cleaning';
import type { FinanceData } from '../../types/finance';
import type { FrigobarSale } from '../../types/frigobar';
import type { HousekeepingRoom, RoomCleaningLog } from '../../types/housekeeping';
import type { StockMovement, StockProduct } from '../../types/inventory';
import type { OutputRecord } from '../../types/outputs';
import type { ReceptionRoom } from '../../types/reception';
import type { ChartWidgetConfig, ReportDashboardsConfig } from '../../types/reportCharts';
import './financeiro.css';
import './relatorios.css';

const MAX_DAILY_DAYS = 92;
const pct = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });
const rangeLabel = ({ from, to }: FinanceRange) => `${financeDateLabel(from)} a ${financeDateLabel(to)}`;
const sameRange = (a: FinanceRange, b: FinanceRange) => a.from === b.from && a.to === b.to;

const iconPaths = {
  revenue: 'M3 17l6-6 4 4 7-8M15 7h5v5',
  result: 'M12 3v18m4-13H9.5a2.5 2.5 0 000 5h5a2.5 2.5 0 010 5H7',
  expense: 'M4 7h16M4 12h16M4 17h10m3-1 2 2 3-4',
  download: 'M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4',
  print: 'M6 9V3h12v6M6 17H4V9h16v8h-2M6 14h12v7H6zM17 12h.01',
  calendar: 'M4 6h16v14H4zM4 10h16M8 3v5m8-5v5',
  plus: 'M12 5v14M5 12h14',
};

function ReportIcon({ name }: { name: keyof typeof iconPaths }) {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={iconPaths[name]} /></svg>;
}

function Segments<T extends string>({ label, options, value, onChange }: {
  label: string; options: { id: T; label: string; disabled?: boolean }[]; value: T | ''; onChange: (id: T) => void;
}) {
  return <div className="report-segments inline-flex flex-wrap items-center gap-1 rounded-xl p-1" role="group" aria-label={label}>
    {options.map((option) => <button key={option.id} type="button" aria-pressed={value === option.id} disabled={option.disabled}
      title={option.disabled ? `A visão diária está disponível para intervalos de até ${MAX_DAILY_DAYS} dias.` : undefined}
      onClick={() => onChange(option.id)}>{option.label}</button>)}
  </div>;
}

function CustomPeriod({ range, onChange }: { range: FinanceRange; onChange: (next: FinanceRange) => void }) {
  const [draft, setDraft] = useState(range);
  const [error, setError] = useState('');
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!isFinanceDateKey(draft.from) || !isFinanceDateKey(draft.to) || draft.from < '1900-01-01' || draft.from > draft.to) {
      setError('Confira as datas. A data inicial deve vir antes da data final ou coincidir com ela.');
      return;
    }
    onChange(draft);
  }
  return <form className="report-custom-period flex flex-wrap items-end gap-3" onSubmit={submit} aria-label="Período personalizado">
    <label className="finance-month"><span>Data inicial</span><DateInput name="reportFrom" value={draft.from} min="1900-01-01" onValueChange={(from) => setDraft((current) => ({ ...current, from }))} required /></label>
    <label className="finance-month"><span>Data final</span><DateInput name="reportTo" value={draft.to} min={draft.from || '1900-01-01'} onValueChange={(to) => setDraft((current) => ({ ...current, to }))} required /></label>
    <button type="submit" className="report-button report-button-primary">Aplicar período</button>
    {error && <p className="finance-alert w-full" role="alert">{error}</p>}
  </form>;
}

function ChartSkeleton({ donut = false, rows }: { donut?: boolean; rows?: number }) {
  return <div className="report-surface report-chart-card min-w-0 rounded-2xl border p-4 shadow-sm sm:p-6" aria-hidden="true">
    <span className="report-skeleton h-5 w-40 rounded" /><span className="report-skeleton mt-2 h-3 w-3/4 rounded" />
    {rows ? <div className="report-skeleton-breakdown mt-6 grid gap-3">{Array.from({ length: rows }, (_, index) => <span className="report-skeleton h-4 rounded" key={index} />)}</div>
      : donut ? <><div className="report-donut-plot"><span className="report-skeleton report-skeleton-ring" /></div>
      <div className="grid gap-3">{Array.from({ length: 6 }, (_, index) => <span className="report-skeleton h-4 rounded" key={index} />)}</div></>
      : <div className="report-skeleton-plot" />}
  </div>;
}

function metricTrend(change: number | null, comparison: string, { lessIsBetter = false } = {}) {
  const direction = change === null || change === 0 ? 'flat' : change > 0 ? 'up' : 'down';
  const sentiment = direction === 'flat' ? 'neutral' : (direction === 'up') !== lessIsBetter ? 'good' : 'bad';
  return { direction, sentiment, comparison, value: change === null ? 'Sem base' : `${change > 0 ? '+' : ''}${pct.format(change)}%` } as const;
}

function makeUid(prefix: string): string {
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${rand}`;
}

export function RelatoriosFinanceiros() {
  const today = financeDateKeyFromTimestamp(new Date().toISOString());
  const [params, setParams] = useSearchParams();
  const [data, setData] = useState<FinanceData | null>(null);
  const [error, setError] = useState('');
  const [rooms, setRooms] = useState<Record<string, HousekeepingRoom> | null>(null);
  const [receptionRooms, setReceptionRooms] = useState<Record<string, ReceptionRoom> | null>(null);
  const [closings, setClosings] = useState<OyoClosingRecords | null>(null);
  const [oyoReadError, setOyoReadError] = useState('');
  const [customOpen, setCustomOpen] = useState(false);

  // Dashboards & customizable chart state
  const [dashConfig, setDashConfig] = useState<ReportDashboardsConfig>(() => createDefaultConfig());
  const [activeTabId, setActiveTabId] = useState<string>('');
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
  const [editingWidget, setEditingWidget] = useState<{ widget: ChartWidgetConfig; isNew: boolean } | null>(null);
  const [newTabOpen, setNewTabOpen] = useState(false);
  const [newTabName, setNewTabName] = useState('');
  const [renamingTab, setRenamingTab] = useState(false);
  const [renameTabDraft, setRenameTabDraft] = useState('');
  const [savingNotice, setSavingNotice] = useState('');
  const [savingError, setSavingError] = useState('');

  // On-demand operational datasets (loaded only when active dashboard or editor uses them)
  const [cleaningTasks, setCleaningTasks] = useState<Record<string, CleaningTask>>({});
  const [cleaningLogs, setCleaningLogs] = useState<Record<string, RoomCleaningLog>>({});
  const [frigobarSales, setFrigobarSales] = useState<Record<string, FrigobarSale>>({});
  const [inventoryProducts, setInventoryProducts] = useState<Record<string, StockProduct>>({});
  const [inventoryMovements, setInventoryMovements] = useState<Record<string, StockMovement>>({});
  const [stockOutputs, setStockOutputs] = useState<Record<string, OutputRecord>>({});

  useEffect(() => {
    return subscribeReportDashboards(
      (cfg) => setDashConfig(cfg),
      () => undefined,
    );
  }, []);

  const currentDashboard = useMemo(() => {
    const requested = activeTabId || params.get('painel') || dashConfig.activeDashboardId;
    return dashConfig.dashboards.find((d) => d.id === requested) ?? dashConfig.dashboards[0];
  }, [activeTabId, params, dashConfig]);

  const editorOpen = Boolean(editingWidget);
  const neededSources = useMemo(() => requiredSourcesForDashboard(currentDashboard), [currentDashboard]);
  const needCleaning = editorOpen || neededSources.has('cleaning');
  const needCleaningLogs = editorOpen || neededSources.has('cleaningLogs');
  const needFrigobar = editorOpen || neededSources.has('frigobar');
  const needInventory = editorOpen || neededSources.has('inventory');
  const needOutputs = editorOpen || neededSources.has('outputs');

  useEffect(() => {
    if (!needCleaning) return;
    return onValue(ref(db, 'erp_geral/limpeza/tasks'), (snap) => setCleaningTasks(snap.val() ?? {}), () => undefined);
  }, [needCleaning]);

  useEffect(() => {
    if (!needCleaningLogs) return;
    return onValue(ref(db, 'erp_geral/quartos/cleaningLogs'), (snap) => setCleaningLogs(snap.val() ?? {}), () => undefined);
  }, [needCleaningLogs]);

  useEffect(() => {
    if (!needFrigobar) return;
    return onValue(ref(db, 'erp_geral/frigobar/operations/sales'), (snap) => setFrigobarSales(snap.val() ?? {}), () => undefined);
  }, [needFrigobar]);

  useEffect(() => {
    if (!needInventory) return;
    const stopP = onValue(ref(db, 'erp_geral/estoque/products'), (snap) => setInventoryProducts(snap.val() ?? {}), () => undefined);
    const stopM = onValue(ref(db, 'erp_geral/estoque/movements'), (snap) => setInventoryMovements(snap.val() ?? {}), () => undefined);
    return () => { stopP(); stopM(); };
  }, [needInventory]);

  useEffect(() => {
    if (!needOutputs) return;
    return onValue(ref(db, 'erp_geral/saidas/records'), (snap) => setStockOutputs(snap.val() ?? {}), () => undefined);
  }, [needOutputs]);

  const month = financeMonthRange(today.slice(0, 7));
  const presets = [
    { id: 'current', label: 'Mês atual', range: month },
    { id: 'previous', label: 'Mês anterior', range: previousReportMonth(today) },
    { id: 'quarter', label: 'Últimos 90 dias', range: { from: shiftReportDay(today, -89), to: today } },
  ];
  const from = params.get('de') ?? '';
  const to = params.get('ate') ?? '';
  const validParamRange = isFinanceDateKey(from) && isFinanceDateKey(to) && from >= '1900-01-01' && from <= to;
  const rangeFrom = validParamRange ? from : month.from;
  const rangeTo = validParamRange ? to : month.to;
  const range = { from: rangeFrom, to: rangeTo };

  // Carregamento por janela temporal alinhada ao início do mês (usa finance_monthly_summaries para saldos anteriores).
  const effectiveWindowTo = range.to < today ? range.to : today;
  const windowComparison = previousReportRange({ from: range.from, to: effectiveWindowTo });
  const earliestWindowDate = windowComparison && windowComparison.range.from < range.from ? windowComparison.range.from : range.from;
  let windowFrom = `${earliestWindowDate.slice(0, 7)}-01`;
  let windowTo = range.to > today ? range.to : today;

  // Expande janela se algum gráfico do painel ativo usar período próprio fora da faixa global
  for (const w of currentDashboard?.widgets ?? []) {
    if (w.periodOverride?.enabled && w.periodOverride.from <= w.periodOverride.to) {
      const ovComp = previousReportRange({ from: w.periodOverride.from, to: w.periodOverride.to });
      const ovStart = `${(ovComp?.range.from ?? w.periodOverride.from).slice(0, 7)}-01`;
      if (ovStart < windowFrom) windowFrom = ovStart;
      if (w.periodOverride.to > windowTo) windowTo = w.periodOverride.to;
    }
  }
  if (closings) {
    const closing = oyoClosingAt(closings, effectiveWindowTo);
    if (closing) {
      const nextMonthDate = new Date(`${closing.month}-01T00:00:00Z`);
      nextMonthDate.setUTCMonth(nextMonthDate.getUTCMonth() + 1);
      const oyoFrom = nextMonthDate.toISOString().slice(0, 10);
      if (oyoFrom < windowFrom) windowFrom = oyoFrom;
    }
  }

  useEffect(() => {
    return subscribeFinance(
      (next) => { setData(next); setError(''); },
      (cause) => setError(cause.message),
      { includeAudit: false, periodRange: { from: windowFrom, to: windowTo } },
    );
  }, [windowFrom, windowTo]);

  useEffect(() => {
    const stops = [
      subscribeRoomDirectory(setRooms, () => undefined),
      subscribeReceptionRooms(setReceptionRooms, () => undefined),
      subscribeOyoClosings((next) => { setClosings(next); setOyoReadError(''); },
        () => setOyoReadError('Não foi possível consultar os fechamentos da OYO.')),
    ];
    return () => stops.forEach((stop) => stop());
  }, []);

  const preset = presets.find((option) => sameRange(range, option.range));
  const mode: ReportMode = params.get('visao') === 'caixa' ? 'cash' : 'performance';
  const cash = mode === 'cash';
  const canShowDaily = reportDays(range) <= MAX_DAILY_DAYS;
  const grouping = params.get('agrupar');
  const granularity: FinanceGranularity = !canShowDaily || grouping === 'mes' || (grouping !== 'dia' && reportDays(range) > 31) ? 'month' : 'day';
  const report = useMemo(() => data ? financeReport(data, { from: range.from, to: range.to }, today, granularity) : null, [data, range.from, range.to, today, granularity]);
  const roomNumbers = useMemo(() => rooms && receptionRooms ? new Set([...Object.values(rooms), ...Object.values(receptionRooms)].map(({ number }) => number.trim()).filter(Boolean)) : null, [rooms, receptionRooms]);
  const occupancy = useMemo(() => data && report && roomNumbers ? reportOccupancy(data, roomNumbers, report.effective) : null, [data, report, roomNumbers]);
  const previousOccupancy = useMemo(() => data && report?.comparison && roomNumbers ? reportOccupancy(data, roomNumbers, report.comparison.range) : null, [data, report, roomNumbers]);
  const comparisonLabel = report?.comparison?.label ?? 'Sem período comparável';
  const current = report?.current;
  const previous = report?.previous;
  const overview = current?.overview;
  const categories = (cash ? overview?.expenseCategories : current?.registeredCategories) ?? [];
  const revenueAmount = cash ? overview?.received : current?.revenue;
  const previousRevenue = cash ? previous?.overview.received : previous?.revenue;
  const resultAmount = cash ? current?.cashResult : current?.profit;
  const previousResult = cash ? previous?.cashResult : previous?.profit;
  const expenseAmount = cash ? overview?.expensesPaid : overview?.expenses;
  const previousExpenses = cash ? previous?.overview.expensesPaid : previous?.overview.expenses;

  const customContext: CustomReportContext | null = useMemo(() => {
    if (!data) return null;
    return {
      data,
      range: { from: rangeFrom, to: rangeTo },
      today,
      granularity,
      roomNumbers,
      cleaningTasks,
      cleaningLogs,
      frigobarSales,
      inventoryProducts,
      inventoryMovements,
      stockOutputs,
    };
  }, [data, rangeFrom, rangeTo, today, granularity, roomNumbers, cleaningTasks, cleaningLogs, frigobarSales, inventoryProducts, inventoryMovements, stockOutputs]);

  async function persistConfig(next: ReportDashboardsConfig, feedback: string) {
    setDashConfig(next);
    setSavingError('');
    try {
      await saveReportDashboards(next);
      setSavingNotice(feedback);
      window.setTimeout(() => setSavingNotice((cur) => (cur === feedback ? '' : cur)), 3200);
    } catch (cause) {
      setSavingError(cause instanceof Error ? cause.message : 'Não foi possível salvar a personalização dos gráficos.');
    }
  }

  function updateCurrentWidgets(updater: (widgets: ChartWidgetConfig[]) => ChartWidgetConfig[], feedback: string) {
    if (!currentDashboard) return;
    const next: ReportDashboardsConfig = {
      ...dashConfig,
      activeDashboardId: currentDashboard.id,
      dashboards: dashConfig.dashboards.map((d) => (d.id === currentDashboard.id ? { ...d, widgets: updater(d.widgets) } : d)),
    };
    void persistConfig(next, feedback);
  }

  function selectDashboardTab(id: string) {
    setActiveTabId(id);
    setRenamingTab(false);
    setParams((cur) => { const q = new URLSearchParams(cur); q.set('painel', id); return q; }, { replace: true });
  }

  function handleSaveWidget(saved: ChartWidgetConfig) {
    if (editingWidget?.isNew) {
      updateCurrentWidgets((list) => [...list, saved], 'Novo gráfico adicionado e sincronizado.');
    } else {
      updateCurrentWidgets((list) => list.map((w) => (w.id === saved.id ? saved : w)), 'Alterações do gráfico salvas e sincronizadas.');
    }
    setEditingWidget(null);
  }

  function handleDuplicateWidget(widget: ChartWidgetConfig) {
    const copy: ChartWidgetConfig = {
      ...structuredClone(widget),
      id: makeUid('w'),
      title: `${widget.title} (cópia)`,
    };
    updateCurrentWidgets((list) => {
      const idx = list.findIndex((w) => w.id === widget.id);
      if (idx === -1) return [...list, copy];
      const next = [...list];
      next.splice(idx + 1, 0, copy);
      return next;
    }, 'Gráfico duplicado.');
  }

  function handleDeleteWidget(widget: ChartWidgetConfig) {
    if (!window.confirm(`Remover o gráfico "${widget.title}" deste painel?`)) return;
    updateCurrentWidgets((list) => list.filter((w) => w.id !== widget.id), 'Gráfico removido.');
  }

  function handleMoveWidget(widgetId: string, direction: -1 | 1) {
    updateCurrentWidgets((list) => {
      const idx = list.findIndex((w) => w.id === widgetId);
      const target = idx + direction;
      if (idx === -1 || target < 0 || target >= list.length) return list;
      const next = [...list];
      const [item] = next.splice(idx, 1);
      next.splice(target, 0, item);
      return next;
    }, 'Ordem dos gráficos atualizada.');
  }

  function handleCreateTab(event: FormEvent) {
    event.preventDefault();
    const name = newTabName.trim();
    if (!name) return;
    const id = makeUid('painel');
    const next: ReportDashboardsConfig = {
      ...dashConfig,
      activeDashboardId: id,
      dashboards: [...dashConfig.dashboards, { id, name: name.slice(0, 60), widgets: [] }],
    };
    setNewTabName('');
    setNewTabOpen(false);
    selectDashboardTab(id);
    void persistConfig(next, `Painel "${name}" criado.`);
  }

  function handleRenameCurrentTab(event: FormEvent) {
    event.preventDefault();
    const name = renameTabDraft.trim();
    if (!name || !currentDashboard) return;
    const next: ReportDashboardsConfig = {
      ...dashConfig,
      dashboards: dashConfig.dashboards.map((d) => (d.id === currentDashboard.id ? { ...d, name: name.slice(0, 60) } : d)),
    };
    setRenamingTab(false);
    void persistConfig(next, 'Nome do painel atualizado.');
  }

  function handleDeleteCurrentTab() {
    if (!currentDashboard || dashConfig.dashboards.length <= 1) return;
    if (!window.confirm(`Excluir o painel "${currentDashboard.name}" e todos os seus gráficos?`)) return;
    const remaining = dashConfig.dashboards.filter((d) => d.id !== currentDashboard.id);
    const nextId = remaining[0].id;
    selectDashboardTab(nextId);
    void persistConfig({ ...dashConfig, activeDashboardId: nextId, dashboards: remaining }, 'Painel excluído.');
  }

  async function handleResetDashboards() {
    if (!window.confirm('Restaurar todos os painéis e gráficos para o modelo padrão do Hotel Lindoia? Suas personalizações serão substituídas.')) return;
    setSavingError('');
    try {
      const fresh = await resetReportDashboards();
      setDashConfig(fresh);
      selectDashboardTab(fresh.dashboards[0].id);
      setSavingNotice('Painéis restaurados para o padrão.');
      window.setTimeout(() => setSavingNotice(''), 3200);
    } catch (cause) {
      setSavingError(cause instanceof Error ? cause.message : 'Não foi possível restaurar os painéis.');
    }
  }

  function changePeriod(next: FinanceRange) {
    setParams((currentParams) => { const query = new URLSearchParams(currentParams); query.set('de', next.from); query.set('ate', next.to); return query; });
    setCustomOpen(false);
  }

  function setReportOption(key: string, value: string) {
    setParams((currentParams) => { const query = new URLSearchParams(currentParams); query.set(key, value); return query; }, { replace: true });
  }

  function download() {
    if (!report || !current) return;
    exportCsv(`hotel-lindoia-relatorio-${mode}-${range.from}-${range.to}.csv`, [
      ['Hotel Lindoia', cash ? 'Movimento de caixa' : 'Desempenho financeiro'],
      ['Período selecionado', range.from, range.to],
      ['Dados até', report.effective.to],
      ['Base de comparação', report.comparison?.range.from ?? '', report.comparison?.range.to ?? ''],
      [],
      ['Indicador', 'Período atual', 'Período anterior'],
      [cash ? 'Entradas em caixa e banco (R$)' : 'Receita total (R$)', revenueAmount ?? '', previousRevenue ?? ''],
      [cash ? 'Resultado de caixa (R$)' : 'Lucro estimado (R$)', resultAmount ?? '', previousResult ?? ''],
      ['Taxa de ocupação (%)', occupancy?.rate ?? '', previousOccupancy?.rate ?? ''],
      [cash ? 'Despesas pagas (R$)' : 'Despesas registradas (R$)', expenseAmount ?? '', previousExpenses ?? ''],
      ['Receita atribuída ao café da manhã (R$)', current.overview.sales.breakfast, report.previous?.overview.sales.breakfast ?? ''],
      ['Custo do café da manhã (R$)', current.overview.costs.breakfast, report.previous?.overview.costs.breakfast ?? ''],
      ['Lucro do café da manhã (R$)', current.overview.profit.breakfast, report.previous?.overview.profit.breakfast ?? ''],
      ['Pagamentos de cartões - caixa (R$)', current.overview.cardPaymentsPaid, report.previous?.overview.cardPaymentsPaid ?? ''],
      ['Compras do hotel no cartão (R$)', current.overview.hotelCardPurchases, report.previous?.overview.hotelCardPurchases ?? ''],
      ['Retiradas pessoais diretas (R$)', current.overview.personalPaid, report.previous?.overview.personalPaid ?? ''],
      ['Uso pessoal estimado no cartão (R$)', current.overview.cardPersonalEstimated, report.previous?.overview.cardPersonalEstimated ?? ''],
      ['Gastos pessoais totais estimados (R$)', current.overview.personalEstimatedTotal, report.previous?.overview.personalEstimatedTotal ?? ''],
      [],
      ['Início', 'Fim', ...(cash ? ['Entradas (R$)', 'Saídas (R$)'] : ['Faturamento (R$)', 'Despesas registradas (R$)'])],
      ...current.points.map((point) => [point.from, point.to, ...(cash ? [point.incoming, point.outgoing] : [point.revenue, point.expenses])]),
      [],
      ['Categoria de despesa', 'Valor (R$)'],
      ...[...categories].sort((a, b) => b.value - a.value).map((row) => [row.label, row.value]),
    ], true);
  }

  return <div className="finance-page cash-flow-page finance-reports-page">
    <header className="finance-header">
      <Link to="/" className="finance-brand"><span className="finance-brand-mark">HL</span><span><strong>Hotel Lindoia</strong><small>GESTÃO FINANCEIRA</small></span></Link>
      <nav aria-label="Módulos financeiros"><Link to="/financeiro/caixa">Fluxo de caixa</Link><Link to="/financeiro/relatorios" className="finance-nav-active" aria-current="page">Relatórios e gráficos</Link></nav>
    </header>
    <main className="finance-content report-content">
      <header className="report-intro flex flex-wrap items-end justify-between gap-5">
        <div>
          <p className="report-kicker">GESTÃO FINANCEIRA & OPERACIONAL</p>
          <h1>Relatórios e gráficos</h1>
          <p>Personalize métricas, cores, tipos de gráfico e painéis para analisar financeiro, OYO, geladeira, café e camareiras.</p>
        </div>
        <div className="report-actions flex flex-wrap items-center gap-2">
          <button type="button" className="report-button report-button-primary" onClick={() => setTemplatePickerOpen(true)}>
            <ReportIcon name="plus" />Novo gráfico
          </button>
          <button type="button" className="report-button" disabled={!report} onClick={() => window.print()}><ReportIcon name="print" />Exportar PDF</button>
          <button type="button" className="report-button" disabled={!report} onClick={download}><ReportIcon name="download" />Exportar CSV</button>
        </div>
      </header>

      <div className="report-surface report-toolbar rounded-2xl border p-3 shadow-sm sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Segments label="Período" value={customOpen ? 'custom' : preset?.id ?? 'custom'}
            options={[...presets, { id: 'custom', label: 'Personalizado' }]} onChange={(id) => {
              if (id === 'custom') setCustomOpen((open) => !open);
              else changePeriod(presets.find((item) => item.id === id)!.range);
            }} />
          <div className="flex flex-wrap items-center gap-2">
            <Segments label="Tipo de resumo" value={mode} options={[{ id: 'performance', label: 'Desempenho' }, { id: 'cash', label: 'Caixa' }]}
              onChange={(value) => setReportOption('visao', value === 'cash' ? 'caixa' : 'desempenho')} />
            <Segments label="Agrupamento do gráfico" value={granularity} options={[{ id: 'day', label: 'Diário', disabled: !canShowDaily }, { id: 'month', label: 'Mensal' }]}
              onChange={(value) => setReportOption('agrupar', value === 'month' ? 'mes' : 'dia')} />
          </div>
        </div>
        {customOpen && <CustomPeriod key={range.from + range.to} range={range} onChange={changePeriod} />}
      </div>

      {/* Dashboard tabs bar */}
      <div className="report-surface custom-dashboards-bar rounded-2xl border p-2.5 shadow-sm">
        <div className="custom-dashboards-tabs" role="tablist" aria-label="Painéis de gráficos">
          {dashConfig.dashboards.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={currentDashboard?.id === tab.id}
              aria-pressed={currentDashboard?.id === tab.id}
              className="custom-dash-tab"
              onClick={() => selectDashboardTab(tab.id)}
            >
              <span>{tab.name}</span>
              <small>{tab.widgets.length}</small>
            </button>
          ))}
          <button
            type="button"
            className="custom-dash-tab custom-dash-tab-add"
            onClick={() => { setNewTabOpen((v) => !v); setRenamingTab(false); }}
          >
            + Novo painel
          </button>
        </div>

        <div className="custom-dashboards-actions">
          <button
            type="button"
            className="custom-icon-btn"
            onClick={() => { setRenameTabDraft(currentDashboard?.name ?? ''); setRenamingTab((v) => !v); setNewTabOpen(false); }}
          >
            Renomear painel
          </button>
          {dashConfig.dashboards.length > 1 && (
            <button type="button" className="custom-icon-btn custom-icon-btn-danger" onClick={handleDeleteCurrentTab}>
              Excluir painel
            </button>
          )}
          <button type="button" className="custom-icon-btn" onClick={() => void handleResetDashboards()}>
            Restaurar padrão
          </button>
        </div>
      </div>

      {newTabOpen && (
        <form className="report-surface custom-inline-bar rounded-xl border p-3" onSubmit={handleCreateTab}>
          <input
            type="text"
            placeholder="Nome do novo painel (ex.: Manutenção & Custos, Análise OYO...)"
            value={newTabName}
            onChange={(e) => setNewTabName(e.target.value)}
            required
          />
          <button type="submit" className="report-button report-button-primary">Criar painel</button>
          <button type="button" className="report-button" onClick={() => setNewTabOpen(false)}>Cancelar</button>
        </form>
      )}

      {renamingTab && (
        <form className="report-surface custom-inline-bar rounded-xl border p-3" onSubmit={handleRenameCurrentTab}>
          <input
            type="text"
            value={renameTabDraft}
            onChange={(e) => setRenameTabDraft(e.target.value)}
            required
          />
          <button type="submit" className="report-button report-button-primary">Salvar nome</button>
          <button type="button" className="report-button" onClick={() => setRenamingTab(false)}>Cancelar</button>
        </form>
      )}

      <div className="report-context flex flex-wrap items-center gap-x-4 gap-y-1" aria-live="polite">
        <span><ReportIcon name="calendar" />{rangeLabel(range)}</span>
        {report && <small>{report.effective.to < report.effective.from ? 'Período futuro' : `Dados até ${financeDateLabel(report.effective.to)}`}</small>}
        {report?.comparison && <small>Comparação com {rangeLabel(report.comparison.range)}</small>}
        {savingNotice && <span className="custom-save-notice">{savingNotice}</span>}
      </div>

      {error && <p className="finance-alert" role="alert">Não foi possível atualizar os lançamentos. {error}</p>}
      {savingError && <p className="finance-alert" role="alert">{savingError}</p>}

      <div className="report-results" aria-busy={!current && !error}>
        {!current && !error && <p className="sr-only" role="status">Carregando relatórios financeiros</p>}
        <section className="report-hero-grid grid gap-3" aria-label="Indicadores do período">
          {!current ? Array.from({ length: cash ? 4 : 3 }, (_, index) => <FinanceMetricSkeleton key={index} />) : <>
            <FinanceMetric label={cash ? 'Entradas em caixa e banco' : 'Receita total'} value={money(revenueAmount ?? 0)} tone="green" icon={<ReportIcon name="revenue" />}
              detail={cash ? 'Recebimentos e repasses da OYO' : 'Pela data do serviço ou lançamento'}
              help={cash ? 'Inclui recebimentos diretos e repasses da OYO nas datas registradas no caixa e banco.' : 'Inclui a parte do hotel nos pré-pagos. As taxas da OYO ficam fora do faturamento do hotel.'}
              trend={metricTrend(reportChange(revenueAmount ?? 0, previousRevenue ?? null), comparisonLabel)} />
            {cash && <FinanceMetric label="Resultado de caixa" value={money(resultAmount ?? 0)} tone="navy" icon={<ReportIcon name="result" />}
              detail="Entradas − saídas + ajustes" negative={(resultAmount ?? 0) < 0}
              help="Diferença entre entradas e saídas em dinheiro e banco, acrescida dos ajustes do cofre."
              trend={metricTrend(reportChange(resultAmount ?? 0, previousResult ?? null), comparisonLabel)} />}
            <FinanceMetric label={cash ? 'Despesas pagas' : 'Despesas registradas'} value={money(expenseAmount ?? 0)} tone="coral" icon={<ReportIcon name="expense" />}
              detail={cash ? 'Inclui compensações da OYO' : 'Compras, contas e folha do período'}
              help={cash ? 'Soma pagamentos de despesas e folha no período, inclusive compensações com retidos da OYO.' : 'Compras no cartão entram na data da compra. As outras contas e a folha entram pelo vencimento.'}
              trend={metricTrend(reportChange(expenseAmount ?? 0, previousExpenses ?? null), comparisonLabel, { lessIsBetter: true })} />
            {!cash && <FinanceMetric label="Lucro líquido estimado" value={money(resultAmount ?? 0)} tone={(resultAmount ?? 0) < 0 ? 'coral' : 'navy'} icon={<ReportIcon name="result" />}
              detail="Faturamento − despesas registradas" negative={(resultAmount ?? 0) < 0}
              help="Estimativa do período calculada pelo faturamento do hotel menos as despesas e a folha registradas."
              trend={metricTrend(reportChange(resultAmount ?? 0, previousResult ?? null), comparisonLabel)} />}
            <FinanceMetric label="Lucro do café da manhã" value={money(overview?.profit.breakfast ?? 0)} tone={(overview?.profit.breakfast ?? 0) < 0 ? 'coral' : 'green'} icon={<ReportIcon name="result" />}
              detail={`Receita ${money(overview?.sales.breakfast ?? 0)} · custo ${money(overview?.costs.breakfast ?? 0)}`} negative={(overview?.profit.breakfast ?? 0) < 0}
              help="Receita atribuída aos recebimentos classificados como café, menos compras registradas para os suprimentos e pagamentos efetuados à I9 no período."
              trend={metricTrend(reportChange(overview?.profit.breakfast ?? 0, previous?.overview.profit.breakfast ?? null), comparisonLabel)} />
            <FinanceMetric label="Gastos pessoais (estimado)" value={money(overview?.personalEstimatedTotal ?? 0)} tone="gold" icon={<ReportIcon name="expense" />}
              detail={`Direto ${money(overview?.personalPaid ?? 0)} · Cartão ${money(overview?.cardPersonalEstimated ?? 0)}`}
              help="Soma as retiradas pessoais diretas do Banco/Cofre com a diferença positiva entre pagamentos de cartão e compras do hotel no cartão. Veja detalhes na aba Pessoal & Cartões."
              trend={metricTrend(reportChange(overview?.personalEstimatedTotal ?? 0, previous?.overview.personalEstimatedTotal ?? null), comparisonLabel, { lessIsBetter: true })} />
          </>}
        </section>

        <div className="report-chart-grid custom-report-grid grid gap-4" data-ready={Boolean(customContext)}>
          {!customContext ? (
            <>
              <ChartSkeleton />
              <ChartSkeleton donut />
              <div className="report-wide"><ChartSkeleton /></div>
            </>
          ) : currentDashboard && currentDashboard.widgets.length === 0 ? (
            <div className="report-surface report-wide custom-empty-dashboard rounded-2xl border p-8 text-center">
              <h3>Este painel ainda não possui gráficos</h3>
              <p>Clique em <strong>+ Novo gráfico</strong> para escolher um modelo pronto (OYO, Geladeira, Camareiras, Limpeza, Manutenção, Café) ou montar o seu do zero.</p>
              <button type="button" className="report-button report-button-primary" onClick={() => setTemplatePickerOpen(true)}>
                <ReportIcon name="plus" />Adicionar primeiro gráfico
              </button>
            </div>
          ) : (
            currentDashboard?.widgets.map((widget, idx) => (
              <CustomizableChartCard
                key={widget.id}
                widget={widget}
                context={customContext}
                canMoveLeft={idx > 0}
                canMoveRight={idx < currentDashboard.widgets.length - 1}
                onEdit={() => setEditingWidget({ widget, isNew: false })}
                onDuplicate={() => handleDuplicateWidget(widget)}
                onDelete={() => handleDeleteWidget(widget)}
                onMove={(dir) => handleMoveWidget(widget.id, dir)}
              />
            ))
          )}
        </div>

        {data && overview && <details className="report-surface finance-report-detail rounded-2xl border p-4 shadow-sm sm:p-6">
          <summary>Ver indicadores detalhados do período</summary>
          <FinanceOverviewCards data={data} overview={overview} closings={closings} oyoReadError={oyoReadError} />
        </details>}
      </div>
      <footer className="finance-page-footer"><span>Hotel Lindoia</span><span>Relatórios financeiros e operacionais</span></footer>
    </main>

    {templatePickerOpen && (
      <ChartTemplatePickerModal
        onClose={() => setTemplatePickerOpen(false)}
        onAddDirect={(widget) => {
          setTemplatePickerOpen(false);
          updateCurrentWidgets((list) => [...list, widget], `Gráfico "${widget.title}" adicionado.`);
        }}
        onCustomize={(widget) => {
          setTemplatePickerOpen(false);
          setEditingWidget({ widget, isNew: true });
        }}
      />
    )}

    {editingWidget && customContext && data && (
      <ChartEditorModal
        initial={editingWidget.widget}
        isNew={editingWidget.isNew}
        context={customContext}
        expenseCategories={data.expenseCategories}
        incomeCategories={data.incomeCategories}
        onClose={() => setEditingWidget(null)}
        onSave={handleSaveWidget}
      />
    )}
  </div>;
}
