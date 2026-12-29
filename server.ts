import express, { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import QRCode from 'qrcode';
import crypto from 'crypto';
import { getAdminAuth, getAdminFirestore } from './lib/firebaseAdmin.js';
import {
  registerBlingRoutes,
  blingRouter,
  blingAuthInterceptorMiddleware,
  fetchFromBling,
  loadBlingTokens,
  ensureBlingAuthorized,
  refreshBlingToken,
  clearBlingProductsRouteCache,
} from './server-bling.js';
import { invalidateBlingCachedResponse } from './server-bling-db.js';
import { registerMelhorEnvioRoutes, startMelhorEnvioAutoSync } from './server-melhor-envio.js';
import {
  hasFirebaseAdminEnv,
  hasFirestoreBlingToken,
  getValidBlingToken as getFirestoreValidToken,
  isBlingDailyQuotaExceeded,
  isBlingRateLimitError,
  tryAcquireHeavyBlingLock,
  releaseHeavyBlingLock,
  isAnyHeavyBlingLockActive,
} from './lib/blingToken.js';
import { syncAllBlingProdutosToFirestore, syncImageStoreToFirestore } from './lib/blingSyncProdutos.js';
import { FieldValue } from 'firebase-admin/firestore';
import { filterVisibleProducts, isAlwaysVisibleCatalogItem, isExcludedCatalogItem } from './src/lib/hiddenProducts.js';
import { resolveEffectiveProductPricing } from './src/lib/promoPricing.js';
import {
  detectColorFromText,
  inferStoreCategory,
  normalizeColorOptions,
  parseBlingVariantMeta,
  sortSizes,
  unifyProductsByColor,
} from './src/lib/catalogVariants.js';
import {
  applyBlingImageOverrides,
  recordProductImage,
  syncImagesFromBling,
  extractImagesFromBlingItem,
  getBlingSummaryMediaSignature,
  loadImageStore,
  saveImageStore,
  clearImageCache,
  stripResizeAndCompressionParams,
  applyImageRecordToStore,
  getBlingImagesForProduct,
  removeProductFromImageStore,
  getCanonicalImageKey,
  isExpiredPresignedUrl,
  isPlaceholderImageUrl,
  isLegacyExternalUrl,
  isThumbnailLikeUrl,
  isImageSyncRunning,
  setCatalogFetchInProgress,
  getLastBlingImageSyncTime,
  getImageStoreSnapshot
} from './server-bling-images.js';
import {
  createStoreOrder,
  getCustomerOrders,
  retryPendingBlingOrders,
  trackStoreOrders,
  requestStoreOrderReturn
} from './server-orders.js';

dotenv.config({ override: !process.env.VERCEL });

const __filename =
  typeof import.meta?.url === 'string'
    ? fileURLToPath(import.meta.url)
    : path.resolve(process.cwd(), 'server.ts');
const __dirname = path.dirname(__filename);

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// In-memory catalog cache for instant responses and automatic background sync (up to 2000+ Bling products)
let catalogCache: {
  products: any[];
  count: number;
  blingConnected: boolean;
  blingCount: number;
  blingRawCount: number;
  blingError: string | null;
  hiddenCount?: number;
  totalRegisteredItems?: number;
  uniqueModels?: number;
  totalUnitsInStock?: number;
  timestamp: number;
} | null = null;
const CATALOG_CACHE_TTL_MS = 45 * 1000; // 45s in-memory TTL with live Bling revalidation

export function invalidateCatalogCache() {
  catalogCache = null;
  console.log('[Catalog Cache] Invalidated. Rebuilding fresh catalog from Bling ERP...');
}

export function reapplyImagesToCachedCatalog() {
  if (catalogCache && Array.isArray(catalogCache.products)) {
    const updated = applyBlingImageOverrides(catalogCache.products, { preferStore: true }).map((p: any) => {
      const fullProductImgs = Array.isArray(p.images)
        ? p.images.filter((u: string) => u && !isThumbnailLikeUrl(u) && !isPlaceholderImageUrl(u))
        : [];
      if (p.colorImages && typeof p.colorImages === 'object') {
        const nextColorImages: Record<string, string[]> = { ...p.colorImages };
        const colorKeys = Object.keys(nextColorImages);
        if (colorKeys.length === 1 && fullProductImgs.length > 0) {
          nextColorImages[colorKeys[0]] = [...fullProductImgs];
        } else if (fullProductImgs.length > 0) {
          for (const ck of colorKeys) {
            const cImgs = Array.isArray(nextColorImages[ck]) ? nextColorImages[ck] : [];
            const cFull = cImgs.filter((u: string) => u && !isThumbnailLikeUrl(u) && !isPlaceholderImageUrl(u));
            if (cFull.length === 0) {
              nextColorImages[ck] = [...fullProductImgs];
            }
          }
        }
        return {
          ...p,
          colorImages: nextColorImages,
        };
      }
      return p;
    });
    catalogCache = {
      ...catalogCache,
      products: updated,
    };
  }
}

// Mercado Pago Credentials (exclusively from environment variables — zero hardcoded account fallbacks)
const MERCADO_PAGO_API_BASE = 'https://api.mercadopago.com';
const OFFICIAL_STORE_EMAIL = 'streetstore364@gmail.com';
const OFFICIAL_MP_WEBHOOK_URL = 'https://www.streetstore.com.br/api/webhooks/mercadopago';

function getMercadoPagoAccessToken(): string {
  return (process.env.MERCADO_PAGO_ACCESS_TOKEN || '').trim();
}

function getMercadoPagoPublicKey(): string {
  return (process.env.MERCADO_PAGO_PUBLIC_KEY || process.env.VITE_MERCADO_PAGO_PUBLIC_KEY || '').trim();
}

function getMercadoPagoClientId(): string {
  return (process.env.MERCADO_PAGO_CLIENT_ID || '').trim();
}

function resolveMercadoPagoNotificationUrl(req: Request): string {
  const explicitWebhook = (process.env.MERCADO_PAGO_WEBHOOK_URL || '').trim();
  if (explicitWebhook.startsWith('https://') && !explicitWebhook.includes('localhost')) {
    return explicitWebhook;
  }
  const appUrl = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (appUrl.startsWith('https://') && !appUrl.includes('localhost') && !appUrl.includes('.run.app')) {
    return `${appUrl}/api/webhooks/mercadopago`;
  }
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim();
  if (host && host.includes('streetstore.com.br')) {
    return `https://${host.replace(/\/+$/, '')}/api/webhooks/mercadopago`;
  }
  return OFFICIAL_MP_WEBHOOK_URL;
}

// Robust HTML cleaning function that strips <p>, <br>, tags and entities
function cleanDescription(raw?: string): string {
  if (!raw) return '';
  let text = String(raw);
  text = text
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&');

  text = text
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<p[^>]*>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<div[^>]*>/gi, '')
    .replace(/<\/li>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]*>?/gm, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&[a-zA-Z0-9#]+;/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return text;
}

function detectColorFromName(name: string): { name: string; hex: string } | null {
  return detectColorFromText(name);
}

// Map product category and title to app categories
function mapCategoryAndSubcategory(
  productName: string,
  categories?: Array<{ name?: { pt?: string } | string }>
): { category: 'roupas' | 'calcados' | 'acessorios'; subcategory: 'hoodies' | 'camisetas' | 'calcas' | 'shorts' | 'sneakers' | 'bones' | 'bags' | 'acessorios-metal' } {
  const allCatNames = (categories || [])
    .map(c => (typeof c.name === 'object' && c.name?.pt ? c.name.pt : (c.name || '')))
    .join(' ');

  return inferStoreCategory(productName, allCatNames);
}

let activeCatalogBuildPromise: Promise<{
  success: boolean;
  count: number;
  products: any[];
  blingConnected: boolean;
  blingCount: number;
  blingRawCount: number;
  blingError: string | null;
  hiddenCount: number;
  totalRegisteredItems: number;
  blingRegisteredSKUs: number;
  uniqueModels: number;
  totalUnitsInStock: number;
  syncedAt: string;
}> | null = null;

async function loadCatalogFromFirestoreFallback(): Promise<any[]> {
  if (!hasFirebaseAdminEnv()) return [];
  try {
    const db = getAdminFirestore();
    const snap = await db.collection('products').where('ativo', '==', true).get();
    if (snap.empty) return [];

    const fallbackProducts: any[] = [];
    snap.forEach((docSnap) => {
      const d = (docSnap.data() || {}) as Record<string, any>;
      const blingId = String(d.blingId || docSnap.id).trim();
      const rawName = String(d.nome || '').trim();
      if (!blingId || !rawName) return;

      const parsedParent = parseBlingVariantMeta({ nome: rawName, isParentContainer: true });
      const baseName = parsedParent.baseName || rawName;
      const inferred = mapCategoryAndSubcategory(baseName, d.categoria ? [{ name: String(d.categoria) }] : undefined);
      const category = (d.categoriaStore as 'roupas' | 'calcados' | 'acessorios') || inferred.category;
      const subcategory = d.subcategoriaStore || inferred.subcategory;
      const groupSku = String(d.codigo || `BLING-${blingId}`).trim();
      const basePrice = Number(d.preco || 0);
      const rawPriceVal = Number.isFinite(basePrice) && basePrice > 0 ? basePrice : 119.9;
      const pricing = resolveEffectiveProductPricing(
        { name: baseName, category, subcategory },
        rawPriceVal,
        1.3
      );
      const priceVal = pricing.price;

      const dedupeByCanonical = (urls: string[]): string[] => {
        const seen = new Set<string>();
        const out: string[] = [];
        for (const raw of urls) {
          const clean = stripResizeAndCompressionParams(String(raw || '').trim());
          if (!clean || isPlaceholderImageUrl(clean) || isExpiredPresignedUrl(clean)) continue;
          const key = getCanonicalImageKey(clean);
          if (!seen.has(key)) {
            seen.add(key);
            out.push(clean);
          }
        }
        return out;
      };

      const rawVars = d.variacoes && typeof d.variacoes === 'object' ? Object.values(d.variacoes as Record<string, any>) : [];
      const variantsList = rawVars.length > 0
        ? rawVars.map((v: any) => {
            const vMeta = parseBlingVariantMeta({ nome: String(v.nome || ''), isParentContainer: false });
            const vStock = Math.max(0, Number(v.estoque || 0) || 0);
            const vPrice = Number(v.preco || priceVal);
            const varImgsPool = dedupeByCanonical([
              ...(Array.isArray(v.imagens) ? v.imagens : []),
              ...(typeof v.imagemURL === 'string' ? [v.imagemURL] : []),
              ...(typeof v.image === 'string' ? [v.image] : []),
            ]);
            const varNonThumb = varImgsPool.filter((u) => !isThumbnailLikeUrl(u));
            const finalVarImgs = varNonThumb.length > 0 ? varNonThumb : varImgsPool;
            const rawVarImg = finalVarImgs[0] || '';
            return {
              id: Number(v.blingId || blingId),
              sku: String(v.codigo || `${groupSku}-${vMeta.size}`),
              price: pricing.promoApplied ? priceVal : (Number.isFinite(vPrice) && vPrice > 0 ? vPrice : priceVal),
              stock: vStock,
              size: String(v.tamanho || vMeta.size || 'Tamanho Único'),
              ...(v.cor || vMeta.color?.name ? { color: String(v.cor || vMeta.color?.name) } : {}),
              ...(rawVarImg ? { image: rawVarImg } : {}),
              ...(finalVarImgs.length > 0 ? { images: finalVarImgs } : {}),
            };
          })
        : [
            {
              id: Number(blingId),
              sku: groupSku,
              price: priceVal,
              stock: Math.max(0, Number(d.estoque || 0) || 0),
              size: Array.isArray(d.tamanhos) && d.tamanhos.length > 0 ? String(d.tamanhos[0]) : 'Tamanho Único',
              ...(typeof d.imagemURL === 'string' && d.imagemURL.trim() && !isPlaceholderImageUrl(d.imagemURL)
                ? { image: d.imagemURL.trim() }
                : {}),
            },
          ];

      const totalStock = variantsList.reduce((acc, v) => acc + Math.max(0, Number(v.stock || 0)), 0);
      const keepOutOfStockVisible = isAlwaysVisibleCatalogItem({
        id: blingId,
        blingId,
        name: baseName,
        integration: { sku: groupSku, blingId },
      });
      if (totalStock <= 0 && !keepOutOfStockVisible) return;

      const inStockVariants = variantsList.filter((v) => v.stock > 0);
      const sourceVariantsForMeta = inStockVariants.length > 0 ? inStockVariants : variantsList;
      const rawSizes = sourceVariantsForMeta.map((v) => v.size).filter(Boolean);
      const hasExplicit = rawSizes.some((s) => s !== 'Tamanho Único' && s !== 'Único');
      const activeSizes = hasExplicit
        ? sortSizes(rawSizes.filter((s) => s !== 'Tamanho Único' && s !== 'Único'))
        : ['Tamanho Único'];

      if (hasExplicit && activeSizes.length === 0 && !keepOutOfStockVisible) return;

      const rawColors = sourceVariantsForMeta
        .map((v) => (v.color ? detectColorFromName(v.color) || { name: v.color, hex: '#1a1a1a' } : null))
        .filter((c): c is { name: string; hex: string } => Boolean(c));
      const fallbackColor = rawColors.length === 0 ? detectColorFromName(baseName) : null;
      const finalColors = normalizeColorOptions(
        rawColors.length > 0 ? rawColors : fallbackColor ? [fallbackColor] : []
      );

      const docImgs = Array.isArray(d.imagens) ? dedupeByCanonical(d.imagens) : [];
      const fallbackMain =
        docImgs.length === 0 && typeof d.imagemURL === 'string'
          ? dedupeByCanonical([d.imagemURL])
          : [];
      const storedImgs = docImgs.length > 0 ? docImgs : fallbackMain;
      const nonThumb = storedImgs.filter((u) => !isThumbnailLikeUrl(u));
      const cachedImgs = dedupeByCanonical(
        getBlingImagesForProduct({
          name: baseName,
          integration: { sku: groupSku, blingId },
          variantsList,
        }) || []
      );
      const cachedFull = cachedImgs.filter((u) => !isThumbnailLikeUrl(u));
      const finalImages =
        nonThumb.length > 0
          ? nonThumb
          : cachedFull.length > 0
          ? cachedFull
          : storedImgs.length > 0
          ? storedImgs
          : cachedImgs;

      const colorImages: Record<string, string[]> = {};
      for (const v of inStockVariants) {
        const cName = v.color ? (detectColorFromName(v.color)?.name || v.color) : '';
        if (!cName) continue;
        const vPool = dedupeByCanonical([
          ...(Array.isArray((v as any).images) ? (v as any).images : []),
          ...(v.image ? [v.image] : []),
        ]);
        if (vPool.length > 0) {
          colorImages[cName] = dedupeByCanonical([...(colorImages[cName] || []), ...vPool]);
        }
      }

      const numericId = Number(blingId) || 0;
      fallbackProducts.push({
        id: `bling-${blingId}`,
        name: baseName,
        category,
        subcategory,
        price: priceVal,
        originalPrice: pricing.originalPrice,
        tag: totalStock > 0 && totalStock <= 3 ? 'POUCAS UNIDADES' : null,
        rating: 4.8 + ((numericId % 3) / 10),
        reviewsCount: 15 + (numericId % 40),
        images: finalImages,
        ...(Object.keys(colorImages).length > 0 ? { colorImages } : {}),
        sizes: activeSizes,
        colors: finalColors,
        description:
          cleanDescription(d.descricao) ||
          `${baseName} - Produto autêntico da Street Store. Acabamento reforçado, resistência e caimento streetwear impecável para compor seu kit no dia a dia.`,
        stockCount: totalStock,
        details: {
          composition:
            category === 'calcados'
              ? 'Solado em borracha vulcanizada de alta durabilidade'
              : category === 'acessorios'
              ? 'Material premium de alta durabilidade'
              : '100% Algodão Premium Heavyweight',
          weight: category === 'calcados' ? '900g o par' : category === 'acessorios' ? '120g' : '380g/m² Heavyweight',
          modelInfo: category === 'acessorios' ? 'Tamanho e formato ergonômico' : 'Modelagem autêntica da marca',
          origin: 'Itabira - MG // Fabricado no Brasil',
        },
        integration: {
          sku: groupSku,
          barcode: groupSku || `789${blingId}`,
          blingId,
          weightGrams: 450,
          dimensionsCm: { width: 28, height: 12, depth: 32 },
        },
        canonicalUrl: 'https://www.streetstore.com.br',
        variantsList,
      });
    });

    const filtered = unifyProductsByColor(applyBlingImageOverrides(filterVisibleProducts(fallbackProducts)))
      .sort((a, b) => Number(b.integration?.blingId || 0) - Number(a.integration?.blingId || 0))
      .map((p, idx) => ({
        ...p,
        tag: (p.stockCount ?? 0) <= 0 ? null : ((p.stockCount ?? 0) <= 3 ? 'POUCAS UNIDADES' : idx < 16 ? 'NOVO DROP' : null),
      }));
    return filtered;
  } catch (err: any) {
    console.warn('[Catalog Fallback] Notice reading Firestore products:', err?.message || err);
    return [];
  }
}

async function buildAndCacheCatalog(options?: { forceImageSync?: boolean }) {
  if (activeCatalogBuildPromise) {
    return activeCatalogBuildPromise;
  }

  const forceRefresh = Boolean(options?.forceImageSync);

  activeCatalogBuildPromise = (async () => {
    const products: any[] = [];
    let blingConnected = false;
    let blingCount = 0;
    let blingRawCount = 0;
    let blingError: string | null = null;
    let hasAnyBlingSession = false;
    let catalogLockAcquired = false;
    let crawlCompletedCleanly = false;
    let shouldScheduleBackgroundImageSync = false;
    const zeroStockFromBlingKeys = new Set<string>();

    // Merge all live products from Bling ERP seamlessly when connected (supports all 1411+ items & variations)
    try {
      const blingTokens = loadBlingTokens();
      const hasRemoteBling = hasFirebaseAdminEnv() ? await hasFirestoreBlingToken() : false;
      hasAnyBlingSession = Boolean(blingTokens?.access_token || blingTokens?.refresh_token || hasRemoteBling);

      if (hasAnyBlingSession && isBlingDailyQuotaExceeded()) {
        blingConnected = true;
        blingError = 'Limite diário de requisições do Bling atingido (429/day). Exibindo catálogo em cache/Firestore.';
      } else if (hasAnyBlingSession) {
        catalogLockAcquired = tryAcquireHeavyBlingLock('catalog-build', 5 * 60 * 1000);
        if (!catalogLockAcquired) {
          blingConnected = true;
          blingError = 'Outra sincronização pesada do Bling já está em execução; usando catálogo em cache/Firestore.';
          console.log('[Catalog Lock] Skipping overlapping Bling catalog build while another heavy Bling sync is active.');
        }
      }

      if (hasAnyBlingSession && catalogLockAcquired && !isBlingDailyQuotaExceeded()) {
        if (forceRefresh) {
          invalidateBlingCachedResponse('/produtos');
          invalidateBlingCachedResponse('/estoques');
          clearBlingProductsRouteCache();
        }
        // Interceptor pré-sincronização: valida expiração sem ping extra em /produtos
        const tokenReady = await ensureBlingAuthorized({ verifyLive: false });
        if (!tokenReady) {
          throw new Error('Token do Bling expirado ou inválido; renovação automática pendente de nova autorização OAuth.');
        }
        setCatalogFetchInProgress(true);
        const MAX_BLING_PRODUCTS = 10000;
        const blingRaw: any[] = [];
        const seenBlingIds = new Set<number>();
        const pushUniqueBling = (items: any[]) => {
          for (const it of items) {
            if (it?.situacao === 'I' || it?.situacao === 'E') continue;
            if (it?.id && !seenBlingIds.has(it.id) && blingRaw.length < MAX_BLING_PRODUCTS) {
              seenBlingIds.add(it.id);
              blingRaw.push(it);
            }
          }
        };

        // 1. Fetch ALL active pages (criterio=2: Ativos) until Bling returns < 100 items
        for (let p = 1; p <= 100 && blingRaw.length < MAX_BLING_PRODUCTS; p++) {
          if (isBlingDailyQuotaExceeded()) {
            blingError = 'Limite diário de requisições do Bling atingido (429/day).';
            break;
          }
          try {
            const pageData = await fetchFromBling(`/produtos?pagina=${p}&limite=100&criterio=2`, {
              bypassCache: forceRefresh,
            });
            const items = pageData?.data || [];
            if (items.length > 0) {
              pushUniqueBling(items);
            }
            if (items.length < 100) {
              crawlCompletedCleanly = true;
              break;
            }
            await new Promise(resolve => setTimeout(resolve, 140));
          } catch (pageErr: any) {
            const msg = pageErr?.message || String(pageErr);
            console.warn(`[Bling Sync] Stopped pagination at page ${p}:`, msg);
            if (isBlingRateLimitError(pageErr) || isBlingDailyQuotaExceeded()) {
              blingError = msg;
            }
            break;
          }
        }

        blingConnected = true;
        blingRawCount = blingRaw.length;
        if (blingRaw.length > 0) {
          console.log(`[Bling Sync] Fetched ${blingRaw.length} total raw active items (limit ${MAX_BLING_PRODUCTS}) from Bling ERP.`);
        }

        // 2. Fetch REAL stock balances via /estoques/saldos in sequential chunks of 50 (rate-limiter enforces safe Bling pace)
        const realStockMap = new Map<number, number>();
        let stockApiQueried = false;
        const allBlingIds = blingRaw.map((bp: any) => bp.id).filter(Boolean);
        const stockChunks: number[][] = [];
        for (let i = 0; i < allBlingIds.length; i += 50) {
          stockChunks.push(allBlingIds.slice(i, i + 50));
        }

        for (const chunk of stockChunks) {
          if (isBlingDailyQuotaExceeded()) break;
          try {
            const qs = chunk.map((id: number) => `idsProdutos[]=${id}`).join('&');
            const stockRes = await fetchFromBling(`/estoques/saldos?${qs}`, {
              bypassCache: forceRefresh,
            });
            stockApiQueried = true;
            const entries = stockRes?.data || [];
            for (const entry of entries) {
              const pId = entry?.produto?.id;
              if (pId) {
                const bal = entry.saldoVirtualTotal ?? entry.saldoFisicoTotal ?? entry.saldoFisico ?? 0;
                realStockMap.set(Number(pId), Math.max(0, Number(bal) || 0));
              }
            }
          } catch (stockChunkErr: any) {
            console.warn(`[Bling Stock] Chunk fetch notice:`, stockChunkErr?.message || stockChunkErr);
            if (isBlingRateLimitError(stockChunkErr) || isBlingDailyQuotaExceeded()) {
              break;
            }
          }
        }

        // Index by Bling ID so parent products (formato === 'V') & their child variations (idProdutoPai) always stay unified
        const byBlingId = new Map<number, any>();
        blingRaw.forEach((bp: any) => {
          if (bp.id) byBlingId.set(bp.id, bp);
        });
        const referencedParentIds = new Set<number>();
        blingRaw.forEach((bp: any) => {
          if (bp.idProdutoPai) referencedParentIds.add(bp.idProdutoPai);
        });

        const productGroups: Record<string, {
          id: number;
          baseName: string;
          items: any[];
          parentItem: any | null;
          childItems: any[];
          price: number;
          category: 'roupas' | 'calcados' | 'acessorios';
          subcategory: any;
        }> = {};

        blingRaw.forEach((bp: any) => {
          const parentId = bp.idProdutoPai
            ? Number(bp.idProdutoPai)
            : (bp.formato === 'V' || referencedParentIds.has(bp.id) ? Number(bp.id) : null);
          const parentItem = parentId ? byBlingId.get(parentId) : null;
          const sourceForTitle = parentItem || bp;
          const rawName = (sourceForTitle.nome || bp.nome || '').trim();
          const parsedTitle = parseBlingVariantMeta({
            nome: rawName,
            variacaoNome: sourceForTitle.variacao?.nome,
            isParentContainer: Boolean(parentItem) || bp.formato === 'V' || referencedParentIds.has(bp.id),
          });
          const baseName = parsedTitle.baseName || rawName;
          const groupKey = parentId ? `parent:${parentId}` : `item:${bp.id}`;

          if (!productGroups[groupKey]) {
            const { category, subcategory } = mapCategoryAndSubcategory(baseName);
            productGroups[groupKey] = {
              id: parentId || bp.id,
              baseName,
              items: [],
              parentItem: null,
              childItems: [],
              price: parseFloat(sourceForTitle.preco || bp.preco || '99.90'),
              category,
              subcategory,
            };
          }

          if (parentId && bp.id === parentId) {
            productGroups[groupKey].parentItem = bp;
            productGroups[groupKey].items.unshift(bp);
            if (bp.preco && parseFloat(bp.preco) > 0) {
              productGroups[groupKey].price = parseFloat(bp.preco);
            }
          } else {
            productGroups[groupKey].childItems.push(bp);
            productGroups[groupKey].items.push(bp);
          }
        });

        // Sort newest Bling product IDs first so recently registered products show up right at the top
        const sortedGroups = Object.values(productGroups).sort((a, b) => Number(b.id) - Number(a.id));

        const existingBlingIds = new Set(products.map(p => String(p.integration?.blingId || '')));

        let addedFromBlingCount = 0;
        const imageStore = loadImageStore();
        if (!imageStore.summaryKeyById) imageStore.summaryKeyById = {};
        if (!imageStore.checkedAtById) imageStore.checkedAtById = {};
        let imageStoreDirty = false;

        // Cold-start pre-seed: when in-memory imageStore is empty (e.g. server restart) and not force-refreshing,
        // load valid non-expired full-resolution Bling S3 URLs from Firestore `products` so no /t/ thumbnail appears.
        if (!forceRefresh && Object.keys(imageStore.byId).length === 0 && hasFirebaseAdminEnv()) {
          try {
            const fsSnap = await getAdminFirestore().collection('products').where('ativo', '==', true).get();
            fsSnap.forEach((docSnap) => {
              const d = (docSnap.data() || {}) as Record<string, any>;
              const docBlingId = String(d.blingId || docSnap.id).trim();
              const docSku = String(d.codigo || '').trim();
              const docName = String(d.nome || '').trim();
              const docFullImgs = (Array.isArray(d.imagens) ? d.imagens : [])
                .map((u: any) => stripResizeAndCompressionParams(String(u || '').trim()))
                .filter((u: string) => Boolean(u) && !isPlaceholderImageUrl(u) && !isExpiredPresignedUrl(u) && !isThumbnailLikeUrl(u));
              if (docFullImgs.length > 0) {
                applyImageRecordToStore(
                  imageStore,
                  { id: docBlingId, sku: docSku || undefined, name: docName || undefined },
                  docFullImgs,
                  { replaceRemoteBling: true }
                );
                if (typeof d.summaryImageKey === 'string' && d.summaryImageKey) {
                  imageStore.summaryKeyById![docBlingId] = d.summaryImageKey;
                }
                if (typeof d.detailCheckedAt === 'number' && d.detailCheckedAt > 0) {
                  imageStore.checkedAtById![docBlingId] = d.detailCheckedAt;
                }
                imageStoreDirty = true;
              }
              if (d.variacoes && typeof d.variacoes === 'object') {
                for (const v of Object.values(d.variacoes as Record<string, any>)) {
                  const vId = String(v?.blingId || '').trim();
                  const vSku = String(v?.codigo || '').trim();
                  const vPool = [
                    ...(Array.isArray(v?.imagens) ? v.imagens : []),
                    ...(typeof v?.imagemURL === 'string' ? [v.imagemURL] : []),
                  ]
                    .map((u: any) => stripResizeAndCompressionParams(String(u || '').trim()))
                    .filter((u: string) => Boolean(u) && !isPlaceholderImageUrl(u) && !isExpiredPresignedUrl(u) && !isThumbnailLikeUrl(u));
                  if (vPool.length > 0 && (vId || vSku)) {
                    applyImageRecordToStore(
                      imageStore,
                      { id: vId || undefined, sku: vSku || undefined, name: String(v?.nome || docName || '') || undefined },
                      vPool,
                      { replaceRemoteBling: true }
                    );
                    imageStoreDirty = true;
                  }
                }
              }
            });
          } catch (fsSeedErr: any) {
            console.warn('[Catalog] Notice pre-seeding full-res images from Firestore:', fsSeedErr?.message || fsSeedErr);
          }
        }

        const groupsNeedingDetailFetch: Array<{
          id: number;
          sku: string;
          baseName: string;
          productRef: any;
          forceReplace?: boolean;
          checkedAt: number;
          priority: number;
        }> = [];

        const dedupeCanonicalUrls = (urls: string[]): string[] => {
          const seen = new Set<string>();
          const out: string[] = [];
          for (const raw of urls) {
            const clean = stripResizeAndCompressionParams(String(raw || '').trim());
            if (!clean || isPlaceholderImageUrl(clean) || isExpiredPresignedUrl(clean)) continue;
            const key = getCanonicalImageKey(clean);
            if (!seen.has(key)) {
              seen.add(key);
              out.push(clean);
            }
          }
          return out;
        };

        for (const [gIdx, group] of sortedGroups.entries()) {
          const firstItem = group.items[0];
          const groupSku = firstItem?.codigo || `BLING-${group.id}`;
          const normalizedBaseName = group.baseName.toLowerCase().trim();

          // Extract images across parent & active variation items (deduped by canonical key)
          const rawBlingUrls: string[] = [];
          for (const it of group.items) {
            rawBlingUrls.push(...extractImagesFromBlingItem(it));
          }
          const blingExtractedImages = dedupeCanonicalUrls(rawBlingUrls);
          const fullResBlingExtracted = blingExtractedImages.filter((u) => !isThumbnailLikeUrl(u));
          const summaryKey = Array.from(
            new Set(
              group.items
                .map((it) => getBlingSummaryMediaSignature(it))
                .filter(Boolean)
            )
          )
            .sort()
            .join('|');
          const idKey = String(group.id);
          const prevSummaryKey = imageStore.summaryKeyById[idKey] || '';
          const summaryChanged = Boolean(summaryKey && prevSummaryKey && summaryKey !== prevSummaryKey);
          if (summaryKey && imageStore.summaryKeyById[idKey] !== summaryKey) {
            imageStore.summaryKeyById[idKey] = summaryKey;
            imageStoreDirty = true;
          }

          // Update individual child/item cache strictly under its own identifiers (never clobbering parent multi-photo lists)
          for (const it of group.items) {
            const itemImgs = dedupeCanonicalUrls(extractImagesFromBlingItem(it));
            const fullResItemImgs = itemImgs.filter((u) => !isThumbnailLikeUrl(u));
            if (fullResItemImgs.length > 0 && Number(it.id) !== Number(group.id)) {
              const existingChild = it.id ? imageStore.byId[String(it.id)] || [] : [];
              if (existingChild.length === 0 || forceRefresh || summaryChanged || fullResItemImgs.length >= 2) {
                if (
                  applyImageRecordToStore(
                    imageStore,
                    { sku: it.codigo, id: it.id, name: it.nome },
                    fullResItemImgs,
                    { replaceRemoteBling: true }
                  )
                ) {
                  imageStoreDirty = true;
                }
              }
            }
          }

          const existingGroupImgs = imageStore.byId[idKey] || [];
          if (fullResBlingExtracted.length > 0) {
            if (existingGroupImgs.length === 0 || forceRefresh || summaryChanged || fullResBlingExtracted.length >= 2) {
              if (
                applyImageRecordToStore(
                  imageStore,
                  { sku: groupSku, id: group.id, name: group.baseName },
                  fullResBlingExtracted,
                  { replaceRemoteBling: true }
                )
              ) {
                imageStoreDirty = true;
              }
            }
          }

          // Skip only exact duplicate Bling parent IDs
          if (existingBlingIds.has(String(group.id))) {
            continue;
          }

          const resolveItemStock = (it: any): number => {
            if (realStockMap.has(Number(it.id))) {
              return realStockMap.get(Number(it.id))!;
            }
            const summaryStock = it.estoque?.saldoVirtualTotal ?? it.estoque?.saldoFisicoTotal ?? it.estoque?.saldoFisico;
            if (summaryStock !== undefined && summaryStock !== null) {
              return Math.max(0, Number(summaryStock) || 0);
            }
            return stockApiQueried ? 0 : 0;
          };

          // Exclude the parent container item whenever real child variations exist so parent 0-stock/name never pollutes variantsList
          const effectiveItems = group.childItems.length > 0 ? group.childItems : group.items;

          const parsedVariants = effectiveItems.map(it => {
            const meta = parseBlingVariantMeta({
              nome: it.nome || '',
              variacaoNome: it.variacao?.nome || '',
              isParentContainer: group.childItems.length === 0 && (it.formato === 'V' || referencedParentIds.has(it.id)),
            });
            const vStock = resolveItemStock(it);
            return {
              item: it,
              meta,
              stock: vStock,
            };
          });

          const fullResByCanon = new Map<string, string>();
          for (const u of fullResBlingExtracted) {
            fullResByCanon.set(getCanonicalImageKey(u), u);
          }

          const variantsList = parsedVariants.map(({ item: it, meta, stock: vStock }) => {
            const rawVarImgs = dedupeCanonicalUrls(extractImagesFromBlingItem(it));
            const upgradedVarImgs = dedupeCanonicalUrls(
              rawVarImgs.map((u) => {
                const canon = getCanonicalImageKey(u);
                return fullResByCanon.get(canon) || u;
              })
            );
            const nonThumbVar = upgradedVarImgs.filter((u) => !isThumbnailLikeUrl(u));
            const finalVarImgs = nonThumbVar.length > 0 ? nonThumbVar : upgradedVarImgs;
            const fullVarImg = finalVarImgs[0] || '';
            return {
              id: it.id,
              sku: it.codigo || `${groupSku}-${meta.size}`,
              price: parseFloat(it.preco || String(group.price || '119.90')),
              stock: vStock,
              size: meta.size,
              ...(meta.color?.name ? { color: meta.color.name } : {}),
              ...(fullVarImg ? { image: fullVarImg } : {}),
              ...(finalVarImgs.length > 0 ? { images: finalVarImgs } : {}),
            };
          });

          // Total stock across actual sellable items/variants
          const totalStock = variantsList.reduce((acc, v) => acc + Math.max(0, v.stock), 0);
          const keepOutOfStockVisible = isAlwaysVisibleCatalogItem({
            id: String(group.id),
            blingId: String(group.id),
            name: group.baseName,
            integration: { sku: groupSku, blingId: String(group.id) },
          });

          // Automatically hide out-of-stock products from the storefront unless explicitly pinned visible
          if (totalStock <= 0 && !keepOutOfStockVisible) {
            zeroStockFromBlingKeys.add(normalizedBaseName);
            if (groupSku) zeroStockFromBlingKeys.add(String(groupSku).toUpperCase().trim());
            for (const it of group.items) {
              if (it.codigo) zeroStockFromBlingKeys.add(String(it.codigo).toUpperCase().trim());
            }
            continue;
          }

          // Strictly display ONLY sizes registered with stock > 0, falling back to all variant sizes for always-visible out-of-stock items
          const inStockParsed = parsedVariants.filter(pv => pv.stock > 0);
          const sourceParsedForMeta = inStockParsed.length > 0 ? inStockParsed : parsedVariants;
          const hasExplicitSizes = parsedVariants.some(pv => pv.meta.hasExplicitSize);
          const activeSizes = hasExplicitSizes
            ? sortSizes(sourceParsedForMeta.map(pv => pv.meta.size))
            : ['Tamanho Único'];

          if (hasExplicitSizes && activeSizes.length === 0 && !keepOutOfStockVisible) {
            continue;
          }

          // Determine real colors strictly from in-stock sellable variants (never polluted by 0-stock variants or parent wash keywords)
          const rawVariantColors = sourceParsedForMeta
            .map(pv => pv.meta.color)
            .filter((c): c is { name: string; hex: string } => Boolean(c));
          const fallbackBaseColor = rawVariantColors.length === 0 ? detectColorFromName(group.baseName) : null;
          const finalColors = normalizeColorOptions(
            rawVariantColors.length > 0 ? rawVariantColors : (fallbackBaseColor ? [fallbackBaseColor] : [])
          );

          // Select images strictly from one authoritative source (NEVER merge stale cached lists with live lists)
          const cachedBlingImages = dedupeCanonicalUrls(
            getBlingImagesForProduct({
              name: group.baseName,
              integration: { sku: groupSku, blingId: String(group.id) },
              variantsList
            }) || []
          );
          const cachedFullRes = cachedBlingImages.filter(u => !isThumbnailLikeUrl(u));
          for (const u of cachedFullRes) {
            if (!fullResByCanon.has(getCanonicalImageKey(u))) {
              fullResByCanon.set(getCanonicalImageKey(u), u);
            }
          }

          for (const v of variantsList) {
            if (Array.isArray(v.images) && v.images.length > 0) {
              const upgraded = dedupeCanonicalUrls(v.images.map((u) => fullResByCanon.get(getCanonicalImageKey(u)) || u));
              const nonThumb = upgraded.filter((u) => !isThumbnailLikeUrl(u));
              v.images = nonThumb.length > 0 ? nonThumb : upgraded;
              v.image = v.images[0] || v.image;
            }
          }

          let images: string[] = [];
          if (!forceRefresh && !summaryChanged && cachedFullRes.length > 0 && fullResBlingExtracted.length <= 1) {
            images = cachedFullRes;
          } else if (fullResBlingExtracted.length > 0) {
            images = fullResBlingExtracted;
          } else if (cachedFullRes.length > 0) {
            images = cachedFullRes;
          }

          const colorImages: Record<string, string[]> = {};
          for (const v of variantsList) {
            if ((v.stock ?? 0) <= 0 || !v.color) continue;
            const vImgs = dedupeCanonicalUrls([
              ...(Array.isArray(v.images) ? v.images : []),
              ...(v.image ? [v.image] : []),
            ]);
            if (vImgs.length > 0) {
              colorImages[v.color] = dedupeCanonicalUrls([...(colorImages[v.color] || []), ...vImgs]);
            }
          }

          const rawPriceVal = isNaN(group.price) || group.price <= 0 ? 119.90 : group.price;
          const pricing = resolveEffectiveProductPricing(
            { name: group.baseName, category: group.category, subcategory: group.subcategory },
            rawPriceVal,
            1.3
          );
          const priceVal = pricing.price;
          const finalVariantsList = pricing.promoApplied
            ? variantsList.map((v: any) => ({ ...v, price: priceVal }))
            : variantsList;

          // Clean HTML tags (<p>, <br>, etc.) from product description
          const rawBlingDesc = firstItem?.descricaoCurta || firstItem?.descricaoComplementar || '';
          const cleanedBlingDesc = cleanDescription(rawBlingDesc) || `${group.baseName} - Produto autêntico da Street Store. Acabamento reforçado, resistência e caimento streetwear impecável para compor seu kit no dia a dia.`;

          const productObj = {
            id: `bling-${group.id}`,
            name: group.baseName,
            category: group.category,
            subcategory: group.subcategory,
            price: priceVal,
            originalPrice: pricing.originalPrice,
            tag: totalStock <= 3 ? 'POUCAS UNIDADES' : (gIdx < 12 ? 'NOVO DROP' : null),
            rating: 4.8 + ((group.id % 3) / 10),
            reviewsCount: 15 + (group.id % 40),
            images,
            ...(Object.keys(colorImages).length > 0 ? { colorImages } : {}),
            sizes: activeSizes,
            colors: finalColors,
            description: cleanedBlingDesc,
            stockCount: totalStock,
            details: {
              composition: group.category === 'calcados' ? 'Solado em borracha vulcanizada de alta durabilidade' : (group.category === 'acessorios' ? 'Material premium de alta durabilidade' : '100% Algodão Premium Heavyweight'),
              weight: group.category === 'calcados' ? '900g o par' : (group.category === 'acessorios' ? '120g' : '380g/m² Heavyweight'),
              modelInfo: group.category === 'acessorios' ? 'Tamanho e formato ergonômico' : 'Modelagem autêntica da marca',
              origin: 'Itabira - MG // Fabricado no Brasil',
            },
            integration: {
              sku: groupSku,
              barcode: firstItem?.codigo || `789${group.id}`,
              blingId: String(group.id),
              weightGrams: Math.round(parseFloat(firstItem?.pesoBruto || firstItem?.pesoLiquido || '0.450') * 1000),
              dimensionsCm: {
                width: parseFloat(firstItem?.largura || '28'),
                height: parseFloat(firstItem?.altura || '12'),
                depth: parseFloat(firstItem?.profundidade || '32'),
              },
            },
            canonicalUrl: 'https://www.streetstore.com.br',
            variantsList: finalVariantsList
          };

          const excludedItem = isExcludedCatalogItem({
            name: group.baseName,
            integration: { sku: groupSku },
            category: group.category,
            subcategory: group.subcategory,
            description: cleanedBlingDesc,
            sizes: activeSizes,
            variantsList,
          });

          const hasNoFullRes = images.length === 0 || images.every(u =>
            isPlaceholderImageUrl(u) || isThumbnailLikeUrl(u)
          );
          const lastCheckedAt = Number(imageStore.checkedAtById[idKey] || 0);
          const detailStale = Date.now() - lastCheckedAt > 5 * 60 * 1000;
          const needsMissingOrLowRes = hasNoFullRes;
          const needsDriftRefresh = summaryChanged || forceRefresh || detailStale;

          if (!excludedItem && (needsMissingOrLowRes || needsDriftRefresh)) {
            const priority = needsMissingOrLowRes ? 0 : (summaryChanged ? 1 : 2);
            groupsNeedingDetailFetch.push({
              id: group.id,
              sku: groupSku,
              baseName: group.baseName,
              productRef: productObj,
              forceReplace: true,
              checkedAt: lastCheckedAt,
              priority,
            });
          }

          products.push(productObj);
          existingBlingIds.add(String(group.id));
          addedFromBlingCount++;
        }

        // Fetch authoritative full detail media inline (missing full-res first, then changed/stale)
        if (groupsNeedingDetailFetch.length > 0 && !isBlingDailyQuotaExceeded()) {
          if (!isImageSyncRunning()) {
            groupsNeedingDetailFetch.sort((a, b) => a.priority - b.priority || a.checkedAt - b.checkedAt);
            const missingCount = groupsNeedingDetailFetch.filter((g) => g.priority === 0).length;
            const batchLimit = forceRefresh
              ? Math.max(95, Math.min(130, groupsNeedingDetailFetch.length))
              : Math.max(25, Math.min(95, missingCount + 10));
            const inlineBatch = groupsNeedingDetailFetch.slice(0, batchLimit);
            console.log(`[Bling Sync] ${groupsNeedingDetailFetch.length} visible products scheduled for live detail media verification (${missingCount} needing full-res). Fetching ${inlineBatch.length}...`);
            for (const target of inlineBatch) {
              if (isBlingDailyQuotaExceeded()) break;
              try {
                const detail = await fetchFromBling(`/produtos/${target.id}`, {
                  bypassCache: true,
                });
                const fullData = detail?.data || detail;
                if (fullData?.situacao === 'I' || fullData?.situacao === 'E') {
                  removeProductFromImageStore({ id: target.id, sku: target.sku, name: target.baseName });
                  imageStoreDirty = true;
                  continue;
                }

                const detailImgs = dedupeCanonicalUrls(extractImagesFromBlingItem(fullData, true));
                const detailFull = detailImgs.filter((u) => !isThumbnailLikeUrl(u));
                const detailFullMap = new Map<string, string>();
                for (const u of detailFull) {
                  detailFullMap.set(getCanonicalImageKey(u), u);
                }

                // Update each variation's images cleanly from active detail variacoes (no cross-color mixing)
                const activeDetailVars = Array.isArray(fullData?.variacoes)
                  ? fullData.variacoes.filter((v: any) => v?.situacao !== 'I' && v?.situacao !== 'E')
                  : [];
                const multiColorCount = Array.isArray(target.productRef.colors) ? target.productRef.colors.length : 0;

                if (activeDetailVars.length > 0 && Array.isArray(target.productRef.variantsList)) {
                  const varMediaById = new Map<number, string[]>();
                  let extraVarFetches = 0;
                  const fetchedVarColors = new Set<string>();

                  for (const dv of activeDetailVars) {
                    if (!dv?.id) continue;
                    let dvImgs = dedupeCanonicalUrls(extractImagesFromBlingItem(dv, false)).map(
                      (u) => detailFullMap.get(getCanonicalImageKey(u)) || u
                    );
                    dvImgs = dedupeCanonicalUrls(dvImgs).filter((u) => !isThumbnailLikeUrl(u));
                    const dvHasFull = dvImgs.length > 0;
                    const dvMeta = parseBlingVariantMeta({
                      nome: String(dv.nome || ''),
                      variacaoNome: String(dv.variacao?.nome || ''),
                      isParentContainer: false,
                    });
                    const dvColorKey = dvMeta.color?.name ? dvMeta.color.name.toLowerCase() : '';
                    const needParentFallbackFetch = detailFull.length === 0 && !dvHasFull && extraVarFetches < 2;
                    const needMultiColorFetch =
                      multiColorCount > 1 &&
                      !dvHasFull &&
                      (!dvColorKey || !fetchedVarColors.has(dvColorKey)) &&
                      extraVarFetches < 4;

                    if ((needParentFallbackFetch || needMultiColorFetch) && !isBlingDailyQuotaExceeded()) {
                      extraVarFetches++;
                      if (dvColorKey) fetchedVarColors.add(dvColorKey);
                      try {
                        const vDetail = await fetchFromBling(`/produtos/${dv.id}`, { bypassCache: true });
                        const vData = vDetail?.data || vDetail;
                        const fetchedVarImgs = dedupeCanonicalUrls(extractImagesFromBlingItem(vData, false)).filter(
                          (u) => !isThumbnailLikeUrl(u)
                        );
                        if (fetchedVarImgs.length > 0) {
                          dvImgs = fetchedVarImgs;
                          for (const vu of fetchedVarImgs) {
                            detailFullMap.set(getCanonicalImageKey(vu), vu);
                          }
                        }
                      } catch (vErr: any) {
                        if (isBlingRateLimitError(vErr) || isBlingDailyQuotaExceeded()) break;
                      }
                    }
                    if (dvImgs.length > 0) {
                      varMediaById.set(Number(dv.id), dvImgs);
                    }
                  }

                  const nextColorImages: Record<string, string[]> = {};
                  target.productRef.variantsList = target.productRef.variantsList.map((v: any) => {
                    const liveVarImgs = varMediaById.get(Number(v.id));
                    const fallbackUpgraded = dedupeCanonicalUrls(
                      [...(Array.isArray(v.images) ? v.images : []), ...(v.image ? [v.image] : [])].map(
                        (u) => detailFullMap.get(getCanonicalImageKey(u)) || u
                      )
                    ).filter((u) => !isThumbnailLikeUrl(u));
                    const nextVarImgs =
                      liveVarImgs && liveVarImgs.length > 0
                        ? liveVarImgs
                        : fallbackUpgraded.length > 0
                        ? fallbackUpgraded
                        : multiColorCount <= 1 && detailFull.length > 0
                        ? detailFull
                        : [];
                    if (v.color && (v.stock ?? 0) > 0 && nextVarImgs.length > 0) {
                      nextColorImages[v.color] = dedupeCanonicalUrls([
                        ...(nextColorImages[v.color] || []),
                        ...nextVarImgs,
                      ]);
                    }
                    return {
                      ...v,
                      ...(nextVarImgs[0] ? { image: nextVarImgs[0] } : {}),
                      ...(nextVarImgs.length > 0 ? { images: nextVarImgs } : {}),
                    };
                  });
                  if (Object.keys(nextColorImages).length > 0) {
                    target.productRef.colorImages = nextColorImages;
                  }
                }

                // Strictly REPLACE product images with active Bling detail photos (never merge stale cached photos)
                const mergedAllDetail = dedupeCanonicalUrls([
                  ...detailFull,
                  ...Array.from(detailFullMap.values()),
                ]);
                const finalLiveImgs = mergedAllDetail.length > 0 ? mergedAllDetail : detailImgs;

                if (finalLiveImgs.length > 0) {
                  target.productRef.images = finalLiveImgs;
                  target.productRef._liveDetailFetched = true;
                  if (
                    applyImageRecordToStore(
                      imageStore,
                      { sku: target.sku, id: target.id, name: target.baseName },
                      finalLiveImgs,
                      { replaceRemoteBling: true }
                    )
                  ) {
                    imageStoreDirty = true;
                  }
                } else {
                  removeProductFromImageStore({ id: target.id, sku: target.sku, name: target.baseName });
                  target.productRef.images = [];
                  imageStoreDirty = true;
                }

                imageStore.checkedAtById[String(target.id)] = Date.now();
                imageStoreDirty = true;
              } catch (detailErr: any) {
                const errMsg = String(detailErr?.message || '');
                if (errMsg.includes('[404]')) {
                  removeProductFromImageStore({ id: target.id, sku: target.sku, name: target.baseName });
                  imageStoreDirty = true;
                }
                if (isBlingRateLimitError(detailErr) || isBlingDailyQuotaExceeded()) {
                  shouldScheduleBackgroundImageSync = true;
                  break;
                }
              }
            }
            if (inlineBatch.length < groupsNeedingDetailFetch.filter((g) => g.priority === 0).length) {
              shouldScheduleBackgroundImageSync = true;
            }
          } else {
            console.log(`[Bling Sync] Background high-res image sync already active (${groupsNeedingDetailFetch.length} products awaiting detail media).`);
          }
        }

        // Remove deleted/inactivated Bling product IDs from local imageStore when crawl completes cleanly
        if (crawlCompletedCleanly) {
          for (const storedId of Object.keys(imageStore.byId || {})) {
            const numId = Number(storedId);
            if (Number.isFinite(numId) && numId > 0 && !seenBlingIds.has(numId)) {
              delete imageStore.byId[storedId];
              if (imageStore.checkedAtById?.[storedId]) delete imageStore.checkedAtById[storedId];
              if (imageStore.summaryKeyById?.[storedId]) delete imageStore.summaryKeyById[storedId];
              imageStoreDirty = true;
            }
          }
        }

        if (imageStoreDirty) {
          saveImageStore(imageStore);
          if (hasFirebaseAdminEnv()) {
            syncImageStoreToFirestore(imageStore).catch(() => {});
          }
        }

        blingCount = addedFromBlingCount;
        console.log(`[Bling Sync] Successfully merged ${addedFromBlingCount} unique product models from Bling ERP into storefront catalog.`);
      }
    } catch (blingErr: any) {
      blingError = blingErr?.message || String(blingErr);
      blingConnected = Boolean(hasAnyBlingSession || loadBlingTokens()?.access_token);
      console.warn('[Catalog] Notice during Bling merge:', blingError);
    } finally {
      setCatalogFetchInProgress(false);
      if (catalogLockAcquired) {
        releaseHeavyBlingLock('catalog-build');
      }
    }

    if (shouldScheduleBackgroundImageSync && !isBlingDailyQuotaExceeded() && !isImageSyncRunning()) {
      setTimeout(() => {
        syncImagesFromBling({
          maxDetailFetches: 120,
          onBatchSaved: () => reapplyImagesToCachedCatalog(),
        })
          .then(() => {
            reapplyImagesToCachedCatalog();
            if (hasFirebaseAdminEnv()) {
              syncImageStoreToFirestore(getImageStoreSnapshot()).catch(() => {});
            }
          })
          .catch(() => {});
      }, 1500);
    }

    // Helper to extract base product name (strips variation labels, sizes, colors)
    function extractBaseProductName(rawName: string): string {
      return parseBlingVariantMeta({ nome: rawName, isParentContainer: true }).baseName || rawName;
    }

    // DEDUPLICATION & STOCK AGGREGATION ENGINE
    // Rule: "verifique se tem algum item repetido caso tiver um repetido torne ele uma quantia no estoque do produto real dele sem que fique duplicado"
    const consolidatedMap = new Map<string, any>();

    function ingestOrAggregate(item: any) {
      const blingKey = String(item.integration?.blingId || item.id || '').trim();
      const key = blingKey || extractBaseProductName(item.name).toLowerCase().replace(/\s+/g, ' ');

      if (!consolidatedMap.has(key)) {
        const variants = Array.isArray(item.variantsList) ? [...item.variantsList] : [];
        const inStockSizesFromVars = sortSizes(
          variants.filter((v: any) => (v?.stock ?? 0) > 0 && v?.size).map((v: any) => String(v.size))
        );
        consolidatedMap.set(key, {
          ...item,
          name: extractBaseProductName(item.name) || item.name,
          stockCount: typeof item.stockCount === 'number' ? item.stockCount : 0,
          sizes: inStockSizesFromVars.length > 0
            ? inStockSizesFromVars
            : (Array.isArray(item.sizes) && item.sizes.length > 0 ? sortSizes(item.sizes) : ['Tamanho Único']),
          colors: normalizeColorOptions(Array.isArray(item.colors) ? item.colors : []),
          images: Array.isArray(item.images) ? [...item.images] : [],
          variantsList: variants
        });
      } else {
        const canonical = consolidatedMap.get(key);
        canonical.stockCount += (typeof item.stockCount === 'number' ? item.stockCount : 0);

        if (Array.isArray(item.variantsList)) {
          canonical.variantsList.push(...item.variantsList);
        }

        const inStockVars = canonical.variantsList.filter((v: any) => (v?.stock ?? 0) > 0);
        const aggregatedSizes = inStockVars.length > 0
          ? sortSizes(inStockVars.map((v: any) => String(v.size || '')).filter(Boolean))
          : sortSizes([...(canonical.sizes || []), ...(Array.isArray(item.sizes) ? item.sizes : [])]);
        canonical.sizes = aggregatedSizes.length > 0 ? aggregatedSizes : ['Tamanho Único'];

        const combinedColors = [
          ...(Array.isArray(canonical.colors) ? canonical.colors : []),
          ...(Array.isArray(item.colors) ? item.colors : []),
        ];
        canonical.colors = normalizeColorOptions(combinedColors);

        if (Array.isArray(item.images)) {
          const seenCanon = new Set<string>();
          const allCombined: string[] = [];
          for (const rawImg of [...canonical.images, ...item.images]) {
            const img = stripResizeAndCompressionParams(rawImg);
            if (!img) continue;
            const key = getCanonicalImageKey(img);
            if (!seenCanon.has(key)) {
              seenCanon.add(key);
              allCombined.push(img);
            }
          }
          const realOnly = allCombined.filter((img: string) => !isPlaceholderImageUrl(img));
          const nativeBlingOnly = realOnly.filter((img: string) => !isLegacyExternalUrl(img));
          const pool = nativeBlingOnly.length > 0 ? nativeBlingOnly : (realOnly.length > 0 ? realOnly : allCombined);
          const nonThumb = pool.filter((img: string) => !isThumbnailLikeUrl(img));
          canonical.images = (nonThumb.length > 0 ? nonThumb : pool).slice(0, 12);
        }

        if (canonical.stockCount > 0 && canonical.tag === 'SEM ESTOQUE') {
          canonical.tag = canonical.stockCount <= 3 ? 'POUCAS UNIDADES' : null;
        }
      }
    }

    // Ingest ONLY live Bling ERP products (local/PDF catalog removed)
    products.forEach((p) => ingestOrAggregate(p));

    const allConsolidatedProducts = Array.from(consolidatedMap.values());
    const inStockProducts = allConsolidatedProducts.filter(
      (p) => (p.stockCount ?? 0) > 0 || isAlwaysVisibleCatalogItem(p)
    );
    const visibleProducts = filterVisibleProducts(inStockProducts);
    let finalProducts = unifyProductsByColor(applyBlingImageOverrides(visibleProducts))
      .sort((a, b) => Number(b.integration?.blingId || 0) - Number(a.integration?.blingId || 0))
      .map((p, idx) => ({
        ...p,
        tag: (p.stockCount ?? 0) <= 0 ? null : ((p.stockCount ?? 0) <= 3 ? 'POUCAS UNIDADES' : (idx < 16 ? 'NOVO DROP' : null)),
      }));

    if (finalProducts.length === 0 && !crawlCompletedCleanly) {
      if (catalogCache && catalogCache.products.length > 0 && Date.now() - catalogCache.timestamp < 90 * 1000) {
        const nowKeep = Date.now();
        catalogCache = {
          ...catalogCache,
          blingConnected: blingConnected || catalogCache.blingConnected,
          blingError: blingError || catalogCache.blingError,
          timestamp: nowKeep,
        };
        console.warn(`[Catalog Engine] Bling retornou 0 itens (${blingError || 'sem dados'}). Mantendo ${catalogCache.products.length} produtos em cache temporário.`);
        return {
          success: true,
          count: catalogCache.count,
          products: catalogCache.products,
          blingConnected: catalogCache.blingConnected,
          blingCount: catalogCache.blingCount,
          blingRawCount: catalogCache.blingRawCount,
          blingError: catalogCache.blingError,
          hiddenCount: catalogCache.hiddenCount ?? 0,
          totalRegisteredItems: catalogCache.totalRegisteredItems ?? 0,
          blingRegisteredSKUs: catalogCache.totalRegisteredItems ?? 0,
          uniqueModels: catalogCache.uniqueModels ?? catalogCache.count,
          totalUnitsInStock: catalogCache.totalUnitsInStock ?? 0,
          syncedAt: new Date(nowKeep).toISOString(),
        };
      }

      const firestoreFallback = await loadCatalogFromFirestoreFallback();
      if (firestoreFallback.length > 0) {
        finalProducts = firestoreFallback;
        blingCount = firestoreFallback.length;
        blingRawCount = Math.max(blingRawCount, firestoreFallback.length);
        console.log(`[Catalog Fallback] Carregados ${firestoreFallback.length} produtos do Firestore enquanto Bling está indisponível/limitado.`);
      }
    }

    console.log(`[Catalog Engine] Processed inventory: ${finalProducts.length} in-stock visible models (${allConsolidatedProducts.length - inStockProducts.length} out-of-stock auto-hidden, ${inStockProducts.length - visibleProducts.length} hidden per store rules).`);

    const hiddenCount = Math.max(0, allConsolidatedProducts.length - finalProducts.length);
    const totalRegisteredItems = blingRawCount;
    const uniqueModels = finalProducts.length;
    const totalUnitsInStock = finalProducts.reduce((sum, p) => sum + (p.stockCount || 0), 0);
    const nowTs = Date.now();

    // Save to cache atomically for instant storefront responses & automatic background sync
    catalogCache = {
      products: finalProducts,
      count: finalProducts.length,
      blingConnected,
      blingCount,
      blingRawCount,
      blingError,
      hiddenCount,
      totalRegisteredItems,
      uniqueModels,
      totalUnitsInStock,
      timestamp: nowTs
    };

    return {
      success: true,
      count: finalProducts.length,
      products: finalProducts,
      blingConnected,
      blingCount,
      blingRawCount,
      blingError,
      hiddenCount,
      totalRegisteredItems,
      blingRegisteredSKUs: totalRegisteredItems,
      uniqueModels,
      totalUnitsInStock,
      syncedAt: new Date(nowTs).toISOString()
    };
  })().finally(() => {
    activeCatalogBuildPromise = null;
  });

  return activeCatalogBuildPromise;
}

// Health check endpoint
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ ok: true, status: 'healthy', timestamp: new Date().toISOString() });
});

// Unified Storefront Catalog API (Bling ERP v3 up to 2000+ items + Automatic Stock & High-Res Images)
app.get('/api/catalog/products', async (req: Request, res: Response) => {
  try {
    const forceRefresh = req.query.refresh === 'true';
    const isCacheFresh = catalogCache && (Date.now() - catalogCache.timestamp < CATALOG_CACHE_TTL_MS);

    if (!forceRefresh && catalogCache) {
      if (!isCacheFresh) {
        // Stale-while-revalidate: serve immediately and pull latest 2000+ Bling items silently in background
        buildAndCacheCatalog({ forceImageSync: false }).catch(() => {});
      }
      return res.json({
        success: true,
        count: catalogCache.count,
        products: catalogCache.products,
        blingConnected: catalogCache.blingConnected,
        blingCount: catalogCache.blingCount,
        blingRawCount: catalogCache.blingRawCount,
        blingError: catalogCache.blingError,
        hiddenCount: catalogCache.hiddenCount ?? 0,
        totalRegisteredItems: catalogCache.totalRegisteredItems ?? catalogCache.blingRawCount ?? 0,
        blingRegisteredSKUs: catalogCache.totalRegisteredItems ?? catalogCache.blingRawCount ?? 0,
        uniqueModels: catalogCache.uniqueModels ?? catalogCache.count,
        totalUnitsInStock: catalogCache.totalUnitsInStock ?? 0,
        cached: true,
        syncedAt: new Date(catalogCache.timestamp).toISOString()
      });
    }

    const payload = await buildAndCacheCatalog({ forceImageSync: req.query.refresh === 'true' });
    return res.json(payload);
  } catch (error: any) {
    console.error('Error fetching products:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Erro ao consultar produtos'
    });
  }
});

// Real-time Webhook for Bling ERP (estoque, produtos, imagens, exclusões/inativações)
app.post(['/api/webhooks/bling', '/api/bling/webhook'], async (req: Request, res: Response) => {
  console.log('[Webhook] Bling ERP event received:', JSON.stringify(req.body));

  try {
    const payload = req.body || {};
    const eventName = String(payload.event || payload.evento || '').toLowerCase();
    const itemData = payload.data || payload.produto || payload;
    const itemId = itemData?.id ? String(itemData.id).trim() : '';
    const parentId = itemData?.idProdutoPai || itemData?.variacao?.produtoPai?.id;
    const targetDocId = parentId && Number(parentId) > 0 ? String(parentId) : itemId;
    const isDeleteOrInactiveEvent =
      eventName.includes('delete') ||
      eventName.includes('exclu') ||
      eventName.includes('remov') ||
      itemData?.situacao === 'I' ||
      itemData?.situacao === 'E';

    if (isDeleteOrInactiveEvent && itemId) {
      removeProductFromImageStore({
        id: itemId,
        sku: itemData.codigo || itemData.sku,
        name: itemData.nome,
      });
      if (hasFirebaseAdminEnv() && targetDocId) {
        const db = getAdminFirestore();
        if (parentId && Number(parentId) > 0) {
          await db
            .collection('products')
            .doc(String(parentId))
            .set(
              {
                [`variacoes.${itemId}.estoque`]: 0,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            )
            .catch(() => {});
        } else {
          await db
            .collection('products')
            .doc(targetDocId)
            .set(
              {
                ativo: false,
                deletedInBling: true,
                deletedInBlingAt: new Date().toISOString(),
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            )
            .catch(() => {});
        }
      }
      invalidateBlingCachedResponse('/produtos');
      invalidateBlingCachedResponse('/estoques');
      clearBlingProductsRouteCache();
    } else {
      // Extract images if provided in payload
      let finalImgs = extractImagesFromBlingItem(itemData);
      let resolvedSku = itemData.codigo || itemData.sku;
      let resolvedName = itemData.nome;

      if (itemId) {
        try {
          const fullProd = await fetchFromBling(`/produtos/${itemId}`, { bypassCache: true });
          const fullData = fullProd?.data || fullProd;
          if (fullData?.situacao === 'I' || fullData?.situacao === 'E') {
            removeProductFromImageStore({
              id: itemId,
              sku: fullData.codigo || resolvedSku,
              name: fullData.nome || resolvedName,
            });
            if (hasFirebaseAdminEnv() && targetDocId) {
              await getAdminFirestore()
                .collection('products')
                .doc(targetDocId)
                .set(
                  {
                    ativo: false,
                    deletedInBling: true,
                    deletedInBlingAt: new Date().toISOString(),
                    updatedAt: FieldValue.serverTimestamp(),
                  },
                  { merge: true }
                )
                .catch(() => {});
            }
          } else if (fullData) {
            const freshImgs = extractImagesFromBlingItem(fullData);
            if (freshImgs.length > 0) {
              finalImgs = freshImgs;
            }
            resolvedSku = fullData.codigo || resolvedSku;
            resolvedName = fullData.nome || resolvedName;
          }
        } catch (fetchErr: any) {
          const msg = String(fetchErr?.message || '');
          if (msg.includes('[404]')) {
            removeProductFromImageStore({ id: itemId, sku: resolvedSku, name: resolvedName });
            if (hasFirebaseAdminEnv() && targetDocId) {
              await getAdminFirestore()
                .collection('products')
                .doc(targetDocId)
                .set(
                  {
                    ativo: false,
                    deletedInBling: true,
                    deletedInBlingAt: new Date().toISOString(),
                    updatedAt: FieldValue.serverTimestamp(),
                  },
                  { merge: true }
                )
                .catch(() => {});
            }
          } else {
            console.warn('[Webhook Bling] Notice: detailed product fetch skipped:', msg);
          }
        }
      }

      if (finalImgs.length > 0) {
        recordProductImage(
          {
            sku: resolvedSku,
            name: resolvedName,
            id: itemId || undefined,
            parentId: parentId || undefined,
          },
          finalImgs,
          { replaceRemoteBling: true }
        );
        if (hasFirebaseAdminEnv() && targetDocId) {
          await getAdminFirestore()
            .collection('products')
            .doc(targetDocId)
            .set(
              {
                imagemURL: finalImgs[0],
                imagens: finalImgs,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            )
            .catch(() => {});
        }
        console.log(`[Webhook Bling] Updated ${finalImgs.length} images (replace mode) for:`, resolvedName || resolvedSku || itemId);
      }

      invalidateBlingCachedResponse('/produtos');
      invalidateBlingCachedResponse('/estoques');
      clearBlingProductsRouteCache();
    }
  } catch (err: any) {
    console.error('[Webhook Bling] Processing error:', err);
  }

  invalidateCatalogCache();
  res.status(200).json({ received: true, message: 'Bling webhook processed. Catalog and images updated.' });
});

// Direct Catalog Revalidation / Sync Trigger
app.all('/api/catalog/refresh', async (req: Request, res: Response) => {
  try {
    if (req.query.clearImages !== 'false' && req.body?.clearImages !== false) {
      clearImageCache(true);
    }
    invalidateBlingCachedResponse('/produtos');
    invalidateBlingCachedResponse('/estoques');
    clearBlingProductsRouteCache();
    invalidateCatalogCache();

    const triggerFirestoreSync = () => {
      if (hasFirebaseAdminEnv() && !isBlingDailyQuotaExceeded() && !isAnyHeavyBlingLockActive()) {
        syncAllBlingProdutosToFirestore({ startPage: 1, forceRefresh: true }).catch(() => {});
      }
    };

    if (req.query.async === 'true') {
      buildAndCacheCatalog({ forceImageSync: true })
        .then(() => triggerFirestoreSync())
        .catch(() => {});
      return res.json({ success: true, message: 'Cache limpo e reconstrução do catálogo iniciada em segundo plano.' });
    }

    const rebuilt = await buildAndCacheCatalog({ forceImageSync: true });
    triggerFirestoreSync();
    return res.json({
      success: true,
      count: rebuilt.count,
      message: 'Cache do catálogo limpo e sincronizado com o Bling com sucesso!',
    });
  } catch (err: any) {
    return res.json({
      success: true,
      message: 'Cache do catálogo limpo (reconstrução em andamento).',
      warning: err?.message,
    });
  }
});

// Clear cached images & catalog cache so full high-resolution Bling images are reloaded
app.all(['/api/bling/clear-cache', '/api/bling/clear-image-cache'], (_req: Request, res: Response) => {
  clearImageCache(true);
  invalidateBlingCachedResponse('/produtos');
  invalidateBlingCachedResponse('/estoques');
  clearBlingProductsRouteCache();
  invalidateCatalogCache();
  res.json({ success: true, message: 'Cache de imagens, respostas Bling e catálogo limpos com sucesso!' });
});

// Full Bling ERP Image Synchronizer (Interceptado por blingAuthInterceptorMiddleware)
app.all(['/api/bling/sync-images', '/api/bling/sync-media'], blingAuthInterceptorMiddleware, async (req: Request, res: Response) => {
  try {
    const clearCache = req.query.clearCache === 'true' || req.body?.clearCache === true;
    const result = await syncImagesFromBling({
      clearCache,
      onBatchSaved: () => reapplyImagesToCachedCatalog()
    });
    reapplyImagesToCachedCatalog();
    if (hasFirebaseAdminEnv()) {
      syncImageStoreToFirestore(getImageStoreSnapshot()).catch(() => {});
    }
    res.json(result);
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: error.message || 'Falha ao sincronizar imagens do Bling'
    });
  }
});

// Update or set image for any product directly (by SKU, Name, or ID)
app.post('/api/products/update-image', (req: Request, res: Response) => {
  try {
    const { sku, name, id, imageUrl, images } = req.body;
    const urls: string[] = [];
    if (imageUrl && typeof imageUrl === 'string') urls.push(imageUrl.trim());
    if (Array.isArray(images)) {
      images.forEach(img => {
        if (typeof img === 'string' && (img.trim().startsWith('http') || img.trim().startsWith('/'))) urls.push(img.trim());
      });
    }

    if (urls.length === 0) {
      return res.status(400).json({ success: false, error: 'Forneça pelo menos uma URL de imagem válida (começando com http/https ou /assets)' });
    }

    recordProductImage({ sku, name, id }, urls);
    invalidateCatalogCache();

    res.json({
      success: true,
      message: 'Imagem atualizada com sucesso no catálogo!',
      identifier: { sku, name, id },
      images: urls
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Local disk image uploads disabled (100% live Bling ERP images)
app.post('/api/products/upload-image', (_req: Request, res: Response) => {
  return res.status(410).json({
    success: false,
    error: 'Upload local em disco desativado. As imagens dos produtos são carregadas diretamente do Bling ERP.',
  });
});

// Live Bling Catalog Metadata Endpoint
app.get('/api/bling/catalog-meta', (_req: Request, res: Response) => {
  const cachedProducts = catalogCache?.products || [];
  res.json({
    success: true,
    meta: {
      source: 'bling-erp-live',
      count: catalogCache?.count || cachedProducts.length,
      blingRawCount: catalogCache?.blingRawCount || 0,
      uniqueModels: catalogCache?.uniqueModels || cachedProducts.length,
      totalUnitsInStock: catalogCache?.totalUnitsInStock || 0,
      syncedAt: catalogCache?.timestamp ? new Date(catalogCache.timestamp).toISOString() : null,
    },
    sampleProducts: cachedProducts.slice(0, 10).map((p: any) => ({
      name: p.name,
      stockCount: p.stockCount,
      price: p.price,
      sizes: p.sizes,
      sku: p.integration?.sku,
      blingId: p.blingId,
    }))
  });
});


// Track Order with Store Database + Bling ERP & Melhor Envio
app.get('/api/orders/track', async (req: Request, res: Response) => {
  try {
    const q = (req.query.q as string || '').trim();
    if (!q) {
      return res.status(400).json({ success: false, error: 'Informe o número do pedido, CPF ou seu e-mail para rastreamento.' });
    }

    const orders = await trackStoreOrders(q);
    return res.json({
      success: true,
      orders
    });
  } catch (error: any) {
    console.error('Error tracking order:', error);
    return res.status(500).json({
      success: false,
      orders: [],
      error: error.message || 'Erro ao consultar pedidos'
    });
  }
});

// Authenticated Customer Account Orders (verified via Firebase ID token)
app.get('/api/orders/my-orders', async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    const authHeader = String(req.headers.authorization || '');
    const idToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    if (!idToken || !hasFirebaseAdminEnv()) {
      return res.status(401).json({ success: false, orders: [], error: 'Faça login para visualizar seus pedidos.' });
    }

    const decoded = await getAdminAuth().verifyIdToken(idToken);
    const uid = decoded.uid;
    let email = decoded.email || '';
    let phone = decoded.phone_number || '';

    try {
      const userSnap = await getAdminFirestore().collection('users').doc(uid).get();
      if (userSnap.exists) {
        const userData = userSnap.data() || {};
        if (userData.email) email = String(userData.email);
        if (userData.phone) phone = String(userData.phone);
      }
    } catch {
      // use decoded token claims
    }

    const orders = await getCustomerOrders({ uid, email, phone });
    return res.json({
      success: true,
      orders,
    });
  } catch (error: any) {
    console.warn('[Customer Orders] Auth/lookup notice:', error?.message || error);
    return res.status(401).json({
      success: false,
      orders: [],
      error: 'Sessão expirada ou inválida. Entre novamente na sua conta.',
    });
  }
});

// Request Return / Exchange (Melhor Envio Reverse Logistics Integration)
app.post('/api/orders/:id/return', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      orderNumber,
      customerEmail,
      customerName,
      customerPhone,
      reason,
      actionRequested,
      selectedItems,
      details
    } = req.body;

    const result = await requestStoreOrderReturn({
      orderId: id,
      orderNumber: orderNumber || `#${id}`,
      customerEmail: customerEmail || '',
      customerName,
      customerPhone,
      reason,
      actionRequested,
      selectedItems: Array.isArray(selectedItems) ? selectedItems : [],
      details: details || ''
    });

    return res.json(result);
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      error: error.message || 'Erro ao registrar solicitação de devolução'
    });
  }
});

// ==========================================
// MERCADO PAGO INTEGRATION ENDPOINTS
// ==========================================

// 1. Status / Config Check
app.get('/api/mercadopago/status', async (_req: Request, res: Response) => {
  try {
    const mpAccessToken = getMercadoPagoAccessToken();
    const mpPublicKey = getMercadoPagoPublicKey();
    const mpClientId = getMercadoPagoClientId();
    if (!mpAccessToken) {
      return res.status(500).json({
        connected: false,
        publicKey: mpPublicKey,
        error: 'MERCADO_PAGO_ACCESS_TOKEN não configurado nas variáveis de ambiente.'
      });
    }

    // Validate access token with Mercado Pago user endpoint
    const response = await fetch(`${MERCADO_PAGO_API_BASE}/users/me`, {
      headers: {
        'Authorization': `Bearer ${mpAccessToken}`,
      },
    });

    if (!response.ok) {
      const errorText = await response.text();
      return res.status(response.status).json({
        connected: false,
        publicKey: mpPublicKey,
        error: `Mercado Pago API validation failed: ${errorText}`
      });
    }

    const userData = await response.json();
    return res.json({
      connected: true,
      publicKey: mpPublicKey,
      clientId: mpClientId,
      siteId: userData.site_id || 'MLB',
      nickname: userData.nickname || 'Street Store',
      email: userData.email || OFFICIAL_STORE_EMAIL
    });
  } catch (error: any) {
    return res.status(500).json({
      connected: false,
      error: error.message || 'Falha ao verificar status do Mercado Pago'
    });
  }
});

// 2. Create Checkout Pro Preference (Cards up to 6x/12x, Boleto, MP Account)
app.post('/api/mercadopago/create-preference', async (req: Request, res: Response) => {
  try {
    const { items, payer, discountAmount = 0 } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: 'O carrinho está vazio' });
    }

    // Format items for Mercado Pago Preference API
    const mpItems = items.map((it: any) => ({
      id: String(it.id || it.product?.id || 'item-1'),
      title: it.name || it.title || it.product?.name || 'Peça Street Store',
      description: `Tamanho: ${it.selectedSize || 'Único'} | Cor: ${it.selectedColor || 'Padrão'}`,
      picture_url: it.image || it.product?.images?.[0] || 'https://www.streetstore.com.br/logo.png',
      category_id: 'fashion',
      quantity: Number(it.quantity) || 1,
      currency_id: 'BRL',
      unit_price: Math.max(0.01, parseFloat(Number(it.price || it.product?.price || 99.90).toFixed(2)))
    }));

    // If discount was applied, add negative or discounted balance
    if (discountAmount > 0) {
      mpItems.push({
        id: 'discount-coupon',
        title: 'Desconto Cupom Street Store',
        description: 'Cupom promocional aplicado',
        picture_url: '',
        category_id: 'discounts',
        quantity: 1,
        currency_id: 'BRL',
        unit_price: -Math.abs(parseFloat(Number(discountAmount).toFixed(2)))
      });
    }

    // Determine valid public URL for redirects
    const appUrl = process.env.APP_URL || '';
    const rawOrigin = req.headers.origin || (req.headers.host ? `https://${req.headers.host}` : '');
    const validBaseUrl = (rawOrigin.startsWith('https://') && !rawOrigin.includes('localhost'))
      ? rawOrigin
      : (appUrl.startsWith('https://') ? appUrl : 'https://www.streetstore.com.br');

    const preferencePayload: Record<string, any> = {
      items: mpItems,
      payer: {
        name: payer?.name || 'Cliente Street Store',
        email: (payer?.email && payer.email.includes('@')) ? payer.email : 'streetstore364@gmail.com',
        phone: {
          area_code: '31',
          number: payer?.phone ? String(payer.phone).replace(/\D/g, '') : '984806556'
        }
      },
      back_urls: {
        success: `${validBaseUrl}/?payment_status=approved`,
        failure: `${validBaseUrl}/?payment_status=failure`,
        pending: `${validBaseUrl}/?payment_status=pending`
      },
      auto_return: 'approved',
      statement_descriptor: 'STREET STORE',
      external_reference: `ST-${Date.now()}`,
      payment_methods: {
        installments: 6,
        default_installments: 1
      }
    };

    preferencePayload.notification_url = resolveMercadoPagoNotificationUrl(req);

    const mpAccessToken = getMercadoPagoAccessToken();
    if (!mpAccessToken) {
      return res.status(500).json({
        success: false,
        error: 'MERCADO_PAGO_ACCESS_TOKEN não configurado nas variáveis de ambiente.'
      });
    }

    const mpRes = await fetch(`${MERCADO_PAGO_API_BASE}/checkout/preferences`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${mpAccessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(preferencePayload)
    });

    const data = await mpRes.json();

    if (!mpRes.ok) {
      console.error('Mercado Pago create-preference failed:', data);
      return res.status(mpRes.status).json({
        success: false,
        error: data.message || 'Erro ao criar preferência de checkout no Mercado Pago',
        details: data
      });
    }

    return res.json({
      success: true,
      preferenceId: data.id,
      initPoint: data.init_point,
      sandboxInitPoint: data.sandbox_init_point
    });
  } catch (error: any) {
    console.error('Error creating Mercado Pago preference:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Erro interno ao processar preferência de pagamento'
    });
  }
});

// In-memory + Firestore tracker for Pix & pending checkout transactions
const PIX_EXPIRATION_MS = 15 * 60 * 1000;

interface LocalPayment {
  id: string;
  mpPaymentId?: string;
  pixTxId?: string;
  externalReference?: string;
  mpFallbackReason?: string;
  userId?: string;
  amount: number;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled';
  statusDetail: string;
  createdAt: number;
  expiresAt?: string;
  expiresAtMs?: number;
  expiredAt?: string;
  qrCode?: string;
  pixCopyPaste?: string;
  qrCodeBase64?: string;
  pixKey?: string;
  dateApproved?: string;
  movedToOrders?: boolean;
  payer?: any;
  items?: any[];
  shippingAddress?: any;
  shippingServiceId?: number;
  shippingCarrier?: string;
  paymentMethod?: string;
  paymentType?: string;
  paymentMethodId?: string;
  paymentStatusDetail?: string;
  installments?: number;
  orderId?: number;
  orderNumber?: string;
  blingOrderId?: number;
  blingSyncStatus?: string;
  raffleTicketCode?: string;
}

function normalizeRaffleText(value: unknown): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function isKeychainItem(item: any): boolean {
  if (!item || typeof item !== 'object') return false;
  const haystacks = [
    item.name,
    item.sku,
    item.category,
    item.subcategory,
    item.description,
    item.title,
  ];
  return haystacks.some((val) => normalizeRaffleText(val).includes('chaveiro'));
}

function isOrderEligibleForPs5Raffle(items?: any[]): boolean {
  if (!Array.isArray(items) || items.length === 0) return true;
  return items.some((it) => !isKeychainItem(it));
}

function formatCardBrandLabel(methodId?: string): string {
  const raw = String(methodId || '').toLowerCase().trim();
  const brandMap: Record<string, string> = {
    visa: 'Visa',
    debvisa: 'Visa Débito',
    master: 'Mastercard',
    mastercard: 'Mastercard',
    debmaster: 'Mastercard Débito',
    elo: 'Elo',
    debelo: 'Elo Débito',
    amex: 'American Express',
    hipercard: 'Hipercard',
    cabal: 'Cabal',
    debcabal: 'Cabal Débito',
    pix: 'Pix',
  };
  if (brandMap[raw]) return brandMap[raw];
  if (!raw) return 'Cartão';
  return raw.toUpperCase();
}

function formatMpPaymentMethodLabel(mpData: any, fallbackInstallments?: number): string {
  const typeId = String(mpData?.payment_type_id || '').toLowerCase().trim();
  const methodId = String(mpData?.payment_method_id || '').toLowerCase().trim();
  const installments = Math.max(1, Number(mpData?.installments || fallbackInstallments || 1));

  if (methodId === 'pix' || typeId === 'bank_transfer') {
    return 'Pix Instantâneo Mercado Pago';
  }

  const brand = formatCardBrandLabel(methodId);
  if (typeId === 'debit_card' || methodId.startsWith('deb')) {
    return `Cartão de Débito (${brand.replace(/\s*D[ée]bito/i, '').trim() || methodId || 'Online'})`;
  }
  if (typeId === 'prepaid_card') {
    return `Cartão Pré-pago (${brand})`;
  }
  if (typeId === 'credit_card' || (methodId && methodId !== 'bolbradesco' && methodId !== 'pec')) {
    return `Cartão de Crédito ${installments}x (${brand})`;
  }
  return `Mercado Pago (${methodId || typeId || 'Online'})`;
}

function isLocalPixPayment(p?: LocalPayment | null): boolean {
  if (!p) return false;
  const typeLower = String(p.paymentType || '').toLowerCase();
  if (typeLower.includes('card')) return false;
  const methodLower = String(p.paymentMethod || '').toLowerCase();
  if (
    methodLower.includes('cartão') ||
    methodLower.includes('cartao') ||
    methodLower.includes('crédito') ||
    methodLower.includes('credito') ||
    methodLower.includes('débito') ||
    methodLower.includes('debito')
  ) {
    return false;
  }
  if (String(p.id || '').startsWith('card_st_') || String(p.externalReference || '').startsWith('card_st_')) {
    return false;
  }
  return true;
}

function formatMpDateOfExpiration(ms: number): string {
  const brtDate = new Date(ms - 3 * 60 * 60 * 1000);
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${brtDate.getUTCFullYear()}-${pad(brtDate.getUTCMonth() + 1)}-${pad(brtDate.getUTCDate())}T${pad(brtDate.getUTCHours())}:${pad(brtDate.getUTCMinutes())}:${pad(brtDate.getUTCSeconds())}.${pad(brtDate.getUTCMilliseconds(), 3)}-03:00`;
}

function resolveLocalPaymentExpiresAtMs(p: LocalPayment): number {
  if (typeof p.expiresAtMs === 'number' && Number.isFinite(p.expiresAtMs) && p.expiresAtMs > 0) {
    return p.expiresAtMs;
  }
  if (p.expiresAt) {
    const parsed = Date.parse(p.expiresAt);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return Number(p.createdAt || 0) + PIX_EXPIRATION_MS;
}

function isLocalPaymentExpired(p: LocalPayment, nowMs: number = Date.now()): boolean {
  if (p.status === 'approved') return false;
  if (p.status === 'expired' || p.status === 'cancelled' || p.status === 'rejected') return true;
  const expMs = resolveLocalPaymentExpiresAtMs(p);
  return !expMs || expMs <= nowMs;
}

const localPaymentsMap = new Map<string, LocalPayment>();
const inFlightFinalizations = new Map<string, Promise<{
  orderId?: number;
  orderNumber?: string;
  blingOrderId?: number;
  blingSyncStatus?: string;
  raffleTicketCode?: string;
}>>();

let cachedMpCollectorEmail: { email: string; fetchedAt: number } | null = null;

async function getMpCollectorEmail(): Promise<string> {
  const mpAccessToken = getMercadoPagoAccessToken();
  if (!mpAccessToken) return OFFICIAL_STORE_EMAIL;
  const now = Date.now();
  if (cachedMpCollectorEmail && now - cachedMpCollectorEmail.fetchedAt < 30 * 60 * 1000) {
    return cachedMpCollectorEmail.email;
  }
  try {
    const res = await fetch(`${MERCADO_PAGO_API_BASE}/users/me`, {
      headers: { Authorization: `Bearer ${mpAccessToken}` },
    });
    if (res.ok) {
      const data = await res.json();
      const email = String(data?.email || '').trim().toLowerCase();
      cachedMpCollectorEmail = { email, fetchedAt: now };
      return email;
    }
  } catch {
    // ignore
  }
  return OFFICIAL_STORE_EMAIL;
}

function sanitizePaymentDocId(id: string | number): string {
  return String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
}

async function savePendingPaymentContext(id: string | number, data: LocalPayment): Promise<void> {
  const key = String(id);
  localPaymentsMap.set(key, data);

  if (hasFirebaseAdminEnv()) {
    try {
      const db = getAdminFirestore();
      const cleanData = JSON.parse(JSON.stringify(data));
      await db.collection('pending_payments').doc(sanitizePaymentDocId(key)).set(cleanData, { merge: true });
    } catch (err) {
      console.warn(`[Pending Payment] Erro ao salvar contexto ${key} no Firestore:`, err);
    }
  }
}

async function loadPendingPaymentContext(id: string | number): Promise<LocalPayment | null> {
  const key = String(id);
  const local = localPaymentsMap.get(key);
  if (local) return local;

  if (hasFirebaseAdminEnv()) {
    try {
      const db = getAdminFirestore();
      const snap = await db.collection('pending_payments').doc(sanitizePaymentDocId(key)).get();
      if (snap.exists) {
        const data = snap.data() as LocalPayment;
        localPaymentsMap.set(key, data);
        return data;
      }
    } catch (err) {
      console.warn(`[Pending Payment] Erro ao carregar contexto ${key} do Firestore:`, err);
    }
  }

  return null;
}

async function findPendingPaymentForMpPayment(mpData: any): Promise<{ key: string; payment: LocalPayment } | null> {
  const mpId = String(mpData?.id || '').trim();
  const extRef = String(mpData?.external_reference || '').trim();

  for (const candidateKey of [mpId, extRef]) {
    if (!candidateKey) continue;
    const direct = await loadPendingPaymentContext(candidateKey);
    if (direct) {
      return { key: candidateKey, payment: direct };
    }
  }

  if (hasFirebaseAdminEnv()) {
    try {
      const db = getAdminFirestore();
      if (mpId) {
        const byMpId = await db.collection('pending_payments').where('mpPaymentId', '==', mpId).limit(1).get();
        if (!byMpId.empty) {
          const doc = byMpId.docs[0];
          const data = doc.data() as LocalPayment;
          return { key: data.id || doc.id, payment: data };
        }
      }
      if (extRef) {
        const byExt = await db.collection('pending_payments').where('externalReference', '==', extRef).limit(1).get();
        if (!byExt.empty) {
          const doc = byExt.docs[0];
          const data = doc.data() as LocalPayment;
          return { key: data.id || doc.id, payment: data };
        }
      }

      const amount = Number(mpData?.transaction_amount || 0);
      const mpCreatedMs = mpData?.date_created ? new Date(mpData.date_created).getTime() : Date.now();
      const mpCpf = String(mpData?.payer?.identification?.number || '').replace(/\D/g, '');
      const recentSnap = await db.collection('pending_payments').orderBy('createdAt', 'desc').limit(50).get();
      for (const doc of recentSnap.docs) {
        const p = doc.data() as LocalPayment;
        if (p.status === 'approved' || p.movedToOrders) continue;
        const pCpf = String(p.payer?.cpf || '').replace(/\D/g, '');
        const amountMatches = amount > 0 && Math.abs(Number(p.amount || 0) - amount) < 0.05;
        const timeDeltaMs = Math.abs(mpCreatedMs - Number(p.createdAt || 0));
        const within24h = timeDeltaMs <= 24 * 60 * 60 * 1000;
        const cpfMatches = Boolean(mpCpf && pCpf && mpCpf === pCpf);
        if (amountMatches && within24h && (cpfMatches || !mpCpf)) {
          return { key: p.id || doc.id, payment: p };
        }
      }
    } catch (err) {
      console.warn('[Pending Payment] Erro ao correlacionar webhook MP:', err);
    }
  }

  return null;
}

async function finalizeApprovedPayment(params: {
  canonicalPaymentId: string | number;
  contextKeys?: Array<string | number>;
  pendingPaymentId?: string;
  userId?: string;
  endToEndId?: string;
  source?: string;
  amount: number;
  paymentMethod: string;
  paymentType?: string;
  paymentMethodId?: string;
  paymentStatusDetail?: string;
  installments?: number;
  dateApproved?: string;
  payer?: any;
  items?: any[];
  shippingAddress?: any;
  shippingServiceId?: number;
  shippingCarrier?: string;
  skipBling?: boolean;
}): Promise<{
  orderId?: number;
  orderNumber?: string;
  blingOrderId?: number;
  blingSyncStatus?: string;
  raffleTicketCode?: string;
}> {
  const canonicalId = String(params.canonicalPaymentId);
  const existingPromise = inFlightFinalizations.get(canonicalId);
  if (existingPromise) {
    return existingPromise;
  }

  const run = (async () => {
    let orderId: number | undefined;
    let orderNumber: string | undefined;
    let blingOrderId: number | undefined;
    let blingSyncStatus: string | undefined;
    let raffleTicketCode: string | undefined;

    const payerEmail =
      params.payer?.email && String(params.payer.email).includes('@')
        ? String(params.payer.email)
        : 'streetstore364@gmail.com';
    const payerName =
      params.payer?.name && String(params.payer.name).trim()
        ? String(params.payer.name).trim()
        : [params.payer?.first_name, params.payer?.last_name].filter(Boolean).join(' ').trim() || 'Cliente Street Store';
    const payerCpf = params.payer?.cpf || params.payer?.identification?.number;
    const payerPhone = params.payer?.phone;
    const resolvedUid = params.userId || params.payer?.uid;

    try {
      const orderRes = await createStoreOrder({
        customer: {
          ...(resolvedUid ? { uid: String(resolvedUid) } : {}),
          name: payerName,
          email: payerEmail,
          phone: payerPhone,
          cpf: payerCpf,
        },
        userId: resolvedUid ? String(resolvedUid) : undefined,
        pendingPaymentId: params.pendingPaymentId,
        endToEndId: params.endToEndId,
        source: params.source,
        paidAt: params.dateApproved,
        skipBling: params.skipBling,
        items: params.items || [],
        shippingAddress: params.shippingAddress,
        shippingServiceId: params.shippingServiceId,
        shippingCarrier: params.shippingCarrier,
        paymentMethod: params.paymentMethod,
        paymentType: params.paymentType,
        paymentMethodId: params.paymentMethodId,
        paymentStatusDetail: params.paymentStatusDetail,
        installments: params.installments,
        paymentId: canonicalId,
        total: Number(params.amount || 0),
      });

      if (orderRes.success) {
        orderId = orderRes.id;
        orderNumber = orderRes.number;
        blingOrderId = orderRes.blingOrderId;
        blingSyncStatus = orderRes.blingSyncStatus;
        if (!orderRes.alreadyExisted) {
          invalidateCatalogCache();
        }
      }
    } catch (orderErr) {
      console.error(`[Payment Finalize] Erro ao criar pedido para pagamento ${canonicalId}:`, orderErr);
    }

    try {
      raffleTicketCode =
        (await processPs5RaffleEntry({
          customerName: payerName,
          customerEmail: payerEmail,
          customerPhone: payerPhone,
          customerCpf: payerCpf ? String(payerCpf) : undefined,
          orderNumber,
          paymentId: canonicalId,
          endToEndId: params.endToEndId,
          orderTotal: Number(params.amount || 0),
          items: params.items || [],
          shippingAddress: params.shippingAddress,
        })) || undefined;
    } catch (raffleErr) {
      console.warn(`[Payment Finalize] Erro ao gerar bilhete PS5 para pagamento ${canonicalId}:`, raffleErr);
    }

    const keysToUpdate = Array.from(
      new Set([
        canonicalId,
        ...(params.pendingPaymentId ? [params.pendingPaymentId] : []),
        ...(params.contextKeys || []).map((k) => String(k)),
      ])
    );
    for (const key of keysToUpdate) {
      const prev = await loadPendingPaymentContext(key);
      await savePendingPaymentContext(key, {
        ...(prev || {
          id: key,
          amount: Number(params.amount || 0),
          createdAt: Date.now(),
        }),
        id: key,
        mpPaymentId: canonicalId,
        ...(resolvedUid ? { userId: String(resolvedUid) } : prev?.userId ? { userId: prev.userId } : {}),
        amount: Number(prev?.amount || params.amount || 0),
        status: 'approved',
        statusDetail: params.paymentStatusDetail || 'accredited',
        movedToOrders: Boolean(orderNumber),
        dateApproved: params.dateApproved || prev?.dateApproved || new Date().toISOString(),
        payer: prev?.payer || params.payer,
        items: prev?.items || params.items,
        shippingAddress: prev?.shippingAddress || params.shippingAddress,
        shippingServiceId: prev?.shippingServiceId ?? params.shippingServiceId,
        shippingCarrier: prev?.shippingCarrier || params.shippingCarrier,
        paymentMethod: params.paymentMethod,
        ...(params.paymentType || prev?.paymentType ? { paymentType: params.paymentType || prev?.paymentType } : {}),
        ...(params.paymentMethodId || prev?.paymentMethodId ? { paymentMethodId: params.paymentMethodId || prev?.paymentMethodId } : {}),
        ...(params.installments || prev?.installments ? { installments: params.installments || prev?.installments } : {}),
        orderId,
        orderNumber,
        blingOrderId,
        blingSyncStatus,
        raffleTicketCode,
      });
    }

    return { orderId, orderNumber, blingOrderId, blingSyncStatus, raffleTicketCode };
  })();

  inFlightFinalizations.set(canonicalId, run);
  try {
    return await run;
  } finally {
    inFlightFinalizations.delete(canonicalId);
  }
}

// EMV BR Code Helpers for BACEN Standard Pix QR Codes
function formatEMV(id: string, value: string): string {
  const len = String(value.length).padStart(2, '0');
  return `${id}${len}${value}`;
}

function calculateCRC16(payload: string): string {
  let crc = 0xFFFF;
  for (let i = 0; i < payload.length; i++) {
    crc ^= payload.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xFFFF;
      } else {
        crc = (crc << 1) & 0xFFFF;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function resolveStorePixKey(): string {
  const raw = (process.env.PIX_KEY || OFFICIAL_STORE_EMAIL).trim();
  if (!raw) return OFFICIAL_STORE_EMAIL;
  if (raw.includes('@') || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {
    return raw;
  }
  if (raw.startsWith('+')) {
    return `+${raw.replace(/\D/g, '')}`;
  }
  const digits = raw.replace(/\D/g, '');
  if (/[()\s-]/.test(raw) && (digits.length === 10 || digits.length === 11)) {
    return `+55${digits}`;
  }
  return raw;
}

function generatePixBRCode(params: {
  pixKey: string;
  merchantName: string;
  merchantCity: string;
  amount: number;
  txId?: string;
}): string {
  const { pixKey, merchantName, merchantCity, amount, txId = 'STREETSTORE' } = params;
  const formattedAmount = amount.toFixed(2);
  const f00 = formatEMV('00', '01');
  const f01 = formatEMV('01', '11');
  const gui = formatEMV('00', 'br.gov.bcb.pix');
  const key = formatEMV('01', pixKey);
  const f26 = formatEMV('26', `${gui}${key}`);
  const f52 = formatEMV('52', '0000');
  const f53 = formatEMV('53', '986');
  const f54 = formatEMV('54', formattedAmount);
  const f58 = formatEMV('58', 'BR');
  const cleanName = merchantName.normalize('NFD').replace(/[\u0300-\u036f]/g, '').slice(0, 25).toUpperCase();
  const f59 = formatEMV('59', cleanName);
  const cleanCity = merchantCity.normalize('NFD').replace(/[\u0300-\u036f]/g, '').slice(0, 15).toUpperCase();
  const f60 = formatEMV('60', cleanCity);
  const f05 = formatEMV('05', txId.slice(0, 25));
  const f62 = formatEMV('62', f05);
  const rawPayload = `${f00}${f01}${f26}${f52}${f53}${f54}${f58}${f59}${f60}${f62}6304`;
  const crc = calculateCRC16(rawPayload);
  return `${rawPayload}${crc}`;
}

// 3. Create Direct Pix Payment via Mercado Pago v1/payments with zero external redirects
app.post('/api/mercadopago/create-pix', async (req: Request, res: Response) => {
  try {
    const { amount, description, payer, items, shippingAddress, shippingServiceId, shippingCarrier, userId } = req.body;

    const numericAmount = parseFloat(Number(amount).toFixed(2));
    if (!numericAmount || numericAmount <= 0) {
      return res.status(400).json({ success: false, error: 'Valor inválido para pagamento Pix' });
    }

    const resolvedUserId = String(userId || payer?.uid || '').trim() || undefined;
    const email = (payer?.email && payer.email.includes('@'))
      ? String(payer.email).trim()
      : 'streetstore364@gmail.com';
    const fullName = (payer?.name && payer.name.trim()) || 'Cliente Street Store';
    const nameParts = fullName.trim().split(' ');
    const firstName = nameParts[0] || 'Cliente';
    const lastName = nameParts.slice(1).join(' ') || 'Street';

    // Mercado Pago blocks self-payments if payer.email equals the collector account email.
    // Keep the customer's real email in pending_payments/orders, and pass a neutral alias to MP API if identical.
    const collectorEmail = await getMpCollectorEmail();
    const mpPayerEmail =
      collectorEmail && email.toLowerCase() === collectorEmail
        ? `cliente+${Date.now()}@streetstore.com.br`
        : email;

    const notificationUrl = resolveMercadoPagoNotificationUrl(req);
    const createdAtMs = Date.now();
    const defaultExpiresAtMs = createdAtMs + PIX_EXPIRATION_MS;
    const defaultExpiresAtIso = new Date(defaultExpiresAtMs).toISOString();
    const localPaymentId = `pix_st_${createdAtMs}`;
    const externalReference = localPaymentId;

    const paymentPayload: Record<string, any> = {
      transaction_amount: numericAmount,
      description: description || 'Street Store - Pedido Streetwear Oficial',
      payment_method_id: 'pix',
      external_reference: externalReference,
      notification_url: notificationUrl,
      date_of_expiration: formatMpDateOfExpiration(defaultExpiresAtMs),
      payer: {
        email: mpPayerEmail,
        first_name: firstName,
        last_name: lastName,
        identification: payer?.cpf ? {
          type: 'CPF',
          number: String(payer.cpf).replace(/\D/g, '')
        } : undefined
      }
    };

    const idempotencyKey = `pix-${createdAtMs}-${Math.floor(Math.random() * 1000000)}`;

    let officialMpSuccess = false;
    let mpFallbackReason: string | undefined;
    let data: any = null;
    const mpAccessToken = getMercadoPagoAccessToken();

    if (!mpAccessToken) {
      mpFallbackReason = 'MERCADO_PAGO_ACCESS_TOKEN não configurado nas variáveis de ambiente.';
    } else {
      try {
        const mpRes = await fetch(`${MERCADO_PAGO_API_BASE}/v1/payments`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${mpAccessToken}`,
            'Content-Type': 'application/json',
            'X-Idempotency-Key': idempotencyKey
          },
          body: JSON.stringify(paymentPayload)
        });
        data = await mpRes.json();
        if (mpRes.ok && data?.point_of_interaction?.transaction_data?.qr_code) {
          officialMpSuccess = true;
        } else {
          mpFallbackReason = data?.message || data?.cause?.[0]?.description || `MP status ${mpRes.status}`;
          console.warn('Mercado Pago direct pix response:', data?.status, mpFallbackReason);
        }
      } catch (apiErr: any) {
        mpFallbackReason = apiErr?.message || String(apiErr);
        console.warn('Direct Mercado Pago API fetch failed:', mpFallbackReason);
      }
    }

    if (officialMpSuccess && data) {
      const txData = data.point_of_interaction?.transaction_data;
      const mpPaymentIdStr = String(data.id);
      const parsedExp = data.date_of_expiration ? Date.parse(data.date_of_expiration) : NaN;
      const expiresAtMs =
        Number.isFinite(parsedExp) && parsedExp > createdAtMs
          ? Math.min(parsedExp, defaultExpiresAtMs + 60_000)
          : defaultExpiresAtMs;
      const expiresAtIso = new Date(expiresAtMs).toISOString();
      const officialQrCode = String(txData?.qr_code || '');
      const officialQrCodeBase64 = String(txData?.qr_code_base64 || '');
      const storePixKey = resolveStorePixKey();

      await savePendingPaymentContext(mpPaymentIdStr, {
        id: mpPaymentIdStr,
        mpPaymentId: mpPaymentIdStr,
        externalReference,
        userId: resolvedUserId,
        amount: Number(data.transaction_amount || numericAmount),
        status: data.status === 'approved' ? 'approved' : 'pending',
        statusDetail: data.status_detail || 'waiting_payment',
        createdAt: createdAtMs,
        expiresAt: expiresAtIso,
        expiresAtMs,
        qrCode: officialQrCode,
        pixCopyPaste: officialQrCode,
        qrCodeBase64: officialQrCodeBase64,
        pixKey: storePixKey,
        payer: {
          ...(resolvedUserId ? { uid: resolvedUserId } : {}),
          name: fullName,
          email,
          cpf: payer?.cpf,
          phone: payer?.phone,
        },
        items,
        shippingAddress,
        shippingServiceId,
        shippingCarrier,
        paymentMethod: 'Pix Instantâneo Mercado Pago',
      });

      return res.json({
        success: true,
        paymentId: data.id,
        status: data.status,
        statusDetail: data.status_detail,
        amount: data.transaction_amount,
        qrCode: officialQrCode,
        pixCopyPaste: officialQrCode,
        qrCodeBase64: officialQrCodeBase64,
        ticketUrl: txData?.ticket_url || '',
        expiresAt: expiresAtIso,
        expiresAtMs,
        pixKey: storePixKey,
        isOfficialMp: true
      });
    }

    // Generate 100% native in-app BACEN EMV BR Code QR Code for Street Store:
    console.log('Generating 100% in-app transparent Pix QR Code...');
    const pixKey = resolveStorePixKey();
    const txId = `ST${createdAtMs.toString().slice(-8)}`;
    const emvString = generatePixBRCode({
      pixKey,
      merchantName: 'STREET STORE',
      merchantCity: 'BELO HORIZONTE',
      amount: numericAmount,
      txId
    });

    const qrDataUrl = await QRCode.toDataURL(emvString, {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 320,
      color: {
        dark: '#000000',
        light: '#ffffff'
      }
    });

    const qrCodeBase64 = qrDataUrl.replace(/^data:image\/png;base64,/, '');

    await savePendingPaymentContext(localPaymentId, {
      id: localPaymentId,
      pixTxId: txId,
      externalReference,
      mpFallbackReason,
      userId: resolvedUserId,
      amount: numericAmount,
      status: 'pending',
      statusDetail: 'waiting_payment',
      createdAt: createdAtMs,
      expiresAt: defaultExpiresAtIso,
      expiresAtMs: defaultExpiresAtMs,
      qrCode: emvString,
      pixCopyPaste: emvString,
      qrCodeBase64,
      pixKey,
      payer: {
        ...(resolvedUserId ? { uid: resolvedUserId } : {}),
        name: fullName,
        email,
        cpf: payer?.cpf,
        phone: payer?.phone,
      },
      items,
      shippingAddress,
      shippingServiceId,
      shippingCarrier,
      paymentMethod: 'Pix Instantâneo Mercado Pago',
    });

    return res.json({
      success: true,
      paymentId: localPaymentId,
      status: 'pending',
      statusDetail: 'waiting_payment',
      amount: numericAmount,
      qrCode: emvString,
      pixCopyPaste: emvString,
      qrCodeBase64,
      expiresAt: defaultExpiresAtIso,
      expiresAtMs: defaultExpiresAtMs,
      pixKey,
      isDirectPix: true
    });
  } catch (error: any) {
    console.error('Error generating Pix via Mercado Pago:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Erro interno ao gerar Pix Mercado Pago'
    });
  }
});

async function searchApprovedMpMatchForPending(p: LocalPayment, pendingId: string): Promise<any | null> {
  const mpAccessToken = getMercadoPagoAccessToken();
  if (!mpAccessToken) return null;
  try {
    const mpSearchRes = await fetch(`${MERCADO_PAGO_API_BASE}/v1/payments/search?sort=date_created&criteria=desc&limit=30`, {
      headers: {
        'Authorization': `Bearer ${mpAccessToken}`
      }
    });

    if (!mpSearchRes.ok) return null;
    const searchData = await mpSearchRes.json();
    const results = searchData.results || [];
    const pCpf = String(p.payer?.cpf || '').replace(/\D/g, '');

    return results.find((item: any) => {
      if (item.status !== 'approved') return false;
      const extRef = String(item.external_reference || '');
      if (extRef && (extRef === pendingId || extRef === p.externalReference || (p.pixTxId && extRef === p.pixTxId))) {
        return true;
      }
      const amountMatches = Math.abs(Number(item.transaction_amount || 0) - Number(p.amount || 0)) < 0.05;
      const createdTime = new Date(item.date_created).getTime();
      const isRecent = createdTime > (p.createdAt - 180000);
      if (!amountMatches || !isRecent) return false;
      const itemCpf = String(item.payer?.identification?.number || '').replace(/\D/g, '');
      if (itemCpf && pCpf && itemCpf !== pCpf) return false;
      return true;
    }) || null;
  } catch (err) {
    console.warn('Error querying Mercado Pago payment search:', err);
    return null;
  }
}

// 4. Confirm Pix Payment (Strict Real Verification with Mercado Pago - NEVER auto-approves)
app.post('/api/mercadopago/confirm-pix/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    console.log(`[Pix Verification] Checking status for payment ID: ${id}`);

    // If local BACEN Pix QR Code
    if (id.startsWith('pix_st_')) {
      const payment = await loadPendingPaymentContext(id);
      if (!payment) {
        return res.status(404).json({
          success: false,
          approved: false,
          status: 'not_found',
          message: 'Transação não encontrada'
        });
      }

      if (payment.status === 'approved') {
        const finalized = await finalizeApprovedPayment({
          canonicalPaymentId: payment.mpPaymentId || payment.id,
          pendingPaymentId: id,
          userId: payment.userId || payment.payer?.uid,
          contextKeys: [id],
          amount: payment.amount,
          paymentMethod: payment.paymentMethod || 'Pix Instantâneo Mercado Pago',
          dateApproved: payment.dateApproved,
          payer: payment.payer,
          items: payment.items,
          shippingAddress: payment.shippingAddress,
          shippingServiceId: payment.shippingServiceId,
          shippingCarrier: payment.shippingCarrier,
        });

        return res.json({
          success: true,
          approved: true,
          status: 'approved',
          statusDetail: 'accredited',
          orderNumber: finalized.orderNumber || payment.orderNumber,
          orderId: finalized.orderId || payment.orderId,
          raffleTicketCode: finalized.raffleTicketCode || payment.raffleTicketCode,
          message: 'Pagamento Pix aprovado com sucesso!'
        });
      }

      // Query Mercado Pago live payment search to verify if money actually arrived
      const matchedMpPayment = await searchApprovedMpMatchForPending(payment, id);

      if (matchedMpPayment) {
        const finalized = await finalizeApprovedPayment({
          canonicalPaymentId: matchedMpPayment.id,
          pendingPaymentId: id,
          userId: payment.userId || payment.payer?.uid,
          contextKeys: [id],
          amount: payment.amount,
          paymentMethod: 'Pix Instantâneo Mercado Pago',
          dateApproved: matchedMpPayment.date_approved || new Date().toISOString(),
          payer: payment.payer,
          items: payment.items,
          shippingAddress: payment.shippingAddress,
          shippingServiceId: payment.shippingServiceId,
          shippingCarrier: payment.shippingCarrier,
        });

        return res.json({
          success: true,
          approved: true,
          status: 'approved',
          statusDetail: 'accredited',
          orderNumber: finalized.orderNumber,
          orderId: finalized.orderId,
          raffleTicketCode: finalized.raffleTicketCode,
          message: 'Pagamento Pix identificado e aprovado pelo Mercado Pago!'
        });
      }

      // Money has NOT arrived yet - check 15-minute expiration before returning pending
      if (isLocalPaymentExpired(payment)) {
        const expMs = resolveLocalPaymentExpiresAtMs(payment);
        if (payment.status !== 'expired') {
          await savePendingPaymentContext(id, {
            ...payment,
            status: 'expired',
            statusDetail: 'expired_15m',
            expiredAt: new Date().toISOString(),
            ...(expMs > 0 ? { expiresAtMs: expMs, expiresAt: new Date(expMs).toISOString() } : {}),
          });
        }
        return res.json({
          success: false,
          approved: false,
          expired: true,
          status: 'expired',
          statusDetail: 'expired_15m',
          message: 'O prazo de 15 minutos deste Pix expirou. Gere um novo pagamento na sacola.'
        });
      }

      // Money has NOT arrived yet - return pending!
      return res.json({
        success: false,
        approved: false,
        status: 'pending',
        statusDetail: 'waiting_payment',
        message: 'Aguardando compensação do banco: O Mercado Pago ainda não identificou o pagamento do Pix. Assim que você transferir no app do seu banco, o status mudará automaticamente.'
      });
    }

    const mpAccessToken = getMercadoPagoAccessToken();
    if (!mpAccessToken) {
      return res.json({
        success: false,
        approved: false,
        status: 'pending',
        message: 'MERCADO_PAGO_ACCESS_TOKEN não configurado no ambiente do servidor.'
      });
    }

    // Official numeric Mercado Pago Payment ID
    const mpRes = await fetch(`${MERCADO_PAGO_API_BASE}/v1/payments/${id}`, {
      headers: {
        'Authorization': `Bearer ${mpAccessToken}`
      }
    });

    if (!mpRes.ok) {
      return res.json({
        success: false,
        approved: false,
        status: 'pending',
        message: 'Aguardando compensação do banco no Mercado Pago.'
      });
    }

    const data = await mpRes.json();
    if (data.status === 'approved') {
      const matchedCtx = await findPendingPaymentForMpPayment(data);
      const pendingCtx = matchedCtx?.payment || (await loadPendingPaymentContext(id));
      const contextKeys = matchedCtx?.key && matchedCtx.key !== id ? [id, matchedCtx.key] : [id];
      const finalized = await finalizeApprovedPayment({
        canonicalPaymentId: data.id,
        pendingPaymentId: matchedCtx?.key || pendingCtx?.id,
        userId: pendingCtx?.userId || pendingCtx?.payer?.uid,
        contextKeys,
        amount: Number(pendingCtx?.amount || data.transaction_amount || 0),
        paymentMethod: pendingCtx?.paymentMethod || 'Pix Instantâneo Mercado Pago',
        dateApproved: data.date_approved,
        payer: pendingCtx?.payer || data.payer,
        items: pendingCtx?.items || [],
        shippingAddress: pendingCtx?.shippingAddress,
        shippingServiceId: pendingCtx?.shippingServiceId,
        shippingCarrier: pendingCtx?.shippingCarrier,
      });

      return res.json({
        success: true,
        approved: true,
        id: data.id,
        status: 'approved',
        statusDetail: data.status_detail,
        dateApproved: data.date_approved,
        orderNumber: finalized.orderNumber,
        orderId: finalized.orderId,
        raffleTicketCode: finalized.raffleTicketCode,
        message: 'Pagamento Pix verificado e aprovado com sucesso!'
      });
    }

    const pendingCtx = await loadPendingPaymentContext(id);
    const mpStatusLower = String(data.status || '').toLowerCase();
    const isExpiredOrClosed =
      mpStatusLower === 'cancelled' ||
      mpStatusLower === 'rejected' ||
      mpStatusLower === 'expired' ||
      (pendingCtx ? isLocalPaymentExpired(pendingCtx) : false);

    if (isExpiredOrClosed) {
      if (pendingCtx && pendingCtx.status !== 'expired') {
        const expMs = resolveLocalPaymentExpiresAtMs(pendingCtx);
        await savePendingPaymentContext(id, {
          ...pendingCtx,
          status: 'expired',
          statusDetail: data.status_detail || 'expired_15m',
          expiredAt: new Date().toISOString(),
          ...(expMs > 0 ? { expiresAtMs: expMs, expiresAt: new Date(expMs).toISOString() } : {}),
        });
      }
      return res.json({
        success: false,
        approved: false,
        expired: true,
        id: data.id,
        status: 'expired',
        statusDetail: data.status_detail || 'expired_15m',
        message: 'O prazo de 15 minutos deste Pix expirou. Gere um novo pagamento na sacola.'
      });
    }

    return res.json({
      success: false,
      approved: false,
      id: data.id,
      status: data.status,
      statusDetail: data.status_detail,
      message: 'Pagamento ainda não confirmado pelo banco. Abra o app do seu banco, finalize a transferência Pix e aguarde alguns segundos.'
    });

  } catch (error: any) {
    console.error('Error confirming Pix payment:', error);
    return res.status(500).json({
      success: false,
      approved: false,
      error: error.message || 'Erro ao consultar Mercado Pago'
    });
  }
});

// 5. Check Payment Status (Strict verification)
app.get('/api/mercadopago/payment-status/:id', async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    const { id } = req.params;

    if (id.startsWith('pix_st_')) {
      const p = await loadPendingPaymentContext(id);
      if (!p) {
        return res.status(404).json({ success: false, approved: false, error: 'Pagamento não encontrado' });
      }

      if (p.status !== 'approved') {
        const match = await searchApprovedMpMatchForPending(p, id);
        if (match) {
          const finalized = await finalizeApprovedPayment({
            canonicalPaymentId: match.id,
            pendingPaymentId: id,
            userId: p.userId || p.payer?.uid,
            contextKeys: [id],
            amount: p.amount,
            paymentMethod: 'Pix Instantâneo Mercado Pago',
            dateApproved: match.date_approved || new Date().toISOString(),
            payer: p.payer,
            items: p.items,
            shippingAddress: p.shippingAddress,
            shippingServiceId: p.shippingServiceId,
            shippingCarrier: p.shippingCarrier,
          });

          return res.json({
            success: true,
            approved: true,
            id: p.id,
            status: 'approved',
            statusDetail: 'accredited',
            dateApproved: match.date_approved || new Date().toISOString(),
            orderNumber: finalized.orderNumber,
            orderId: finalized.orderId,
            raffleTicketCode: finalized.raffleTicketCode,
          });
        }

        if (isLocalPaymentExpired(p)) {
          const expMs = resolveLocalPaymentExpiresAtMs(p);
          if (p.status !== 'expired') {
            await savePendingPaymentContext(id, {
              ...p,
              status: 'expired',
              statusDetail: 'expired_15m',
              expiredAt: new Date().toISOString(),
              ...(expMs > 0 ? { expiresAtMs: expMs, expiresAt: new Date(expMs).toISOString() } : {}),
            });
          }
          return res.json({
            success: true,
            approved: false,
            expired: true,
            id: p.id,
            status: 'expired',
            statusDetail: 'expired_15m',
            dateApproved: p.dateApproved,
          });
        }
      }

      if (p.status === 'approved') {
        const finalized = await finalizeApprovedPayment({
          canonicalPaymentId: p.mpPaymentId || p.id,
          pendingPaymentId: id,
          userId: p.userId || p.payer?.uid,
          contextKeys: [id],
          amount: p.amount,
          paymentMethod: p.paymentMethod || 'Pix Instantâneo Mercado Pago',
          dateApproved: p.dateApproved,
          payer: p.payer,
          items: p.items,
          shippingAddress: p.shippingAddress,
          shippingServiceId: p.shippingServiceId,
          shippingCarrier: p.shippingCarrier,
        });

        return res.json({
          success: true,
          approved: true,
          id: p.id,
          status: 'approved',
          statusDetail: 'accredited',
          dateApproved: p.dateApproved,
          orderNumber: finalized.orderNumber || p.orderNumber,
          orderId: finalized.orderId || p.orderId,
          raffleTicketCode: finalized.raffleTicketCode || p.raffleTicketCode,
        });
      }

      return res.json({
        success: true,
        approved: false,
        id: p.id,
        status: p.status,
        statusDetail: p.statusDetail,
        dateApproved: p.dateApproved,
      });
    }

    const mpAccessToken = getMercadoPagoAccessToken();
    if (!mpAccessToken) {
      return res.status(500).json({
        success: false,
        approved: false,
        error: 'MERCADO_PAGO_ACCESS_TOKEN não configurado no servidor.'
      });
    }

    const mpRes = await fetch(`${MERCADO_PAGO_API_BASE}/v1/payments/${id}`, {
      headers: {
        'Authorization': `Bearer ${mpAccessToken}`,
      }
    });

    if (!mpRes.ok) {
      return res.status(mpRes.status).json({
        success: false,
        approved: false,
        error: 'Pagamento não encontrado no Mercado Pago'
      });
    }

    const data = await mpRes.json();
    let orderNumber: string | undefined;
    let orderId: number | undefined;
    let raffleTicketCode: string | undefined;

    if (data.status === 'approved') {
      const matchedCtx = await findPendingPaymentForMpPayment(data);
      const pendingCtx = matchedCtx?.payment || (await loadPendingPaymentContext(id));
      const contextKeys = matchedCtx?.key && matchedCtx.key !== id ? [id, matchedCtx.key] : [id];
      const resolvedMethod = pendingCtx?.paymentMethod || formatMpPaymentMethodLabel(data);
      const finalized = await finalizeApprovedPayment({
        canonicalPaymentId: data.id,
        pendingPaymentId: matchedCtx?.key || pendingCtx?.id,
        userId: pendingCtx?.userId || pendingCtx?.payer?.uid,
        contextKeys,
        amount: Number(pendingCtx?.amount || data.transaction_amount || 0),
        paymentMethod: resolvedMethod,
        paymentType: data.payment_type_id || pendingCtx?.paymentType,
        paymentMethodId: data.payment_method_id || pendingCtx?.paymentMethodId,
        paymentStatusDetail: data.status_detail,
        installments: data.installments || pendingCtx?.installments,
        dateApproved: data.date_approved,
        payer: pendingCtx?.payer || data.payer,
        items: pendingCtx?.items || [],
        shippingAddress: pendingCtx?.shippingAddress,
        shippingServiceId: pendingCtx?.shippingServiceId,
        shippingCarrier: pendingCtx?.shippingCarrier,
      });
      orderNumber = finalized.orderNumber;
      orderId = finalized.orderId;
      raffleTicketCode = finalized.raffleTicketCode;
    } else {
      const pendingCtx = await loadPendingPaymentContext(id);
      const mpStatusLower = String(data.status || '').toLowerCase();
      const isPix = String(data.payment_method_id || '').toLowerCase() === 'pix' || isLocalPixPayment(pendingCtx);
      const isExpiredOrClosed =
        mpStatusLower === 'cancelled' ||
        mpStatusLower === 'rejected' ||
        mpStatusLower === 'expired' ||
        (isPix && pendingCtx ? isLocalPaymentExpired(pendingCtx) : false);

      if (isExpiredOrClosed) {
        const nextStatus = mpStatusLower === 'rejected' || mpStatusLower === 'cancelled' ? mpStatusLower : 'expired';
        if (pendingCtx && pendingCtx.status !== nextStatus) {
          const expMs = resolveLocalPaymentExpiresAtMs(pendingCtx);
          await savePendingPaymentContext(id, {
            ...pendingCtx,
            status: nextStatus as LocalPayment['status'],
            statusDetail: data.status_detail || (isPix ? 'expired_15m' : nextStatus),
            ...(nextStatus === 'expired' ? { expiredAt: new Date().toISOString() } : {}),
            ...(isPix && expMs > 0 ? { expiresAtMs: expMs, expiresAt: new Date(expMs).toISOString() } : {}),
          });
        }
        return res.json({
          success: true,
          approved: false,
          expired: nextStatus === 'expired',
          id: data.id,
          status: nextStatus,
          statusDetail: data.status_detail || (isPix ? 'expired_15m' : nextStatus),
          dateApproved: data.date_approved,
        });
      }
    }

    return res.json({
      success: true,
      approved: data.status === 'approved',
      id: data.id,
      status: data.status,
      statusDetail: data.status_detail,
      dateApproved: data.date_approved,
      orderNumber,
      orderId,
      raffleTicketCode,
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      approved: false,
      error: error.message || 'Erro ao consultar status'
    });
  }
});

// 5. Checkout Transparente com Cartão de Crédito
app.post('/api/mercadopago/process-card', async (req: Request, res: Response) => {
  try {
    const { 
      token: clientToken, 
      cardData,
      transactionAmount, 
      description, 
      installments = 1, 
      paymentMethodId, 
      payer,
      userId,
      items,
      shippingAddress,
      shippingServiceId,
      shippingCarrier
    } = req.body;

    const resolvedUserId = String(userId || payer?.uid || '').trim() || undefined;
    let cardToken = clientToken;

    const mpAccessToken = getMercadoPagoAccessToken();
    const mpPublicKey = getMercadoPagoPublicKey();
    if (!mpAccessToken) {
      return res.status(500).json({
        success: false,
        error: 'MERCADO_PAGO_ACCESS_TOKEN não configurado nas variáveis de ambiente.'
      });
    }

    // Se o frontend enviou dados do cartão, tokenizar no Mercado Pago
    if (!cardToken && cardData) {
      if (!mpPublicKey) {
        return res.status(500).json({
          success: false,
          error: 'MERCADO_PAGO_PUBLIC_KEY não configurada nas variáveis de ambiente.'
        });
      }
      const cleanCardNum = String(cardData.cardNumber).replace(/\D/g, '');
      const expMonth = parseInt(String(cardData.expirationMonth), 10);
      let expYear = String(cardData.expirationYear).trim();
      if (expYear.length === 2) expYear = `20${expYear}`;

      const tokenRes = await fetch(`${MERCADO_PAGO_API_BASE}/v1/card_tokens?public_key=${encodeURIComponent(mpPublicKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          card_number: cleanCardNum,
          expiration_month: expMonth,
          expiration_year: parseInt(expYear, 10),
          security_code: String(cardData.securityCode).trim(),
          cardholder: {
            name: (cardData.cardholderName || payer?.name || 'CLIENTE STREET STORE').toUpperCase().trim(),
            identification: {
              type: 'CPF',
              number: String(cardData.cpf || payer?.cpf || '19119119100').replace(/\D/g, '')
            }
          }
        })
      });

      const tokenJson = await tokenRes.json();
      if (!tokenRes.ok || !tokenJson.id) {
        console.error('Mercado Pago token generation failed:', tokenJson);
        return res.status(400).json({
          success: false,
          error: tokenJson.message || tokenJson.cause?.[0]?.description || 'Dados do cartão inválidos. Verifique número, validade e CVV.'
        });
      }
      cardToken = tokenJson.id;
    }

    if (!cardToken) {
      return res.status(400).json({ success: false, error: 'Token do cartão não gerado' });
    }

    const email = (payer?.email && payer.email.includes('@')) 
      ? payer.email 
      : 'streetstore364@gmail.com';
    const fullName = (payer?.name && payer.name.trim()) || 'Cliente Street Store';
    const nameParts = fullName.trim().split(' ');
    const firstName = nameParts[0] || 'Cliente';
    const lastName = nameParts.slice(1).join(' ') || 'Street';
    const cleanCpf = String(payer?.cpf || cardData?.cpf || '19119119100').replace(/\D/g, '');

    // Identificar bandeira automaticamente se não enviada
    let methodId = paymentMethodId;
    if (!methodId && cardData?.cardNumber) {
      const firstDigit = String(cardData.cardNumber).replace(/\D/g, '').charAt(0);
      const firstTwo = String(cardData.cardNumber).replace(/\D/g, '').substring(0, 2);
      if (firstDigit === '4') methodId = 'visa';
      else if (firstDigit === '5') methodId = 'master';
      else if (['34', '37'].includes(firstTwo)) methodId = 'amex';
      else methodId = 'visa';
    }

    const externalReference = `card_st_${Date.now()}_${Math.floor(Math.random() * 1000)}`;

    const paymentPayload = {
      token: cardToken,
      transaction_amount: parseFloat(Number(transactionAmount).toFixed(2)),
      description: description || 'Street Store - Pedido Streetwear Oficial',
      installments: Number(installments) || 1,
      payment_method_id: methodId || 'visa',
      external_reference: externalReference,
      payer: {
        email,
        first_name: firstName,
        last_name: lastName,
        identification: {
          type: 'CPF',
          number: cleanCpf
        }
      },
      statement_descriptor: 'STREET STORE',
      notification_url: resolveMercadoPagoNotificationUrl(req)
    };

    const idempotencyKey = `card-${Date.now()}-${Math.floor(Math.random() * 1000000)}`;

    const mpRes = await fetch(`${MERCADO_PAGO_API_BASE}/v1/payments`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${mpAccessToken}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': idempotencyKey
      },
      body: JSON.stringify(paymentPayload)
    });

    const paymentResult = await mpRes.json();

    if (!mpRes.ok) {
      console.error('Mercado Pago card payment failed:', paymentResult);
      return res.status(mpRes.status).json({
        success: false,
        status: paymentResult.status || 'rejected',
        statusDetail: paymentResult.status_detail,
        error: paymentResult.message || paymentResult.cause?.[0]?.description || 'Erro ao processar cartão no Mercado Pago',
        details: paymentResult
      });
    }

    // Sync order on card approval & register in Bling ERP + PS5 Raffle if connected
    let orderNumber: string | undefined = undefined;
    let orderId: number | undefined = undefined;
    let raffleTicketCode: string | undefined = undefined;

    const resolvedAmount = parseFloat(Number(paymentResult.transaction_amount || transactionAmount || 0).toFixed(2));
    const resolvedMethodId = String(paymentResult.payment_method_id || methodId || 'card');
    const resolvedTypeId = String(paymentResult.payment_type_id || (resolvedMethodId.startsWith('deb') ? 'debit_card' : 'credit_card'));
    const resolvedInstallments = Math.max(1, Number(paymentResult.installments || installments || 1));
    const resolvedPaymentMethod = formatMpPaymentMethodLabel(
      {
        payment_type_id: resolvedTypeId,
        payment_method_id: resolvedMethodId,
        installments: resolvedInstallments,
      },
      resolvedInstallments
    );
    const cardPayer = {
      ...(resolvedUserId ? { uid: resolvedUserId } : {}),
      name: fullName,
      email,
      phone: payer?.phone,
      cpf: cleanCpf,
    };

    console.log(
      `[Card Checkout] Retorno MP paymentId=${paymentResult.id} status=${paymentResult.status} detail=${paymentResult.status_detail} type=${resolvedTypeId} method=${resolvedMethodId} amount=${resolvedAmount}`
    );

    if (paymentResult.status === 'approved') {
      const finalized = await finalizeApprovedPayment({
        canonicalPaymentId: paymentResult.id,
        contextKeys: [String(paymentResult.id), externalReference],
        userId: resolvedUserId,
        amount: resolvedAmount,
        paymentMethod: resolvedPaymentMethod,
        paymentType: resolvedTypeId,
        paymentMethodId: resolvedMethodId,
        paymentStatusDetail: paymentResult.status_detail,
        installments: resolvedInstallments,
        dateApproved: paymentResult.date_approved,
        payer: cardPayer,
        items: items || [],
        shippingAddress,
        shippingServiceId,
        shippingCarrier,
      });
      orderNumber = finalized.orderNumber;
      orderId = finalized.orderId;
      raffleTicketCode = finalized.raffleTicketCode;
    } else if (paymentResult.status === 'in_process' || paymentResult.status === 'pending') {
      // Persist pending card context so webhook/polling can finalize order + Bling sync on later approval
      await savePendingPaymentContext(paymentResult.id, {
        id: String(paymentResult.id),
        mpPaymentId: String(paymentResult.id),
        externalReference,
        userId: resolvedUserId,
        amount: resolvedAmount,
        status: 'pending',
        statusDetail: String(paymentResult.status_detail || paymentResult.status),
        createdAt: Date.now(),
        payer: cardPayer,
        items: items || [],
        shippingAddress,
        shippingServiceId,
        shippingCarrier,
        paymentMethod: resolvedPaymentMethod,
        paymentType: resolvedTypeId,
        paymentMethodId: resolvedMethodId,
        installments: resolvedInstallments,
      });
      console.log(
        `[Card Checkout] Contexto pendente salvo para cartão em análise paymentId=${paymentResult.id} (${resolvedPaymentMethod}).`
      );
    }

    return res.json({
      success: true,
      paymentId: paymentResult.id,
      status: paymentResult.status,
      statusDetail: paymentResult.status_detail,
      amount: resolvedAmount,
      installments: resolvedInstallments,
      paymentMethodId: resolvedMethodId,
      paymentTypeId: resolvedTypeId,
      paymentMethodLabel: resolvedPaymentMethod,
      dateApproved: paymentResult.date_approved,
      orderNumber,
      orderId,
      raffleTicketCode
    });

  } catch (error: any) {
    console.error('Error processing transparent card payment:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Erro interno ao processar pagamento com cartão'
    });
  }
});

// ==========================================
// PS5 RAFFLE SYSTEM (Street Store)
// ==========================================
async function processPs5RaffleEntry(params: {
  customerName: string;
  customerEmail: string;
  customerPhone?: string;
  customerCpf?: string;
  orderNumber?: string;
  paymentId: string | number;
  endToEndId?: string;
  channel?: string;
  cityState?: string;
  createdAt?: number;
  orderTotal: number;
  items?: any[];
  shippingAddress?: any;
}): Promise<string | null> {
  try {
    if (process.env.PS5_RAFFLE_ACTIVE === 'false') {
      return null;
    }
    const total = Number(params.orderTotal || 0);
    if (total <= 0) {
      return null;
    }
    if (!isOrderEligibleForPs5Raffle(params.items)) {
      console.log(`[PS5 Raffle] Pedido ignorado (apenas chaveiro) para pagamento ${params.paymentId}.`);
      return null;
    }
    if (!hasFirebaseAdminEnv()) {
      return null;
    }
    const db = getAdminFirestore();
    const entriesRef = db.collection('raffle_ps5_entries');
    const paymentIdStr = String(params.paymentId).trim();
    const deterministicDocId = `mp_${paymentIdStr.replace(/[^a-zA-Z0-9_-]/g, '_')}`;

    // Check existing docs by paymentId or endToEndId to prevent duplicates
    const existingSnap = await entriesRef.where('paymentId', '==', paymentIdStr).limit(1).get();
    if (!existingSnap.empty) {
      const existingData = existingSnap.docs[0].data();
      return existingData.ticketCode || null;
    }

    if (params.endToEndId) {
      const existingE2ESnap = await entriesRef.where('endToEndId', '==', String(params.endToEndId).trim()).limit(1).get();
      if (!existingE2ESnap.empty) {
        const existingData = existingE2ESnap.docs[0].data();
        return existingData.ticketCode || null;
      }
    }

    const docRef = entriesRef.doc(deterministicDocId);
    const counterRef = db.collection('counters').doc('raffle_ps5');
    const countSnap = await entriesRef.count().get();
    const existingCount = countSnap.data().count || 0;

    const cityState =
      params.cityState?.trim() ||
      (params.shippingAddress?.city && params.shippingAddress?.state
        ? `${params.shippingAddress.city} - ${params.shippingAddress.state}`
        : 'Itabira - MG');

    const createdAtMs =
      typeof params.createdAt === 'number' && Number.isFinite(params.createdAt)
        ? params.createdAt
        : Date.now();

    const ticketCode = await db.runTransaction(async (tx) => {
      const docSnap = await tx.get(docRef);
      if (docSnap.exists) {
        return (docSnap.data()?.ticketCode as string) || null;
      }

      const counterSnap = await tx.get(counterRef);
      const currentCounter = counterSnap.exists ? Number(counterSnap.data()?.lastTicketNumber || 0) : 0;
      const ticketNumber = Math.max(existingCount, currentCounter) + 1;

      const randomSuffix = crypto.randomBytes(2).toString('hex').toUpperCase();
      const generatedCode = `PS5-${String(ticketNumber).padStart(4, '0')}-${randomSuffix}`;

      tx.set(counterRef, { lastTicketNumber: ticketNumber, updatedAt: Date.now() }, { merge: true });
      tx.set(docRef, {
        ticketCode: generatedCode,
        ticketNumber,
        customerName: params.customerName || 'Cliente Street Store',
        customerEmail: params.customerEmail || 'streetstore364@gmail.com',
        customerPhone: params.customerPhone || '',
        customerCpf: params.customerCpf || '',
        orderNumber: params.orderNumber || `#${Math.floor(1000 + Math.random() * 9000)}`,
        paymentId: paymentIdStr,
        ...(params.endToEndId ? { endToEndId: String(params.endToEndId).trim() } : {}),
        ...(params.channel ? { channel: params.channel } : {}),
        orderTotal: total,
        cityState,
        createdAt: createdAtMs
      });

      return generatedCode;
    });

    if (ticketCode) {
      console.log(`[PS5 Raffle] New ticket generated successfully: ${ticketCode} for payment ${paymentIdStr} (Total: R$ ${total})`);
    }
    return ticketCode;
  } catch (err) {
    console.error('[PS5 Raffle Error]:', err);
    return null;
  }
}

// Public raffle status route
app.get('/api/raffle/ps5/status', async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    const active = process.env.PS5_RAFFLE_ACTIVE !== 'false';
    if (!active) {
      return res.json({ success: true, active: false });
    }

    let total = 0;
    let recentEntries: any[] = [];

    if (hasFirebaseAdminEnv()) {
      try {
        const db = getAdminFirestore();
        const entriesSnap = await db.collection('raffle_ps5_entries').orderBy('createdAt', 'desc').limit(15).get();
        const countSnap = await db.collection('raffle_ps5_entries').count().get();
        total = countSnap.data().count || entriesSnap.size;

        entriesSnap.forEach(doc => {
          const d = doc.data();
          const code = d.ticketCode || 'PS5-0000-0000';
          const parts = code.split('-');
          const maskedCode = parts.length === 3 ? `${parts[0]}-${parts[1]}-****` : 'PS5-****-****';

          const rawName = (d.customerName || 'Cliente Street Store').trim();
          const nameParts = rawName.split(' ');
          const firstName = nameParts[0] || 'Cliente';
          const lastInitial = nameParts.length > 1 ? `${nameParts[nameParts.length - 1].charAt(0)}.` : '';
          const maskedName = `${firstName} ${lastInitial}`.trim();

          recentEntries.push({
            ticketCode: maskedCode,
            customerName: maskedName,
            cityState: d.cityState || 'Itabira - MG',
            createdAt: d.createdAt,
            orderTotal: d.orderTotal,
            status: 'Confirmado'
          });
        });
      } catch (dbErr) {
        console.warn('[PS5 Raffle Status] Error fetching from Firestore:', dbErr);
      }
    }

    const goal = 1000;
    const remaining = Math.max(0, goal - total);
    const percentage = Math.min(100, Math.round((total / goal) * 100));

    return res.json({
      success: true,
      active: true,
      goal,
      total,
      remaining,
      percentage,
      recentEntries
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, active: true, error: err.message || 'Erro ao carregar status do sorteio' });
  }
});

// Admin verification helper
function verifyAdminRaffleAccess(req: Request): boolean {
  const adminKey = req.headers['x-admin-key'] || req.query.key;
  const expectedKey = process.env.ADMIN_SECRET_KEY || 'street_ps5_sorteio_2026_08xK';
  return adminKey === expectedKey;
}

// Protected admin route: get all participants
app.get('/api/raffle/ps5/admin/entries', async (req: Request, res: Response) => {
  try {
    if (!verifyAdminRaffleAccess(req)) {
      return res.status(401).json({ success: false, error: 'Acesso negado. Chave de administrador inválida (x-admin-key ou ?key).' });
    }
    if (!hasFirebaseAdminEnv()) {
      return res.json({ success: true, entries: [], count: 0, message: 'Firebase Admin não configurado.' });
    }
    const db = getAdminFirestore();
    const snap = await db.collection('raffle_ps5_entries').orderBy('ticketNumber', 'asc').get();
    const entries: any[] = [];
    snap.forEach(doc => {
      entries.push({ id: doc.id, ...doc.data() });
    });
    return res.json({ success: true, count: entries.length, entries });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Erro ao listar participantes' });
  }
});

// Protected admin route: perform random draw
app.post('/api/raffle/ps5/admin/draw', async (req: Request, res: Response) => {
  try {
    if (!verifyAdminRaffleAccess(req)) {
      return res.status(401).json({ success: false, error: 'Acesso negado. Chave de administrador inválida (x-admin-key ou ?key).' });
    }
    if (!hasFirebaseAdminEnv()) {
      return res.status(400).json({ success: false, error: 'Firebase Admin não configurado.' });
    }
    const db = getAdminFirestore();
    const snap = await db.collection('raffle_ps5_entries').get();
    if (snap.empty) {
      return res.status(400).json({ success: false, error: 'Nenhum participante cadastrado no sorteio ainda.' });
    }

    const entries: Array<{ id: string; [key: string]: any }> = [];
    snap.forEach(doc => {
      entries.push({ id: doc.id, ...doc.data() });
    });

    const winningIndex = crypto.randomInt(0, entries.length);
    const winner = entries[winningIndex];

    await db.collection('raffle_ps5_draws').add({
      winnerTicketCode: winner.ticketCode,
      winnerName: winner.customerName,
      winnerEmail: winner.customerEmail,
      winnerOrder: winner.orderNumber,
      drawnAt: Date.now()
    });

    return res.json({
      success: true,
      message: 'Sorteio realizado com sucesso!',
      totalParticipants: entries.length,
      winner
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Erro ao realizar sorteio' });
  }
});

// Helper to parse ISO or Brazilian date-time (e.g. "25/11/2026 às 19:54:16" -> BRT -03:00)
function parseManualPaymentDate(input?: string | number): { timestampMs: number; iso: string } {
  if (typeof input === 'number' && Number.isFinite(input)) {
    const d = new Date(input);
    return { timestampMs: d.getTime(), iso: d.toISOString() };
  }
  const raw = String(input || '').trim();
  if (!raw) {
    const now = new Date();
    return { timestampMs: now.getTime(), iso: now.toISOString() };
  }
  const brMatch = raw.match(
    /^(\d{2})\/(\d{2})\/(\d{4})(?:[\s,]+(?:às|as)?\s*(\d{2}):(\d{2})(?::(\d{2}))?)?$/i
  );
  if (brMatch) {
    const [, dd, mm, yyyy, hh = '12', min = '00', ss = '00'] = brMatch;
    const isoBrt = `${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}-03:00`;
    const parsed = new Date(isoBrt);
    if (!isNaN(parsed.getTime())) {
      return { timestampMs: parsed.getTime(), iso: parsed.toISOString() };
    }
  }
  const parsed = new Date(raw);
  if (!isNaN(parsed.getTime())) {
    return { timestampMs: parsed.getTime(), iso: parsed.toISOString() };
  }
  const now = new Date();
  return { timestampMs: now.getTime(), iso: now.toISOString() };
}

// Protected admin route: register manual/external Pix payment idempotently (creates order + PS5 raffle ticket)
app.post('/api/raffle/ps5/admin/manual-entry', async (req: Request, res: Response) => {
  try {
    if (!verifyAdminRaffleAccess(req)) {
      return res.status(401).json({
        success: false,
        error: 'Acesso negado. Chave de administrador inválida (header x-admin-key ou query ?key).'
      });
    }
    if (!hasFirebaseAdminEnv()) {
      return res.status(500).json({
        success: false,
        error: 'Firebase Admin não configurado neste servidor.'
      });
    }

    const {
      customerName,
      customerEmail,
      customerPhone,
      customerCpf,
      amount,
      orderTotal,
      paidAt,
      createdAt,
      paymentId,
      paymentReference,
      endToEndId,
      channel,
      cityState,
      shippingAddress,
      items,
      syncBling = false,
      syncMelhorEnvio = false,
    } = req.body || {};

    const cleanName = String(customerName || '').trim();
    if (!cleanName) {
      return res.status(400).json({ success: false, error: 'Informe customerName.' });
    }

    const numericTotal = parseFloat(String(amount ?? orderTotal ?? 0).replace(',', '.'));
    if (!Number.isFinite(numericTotal) || numericTotal <= 0) {
      return res.status(400).json({ success: false, error: 'Valor pago inválido.' });
    }

    const canonicalPaymentId = String(paymentId || paymentReference || endToEndId || '').trim();
    if (!canonicalPaymentId) {
      return res.status(400).json({
        success: false,
        error: 'Informe paymentId (ex: ST47134932) ou endToEndId para garantir idempotência.'
      });
    }

    const { timestampMs, iso } = parseManualPaymentDate(paidAt ?? createdAt);
    const resolvedChannel = String(channel || 'Pix bancário manual / fora do webhook do Mercado Pago').trim();
    const resolvedEmail =
      customerEmail && String(customerEmail).includes('@')
        ? String(customerEmail).trim()
        : 'streetstore364@gmail.com';

    const db = getAdminFirestore();
    const entriesRef = db.collection('raffle_ps5_entries');
    const existingByPid = await entriesRef.where('paymentId', '==', canonicalPaymentId).limit(1).get();
    const existingByE2E =
      endToEndId && existingByPid.empty
        ? await entriesRef.where('endToEndId', '==', String(endToEndId).trim()).limit(1).get()
        : null;
    const existingDoc = !existingByPid.empty
      ? existingByPid.docs[0]
      : existingByE2E && !existingByE2E.empty
        ? existingByE2E.docs[0]
        : null;

    const resolvedItems =
      Array.isArray(items) && items.length > 0
        ? items
        : [
            {
              sku: canonicalPaymentId,
              name: `Pedido Manual Pix (${canonicalPaymentId})`,
              price: numericTotal,
              quantity: 1,
            },
          ];

    const orderRes = await createStoreOrder({
      customer: {
        name: cleanName,
        email: resolvedEmail,
        phone: customerPhone ? String(customerPhone) : undefined,
        cpf: customerCpf ? String(customerCpf) : undefined,
      },
      items: resolvedItems,
      shippingAddress,
      paymentMethod: resolvedChannel,
      paymentId: canonicalPaymentId,
      endToEndId: endToEndId ? String(endToEndId).trim() : undefined,
      source: 'manual_pix',
      paidAt: iso,
      skipBling: syncBling !== true,
      skipMelhorEnvio: syncMelhorEnvio !== true,
      total: numericTotal,
    });

    if (existingDoc) {
      const existingData = existingDoc.data();
      return res.json({
        success: true,
        alreadyExisted: true,
        message: 'Pagamento manual já estava registrado anteriormente (idempotência preservada).',
        orderId: orderRes.id,
        orderNumber: existingData.orderNumber || orderRes.number,
        blingOrderId: orderRes.blingOrderId,
        ticketCode: existingData.ticketCode,
        entry: { id: existingDoc.id, ...existingData },
      });
    }

    if (!isOrderEligibleForPs5Raffle(resolvedItems)) {
      return res.status(400).json({
        success: false,
        orderId: orderRes.id,
        orderNumber: orderRes.number,
        error: 'Pedido registrado, mas compras contendo apenas chaveiro não são elegíveis ao sorteio do PS5.'
      });
    }

    const ticketCode = await processPs5RaffleEntry({
      customerName: cleanName,
      customerEmail: resolvedEmail,
      customerPhone: customerPhone ? String(customerPhone) : undefined,
      customerCpf: customerCpf ? String(customerCpf) : undefined,
      orderNumber: orderRes.number,
      paymentId: canonicalPaymentId,
      endToEndId: endToEndId ? String(endToEndId).trim() : undefined,
      channel: resolvedChannel,
      cityState: cityState ? String(cityState) : undefined,
      createdAt: timestampMs,
      orderTotal: numericTotal,
      items: resolvedItems,
      shippingAddress,
    });

    if (!ticketCode) {
      return res.status(500).json({
        success: false,
        orderId: orderRes.id,
        orderNumber: orderRes.number,
        error: 'Pedido salvo, mas não foi possível gerar o bilhete (verifique PS5_RAFFLE_ACTIVE e logs do Firestore).'
      });
    }

    const docId = `mp_${canonicalPaymentId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    const savedSnap = await entriesRef.doc(docId).get();

    return res.json({
      success: true,
      alreadyExisted: false,
      message: 'Pagamento manual registrado no Firestore e bilhete do PS5 gerado com sucesso!',
      orderId: orderRes.id,
      orderNumber: orderRes.number,
      blingOrderId: orderRes.blingOrderId,
      ticketCode,
      entry: savedSnap.exists ? { id: savedSnap.id, ...savedSnap.data() } : null,
    });
  } catch (err: any) {
    console.error('[Manual Raffle Entry Error]:', err);
    return res.status(500).json({
      success: false,
      error: err.message || 'Erro ao registrar compra manual no Firestore'
    });
  }
});

// Protected admin route: confirm/reprocess a pending Pix payment into orders + Bling ERP
app.post('/api/orders/admin/confirm-pending', async (req: Request, res: Response) => {
  try {
    if (!verifyAdminRaffleAccess(req)) {
      return res.status(401).json({
        success: false,
        error: 'Acesso negado. Chave de administrador inválida (header x-admin-key ou query ?key).'
      });
    }

    const {
      pendingPaymentId,
      mpPaymentId,
      endToEndId,
      paidAt,
      channel,
      syncBling = true,
    } = req.body || {};

    const cleanPendingId = String(pendingPaymentId || '').trim();
    if (!cleanPendingId) {
      return res.status(400).json({ success: false, error: 'Informe pendingPaymentId (ex: pix_st_1795717563519).' });
    }

    const pending = await loadPendingPaymentContext(cleanPendingId);
    if (!pending) {
      return res.status(404).json({ success: false, error: `Pagamento pendente ${cleanPendingId} não encontrado.` });
    }

    const canonicalId = String(mpPaymentId || pending.mpPaymentId || cleanPendingId).trim();
    const paidIso = paidAt ? parseManualPaymentDate(paidAt).iso : (pending.dateApproved || new Date().toISOString());

    const finalized = await finalizeApprovedPayment({
      canonicalPaymentId: canonicalId,
      pendingPaymentId: cleanPendingId,
      userId: pending.userId || pending.payer?.uid,
      contextKeys: [cleanPendingId],
      endToEndId: endToEndId ? String(endToEndId).trim() : undefined,
      source: 'admin_confirm_pending',
      amount: Number(pending.amount || 0),
      paymentMethod: channel ? String(channel) : (pending.paymentMethod || 'Pix Instantâneo Mercado Pago'),
      dateApproved: paidIso,
      payer: pending.payer,
      items: pending.items || [],
      shippingAddress: pending.shippingAddress,
      shippingServiceId: pending.shippingServiceId,
      shippingCarrier: pending.shippingCarrier,
      skipBling: syncBling === false,
    });

    return res.json({
      success: true,
      pendingPaymentId: cleanPendingId,
      canonicalPaymentId: canonicalId,
      ...finalized,
      message: 'Pagamento pendente confirmado, movido para orders e enviado ao fluxo do Bling ERP.',
    });
  } catch (err: any) {
    console.error('[Orders Admin Confirm Pending Error]:', err);
    return res.status(500).json({ success: false, error: err?.message || 'Erro ao confirmar pagamento pendente.' });
  }
});

// Protected admin route: retry sending paid orders without blingOrderId to Bling ERP
app.post('/api/orders/admin/retry-bling', async (req: Request, res: Response) => {
  try {
    if (!verifyAdminRaffleAccess(req)) {
      return res.status(401).json({
        success: false,
        error: 'Acesso negado. Chave de administrador inválida (header x-admin-key ou query ?key).'
      });
    }
    const { paymentId, orderId, limit, forceAll } = req.body || {};
    const result = await retryPendingBlingOrders({ paymentId, orderId, limit, forceAll });
    return res.json({ success: true, ...result });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Erro ao reenviar pedidos para o Bling.' });
  }
});

// 6. Webhook receiver (Processes approved payments even if customer closes browser)
app.post(['/api/webhooks/mercadopago', '/api/mercadopago/webhook'], async (req: Request, res: Response) => {
  try {
    console.log('[Mercado Pago Webhook Received]:', JSON.stringify(req.body || {}), req.query || {});
    const topic = String(req.body?.type || req.body?.topic || req.query?.topic || req.query?.type || '').toLowerCase();
    const action = String(req.body?.action || '').toLowerCase();
    const paymentId = req.body?.data?.id || req.query?.['data.id'] || req.query?.id;
    const mpAccessToken = getMercadoPagoAccessToken();

    if (paymentId && mpAccessToken && (topic === 'payment' || action.startsWith('payment.') || !topic)) {
      const mpRes = await fetch(`${MERCADO_PAGO_API_BASE}/v1/payments/${paymentId}`, {
        headers: {
          'Authorization': `Bearer ${mpAccessToken}`
        }
      });

      if (mpRes.ok) {
        const mpData = await mpRes.json();
        if (mpData?.status === 'approved') {
          const matchedCtx = await findPendingPaymentForMpPayment(mpData);
          const pendingCtx = matchedCtx?.payment || (await loadPendingPaymentContext(paymentId));
          const contextKeys = matchedCtx?.key && matchedCtx.key !== String(paymentId)
            ? [String(paymentId), matchedCtx.key]
            : [String(paymentId)];
          const methodLabel = pendingCtx?.paymentMethod || formatMpPaymentMethodLabel(mpData);

          console.log(
            `[Mercado Pago Webhook] Pagamento aprovado ID=${mpData.id} type=${mpData.payment_type_id || 'n/d'} method=${mpData.payment_method_id || 'n/d'} label="${methodLabel}"`
          );

          await finalizeApprovedPayment({
            canonicalPaymentId: mpData.id,
            pendingPaymentId: matchedCtx?.key || pendingCtx?.id,
            userId: pendingCtx?.userId || pendingCtx?.payer?.uid,
            contextKeys,
            amount: Number(pendingCtx?.amount || mpData.transaction_amount || 0),
            paymentMethod: methodLabel,
            paymentType: mpData.payment_type_id || pendingCtx?.paymentType,
            paymentMethodId: mpData.payment_method_id || pendingCtx?.paymentMethodId,
            paymentStatusDetail: mpData.status_detail,
            installments: mpData.installments || pendingCtx?.installments,
            dateApproved: mpData.date_approved,
            payer: pendingCtx?.payer || mpData.payer,
            items: pendingCtx?.items || [],
            shippingAddress: pendingCtx?.shippingAddress,
            shippingServiceId: pendingCtx?.shippingServiceId,
            shippingCarrier: pendingCtx?.shippingCarrier,
          });
        }
      }
    }
  } catch (err) {
    console.error('[Mercado Pago Webhook Error]:', err);
  }
  res.status(200).send('OK');
});

// Handle checkout telemetry calls gracefully
app.all(['/checkout/api_integration', '/checkout/api_integration/*'], (_req: Request, res: Response) => {
  res.status(200).json({ status: 'ok', received: true });
});

// 7. Bling ERP Integration Routes (OAuth & Data sync) + explicit /api/bling router mount
registerBlingRoutes(app, {
  onCatalogSynced: () => {
    invalidateCatalogCache();
  },
  onTokensUpdated: () => {
    invalidateCatalogCache();
    buildAndCacheCatalog({ forceImageSync: false })
      .catch(() => {})
      .finally(() => {
        if (isBlingDailyQuotaExceeded() || isAnyHeavyBlingLockActive()) return;
        syncImagesFromBling({ maxDetailFetches: 35, onBatchSaved: () => reapplyImagesToCachedCatalog() })
          .then(async () => {
            reapplyImagesToCachedCatalog();
            if (hasFirebaseAdminEnv()) {
              await syncImageStoreToFirestore().catch(() => {});
            }
          })
          .catch(() => {});
      });
  }
});
app.use('/api/bling', blingRouter);

// 8. Melhor Envio Logistics Routes (OAuth, Shipping Quotes, Labels & Tracking)
registerMelhorEnvioRoutes(app);

// Vite & Static file handler
async function setupViteOrStatic() {
  const isProduction = process.env.NODE_ENV === 'production';

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        host: '0.0.0.0',
        port: PORT,
        hmr: false,
      },
      appType: 'spa',
    });

    app.use(vite.middlewares);
    console.log(`[Dev] Vite middleware attached (HMR disabled).`);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
    console.log(`[Prod] Serving static files from ${distPath}`);
  }

  if (!process.env.VERCEL) {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`Street Store Full-Stack Server running on port ${PORT}`);

      // 1. Automatically keep Melhor Envio connected, tokens refreshed, & shipments synced on startup + periodically
      startMelhorEnvioAutoSync();

      // 2. Pre-warm catalog from Firestore instantly (0 Bling API calls), then gently sync Bling without double-crawling
      (async () => {
        let firestoreSeedCount = 0;
        if (hasFirebaseAdminEnv()) {
          const fsProducts = await loadCatalogFromFirestoreFallback();
          firestoreSeedCount = fsProducts.length;
          if (fsProducts.length > 0 && !catalogCache) {
            const nowSeed = Date.now();
            catalogCache = {
              products: fsProducts,
              count: fsProducts.length,
              blingConnected: true,
              blingCount: fsProducts.length,
              blingRawCount: fsProducts.length,
              blingError: null,
              hiddenCount: 0,
              totalRegisteredItems: fsProducts.length,
              uniqueModels: fsProducts.length,
              totalUnitsInStock: fsProducts.reduce((sum, p) => sum + (p.stockCount || 0), 0),
              timestamp: nowSeed - Math.floor(CATALOG_CACHE_TTL_MS / 2),
            };
            console.log(`[Startup Firestore Cache] ${fsProducts.length} produtos pré-carregados do Firestore sem custo de API Bling.`);
          }
        }

        const authorized = await ensureBlingAuthorized({ verifyLive: false });
        if (!authorized) {
          console.log('[Startup Bling Auth] Sessão Bling ausente ou pendente de autorização OAuth.');
          return;
        }
        if (isBlingDailyQuotaExceeded()) {
          console.warn('[Startup Bling Auth] Limite diário do Bling ativo — mantendo catálogo em cache/Firestore.');
          return;
        }

        try {
          const catResult = await buildAndCacheCatalog({ forceImageSync: false });
          console.log(`[Startup Bling Catalog] ${catResult.count} produtos em estoque pré-carregados (Bling bruto: ${catResult.blingRawCount}).`);
        } catch (err: any) {
          console.warn('[Startup Bling Catalog] Notice:', err?.message || err);
        }

        // Só executa crawl completo de imagens + Firestore no startup se a base ainda estiver vazia/pequena (< 10 docs)
        if (firestoreSeedCount < 10 && !isBlingDailyQuotaExceeded()) {
          if (await ensureBlingAuthorized() && !isImageSyncRunning()) {
            try {
              const syncRes = await syncImagesFromBling({ maxDetailFetches: 35, onBatchSaved: () => reapplyImagesToCachedCatalog() });
              reapplyImagesToCachedCatalog();
              console.log(`[Startup Bling Sync] ${syncRes.message}`);
            } catch (err: any) {
              console.warn('[Startup Bling Sync] Notice:', err?.message || err);
            }
          }

          if (hasFirebaseAdminEnv() && !isBlingDailyQuotaExceeded()) {
            try {
              const syncFs = await syncAllBlingProdutosToFirestore({ enrichHighResImages: false });
              console.log(`[Startup Bling Firestore] ${syncFs.totalImportado} itens sincronizados em ${syncFs.documentosGravados} docs.`);
            } catch (err: any) {
              console.warn('[Startup Bling Firestore] Notice:', err?.message || err);
            }
          }
        }
      })().catch(() => {});

      // 3. Proactive Bling OAuth keepalive every 3 hours (renews automatically via Firestore & SQLite)
      const tokenKeepaliveTimer = setInterval(async () => {
        try {
          if (hasFirebaseAdminEnv() && (await hasFirestoreBlingToken())) {
            await getFirestoreValidToken();
          } else {
            const t = loadBlingTokens();
            if (t?.refresh_token) {
              await refreshBlingToken();
            }
          }
        } catch {
          // retry on next cycle
        }
      }, 3 * 60 * 60 * 1000);
      if (typeof tokenKeepaliveTimer.unref === 'function') tokenKeepaliveTimer.unref();

      // 4. Periodic background auto-sync: refresh Bling catalog every 15 min, retry pending Bling orders
      const catalogSyncTimer = setInterval(async () => {
        try {
          if (isImageSyncRunning() || activeCatalogBuildPromise || isAnyHeavyBlingLockActive() || isBlingDailyQuotaExceeded()) return;
          if (await ensureBlingAuthorized()) {
            await buildAndCacheCatalog({ forceImageSync: false });
            if (!isBlingDailyQuotaExceeded()) {
              await retryPendingBlingOrders({ limit: 5 }).catch(() => {});
            }
          }
        } catch {
          // ignore
        }
      }, 15 * 60 * 1000);
      if (typeof catalogSyncTimer.unref === 'function') catalogSyncTimer.unref();

      // 5. Gentle high-res media + Firestore sync every 2 hours (avoiding Bling 120k/day quota burn)
      const imageSyncTimer = setInterval(async () => {
        try {
          if (activeCatalogBuildPromise || isImageSyncRunning() || isAnyHeavyBlingLockActive() || isBlingDailyQuotaExceeded()) return;
          if (await ensureBlingAuthorized()) {
            await syncImagesFromBling({ maxDetailFetches: 35, onBatchSaved: () => reapplyImagesToCachedCatalog() })
              .then(() => reapplyImagesToCachedCatalog())
              .catch(() => {});
            if (hasFirebaseAdminEnv() && !isBlingDailyQuotaExceeded()) {
              await syncImageStoreToFirestore().catch(() => {});
              await syncAllBlingProdutosToFirestore({ enrichHighResImages: false }).catch(() => {});
            }
          }
        } catch {
          // ignore
        }
      }, 2 * 60 * 60 * 1000);
      if (typeof imageSyncTimer.unref === 'function') imageSyncTimer.unref();
    });
  }
}

if (!process.env.VERCEL) {
  setupViteOrStatic().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}

export default app;
export { app };
