import { App, getApps, initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { defineSecret } from 'firebase-functions/params';
import * as logger from 'firebase-functions/logger';

// Credenciais protegidas via Firebase Secrets (fallback para process.env no emulador/ambiente local)
export const BLING_CLIENT_ID_SECRET = defineSecret('BLING_CLIENT_ID');
export const BLING_CLIENT_SECRET_SECRET = defineSecret('BLING_CLIENT_SECRET');

export const BLING_AUTHORIZE_URL = 'https://www.bling.com.br/Api/v3/oauth/authorize';
export const BLING_TOKEN_ENDPOINT = 'https://www.bling.com.br/Api/v3/oauth/token';
export const BLING_TOKEN_FALLBACK_ENDPOINT = 'https://api.bling.com.br/v3/oauth/token';
export const BLING_API_BASE = 'https://api.bling.com.br/v3';

const BLING_FIRESTORE_DOC = 'integrations/bling';
const PROVISIONED_DB_FALLBACK = 'ai-studio-streetstoreautor-c6d5cd06-e80e-408d-80ad-ef741184e925';
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const REFRESH_MARGIN_MS = 10 * 60 * 1000; // Renova automaticamente se faltar < 10 min para expires_at

export interface BlingFirestoreTokenDoc {
  access_token: string;
  refresh_token: string;
  expires_at: number; // Timestamp UTC em milissegundos
  expires_at_iso?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
  obtained_at?: number;
  updated_at?: string;
  refreshing_until?: number;
}

interface BlingOAuthResponse {
  access_token: string;
  refresh_token: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
  error?: string | { message?: string; description?: string };
  error_description?: string;
}

let inFlightRefreshPromise: Promise<string> | null = null;

function resolveDatabaseId(app: App): string {
  const envDb = (process.env.FIREBASE_DATABASE_ID || '').trim();
  if (envDb && envDb !== '(default)') {
    return envDb;
  }
  const projectId = (
    app.options.projectId ||
    process.env.GCLOUD_PROJECT ||
    process.env.GOOGLE_CLOUD_PROJECT ||
    process.env.FIREBASE_PROJECT_ID ||
    ''
  ).trim();
  if (projectId === 'gen-lang-client-0932917743') {
    return PROVISIONED_DB_FALLBACK;
  }
  return '(default)';
}

function getUnifiedFirestore(): Firestore {
  const app = getApps().length > 0 ? getApps()[0] : initializeApp();
  const databaseId = resolveDatabaseId(app);
  if (databaseId && databaseId !== '(default)') {
    return getFirestore(app, databaseId);
  }
  return getFirestore(app);
}

function getBlingCredentials(): { clientId: string; clientSecret: string } {
  let clientId = '';
  let clientSecret = '';

  try {
    clientId = BLING_CLIENT_ID_SECRET.value().trim();
  } catch {
    clientId = (process.env.BLING_CLIENT_ID || '').trim();
  }

  try {
    clientSecret = BLING_CLIENT_SECRET_SECRET.value().trim();
  } catch {
    clientSecret = (process.env.BLING_CLIENT_SECRET || '').trim();
  }

  if (!clientId) {
    clientId = (process.env.BLING_CLIENT_ID || '').trim();
  }
  if (!clientSecret) {
    clientSecret = (process.env.BLING_CLIENT_SECRET || '').trim();
  }

  if (!clientId || !clientSecret) {
    throw new Error(
      'Credenciais BLING_CLIENT_ID e BLING_CLIENT_SECRET não configuradas nos Secrets/variáveis de ambiente.'
    );
  }

  return { clientId, clientSecret };
}

function buildBasicAuthHeader(): string {
  const { clientId, clientSecret } = getBlingCredentials();
  const encoded = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64');
  return `Basic ${encoded}`;
}

function extractJwtExpiresAtMs(token?: string): number {
  if (!token || !token.includes('.')) return 0;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return 0;
    const payloadB64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const jsonStr = Buffer.from(payloadB64, 'base64').toString('utf8');
    const parsed = JSON.parse(jsonStr) as { exp?: unknown };
    if (typeof parsed.exp === 'number' && Number.isFinite(parsed.exp) && parsed.exp > 0) {
      return parsed.exp * 1000;
    }
  } catch {
    // Bling pode emitir token opaco
  }
  return 0;
}

function resolveExpiresAtMs(rawExpiresAt: unknown, accessToken?: string): number {
  if (typeof rawExpiresAt === 'number' && Number.isFinite(rawExpiresAt) && rawExpiresAt > 0) {
    return rawExpiresAt;
  }
  if (rawExpiresAt && typeof (rawExpiresAt as Timestamp).toMillis === 'function') {
    return (rawExpiresAt as Timestamp).toMillis();
  }
  if (typeof rawExpiresAt === 'string' && rawExpiresAt.trim()) {
    const parsed = Date.parse(rawExpiresAt);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return extractJwtExpiresAtMs(accessToken);
}

function isTokenExpiringOrExpired(accessToken: string | undefined, expiresAtMs: number): boolean {
  if (!accessToken || !accessToken.trim()) return true;
  const jwtExp = extractJwtExpiresAtMs(accessToken);
  const effectiveExpiresAt =
    expiresAtMs > 0 && jwtExp > 0 ? Math.min(expiresAtMs, jwtExp) : expiresAtMs || jwtExp;
  if (effectiveExpiresAt <= 0) return true;
  return effectiveExpiresAt - Date.now() <= REFRESH_MARGIN_MS;
}

async function postBlingTokenForm(body: URLSearchParams): Promise<{ status: number; rawText: string; ok: boolean }> {
  const headers = {
    Authorization: buildBasicAuthHeader(),
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
    'User-Agent': 'StreetStore/1.0',
  };

  let response = await fetch(BLING_TOKEN_ENDPOINT, {
    method: 'POST',
    headers,
    body: body.toString(),
  });

  if (response.status === 403) {
    response = await fetch(BLING_TOKEN_FALLBACK_ENDPOINT, {
      method: 'POST',
      headers,
      body: body.toString(),
    });
  }

  const rawText = await response.text();
  return { status: response.status, rawText, ok: response.ok };
}

/**
 * Busca o documento unificado `integrations/bling` no Firestore.
 */
async function getBlingIntegrationFromFirestore(): Promise<Partial<BlingFirestoreTokenDoc> | null> {
  const db = getUnifiedFirestore();
  const snap = await db.doc(BLING_FIRESTORE_DOC).get();
  if (!snap.exists) return null;
  return snap.data() as Partial<BlingFirestoreTokenDoc>;
}

/**
 * Sobrescreve ambos os tokens (access_token, refresh_token) e expires_at em `integrations/bling` no Firestore.
 */
async function saveBlingIntegrationToFirestore(payload: BlingOAuthResponse): Promise<{
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
}> {
  if (!payload.access_token || !payload.refresh_token) {
    throw new Error('Resposta do Bling não contém access_token e refresh_token válidos.');
  }

  const now = Date.now();
  const expiresInSec = Number(payload.expires_in) || 21600; // 6 horas padrão Bling v3
  const expiresAtMs = now + (payload.expires_in ? expiresInSec * 1000 : SIX_HOURS_MS);
  const expiresAtIso = new Date(expiresAtMs).toISOString();

  const docData: BlingFirestoreTokenDoc = {
    access_token: payload.access_token,
    refresh_token: payload.refresh_token,
    expires_at: expiresAtMs,
    expires_at_iso: expiresAtIso,
    expires_in: expiresInSec,
    token_type: payload.token_type || 'Bearer',
    scope: payload.scope || '',
    obtained_at: now,
    updated_at: new Date(now).toISOString(),
    refreshing_until: 0,
  };

  const db = getUnifiedFirestore();
  await db.doc(BLING_FIRESTORE_DOC).set(docData, { merge: false });

  logger.info('Tokens do Bling gravados no repositório unificado Firestore.', {
    doc: BLING_FIRESTORE_DOC,
    expiresAt: expiresAtIso,
  });

  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    expiresAtMs,
  };
}

/**
 * Troca o authorization code (?code=...) pelos primeiros access_token e refresh_token
 * e persiste no documento unificado `integrations/bling` do Firestore.
 */
export async function exchangeBlingAuthorizationCode(
  code: string,
  redirectUri?: string
): Promise<{ accessToken: string; refreshToken: string; expiresAtMs: number }> {
  const cleanCode = code.trim();
  if (!cleanCode) {
    throw new Error('Authorization code ausente para troca de token no Bling.');
  }

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: cleanCode,
  });

  const configuredRedirect = (process.env.BLING_REDIRECT_URI || redirectUri || '').trim();
  if (configuredRedirect) {
    body.set('redirect_uri', configuredRedirect);
  }

  const { status, rawText, ok } = await postBlingTokenForm(body);

  let json: BlingOAuthResponse;
  try {
    json = JSON.parse(rawText) as BlingOAuthResponse;
  } catch {
    throw new Error(`Resposta inválida do Bling [${status}]: ${rawText}`);
  }

  if (!ok || json.error || !json.access_token || !json.refresh_token) {
    const errMsg =
      (typeof json.error === 'object' ? json.error?.message || json.error?.description : json.error) ||
      json.error_description ||
      rawText;
    throw new Error(`Falha ao trocar authorization_code no Bling [${status}]: ${errMsg}`);
  }

  return saveBlingIntegrationToFirestore(json);
}

/**
 * Renova o par de tokens via grant_type=refresh_token com trava distribuída em `integrations/bling`.
 * Regra crítica do Bling v3: o refresh_token antigo é invalidado imediatamente,
 * portanto ambos (access_token e novo refresh_token) + expires_at são sobrescritos no Firestore.
 */
export async function refreshBlingTokens(
  currentRefreshToken: string,
  options?: { force?: boolean; failedAccessToken?: string }
): Promise<string> {
  if (inFlightRefreshPromise) {
    return inFlightRefreshPromise;
  }

  inFlightRefreshPromise = (async () => {
    const db = getUnifiedFirestore();
    const docRef = db.doc(BLING_FIRESTORE_DOC);

    let tokenToUse = currentRefreshToken.trim();
    const lockUntil = Date.now() + 15000;
    const failedToken = (options?.failedAccessToken || '').trim();

    try {
      const txResult = await db.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        if (!snap.exists) {
          return { action: 'proceed' as const, refreshToken: tokenToUse, accessToken: '' };
        }
        const data = snap.data() as Partial<BlingFirestoreTokenDoc>;
        const latestAccess = (data.access_token || '').trim();
        const latestExpires = resolveExpiresAtMs(data.expires_at, latestAccess);
        const latestRefresh = (data.refresh_token || '').trim();

        const isDifferentValidToken =
          !options?.force || (Boolean(failedToken) && latestAccess !== failedToken);

        if (latestAccess && isDifferentValidToken && !isTokenExpiringOrExpired(latestAccess, latestExpires)) {
          return { action: 'use_existing' as const, accessToken: latestAccess, refreshToken: latestRefresh };
        }

        if (typeof data.refreshing_until === 'number' && data.refreshing_until > Date.now()) {
          return { action: 'wait_peer' as const, accessToken: latestAccess, refreshToken: latestRefresh };
        }

        tx.set(docRef, { refreshing_until: lockUntil }, { merge: true });
        return {
          action: 'proceed' as const,
          accessToken: latestAccess,
          refreshToken: latestRefresh || tokenToUse,
        };
      });

      if (txResult.action === 'use_existing' && txResult.accessToken) {
        return txResult.accessToken;
      }

      if (txResult.action === 'wait_peer') {
        await new Promise((r) => setTimeout(r, 1200));
        const afterWait = await docRef.get();
        const afterData = afterWait.data() as Partial<BlingFirestoreTokenDoc> | undefined;
        const afterAccess = (afterData?.access_token || '').trim();
        const afterExpires = resolveExpiresAtMs(afterData?.expires_at, afterAccess);
        if (afterAccess && !isTokenExpiringOrExpired(afterAccess, afterExpires) && afterAccess !== failedToken) {
          return afterAccess;
        }
        if (afterData?.refresh_token) {
          tokenToUse = afterData.refresh_token.trim();
        }
      } else if (txResult.refreshToken) {
        tokenToUse = txResult.refreshToken;
      }
    } catch {
      // Continua com tokenToUse caso transação sofra contenção
    }

    if (!tokenToUse) {
      throw new Error('refresh_token ausente no documento integrations/bling.');
    }

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokenToUse,
    });

    const { status, rawText, ok } = await postBlingTokenForm(body);

    let json: BlingOAuthResponse;
    try {
      json = JSON.parse(rawText) as BlingOAuthResponse;
    } catch {
      await docRef.set({ refreshing_until: 0 }, { merge: true }).catch(() => {});
      throw new Error(`Erro ao renovar token Bling [${status}]: ${rawText}`);
    }

    if (!ok || json.error || !json.access_token || !json.refresh_token) {
      await docRef.set({ refreshing_until: 0 }, { merge: true }).catch(() => {});

      // Recupera caso outro processo (Vercel/Express) tenha acabado de rotacionar no Firestore
      const fallbackSnap = await docRef.get().catch(() => null);
      const fallbackData = fallbackSnap?.data() as Partial<BlingFirestoreTokenDoc> | undefined;
      const fallbackRefresh = (fallbackData?.refresh_token || '').trim();
      const fallbackAccess = (fallbackData?.access_token || '').trim();
      const fallbackExpires = resolveExpiresAtMs(fallbackData?.expires_at, fallbackAccess);

      if (
        fallbackAccess &&
        fallbackRefresh &&
        fallbackRefresh !== tokenToUse &&
        fallbackExpires > Date.now() &&
        fallbackAccess !== failedToken
      ) {
        return fallbackAccess;
      }

      const errMsg =
        (typeof json.error === 'object' ? json.error?.message || json.error?.description : json.error) ||
        json.error_description ||
        rawText;
      logger.error('Erro na renovação automática do token Bling.', {
        status,
        error: errMsg,
      });
      throw new Error(`Erro ao renovar token no Bling [${status}]: ${errMsg}`);
    }

    const saved = await saveBlingIntegrationToFirestore(json);
    return saved.accessToken;
  })().finally(() => {
    inFlightRefreshPromise = null;
  });

  return inFlightRefreshPromise;
}

/**
 * Lê o documento unificado `integrations/bling` no Firestore antes de qualquer chamada na API do Bling.
 * Se faltar menos de 10 minutos para o expires_at (ou se já venceu), renova automaticamente.
 */
export async function getValidBlingToken(): Promise<string> {
  const record = await getBlingIntegrationFromFirestore();
  if (!record) {
    throw new Error(
      'Documento integrations/bling não encontrado no Firestore. Realize a autorização inicial via /api/bling/callback (?code=...).'
    );
  }

  const accessToken = (record.access_token || '').trim();
  const refreshToken = (record.refresh_token || '').trim();
  const expiresAtMs = resolveExpiresAtMs(record.expires_at, accessToken);

  if (!refreshToken) {
    throw new Error('Documento integrations/bling sem refresh_token válido. Reautorize o aplicativo no Bling.');
  }

  if (isTokenExpiringOrExpired(accessToken, expiresAtMs)) {
    const remainingMs = expiresAtMs - Date.now();
    logger.info('Token do Bling próximo do vencimento (<10min) ou expirado. Renovando automaticamente...', {
      remainingSeconds: Math.round(remainingMs / 1000),
    });
    return refreshBlingTokens(refreshToken);
  }

  return accessToken;
}

/**
 * Helper HTTP para consumir endpoints da API v3 do Bling já autenticado com getValidBlingToken().
 */
export async function blingApiFetch<T = unknown>(endpoint: string, init: RequestInit = {}): Promise<T> {
  const token = await getValidBlingToken();
  const url = endpoint.startsWith('http') ? endpoint : `${BLING_API_BASE}${endpoint}`;

  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'StreetStore/1.0',
      ...(init.headers || {}),
    },
  });

  if (response.status === 401) {
    const latest = await getBlingIntegrationFromFirestore();
    const currentRefresh = (latest?.refresh_token || '').trim();
    if (currentRefresh) {
      const freshToken = await refreshBlingTokens(currentRefresh, {
        force: true,
        failedAccessToken: token,
      });
      const retryResponse = await fetch(url, {
        ...init,
        headers: {
          Authorization: `Bearer ${freshToken}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'StreetStore/1.0',
          ...(init.headers || {}),
        },
      });
      if (!retryResponse.ok) {
        const retryText = await retryResponse.text();
        throw new Error(`Bling API [${retryResponse.status}]: ${retryText}`);
      }
      return retryResponse.json() as Promise<T>;
    }
  }

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Bling API [${response.status}]: ${errText}`);
  }

  return response.json() as Promise<T>;
}
