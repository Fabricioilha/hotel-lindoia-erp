// Categoria livre (id); somente 'frigobar' é fixa e é a única com itens à venda.
export type StockCategory = string;
export const SALES_CATEGORY_ID = 'frigobar';

export const STOCK_QUANTITY_EPSILON = 1e-9;
export const normalizedStockQuantity = (value: number) => Math.abs(value) < STOCK_QUANTITY_EPSILON ? 0 : Math.round(value * 1e9) / 1e9;

export type MovementType =
  | 'entrada'
  | 'saida'
  | 'transferencia'
  | 'ajuste'
  | 'consumo_frigobar'
  | 'perda';

export type AssetStatus = 'em_uso' | 'em_manutencao' | 'baixado';
export type MinibarSettlement = 'pago_na_recepcao' | 'cobrar_no_checkout' | 'pago_no_checkout';
export type MinibarPaymentMethod = 'dinheiro' | 'pix' | 'cartao_debito' | 'cartao_credito';

export interface StockProduct {
  averageCost?: number;
  id: string;
  name: string;
  sku: string;
  category: StockCategory;
  unit: string;
  minimumQuantity: number;
  cost: number;
  salePrice: number;
  locationQuantities: Record<string, number>;
  supplierId: string;
  expiresAt: string;
  description: string;
  active?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StockSupplier {
  id: string;
  name: string;
  contact: string;
  phone: string;
  email: string;
  notes: string;
  createdAt: string;
}

export interface StockMovement {
  unitCost?: number;
  previousAverageCost?: number;
  entryPayment?: 'pendente' | 'caixa' | 'banco' | 'cartao';
  entryCard?: string;
  paidDate?: string;
  invoiceId?: string;
  skipFinanceExpense?: boolean;
  sourceLocationQuantities?: Record<string, number>;
  id: string;
  productId: string;
  productName: string;
  category: StockCategory;
  type: MovementType;
  quantity: number;
  unit: string;
  fromLocation: string;
  toLocation: string;
  reference: string;
  note: string;
  actor: string;
  unitPrice: number;
  previousUnitCost?: number;
  settlement?: MinibarSettlement;
  paymentMethod?: MinibarPaymentMethod | '';
  roomNumber?: string;
  guestName?: string;
  settledAt?: string;
  settledBy?: string;
  financeSynced?: boolean;
  createdAt: string;
}

export interface TrackedAsset {
  id: string;
  name: string;
  tag: string;
  serialNumber: string;
  location: string;
  status: AssetStatus;
  acquiredAt: string;
  cost: number;
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export interface StockCategoryRecord {
  id: string;
  name: string;
  financeCategory?: string;
}

export type PurchasePaymentKind =
  | 'pix_bank'
  | 'cofre'
  | 'boleto'
  | 'card'
  | 'attendant_cash_out'
  | 'existing_expense';

export interface PurchaseInvoiceItem {
  id: string;
  productId?: string;
  productName: string;
  supplierItemCode?: string;
  supplierItemName?: string;
  category: StockCategory;
  financeCategory: string;
  toLocation: string;
  invoiceQuantity: number;
  invoiceUnit: string;
  conversionFactor: number;
  stockQuantity: number;
  stockUnit: string;
  totalPrice: number;
  unitStockCost: number;
  isPersonal?: boolean;
  movementId?: string;
}

export interface PurchasePaymentLine {
  id: string;
  kind: PurchasePaymentKind;
  amount: number;
  date: string;
  dueDates?: string[];
  installments?: number;
  cardId?: string;
  cardCategory?: string;
  linkedCashOutId?: string;
  linkedExpenseId?: string;
  generatedExpenseIds?: string[];
  note?: string;
}

export interface PurchaseInvoice {
  id: string;
  date: string;
  supplierId?: string;
  supplierName: string;
  supplierCnpj?: string;
  invoiceNumber?: string;
  accessKey?: string;
  source: 'manual' | 'xml' | 'photo_ai';
  totalAmount: number;
  hotelAmount: number;
  personalAmount: number;
  items: PurchaseInvoiceItem[];
  payments: PurchasePaymentLine[];
  note: string;
  actor: string;
  createdAt: string;
  updatedAt: string;
}

export interface SupplierProductMapping {
  id: string;
  supplierKey: string;
  supplierItemCode?: string;
  supplierItemName: string;
  productId: string;
  conversionFactor: number;
  toLocation?: string;
  updatedAt: string;
}

export interface InventoryData {
  revision?: number;
  deletedOutputs?: Record<string, boolean>;
  categories?: Record<string, StockCategoryRecord>;
  categoriesConfigured?: boolean;
  products: Record<string, StockProduct>;
  suppliers: Record<string, StockSupplier>;
  movements: Record<string, StockMovement>;
  assets: Record<string, TrackedAsset>;
  invoices?: Record<string, PurchaseInvoice>;
  supplierMappings?: Record<string, SupplierProductMapping>;
}

export const DEFAULT_STOCK_CATEGORIES: StockCategoryRecord[] = [
  { id: 'limpeza', name: 'Limpeza', financeCategory: 'Material de limpeza' },
  { id: 'manutencao', name: 'Manutenção e reposição', financeCategory: 'Manutenção' },
  { id: 'rouparia', name: 'Rouparia', financeCategory: 'Estoque' },
  { id: 'cafe_manha', name: 'Café da manhã', financeCategory: 'Café da Manhã' },
  { id: 'camareiras', name: 'Uso das camareiras', financeCategory: 'Material de limpeza' },
  { id: 'lavanderia', name: 'Lavanderia', financeCategory: 'Material de limpeza' },
  { id: 'quartos', name: 'Itens dos quartos', financeCategory: 'Estoque' },
];

export const SALES_CATEGORY: StockCategoryRecord = { id: SALES_CATEGORY_ID, name: 'Geladeira - Recepção', financeCategory: 'Estoque' };

export function financeCategoryForStock(
  categoryId: StockCategory,
  categories?: StockCategoryRecord[],
): string {
  const found = categories?.find((item) => item.id === categoryId)
    ?? DEFAULT_STOCK_CATEGORIES.find((item) => item.id === categoryId);
  if (found?.financeCategory) return found.financeCategory;
  const normalized = (found?.name ?? categoryId).toLocaleLowerCase('pt-BR');
  if (normalized.includes('café') || normalized.includes('cafe')) return 'Café da Manhã';
  if (normalized.includes('limp') || normalized.includes('lavand') || normalized.includes('camareir')) return 'Material de limpeza';
  if (normalized.includes('manut')) return 'Manutenção';
  if (normalized.includes('farm')) return 'Farmácia';
  return 'Estoque';
}

// Categorias editáveis; enquanto ninguém as altera, vale a lista padrão.
export function customCategoriesOf(data: Pick<InventoryData, 'categories' | 'categoriesConfigured'>): StockCategoryRecord[] {
  const list = data.categoriesConfigured ? Object.values(data.categories ?? {}) : DEFAULT_STOCK_CATEGORIES;
  return [...list].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
}

export function stockCategoriesOf(data: Pick<InventoryData, 'categories' | 'categoriesConfigured'>): StockCategoryRecord[] {
  return [...customCategoriesOf(data), SALES_CATEGORY];
}

export const STOCK_LOCATIONS = [
  'Almoxarifado central',
  'Rouparia limpa',
  'Lavanderia',
  'Manutenção',
  'Carrinho de limpeza',
  'Geladeira - Recepção',
];
