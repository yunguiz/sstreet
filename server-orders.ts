import fs from 'fs';
import net from 'net';
import path from 'path';
import tls from 'tls';
import { fetchFromBling, ensureBlingAuthorized, getBlingStoreId } from './server-bling.js';
import { addOrderToMelhorEnvioCart } from './server-melhor-envio.js';
import {
  hasFirebaseAdminEnv,
  isBlingConflictError,
  isBlingRateLimitError,
} from './lib/blingToken.js';
import { getAdminFirestore } from './lib/firebaseAdmin.js';

const ORDERS_STORE_PATH = path.resolve(
  process.env.VERCEL ? '/tmp' : process.cwd(),
  '.street_orders.json'
);

export interface StoredOrderItem {
  id?: string;
  sku?: string;
  variantId?: number;
  name: string;
  price: number;
  quantity: number;
  selectedSize?: string;
  selectedColor?: string;
  image?: string;
}

export interface StoredOrder {
  orderId: number;
  orderNumber: string;
  status: 'open' | 'closed' | 'cancelled';
  paymentStatus: 'paid' | 'pending' | 'voided' | 'refunded';
  shippingStatus: 'unshipped' | 'shipped' | 'delivered' | 'unpacked';
  shippingCarrier: string;
  trackingNumber?: string | null;
  trackingUrl?: string | null;
  paymentMethod: string;
  paymentType?: string;
  paymentMethodId?: string;
  paymentStatusDetail?: string;
  installments?: number;
  orderSummary?: string;
  paymentId: string | number;
  pendingPaymentId?: string;
  endToEndId?: string;
  source?: string;
  userId?: string;
  blingOrderId?: number;
  blingOrderNumber?: number;
  blingSyncStatus?: 'synced' | 'pending' | 'failed' | 'skipped';
  blingSyncError?: string | null;
  blingSyncAttempts?: number;
  lastBlingSyncAt?: string | null;
  melhorEnvioCartId?: string;
  customer: {
    uid?: string;
    name: string;
    email: string;
    phone?: string;
    cpf?: string;
  };
  shippingAddress?: {
    name?: string;
    address: string;
    number: string;
    locality: string;
    city: string;
    province: string;
    zipcode: string;
    country?: string;
  };
  products: Array<{
    name: string;
    price: number;
    quantity: number;
    variant?: string;
    color?: string;
    sku?: string;
    variantId?: number;
    image?: string;
  }>;
  total: number;
  createdAt: string;
  paidAt?: string | null;
  shippedAt?: string | null;
  expiresAt?: string;
  expiresAtMs?: number;
  qrCode?: string;
  pixCopyPaste?: string;
  qrCodeBase64?: string;
  pixKey?: string;
  returnRequests?: Array<{
    protocol: string;
    reason: string;
    actionRequested: string;
    selectedItems: string[];
    details: string;
    createdAt: string;
  }>;
}

interface OrdersDatabase {
  lastOrderSequence: number;
  orders: StoredOrder[];
}

function loadOrdersDb(): OrdersDatabase {
  try {
    if (fs.existsSync(ORDERS_STORE_PATH)) {
      const raw = fs.readFileSync(ORDERS_STORE_PATH, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.orders)) {
        return {
          lastOrderSequence: Number(parsed.lastOrderSequence) || 1000,
          orders: parsed.orders,
        };
      }
    }
  } catch (err) {
    console.warn('[Orders Store] Erro ao carregar pedidos locais:', err);
  }
  return { lastOrderSequence: 1000, orders: [] };
}

function saveOrdersDb(db: OrdersDatabase): void {
  try {
    fs.writeFileSync(ORDERS_STORE_PATH, JSON.stringify(db, null, 2), 'utf8');
  } catch (err) {
    console.warn('[Orders Store] Erro ao salvar pedidos locais:', err);
  }
}

function upsertOrderInLocalDb(order: StoredOrder): void {
  const db = loadOrdersDb();
  db.lastOrderSequence = Math.max(db.lastOrderSequence, Number(order.orderId || 0));
  const idx = db.orders.findIndex(
    (o) =>
      String(o.paymentId) === String(order.paymentId) ||
      (order.orderId && Number(o.orderId) === Number(order.orderId))
  );
  if (idx >= 0) {
    db.orders[idx] = order;
  } else {
    db.orders.unshift(order);
  }
  saveOrdersDb(db);
}

function sanitizeOrderDocId(paymentId: string | number): string {
  return `mp_${String(paymentId).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

async function getNextOrderSequence(): Promise<number> {
  const localDb = loadOrdersDb();
  if (hasFirebaseAdminEnv()) {
    try {
      const fsDb = getAdminFirestore();
      const counterRef = fsDb.collection('counters').doc('orders');
      const nextSeq = await fsDb.runTransaction(async (tx) => {
        const snap = await tx.get(counterRef);
        const current = snap.exists ? Number(snap.data()?.lastOrderSequence || 1000) : 1000;
        const next = Math.max(current, localDb.lastOrderSequence) + 1;
        tx.set(counterRef, { lastOrderSequence: next, updatedAt: Date.now() }, { merge: true });
        return next;
      });
      localDb.lastOrderSequence = nextSeq;
      saveOrdersDb(localDb);
      return nextSeq;
    } catch (err) {
      console.warn('[Orders Store] Fallback contador local (Firestore counter indisponível):', err);
    }
  }
  localDb.lastOrderSequence += 1;
  saveOrdersDb(localDb);
  return localDb.lastOrderSequence;
}

export async function findExistingOrderByPaymentId(
  paymentId: string | number,
  extraRefs?: { pendingPaymentId?: string; endToEndId?: string }
): Promise<StoredOrder | null> {
  const pidStr = String(paymentId);
  const localDb = loadOrdersDb();
  const localMatch = localDb.orders.find(
    (o) =>
      String(o.paymentId) === pidStr ||
      (extraRefs?.pendingPaymentId && o.pendingPaymentId === extraRefs.pendingPaymentId) ||
      (extraRefs?.endToEndId && o.endToEndId === extraRefs.endToEndId)
  );
  if (localMatch) {
    return localMatch;
  }

  if (hasFirebaseAdminEnv()) {
    try {
      const fsDb = getAdminFirestore();
      const directDoc = await fsDb.collection('orders').doc(sanitizeOrderDocId(pidStr)).get();
      if (directDoc.exists) {
        return directDoc.data() as StoredOrder;
      }
      const querySnap = await fsDb
        .collection('orders')
        .where('paymentId', '==', pidStr)
        .limit(1)
        .get();
      if (!querySnap.empty) {
        return querySnap.docs[0].data() as StoredOrder;
      }
      if (extraRefs?.pendingPaymentId) {
        const pendingSnap = await fsDb
          .collection('orders')
          .where('pendingPaymentId', '==', extraRefs.pendingPaymentId)
          .limit(1)
          .get();
        if (!pendingSnap.empty) {
          return pendingSnap.docs[0].data() as StoredOrder;
        }
      }
      if (extraRefs?.endToEndId) {
        const e2eSnap = await fsDb
          .collection('orders')
          .where('endToEndId', '==', extraRefs.endToEndId)
          .limit(1)
          .get();
        if (!e2eSnap.empty) {
          return e2eSnap.docs[0].data() as StoredOrder;
        }
      }
    } catch (err) {
      console.warn('[Orders Store] Erro ao buscar pedido existente no Firestore:', err);
    }
  }

  return null;
}

export async function saveOrderToFirestore(order: StoredOrder): Promise<void> {
  if (!hasFirebaseAdminEnv()) return;
  try {
    const fsDb = getAdminFirestore();
    const docId = sanitizeOrderDocId(order.paymentId || order.orderId);
    const cleanData = JSON.parse(JSON.stringify(order));
    await fsDb.collection('orders').doc(docId).set(cleanData, { merge: true });
  } catch (err) {
    console.warn('[Orders Store] Erro ao salvar pedido no Firestore:', err);
  }
}

let cachedBlingPaymentMethods: { items: any[]; fetchedAt: number } | null = null;
let inFlightPaymentMethodsFetch: Promise<any[]> | null = null;

async function getBlingPaymentMethodId(paymentMethodLabel: string): Promise<number | null> {
  try {
    const now = Date.now();
    if (!cachedBlingPaymentMethods || now - cachedBlingPaymentMethods.fetchedAt > 60 * 60 * 1000) {
      if (!inFlightPaymentMethodsFetch) {
        inFlightPaymentMethodsFetch = fetchFromBling('/formas-pagamentos?limite=50')
          .then((res) => {
            const items = Array.isArray(res?.data) ? res.data : [];
            cachedBlingPaymentMethods = { items, fetchedAt: Date.now() };
            return items;
          })
          .finally(() => {
            inFlightPaymentMethodsFetch = null;
          });
      }
      await inFlightPaymentMethodsFetch;
    }

    const methods = cachedBlingPaymentMethods?.items || [];
    if (!methods.length) return null;

    const lower = (paymentMethodLabel || '').toLowerCase();
    if (lower.includes('pix')) {
      const pixMethod = methods.find(
        (m: any) => m.tipoPagamento === 17 || String(m.descricao || '').toLowerCase().includes('pix')
      );
      if (pixMethod?.id) return Number(pixMethod.id);
    }

    if (lower.includes('cart') || lower.includes('crédito') || lower.includes('credito')) {
      const instMatch = lower.match(/(\d+)x/);
      const installments = instMatch ? `${instMatch[1]}x` : '1x';
      const exactCard = methods.find(
        (m: any) =>
          m.tipoPagamento === 3 &&
          String(m.descricao || '').toLowerCase().includes(installments)
      );
      if (exactCard?.id) return Number(exactCard.id);

      const anyCard = methods.find((m: any) => m.tipoPagamento === 3);
      if (anyCard?.id) return Number(anyCard.id);
    }
  } catch (err) {
    console.warn('[Bling Order] Não foi possível consultar formas de pagamento:', err);
  }
  return null;
}

async function resolveOrCreateBlingContact(params: {
  customer: {
    name?: string;
    email: string;
    phone?: string;
    cpf?: string;
  };
  shippingAddress?: {
    street?: string;
    number?: string;
    complement?: string;
    neighborhood?: string;
    city?: string;
    state?: string;
    zip?: string;
  };
}): Promise<number | null> {
  const cleanCpf = String(params.customer.cpf || '').replace(/\D/g, '');
  const cleanPhone = String(params.customer.phone || '').replace(/\D/g, '');
  const email = (params.customer.email || '').trim().toLowerCase();
  const name = (params.customer.name || '').trim() || 'Cliente Street Store';

  // 1. Search by CPF if valid 11 digits
  if (cleanCpf.length === 11) {
    try {
      const resCpf = await fetchFromBling(`/contatos?numeroDocumento=${cleanCpf}&limite=5`);
      const found = Array.isArray(resCpf?.data) ? resCpf.data[0] : null;
      if (found?.id) return Number(found.id);
    } catch {
      // continue to search by email/name
    }
  }

  // 2. Search by email or name
  const searchKey = email && email !== 'streetstore364@gmail.com' ? email : name;
  if (searchKey && searchKey !== 'Cliente Street Store') {
    try {
      const resQuery = await fetchFromBling(`/contatos?pesquisa=${encodeURIComponent(searchKey)}&limite=10`);
      const list = Array.isArray(resQuery?.data) ? resQuery.data : [];
      const exact = list.find(
        (c: any) =>
          (email && String(c.email || '').toLowerCase() === email) ||
          (cleanCpf && String(c.numeroDocumento || '').replace(/\D/g, '') === cleanCpf) ||
          String(c.nome || '').trim().toLowerCase() === name.toLowerCase()
      );
      if (exact?.id) return Number(exact.id);
    } catch {
      // continue to create contact
    }
  }

  // 3. Create customer contact in Bling
  try {
    const contactPayload: Record<string, any> = {
      nome: name,
      tipo: 'F',
      situacao: 'A',
    };
    if (cleanCpf.length === 11) {
      contactPayload.numeroDocumento = cleanCpf;
    }
    if (email && email.includes('@')) {
      contactPayload.email = email;
    }
    if (cleanPhone.length >= 10) {
      contactPayload.celular = cleanPhone;
    }
    if (params.shippingAddress?.street && params.shippingAddress?.city) {
      contactPayload.endereco = {
        geral: {
          endereco: params.shippingAddress.street,
          numero: params.shippingAddress.number || 'S/N',
          complemento: params.shippingAddress.complement || '',
          bairro: params.shippingAddress.neighborhood || 'Centro',
          cep: (params.shippingAddress.zip || '').replace(/\D/g, ''),
          municipio: params.shippingAddress.city,
          uf: (params.shippingAddress.state || 'MG').toUpperCase().slice(0, 2),
        },
      };
    }

    const created = await fetchFromBling('/contatos', {
      method: 'POST',
      body: JSON.stringify(contactPayload),
    });
    if (created?.data?.id) {
      console.log(`[Bling Contact] Contato criado no Bling: ${name} (ID: ${created.data.id})`);
      return Number(created.data.id);
    }
  } catch (createErr: any) {
    if (isBlingConflictError(createErr)) {
      console.warn('[Bling Contact] Conflito (409) ao criar contato; consultando cadastro existente de forma idempotente.');
      if (cleanCpf.length === 11) {
        try {
          const resCpf = await fetchFromBling(`/contatos?numeroDocumento=${cleanCpf}&limite=5`);
          const found = Array.isArray(resCpf?.data) ? resCpf.data[0] : null;
          if (found?.id) return Number(found.id);
        } catch {
          // continue
        }
      }
      if (searchKey && searchKey !== 'Cliente Street Store') {
        try {
          const resQuery = await fetchFromBling(`/contatos?pesquisa=${encodeURIComponent(searchKey)}&limite=10`);
          const list = Array.isArray(resQuery?.data) ? resQuery.data : [];
          const exact = list.find(
            (c: any) =>
              (email && String(c.email || '').toLowerCase() === email) ||
              (cleanCpf && String(c.numeroDocumento || '').replace(/\D/g, '') === cleanCpf)
          ) || list[0];
          if (exact?.id) return Number(exact.id);
        } catch {
          // continue
        }
      }
    } else {
      console.warn('[Bling Contact] Falha ao criar contato específico no Bling, tentando Consumidor Final:', createErr?.message || createErr);
    }
  }

  // 4. Fallback to "Consumidor Final" contact in Bling
  try {
    const fallbackRes = await fetchFromBling('/contatos?pesquisa=Consumidor%20Final&limite=5');
    const fallbackContact = Array.isArray(fallbackRes?.data) ? fallbackRes.data[0] : null;
    if (fallbackContact?.id) return Number(fallbackContact.id);
  } catch {
    // ignore
  }

  return null;
}

const SKU_BLING_ID_TTL_MS = 30 * 60 * 1000;

interface BlingProductResolution {
  id: number | null;
  codeCollides: boolean;
}

const skuBlingIdCache = new Map<string, { result: BlingProductResolution; expiresAt: number }>();
const inFlightSkuLookups = new Map<string, Promise<BlingProductResolution>>();

function normalizeBlingLookupText(value?: string): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripSizeSuffixForSearch(rawName?: string): string {
  const cleaned = String(rawName || '')
    .replace(/\s*(?:-|–|\||\/\/)\s*tam(?:anho)?\.?\s*[a-z0-9]+$/i, '')
    .replace(/\s*\((?:tam(?:anho)?\.?\s*)?(?:pp|p|m|g|gg|xg|xgg|xxg|g[1-4]|\d{2}|unico|único|tamanho\s+unico|tamanho\s+único)\)\s*$/i, '')
    .replace(/\s*:\s*(?:pp|p|m|g|gg|xg|xgg|xxg|g[1-4]|\d{2})\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length >= 3 ? cleaned : String(rawName || '').trim();
}

function pickBestBlingProductMatch(
  candidates: any[],
  opts: {
    cleanSku: string;
    cleanName: string;
    selectedSize?: string;
    selectedColor?: string;
  }
): any | null {
  const active = candidates.filter((p) => p?.id && p?.situacao !== 'I' && p?.situacao !== 'E');
  if (active.length === 0) return null;

  const targetSkuLow = opts.cleanSku.toLowerCase();
  const baseNameNorm = normalizeBlingLookupText(stripSizeSuffixForSearch(opts.cleanName));
  const fullNameNorm = normalizeBlingLookupText(opts.cleanName);
  const nameTokens = baseNameNorm.split(' ').filter((t) => t.length >= 2);
  const sizeNorm = normalizeBlingLookupText(opts.selectedSize);
  const hasRealSize = Boolean(sizeNorm) && sizeNorm !== 'unico' && sizeNorm !== 'tamanho unico';
  const colorNorm = normalizeBlingLookupText(opts.selectedColor);
  const hasRealColor = Boolean(colorNorm) && colorNorm !== 'cor unica' && colorNorm !== 'padrao';

  let best: any = null;
  let bestScore = 0;

  for (const prod of active) {
    let score = 0;
    const pSku = String(prod.codigo || '').trim().toLowerCase();
    const pNameRaw = String(prod.nome || '');
    const pNameNorm = normalizeBlingLookupText(pNameRaw);

    const exactSkuMatch = Boolean(targetSkuLow) && pSku === targetSkuLow;
    if (exactSkuMatch) {
      score += 120;
    }

    let nameMatched = false;
    if (fullNameNorm && pNameNorm === fullNameNorm) {
      score += 80;
      nameMatched = true;
    } else if (baseNameNorm && (pNameNorm === baseNameNorm || pNameNorm.startsWith(`${baseNameNorm} `))) {
      score += 60;
      nameMatched = true;
    } else if (nameTokens.length > 0 && nameTokens.every((tok) => pNameNorm.includes(tok))) {
      score += 40;
      nameMatched = true;
    }

    // Never match an unrelated product returned by a broad query
    if (!exactSkuMatch && !nameMatched) {
      continue;
    }

    if (hasRealSize) {
      const sizeTokenRegex = new RegExp(`(?:^|[:;\\-\\s])(?:tam(?:anho)?[:\\s]*)?${sizeNorm}(?:$|[:;\\-\\s])`, 'i');
      if (sizeTokenRegex.test(pNameRaw.trim()) || sizeTokenRegex.test(pNameNorm) || (pSku && pSku.endsWith(sizeNorm))) {
        score += 30;
      }
    }

    if (hasRealColor && pNameNorm.includes(colorNorm)) {
      score += 18;
    }

    if (prod.formato !== 'V') {
      score += 12;
    }

    if (score > bestScore) {
      bestScore = score;
      best = prod;
    }
  }

  return best;
}

async function resolveBlingProductIdBySku(
  sku?: string,
  fallbackName?: string,
  options?: { selectedSize?: string; selectedColor?: string }
): Promise<BlingProductResolution> {
  const cleanSku = String(sku || '').trim();
  const cleanName = String(fallbackName || '').trim();
  const selectedSize = String(options?.selectedSize || '').trim();
  const selectedColor = String(options?.selectedColor || '').trim();

  if (!cleanSku && !cleanName) {
    return { id: null, codeCollides: false };
  }

  const cacheKey = `${cleanSku.toLowerCase()}||${normalizeBlingLookupText(cleanName)}||${normalizeBlingLookupText(selectedSize)}||${normalizeBlingLookupText(selectedColor)}`;
  const cached = skuBlingIdCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.result;
  }

  const existing = inFlightSkuLookups.get(cacheKey);
  if (existing) {
    return existing;
  }

  const promise = (async (): Promise<BlingProductResolution> => {
    let resolvedId: number | null = null;
    let parentFallbackId: number | null = null;
    let codeCollides = false;

    try {
      // 1. Direct lookup by codigos[] (active products first)
      if (cleanSku) {
        let activeLookupOk = false;
        let allStatusLookupOk = false;
        try {
          const res = await fetchFromBling(
            `/produtos?codigos[]=${encodeURIComponent(cleanSku)}&criterio=2&limite=10`
          );
          activeLookupOk = true;
          const list = Array.isArray(res?.data) ? res.data : [];
          const exactMatches = list.filter(
            (p: any) => String(p.codigo || '').trim().toLowerCase() === cleanSku.toLowerCase()
          );
          const candidateMatches = exactMatches.length > 0 ? exactMatches : list;
          if (candidateMatches.length > 0) {
            codeCollides = true;
            const preferred =
              pickBestBlingProductMatch(candidateMatches, {
                cleanSku,
                cleanName,
                selectedSize,
                selectedColor,
              }) || candidateMatches[0];
            if (preferred?.id) {
              const isParentWithVariantHint =
                preferred.formato === 'V' &&
                (Boolean(selectedSize && !/^(?:unico|único|tamanho\s+[uú]nico)$/i.test(selectedSize)) ||
                  Boolean(selectedColor && !/^cor\s+[uú]nica$/i.test(selectedColor)));
              if (isParentWithVariantHint && cleanName) {
                parentFallbackId = Number(preferred.id);
              } else {
                resolvedId = Number(preferred.id);
              }
            }
          }
        } catch {
          // continue to fallback checks
        }

        // If active codigos[] returned nothing, check criterio=5 (all statuses) to detect code collision
        // so we never send a code that already exists in Bling without produto.id
        if (!resolvedId && !parentFallbackId) {
          try {
            const allStatusRes = await fetchFromBling(
              `/produtos?codigos[]=${encodeURIComponent(cleanSku)}&criterio=5&limite=5`
            );
            allStatusLookupOk = true;
            const allList = Array.isArray(allStatusRes?.data) ? allStatusRes.data : [];
            const exactAny =
              allList.find(
                (p: any) => String(p.codigo || '').trim().toLowerCase() === cleanSku.toLowerCase()
              ) || allList[0];
            if (exactAny) {
              codeCollides = true;
              if (exactAny.situacao === 'A' && exactAny.id) {
                resolvedId = Number(exactAny.id);
              }
            }
          } catch {
            // continue to name fallback
          }
        }

        // If neither codigos[] check succeeded, assume possible collision so we never trigger code 27
        if (!activeLookupOk && !allStatusLookupOk && !resolvedId && !parentFallbackId) {
          codeCollides = true;
        }
      }

      // 2. Fallback lookup by pesquisa / nome using item name when variantId & codigos[] did not resolve
      if (!resolvedId && cleanName) {
        const searchTerm = stripSizeSuffixForSearch(cleanName);
        if (searchTerm.length >= 3) {
          try {
            const searchRes = await fetchFromBling(
              `/produtos?nome=${encodeURIComponent(searchTerm)}&pesquisa=${encodeURIComponent(searchTerm)}&criterio=2&limite=20`
            );
            const candidates = Array.isArray(searchRes?.data) ? searchRes.data : [];
            const matched = pickBestBlingProductMatch(candidates, {
              cleanSku,
              cleanName,
              selectedSize,
              selectedColor,
            });
            if (matched?.id) {
              resolvedId = Number(matched.id);
            }
          } catch {
            // ignore search failure
          }
        }
      }

      if (!resolvedId && parentFallbackId) {
        resolvedId = parentFallbackId;
      }

      const result: BlingProductResolution = { id: resolvedId, codeCollides };
      skuBlingIdCache.set(cacheKey, { result, expiresAt: Date.now() + SKU_BLING_ID_TTL_MS });
      return result;
    } catch {
      return { id: parentFallbackId, codeCollides };
    } finally {
      inFlightSkuLookups.delete(cacheKey);
    }
  })();

  inFlightSkuLookups.set(cacheKey, promise);
  return promise;
}

const inFlightBlingOrderSyncs = new Map<string, Promise<{ blingOrderId?: number; blingOrderNumber?: number; error?: string }>>();

async function lookupExistingBlingOrderByStoreNumber(orderNumber: string): Promise<{ blingOrderId?: number; blingOrderNumber?: number } | null> {
  try {
    const res = await fetchFromBling(`/pedidos/vendas?numeroLoja=${encodeURIComponent(orderNumber)}&limite=5`);
    const list = Array.isArray(res?.data) ? res.data : [];
    const match = list.find((o: any) => String(o.numeroLoja || '').trim() === orderNumber.trim()) || list[0];
    if (match?.id) {
      return {
        blingOrderId: Number(match.id),
        blingOrderNumber: match.numero ? Number(match.numero) : undefined,
      };
    }
  } catch {
    // ignore
  }
  return null;
}

function buildOrderSummary(items: StoredOrderItem[], total: number): string {
  const validItems = Array.isArray(items) ? items.filter((it) => it && it.name) : [];
  if (validItems.length === 0) {
    return `Pedido R$ ${Number(total || 0).toFixed(2).replace('.', ',')}`;
  }
  const parts = validItems.slice(0, 4).map((it) => {
    const qty = Number(it.quantity || 1);
    const size = it.selectedSize ? ` (${it.selectedSize})` : '';
    return `${qty}x ${it.name}${size}`;
  });
  const suffix = validItems.length > 4 ? ` +${validItems.length - 4} item(ns)` : '';
  return `${parts.join(', ')}${suffix}`;
}

function isCardPaymentHint(paymentMethod?: string, paymentType?: string, pendingPaymentId?: string): boolean {
  const typeLower = String(paymentType || '').toLowerCase();
  if (typeLower.includes('card')) return true;
  const methodLower = String(paymentMethod || '').toLowerCase();
  if (
    methodLower.includes('cartão') ||
    methodLower.includes('cartao') ||
    methodLower.includes('crédito') ||
    methodLower.includes('credito') ||
    methodLower.includes('débito') ||
    methodLower.includes('debito') ||
    methodLower.includes('credit_card') ||
    methodLower.includes('debit_card') ||
    methodLower.includes('prepaid_card')
  ) {
    return true;
  }
  if (String(pendingPaymentId || '').toLowerCase().startsWith('card_st_')) return true;
  return false;
}

async function syncOrderToBling(params: {
  orderNumber: string;
  paymentMethod: string;
  paymentStatus?: string;
  paymentId: string | number;
  customer: {
    name?: string;
    email: string;
    phone?: string;
    cpf?: string;
  };
  items: StoredOrderItem[];
  shippingAddress?: {
    street?: string;
    number?: string;
    complement?: string;
    neighborhood?: string;
    city?: string;
    state?: string;
    zip?: string;
    name?: string;
  };
  total: number;
  nowIso: string;
}): Promise<{ blingOrderId?: number; blingOrderNumber?: number; error?: string }> {
  const syncKey = `${params.orderNumber}:${params.paymentId}`;
  const inFlight = inFlightBlingOrderSyncs.get(syncKey);
  if (inFlight) {
    return inFlight;
  }

  const runSync = (async () => {
    if (!(await ensureBlingAuthorized())) {
      const msg = 'Bling OAuth não autorizado no momento; sincronização do pedido adiada.';
      console.warn('[Bling Order]', msg);
      return { error: msg };
    }

  const todayDate = params.nowIso.slice(0, 10);
  const contactId = await resolveOrCreateBlingContact({
    customer: params.customer,
    shippingAddress: params.shippingAddress,
  });

  if (!contactId) {
    const msg = 'Não foi possível resolver contato.id no Bling.';
    console.error('[Bling Order]', msg);
    return { error: msg };
  }

  const blingItems: any[] = [];
  for (let idx = 0; idx < (params.items || []).length; idx++) {
    const it = params.items[idx];
    const rawSku = (it.sku || '').trim();
    const isSyntheticSku = !rawSku || /^ST-/i.test(rawSku);
    let prodId = it.variantId && Number(it.variantId) > 0 ? Number(it.variantId) : null;
    let codeCollides = false;

    if (!prodId) {
      const resolved = await resolveBlingProductIdBySku(rawSku || undefined, it.name, {
        selectedSize: it.selectedSize,
        selectedColor: it.selectedColor,
      });
      prodId = resolved.id;
      codeCollides = resolved.codeCollides;
    }

    const itemObj: Record<string, any> = {
      unidade: 'UN',
      descricao: it.name,
      quantidade: Number(it.quantity || 1),
      valor: Number(it.price || 0),
    };

    if (prodId && prodId > 0) {
      itemObj.produto = { id: prodId };
      if (rawSku && !isSyntheticSku) {
        itemObj.codigo = rawSku;
      }
    } else if (rawSku && !isSyntheticSku && !codeCollides) {
      // Only include codigo when it does NOT collide with an existing product in Bling
      itemObj.codigo = rawSku;
    }

    blingItems.push(itemObj);
  }

  if (blingItems.length === 0) {
    blingItems.push({
      unidade: 'UN',
      descricao: `Pedido Online ${params.orderNumber}`,
      quantidade: 1,
      valor: Number(params.total || 0),
    });
  }

  const itemsSubtotal = blingItems.reduce((sum, it) => sum + Number(it.valor) * Number(it.quantidade), 0);
  const shippingDiff = Math.max(0, Number((Number(params.total || 0) - itemsSubtotal).toFixed(2)));
  const paymentMethodBlingId = await getBlingPaymentMethodId(params.paymentMethod);

  const blingStoreId = getBlingStoreId();
  const isApprovedOrder = !params.paymentStatus || params.paymentStatus === 'paid' || params.paymentStatus === 'approved';

  const blingPayload: Record<string, any> = {
    numeroLoja: params.orderNumber,
    data: todayDate,
    dataSaida: todayDate,
    loja: { id: blingStoreId },
    ...(isApprovedOrder ? { situacao: { id: 9 } } : {}),
    contato: { id: contactId },
    observacoes: `[STREET STORE SITE] Pedido ${params.orderNumber} | Pago via ${params.paymentMethod} (MP ID: ${params.paymentId}) | Cliente: ${params.customer.name || 'Cliente'} (${params.customer.email})${params.customer.phone ? ` | WhatsApp: ${params.customer.phone}` : ''}`,
    itens: blingItems,
  };

  if (params.shippingAddress?.street || shippingDiff > 0) {
    blingPayload.transporte = {
      fretePorConta: shippingDiff > 0 ? 0 : 9,
      frete: shippingDiff,
      ...(params.shippingAddress?.street
        ? {
            etiqueta: {
              nome: params.shippingAddress.name || params.customer.name || 'Cliente Street Store',
              endereco: params.shippingAddress.street,
              numero: params.shippingAddress.number || 'S/N',
              complemento: params.shippingAddress.complement || '',
              municipio: params.shippingAddress.city || '',
              uf: (params.shippingAddress.state || '').toUpperCase().slice(0, 2),
              cep: (params.shippingAddress.zip || '').replace(/\D/g, ''),
              bairro: params.shippingAddress.neighborhood || 'Centro',
              nomePais: 'BRASIL',
            },
          }
        : {}),
    };
  }

  if (paymentMethodBlingId) {
    blingPayload.parcelas = [
      {
        dataVencimento: todayDate,
        valor: Number(params.total || itemsSubtotal),
        observacoes: `Pagamento aprovado MP ${params.paymentId}`,
        formaPagamento: { id: paymentMethodBlingId },
      },
    ];
  }

  let primaryErrorMsg = '';
  try {
    console.log(
      `[Orders Store] Enviando pedido ${params.orderNumber} para Bling ERP (loja: ${blingStoreId}, situacao: ${isApprovedOrder ? 9 : 'padrao'}, metodo: ${params.paymentMethod}, MP ID: ${params.paymentId})...`
    );
    const blingRes = await fetchFromBling('/pedidos/vendas', {
      method: 'POST',
      body: JSON.stringify(blingPayload),
    });
    if (blingRes?.data?.id) {
      console.log(`[Orders Store] Pedido ${params.orderNumber} sincronizado no Bling ERP (ID: ${blingRes.data.id}).`);
      return {
        blingOrderId: Number(blingRes.data.id),
        blingOrderNumber: blingRes.data.numero ? Number(blingRes.data.numero) : undefined,
      };
    }
  } catch (blingErr: any) {
    primaryErrorMsg = blingErr?.message || String(blingErr);

    // 409 Conflict = order likely already exists in Bling under this numeroLoja; resolve idempotently
    if (isBlingConflictError(blingErr)) {
      const existingBling = await lookupExistingBlingOrderByStoreNumber(params.orderNumber);
      if (existingBling?.blingOrderId) {
        console.log(`[Orders Store] Pedido ${params.orderNumber} já existia no Bling (409 idempotente -> ID: ${existingBling.blingOrderId}).`);
        return existingBling;
      }
      return { error: primaryErrorMsg };
    }

    // Do NOT trigger a second POST attempt on 429 Rate Limit or 401 Auth failure — fail fast & let retry queue handle it
    if (isBlingRateLimitError(blingErr) || primaryErrorMsg.includes('[401]')) {
      console.warn('[Orders Store] Envio ao Bling adiado por cota/autenticação (sem duplicar POST):', primaryErrorMsg);
      return { error: primaryErrorMsg };
    }

    console.error('[Orders Store] Falha no envio completo ao Bling ERP:', primaryErrorMsg);

    // Clean fallback retry without optional parcelas / transporte, preserving loja.id and produto: { id }
    // whenever resolved and omitting codigo for unresolved items (or on code 27 duplicate-code errors)
    const isDuplicateItemCodeErr =
      /"code"\s*:\s*27\b/i.test(primaryErrorMsg) ||
      /j[aá]\s+existem/i.test(primaryErrorMsg) ||
      /VALIDATION_ERROR/i.test(primaryErrorMsg);
    try {
      const fallbackPayload = {
        numeroLoja: params.orderNumber,
        data: todayDate,
        dataSaida: todayDate,
        loja: { id: blingStoreId },
        contato: { id: contactId },
        observacoes: blingPayload.observacoes,
        itens: blingItems.map((it) => {
          const fallbackItem: Record<string, any> = {
            unidade: 'UN',
            descricao: it.descricao,
            quantidade: it.quantidade,
            valor: it.valor,
          };
          if (it.produto?.id && Number(it.produto.id) > 0) {
            fallbackItem.produto = { id: Number(it.produto.id) };
            if (it.codigo && !isDuplicateItemCodeErr) {
              fallbackItem.codigo = it.codigo;
            }
          }
          return fallbackItem;
        }),
      };
      const retryRes = await fetchFromBling('/pedidos/vendas', {
        method: 'POST',
        body: JSON.stringify(fallbackPayload),
      });
      if (retryRes?.data?.id) {
        console.log(`[Orders Store] Pedido ${params.orderNumber} sincronizado no Bling ERP (fallback ID: ${retryRes.data.id}).`);
        return {
          blingOrderId: Number(retryRes.data.id),
          blingOrderNumber: retryRes.data.numero ? Number(retryRes.data.numero) : undefined,
        };
      }
    } catch (retryErr: any) {
      if (isBlingConflictError(retryErr)) {
        const existingBling = await lookupExistingBlingOrderByStoreNumber(params.orderNumber);
        if (existingBling?.blingOrderId) {
          return existingBling;
        }
      }
      const retryMsg = retryErr?.message || String(retryErr);
      console.error('[Orders Store] Fallback no Bling ERP também falhou:', retryMsg);
      return { error: retryMsg };
    }
  }

  return { error: primaryErrorMsg || 'Resposta sem ID ao criar pedido no Bling ERP.' };
  })().finally(() => {
    inFlightBlingOrderSyncs.delete(syncKey);
  });

  inFlightBlingOrderSyncs.set(syncKey, runSync);
  return runSync;
}

const inFlightOrderCreations = new Map<
  string,
  Promise<{
    success: boolean;
    id: number;
    number: string;
    blingOrderId?: number;
    blingOrderNumber?: number;
    blingSyncStatus?: 'synced' | 'pending' | 'failed' | 'skipped';
    blingSyncError?: string;
    melhorEnvioCartId?: string;
    alreadyExisted?: boolean;
  }>
>();

export async function createStoreOrder(params: {
  customer: {
    uid?: string;
    name?: string;
    email: string;
    phone?: string;
    cpf?: string;
  };
  items: StoredOrderItem[];
  shippingAddress?: {
    street?: string;
    number?: string;
    complement?: string;
    neighborhood?: string;
    city?: string;
    state?: string;
    zip?: string;
    name?: string;
    phone?: string;
  };
  shippingServiceId?: number;
  shippingCarrier?: string;
  paymentMethod: string;
  paymentType?: string;
  paymentMethodId?: string;
  paymentStatusDetail?: string;
  installments?: number;
  orderSummary?: string;
  paymentId: string | number;
  pendingPaymentId?: string;
  endToEndId?: string;
  source?: string;
  userId?: string;
  paidAt?: string;
  skipBling?: boolean;
  skipMelhorEnvio?: boolean;
  total: number;
}): Promise<{
  success: boolean;
  id: number;
  number: string;
  blingOrderId?: number;
  blingOrderNumber?: number;
  blingSyncStatus?: 'synced' | 'pending' | 'failed' | 'skipped';
  blingSyncError?: string;
  melhorEnvioCartId?: string;
  alreadyExisted?: boolean;
}> {
  const creationKey = String(params.paymentId || params.pendingPaymentId || '');
  if (creationKey) {
    const activeCreation = inFlightOrderCreations.get(creationKey);
    if (activeCreation) {
      return activeCreation;
    }
  }

  const executeCreation = (async () => {
  const existing = await findExistingOrderByPaymentId(params.paymentId, {
    pendingPaymentId: params.pendingPaymentId,
    endToEndId: params.endToEndId,
  });

  if (existing) {
    let updated = false;
    const resolvedUid = params.userId || params.customer?.uid;
    if (resolvedUid && !existing.userId) {
      existing.userId = resolvedUid;
      existing.customer = { ...existing.customer, uid: resolvedUid };
      updated = true;
    }
    if (params.pendingPaymentId && !existing.pendingPaymentId) {
      existing.pendingPaymentId = params.pendingPaymentId;
      updated = true;
    }
    if (existing.paymentStatus !== 'paid') {
      existing.paymentStatus = 'paid';
      existing.paidAt = existing.paidAt || params.paidAt || new Date().toISOString();
      updated = true;
    }
    if (params.paymentMethod && (!existing.paymentMethod || existing.paymentMethod.toLowerCase().includes('online'))) {
      existing.paymentMethod = params.paymentMethod;
      updated = true;
    }
    if (params.paymentType && !existing.paymentType) {
      existing.paymentType = params.paymentType;
      updated = true;
    }
    if (params.paymentMethodId && !existing.paymentMethodId) {
      existing.paymentMethodId = params.paymentMethodId;
      updated = true;
    }
    if (params.paymentStatusDetail && !existing.paymentStatusDetail) {
      existing.paymentStatusDetail = params.paymentStatusDetail;
      updated = true;
    }
    if (params.installments && !existing.installments) {
      existing.installments = Number(params.installments);
      updated = true;
    }
    if ((!existing.products || existing.products.length === 0) && Array.isArray(params.items) && params.items.length > 0) {
      existing.products = params.items.map((it) => ({
        name: it.name,
        price: Number(it.price || 0),
        quantity: Number(it.quantity || 1),
        variant: it.selectedSize || 'Tamanho Único',
        ...(it.selectedColor ? { color: it.selectedColor } : {}),
        sku: it.sku,
        variantId: it.variantId,
        image: it.image || '',
      }));
      updated = true;
    }
    if (!existing.orderSummary) {
      const summaryItems =
        params.items && params.items.length > 0
          ? params.items
          : (existing.products || []).map((p) => ({
              name: p.name,
              price: p.price,
              quantity: p.quantity,
              selectedSize: p.variant,
              selectedColor: p.color,
              sku: p.sku,
              variantId: p.variantId,
              image: p.image,
            }));
      existing.orderSummary = params.orderSummary || buildOrderSummary(summaryItems, existing.total);
      updated = true;
    }
    if (!existing.shippingAddress && params.shippingAddress) {
      existing.shippingAddress = {
        name: params.shippingAddress.name || existing.customer.name || 'Cliente Street Store',
        address: params.shippingAddress.street || 'Rua Principal',
        number: params.shippingAddress.number || 'S/N',
        locality: params.shippingAddress.neighborhood || 'Centro',
        city: params.shippingAddress.city || 'Itabira',
        province: params.shippingAddress.state || 'MG',
        zipcode: (params.shippingAddress.zip || '').replace(/\D/g, ''),
        country: 'BR',
      };
      updated = true;
    }

    // If previous save missed Bling sync and skipBling is false, retry Bling sync idempotently
    if (!existing.blingOrderId && !params.skipBling) {
      try {
        const blingSync = await syncOrderToBling({
          orderNumber: existing.orderNumber,
          paymentMethod: existing.paymentMethod,
          paymentStatus: 'paid',
          paymentId: existing.paymentId,
          customer: existing.customer,
          items: (params.items && params.items.length > 0) ? params.items : existing.products.map((p) => ({
            name: p.name,
            price: p.price,
            quantity: p.quantity,
            sku: p.sku,
            variantId: p.variantId,
            selectedSize: p.variant,
            selectedColor: p.color,
            image: p.image,
          })),
          shippingAddress: params.shippingAddress,
          total: existing.total,
          nowIso: existing.paidAt || existing.createdAt,
        });
        existing.blingSyncAttempts = (existing.blingSyncAttempts || 0) + 1;
        existing.lastBlingSyncAt = new Date().toISOString();
        if (blingSync.blingOrderId) {
          existing.blingOrderId = blingSync.blingOrderId;
          existing.blingOrderNumber = blingSync.blingOrderNumber;
          existing.blingSyncStatus = 'synced';
          existing.blingSyncError = null;
        } else {
          existing.blingSyncStatus = 'failed';
          existing.blingSyncError = blingSync.error || 'Falha temporária ao enviar pedido ao Bling ERP';
        }
      } catch (blingErr: any) {
        existing.blingSyncAttempts = (existing.blingSyncAttempts || 0) + 1;
        existing.lastBlingSyncAt = new Date().toISOString();
        existing.blingSyncStatus = 'failed';
        existing.blingSyncError = blingErr?.message || String(blingErr);
        console.error(`[Orders Store] Erro ao reenviar pedido existente ${existing.orderNumber} para Bling:`, existing.blingSyncError);
      }
      updated = true;
    }

    if (updated) {
      try {
        upsertOrderInLocalDb(existing);
      } catch (localErr) {
        console.error(`[Orders Store] Erro ao atualizar pedido existente ${existing.orderNumber} localmente:`, localErr);
      }
      try {
        await saveOrderToFirestore(existing);
      } catch (fsErr) {
        console.error(`[Orders Store] Erro ao atualizar pedido existente ${existing.orderNumber} no Firestore:`, fsErr);
      }
    }

    return {
      success: true,
      id: existing.orderId,
      number: existing.orderNumber,
      blingOrderId: existing.blingOrderId,
      blingOrderNumber: existing.blingOrderNumber,
      blingSyncStatus: existing.blingSyncStatus,
      blingSyncError: existing.blingSyncError || undefined,
      melhorEnvioCartId: existing.melhorEnvioCartId,
      alreadyExisted: true,
    };
  }

  const orderId = await getNextOrderSequence();
  const orderNumber = `#${orderId}`;
  const nowIso = params.paidAt || new Date().toISOString();
  const resolvedUid = params.userId || params.customer?.uid;

  const newOrder: StoredOrder = {
    orderId,
    orderNumber,
    status: 'open',
    paymentStatus: 'paid',
    shippingStatus: 'unshipped',
    shippingCarrier: params.shippingCarrier || 'Correios / Transportadora',
    trackingNumber: null,
    trackingUrl: null,
    paymentMethod: params.paymentMethod,
    ...(params.paymentType ? { paymentType: params.paymentType } : {}),
    ...(params.paymentMethodId ? { paymentMethodId: params.paymentMethodId } : {}),
    ...(params.paymentStatusDetail ? { paymentStatusDetail: params.paymentStatusDetail } : {}),
    ...(params.installments ? { installments: Number(params.installments) } : {}),
    orderSummary: params.orderSummary || buildOrderSummary(params.items || [], params.total),
    paymentId: String(params.paymentId),
    ...(params.pendingPaymentId ? { pendingPaymentId: params.pendingPaymentId } : {}),
    ...(params.endToEndId ? { endToEndId: params.endToEndId } : {}),
    ...(params.source ? { source: params.source } : {}),
    ...(resolvedUid ? { userId: resolvedUid } : {}),
    blingSyncStatus: params.skipBling ? 'skipped' : 'pending',
    blingSyncAttempts: 0,
    customer: {
      ...(resolvedUid ? { uid: resolvedUid } : {}),
      name: params.customer.name?.trim() || 'Cliente Street Store',
      email: params.customer.email,
      phone: params.customer.phone || '',
      cpf: params.customer.cpf,
    },
    shippingAddress: params.shippingAddress
      ? {
          name: params.shippingAddress.name || params.customer.name || 'Cliente Street Store',
          address: params.shippingAddress.street || 'Rua Principal',
          number: params.shippingAddress.number || 'S/N',
          locality: params.shippingAddress.neighborhood || 'Centro',
          city: params.shippingAddress.city || 'Itabira',
          province: params.shippingAddress.state || 'MG',
          zipcode: (params.shippingAddress.zip || '').replace(/\D/g, ''),
          country: 'BR',
        }
      : undefined,
    products: (params.items || []).map((it) => ({
      name: it.name,
      price: Number(it.price || 0),
      quantity: Number(it.quantity || 1),
      variant: it.selectedSize || 'Tamanho Único',
      ...(it.selectedColor ? { color: it.selectedColor } : {}),
      sku: it.sku,
      variantId: it.variantId,
      image: it.image || '',
    })),
    total: Number(params.total || 0),
    createdAt: nowIso,
    paidAt: nowIso,
    shippedAt: null,
  };

  // CRITICAL: Save paid order to local DB & Firestore IMMEDIATELY BEFORE Bling / Melhor Envio calls.
  // Temporary Bling 429 or network timeouts MUST NEVER block saving the paid order or leave it stuck in pending_payments.
  try {
    upsertOrderInLocalDb(newOrder);
  } catch (localErr) {
    console.error(`[Orders Store] Erro ao salvar pedido ${orderNumber} localmente:`, localErr);
  }
  try {
    await saveOrderToFirestore(newOrder);
  } catch (fsErr) {
    console.error(`[Orders Store] Erro ao salvar pedido ${orderNumber} no Firestore:`, fsErr);
  }
  console.log(
    `[Orders Store] Pedido pago ${orderNumber} persistido em orders (ID pagamento: ${newOrder.paymentId}, método: ${newOrder.paymentMethod}, tipo: ${newOrder.paymentType || 'n/d'}).`
  );

  let postSaveDirty = false;

  // Sync order to Bling ERP unless skipped (e.g. manual historical reconciliation)
  if (!params.skipBling) {
    try {
      newOrder.blingSyncAttempts = 1;
      newOrder.lastBlingSyncAt = new Date().toISOString();
      const blingSync = await syncOrderToBling({
        orderNumber,
        paymentMethod: params.paymentMethod,
        paymentStatus: 'paid',
        paymentId: params.paymentId,
        customer: newOrder.customer,
        items: params.items || [],
        shippingAddress: params.shippingAddress,
        total: newOrder.total,
        nowIso,
      });
      if (blingSync.blingOrderId) {
        newOrder.blingOrderId = blingSync.blingOrderId;
        newOrder.blingOrderNumber = blingSync.blingOrderNumber;
        newOrder.blingSyncStatus = 'synced';
        newOrder.blingSyncError = null;
      } else {
        newOrder.blingSyncStatus = 'failed';
        newOrder.blingSyncError = blingSync.error || 'Erro temporário ao enviar pedido ao Bling ERP';
      }
      postSaveDirty = true;
    } catch (blingErr: any) {
      newOrder.blingSyncStatus = 'failed';
      newOrder.blingSyncError = blingErr?.message || String(blingErr);
      postSaveDirty = true;
      console.error('[Orders Store] Erro ao sincronizar pedido no Bling ERP (pedido já salvo no site):', newOrder.blingSyncError);
    }
  }

  // Register shipment in Melhor Envio Cart if connected & address provided
  let melhorEnvioCartId: string | undefined;
  if (!params.skipMelhorEnvio && params.shippingAddress?.zip && params.shippingAddress?.street) {
    try {
      const meCart = await addOrderToMelhorEnvioCart({
        serviceId: params.shippingServiceId || 1,
        orderNumber,
        customer: newOrder.customer,
        shippingAddress: {
          street: params.shippingAddress.street,
          number: params.shippingAddress.number || 'S/N',
          complement: params.shippingAddress.complement,
          neighborhood: params.shippingAddress.neighborhood || 'Centro',
          city: params.shippingAddress.city || 'Itabira',
          state: params.shippingAddress.state || 'MG',
          zip: params.shippingAddress.zip,
        },
        items: newOrder.products.map((p) => ({
          name: p.name,
          quantity: p.quantity,
          price: p.price,
        })),
        total: newOrder.total,
      });
      if (meCart.success && meCart.cartId) {
        melhorEnvioCartId = meCart.cartId;
        newOrder.melhorEnvioCartId = meCart.cartId;
        postSaveDirty = true;
        console.log(`[Orders Store] Etiqueta adicionada ao carrinho Melhor Envio: ${meCart.cartId}`);
      }
    } catch (meErr: any) {
      console.warn('[Orders Store] Registro opcional no Melhor Envio ignorado:', meErr?.message || meErr);
    }
  }

  if (postSaveDirty) {
    upsertOrderInLocalDb(newOrder);
    await saveOrderToFirestore(newOrder);
  }

  return {
    success: true,
    id: orderId,
    number: orderNumber,
    blingOrderId: newOrder.blingOrderId,
    blingOrderNumber: newOrder.blingOrderNumber,
    blingSyncStatus: newOrder.blingSyncStatus,
    blingSyncError: newOrder.blingSyncError || undefined,
    melhorEnvioCartId,
  };
  })().finally(() => {
    if (creationKey) {
      inFlightOrderCreations.delete(creationKey);
    }
  });

  if (creationKey) {
    inFlightOrderCreations.set(creationKey, executeCreation);
  }

  return executeCreation;
}

let activeRetryBlingOrdersPromise: Promise<{
  checked: number;
  synced: number;
  failed: number;
  details: Array<{ orderNumber: string; paymentId: string | number; blingOrderId?: number; error?: string }>;
}> | null = null;

export async function retryPendingBlingOrders(options?: {
  paymentId?: string | number;
  orderId?: number;
  limit?: number;
  forceAll?: boolean;
}): Promise<{
  checked: number;
  synced: number;
  failed: number;
  details: Array<{ orderNumber: string; paymentId: string | number; blingOrderId?: number; error?: string }>;
}> {
  if (activeRetryBlingOrdersPromise && !options?.paymentId && !options?.orderId) {
    return activeRetryBlingOrdersPromise;
  }

  const run = (async () => {
    const candidatesMap = new Map<string, StoredOrder>();
    const localDb = loadOrdersDb();
    for (const o of localDb.orders) {
      candidatesMap.set(String(o.paymentId || o.orderId), o);
    }

    if (hasFirebaseAdminEnv()) {
      try {
        const fsDb = getAdminFirestore();
        const snap = await fsDb.collection('orders').orderBy('createdAt', 'desc').limit(100).get();
        snap.forEach((doc) => {
          const o = doc.data() as StoredOrder;
          const key = String(o.paymentId || o.orderId);
          const prev = candidatesMap.get(key);
          candidatesMap.set(key, prev ? { ...prev, ...o } : o);
        });
      } catch (err) {
        console.warn('[Orders Retry Bling] Aviso ao listar pedidos no Firestore:', err);
      }
    }

    const targetPaymentId = options?.paymentId !== undefined ? String(options.paymentId) : null;
    const targetOrderId = options?.orderId !== undefined ? Number(options.orderId) : null;

    const toSync = Array.from(candidatesMap.values())
      .filter((o) => {
        if (o.paymentStatus !== 'paid') return false;
        if (targetPaymentId) return String(o.paymentId) === targetPaymentId || o.pendingPaymentId === targetPaymentId;
        if (targetOrderId) return Number(o.orderId) === targetOrderId;
        if (o.blingOrderId) return false;
        if (!options?.forceAll && o.blingSyncStatus === 'skipped') return false;
        return true;
      })
      .slice(0, options?.limit ?? 10);

    const details: Array<{ orderNumber: string; paymentId: string | number; blingOrderId?: number; error?: string }> = [];
    let synced = 0;
    let failed = 0;

    if (toSync.length === 0 || !(await ensureBlingAuthorized())) {
      return { checked: toSync.length, synced: 0, failed: 0, details };
    }

    for (const order of toSync) {
      try {
        const blingRes = await syncOrderToBling({
          orderNumber: order.orderNumber,
          paymentMethod: order.paymentMethod,
          paymentStatus: order.paymentStatus,
          paymentId: order.paymentId,
          customer: order.customer,
          items: (order.products || []).map((p) => ({
            name: p.name,
            price: p.price,
            quantity: p.quantity,
            sku: p.sku,
            variantId: p.variantId,
            selectedSize: p.variant,
            selectedColor: p.color,
            image: p.image,
          })),
          shippingAddress: order.shippingAddress
            ? {
                street: order.shippingAddress.address,
                number: order.shippingAddress.number,
                neighborhood: order.shippingAddress.locality,
                city: order.shippingAddress.city,
                state: order.shippingAddress.province,
                zip: order.shippingAddress.zipcode,
                name: order.shippingAddress.name,
              }
            : undefined,
          total: order.total,
          nowIso: order.paidAt || order.createdAt || new Date().toISOString(),
        });

        order.blingSyncAttempts = (order.blingSyncAttempts || 0) + 1;
        order.lastBlingSyncAt = new Date().toISOString();

        if (blingRes.blingOrderId) {
          order.blingOrderId = blingRes.blingOrderId;
          order.blingOrderNumber = blingRes.blingOrderNumber;
          order.blingSyncStatus = 'synced';
          order.blingSyncError = null;
          synced++;
          details.push({
            orderNumber: order.orderNumber,
            paymentId: order.paymentId,
            blingOrderId: blingRes.blingOrderId,
          });
        } else {
          order.blingSyncStatus = 'failed';
          order.blingSyncError = blingRes.error || 'Erro ao enviar pedido para Bling ERP';
          failed++;
          details.push({
            orderNumber: order.orderNumber,
            paymentId: order.paymentId,
            error: order.blingSyncError,
          });
        }
      } catch (err: any) {
        const errMsg = err?.message || String(err);
        order.blingSyncAttempts = (order.blingSyncAttempts || 0) + 1;
        order.lastBlingSyncAt = new Date().toISOString();
        order.blingSyncStatus = 'failed';
        order.blingSyncError = errMsg;
        failed++;
        details.push({
          orderNumber: order.orderNumber,
          paymentId: order.paymentId,
          error: errMsg,
        });
        console.error(`[Orders Retry Bling] Falha inesperada ao reenviar ${order.orderNumber}:`, errMsg);
      }

      try {
        upsertOrderInLocalDb(order);
        await saveOrderToFirestore(order);
      } catch (persistErr) {
        console.error(`[Orders Retry Bling] Erro ao persistir status do pedido ${order.orderNumber}:`, persistErr);
      }
    }

    return { checked: toSync.length, synced, failed, details };
  })().finally(() => {
    if (!options?.paymentId && !options?.orderId) {
      activeRetryBlingOrdersPromise = null;
    }
  });

  if (!options?.paymentId && !options?.orderId) {
    activeRetryBlingOrdersPromise = run;
  }

  return run;
}

const BLING_SALES_CACHE_TTL_MS = 45 * 1000;
let cachedBlingSalesOrders: { items: any[]; fetchedAt: number } | null = null;
let inFlightBlingSalesFetch: Promise<any[]> | null = null;

async function getCachedBlingSalesOrders(): Promise<any[]> {
  const now = Date.now();
  if (cachedBlingSalesOrders && now - cachedBlingSalesOrders.fetchedAt < BLING_SALES_CACHE_TTL_MS) {
    return cachedBlingSalesOrders.items;
  }

  if (inFlightBlingSalesFetch) {
    return inFlightBlingSalesFetch;
  }

  inFlightBlingSalesFetch = (async () => {
    try {
      if (!(await ensureBlingAuthorized())) {
        return cachedBlingSalesOrders?.items || [];
      }
      const blingData = await fetchFromBling('/pedidos/vendas?pagina=1&limite=50');
      const rawOrders = Array.isArray(blingData?.data) ? blingData.data : [];
      cachedBlingSalesOrders = {
        items: rawOrders,
        fetchedAt: Date.now(),
      };
      return rawOrders;
    } catch (err: any) {
      console.warn('[Orders Track] Bling lookup notice:', err?.message || err);
      return cachedBlingSalesOrders?.items || [];
    } finally {
      inFlightBlingSalesFetch = null;
    }
  })();

  return inFlightBlingSalesFetch;
}

function mapBlingOrderToStoredOrder(bo: any): StoredOrder {
  return {
    orderId: bo.id,
    orderNumber: `#${bo.numero || bo.id}`,
    status: 'open',
    paymentStatus: 'paid',
    shippingStatus: bo.transporte?.etiqueta ? 'shipped' : 'unshipped',
    shippingCarrier: bo.transporte?.transportador?.nome || 'Correios / Transportadora',
    trackingNumber: bo.transporte?.etiqueta?.codigoRastreamento || null,
    trackingUrl: bo.transporte?.etiqueta?.codigoRastreamento
      ? `https://melhorenvio.com.br/rastreio/${bo.transporte.etiqueta.codigoRastreamento}`
      : null,
    paymentMethod: 'Mercado Pago',
    paymentId: String(bo.id),
    blingOrderId: bo.id,
    blingOrderNumber: bo.numero ? Number(bo.numero) : undefined,
    blingSyncStatus: 'synced',
    customer: {
      name: bo.contato?.nome || 'Cliente Street Store',
      email: bo.contato?.email || '',
      phone: bo.contato?.celular || bo.contato?.telefone || '',
    },
    products: (bo.itens || []).map((it: any) => ({
      name: it.descricao || 'Peça Street Store',
      price: Number(it.valor || 0),
      quantity: Number(it.quantidade || 1),
      variant: it.codigo || '',
      image: '',
    })),
    total: Number(bo.total || 0),
    createdAt: bo.data || new Date().toISOString(),
    paidAt: bo.data || null,
    shippedAt: null,
  };
}

const PIX_EXPIRATION_MS = 15 * 60 * 1000;

function resolvePendingCreatedAtMs(p: Record<string, any>): number {
  if (typeof p.createdAt === 'number' && Number.isFinite(p.createdAt)) return p.createdAt;
  if (typeof p.createdAt === 'string') {
    const parsed = Date.parse(p.createdAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function resolvePendingExpiresAtMs(p: Record<string, any>): number {
  if (typeof p.expiresAtMs === 'number' && Number.isFinite(p.expiresAtMs) && p.expiresAtMs > 0) {
    return p.expiresAtMs;
  }
  if (p.expiresAt) {
    const parsed = Date.parse(String(p.expiresAt));
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const createdMs = resolvePendingCreatedAtMs(p);
  return createdMs > 0 ? createdMs + PIX_EXPIRATION_MS : 0;
}

function isPendingPixExpired(p: Record<string, any>, nowMs: number = Date.now()): boolean {
  const status = String(p.status || '').toLowerCase();
  if (status === 'expired' || status === 'cancelled' || status === 'rejected' || status === 'voided') {
    return true;
  }
  const expiresAtMs = resolvePendingExpiresAtMs(p);
  return !expiresAtMs || expiresAtMs <= nowMs;
}

function isStoredOrderExpiredPendingPix(o: StoredOrder, nowMs: number = Date.now()): boolean {
  if (o.paymentStatus !== 'pending') return false;
  if (isCardPaymentHint(o.paymentMethod, o.paymentType, o.pendingPaymentId)) return false;
  const isPix = Boolean(o.pendingPaymentId) || String(o.paymentMethod || '').toLowerCase().includes('pix');
  if (!isPix) return false;
  const expMs =
    typeof o.expiresAtMs === 'number' && o.expiresAtMs > 0
      ? o.expiresAtMs
      : o.expiresAt
        ? Date.parse(o.expiresAt)
        : Date.parse(o.createdAt) + PIX_EXPIRATION_MS;
  return !Number.isFinite(expMs) || expMs <= nowMs;
}

function mapPendingPaymentToStoredOrder(p: Record<string, any>, docId: string): StoredOrder {
  const idStr = String(p.id || docId);
  const createdMs = resolvePendingCreatedAtMs(p) || Date.now();
  const createdIso = Number.isFinite(createdMs) ? new Date(createdMs).toISOString() : new Date().toISOString();
  const isCard = isCardPaymentHint(p.paymentMethod, p.paymentType, p.externalReference || idStr);
  const expiresAtMs = isCard ? 0 : (resolvePendingExpiresAtMs(p) || createdMs + PIX_EXPIRATION_MS);
  const expiresAtIso = expiresAtMs > 0 ? new Date(expiresAtMs).toISOString() : undefined;
  const shortNumeric = idStr.replace(/\D/g, '').slice(-5) || '0';
  const resolvedPixCode = isCard ? '' : String(p.pixCopyPaste || p.qrCode || p.qr_code || '').trim();
  const resolvedQrBase64 = isCard ? '' : String(p.qrCodeBase64 || p.qr_code_base64 || '').trim();
  const defaultPrefix = isCard ? 'CARD' : 'PIX';
  const mappedItems: StoredOrderItem[] = Array.isArray(p.items)
    ? p.items.map((it: any) => ({
        name: String(it.name || 'Peça Street Store'),
        price: Number(it.price || 0),
        quantity: Number(it.quantity || 1),
        selectedSize: it.selectedSize || 'Tamanho Único',
        selectedColor: it.selectedColor,
        sku: it.sku,
        variantId: it.variantId,
        image: it.image || '',
      }))
    : [];
  return {
    orderId: Number(shortNumeric) || 0,
    orderNumber: p.orderNumber || `${defaultPrefix}-${idStr.slice(-6).toUpperCase()}`,
    status: 'open',
    paymentStatus: p.status === 'approved' ? 'paid' : 'pending',
    shippingStatus: 'unshipped',
    shippingCarrier: p.shippingCarrier || 'Correios / Transportadora',
    trackingNumber: null,
    trackingUrl: null,
    paymentMethod: p.paymentMethod || (isCard ? 'Cartão Mercado Pago' : 'Pix Instantâneo Mercado Pago'),
    ...(p.paymentType ? { paymentType: String(p.paymentType) } : {}),
    ...(p.paymentMethodId ? { paymentMethodId: String(p.paymentMethodId) } : {}),
    ...(p.statusDetail ? { paymentStatusDetail: String(p.statusDetail) } : {}),
    ...(p.installments ? { installments: Number(p.installments) } : {}),
    orderSummary: buildOrderSummary(mappedItems, Number(p.amount || 0)),
    paymentId: idStr,
    pendingPaymentId: idStr,
    ...(expiresAtIso ? { expiresAt: expiresAtIso, expiresAtMs } : {}),
    ...(resolvedPixCode ? { qrCode: resolvedPixCode, pixCopyPaste: resolvedPixCode } : {}),
    ...(resolvedQrBase64 ? { qrCodeBase64: resolvedQrBase64 } : {}),
    ...(p.pixKey && !isCard ? { pixKey: String(p.pixKey) } : {}),
    ...(p.userId || p.payer?.uid ? { userId: String(p.userId || p.payer?.uid) } : {}),
    customer: {
      ...(p.userId || p.payer?.uid ? { uid: String(p.userId || p.payer?.uid) } : {}),
      name: String(p.payer?.name || 'Cliente Street Store'),
      email: String(p.payer?.email || ''),
      phone: String(p.payer?.phone || ''),
      ...(p.payer?.cpf ? { cpf: String(p.payer.cpf) } : {}),
    },
    shippingAddress: p.shippingAddress
      ? {
          name: p.shippingAddress.name || p.payer?.name || 'Cliente Street Store',
          address: p.shippingAddress.street || '',
          number: p.shippingAddress.number || 'S/N',
          locality: p.shippingAddress.neighborhood || 'Centro',
          city: p.shippingAddress.city || '',
          province: p.shippingAddress.state || '',
          zipcode: String(p.shippingAddress.zip || '').replace(/\D/g, ''),
          country: 'BR',
        }
      : undefined,
    products: Array.isArray(p.items)
      ? p.items.map((it: any) => ({
          name: String(it.name || 'Peça Street Store'),
          price: Number(it.price || 0),
          quantity: Number(it.quantity || 1),
          variant: it.selectedSize || 'Tamanho Único',
          ...(it.selectedColor ? { color: it.selectedColor } : {}),
          sku: it.sku,
          variantId: it.variantId,
          image: it.image || '',
        }))
      : [],
    total: Number(p.amount || 0),
    createdAt: createdIso,
    paidAt: p.dateApproved || null,
    shippedAt: null,
  };
}

function mergeOrderUnique(target: StoredOrder[], candidate: StoredOrder): void {
  const exists = target.some(
    (o) =>
      String(o.paymentId) === String(candidate.paymentId) ||
      (candidate.orderId > 0 && o.orderId === candidate.orderId && candidate.orderNumber === o.orderNumber) ||
      (candidate.pendingPaymentId &&
        (o.pendingPaymentId === candidate.pendingPaymentId || String(o.paymentId) === candidate.pendingPaymentId))
  );
  if (!exists) {
    target.push(candidate);
  }
}

export async function getCustomerOrders(identity: {
  uid?: string;
  email?: string;
  phone?: string;
  cpf?: string;
}): Promise<StoredOrder[]> {
  const nowMs = Date.now();
  const uid = (identity.uid || '').trim();
  const email = (identity.email || '').trim().toLowerCase();
  const phoneDigits = String(identity.phone || '').replace(/\D/g, '');
  const phoneTail = phoneDigits.length >= 8 ? phoneDigits.slice(-8) : '';
  const cpfDigits = String(identity.cpf || '').replace(/\D/g, '');

  const matchesCustomer = (o: {
    userId?: string;
    customer?: { uid?: string; email?: string; phone?: string; cpf?: string };
  }) => {
    if (uid && (o.userId === uid || o.customer?.uid === uid)) return true;
    if (email && email !== 'streetstore364@gmail.com' && (o.customer?.email || '').trim().toLowerCase() === email) {
      return true;
    }
    const oCpf = String(o.customer?.cpf || '').replace(/\D/g, '');
    if (cpfDigits.length === 11 && oCpf === cpfDigits) return true;
    const oPhone = String(o.customer?.phone || '').replace(/\D/g, '');
    if (phoneTail && oPhone.length >= 8 && oPhone.endsWith(phoneTail)) return true;
    return false;
  };

  const results: StoredOrder[] = [];
  const db = loadOrdersDb();
  for (const o of db.orders) {
    if (!isStoredOrderExpiredPendingPix(o, nowMs) && matchesCustomer(o)) {
      mergeOrderUnique(results, o);
    }
  }

  if (hasFirebaseAdminEnv()) {
    try {
      const fsDb = getAdminFirestore();
      const ordersSnap = await fsDb.collection('orders').orderBy('createdAt', 'desc').limit(150).get();
      ordersSnap.forEach((doc) => {
        const o = doc.data() as StoredOrder;
        if (!isStoredOrderExpiredPendingPix(o, nowMs) && matchesCustomer(o)) {
          mergeOrderUnique(results, o);
        }
      });

      const pendingSnap = await fsDb.collection('pending_payments').orderBy('createdAt', 'desc').limit(80).get();
      const expireWrites: Array<Promise<any>> = [];
      pendingSnap.forEach((doc) => {
        const p = doc.data() as Record<string, any>;
        if (p.status === 'approved' || p.movedToOrders === true) return;
        if (isPendingPixExpired(p, nowMs)) {
          if (String(p.status || '').toLowerCase() !== 'expired') {
            const expMs = resolvePendingExpiresAtMs(p);
            expireWrites.push(
              fsDb
                .collection('pending_payments')
                .doc(doc.id)
                .set(
                  {
                    status: 'expired',
                    statusDetail: 'expired_15m',
                    expiredAt: new Date(nowMs).toISOString(),
                    ...(expMs > 0 ? { expiresAtMs: expMs, expiresAt: new Date(expMs).toISOString() } : {}),
                  },
                  { merge: true }
                )
                .catch(() => {})
            );
          }
          return;
        }
        const fakeOrder = mapPendingPaymentToStoredOrder(p, doc.id);
        if (matchesCustomer(fakeOrder)) {
          mergeOrderUnique(results, fakeOrder);
        }
      });
      if (expireWrites.length > 0) {
        await Promise.allSettled(expireWrites);
      }
    } catch (err) {
      console.warn('[Customer Orders] Firestore lookup notice:', err);
    }
  }

  // Enrich tracking info from cached Bling orders without letting 429 fail the response
  const rawBlingOrders = await getCachedBlingSalesOrders();
  for (const bo of rawBlingOrders) {
    const numLojaStr = String(bo.numeroLoja || '').replace('#', '');
    const boEmail = String(bo.contato?.email || '').trim().toLowerCase();
    const matchedLocal = results.find(
      (r) => (r.blingOrderId && r.blingOrderId === bo.id) || (r.orderId > 0 && String(r.orderId) === numLojaStr)
    );
    if (matchedLocal) {
      const trackingCode = bo.transporte?.etiqueta?.codigoRastreamento;
      if (trackingCode && !matchedLocal.trackingNumber) {
        matchedLocal.trackingNumber = trackingCode;
        matchedLocal.trackingUrl = `https://melhorenvio.com.br/rastreio/${trackingCode}`;
        matchedLocal.shippingStatus = 'shipped';
      }
    } else if (email && email !== 'streetstore364@gmail.com' && boEmail === email) {
      mergeOrderUnique(results, mapBlingOrderToStoredOrder(bo));
    }
  }

  results.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return results;
}

export async function trackStoreOrders(query: string): Promise<StoredOrder[]> {
  const nowMs = Date.now();
  const cleanQ = query.trim().replace(/^#/, '').toLowerCase();
  const cleanDigits = cleanQ.replace(/\D/g, '');
  const db = loadOrdersDb();

  const matchesOrder = (o: StoredOrder) => {
    const numMatch =
      o.orderNumber.replace('#', '').toLowerCase() === cleanQ ||
      (o.orderId > 0 && String(o.orderId) === cleanQ);
    const emailMatch =
      (o.customer?.email || '').toLowerCase() === cleanQ ||
      (cleanQ.length >= 4 && (o.customer?.email || '').toLowerCase().includes(cleanQ));
    const paymentMatch =
      String(o.paymentId).toLowerCase() === cleanQ ||
      (o.pendingPaymentId && o.pendingPaymentId.toLowerCase() === cleanQ) ||
      (o.endToEndId && o.endToEndId.toLowerCase() === cleanQ);
    const uidMatch = Boolean(o.userId && o.userId.toLowerCase() === cleanQ);
    const oCpf = String(o.customer?.cpf || '').replace(/\D/g, '');
    const cpfMatch = cleanDigits.length === 11 && oCpf === cleanDigits;
    const oPhone = String(o.customer?.phone || '').replace(/\D/g, '');
    const phoneMatch = cleanDigits.length >= 8 && oPhone.endsWith(cleanDigits.slice(-8));
    return numMatch || emailMatch || paymentMatch || uidMatch || cpfMatch || phoneMatch;
  };

  const results: StoredOrder[] = [];
  for (const o of db.orders) {
    if (!isStoredOrderExpiredPendingPix(o, nowMs) && matchesOrder(o)) {
      mergeOrderUnique(results, o);
    }
  }

  // Also check Firestore orders + pending_payments (serverless persistence)
  if (hasFirebaseAdminEnv()) {
    try {
      const fsDb = getAdminFirestore();
      const snap = await fsDb.collection('orders').orderBy('createdAt', 'desc').limit(150).get();
      snap.forEach((doc) => {
        const o = doc.data() as StoredOrder;
        if (!isStoredOrderExpiredPendingPix(o, nowMs) && matchesOrder(o)) {
          mergeOrderUnique(results, o);
        }
      });

      const pendingSnap = await fsDb.collection('pending_payments').orderBy('createdAt', 'desc').limit(80).get();
      const expireWrites: Array<Promise<any>> = [];
      pendingSnap.forEach((doc) => {
        const p = doc.data() as Record<string, any>;
        if (p.status === 'approved' || p.movedToOrders === true) return;
        if (isPendingPixExpired(p, nowMs)) {
          if (String(p.status || '').toLowerCase() !== 'expired') {
            const expMs = resolvePendingExpiresAtMs(p);
            expireWrites.push(
              fsDb
                .collection('pending_payments')
                .doc(doc.id)
                .set(
                  {
                    status: 'expired',
                    statusDetail: 'expired_15m',
                    expiredAt: new Date(nowMs).toISOString(),
                    ...(expMs > 0 ? { expiresAtMs: expMs, expiresAt: new Date(expMs).toISOString() } : {}),
                  },
                  { merge: true }
                )
                .catch(() => {})
            );
          }
          return;
        }
        const mapped = mapPendingPaymentToStoredOrder(p, doc.id);
        if (matchesOrder(mapped)) {
          mergeOrderUnique(results, mapped);
        }
      });
      if (expireWrites.length > 0) {
        await Promise.allSettled(expireWrites);
      }
    } catch (err) {
      console.warn('[Orders Track] Firestore lookup notice:', err);
    }
  }

  // Also check cached Bling ERP sales orders if connected (cached 45s to avoid Bling 429)
  const rawOrders = await getCachedBlingSalesOrders();
  for (const bo of rawOrders) {
    const numStr = String(bo.numero || '');
    const numLojaStr = String(bo.numeroLoja || '').replace('#', '');
    const idStr = String(bo.id || '');
    const contactName = (bo.contato?.nome || '').toLowerCase();
    const contactEmail = (bo.contato?.email || '').toLowerCase();

    const isMatch =
      numStr === cleanQ ||
      numLojaStr === cleanQ ||
      idStr === cleanQ ||
      (cleanQ.length >= 4 && (contactName.includes(cleanQ) || contactEmail.includes(cleanQ)));

    if (
      isMatch &&
      !results.some((lm) => lm.blingOrderId === bo.id || (lm.orderId > 0 && String(lm.orderId) === numLojaStr))
    ) {
      mergeOrderUnique(results, mapBlingOrderToStoredOrder(bo));
    }
  }

  results.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return results;
}

function escapeHtml(value: string): string {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHeaderValue(value: string): string {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

function isValidEmailAddress(email?: string): boolean {
  if (!email) return false;
  const clean = sanitizeHeaderValue(email);
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean) && clean.length <= 254;
}

function parseEmailAddressOnly(fromHeader: string): string {
  const match = fromHeader.match(/<([^>]+)>/);
  return sanitizeHeaderValue(match ? match[1] : fromHeader);
}

async function sendEmailViaSmtp(params: {
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  html: string;
}): Promise<boolean> {
  const secure = process.env.SMTP_SECURE === 'true' || params.port === 465;
  const timeoutMs = 10000;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let socket: net.Socket | tls.TLSSocket | null = null;
    let buffer = '';
    let waitingResolver: ((line: string) => void) | null = null;

    const finish = (ok: boolean, reason?: string) => {
      if (settled) return;
      settled = true;
      if (!ok && reason) {
        console.warn('[Return Email][SMTP] Falha ao enviar e-mail:', reason);
      }
      try {
        socket?.destroy();
      } catch {
        // ignore
      }
      resolve(ok);
    };

    const attachSocketListeners = (sock: net.Socket | tls.TLSSocket) => {
      sock.setTimeout(timeoutMs);
      sock.on('timeout', () => finish(false, 'SMTP timeout'));
      sock.on('error', (err) => finish(false, err?.message || String(err)));
      sock.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const lines = buffer.split('\r\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line) continue;
          // Multi-line SMTP responses have a hyphen after the 3-digit code (e.g. 250-...)
          if (/^\d{3}\s/.test(line) && waitingResolver) {
            const fn = waitingResolver;
            waitingResolver = null;
            fn(line);
          }
        }
      });
    };

    const readResponse = (): Promise<string> =>
      new Promise((res) => {
        waitingResolver = res;
      });

    const sendCmd = async (cmd: string): Promise<string> => {
      if (!socket) throw new Error('Socket SMTP não inicializado');
      const wait = readResponse();
      socket.write(`${cmd}\r\n`);
      return wait;
    };

    const run = async () => {
      try {
        socket = secure
          ? tls.connect({ host: params.host, port: params.port, servername: params.host })
          : net.connect({ host: params.host, port: params.port });
        attachSocketListeners(socket);

        const greeting = await readResponse();
        if (!greeting.startsWith('220')) {
          return finish(false, `Greeting inesperado: ${greeting}`);
        }

        const ehloHost = 'streetstore.com.br';
        const ehlo1 = await sendCmd(`EHLO ${ehloHost}`);
        if (!ehlo1.startsWith('250')) {
          return finish(false, `EHLO falhou: ${ehlo1}`);
        }

        if (!secure && params.port === 587) {
          const startTlsRes = await sendCmd('STARTTLS');
          if (!startTlsRes.startsWith('220')) {
            return finish(false, `STARTTLS recusado: ${startTlsRes}`);
          }
          const plainSocket = socket;
          plainSocket.removeAllListeners('data');
          plainSocket.removeAllListeners('timeout');
          plainSocket.removeAllListeners('error');
          buffer = '';

          socket = await new Promise<tls.TLSSocket>((resTls, rejTls) => {
            const tlsSock = tls.connect(
              { socket: plainSocket, servername: params.host },
              () => resTls(tlsSock)
            );
            tlsSock.once('error', rejTls);
          });
          attachSocketListeners(socket);

          const ehlo2 = await sendCmd(`EHLO ${ehloHost}`);
          if (!ehlo2.startsWith('250')) {
            return finish(false, `EHLO pós-STARTTLS falhou: ${ehlo2}`);
          }
        }

        const authInit = await sendCmd('AUTH LOGIN');
        if (!authInit.startsWith('334')) {
          return finish(false, `AUTH LOGIN recusado: ${authInit}`);
        }
        const authUser = await sendCmd(Buffer.from(params.user, 'utf8').toString('base64'));
        if (!authUser.startsWith('334')) {
          return finish(false, `SMTP user recusado: ${authUser}`);
        }
        const authPass = await sendCmd(Buffer.from(params.pass, 'utf8').toString('base64'));
        if (!authPass.startsWith('235')) {
          return finish(false, `SMTP autenticação falhou: ${authPass}`);
        }

        const envelopeFrom = parseEmailAddressOnly(params.from);
        const envelopeTo = parseEmailAddressOnly(params.to);

        const mailFromRes = await sendCmd(`MAIL FROM:<${envelopeFrom}>`);
        if (!mailFromRes.startsWith('250')) {
          return finish(false, `MAIL FROM falhou: ${mailFromRes}`);
        }
        const rcptToRes = await sendCmd(`RCPT TO:<${envelopeTo}>`);
        if (!rcptToRes.startsWith('250') && !rcptToRes.startsWith('251')) {
          return finish(false, `RCPT TO falhou: ${rcptToRes}`);
        }
        const dataRes = await sendCmd('DATA');
        if (!dataRes.startsWith('354')) {
          return finish(false, `DATA recusado: ${dataRes}`);
        }

        const boundary = `----StreetStoreBoundary${Date.now()}`;
        const encodedSubject = `=?UTF-8?B?${Buffer.from(sanitizeHeaderValue(params.subject), 'utf8').toString('base64')}?=`;
        const headers = [
          `From: ${sanitizeHeaderValue(params.from)}`,
          `To: ${sanitizeHeaderValue(params.to)}`,
          ...(params.replyTo && isValidEmailAddress(params.replyTo)
            ? [`Reply-To: ${sanitizeHeaderValue(params.replyTo)}`]
            : []),
          `Subject: ${encodedSubject}`,
          'MIME-Version: 1.0',
          `Content-Type: multipart/alternative; boundary="${boundary}"`,
        ];

        const rawBody = [
          ...headers,
          '',
          `--${boundary}`,
          'Content-Type: text/plain; charset="UTF-8"',
          'Content-Transfer-Encoding: base64',
          '',
          Buffer.from(params.text, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n').trim(),
          '',
          `--${boundary}`,
          'Content-Type: text/html; charset="UTF-8"',
          'Content-Transfer-Encoding: base64',
          '',
          Buffer.from(params.html, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n').trim(),
          '',
          `--${boundary}--`,
          '',
        ].join('\r\n');

        const dotStuffed = rawBody.replace(/(^|\r\n)\./g, '$1..');
        const waitBody = readResponse();
        socket.write(`${dotStuffed}\r\n.\r\n`);
        const bodyRes = await waitBody;
        if (!bodyRes.startsWith('250')) {
          return finish(false, `Envio do corpo SMTP falhou: ${bodyRes}`);
        }

        await sendCmd('QUIT').catch(() => {});
        return finish(true);
      } catch (err: any) {
        return finish(false, err?.message || String(err));
      }
    };

    void run();
  });
}

async function sendReturnNotificationEmail(params: {
  to: string;
  subject: string;
  text: string;
  html: string;
  replyTo?: string;
}): Promise<boolean> {
  const cleanTo = sanitizeHeaderValue(params.to);
  if (!isValidEmailAddress(cleanTo)) {
    return false;
  }

  const cleanSubject = sanitizeHeaderValue(params.subject);
  const cleanReplyTo =
    params.replyTo && isValidEmailAddress(params.replyTo) ? sanitizeHeaderValue(params.replyTo) : undefined;

  const resendApiKey = String(process.env.RESEND_API_KEY || '').trim();
  if (resendApiKey) {
    try {
      const from =
        sanitizeHeaderValue(
          process.env.EMAIL_FROM ||
            process.env.RESEND_FROM_EMAIL ||
            'Street Store <onboarding@resend.dev>'
        );
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      try {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${resendApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from,
            to: [cleanTo],
            subject: cleanSubject,
            text: params.text,
            html: params.html,
            ...(cleanReplyTo ? { reply_to: cleanReplyTo } : {}),
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          console.warn(`[Return Email][Resend] HTTP ${res.status}: ${errBody.slice(0, 240)}`);
          return false;
        }
        return true;
      } finally {
        clearTimeout(timeout);
      }
    } catch (err: any) {
      console.warn('[Return Email][Resend] Aviso ao enviar e-mail:', err?.message || err);
      return false;
    }
  }

  const smtpHost = String(process.env.SMTP_HOST || '').trim();
  const smtpUser = String(process.env.SMTP_USER || '').trim();
  const smtpPass = String(process.env.SMTP_PASS || '').trim();
  if (smtpHost && smtpUser && smtpPass) {
    const smtpPort = Number(process.env.SMTP_PORT || 587) || 587;
    const smtpFrom = sanitizeHeaderValue(
      process.env.SMTP_FROM || process.env.EMAIL_FROM || `Street Store <${smtpUser}>`
    );
    return sendEmailViaSmtp({
      host: smtpHost,
      port: smtpPort,
      user: smtpUser,
      pass: smtpPass,
      from: smtpFrom,
      to: cleanTo,
      replyTo: cleanReplyTo,
      subject: cleanSubject,
      text: params.text,
      html: params.html,
    });
  }

  console.info(
    '[Return Email] Nenhum provedor de e-mail configurado (RESEND_API_KEY ou SMTP_HOST/SMTP_USER/SMTP_PASS); envio ignorado com segurança.'
  );
  return false;
}

async function findOrderForReturn(params: {
  orderId: number | string;
  orderNumber: string;
}): Promise<{ order: StoredOrder | null; firestoreDocId?: string }> {
  const rawId = String(params.orderId ?? '').trim();
  const cleanDigitsId = rawId.replace(/^#/, '');
  const numericId = /^\d+$/.test(cleanDigitsId) ? Number(cleanDigitsId) : NaN;
  const rawOrderNumber = String(params.orderNumber || '').trim();
  const normalizedNoHash = rawOrderNumber.replace(/^#/, '');
  const normalizedWithHash = normalizedNoHash ? `#${normalizedNoHash}` : '';

  const matchesLocal = (o: StoredOrder) => {
    if (rawId && (String(o.orderId) === rawId || String(o.orderId) === cleanDigitsId)) return true;
    if (rawId && (String(o.paymentId) === rawId || String(o.pendingPaymentId || '') === rawId)) return true;
    if (normalizedWithHash && (o.orderNumber === normalizedWithHash || o.orderNumber.replace(/^#/, '') === normalizedNoHash)) {
      return true;
    }
    return false;
  };

  const localDb = loadOrdersDb();
  const localMatch = localDb.orders.find(matchesLocal);
  if (localMatch) {
    return { order: localMatch };
  }

  if (hasFirebaseAdminEnv()) {
    try {
      const fsDb = getAdminFirestore();
      const ordersCol = fsDb.collection('orders');

      if (Number.isFinite(numericId) && numericId > 0) {
        const byOrderId = await ordersCol.where('orderId', '==', numericId).limit(1).get();
        if (!byOrderId.empty) {
          return {
            order: byOrderId.docs[0].data() as StoredOrder,
            firestoreDocId: byOrderId.docs[0].id,
          };
        }
      }

      if (normalizedWithHash) {
        const byOrderNumber = await ordersCol.where('orderNumber', '==', normalizedWithHash).limit(1).get();
        if (!byOrderNumber.empty) {
          return {
            order: byOrderNumber.docs[0].data() as StoredOrder,
            firestoreDocId: byOrderNumber.docs[0].id,
          };
        }
      }

      if (rawOrderNumber && rawOrderNumber !== normalizedWithHash) {
        const byRawOrderNumber = await ordersCol.where('orderNumber', '==', rawOrderNumber).limit(1).get();
        if (!byRawOrderNumber.empty) {
          return {
            order: byRawOrderNumber.docs[0].data() as StoredOrder,
            firestoreDocId: byRawOrderNumber.docs[0].id,
          };
        }
      }

      if (rawId) {
        const directDoc = await ordersCol.doc(sanitizeOrderDocId(rawId)).get();
        if (directDoc.exists) {
          return {
            order: directDoc.data() as StoredOrder,
            firestoreDocId: directDoc.id,
          };
        }

        const byPaymentId = await ordersCol.where('paymentId', '==', rawId).limit(1).get();
        if (!byPaymentId.empty) {
          return {
            order: byPaymentId.docs[0].data() as StoredOrder,
            firestoreDocId: byPaymentId.docs[0].id,
          };
        }

        const byPendingId = await ordersCol.where('pendingPaymentId', '==', rawId).limit(1).get();
        if (!byPendingId.empty) {
          return {
            order: byPendingId.docs[0].data() as StoredOrder,
            firestoreDocId: byPendingId.docs[0].id,
          };
        }
      }
    } catch (err) {
      console.warn('[Orders Return] Aviso ao consultar pedido no Firestore:', err);
    }
  }

  return { order: null };
}

async function appendReturnNoteToBlingOrder(
  blingOrderId: number,
  protocol: string,
  noteLine: string
): Promise<boolean> {
  if (!Number.isFinite(blingOrderId) || blingOrderId <= 0) {
    return false;
  }

  try {
    if (!(await ensureBlingAuthorized())) {
      console.warn('[Orders Return][Bling] OAuth Bling não autorizado; observação de devolução não enviada.');
      return false;
    }

    const currentRes = await fetchFromBling(`/pedidos/vendas/${blingOrderId}`, {
      bypassCache: true,
    });
    const currentOrder = currentRes?.data;
    if (!currentOrder || typeof currentOrder !== 'object') {
      console.warn(`[Orders Return][Bling] Pedido ${blingOrderId} não retornou dados completos no Bling.`);
      return false;
    }

    const prevObs = String(currentOrder.observacoes || '').trim();
    const updatedObs = prevObs.includes(protocol)
      ? prevObs
      : prevObs
        ? `${prevObs}\n${noteLine}`
        : noteLine;

    const contatoId = Number(currentOrder.contato?.id || 0);
    const existingItems = Array.isArray(currentOrder.itens) ? currentOrder.itens : [];
    if (contatoId <= 0 || existingItems.length === 0) {
      console.warn(
        `[Orders Return][Bling] Pedido ${blingOrderId} sem contato/itens completos para PUT seguro no Bling.`
      );
      return false;
    }

    const updatePayload: Record<string, any> = {
      ...(currentOrder.numero ? { numero: currentOrder.numero } : {}),
      ...(currentOrder.numeroLoja ? { numeroLoja: currentOrder.numeroLoja } : {}),
      data: currentOrder.data || new Date().toISOString().slice(0, 10),
      ...(currentOrder.dataSaida ? { dataSaida: currentOrder.dataSaida } : {}),
      ...(currentOrder.dataPrevista ? { dataPrevista: currentOrder.dataPrevista } : {}),
      contato: { id: contatoId },
      ...(currentOrder.loja?.id ? { loja: { id: Number(currentOrder.loja.id) } } : {}),
      ...(currentOrder.situacao?.id ? { situacao: { id: Number(currentOrder.situacao.id) } } : {}),
      ...(currentOrder.vendedor?.id ? { vendedor: { id: Number(currentOrder.vendedor.id) } } : {}),
      ...(currentOrder.desconto ? { desconto: currentOrder.desconto } : {}),
      ...(currentOrder.outrasDespesas !== undefined ? { outrasDespesas: currentOrder.outrasDespesas } : {}),
      ...(currentOrder.observacoesInternas ? { observacoesInternas: currentOrder.observacoesInternas } : {}),
      ...(currentOrder.transporte ? { transporte: currentOrder.transporte } : {}),
      ...(Array.isArray(currentOrder.parcelas) && currentOrder.parcelas.length > 0
        ? { parcelas: currentOrder.parcelas }
        : {}),
      itens: existingItems.map((it: any) => ({
        ...(it.codigo ? { codigo: it.codigo } : {}),
        unidade: it.unidade || 'UN',
        quantidade: Number(it.quantidade || 1),
        valor: Number(it.valor || 0),
        ...(it.desconto !== undefined ? { desconto: it.desconto } : {}),
        descricao: it.descricao || 'Item do pedido',
        ...(it.descricaoDetalhada ? { descricaoDetalhada: it.descricaoDetalhada } : {}),
        ...(it.produto?.id ? { produto: { id: Number(it.produto.id) } } : {}),
      })),
      observacoes: updatedObs,
    };

    await fetchFromBling(`/pedidos/vendas/${blingOrderId}`, {
      method: 'PUT',
      body: JSON.stringify(updatePayload),
    });

    console.log(
      `[Orders Return][Bling] Observação do protocolo ${protocol} registrada no pedido Bling ${blingOrderId}.`
    );
    return true;
  } catch (err: any) {
    console.warn(
      `[Orders Return][Bling] Falha ao anexar observação de devolução no pedido Bling ${blingOrderId}:`,
      err?.message || err
    );
    return false;
  }
}

export async function requestStoreOrderReturn(params: {
  orderId: number | string;
  orderNumber: string;
  customerEmail: string;
  customerName?: string;
  customerPhone?: string;
  reason: string;
  actionRequested: string;
  selectedItems: string[];
  details: string;
}): Promise<{
  success: boolean;
  protocol: string;
  message: string;
  blingUpdated?: boolean;
  emailNotified?: boolean;
}> {
  const cleanOrderNumber = String(params.orderNumber || `#${params.orderId}`).trim().slice(0, 60);
  const cleanReason = String(params.reason || 'Não informado').trim().slice(0, 300);
  const cleanAction = String(params.actionRequested || 'Troca / Devolução').trim().slice(0, 200);
  const cleanDetails = String(params.details || '').trim().slice(0, 2000);
  const cleanSelectedItems = Array.isArray(params.selectedItems)
    ? params.selectedItems
        .map((item) => String(item || '').trim().slice(0, 200))
        .filter(Boolean)
        .slice(0, 30)
    : [];

  const protocol = `DEV-${cleanOrderNumber.replace(/\D/g, '').slice(-4) || 'ST'}-${Math.floor(1000 + Math.random() * 9000)}`;
  const createdAt = new Date().toISOString();

  const reqEntry = {
    protocol,
    reason: cleanReason,
    actionRequested: cleanAction,
    selectedItems: cleanSelectedItems,
    details: cleanDetails,
    createdAt,
  };

  // 1. Resilient lookup (local DB first, then Firestore orders by orderId, orderNumber, paymentId or pendingPaymentId)
  const { order, firestoreDocId } = await findOrderForReturn({
    orderId: params.orderId,
    orderNumber: cleanOrderNumber,
  });

  if (order) {
    if (!Array.isArray(order.returnRequests)) {
      order.returnRequests = [];
    }
    order.returnRequests.push(reqEntry);
    upsertOrderInLocalDb(order);

    try {
      await saveOrderToFirestore(order);
      if (hasFirebaseAdminEnv() && firestoreDocId) {
        const canonicalDocId = sanitizeOrderDocId(order.paymentId || order.orderId);
        if (firestoreDocId !== canonicalDocId) {
          const fsDb = getAdminFirestore();
          await fsDb
            .collection('orders')
            .doc(firestoreDocId)
            .set({ returnRequests: JSON.parse(JSON.stringify(order.returnRequests)) }, { merge: true });
        }
      }
    } catch (fsErr) {
      console.warn('[Orders Return] Aviso ao persistir returnRequests no Firestore:', fsErr);
    }
  } else if (hasFirebaseAdminEnv()) {
    // Fallback backup record so requests for legacy/external orders are still persisted durably
    try {
      const fsDb = getAdminFirestore();
      await fsDb.collection('return_requests').doc(protocol).set({
        ...reqEntry,
        orderId: String(params.orderId ?? ''),
        orderNumber: cleanOrderNumber,
        customerEmail: sanitizeHeaderValue(params.customerEmail || ''),
        customerName: sanitizeHeaderValue(params.customerName || ''),
        customerPhone: sanitizeHeaderValue(params.customerPhone || ''),
      });
    } catch (fsBackupErr) {
      console.warn('[Orders Return] Aviso ao gravar backup em return_requests:', fsBackupErr);
    }
  }

  const resolvedOrderNumber = order?.orderNumber || cleanOrderNumber;
  const resolvedCustomerName =
    String(params.customerName || order?.customer?.name || 'Cliente Street Store').trim().slice(0, 140);
  const resolvedCustomerEmail = sanitizeHeaderValue(
    params.customerEmail || order?.customer?.email || ''
  );
  const resolvedCustomerPhone = sanitizeHeaderValue(
    params.customerPhone || order?.customer?.phone || ''
  );

  // 2. Append return/exchange observation in Bling ERP (non-blocking if Bling fails)
  let blingUpdated = false;
  if (order?.blingOrderId && Number(order.blingOrderId) > 0) {
    const itemsText = cleanSelectedItems.length > 0 ? cleanSelectedItems.join(', ') : 'Todos / Não especificado';
    const noteLine = `[TROCA/DEVOLUÇÃO ${protocol}] Pedido ${resolvedOrderNumber} | Ação: ${cleanAction} | Motivo: ${cleanReason} | Itens: ${itemsText}${cleanDetails ? ` | Detalhes: ${cleanDetails}` : ''} (${createdAt.slice(0, 16).replace('T', ' ')} UTC)`;
    blingUpdated = await appendReturnNoteToBlingOrder(
      Number(order.blingOrderId),
      protocol,
      noteLine
    );
  }

  // 3. Automatic e-mail alerts (store team + customer confirmation), isolated in try/catch
  let emailNotified = false;
  try {
    const storeReturnEmail = sanitizeHeaderValue(
      process.env.STORE_RETURNS_EMAIL || process.env.STORE_ADMIN_EMAIL || 'streetstore364@gmail.com'
    );
    const itemsListText =
      cleanSelectedItems.length > 0
        ? cleanSelectedItems.map((it) => `- ${it}`).join('\n')
        : '- Não especificado';
    const itemsListHtml =
      cleanSelectedItems.length > 0
        ? cleanSelectedItems.map((it) => `<li>${escapeHtml(it)}</li>`).join('')
        : '<li>Não especificado</li>';

    const storeText = [
      `Nova solicitação de troca/devolução registrada na Street Store`,
      ``,
      `Protocolo: ${protocol}`,
      `Pedido: ${resolvedOrderNumber}${order?.blingOrderId ? ` (Bling ID: ${order.blingOrderId})` : ''}`,
      `Data/Hora: ${createdAt}`,
      ``,
      `Cliente: ${resolvedCustomerName}`,
      `E-mail: ${resolvedCustomerEmail || 'Não informado'}`,
      `Telefone/WhatsApp: ${resolvedCustomerPhone || 'Não informado'}`,
      ``,
      `Ação solicitada: ${cleanAction}`,
      `Motivo: ${cleanReason}`,
      `Itens selecionados:`,
      itemsListText,
      ``,
      `Detalhes informados:`,
      cleanDetails || 'Sem observações adicionais.',
    ].join('\n');

    const storeHtml = `
      <div style="font-family:Arial,sans-serif;color:#111;line-height:1.5;max-width:600px;">
        <h2 style="margin:0 0 12px;color:#E50914;">Nova Solicitação de Troca / Devolução</h2>
        <p><strong>Protocolo:</strong> ${escapeHtml(protocol)}<br/>
        <strong>Pedido:</strong> ${escapeHtml(resolvedOrderNumber)}${order?.blingOrderId ? ` (Bling ID: ${escapeHtml(String(order.blingOrderId))})` : ''}<br/>
        <strong>Data:</strong> ${escapeHtml(createdAt)}</p>
        <hr style="border:none;border-top:1px solid #e5e7eb;margin:16px 0;" />
        <p><strong>Cliente:</strong> ${escapeHtml(resolvedCustomerName)}<br/>
        <strong>E-mail:</strong> ${escapeHtml(resolvedCustomerEmail || 'Não informado')}<br/>
        <strong>Telefone/WhatsApp:</strong> ${escapeHtml(resolvedCustomerPhone || 'Não informado')}</p>
        <p><strong>Ação solicitada:</strong> ${escapeHtml(cleanAction)}<br/>
        <strong>Motivo:</strong> ${escapeHtml(cleanReason)}</p>
        <p><strong>Itens selecionados:</strong></p>
        <ul>${itemsListHtml}</ul>
        <p><strong>Detalhes:</strong><br/>${escapeHtml(cleanDetails || 'Sem observações adicionais.').replace(/\n/g, '<br/>')}</p>
      </div>
    `;

    const emailJobs: Array<Promise<boolean>> = [
      sendReturnNotificationEmail({
        to: storeReturnEmail,
        replyTo: resolvedCustomerEmail || undefined,
        subject: `[Street Store] Troca/Devolução ${protocol} — Pedido ${resolvedOrderNumber}`,
        text: storeText,
        html: storeHtml,
      }),
    ];

    if (isValidEmailAddress(resolvedCustomerEmail)) {
      const customerText = [
        `Olá, ${resolvedCustomerName}!`,
        ``,
        `Recebemos a sua solicitação de troca/devolução na Street Store.`,
        ``,
        `Protocolo: ${protocol}`,
        `Pedido: ${resolvedOrderNumber}`,
        `Ação solicitada: ${cleanAction}`,
        `Motivo: ${cleanReason}`,
        `Itens selecionados:`,
        itemsListText,
        ``,
        `Nossa equipe analisará a sua solicitação e retornará em até 1 dia útil (24h úteis) por e-mail ou WhatsApp com as instruções de postagem/atendimento.`,
        ``,
        `Guarde o protocolo ${protocol} para acompanhamento.`,
        `Equipe Street Store`,
      ].join('\n');

      const customerHtml = `
        <div style="font-family:Arial,sans-serif;color:#111;line-height:1.5;max-width:600px;">
          <h2 style="margin:0 0 12px;color:#E50914;">Solicitação Recebida — Street Store</h2>
          <p>Olá, <strong>${escapeHtml(resolvedCustomerName)}</strong>!</p>
          <p>Recebemos a sua solicitação de troca/devolução referente ao pedido <strong>${escapeHtml(resolvedOrderNumber)}</strong>.</p>
          <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:12px 16px;margin:16px 0;">
            <p style="margin:0 0 6px;"><strong>Protocolo:</strong> ${escapeHtml(protocol)}</p>
            <p style="margin:0 0 6px;"><strong>Ação solicitada:</strong> ${escapeHtml(cleanAction)}</p>
            <p style="margin:0;"><strong>Motivo:</strong> ${escapeHtml(cleanReason)}</p>
          </div>
          <p><strong>Itens selecionados:</strong></p>
          <ul>${itemsListHtml}</ul>
          <p>Nossa equipe analisará seu pedido e entrará em contato em até <strong>24 horas úteis</strong> com as próximas orientações.</p>
          <p style="color:#52525b;font-size:13px;">Guarde o número do protocolo <strong>${escapeHtml(protocol)}</strong> para acompanhamento.<br/>Equipe Street Store</p>
        </div>
      `;

      emailJobs.push(
        sendReturnNotificationEmail({
          to: resolvedCustomerEmail,
          replyTo: storeReturnEmail,
          subject: `Recebemos sua solicitação ${protocol} — Pedido ${resolvedOrderNumber} | Street Store`,
          text: customerText,
          html: customerHtml,
        })
      );
    }

    const emailResults = await Promise.allSettled(emailJobs);
    emailNotified = emailResults.some((r) => r.status === 'fulfilled' && r.value === true);
  } catch (emailErr: any) {
    console.warn('[Orders Return] Aviso no disparo de e-mails de devolução:', emailErr?.message || emailErr);
  }

  return {
    success: true,
    protocol,
    message: 'Solicitação de devolução registrada com sucesso pela equipe Street Store.',
    blingUpdated,
    emailNotified,
  };
}
