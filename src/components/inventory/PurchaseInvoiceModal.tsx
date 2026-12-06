import { useMemo, useRef, useState, type ClipboardEvent, type FormEvent } from 'react';
import { pb } from '../../config/pocketbase';
import {
  isLegacyCardExpenseCategory,
  PERSONAL_EXPENSE_CATEGORY,
  type FinanceData,
} from '../../types/finance';
import {
  SALES_CATEGORY_ID,
  STOCK_LOCATIONS,
  financeCategoryForStock,
  stockCategoriesOf,
  type InventoryData,
  type PurchaseInvoice,
  type PurchaseInvoiceItem,
  type PurchasePaymentKind,
  type PurchasePaymentLine,
  type StockProduct,
} from '../../types/inventory';
import { MANAGEMENT_COLLECTION_REASON } from '../../types/reception';
import { cardDisplayCategory, listAllCreditCards, statementDueDateForPurchase } from '../../services/creditCards';
import { findInvoiceExactDuplicate, findPossibleDuplicateRecords } from '../../services/duplicateDetection';
import { financeCents, financeDateKeyFromTimestamp, financeDateLabel, financeMoney } from '../../services/financePayments';
import { mergeProductRegistration } from '../../services/inventoryOperations';
import { updateInventory } from '../../services/inventoryStore';
import { formatBRL as money } from '../../services/money';
import {
  buildInvoiceCategoryBreakdown,
  parseNfeXml,
  savePurchaseInvoice,
  suggestProductMapping,
  type ParsedInvoiceDraft,
} from '../../services/purchaseInvoices';
import { DateInput } from '../ui/DateInput';

const newId = () => crypto.randomUUID();
const todayKey = () => financeDateKeyFromTimestamp(new Date().toISOString());

interface DraftItemRow {
  id: string;
  productId: string;
  supplierItemCode?: string;
  supplierItemName?: string;
  invoiceQuantity: string;
  invoiceUnit: string;
  conversionFactor: string;
  totalPrice: string;
  toLocation: string;
  financeCategory: string;
  isPersonal: boolean;
}

interface DraftPaymentRow {
  id: string;
  kind: PurchasePaymentKind;
  amount: string;
  date: string;
  dueDates: string[];
  installments: string;
  cardCategory: string;
  linkedCashOutId: string;
  linkedExpenseId: string;
  note: string;
}

const PAYMENT_KIND_LABELS: Record<PurchasePaymentKind, string> = {
  pix_bank: 'Pix / Transferência (Banco)',
  cofre: 'Dinheiro do Cofre',
  boleto: 'Boleto / A prazo',
  card: 'Cartão de crédito',
  attendant_cash_out: 'Caixa do plantonista (vincular saída)',
  existing_expense: 'Já lançado no Financeiro (vincular)',
};

function addDays(date: string, days: number): string {
  const dt = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(dt.getTime())) return todayKey();
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

export function PurchaseInvoiceModal({
  inventory,
  finance,
  actor,
  initialCashOutId,
  onClose,
  onSaved,
}: {
  inventory: InventoryData;
  finance: FinanceData;
  actor: string;
  initialCashOutId?: string;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const categories = useMemo(() => stockCategoriesOf(inventory), [inventory]);
  const activeProducts = useMemo(
    () => Object.values(inventory.products)
      .filter((p) => p.active !== false)
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')),
    [inventory.products],
  );
  const suppliers = useMemo(
    () => Object.values(inventory.suppliers).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')),
    [inventory.suppliers],
  );
  const cards = useMemo(() => listAllCreditCards(finance), [finance]);
  const financeCategories = useMemo(
    () => [...new Set(finance.expenseCategories.filter((c) => !isLegacyCardExpenseCategory(c) && c !== PERSONAL_EXPENSE_CATEGORY))].sort((a, b) => a.localeCompare(b, 'pt-BR')),
    [finance.expenseCategories],
  );

  // Recent reception cashOuts (excluding sangrias) not yet linked to another invoice
  const availableCashOuts = useMemo(() => {
    return Object.values(finance.cashOuts ?? {})
      .filter((co) => co.reason !== MANAGEMENT_COLLECTION_REASON && !finance.expenses[`caixa-${co.id}`]?.invoiceId)
      .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt))
      .slice(0, 60);
  }, [finance.cashOuts, finance.expenses]);

  // Recent non-cashOut expenses not yet linked to an invoice
  const availableExpenses = useMemo(() => {
    return Object.values(finance.expenses)
      .filter((exp) => !finance.suppressed[exp.id] && !exp.id.startsWith('caixa-') && !exp.generatedFromIncome && !exp.invoiceId)
      .sort((a, b) => b.dueDate.localeCompare(a.dueDate))
      .slice(0, 60);
  }, [finance.expenses, finance.suppressed]);

  const initialCashOut = initialCashOutId ? finance.cashOuts?.[initialCashOutId] : undefined;

  const [invoiceId] = useState(newId);
  const [source, setSource] = useState<PurchaseInvoice['source']>('manual');
  const [supplierId, setSupplierId] = useState('');
  const [supplierName, setSupplierName] = useState(initialCashOut?.note ? '' : '');
  const [supplierCnpj, setSupplierCnpj] = useState('');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [accessKey, setAccessKey] = useState('');
  const [date, setDate] = useState(initialCashOut?.date ?? todayKey());
  const [note, setNote] = useState(initialCashOut ? `Notinha do plantão de ${initialCashOut.attendant}${initialCashOut.note ? ` · ${initialCashOut.note}` : ''}` : '');

  const makeBlankItem = (): DraftItemRow => ({
    id: newId(),
    productId: '',
    invoiceQuantity: '1',
    invoiceUnit: 'un.',
    conversionFactor: '1',
    totalPrice: '',
    toLocation: 'Almoxarifado central',
    financeCategory: 'Estoque',
    isPersonal: false,
  });

  const [items, setItems] = useState<DraftItemRow[]>(() => [makeBlankItem()]);
  const [payments, setPayments] = useState<DraftPaymentRow[]>(() => {
    if (initialCashOut) {
      return [{
        id: newId(),
        kind: 'attendant_cash_out',
        amount: initialCashOut.amount.toFixed(2),
        date: initialCashOut.date,
        dueDates: [initialCashOut.date],
        installments: '1',
        cardCategory: cards[0] ? cardDisplayCategory(cards[0]) : '',
        linkedCashOutId: initialCashOut.id,
        linkedExpenseId: '',
        note: '',
      }];
    }
    return [{
      id: newId(),
      kind: 'pix_bank',
      amount: '',
      date: todayKey(),
      dueDates: [addDays(todayKey(), 30)],
      installments: '1',
      cardCategory: cards[0] ? cardDisplayCategory(cards[0]) : '',
      linkedCashOutId: '',
      linkedExpenseId: '',
      note: '',
    }];
  });
  const [autoSyncPaymentAmount, setAutoSyncPaymentAmount] = useState(!initialCashOut);

  // Quick inline new-product creator
  const [quickProductForRow, setQuickProductForRow] = useState<string | null>(null);
  const [qpName, setQpName] = useState('');
  const [qpCategory, setQpCategory] = useState(categories[0]?.id ?? 'limpeza');
  const [qpUnit, setQpUnit] = useState('un.');
  const [qpSalePrice, setQpSalePrice] = useState('');
  const [qpSaving, setQpSaving] = useState(false);

  const [parsing, setParsing] = useState(false);
  const [parseNotice, setParseNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const xmlInputRef = useRef<HTMLInputElement>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);

  const computedItems = useMemo<PurchaseInvoiceItem[]>(() => {
    return items.map((row) => {
      const product = row.productId ? inventory.products[row.productId] : undefined;
      const invQty = Number(row.invoiceQuantity) || 0;
      const factor = Number(row.conversionFactor) || 1;
      const stockQty = Math.round(invQty * factor * 1e6) / 1e6;
      const total = Number(row.totalPrice) || 0;
      const unitCost = stockQty > 0 ? Math.round((total / stockQty) * 10000) / 10000 : 0;
      return {
        id: row.id,
        productId: row.isPersonal ? undefined : row.productId || undefined,
        productName: row.isPersonal ? (row.supplierItemName || 'Item de uso pessoal') : (product?.name || row.supplierItemName || 'Produto não selecionado'),
        ...(row.supplierItemCode ? { supplierItemCode: row.supplierItemCode } : {}),
        ...(row.supplierItemName ? { supplierItemName: row.supplierItemName } : {}),
        category: product?.category ?? 'outros',
        financeCategory: row.isPersonal ? PERSONAL_EXPENSE_CATEGORY : (row.financeCategory || 'Estoque'),
        toLocation: row.toLocation || 'Almoxarifado central',
        invoiceQuantity: invQty,
        invoiceUnit: row.invoiceUnit || product?.unit || 'un.',
        conversionFactor: factor,
        stockQuantity: stockQty,
        stockUnit: product?.unit || row.invoiceUnit || 'un.',
        totalPrice: financeMoney(total),
        unitStockCost: unitCost,
        ...(row.isPersonal ? { isPersonal: true } : {}),
      };
    });
  }, [items, inventory.products]);

  const breakdownInfo = useMemo(() => buildInvoiceCategoryBreakdown(computedItems), [computedItems]);
  const totalItemsAmount = breakdownInfo.totalAmount;

  // Derive synced single-payment amount without setState-in-effect
  const effectivePayments = useMemo(() => {
    if (autoSyncPaymentAmount && payments.length === 1 && totalItemsAmount > 0) {
      return [{ ...payments[0], amount: totalItemsAmount.toFixed(2) }];
    }
    return payments;
  }, [payments, autoSyncPaymentAmount, totalItemsAmount]);

  const totalPaymentsAmount = useMemo(
    () => effectivePayments.reduce((sum, p) => sum + financeCents(Number(p.amount) || 0), 0) / 100,
    [effectivePayments],
  );
  const paymentDiff = financeMoney(totalItemsAmount - totalPaymentsAmount);

  // Live duplicate detection (exact invoice + cross-module fuzzy matches)
  const exactDuplicate = useMemo(
    () => findInvoiceExactDuplicate(inventory.invoices, { id: invoiceId, accessKey, supplierName, supplierCnpj, invoiceNumber, date }),
    [inventory.invoices, invoiceId, accessKey, supplierName, supplierCnpj, invoiceNumber, date],
  );

  const alreadyLinkedCashOutIds = useMemo(
    () => new Set(payments.filter((p) => p.kind === 'attendant_cash_out' && p.linkedCashOutId).map((p) => p.linkedCashOutId)),
    [payments],
  );
  const alreadyLinkedExpenseIds = useMemo(
    () => new Set(payments.filter((p) => p.kind === 'existing_expense' && p.linkedExpenseId).map((p) => p.linkedExpenseId)),
    [payments],
  );

  const fuzzyDuplicates = useMemo(() => {
    if (totalItemsAmount <= 0) return [];
    return findPossibleDuplicateRecords(finance, inventory.invoices, {
      date,
      amount: totalItemsAmount,
      ignoreInvoiceId: invoiceId,
    }).filter((match) => {
      if (match.kind === 'cash_out' && alreadyLinkedCashOutIds.has(match.id)) return false;
      if (match.kind === 'expense' && alreadyLinkedExpenseIds.has(match.id)) return false;
      return true;
    });
  }, [finance, inventory.invoices, date, totalItemsAmount, invoiceId, alreadyLinkedCashOutIds, alreadyLinkedExpenseIds]);

  function applyParsedDraft(draft: ParsedInvoiceDraft) {
    setSource(draft.source);
    if (draft.supplierName) {
      const existingSupplier = suppliers.find((s) => s.name.toLocaleLowerCase('pt-BR') === draft.supplierName.toLocaleLowerCase('pt-BR'));
      setSupplierId(existingSupplier?.id ?? '');
      setSupplierName(existingSupplier?.name ?? draft.supplierName);
    }
    if (draft.supplierCnpj) setSupplierCnpj(draft.supplierCnpj);
    if (draft.invoiceNumber) setInvoiceNumber(draft.invoiceNumber);
    if (draft.accessKey) setAccessKey(draft.accessKey);
    if (draft.date && /^\d{4}-\d{2}-\d{2}$/.test(draft.date)) setDate(draft.date);
    if (draft.note) setNote((prev) => prev || draft.note!);

    const mappedRows: DraftItemRow[] = draft.items.map((item) => {
      const suggestion = suggestProductMapping(inventory, draft.supplierCnpj, draft.supplierName, item);
      const product = suggestion ? inventory.products[suggestion.productId] : undefined;
      const defaultLoc = suggestion?.toLocation
        ?? (product?.category === SALES_CATEGORY_ID ? 'Geladeira - Recepção' : 'Almoxarifado central');
      const finCat = product ? financeCategoryForStock(product.category, categories) : 'Estoque';
      return {
        id: newId(),
        productId: suggestion?.productId ?? '',
        supplierItemCode: item.supplierItemCode,
        supplierItemName: item.name,
        invoiceQuantity: String(item.quantity || 1),
        invoiceUnit: item.unit || 'un.',
        conversionFactor: String(suggestion?.conversionFactor ?? 1),
        totalPrice: item.totalPrice > 0 ? item.totalPrice.toFixed(2) : '',
        toLocation: defaultLoc,
        financeCategory: finCat,
        isPersonal: false,
      };
    });
    if (mappedRows.length > 0) setItems(mappedRows);

    if (draft.boletos && draft.boletos.length > 0 && !initialCashOut) {
      const sumBoletos = draft.boletos.reduce((s, b) => s + financeCents(b.amount), 0) / 100;
      setAutoSyncPaymentAmount(false);
      setPayments([{
        id: newId(),
        kind: 'boleto',
        amount: (sumBoletos || draft.totalAmount).toFixed(2),
        date: draft.boletos[0].dueDate,
        dueDates: draft.boletos.map((b) => b.dueDate),
        installments: String(draft.boletos.length),
        cardCategory: cards[0] ? cardDisplayCategory(cards[0]) : '',
        linkedCashOutId: '',
        linkedExpenseId: '',
        note: '',
      }]);
    }
    const matchedCount = mappedRows.filter((r) => Boolean(r.productId)).length;
    setParseNotice(
      `Nota lida (${draft.items.length} item(ns), ${matchedCount} vinculado(s) automaticamente ao estoque). Confira os itens e clique em Salvar nota.`,
    );
  }

  async function handleXmlFile(file: File) {
    setError('');
    setParseNotice('');
    try {
      const text = await file.text();
      const draft = parseNfeXml(text);
      applyParsedDraft(draft);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível ler o arquivo XML.');
    }
  }

  async function handleReceiptImageOrPdf(file: File) {
    setError('');
    setParseNotice('');
    if (file.size > 8 * 1024 * 1024) {
      setError('O arquivo excede o limite de 8 MB. Envie uma imagem menor ou recortada.');
      return;
    }
    setParsing(true);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('Falha ao ler o arquivo selecionado.'));
        reader.readAsDataURL(file);
      });
      const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
      const token = pb.authStore.token;
      const response = await fetch('/api/parse-invoice', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          mimeType: file.type || 'image/jpeg',
          dataBase64: base64,
          fileName: file.name,
        }),
      });
      const payload = await response.json().catch(() => ({ error: 'Resposta inválida do servidor.' })) as { error?: string; invoice?: ParsedInvoiceDraft };
      if (!response.ok || !payload.invoice) {
        throw new Error(payload.error || 'Não foi possível ler automaticamente esta imagem/PDF.');
      }
      applyParsedDraft(payload.invoice);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível processar a imagem da nota.');
    } finally {
      setParsing(false);
    }
  }

  function handlePaste(event: ClipboardEvent<HTMLDivElement>) {
    const pastedFiles = Array.from(event.clipboardData?.files ?? []);
    const media = pastedFiles.find((file) => file.type.startsWith('image/') || file.type === 'application/pdf');
    if (media) {
      event.preventDefault();
      void handleReceiptImageOrPdf(media);
    }
  }

  function updateItemRow(rowId: string, patch: Partial<DraftItemRow>) {
    setItems((current) => current.map((row) => {
      if (row.id !== rowId) return row;
      const next = { ...row, ...patch };
      if (patch.productId !== undefined && patch.productId && patch.productId !== '__new__') {
        const product = inventory.products[patch.productId];
        if (product) {
          next.toLocation = product.category === SALES_CATEGORY_ID ? 'Geladeira - Recepção' : (row.toLocation || 'Almoxarifado central');
          next.financeCategory = financeCategoryForStock(product.category, categories);
          if (!row.supplierItemName) next.invoiceUnit = product.unit;
        }
      }
      return next;
    }));
  }

  function openQuickCreateProduct(row: DraftItemRow) {
    setQuickProductForRow(row.id);
    setQpName(row.supplierItemName || '');
    setQpUnit(row.invoiceUnit || 'un.');
    setQpCategory(categories[0]?.id ?? 'limpeza');
    setQpSalePrice('');
  }

  async function saveQuickProduct(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!quickProductForRow || qpSaving) return;
    const trimmed = qpName.trim();
    if (!trimmed) return;
    if (qpCategory === SALES_CATEGORY_ID && (!Number(qpSalePrice) || Number(qpSalePrice) <= 0)) {
      setError('Informe o preço de venda para produtos da Geladeira - Recepção.');
      return;
    }
    setQpSaving(true);
    setError('');
    try {
      const pid = newId();
      const stamp = new Date().toISOString();
      const newProduct: StockProduct = {
        id: pid,
        name: trimmed,
        sku: '',
        category: qpCategory,
        unit: qpUnit.trim() || 'un.',
        minimumQuantity: 0,
        cost: 0,
        salePrice: qpCategory === SALES_CATEGORY_ID ? Number(qpSalePrice) : 0,
        locationQuantities: { [qpCategory === SALES_CATEGORY_ID ? 'Geladeira - Recepção' : 'Almoxarifado central']: 0 },
        supplierId,
        expiresAt: '',
        description: '',
        active: true,
        createdAt: stamp,
        updatedAt: stamp,
      };
      await updateInventory((current) => mergeProductRegistration(current, newProduct));
      updateItemRow(quickProductForRow, {
        productId: pid,
        toLocation: qpCategory === SALES_CATEGORY_ID ? 'Geladeira - Recepção' : 'Almoxarifado central',
        financeCategory: financeCategoryForStock(qpCategory, categories),
      });
      setQuickProductForRow(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível cadastrar o produto.');
    } finally {
      setQpSaving(false);
    }
  }

  function updatePaymentRow(rowId: string, patch: Partial<DraftPaymentRow>) {
    const keepSync = autoSyncPaymentAmount && patch.amount === undefined && patch.linkedCashOutId === undefined && patch.linkedExpenseId === undefined;
    if (!keepSync) setAutoSyncPaymentAmount(false);
    setPayments((current) => {
      const base = autoSyncPaymentAmount && current.length === 1 && totalItemsAmount > 0
        ? [{ ...current[0], amount: totalItemsAmount.toFixed(2) }]
        : current;
      return base.map((row) => {
        if (row.id !== rowId) return row;
        const next = { ...row, ...patch };
        if (patch.kind === 'card' && next.cardCategory) {
          const cfg = cards.find((c) => cardDisplayCategory(c) === next.cardCategory);
          if (cfg) {
            try { next.dueDates = [statementDueDateForPurchase(cfg, date, 0)]; } catch { /* ignore */ }
          }
        }
        if (patch.cardCategory) {
          const cfg = cards.find((c) => cardDisplayCategory(c) === patch.cardCategory);
          if (cfg) {
            try { next.dueDates = [statementDueDateForPurchase(cfg, date, 0)]; } catch { /* ignore */ }
          }
        }
        if (patch.kind === 'attendant_cash_out' && patch.linkedCashOutId) {
          const co = finance.cashOuts?.[patch.linkedCashOutId];
          if (co) { next.amount = co.amount.toFixed(2); next.date = co.date; }
        }
        if (patch.kind === 'existing_expense' && patch.linkedExpenseId) {
          const exp = finance.expenses[patch.linkedExpenseId];
          if (exp) { next.amount = exp.plannedAmount.toFixed(2); next.date = exp.dueDate; }
        }
        return next;
      });
    });
  }

  function linkToMatch(kind: 'cash_out' | 'expense', targetId: string, matchAmount: number, matchDate: string) {
    setAutoSyncPaymentAmount(false);
    setPayments([{
      id: newId(),
      kind: kind === 'cash_out' ? 'attendant_cash_out' : 'existing_expense',
      amount: matchAmount.toFixed(2),
      date: matchDate,
      dueDates: [matchDate],
      installments: '1',
      cardCategory: cards[0] ? cardDisplayCategory(cards[0]) : '',
      linkedCashOutId: kind === 'cash_out' ? targetId : '',
      linkedExpenseId: kind === 'expense' ? targetId : '',
      note: '',
    }]);
    setParseNotice('Pagamento vinculado ao lançamento existente — nenhuma despesa duplicada será criada.');
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setError('');
    if (exactDuplicate) {
      setError(exactDuplicate.reason);
      return;
    }
    if (!supplierName.trim()) {
      setError('Informe o nome do fornecedor ou estabelecimento.');
      return;
    }
    if (computedItems.some((item) => !item.isPersonal && !item.productId)) {
      setError('Vincule ou cadastre um produto para cada item da nota (ou marque como Uso pessoal).');
      return;
    }
    if (totalItemsAmount <= 0) {
      setError('Informe o valor dos itens da nota.');
      return;
    }
    if (Math.abs(financeCents(paymentDiff)) > 1) {
      setError(`A soma dos pagamentos (${money(totalPaymentsAmount)}) deve ser igual ao total da nota (${money(totalItemsAmount)}).`);
      return;
    }

    const paymentLines: PurchasePaymentLine[] = effectivePayments.map((p) => ({
      id: p.id,
      kind: p.kind,
      amount: financeMoney(Number(p.amount) || 0),
      date: p.date || date,
      ...(p.kind === 'boleto' ? { dueDates: p.dueDates.filter(Boolean) } : {}),
      ...(p.kind === 'card' ? {
        installments: Math.max(1, Math.trunc(Number(p.installments) || 1)),
        cardCategory: p.cardCategory,
        dueDates: p.dueDates.filter(Boolean),
      } : {}),
      ...(p.kind === 'attendant_cash_out' ? { linkedCashOutId: p.linkedCashOutId } : {}),
      ...(p.kind === 'existing_expense' ? { linkedExpenseId: p.linkedExpenseId } : {}),
      ...(p.note.trim() ? { note: p.note.trim() } : {}),
    }));

    const stamp = new Date().toISOString();
    const invoice: PurchaseInvoice = {
      id: invoiceId,
      date,
      ...(supplierId ? { supplierId } : {}),
      supplierName: supplierName.trim(),
      ...(supplierCnpj.trim() ? { supplierCnpj: supplierCnpj.trim() } : {}),
      ...(invoiceNumber.trim() ? { invoiceNumber: invoiceNumber.trim() } : {}),
      ...(accessKey.trim() ? { accessKey: accessKey.trim() } : {}),
      source,
      totalAmount: breakdownInfo.totalAmount,
      hotelAmount: breakdownInfo.hotelAmount,
      personalAmount: breakdownInfo.personalAmount,
      items: computedItems,
      payments: paymentLines,
      note: note.trim(),
      actor,
      createdAt: stamp,
      updatedAt: stamp,
    };

    setSaving(true);
    try {
      await savePurchaseInvoice(invoice);
      const linkedOnly = paymentLines.every((p) => p.kind === 'attendant_cash_out' || p.kind === 'existing_expense');
      onSaved(
        linkedOnly
          ? `Nota de ${invoice.supplierName} salva! Produtos lançados no estoque e vinculados sem duplicar despesa.`
          : `Nota de ${invoice.supplierName} salva! ${invoice.items.filter((i) => !i.isPersonal).length} produto(s) no estoque e pagamento(s) no Financeiro.`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível salvar a nota de compra.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="invoice-modal-wrap" onPaste={handlePaste}>
      <div className="modal-header">
        <div>
          <p className="eyebrow">ENTRADA POR NOTA DE FORNECEDOR</p>
          <h2 id="stock-modal-title">Nova Nota / Compra</h2>
        </div>
        <button type="button" className="close-button" onClick={onClose} disabled={saving} aria-label="Fechar">×</button>
      </div>

      <div className="invoice-import-bar">
        <input
          ref={photoInputRef}
          type="file"
          accept="image/*,application/pdf"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void handleReceiptImageOrPdf(file);
            e.target.value = '';
          }}
        />
        <input
          ref={xmlInputRef}
          type="file"
          accept=".xml,text/xml,application/xml"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void handleXmlFile(file);
            e.target.value = '';
          }}
        />
        <button type="button" className="button button-primary" disabled={parsing || saving} onClick={() => photoInputRef.current?.click()}>
          {parsing ? 'Lendo nota com IA…' : '📷 Ler foto / PDF (ou cole Ctrl+V)'}
        </button>
        <button type="button" className="button button-soft" disabled={parsing || saving} onClick={() => xmlInputRef.current?.click()}>
          Importar XML (NF-e)
        </button>
        <span className="invoice-import-hint">Você pode colar um print/foto do WhatsApp direto com Ctrl+V ou digitar abaixo.</span>
      </div>

      {error && <div className="notice notice-error stock-modal-error" role="alert">{error}</div>}
      {parseNotice && <div className="notice notice-success stock-modal-error" role="status">{parseNotice}</div>}
      {exactDuplicate && (
        <div className="notice notice-error stock-modal-error" role="alert">
          <strong>Bloqueio de duplicidade:</strong> {exactDuplicate.reason}
        </div>
      )}

      {quickProductForRow && (
        <form className="invoice-quick-product" onSubmit={(e) => void saveQuickProduct(e)}>
          <strong>Cadastro rápido de produto (sem sair da nota)</strong>
          <div className="invoice-quick-grid">
            <label className="form-field"><span>Nome do produto *</span><input required value={qpName} onChange={(e) => setQpName(e.target.value)} autoFocus /></label>
            <label className="form-field"><span>Categoria *</span><select value={qpCategory} onChange={(e) => setQpCategory(e.target.value)}>{categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
            <label className="form-field"><span>Unidade *</span><input required value={qpUnit} onChange={(e) => setQpUnit(e.target.value)} placeholder="un., kg, L" /></label>
            {qpCategory === SALES_CATEGORY_ID && <label className="form-field"><span>Preço de venda (R$) *</span><input type="number" min="0.01" step="0.01" required value={qpSalePrice} onChange={(e) => setQpSalePrice(e.target.value)} /></label>}
          </div>
          <div className="invoice-quick-actions">
            <button type="button" className="button button-plain" disabled={qpSaving} onClick={() => setQuickProductForRow(null)}>Cancelar</button>
            <button type="submit" className="button button-primary" disabled={qpSaving}>{qpSaving ? 'Cadastrando…' : 'Cadastrar e selecionar'}</button>
          </div>
        </form>
      )}

      <form onSubmit={(e) => void handleSubmit(e)}>
        <div className="invoice-modal-body">
          <fieldset className="invoice-section">
            <legend>1. Dados da nota / fornecedor</legend>
            <div className="invoice-header-grid">
              <label className="form-field">
                <span>Fornecedor / estabelecimento *</span>
                <input
                  required
                  list="invoice-suppliers-list"
                  value={supplierName}
                  onChange={(e) => {
                    const val = e.target.value;
                    setSupplierName(val);
                    const found = suppliers.find((s) => s.name.toLocaleLowerCase('pt-BR') === val.trim().toLocaleLowerCase('pt-BR'));
                    setSupplierId(found?.id ?? '');
                  }}
                  placeholder="Ex.: Atacadão, Padaria Central..."
                />
                <datalist id="invoice-suppliers-list">
                  {suppliers.map((s) => <option key={s.id} value={s.name} />)}
                </datalist>
              </label>
              <label className="form-field">
                <span>Data da compra *</span>
                <DateInput name="invoiceDate" required max={todayKey()} value={date} onValueChange={setDate} />
              </label>
              <label className="form-field">
                <span>Nº da nota / cupom (opcional)</span>
                <input value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} placeholder="Ajuda a evitar duplicidade" />
              </label>
              <label className="form-field">
                <span>Observação</span>
                <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Opcional" />
              </label>
            </div>
          </fieldset>

          <fieldset className="invoice-section">
            <legend>2. Produtos da nota ({items.length})</legend>
            <div className="invoice-items-list">
              {items.map((row, idx) => {
                const invQty = Number(row.invoiceQuantity) || 0;
                const factor = Number(row.conversionFactor) || 1;
                const stockQty = Math.round(invQty * factor * 1e4) / 1e4;
                const total = Number(row.totalPrice) || 0;
                const unitCost = stockQty > 0 ? total / stockQty : 0;
                const prod = row.productId ? inventory.products[row.productId] : undefined;
                return (
                  <div key={row.id} className={`invoice-item-row${row.isPersonal ? ' is-personal' : ''}`}>
                    <div className="invoice-item-top">
                      <strong>Item {idx + 1}{row.supplierItemName ? ` · na nota: "${row.supplierItemName}"` : ''}</strong>
                      <div className="invoice-item-controls">
                        <label className="invoice-check">
                          <input type="checkbox" checked={row.isPersonal} onChange={(e) => updateItemRow(row.id, { isPersonal: e.target.checked })} />
                          Uso pessoal (não entra no estoque)
                        </label>
                        {!row.isPersonal && (
                          <button type="button" className="button button-plain" onClick={() => openQuickCreateProduct(row)}>+ Novo produto</button>
                        )}
                        {items.length > 1 && (
                          <button type="button" className="button button-plain delete-action" onClick={() => setItems((c) => c.filter((r) => r.id !== row.id))}>Remover</button>
                        )}
                      </div>
                    </div>

                    <div className="invoice-item-grid">
                      {row.isPersonal ? (
                        <label className="form-field invoice-col-wide">
                          <span>Descrição do item pessoal</span>
                          <input value={row.supplierItemName ?? ''} onChange={(e) => updateItemRow(row.id, { supplierItemName: e.target.value })} placeholder="Ex.: item pessoal no cupom" />
                        </label>
                      ) : (
                        <label className="form-field invoice-col-wide">
                          <span>Produto no estoque *</span>
                          <select required value={row.productId} onChange={(e) => updateItemRow(row.id, { productId: e.target.value })}>
                            <option value="">Selecione o produto...</option>
                            {activeProducts.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.unit})</option>)}
                          </select>
                        </label>
                      )}

                      {!row.isPersonal && (
                        <>
                          <label className="form-field">
                            <span>Qtd na nota *</span>
                            <input type="number" min="0.001" step="any" required value={row.invoiceQuantity} onChange={(e) => updateItemRow(row.id, { invoiceQuantity: e.target.value })} />
                          </label>
                          <label className="form-field" title="Ex.: se 1 fardo na nota tem 12 unidades no estoque, informe 12">
                            <span>Unidades por emb.</span>
                            <input type="number" min="0.001" step="any" required value={row.conversionFactor} onChange={(e) => updateItemRow(row.id, { conversionFactor: e.target.value })} />
                          </label>
                        </>
                      )}

                      <label className="form-field">
                        <span>Total do item (R$) *</span>
                        <input type="number" min="0" step="0.01" required value={row.totalPrice} onChange={(e) => updateItemRow(row.id, { totalPrice: e.target.value })} placeholder="0,00" />
                      </label>

                      {!row.isPersonal && (
                        <>
                          <label className="form-field">
                            <span>Local destino</span>
                            <input list="invoice-locations-list" value={row.toLocation} onChange={(e) => updateItemRow(row.id, { toLocation: e.target.value })} />
                          </label>
                          <label className="form-field">
                            <span>Categoria financeira</span>
                            <select value={row.financeCategory} onChange={(e) => updateItemRow(row.id, { financeCategory: e.target.value })}>
                              {!financeCategories.includes(row.financeCategory) && <option value={row.financeCategory}>{row.financeCategory}</option>}
                              {financeCategories.map((c) => <option key={c} value={c}>{c}</option>)}
                            </select>
                          </label>
                        </>
                      )}
                    </div>

                    {!row.isPersonal && stockQty > 0 && (
                      <small className="invoice-item-calc">
                        Entra no estoque: <strong>{stockQty} {prod?.unit || row.invoiceUnit}</strong> · custo unitário: <strong>{money(unitCost)}</strong>
                      </small>
                    )}
                  </div>
                );
              })}
            </div>
            <datalist id="invoice-locations-list">{STOCK_LOCATIONS.map((loc) => <option key={loc} value={loc} />)}</datalist>

            <div className="invoice-items-footer">
              <button type="button" className="button button-soft" onClick={() => setItems((c) => [...c, makeBlankItem()])}>+ Adicionar item</button>
              <div className="invoice-breakdown-pills">
                {breakdownInfo.breakdown.map((alloc) => (
                  <span key={`${alloc.category}-${alloc.isPersonal ? 'p' : 'h'}`} className={alloc.isPersonal ? 'invoice-pill is-personal' : 'invoice-pill'}>
                    {alloc.category}: <strong>{money(alloc.amount)}</strong>
                  </span>
                ))}
                <span className="invoice-total-pill">Total da nota: <strong>{money(totalItemsAmount)}</strong></span>
              </div>
            </div>
          </fieldset>

          {fuzzyDuplicates.length > 0 && (
            <div className="invoice-dup-box" role="status">
              <strong>Atenção — já existem lançamentos parecidos próximos a esta data ({money(totalItemsAmount)}):</strong>
              <ul>
                {fuzzyDuplicates.slice(0, 4).map((m) => (
                  <li key={`${m.kind}-${m.id}`}>
                    <span>
                      <strong>{m.title}</strong> · {financeDateLabel(m.date)} · {money(m.amount)}{m.detail ? ` · ${m.detail}` : ''}
                    </span>
                    {(m.kind === 'cash_out' || m.kind === 'expense') && !m.alreadyLinkedInvoiceId && (
                      <button type="button" className="button button-soft" onClick={() => linkToMatch(m.kind === 'cash_out' ? 'cash_out' : 'expense', m.id, m.amount, m.date)}>
                        Vincular (sem duplicar)
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <fieldset className="invoice-section">
            <legend>3. Como esta nota foi paga</legend>
            <div className="invoice-payments-list">
              {effectivePayments.map((pay, idx) => (
                <div key={pay.id} className="invoice-payment-row">
                  <div className="invoice-item-top">
                    <strong>Pagamento {effectivePayments.length > 1 ? idx + 1 : ''}</strong>
                    {effectivePayments.length > 1 && (
                      <button type="button" className="button button-plain delete-action" onClick={() => setPayments((c) => c.filter((p) => p.id !== pay.id))}>Remover</button>
                    )}
                  </div>
                  <div className="invoice-payment-grid">
                    <label className="form-field">
                      <span>Forma de pagamento *</span>
                      <select value={pay.kind} onChange={(e) => updatePaymentRow(pay.id, { kind: e.target.value as PurchasePaymentKind })}>
                        {(Object.entries(PAYMENT_KIND_LABELS) as [PurchasePaymentKind, string][]).map(([k, label]) => (
                          <option key={k} value={k}>{label}</option>
                        ))}
                      </select>
                    </label>
                    <label className="form-field">
                      <span>Valor (R$) *</span>
                      <input type="number" min="0.01" step="0.01" required value={pay.amount} onChange={(e) => updatePaymentRow(pay.id, { amount: e.target.value })} />
                    </label>

                    {(pay.kind === 'pix_bank' || pay.kind === 'cofre') && (
                      <label className="form-field">
                        <span>Data do pagamento *</span>
                        <DateInput name={`payDate-${pay.id}`} required max={todayKey()} value={pay.date} onValueChange={(v) => updatePaymentRow(pay.id, { date: v })} />
                      </label>
                    )}

                    {pay.kind === 'card' && (
                      <>
                        <label className="form-field">
                          <span>Cartão *</span>
                          <select required value={pay.cardCategory} onChange={(e) => updatePaymentRow(pay.id, { cardCategory: e.target.value })}>
                            <option value="">Selecione o cartão</option>
                            {cards.map((c) => {
                              const label = cardDisplayCategory(c);
                              return <option key={c.id} value={label}>{label} (fecha {c.closingDay} · vence {c.dueDay})</option>;
                            })}
                          </select>
                        </label>
                        <label className="form-field">
                          <span>Parcelas</span>
                          <select value={pay.installments} onChange={(e) => updatePaymentRow(pay.id, { installments: e.target.value })}>
                            {Array.from({ length: 12 }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}×</option>)}
                          </select>
                        </label>
                        <label className="form-field">
                          <span>Vencimento da 1ª fatura *</span>
                          <DateInput name={`cardDue-${pay.id}`} required min={date} value={pay.dueDates[0] || ''} onValueChange={(v) => updatePaymentRow(pay.id, { dueDates: [v] })} />
                        </label>
                      </>
                    )}

                    {pay.kind === 'boleto' && (
                      <div className="invoice-boletos invoice-col-wide">
                        <span>Vencimentos dos boletos ({pay.dueDates.length})</span>
                        <div className="invoice-boleto-dates">
                          {pay.dueDates.map((d, dIdx) => (
                            <div key={`${pay.id}-b-${dIdx}`} className="invoice-boleto-chip">
                              <DateInput
                                name={`boleto-${pay.id}-${dIdx}`}
                                required
                                value={d}
                                onValueChange={(v) => {
                                  const nextDates = [...pay.dueDates];
                                  nextDates[dIdx] = v;
                                  updatePaymentRow(pay.id, { dueDates: nextDates, date: nextDates[0] });
                                }}
                              />
                              {pay.dueDates.length > 1 && (
                                <button type="button" className="button button-plain" onClick={() => updatePaymentRow(pay.id, { dueDates: pay.dueDates.filter((_, i) => i !== dIdx) })}>×</button>
                              )}
                            </div>
                          ))}
                          <button
                            type="button"
                            className="button button-soft"
                            onClick={() => updatePaymentRow(pay.id, { dueDates: [...pay.dueDates, addDays(pay.dueDates.at(-1) || date, 30)] })}
                          >
                            + Parcela boleto
                          </button>
                        </div>
                      </div>
                    )}

                    {pay.kind === 'attendant_cash_out' && (
                      <label className="form-field invoice-col-wide">
                        <span>Saída do caixa do plantonista (sem gerar nova despesa) *</span>
                        <select required value={pay.linkedCashOutId} onChange={(e) => updatePaymentRow(pay.id, { linkedCashOutId: e.target.value })}>
                          <option value="">Selecione a saída de caixa...</option>
                          {initialCashOut && !availableCashOuts.some((c) => c.id === initialCashOut.id) && (
                            <option value={initialCashOut.id}>
                              {financeDateLabel(initialCashOut.date)} · {initialCashOut.attendant} · {money(initialCashOut.amount)} · {initialCashOut.reason}
                            </option>
                          )}
                          {availableCashOuts.map((co) => (
                            <option key={co.id} value={co.id}>
                              {financeDateLabel(co.date)} · {co.attendant} · {money(co.amount)} · {co.reason}{co.note ? ` (${co.note})` : ''}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}

                    {pay.kind === 'existing_expense' && (
                      <label className="form-field invoice-col-wide">
                        <span>Despesa já lançada no Financeiro (sem duplicar) *</span>
                        <select required value={pay.linkedExpenseId} onChange={(e) => updatePaymentRow(pay.id, { linkedExpenseId: e.target.value })}>
                          <option value="">Selecione a despesa...</option>
                          {availableExpenses.map((exp) => (
                            <option key={exp.id} value={exp.id}>
                              {financeDateLabel(exp.dueDate)} · {exp.category} · {money(exp.plannedAmount)}{exp.note ? ` (${exp.note})` : ''}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                </div>
              ))}
            </div>
            <div className="invoice-items-footer">
              <button
                type="button"
                className="button button-soft"
                onClick={() => {
                  setAutoSyncPaymentAmount(false);
                  const rem = Math.max(0, paymentDiff);
                  setPayments([...effectivePayments, {
                    id: newId(),
                    kind: 'boleto',
                    amount: rem > 0 ? rem.toFixed(2) : '',
                    date,
                    dueDates: [addDays(date, 30)],
                    installments: '1',
                    cardCategory: cards[0] ? cardDisplayCategory(cards[0]) : '',
                    linkedCashOutId: '',
                    linkedExpenseId: '',
                    note: '',
                  }]);
                }}
              >
                + Dividir pagamento (misto)
              </button>
              <span className={Math.abs(financeCents(paymentDiff)) > 1 ? 'invoice-diff-warn' : 'invoice-diff-ok'}>
                Soma dos pagamentos: <strong>{money(totalPaymentsAmount)}</strong>
                {Math.abs(financeCents(paymentDiff)) > 1 ? ` (diferença ${money(paymentDiff)})` : ' · fechou ✓'}
              </span>
            </div>
          </fieldset>
        </div>

        <div className="modal-footer">
          <button type="button" className="button button-plain" disabled={saving} onClick={onClose}>Cancelar</button>
          <button type="submit" className="button button-primary" disabled={saving || Boolean(exactDuplicate) || Math.abs(financeCents(paymentDiff)) > 1}>
            {saving ? 'Salvando nota…' : 'Salvar nota no Estoque e Financeiro'}
          </button>
        </div>
      </form>
    </div>
  );
}
