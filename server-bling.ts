import express, { Request, Response, NextFunction } from 'express';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { isProductHidden } from './src/lib/hiddenProducts.js';
import { getSneakerPromoPricing } from './src/lib/promoPricing.js';
import {
  clearImageCache,
  extractImagesFromBlingItem,
  getBlingImagesForProduct,
  isThumbnailLikeUrl,
  recordProductImage,
} from './server-bling-images.js';
import {
  getBlingTokenFromDb,
  upsertBlingTokenInDb,
  clearBlingTokenFromDb,
  getBlingCachedResponse,
  setBlingCachedResponse,
  invalidateBlingCachedResponse,
  BLING_ACCESS_TTL_MS
} from './server-bling-db.js';
import {
  BLING_AUTHORIZE_URL,
  BLING_TOKEN_ENDPOINT,
  BLING_TOKEN_FALLBACK_ENDPOINT,
  BLING_OFFICIAL_API_BASE,
  BLING_API_BASE,
  getValidBlingToken as getFirestoreBlingToken,
  hasFirebaseAdminEnv,
  hasFirestoreBlingToken,
  getBlingTokenStatusFromFirestore,
  saveBlingTokensToFirestore,
  refreshBlingTokenInFirestore,
  isBlingTokenExpiringOrExpired,
  acquireBlingRateLimitSlot,
  reportBlingRateLimit,
  isBlingDailyLimitPayload,
  isBlingRateLimitError,
  isBlingConflictError,
  isBlingDailyQuotaExceeded,
  reportBlingDailyLimit,
  clearBlingDailyLimit,
} from './lib/blingToken.js';
import {
  syncAllBlingProdutosToFirestore,
  syncBlingProdutosPageToFirestore,
  verifySyncSecret,
} from './lib/blingSyncProdutos.js';

dotenv.config({ override: !process.env.VERCEL });

export const BLING_AUTH_BASE = BLING_AUTHORIZE_URL;
export const BLING_TOKEN_URL = BLING_TOKEN_ENDPOINT;
export const BLING_TOKEN_FALLBACK_URL = BLING_TOKEN_FALLBACK_ENDPOINT;
export { BLING_OFFICIAL_API_BASE, BLING_API_BASE };
const TEN_MINUTES_MS = 10 * 60 * 1000;

const DATA_DIR = process.env.VERCEL ? '/tmp' : process.cwd();
const TOKENS_FILE = path.resolve(DATA_DIR, '.bling_tokens.json');

export const blingRouter = express.Router();

export interface BlingTokens {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  expires_at?: number; // UTC timestamp in ms
  token_type?: string;
  scope?: string;
  obtained_at: number; // timestamp in ms
}

// In-memory cache + single-flight refresh lock (prevents race condition on single-use refresh_token)
let cachedTokens: BlingTokens | null = null;
let activeRefreshPromise: Promise<BlingTokens> | null = null;

// Read tokens from bling_tokens SQLite table (with automatic env/file bootstrap)
export function loadBlingTokens(): BlingTokens | null {
  const dbRow = getBlingTokenFromDb();
  if (dbRow && (dbRow.access_token || dbRow.refresh_token)) {
    const cleanAccess = String(dbRow.access_token || '').trim();
    const cleanRefresh = String(dbRow.refresh_token || '').trim();
    // Ignora/limpa registros locais corrompidos ou inválidos (< 16 chars)
    if ((cleanAccess && cleanAccess.length < 16) || (cleanRefresh && cleanRefresh.length < 16)) {
      clearBlingTokens();
      return null;
    }
    cachedTokens = {
      access_token: cleanAccess,
      refresh_token: cleanRefresh || undefined,
      expires_in: dbRow.expires_in || 21600,
      expires_at: dbRow.expires_at,
      token_type: dbRow.token_type || 'Bearer',
      scope: dbRow.scope || '',
      obtained_at: dbRow.obtained_at
    };
    return cachedTokens;
  }

  return cachedTokens;
}

// Save/overwrite access_token, refresh_token & expires_at atomically in bling_tokens DB + JSON backup
export function saveBlingTokens(tokens: BlingTokens): void {
  const obtainedAt = tokens.obtained_at || Date.now();
  const expiresInSec = Number(tokens.expires_in) || 21600;
  const expiresAt = tokens.expires_at ?? (obtainedAt + (tokens.access_token ? expiresInSec * 1000 : 0));

  const stored = upsertBlingTokenInDb({
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token || '',
    expires_at: expiresAt,
    expires_in: expiresInSec,
    token_type: tokens.token_type || 'Bearer',
    scope: tokens.scope || '',
    obtained_at: obtainedAt
  });

  cachedTokens = {
    access_token: stored.access_token,
    refresh_token: stored.refresh_token || undefined,
    expires_in: stored.expires_in,
    expires_at: stored.expires_at,
    token_type: stored.token_type,
    scope: stored.scope,
    obtained_at: stored.obtained_at
  };

  try {
    fs.writeFileSync(TOKENS_FILE, JSON.stringify(cachedTokens, null, 2), 'utf-8');
    console.log(`[Bling DB] Tokens salvos/sobrescritos em bling_tokens (expira em ${stored.expires_at_iso}).`);
  } catch (err) {
    console.error('[Bling] Could not mirror tokens to disk:', err);
  }
}

// Clear tokens from bling_tokens DB & cache
export function clearBlingTokens(): void {
  cachedTokens = null;
  clearBlingTokenFromDb();
  try {
    if (fs.existsSync(TOKENS_FILE)) {
      fs.unlinkSync(TOKENS_FILE);
    }
  } catch (err) {
    console.warn('[Bling] Could not delete token file:', err);
  }
}

function getClientCredentials(requireSecret: boolean = false) {
  const clientId = (process.env.BLING_CLIENT_ID || '').trim();
  const clientSecret = (process.env.BLING_CLIENT_SECRET || '').trim();
  const state = (process.env.BLING_STATE || '').trim();
  if (requireSecret && (!clientId || !clientSecret)) {
    throw new Error('Credenciais BLING_CLIENT_ID e BLING_CLIENT_SECRET não configuradas em process.env.');
  }
  return { clientId, clientSecret, state };
}

/**
 * Exchange Authorization Code for Access & Refresh Tokens
 */
export async function exchangeCodeForTokens(code: string, redirectUri?: string): Promise<BlingTokens> {
  const { clientId, clientSecret } = getClientCredentials(true);
  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

  const bodyParams = new URLSearchParams();
  bodyParams.append('grant_type', 'authorization_code');
  bodyParams.append('code', code.trim());
  if (redirectUri) {
    bodyParams.append('redirect_uri', redirectUri);
  }

  console.log(`[Bling] Exchanging code for token with client_id: ${clientId}`);

  let res = await fetch(BLING_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${basicAuth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json',
      'User-Agent': 'StreetStore/1.0'
    },
    body: bodyParams.toString()
  });

  if (res.status === 403) {
    res = await fetch(BLING_TOKEN_FALLBACK_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${basicAuth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json',
        'User-Agent': 'StreetStore/1.0'
      },
      body: bodyParams.toString()
    });
  }

  const responseText = await res.text();
  let json: any;
  try {
    json = JSON.parse(responseText);
  } catch {
    throw new Error(`Bling token endpoint returned non-JSON [${res.status}]: ${responseText}`);
  }

  if (!res.ok || json.error) {
    console.error('[Bling Token Error]:', JSON.stringify(json));
    const errDesc = json.error?.message || json.error_description || json.error || responseText;
    throw new Error(`Erro Bling OAuth: ${errDesc}`);
  }

  const obtainedAt = Date.now();
  const expiresInSec = Number(json.expires_in) || 21600; // 6 hours
  const expiresAt = obtainedAt + (json.expires_in ? expiresInSec * 1000 : BLING_ACCESS_TTL_MS);

  const tokenData: BlingTokens = {
    access_token: json.access_token,
    refresh_token: json.refresh_token,
    expires_in: expiresInSec,
    expires_at: expiresAt,
    token_type: json.token_type || 'Bearer',
    scope: json.scope || '',
    obtained_at: obtainedAt
  };

  saveBlingTokens(tokenData);
  clearBlingDailyLimit();

  if (hasFirebaseAdminEnv()) {
    await saveBlingTokensToFirestore({
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token || '',
      expires_in: tokenData.expires_in,
      token_type: tokenData.token_type,
      scope: tokenData.scope,
    }).catch((err) => {
      console.warn('[Bling] Aviso ao espelhar tokens no Firestore:', err?.message || err);
    });
  }

  return tokenData;
}

/**
 * Refresh access_token using rolling refresh_token (single-flight lock prevents parallel race conditions).
 * Overwrites BOTH access_token & refresh_token and sets new expires_at = now + 6 hours in bling_tokens.
 */
export async function refreshBlingToken(options?: {
  force?: boolean;
  failedAccessToken?: string;
}): Promise<BlingTokens> {
  if (activeRefreshPromise) {
    return activeRefreshPromise;
  }

  if (hasFirebaseAdminEnv()) {
    const fsStatus = await getBlingTokenStatusFromFirestore();
    if (fsStatus?.refresh_token) {
      const freshAccess = await refreshBlingTokenInFirestore(fsStatus.refresh_token, options);
      const updatedFs = await getBlingTokenStatusFromFirestore();
      const mirrored: BlingTokens = {
        access_token: freshAccess,
        refresh_token: updatedFs?.refresh_token || fsStatus.refresh_token,
        expires_in: updatedFs?.expires_in || 21600,
        expires_at: updatedFs?.expires_at || Date.now() + BLING_ACCESS_TTL_MS,
        token_type: updatedFs?.token_type || 'Bearer',
        scope: updatedFs?.scope || '',
        obtained_at: updatedFs?.obtained_at || Date.now(),
      };
      saveBlingTokens(mirrored);
      return mirrored;
    }
  }

  activeRefreshPromise = (async () => {
    const tokens = loadBlingTokens();
    if (!tokens?.refresh_token) {
      throw new Error('Nenhum refresh_token disponível no banco para renovar sessão do Bling.');
    }

    const { clientId, clientSecret } = getClientCredentials(true);
    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const bodyParams = new URLSearchParams();
    bodyParams.append('grant_type', 'refresh_token');
    bodyParams.append('refresh_token', tokens.refresh_token);

    console.log('[Bling] Renovando par de tokens (access_token + refresh_token) via OAuth v3...');

    let res = await fetch(BLING_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${basicAuth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json',
        'User-Agent': 'StreetStore/1.0'
      },
      body: bodyParams.toString()
    });

    if (res.status === 403) {
      res = await fetch(BLING_TOKEN_FALLBACK_URL, {
        method: 'POST',
        headers: {
          'Authorization': `Basic ${basicAuth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json',
          'User-Agent': 'StreetStore/1.0'
        },
        body: bodyParams.toString()
      });
    }

    const responseText = await res.text();
    let json: any;
    try {
      json = JSON.parse(responseText);
    } catch {
      throw new Error(`Bling refresh endpoint returned non-JSON [${res.status}]: ${responseText}`);
    }

    if (!res.ok || json.error || !json.access_token) {
      const errorMsg = json.error?.message || json.error_description || json.error || responseText;
      const isInvalidGrant = String(errorMsg).includes('invalid_grant') || String(responseText).includes('invalid_grant');

      if (isInvalidGrant) {
        console.warn('[Bling] Refresh token inválido ou expirado (invalid_grant). Limpando registro de bling_tokens.');
        clearBlingTokens();
      }
      throw new Error(`Erro ao renovar token Bling: ${errorMsg}`);
    }

    const now = Date.now();
    const expiresInSec = Number(json.expires_in) || 21600; // 6 hours
    const expiresAt = now + (json.expires_in ? expiresInSec * 1000 : BLING_ACCESS_TTL_MS);

    // CRITICAL BLING v3 RULE: Overwrite BOTH access_token and the new refresh_token + expires_at (now + 6h)
    const newTokens: BlingTokens = {
      access_token: json.access_token,
      refresh_token: json.refresh_token || tokens.refresh_token,
      expires_in: expiresInSec,
      expires_at: expiresAt,
      token_type: json.token_type || 'Bearer',
      scope: json.scope || tokens.scope,
      obtained_at: now
    };

    saveBlingTokens(newTokens);
    return newTokens;
  })().finally(() => {
    activeRefreshPromise = null;
  });

  return activeRefreshPromise;
}

/**
 * Função Automática (getValidBlingToken):
 * Busca o token no banco (bling_tokens). Se faltar menos de 10 minutos para o expires_at
 * (ou se já venceu), renova automaticamente antes de retornar o access_token.
 */
export async function getValidBlingToken(): Promise<string> {
  if (hasFirebaseAdminEnv()) {
    return getFirestoreBlingToken();
  }

  const tokens = loadBlingTokens();
  if (!tokens || (!tokens.access_token && !tokens.refresh_token)) {
    throw new Error('Bling ERP não conectado. Realize a autorização inicial via OAuth (/bling/callback).');
  }

  const expiresAtMs =
    tokens.expires_at !== undefined
      ? tokens.expires_at
      : tokens.obtained_at + (tokens.expires_in || 21600) * 1000;

  const needsRefresh = isBlingTokenExpiringOrExpired(tokens.access_token, expiresAtMs, TEN_MINUTES_MS);

  if (needsRefresh) {
    if (tokens.refresh_token) {
      try {
        const refreshed = await refreshBlingToken();
        return refreshed.access_token;
      } catch (err: any) {
        const isInvalidGrant = String(err?.message || '').includes('invalid_grant');
        if (isInvalidGrant || !tokens.access_token || expiresAtMs <= Date.now()) {
          throw new Error(err?.message || 'Sessão do Bling expirada (invalid_grant).');
        }
        console.warn('[Bling] Aviso ao renovar antecipadamente (<10min):', err?.message || err);
        return tokens.access_token;
      }
    } else {
      clearBlingTokens();
      throw new Error('Sessão do Bling expirada sem refresh_token.');
    }
  }

  return tokens.access_token;
}

export const getValidAccessToken = getValidBlingToken;

export interface BlingAuthorizedRequest extends Request {
  blingAccessToken?: string;
}

/**
 * Middleware de Interrupção Express para requisições à API v3 do Bling e rotas de sincronização:
 * Verifica a validade (expiração) do access_token e usa o refresh_token para renovar
 * as credenciais de forma transparente ANTES de qualquer chamada de sincronização.
 */
export function createBlingAuthMiddleware(options?: { allowLocalFallback?: boolean }) {
  return async function blingAuthMiddleware(req: Request, res: Response, next: NextFunction) {
    if (req.query.verify === 'true') {
      return next();
    }

    try {
      const validToken = await getValidBlingToken();
      (req as BlingAuthorizedRequest).blingAccessToken = validToken;
      res.locals.blingToken = validToken;
      return next();
    } catch (err: any) {
      const message = err instanceof Error ? err.message : String(err);

      if (options?.allowLocalFallback) {
        const hasLocal = Boolean(loadBlingTokens()?.access_token || loadBlingTokens()?.refresh_token);
        const hasRemote = hasFirebaseAdminEnv() ? await hasFirestoreBlingToken() : false;
        if (!hasLocal && !hasRemote) {
          return next();
        }
      }

      const isPendingAuth =
        message.includes('não encontrado') ||
        message.includes('não conectado') ||
        message.includes('sem refresh_token');

      console.warn('[Bling Middleware Interruption]:', message);
      return res.status(401).json({
        success: false,
        ok: false,
        tokenInvalid: true,
        pendingAuth: isPendingAuth,
        error: message || 'Token do Bling expirado ou inválido. Reconecte via OAuth.',
      });
    }
  };
}

export const blingAuthInterceptorMiddleware = createBlingAuthMiddleware();

/**
 * Automatically ensures Bling OAuth session is valid/refreshed in background (without any manual click).
 * When verifyLive is true, confirms token acceptance against Bling API v3 (cached 30s).
 */
export async function ensureBlingAuthorized(options?: { verifyLive?: boolean }): Promise<boolean> {
  const hasLocal = Boolean(loadBlingTokens());
  const hasRemote = hasFirebaseAdminEnv() ? await hasFirestoreBlingToken() : false;
  if (!hasLocal && !hasRemote) return false;
  try {
    const token = await getValidBlingToken();
    if (!token) return false;

    if (isBlingDailyQuotaExceeded()) {
      lastVerifiedAuth = { token, valid: true, checkedAt: Date.now() };
      return true;
    }

    if (options?.verifyLive) {
      if (
        lastVerifiedAuth &&
        lastVerifiedAuth.token === token &&
        Date.now() - lastVerifiedAuth.checkedAt < 120 * 1000
      ) {
        return lastVerifiedAuth.valid;
      }
      try {
        await fetchFromBling('/produtos?pagina=1&limite=1');
      } catch (liveErr: any) {
        if (isBlingRateLimitError(liveErr)) {
          lastVerifiedAuth = { token, valid: true, checkedAt: Date.now() };
          console.warn('[Bling Auto-Auth] Sessão OAuth válida, mas Bling retornou 429 Rate Limit. Usando cache/Firestore.');
          return true;
        }
        throw liveErr;
      }
    } else if (
      lastVerifiedAuth &&
      lastVerifiedAuth.token === token &&
      !lastVerifiedAuth.valid &&
      Date.now() - lastVerifiedAuth.checkedAt < 60 * 1000
    ) {
      return false;
    }

    return true;
  } catch (err: any) {
    if (isBlingRateLimitError(err)) {
      console.warn('[Bling Auto-Auth] Bling temporariamente em 429 Rate Limit:', err?.message || err);
      return true;
    }
    console.warn('[Bling Auto-Auth] Sessão do Bling indisponível ou expirada:', err?.message || err);
    return false;
  }
}

// Track last verified status so /api/bling/status can confirm live token health without spamming Bling
let lastVerifiedAuth: {
  token: string;
  valid: boolean;
  error?: string;
  checkedAt: number;
} | null = null;

export function clearBlingAuthCache(): void {
  lastVerifiedAuth = null;
}

const inFlightBlingGets = new Map<string, Promise<any>>();
const cachedProductsRoute = new Map<string, { payload: any; fetchedAt: number }>();
const inFlightProductsRoute = new Map<string, Promise<any>>();

export function clearBlingProductsRouteCache(): void {
  cachedProductsRoute.clear();
}

export interface BlingFetchOptions extends RequestInit {
  bypassCache?: boolean;
}

function getBlingCacheTtlMs(urlOrEndpoint: string): number {
  const lower = urlOrEndpoint.toLowerCase();
  if (lower.includes('/formas-pagamentos')) return 60 * 60 * 1000;
  if (/\/produtos\/\d+/.test(lower)) return 45 * 1000;
  if (lower.includes('/estoques/saldos')) return 30 * 1000;
  if (lower.includes('/pedidos/vendas')) return 30 * 1000;
  if (lower.includes('/contatos')) return 60 * 1000;
  if (lower.includes('/produtos')) return 45 * 1000;
  return 30 * 1000;
}

function invalidateCacheForMutation(urlOrEndpoint: string): void {
  const lower = urlOrEndpoint.toLowerCase();
  if (lower.includes('/pedidos/vendas')) {
    invalidateBlingCachedResponse('/pedidos/vendas');
    invalidateBlingCachedResponse('/estoques/saldos');
  } else if (lower.includes('/contatos')) {
    invalidateBlingCachedResponse('/contatos');
  } else if (lower.includes('/produtos')) {
    invalidateBlingCachedResponse('/produtos');
  } else if (lower.includes('/estoques')) {
    invalidateBlingCachedResponse('/estoques');
  }
}

async function executeBlingHttpRequest(endpoint: string, options: RequestInit = {}, retryCount: number = 0): Promise<any> {
  if (isBlingDailyQuotaExceeded()) {
    throw new Error('Bling API [429 Daily Limit]: Limite diário de requisições do Bling atingido. Aguardando renovação da cota.');
  }

  const token = await getValidAccessToken();
  const url = endpoint.startsWith('http') ? endpoint : `${BLING_API_BASE}${endpoint}`;

  await acquireBlingRateLimitSlot();

  if (isBlingDailyQuotaExceeded()) {
    throw new Error('Bling API [429 Daily Limit]: Limite diário de requisições do Bling atingido. Aguardando renovação da cota.');
  }

  const res = await fetch(url, {
    ...options,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'StreetStore/1.0',
      ...(options.headers || {})
    }
  });

  if (res.status === 429) {
    const rateLimitBody = await res.text().catch(() => '');
    if (isBlingDailyLimitPayload(rateLimitBody)) {
      reportBlingDailyLimit(rateLimitBody);
      lastVerifiedAuth = { token, valid: true, checkedAt: Date.now() };
      throw new Error(`Bling API [429 Daily Limit]: ${rateLimitBody.replace(/\s+/g, ' ').trim()}`);
    }
    if (retryCount < 3) {
      const retryAfterSec = Number(res.headers.get('retry-after') || '0');
      const jitter = 150 + Math.floor(Math.random() * 350);
      const waitMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(6000, retryAfterSec * 1000 + jitter)
          : Math.min(5500, 1100 * (retryCount + 1) + jitter);
      reportBlingRateLimit(waitMs);
      console.warn(`[Bling] 429 Rate Limit em ${endpoint} (tentativa ${retryCount + 1}/3). Aguardando ${waitMs}ms...`);
      await new Promise(resolve => setTimeout(resolve, waitMs));
      return executeBlingHttpRequest(endpoint, options, retryCount + 1);
    }
    const compact429 = rateLimitBody.replace(/\s+/g, ' ').trim();
    throw new Error(`Bling API [429]: ${compact429}`);
  }

  if (res.status === 409) {
    const conflictText = await res.text().catch(() => '');
    const compactConflict = conflictText.replace(/\s+/g, ' ').trim();
    throw new Error(`Bling API [409 Conflict]: ${compactConflict}`);
  }

  if (!res.ok) {
    const errorText = await res.text();
    if (res.status === 401) {
      const currentTokens = loadBlingTokens();
      const hasRemote = hasFirebaseAdminEnv() ? await hasFirestoreBlingToken() : false;
      if (currentTokens?.refresh_token || hasRemote) {
        console.log('[Bling Interceptor] 401 recebido. Forçando renovação automática via refresh_token...');
        try {
          const refreshed = await refreshBlingToken({ force: true, failedAccessToken: token });
          await acquireBlingRateLimitSlot();
          const retryRes = await fetch(url, {
            ...options,
            headers: {
              'Authorization': `Bearer ${refreshed.access_token}`,
              'Accept': 'application/json',
              'Content-Type': 'application/json',
              'User-Agent': 'StreetStore/1.0',
              ...(options.headers || {})
            }
          });
          if (retryRes.status === 429) {
            const retry429Body = await retryRes.text().catch(() => '');
            if (isBlingDailyLimitPayload(retry429Body)) {
              reportBlingDailyLimit(retry429Body);
              lastVerifiedAuth = { token: refreshed.access_token, valid: true, checkedAt: Date.now() };
              throw new Error(`Bling API [429 Daily Limit]: ${retry429Body.replace(/\s+/g, ' ').trim()}`);
            }
            if (retryCount < 3) {
              const waitMs = 1500 + Math.floor(Math.random() * 400);
              reportBlingRateLimit(waitMs);
              await new Promise(resolve => setTimeout(resolve, waitMs));
              return executeBlingHttpRequest(endpoint, options, retryCount + 1);
            }
            throw new Error(`Bling API [429]: ${retry429Body.replace(/\s+/g, ' ').trim()}`);
          }
          if (retryRes.status === 409) {
            const conflictBody = await retryRes.text().catch(() => '');
            throw new Error(`Bling API [409 Conflict]: ${conflictBody.replace(/\s+/g, ' ').trim()}`);
          }
          if (retryRes.ok) {
            lastVerifiedAuth = { token: refreshed.access_token, valid: true, checkedAt: Date.now() };
            return retryRes.json();
          }
          if (retryRes.status === 401) {
            const msg = 'Token do Bling inválido ou expirado (401). Por favor, reconecte via OAuth.';
            lastVerifiedAuth = { token: refreshed.access_token, valid: false, error: msg, checkedAt: Date.now() };
            if (!hasRemote) clearBlingTokens();
            throw new Error(msg);
          }
        } catch (refreshErr: any) {
          if (isBlingRateLimitError(refreshErr) || isBlingConflictError(refreshErr)) {
            throw refreshErr;
          }
          const errDetail = refreshErr?.message || String(refreshErr);
          const msg = 'Sessão do Bling expirada ou inválida (401). Por favor, reconecte via OAuth.';
          console.warn('[Bling] Tentativa de renovação pós-401 falhou:', errDetail);
          lastVerifiedAuth = { token, valid: false, error: msg, checkedAt: Date.now() };
          if (!hasRemote) clearBlingTokens();
          throw new Error(msg);
        }
      } else {
        const msg = 'Token do Bling inválido ou expirado (401). Por favor, autorize novamente via OAuth.';
        console.warn('[Bling] 401 recebido e não há refresh_token. Limpando cache.');
        lastVerifiedAuth = { token, valid: false, error: msg, checkedAt: Date.now() };
        clearBlingTokens();
        throw new Error(msg);
      }
    }
    const compactErr = errorText.replace(/\s+/g, ' ').trim();
    throw new Error(`Bling API [${res.status}]: ${compactErr}`);
  }

  lastVerifiedAuth = { token, valid: true, checkedAt: Date.now() };
  return res.json();
}

/**
 * Fetch authenticated resource from Bling v3 API com:
 * - Cache TTL persistente para GETs repetidos
 * - Deduplicação de chamadas concorrentes (single-flight)
 * - Fallback para cache stale em caso de 429 / cota diária
 * - Tratamento claro de 409 Conflict e backoff não-bloqueante em 429
 */
export async function fetchFromBling(
  endpoint: string,
  options: BlingFetchOptions = {},
  retryCount: number = 0
): Promise<any> {
  const { bypassCache, ...fetchOptions } = options;
  const method = String(fetchOptions.method || 'GET').toUpperCase();
  const url = endpoint.startsWith('http') ? endpoint : `${BLING_API_BASE}${endpoint}`;

  if (method !== 'GET') {
    const result = await executeBlingHttpRequest(endpoint, fetchOptions, retryCount);
    invalidateCacheForMutation(url);
    return result;
  }

  if (!bypassCache) {
    const cachedFresh = getBlingCachedResponse(url, { allowStale: false });
    if (cachedFresh) {
      return cachedFresh.data;
    }
  }

  const inFlightKey = bypassCache ? `${url}::bypass` : url;
  const existingInFlight = inFlightBlingGets.get(inFlightKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const run = (async () => {
    try {
      const payload = await executeBlingHttpRequest(endpoint, fetchOptions, retryCount);
      setBlingCachedResponse(url, payload, getBlingCacheTtlMs(url));
      return payload;
    } catch (err: any) {
      if (isBlingRateLimitError(err) || isBlingDailyQuotaExceeded()) {
        const stale = getBlingCachedResponse(url, { allowStale: true });
        if (stale) {
          return stale.data;
        }
      }
      throw err;
    } finally {
      inFlightBlingGets.delete(inFlightKey);
    }
  })();

  inFlightBlingGets.set(inFlightKey, run);
  return run;
}

/**
 * Register all Bling ERP routes on the Express app
 */
export function registerBlingRoutes(
  app: express.Express,
  hooks?: { onTokensUpdated?: () => void; onCatalogSynced?: () => void }
) {
  const { clientId, state } = getClientCredentials();

  function resolveAppUrl(req: Request): string {
    const envUrl = process.env.APP_URL;
    if (envUrl) return envUrl.replace(/\/$/, '');
    const proto = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'https';
    const host = (req.headers['x-forwarded-host'] as string) || req.headers.host || req.get('host');
    return `${proto}://${host}`.replace(/\/$/, '');
  }

  // 1. Get OAuth Authorization URL & Status Info
  app.get('/api/bling/auth-url', (req: Request, res: Response) => {
    const appUrl = resolveAppUrl(req);
    const redirectUri = `${appUrl}/auth/callback`;

    const authUrlWithoutRedirect = `${BLING_AUTH_BASE}?response_type=code&client_id=${clientId}&state=${state}`;
    const authUrlWithRedirect = `${BLING_AUTH_BASE}?response_type=code&client_id=${clientId}&state=${state}&redirect_uri=${encodeURIComponent(redirectUri)}`;

    res.json({
      url: authUrlWithoutRedirect,
      urlWithRedirect: authUrlWithRedirect,
      redirectUri,
      clientId,
      state
    });
  });

  // Direct 1-click redirect to Bling authorization
  app.get('/api/bling/authorize', (req: Request, res: Response) => {
    const appUrl = resolveAppUrl(req);
    const redirectUri = `${appUrl}/auth/callback`;
    const authUrl = req.query.strict === 'true'
      ? `${BLING_AUTH_BASE}?response_type=code&client_id=${clientId}&state=${state}&redirect_uri=${encodeURIComponent(redirectUri)}`
      : `${BLING_AUTH_BASE}?response_type=code&client_id=${clientId}&state=${state}`;
    res.redirect(authUrl);
  });

  // Helper to verify a candidate token against Bling API v3 before saving
  async function validateAndSaveToken(rawInput: string, refreshToken?: string, expiresIn: number = 21600, scope: string = '', redirectUri?: string) {
    const trimmed = rawInput.trim();

    // If user pasted a callback URL (?code=...) or explicitly flagged code, exchange it via OAuth
    let extractedCode: string | null = null;
    if (trimmed.includes('code=')) {
      try {
        const parsed = new URL(trimmed.startsWith('http') ? trimmed : `https://dummy.local/?${trimmed.replace(/^\?/, '')}`);
        extractedCode = parsed.searchParams.get('code');
      } catch {
        const m = trimmed.match(/[?&]code=([^&\s]+)/);
        if (m) extractedCode = m[1];
      }
    }

    if (extractedCode) {
      const tokens = await exchangeCodeForTokens(extractedCode, redirectUri);
      clearBlingAuthCache();
      return { tokens, mode: 'code_exchange' as const };
    }

    const candidate: BlingTokens = {
      access_token: trimmed,
      refresh_token: refreshToken ? String(refreshToken).trim() : undefined,
      expires_in: Number(expiresIn) || 21600,
      token_type: 'Bearer',
      scope,
      obtained_at: Date.now()
    };

    // Test the token live on Bling v3 API
    const testRes = await fetch(`${BLING_API_BASE}/produtos?pagina=1&limite=1`, {
      headers: {
        'Authorization': `Bearer ${candidate.access_token}`,
        'Accept': 'application/json'
      }
    });

    if (testRes.ok) {
      saveBlingTokens(candidate);
      lastVerifiedAuth = { token: candidate.access_token, valid: true, checkedAt: Date.now() };
      return { tokens: candidate, mode: 'direct_token' as const };
    }

    // If 401 and input looks like an OAuth authorization code (40 hex chars without refresh_token), try exchanging it as code as fallback
    if (testRes.status === 401 && !refreshToken && /^[a-f0-9]{32,64}$/i.test(trimmed)) {
      try {
        const exchanged = await exchangeCodeForTokens(trimmed);
        clearBlingAuthCache();
        return { tokens: exchanged, mode: 'code_exchange' as const };
      } catch {
        // Fall through to clear invalid token message
      }
    }

    const errText = await testRes.text().catch(() => '');
    clearBlingTokens();
    clearBlingAuthCache();
    throw new Error(`Token rejeitado pelo Bling (${testRes.status}). Gere um novo token clicando em "Autorizar Conexão no Bling ERP (1 Clique)". Detalhe: ${errText.slice(0, 120)}`);
  }

  // Set or update Bling API tokens directly (supports access_token, callback URL with ?code=, or OAuth code)
  app.post('/api/bling/token', async (req: Request, res: Response) => {
    try {
      const { access_token, refresh_token, expires_in = 21600, code } = req.body;
      const inputVal = String(code || access_token || '').trim();
      if (!inputVal) {
        return res.status(400).json({ success: false, error: 'Informe o token de acesso ou link de retorno com ?code= do Bling.' });
      }
      const appUrl = resolveAppUrl(req);
      const { mode } = await validateAndSaveToken(inputVal, refresh_token, Number(expires_in), '', `${appUrl}/auth/callback`);
      hooks?.onTokensUpdated?.();
      res.json({
        success: true,
        mode,
        message: 'Bling ERP validado e conectado com sucesso!'
      });
    } catch (err: any) {
      res.status(401).json({
        success: false,
        error: err.message || 'Token do Bling inválido ou expirado.'
      });
    }
  });

  // 2. OAuth Callback Route (/bling/callback & /auth/callback - exchanges code for initial tokens & saves to DB)
  app.get(['/bling/callback', '/bling/callback/', '/auth/callback', '/auth/callback/'], async (req: Request, res: Response) => {
    const code = req.query.code as string;
    const reqState = req.query.state as string;
    const error = req.query.error as string;

    console.log(`[Bling Callback] Path: ${req.path}, Received code: ${code ? code.slice(0, 8) + '...' : 'none'}, state: ${reqState}, error: ${error}`);

    if (error) {
      return res.send(`
        <!DOCTYPE html>
        <html>
          <head>
            <meta charset="utf-8" />
            <title>Erro de Autenticação Bling</title>
            <style>
              body { background: #0E0E0E; color: #fff; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
              .card { background: #181818; border: 1px solid #333; border-radius: 16px; padding: 32px; max-width: 480px; text-align: center; }
              h2 { color: #E50914; margin-top: 0; }
              p { color: #888; font-size: 14px; }
              button { background: #E50914; color: #fff; border: 0; padding: 10px 20px; border-radius: 8px; font-weight: bold; cursor: pointer; }
            </style>
          </head>
          <body>
            <div class="card">
              <h2>Falha na Autorização</h2>
              <p>O Bling retornou o seguinte erro: ${error}</p>
              <button onclick="window.close()">Fechar Janela</button>
            </div>
          </body>
        </html>
      `);
    }

    if (!code) {
      return res.send(`
        <!DOCTYPE html>
        <html>
          <head><meta charset="utf-8" /><title>Código não informado</title></head>
          <body style="background:#0E0E0E;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;">
            <div style="background:#181818;border:1px solid #333;border-radius:16px;padding:32px;text-align:center;">
              <h3 style="color:#E50914;">Nenhum código de autorização recebido</h3>
              <p style="color:#888;">Por favor, tente autorizar novamente pela Street Store.</p>
              <button onclick="window.close()" style="background:#333;color:#fff;border:0;padding:8px 16px;border-radius:8px;cursor:pointer;">Fechar</button>
            </div>
          </body>
        </html>
      `);
    }

    try {
      // Exchange authorization code for token using identical APP_URL resolution & matched callback path
      const appUrl = resolveAppUrl(req);
      const callbackPath = req.path.startsWith('/bling/callback') ? '/bling/callback' : '/auth/callback';
      const redirectUri = `${appUrl}${callbackPath}`;

      await exchangeCodeForTokens(code, redirectUri);
      hooks?.onTokensUpdated?.();

      return res.send(`
        <!DOCTYPE html>
        <html>
          <head>
            <meta charset="utf-8" />
            <title>Bling ERP Conectado com Sucesso</title>
            <style>
              body {
                background: #0E0E0E;
                color: #ffffff;
                font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
                display: flex;
                align-items: center;
                justify-content: center;
                height: 100vh;
                margin: 0;
              }
              .card {
                background: #141414;
                border: 1px solid #282828;
                border-radius: 16px;
                padding: 40px;
                max-width: 440px;
                text-align: center;
                box-shadow: 0 20px 40px rgba(0, 0, 0, 0.8);
              }
              .badge {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                width: 60px;
                height: 60px;
                background: #166534;
                color: #4ade80;
                border-radius: 50%;
                font-size: 28px;
                margin-bottom: 20px;
              }
              h2 {
                font-size: 20px;
                font-weight: 800;
                text-transform: uppercase;
                letter-spacing: 1px;
                margin: 0 0 8px 0;
                color: #fff;
              }
              p {
                color: #9ca3af;
                font-size: 13px;
                line-height: 1.5;
                margin: 0 0 20px 0;
              }
              .status {
                font-size: 11px;
                text-transform: uppercase;
                letter-spacing: 1px;
                color: #22c55e;
                font-weight: 700;
              }
            </style>
          </head>
          <body>
            <div class="card">
              <div class="badge">✓</div>
              <h2>Bling ERP Conectado!</h2>
              <p>Sua conta da Street Store agora está autorizada e sincronizada com o Bling ERP v3.</p>
              <div class="status">Sincronizando dados com o site...</div>
              <script>
                if (window.opener) {
                  window.opener.postMessage({ type: 'OAUTH_AUTH_SUCCESS', provider: 'bling' }, '*');
                  setTimeout(function() {
                    window.close();
                  }, 1200);
                } else {
                  setTimeout(function() {
                    window.location.href = '/';
                  }, 1500);
                }
              </script>
            </div>
          </body>
        </html>
      `);
    } catch (err: any) {
      console.error('[Bling Callback Exchange Error]:', err);
      return res.send(`
        <!DOCTYPE html>
        <html>
          <head><meta charset="utf-8" /><title>Erro na troca do token Bling</title></head>
          <body style="background:#0E0E0E;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;">
            <div style="background:#181818;border:1px solid #441111;border-radius:16px;padding:32px;max-width:500px;text-align:center;">
              <h3 style="color:#E50914;">Erro ao trocar código por token no Bling</h3>
              <p style="color:#bbb;font-size:13px;">${err.message || String(err)}</p>
              <p style="color:#888;font-size:12px;">Dica: Verifique se a URL de redirecionamento está configurada no app do Bling ou cole o token manualmente no painel.</p>
              <button onclick="window.close()" style="background:#E50914;color:#fff;border:0;padding:10px 20px;border-radius:8px;font-weight:bold;cursor:pointer;">Fechar</button>
            </div>
          </body>
        </html>
      `);
    }
  });

  // 3. Manual exchange of code via API
  app.post('/api/bling/exchange-code', async (req: Request, res: Response) => {
    try {
      const { code, redirectUri } = req.body;
      if (!code) {
        return res.status(400).json({ error: 'Parâmetro code é obrigatório' });
      }
      const tokens = await exchangeCodeForTokens(code, redirectUri);
      hooks?.onTokensUpdated?.();
      res.json({
        success: true,
        message: 'Conectado com sucesso ao Bling ERP!',
        tokens: {
          scope: tokens.scope,
          expires_in: tokens.expires_in,
          obtained_at: tokens.obtained_at
        }
      });
    } catch (err: any) {
      console.error('[API Exchange Error]:', err);
      res.status(500).json({
        success: false,
        error: err.message || 'Falha ao trocar código do Bling'
      });
    }
  });

  // 4. Manual set token (direct paste for instant connection)
  app.post('/api/bling/set-token', async (req: Request, res: Response) => {
    try {
      const { access_token, refresh_token, expires_in, scope } = req.body;
      if (!access_token) {
        return res.status(400).json({ success: false, error: 'access_token é obrigatório' });
      }

      const appUrl = resolveAppUrl(req);
      const { tokens } = await validateAndSaveToken(
        String(access_token),
        refresh_token,
        Number(expires_in) || 21600,
        scope || '',
        `${appUrl}/auth/callback`
      );
      hooks?.onTokensUpdated?.();

      res.json({
        success: true,
        message: 'Token do Bling validado e configurado com sucesso!',
        status: {
          connected: true,
          expires_in: tokens.expires_in
        }
      });
    } catch (err: any) {
      res.status(401).json({ success: false, error: err.message });
    }
  });

  // 5. Connection Status (verifies token health against Bling API v3 & Firestore)
  app.get('/api/bling/status', async (req: Request, res: Response) => {
    const appUrl = resolveAppUrl(req);
    const redirectUri = `${appUrl}/auth/callback`;
    const authorizeUrl = `${BLING_AUTH_BASE}?response_type=code&client_id=${clientId}&state=${state}`;

    let tokens = loadBlingTokens();
    const fsStatus = hasFirebaseAdminEnv() ? await getBlingTokenStatusFromFirestore() : null;
    if ((!tokens || !tokens.access_token) && fsStatus?.refresh_token) {
      tokens = {
        access_token: fsStatus.access_token || '',
        refresh_token: fsStatus.refresh_token,
        expires_in: fsStatus.expires_in || 21600,
        expires_at: fsStatus.expires_at,
        token_type: fsStatus.token_type || 'Bearer',
        scope: fsStatus.scope || '',
        obtained_at: fsStatus.obtained_at || Date.now(),
      };
    }

    if (!tokens || (!tokens.access_token && !tokens.refresh_token)) {
      return res.json({
        connected: false,
        clientId,
        redirectUri,
        authorizeUrl
      });
    }

    const forceVerify = req.query.verify === 'true';
    const cacheRecent =
      !forceVerify &&
      lastVerifiedAuth &&
      lastVerifiedAuth.token === tokens.access_token &&
      Date.now() - lastVerifiedAuth.checkedAt < 120 * 1000;

    if (cacheRecent && !lastVerifiedAuth!.valid) {
      return res.json({
        connected: false,
        tokenInvalid: true,
        error: lastVerifiedAuth!.error || 'Token do Bling expirado ou inválido. Reconecte via OAuth.',
        clientId,
        redirectUri,
        authorizeUrl
      });
    }

    let rateLimitedWarning: string | undefined;
    if (!cacheRecent && !isBlingDailyQuotaExceeded()) {
      try {
        await fetchFromBling('/produtos?pagina=1&limite=1');
        tokens = loadBlingTokens() || tokens;
      } catch (verifyErr: any) {
        if (isBlingRateLimitError(verifyErr)) {
          rateLimitedWarning = verifyErr?.message || 'Limite de requisições da API do Bling atingido.';
        } else {
          return res.json({
            connected: false,
            tokenInvalid: true,
            error: verifyErr?.message || 'Token do Bling expirado ou inválido. Reconecte via OAuth.',
            clientId,
            redirectUri,
            authorizeUrl
          });
        }
      }
    } else if (isBlingDailyQuotaExceeded()) {
      rateLimitedWarning = 'Limite diário de requisições da API do Bling atingido. Catálogo operando via Firestore/cache.';
    }

    const latestFs = hasFirebaseAdminEnv() ? await getBlingTokenStatusFromFirestore() : null;
    const activeTokenData = latestFs?.access_token
      ? {
          access_token: latestFs.access_token,
          refresh_token: latestFs.refresh_token || tokens.refresh_token,
          expires_in: latestFs.expires_in || 21600,
          expires_at: latestFs.expires_at,
          scope: latestFs.scope || tokens.scope,
          obtained_at: latestFs.obtained_at || tokens.obtained_at,
        }
      : tokens;

    if (!activeTokenData || !activeTokenData.access_token) {
      return res.json({
        connected: false,
        tokenInvalid: true,
        clientId,
        redirectUri,
        authorizeUrl
      });
    }

    const expiresInMs = (activeTokenData.expires_in || 21600) * 1000;
    const expiresAt = activeTokenData.expires_at ?? (activeTokenData.obtained_at + expiresInMs);
    const isExpired = Date.now() >= expiresAt;

    res.json({
      connected: true,
      clientId,
      redirectUri,
      callbackUri: `${appUrl}/bling/callback`,
      authorizeUrl,
      scope: activeTokenData.scope,
      hasRefreshToken: Boolean(activeTokenData.refresh_token),
      isExpired,
      rateLimited: Boolean(rateLimitedWarning),
      dailyLimitReached: isBlingDailyQuotaExceeded(),
      ...(rateLimitedWarning ? { warning: rateLimitedWarning } : {}),
      expiresAt: new Date(expiresAt).toISOString(),
      obtainedAt: new Date(activeTokenData.obtained_at).toISOString()
    });
  });

  // 5b. Keep-Alive Cron Endpoint mounted on /api/bling/keep-alive & blingRouter
  blingRouter.get('/keep-alive', async (req: Request, res: Response) => {
    try {
      const cronSecret = (process.env.CRON_SECRET || '').trim();
      if (cronSecret) {
        const authHeader = (req.headers.authorization || '').trim();
        const xCron = typeof req.headers['x-cron-secret'] === 'string' ? req.headers['x-cron-secret'].trim() : '';
        const qSecret = typeof req.query.secret === 'string' ? req.query.secret.trim() : '';
        if (authHeader !== `Bearer ${cronSecret}` && xCron !== cronSecret && qSecret !== cronSecret) {
          return res.status(401).json({ ok: false, error: 'Unauthorized' });
        }
      }
      const token = await getValidBlingToken();
      return res.status(200).json({
        ok: true,
        refreshedOrValid: Boolean(token),
        checkedAt: new Date().toISOString(),
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return res.status(200).json({
        ok: false,
        error: message,
        checkedAt: new Date().toISOString(),
      });
    }
  });

  function verifySyncSecretMiddleware(req: Request, res: Response, next: NextFunction) {
    if (req.method !== 'GET' && req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed. Use GET or POST.' });
    }
    const expectedCronSecret = (process.env.CRON_SECRET || '').trim();
    if (!expectedCronSecret) {
      return res.status(500).json({
        error: 'Variável CRON_SECRET não configurada no servidor.',
      });
    }

    const querySecret = typeof req.query.secret === 'string' ? req.query.secret : '';
    const headerCron = typeof req.headers['x-cron-secret'] === 'string' ? req.headers['x-cron-secret'] : '';
    const headerAdmin = typeof req.headers['x-admin-secret'] === 'string' ? req.headers['x-admin-secret'] : '';
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const bearerSecret = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const providedSecret = querySecret || headerCron || headerAdmin || bearerSecret;

    if (!verifySyncSecret(providedSecret)) {
      return res.status(401).json({
        error: 'Não autorizado. Informe CRON_SECRET válido via header ou ?secret=.',
      });
    }
    return next();
  }

  // 5c. Automated Auto-Loop / Paginated Catalog Sync (/api/bling/sync) com Middleware de Interrupção
  blingRouter.all('/sync', verifySyncSecretMiddleware, blingAuthInterceptorMiddleware, async (req: Request, res: Response) => {
    if (req.query.verify === 'true') {
      return res.status(200).json({ authorized: true });
    }

    try {
      const hasExplicitPage = typeof req.query.pagina === 'string' && req.query.pagina.trim() !== '';
      const autoAll = req.query.all === 'true' || !hasExplicitPage;
      const forceRefresh =
        req.query.refresh === 'true' ||
        req.query.force === 'true' ||
        req.body?.refresh === true ||
        req.body?.force === true;
      const clearImages =
        req.query.clearImages === 'true' ||
        req.body?.clearImages === true;

      if (forceRefresh) {
        invalidateBlingCachedResponse('/produtos');
        invalidateBlingCachedResponse('/estoques');
        clearBlingProductsRouteCache();
      }

      if (autoAll) {
        const startPageRaw = typeof req.query.pagina === 'string' ? req.query.pagina : '1';
        const startPage = Math.max(1, parseInt(startPageRaw, 10) || 1);
        if (clearImages && startPage === 1) {
          clearImageCache(true);
        }
        const maxMsRaw = typeof req.query.maxMs === 'string' ? parseInt(req.query.maxMs, 10) : 0;
        const result = await syncAllBlingProdutosToFirestore({
          startPage,
          forceRefresh,
          maxExecutionMs: maxMsRaw > 0 ? Math.min(55000, maxMsRaw) : (process.env.VERCEL ? 7500 : 45000),
        });
        if (result.success) {
          hooks?.onCatalogSynced?.();
        }
        return res.status(200).json(result);
      }

      const pagina = Math.max(1, parseInt(String(req.query.pagina), 10) || 1);
      if (clearImages && pagina === 1) {
        clearImageCache(true);
      }
      const result = await syncBlingProdutosPageToFirestore(pagina, { forceRefresh });
      if (result.success) {
        hooks?.onCatalogSynced?.();
      }
      return res.status(200).json(result);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[Express /api/bling/sync Error]:', message);
      return res.status(500).json({ success: false, error: message });
    }
  });

  // 5d. Batch Catalog Sync (Bling API v3 -> Firestore WriteBatch) com Middleware de Interrupção
  blingRouter.all('/sync-produtos', verifySyncSecretMiddleware, blingAuthInterceptorMiddleware, async (req: Request, res: Response) => {
    if (req.query.verify === 'true') {
      return res.status(200).json({ authorized: true });
    }

    try {
      const paginaRaw = typeof req.query.pagina === 'string' ? req.query.pagina : '1';
      const pagina = Math.max(1, parseInt(paginaRaw, 10) || 1);
      const forceRefresh =
        req.query.refresh === 'true' ||
        req.query.force === 'true' ||
        req.body?.refresh === true ||
        req.body?.force === true;
      const clearImages =
        req.query.clearImages === 'true' ||
        req.body?.clearImages === true;

      if (forceRefresh) {
        invalidateBlingCachedResponse('/produtos');
        invalidateBlingCachedResponse('/estoques');
        clearBlingProductsRouteCache();
      }
      if (clearImages && pagina === 1) {
        clearImageCache(true);
      }

      const resultado = await syncBlingProdutosPageToFirestore(pagina, { forceRefresh });
      if (resultado.success) {
        hooks?.onCatalogSynced?.();
      }
      return res.status(200).json(resultado);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[Express /api/bling/sync-produtos Error]:', message);
      return res.status(500).json({ error: message });
    }
  });

  app.use('/api/bling', blingRouter);

  // 6. Fetch Products from Bling API v3 (Interceptado por blingAuthInterceptorMiddleware + cache TTL 60s + single-flight)
  app.get('/api/bling/products', blingAuthInterceptorMiddleware, async (req: Request, res: Response) => {
    const pagina = req.query.pagina ? String(req.query.pagina) : '1';
    const limiteParam = parseInt(String(req.query.limite || '100'), 10);
    const maxProducts = Math.min(10000, parseInt(String(req.query.max || '10000'), 10) || 10000);
    const includeZeroStock = req.query.includeZeroStock === 'true';
    const fetchAll = req.query.all === 'true' || req.query.todos === 'true' || limiteParam > 100 || (!req.query.pagina && !req.query.limite);
    const forceRefresh = req.query.refresh === 'true';
    const routeKey = `${pagina}:${limiteParam}:${maxProducts}:${includeZeroStock}:${fetchAll}`;

    if (forceRefresh) {
      invalidateBlingCachedResponse('/produtos');
      invalidateBlingCachedResponse('/estoques');
      cachedProductsRoute.delete(routeKey);
    }

    const cached = !forceRefresh ? cachedProductsRoute.get(routeKey) : undefined;
    if (cached && Date.now() - cached.fetchedAt < 45 * 1000) {
      return res.json({ ...cached.payload, cached: true });
    }

    try {
      let runner = !forceRefresh ? inFlightProductsRoute.get(routeKey) : undefined;
      if (!runner) {
        runner = (async () => {
          let rawProducts: any[] = [];
          if (fetchAll) {
            const seenIds = new Set<number>();
            const pushUnique = (items: any[]) => {
              for (const it of items) {
                if (it?.situacao === 'I' || it?.situacao === 'E') continue;
                if (it?.id && !seenIds.has(it.id) && rawProducts.length < maxProducts) {
                  seenIds.add(it.id);
                  rawProducts.push(it);
                }
              }
            };

            // Paginate all active products (criterio=2: Ativos) until the end (up to 10,000 items)
            for (let p = 1; p <= 100 && rawProducts.length < maxProducts; p++) {
              if (isBlingDailyQuotaExceeded()) break;
              try {
                const pageData = await fetchFromBling(`/produtos?pagina=${p}&limite=100&criterio=2`, {
                  bypassCache: forceRefresh,
                });
                const items = pageData?.data || [];
                if (items.length > 0) pushUnique(items);
                if (items.length < 100) break;
                await new Promise(resolve => setTimeout(resolve, 140));
              } catch (pageErr: any) {
                console.warn(`[Bling Products] Stopped pagination at page ${p}:`, pageErr?.message || pageErr);
                break;
              }
            }
          } else {
            const data = await fetchFromBling(`/produtos?pagina=${pagina}&limite=${limiteParam}&criterio=2`, {
              bypassCache: forceRefresh,
            });
            rawProducts = (data?.data || []).slice(0, maxProducts);
          }

          // Fetch real stock balances in chunks of 50 product IDs
          const stockMap: Record<number, number> = {};
          let stockApiSucceeded = false;
          const allIds = rawProducts.map((p: any) => p.id).filter(Boolean);
          for (let i = 0; i < allIds.length; i += 50) {
            if (isBlingDailyQuotaExceeded()) break;
            const chunk = allIds.slice(i, i + 50);
            try {
              const qs = chunk.map((id: number) => `idsProdutos[]=${id}`).join('&');
              const stockData = await fetchFromBling(`/estoques/saldos?${qs}`, {
                bypassCache: forceRefresh,
              });
              stockApiSucceeded = true;
              (stockData.data || []).forEach((item: any) => {
                const pId = item.produto?.id;
                const balance = item.saldoVirtualTotal ?? item.saldoFisicoTotal ?? item.saldoFisico ?? 0;
                if (pId) stockMap[pId] = Number(balance) || 0;
              });
              if (i + 50 < allIds.length) {
                await new Promise(resolve => setTimeout(resolve, 120));
              }
            } catch (stockErr) {
              console.warn('[Bling] Could not fetch stock balances chunk:', stockErr);
              if (isBlingRateLimitError(stockErr)) break;
            }
          }

          // Map to consistent format extracting exclusively original full-resolution Bling URLs
          const formatted = rawProducts.map((p: any) => {
            const directFullRes = extractImagesFromBlingItem(p).filter(u => !isThumbnailLikeUrl(u));
            const cachedFullRes = (getBlingImagesForProduct({
              name: p.nome,
              sku: p.codigo,
              blingId: String(p.idProdutoPai || p.id)
            }) || []).filter(u => !isThumbnailLikeUrl(u));
            const storedImages = directFullRes.length > 0 ? directFullRes : cachedFullRes;
            const realStock = stockMap[p.id] !== undefined
              ? stockMap[p.id]
              : (p.estoque?.saldoVirtualTotal ?? p.estoque?.saldoFisicoTotal ?? p.estoque?.saldoFisico ?? (stockApiSucceeded ? 0 : 0));
            const promo = getSneakerPromoPricing({ name: p.nome });
            return {
              id: `bling-${p.id}`,
              blingId: p.id,
              idProdutoPai: p.idProdutoPai || null,
              name: p.nome,
              code: p.codigo,
              sku: p.codigo,
              price: promo ? promo.price : (p.preco || 0),
              ...(promo ? { originalPrice: promo.originalPrice } : {}),
              stock: Math.max(0, Number(realStock) || 0),
              stockCount: Math.max(0, Number(realStock) || 0),
              status: p.situacao,
              format: p.formato,
              type: p.tipo,
              shortDescription: p.descricaoCurta || '',
              imageUrl: storedImages[0] || '',
              images: storedImages,
            };
          });

          const visible = formatted
            .filter((p: any) => !isProductHidden(p) && (includeZeroStock || p.stock > 0))
            .sort((a: any, b: any) => Number(b.blingId || 0) - Number(a.blingId || 0));

          // Hydrate missing full-res Bling media via GET /produtos/{id} for visible products
          if (!isBlingDailyQuotaExceeded()) {
            const detailFetchedCache = new Map<string, string[]>();
            let detailCalls = 0;
            for (const prod of visible) {
              if (prod.images.length > 0 || detailCalls >= 35 || isBlingDailyQuotaExceeded()) continue;
              const targetId = String(prod.idProdutoPai || prod.blingId || '').trim();
              if (!targetId) continue;
              if (detailFetchedCache.has(targetId)) {
                const cached = detailFetchedCache.get(targetId)!;
                if (cached.length > 0) {
                  prod.images = cached;
                  prod.imageUrl = cached[0];
                }
                continue;
              }
              detailCalls++;
              try {
                const detail = await fetchFromBling(`/produtos/${targetId}`, { bypassCache: forceRefresh });
                const fullData = detail?.data || detail;
                const fullImgs = extractImagesFromBlingItem(fullData, true).filter(u => !isThumbnailLikeUrl(u));
                detailFetchedCache.set(targetId, fullImgs);
                if (fullImgs.length > 0) {
                  recordProductImage(
                    { id: targetId, sku: fullData?.codigo || prod.sku, name: fullData?.nome || prod.name },
                    fullImgs,
                    { replaceRemoteBling: true }
                  );
                  prod.images = fullImgs;
                  prod.imageUrl = fullImgs[0];
                }
              } catch (dErr: any) {
                if (isBlingRateLimitError(dErr) || isBlingDailyQuotaExceeded()) break;
              }
            }
          }

          const payload = {
            success: true,
            count: visible.length,
            products: visible,
            rawCount: rawProducts.length
          };
          cachedProductsRoute.set(routeKey, { payload, fetchedAt: Date.now() });
          return payload;
        })().finally(() => {
          inFlightProductsRoute.delete(routeKey);
        });
        inFlightProductsRoute.set(routeKey, runner);
      }

      const result = await runner;
      res.json(result);
    } catch (err: any) {
      console.error('[Bling Products Error]:', err);
      const stale = cachedProductsRoute.get(routeKey);
      if (stale && isBlingRateLimitError(err)) {
        return res.json({ ...stale.payload, cached: true, stale: true });
      }
      const isAuthErr = String(err?.message || '').includes('401') || String(err?.message || '').includes('OAuth');
      res.status(isAuthErr ? 401 : 500).json({
        success: false,
        error: err.message || 'Falha ao buscar produtos do Bling ERP',
        connected: Boolean(loadBlingTokens())
      });
    }
  });

  // 7. Fetch Sales Orders from Bling API v3 (Interceptado; fallback local se nunca autorizado)
  app.get('/api/bling/orders', createBlingAuthMiddleware({ allowLocalFallback: true }), async (req: Request, res: Response) => {
    try {
      if (!(req as BlingAuthorizedRequest).blingAccessToken) {
        const localOrders = loadLocalBlingOrders();
        return res.json({
          success: true,
          count: localOrders.length,
          orders: localOrders
        });
      }
      const pagina = req.query.pagina || '1';
      const limite = req.query.limite || '50';

      const data = await fetchFromBling(`/pedidos/vendas?pagina=${pagina}&limite=${limite}`);
      const rawOrders = data.data || [];

      const formatted = rawOrders.map((o: any) => ({
        id: o.id,
        numero: o.numero,
        data: o.data,
        total: o.total,
        situacao: o.situacao?.valor || o.situacao?.id || 'Pendente',
        cliente: o.contato?.nome || 'Cliente Street Store',
        documento: o.contato?.numeroDocumento || '',
        itens: (o.itens || []).map((it: any) => ({
          codigo: it.codigo,
          descricao: it.descricao,
          quantidade: it.quantidade,
          valor: it.valor
        }))
      }));

      res.json({
        success: true,
        count: formatted.length,
        orders: formatted
      });
    } catch (err: any) {
      console.error('[Bling Orders Error]:', err);
      // Fallback to local stored orders
      const localOrders = loadLocalBlingOrders();
      res.json({
        success: true,
        count: localOrders.length,
        orders: localOrders
      });
    }
  });

  // 7.1 Create Sales Order in Bling ERP
  app.post('/api/bling/orders', blingAuthInterceptorMiddleware, async (req: Request, res: Response) => {
    try {
      const result = await createBlingOrder(req.body);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Falha ao criar pedido no Bling'
      });
    }
  });

  // 8. Fetch Stock Balances
  app.get('/api/bling/stock', blingAuthInterceptorMiddleware, async (_req: Request, res: Response) => {
    try {
      const data = await fetchFromBling('/estoques/saldos?pagina=1&limite=100');
      res.json({
        success: true,
        stock: data.data || []
      });
    } catch (err: any) {
      const msg = String(err?.message || '');
      const isAuthErr = msg.includes('401') || msg.includes('OAuth') || msg.includes('expirad');
      res.status(isAuthErr ? 401 : 500).json({
        success: false,
        tokenInvalid: isAuthErr,
        error: msg || 'Falha ao buscar estoque do Bling'
      });
    }
  });

  // 9. Disconnect / Logout Bling
  app.post('/api/bling/disconnect', (_req: Request, res: Response) => {
    clearBlingTokens();
    res.json({ success: true, message: 'Bling desconectado com sucesso.' });
  });
}

const LOCAL_ORDERS_FILE = path.resolve(process.env.VERCEL ? '/tmp' : process.cwd(), '.bling_orders.json');

export interface BlingOrderParams {
  numero?: string | number;
  customer: {
    name: string;
    email: string;
    cpf?: string;
    phone?: string;
  };
  shippingAddress?: {
    address: string;
    number: string;
    locality?: string;
    city: string;
    province: string;
    zipcode: string;
    complement?: string;
  };
  shippingCarrier?: string;
  shippingCost?: number;
  items: Array<{
    id?: string | number;
    name: string;
    sku?: string;
    quantity: number;
    price: number;
    selectedSize?: string;
  }>;
  total: number;
  paymentMethod: 'pix' | 'credit_card' | string;
  paymentId?: string | number;
}

export function loadLocalBlingOrders(): any[] {
  try {
    if (fs.existsSync(LOCAL_ORDERS_FILE)) {
      const raw = fs.readFileSync(LOCAL_ORDERS_FILE, 'utf-8');
      return JSON.parse(raw);
    }
  } catch (err) {
    console.warn('[Bling] Could not read local orders file:', err);
  }
  return [];
}

export function saveLocalBlingOrder(order: any): void {
  try {
    const list = loadLocalBlingOrders();
    const updated = [order, ...list.filter((o: any) => o.numero !== order.numero && o.id !== order.id)];
    fs.writeFileSync(LOCAL_ORDERS_FILE, JSON.stringify(updated.slice(0, 200), null, 2), 'utf-8');
  } catch (err) {
    console.error('[Bling] Could not save order to local store:', err);
  }
}

export const DEFAULT_BLING_STORE_ID = 206350173;

export function getBlingStoreId(): number {
  const parsed = Number(process.env.BLING_STORE_ID || DEFAULT_BLING_STORE_ID);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_BLING_STORE_ID;
}

/**
 * Creates sales order in Bling ERP (API v3 /pedidos/vendas) with local store backup
 */
export async function createBlingOrder(params: BlingOrderParams): Promise<{
  success: boolean;
  orderNumber: string;
  orderId: string | number;
  status: string;
  order: any;
  blingSynced: boolean;
  error?: string;
}> {
  const orderNumber = params.numero 
    ? String(params.numero) 
    : `ST-${Date.now().toString().slice(-6)}`;
  
  const todayStr = new Date().toISOString().split('T')[0];

  const blingPayload = {
    numero: parseInt(orderNumber.replace(/\D/g, '') || String(Date.now()).slice(-5), 10),
    numeroLoja: orderNumber,
    data: todayStr,
    dataPrevista: todayStr,
    loja: { id: getBlingStoreId() },
    contato: {
      nome: params.customer.name || 'Cliente Street Store',
      tipoPessoa: 'F',
      numeroDocumento: (params.customer.cpf || '').replace(/\D/g, ''),
      email: params.customer.email,
      telefone: (params.customer.phone || '').replace(/\D/g, '')
    },
    itens: params.items.map((it) => ({
      codigo: it.sku || `SKU-${String(it.id || 'ITEM').replace(/\D/g, '') || '01'}`,
      descricao: `${it.name}${it.selectedSize ? ` - Tam ${it.selectedSize}` : ''}`,
      quantidade: it.quantity || 1,
      valor: it.price || 139.90
    })),
    transporte: {
      transportadora: {
        nome: params.shippingCarrier || 'Melhor Envio'
      },
      etiqueta: params.shippingAddress ? {
        nome: params.customer.name || 'Cliente Street Store',
        endereco: params.shippingAddress.address || '',
        numero: params.shippingAddress.number || 'S/N',
        complemento: params.shippingAddress.complement || '',
        bairro: params.shippingAddress.locality || '',
        municipio: params.shippingAddress.city || '',
        uf: params.shippingAddress.province || 'MG',
        cep: (params.shippingAddress.zipcode || '').replace(/\D/g, '')
      } : undefined
    },
    pagamento: {
      formas: [
        {
          valor: params.total,
          formaPagamento: {
            id: 1
          }
        }
      ]
    },
    observacoes: `Street Store Oficial - Pedido #${orderNumber} | Pagamento: ${params.paymentMethod} (${params.paymentId || 'Aprovado Mercado Pago'}) | Frete: ${params.shippingCarrier || 'Melhor Envio'}`
  };

  let blingSynced = false;
  let remoteId: any = orderNumber;

  try {
    if (await ensureBlingAuthorized()) {
      console.log(`[Bling] Submitting order #${orderNumber} to Bling API v3...`);
      const res = await fetchFromBling('/pedidos/vendas', {
        method: 'POST',
        body: JSON.stringify(blingPayload)
      });
      if (res?.data?.id) {
        remoteId = res.data.id;
        blingSynced = true;
        console.log(`[Bling] Order #${orderNumber} registered successfully in Bling ERP (ID: ${remoteId})`);
      }
    }
  } catch (apiErr: any) {
    if (isBlingConflictError(apiErr)) {
      try {
        const numericOrder = parseInt(orderNumber.replace(/\D/g, ''), 10);
        const existingList = await fetchFromBling('/pedidos/vendas?pagina=1&limite=25');
        const matched = (existingList?.data || []).find(
          (o: any) =>
            String(o.numeroLoja || '') === orderNumber ||
            (Number.isFinite(numericOrder) && Number(o.numero) === numericOrder)
        );
        if (matched?.id) {
          remoteId = matched.id;
        }
        blingSynced = true;
        console.log(`[Bling] 409 Conflict tratado de forma idempotente para pedido #${orderNumber} (ID: ${remoteId}).`);
      } catch {
        blingSynced = true;
      }
    } else {
      console.warn('[Bling] Notice syncing order to remote Bling API (saved locally):', apiErr.message);
    }
  }

  const storedOrder = {
    id: remoteId,
    numero: orderNumber,
    data: todayStr,
    total: params.total,
    situacao: 'Em Aberto / Pago',
    cliente: params.customer.name,
    email: params.customer.email,
    documento: params.customer.cpf || '',
    transporte: params.shippingCarrier || 'Melhor Envio',
    rastreio: null,
    itens: params.items.map((it) => ({
      codigo: it.sku || `SKU-${it.id || 'ITEM'}`,
      descricao: `${it.name}${it.selectedSize ? ` (${it.selectedSize})` : ''}`,
      quantidade: it.quantity,
      valor: it.price
    })),
    blingSynced,
    createdAt: new Date().toISOString()
  };

  saveLocalBlingOrder(storedOrder);

  return {
    success: true,
    orderNumber,
    orderId: remoteId,
    status: 'pago',
    order: storedOrder,
    blingSynced
  };
}
