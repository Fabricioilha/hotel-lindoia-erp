import { requestToken, verifyUser, type BackendEnv } from '../lib/pocketbase';

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
]);

const MAX_DECODED_BYTES = 8 * 1024 * 1024;
const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';

export interface ParsedInvoiceItemPayload {
  supplierItemCode?: string;
  ean?: string;
  name: string;
  unit: string;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
}

export interface ParsedInvoiceDraftPayload {
  source: 'photo_ai';
  supplierName: string;
  supplierCnpj?: string;
  invoiceNumber?: string;
  accessKey?: string;
  date?: string;
  totalAmount: number;
  items: ParsedInvoiceItemPayload[];
  boletos?: { dueDate: string; amount: number }[];
  note?: string;
}

interface ParseInvoiceRequestBody {
  mimeType?: unknown;
  dataBase64?: unknown;
  fileName?: unknown;
}

const EXTRACTION_PROMPT = [
  'Você é um especialista em leitura de notas fiscais, DANFE, NFC-e, SAT e cupons de supermercado/padaria/atacarejo brasileiros.',
  'Extraia os dados da imagem ou PDF anexo e devolva APENAS um objeto JSON válido (sem markdown, sem comentários) seguindo exatamente este formato:',
  '{',
  '  "supplierName": "Nome do fornecedor ou estabelecimento",',
  '  "supplierCnpj": "Somente 14 dígitos do CNPJ se visível, senão null",',
  '  "invoiceNumber": "Número da NF, cupom ou COO se visível, senão null",',
  '  "accessKey": "Chave de acesso de 44 dígitos (somente números) se visível, senão null",',
  '  "date": "YYYY-MM-DD (data da compra/emissão) ou null",',
  '  "totalAmount": 0.00,',
  '  "items": [',
  '    {',
  '      "supplierItemCode": "código do item no fornecedor se houver ou null",',
  '      "ean": "código de barras EAN se houver ou null",',
  '      "name": "descrição legível do item",',
  '      "unit": "un., kg, cx, pct, L, fardo, etc.",',
  '      "quantity": 1,',
  '      "unitPrice": 0.00,',
  '      "totalPrice": 0.00',
  '    }',
  '  ],',
  '  "boletos": [',
  '    { "dueDate": "YYYY-MM-DD", "amount": 0.00 }',
  '  ],',
  '  "note": "observação curta relevante (ex: desconto global aplicado) ou null"',
  '}',
  'Regras obrigatórias:',
  '- Todos os valores monetários e quantidades devem ser números decimais com ponto (ex: 12.50), nunca strings.',
  '- Em cada item, totalPrice deve ser o valor líquido final do item (já descontando eventual desconto do item).',
  '- Se houver desconto global no cupom, distribua proporcionalmente ou informe em note, mantendo totalAmount igual ao total efetivamente pago.',
  '- Não invente itens que não estejam visíveis no documento.',
  '- Se não houver boletos/duplicatas com vencimento futuro na nota, retorne "boletos": [].',
].join('\n');

function toFiniteNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value !== 'string') return 0;
  const cleaned = value.trim().replace(/[R$\s]/g, '');
  if (!cleaned) return 0;
  // Handle both "1.234,56" (pt-BR) and "1234.56"
  const normalized = cleaned.includes(',')
    ? cleaned.replace(/\./g, '').replace(',', '.')
    : cleaned;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function roundQty(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function normalizeDateKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const raw = value.trim();
  let candidate = '';
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    candidate = `${iso[1]}-${iso[2]}-${iso[3]}`;
  } else {
    const br = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
    if (br) candidate = `${br[3]}-${br[2]}-${br[1]}`;
  }
  if (!candidate) return undefined;
  const dt = new Date(`${candidate}T00:00:00Z`);
  return Number.isFinite(dt.getTime()) && dt.toISOString().slice(0, 10) === candidate ? candidate : undefined;
}

function normalizeString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeDigits(value: unknown, exactLength?: number): string | undefined {
  const str = normalizeString(value);
  if (!str) return undefined;
  const digits = str.replace(/\D+/g, '');
  if (!digits) return undefined;
  if (exactLength && digits.length !== exactLength) return undefined;
  return digits;
}

function stripMarkdownFences(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

export function normalizeParsedInvoice(raw: unknown): ParsedInvoiceDraftPayload {
  const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rawItems = Array.isArray(data.items) ? data.items : [];

  const items: ParsedInvoiceItemPayload[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const name = normalizeString(rec.name);
    if (!name) continue;
    const rawQty = toFiniteNumber(rec.quantity);
    const quantity = rawQty > 0 ? roundQty(rawQty) : 1;
    let totalPrice = Math.max(0, roundMoney(toFiniteNumber(rec.totalPrice)));
    let unitPrice = Math.max(0, Math.round(toFiniteNumber(rec.unitPrice) * 10000) / 10000);
    if (totalPrice <= 0 && unitPrice > 0) {
      totalPrice = roundMoney(unitPrice * quantity);
    } else if (unitPrice <= 0 && totalPrice > 0) {
      unitPrice = Math.round((totalPrice / quantity) * 10000) / 10000;
    }
    const supplierItemCode = normalizeString(rec.supplierItemCode);
    const ean = normalizeDigits(rec.ean);
    items.push({
      ...(supplierItemCode ? { supplierItemCode } : {}),
      ...(ean && ean.length >= 8 ? { ean } : {}),
      name,
      unit: normalizeString(rec.unit) ?? 'un.',
      quantity,
      unitPrice,
      totalPrice,
    });
  }

  const rawBoletos = Array.isArray(data.boletos) ? data.boletos : [];
  const boletos: { dueDate: string; amount: number }[] = [];
  for (const entry of rawBoletos) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const dueDate = normalizeDateKey(rec.dueDate);
    const amount = roundMoney(toFiniteNumber(rec.amount));
    if (dueDate && amount > 0) boletos.push({ dueDate, amount });
  }

  const itemsSum = roundMoney(items.reduce((sum, item) => sum + item.totalPrice, 0));
  const rawTotal = roundMoney(toFiniteNumber(data.totalAmount));
  const totalAmount = rawTotal > 0 ? rawTotal : itemsSum;

  const supplierCnpj = normalizeDigits(data.supplierCnpj, 14);
  const invoiceNumber = normalizeString(data.invoiceNumber);
  const accessKey = normalizeDigits(data.accessKey, 44);
  const date = normalizeDateKey(data.date);
  const note = normalizeString(data.note);

  return {
    source: 'photo_ai',
    supplierName: normalizeString(data.supplierName) ?? '',
    ...(supplierCnpj ? { supplierCnpj } : {}),
    ...(invoiceNumber ? { invoiceNumber } : {}),
    ...(accessKey ? { accessKey } : {}),
    ...(date ? { date } : {}),
    totalAmount,
    items,
    ...(boletos.length > 0 ? { boletos } : {}),
    ...(note ? { note } : {}),
  };
}

export default async (request: Request, env: BackendEnv): Promise<Response> => {
  if (request.method !== 'POST') {
    return Response.json({ error: 'Método não permitido.' }, { status: 405 });
  }

  try {
    const token = requestToken(request);
    if (!token) {
      return Response.json({ error: 'Sessão inválida. Entre novamente.' }, { status: 401 });
    }
    const user = await verifyUser(env, token);
    if (user.role !== 'admin') {
      return Response.json(
        { error: 'Apenas a gerência pode enviar fotos ou PDFs de notas de compra para leitura automática.' },
        { status: 403 },
      );
    }

    let body: ParseInvoiceRequestBody;
    try {
      body = await request.json() as ParseInvoiceRequestBody;
    } catch {
      return Response.json({ error: 'JSON inválido.' }, { status: 400 });
    }

    const rawMime = typeof body?.mimeType === 'string' ? body.mimeType.trim().toLowerCase() : '';
    const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
    if (!ALLOWED_MIME_TYPES.has(mimeType)) {
      return Response.json(
        { error: 'Formato não suportado. Envie uma imagem JPG, PNG, WebP ou um arquivo PDF.' },
        { status: 400 },
      );
    }

    const rawBase64 = typeof body?.dataBase64 === 'string' ? body.dataBase64.trim() : '';
    const strippedBase64 = rawBase64.includes(',') ? rawBase64.slice(rawBase64.indexOf(',') + 1).trim() : rawBase64;
    const cleanBase64 = strippedBase64.replace(/\s+/g, '');
    if (!cleanBase64 || !/^[A-Za-z0-9+/=]+$/.test(cleanBase64)) {
      return Response.json({ error: 'Conteúdo do arquivo inválido ou vazio.' }, { status: 400 });
    }

    const estimatedBytes = Math.floor((cleanBase64.length * 3) / 4);
    if (estimatedBytes > MAX_DECODED_BYTES) {
      return Response.json(
        { error: 'O arquivo excede o limite de 8 MB. Envie uma imagem menor ou recortada.' },
        { status: 413 },
      );
    }

    const apiKey = (env.GEMINI_API_KEY ?? '').trim();
    if (!apiKey) {
      return Response.json(
        {
          error:
            'A leitura automática por foto/PDF requer configurar o secret GEMINI_API_KEY no Cloudflare Worker. Você ainda pode importar o XML da NF-e ou lançar os itens manualmente.',
        },
        { status: 503 },
      );
    }

    const model = (env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL;
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

    const geminiResponse = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              {
                inline_data: {
                  mime_type: mimeType,
                  data: cleanBase64,
                },
              },
              {
                text: EXTRACTION_PROMPT,
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json',
        },
      }),
    });

    if (!geminiResponse.ok) {
      const status = geminiResponse.status === 429 ? 429 : 502;
      const message = status === 429
        ? 'Limite temporário de leitura por IA atingido. Aguarde alguns instantes e tente novamente.'
        : 'O serviço de leitura automática não conseguiu processar o documento agora. Tente novamente ou lance manualmente.';
      return Response.json({ error: message }, { status });
    }

    const geminiPayload = await geminiResponse.json() as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
    };
    const rawText = (geminiPayload.candidates?.[0]?.content?.parts ?? [])
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .join('\n')
      .trim();

    if (!rawText) {
      return Response.json(
        { error: 'Não foi possível extrair texto legível desta imagem/PDF. Tente uma foto mais nítida ou digite os itens.' },
        { status: 502 },
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(stripMarkdownFences(rawText));
    } catch {
      return Response.json(
        { error: 'A leitura retornou um formato inesperado. Tente novamente com outra foto ou lance os itens manualmente.' },
        { status: 502 },
      );
    }

    const invoice = normalizeParsedInvoice(parsedJson);
    if (!invoice.supplierName && invoice.items.length === 0 && invoice.totalAmount <= 0) {
      return Response.json(
        { error: 'Nenhum item ou valor de nota foi identificado na imagem enviada. Tente uma foto mais nítida.' },
        { status: 422 },
      );
    }

    return Response.json({ invoice }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (cause) {
    const status = cause && typeof cause === 'object' && 'status' in cause && typeof cause.status === 'number'
      && cause.status >= 400 && cause.status <= 599
      ? cause.status
      : 500;
    return Response.json(
      { error: cause instanceof Error ? cause.message : 'Não foi possível ler a nota automaticamente.' },
      { status },
    );
  }
};
