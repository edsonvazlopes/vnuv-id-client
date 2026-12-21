import { createRemoteJWKSet, jwtVerify } from "jose";
import { randomBase64Url, sha256Base64Url, timingSafeEqualStr } from "./crypto-web";

export interface VnuvIdConfig {
  /** Base URL do issuer OIDC, sem barra final. Ex.: https://id.vnuv.net/api/oidc */
  issuer: string;
  clientId: string;
  clientSecret: string;
}

export type VnuvIdProfile = {
  sub: string;
  email: string;
  emailVerified: boolean;
  name?: string;
  /** Foto de perfil (claim `picture`): URL https da imagem servida pelo VNUV ID. Ausente
   *  quando a pessoa não enviou foto; aí o app mostra as iniciais em `avatarColor`. */
  picture?: string;
  /** Cor das iniciais escolhida na conta (claim `vnuv_avatar_color`), em `#RRGGBB`. */
  avatarColor?: string;
};

/** Só aceita https (ou http em localhost, para desenvolvimento): a URL vai parar num `<img>`. */
function profilePictureUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.username || url.password) return undefined;
    return url.protocol === "https:" || (url.protocol === "http:" && local) ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function avatarColorHex(value: unknown): string | undefined {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value.toUpperCase() : undefined;
}

function normalizeIssuer(issuer: string): string {
  return issuer.replace(/\/$/, "");
}

// createRemoteJWKSet guarda as chaves em memória e só refaz o fetch do JWKS
// quando encontra um kid desconhecido — cache por issuer, a nível de módulo.
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function getJwks(issuer: string) {
  const normalized = normalizeIssuer(issuer);
  let jwks = jwksCache.get(normalized);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${normalized}/jwks`));
    jwksCache.set(normalized, jwks);
  }
  return jwks;
}

export async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = randomBase64Url();
  const challenge = await sha256Base64Url(verifier);
  return { verifier, challenge };
}

export function createState(): string {
  return randomBase64Url();
}

/**
 * Valor aleatório enviado no authorize e devolvido pelo VNUV ID dentro do id_token. Amarra o
 * id_token à tentativa de login que o navegador começou (OIDC Core 1.0, seção 3.1.2.1).
 */
export function createNonce(): string {
  return randomBase64Url();
}

export function buildAuthorizeUrl(
  config: Pick<VnuvIdConfig, "issuer" | "clientId">,
  params: { state: string; codeChallenge: string; redirectUri: string; scope?: string; nonce?: string }
): string {
  const search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: params.redirectUri,
    response_type: "code",
    scope: params.scope ?? "openid email profile",
    state: params.state,
    code_challenge: params.codeChallenge,
    code_challenge_method: "S256",
  });
  if (params.nonce) search.set("nonce", params.nonce);
  return `${normalizeIssuer(config.issuer)}/auth?${search.toString()}`;
}

export async function exchangeCodeForTokens(
  config: VnuvIdConfig,
  params: { code: string; codeVerifier: string; redirectUri: string }
): Promise<{ id_token: string; access_token: string }> {
  const res = await fetch(`${normalizeIssuer(config.issuer)}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: params.code,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: params.redirectUri,
      grant_type: "authorization_code",
      code_verifier: params.codeVerifier,
    }),
  });

  if (!res.ok) {
    throw new Error(`VNUV ID token exchange failed: ${res.status}`);
  }

  const data = (await res.json()) as { id_token?: string; access_token?: string };
  if (!data.id_token || !data.access_token) {
    throw new Error("VNUV ID token exchange response missing id_token/access_token");
  }

  return { id_token: data.id_token, access_token: data.access_token };
}

// Só confirma que o id_token é autêntico (assinatura/issuer/audience) e extrai o `sub` — o
// oidc-provider, seguindo a spec OIDC à risca, não embute email/name no id_token do fluxo
// authorization_code (isso é só pros claims "essenciais": sub/iss/aud/exp). Os dados de perfil
// pedidos via scope (email, name) só vêm mesmo do /userinfo (fetchVnuvIdUserinfo).
// Com `opts.nonce`, o id_token precisa trazer o mesmo nonce enviado no authorize.
export async function verifyVnuvIdToken(
  config: Pick<VnuvIdConfig, "issuer" | "clientId">,
  idToken: string,
  opts: { nonce?: string } = {}
): Promise<{ sub: string; amr: string[]; authTime?: number }> {
  const { payload } = await jwtVerify(idToken, getJwks(config.issuer), {
    issuer: normalizeIssuer(config.issuer),
    audience: config.clientId,
  });

  const sub = payload.sub;
  if (!sub) {
    throw new Error("VNUV ID token missing sub claim");
  }

  if (opts.nonce !== undefined) {
    const nonce = payload.nonce;
    if (typeof nonce !== "string" || !timingSafeEqualStr(nonce, opts.nonce)) {
      throw new Error("VNUV ID token com nonce ausente ou diferente do enviado no authorize");
    }
  }

  // `amr` (RFC 8176) — métodos usados na autenticação desta sessão no VNUV ID
  // (ex.: ["pwd", "otp"]). Ausente em tokens de versões antigas do IdP.
  const amr = Array.isArray(payload.amr)
    ? payload.amr.filter((m): m is string => typeof m === "string")
    : [];

  // `auth_time` (OIDC Core, seção 2): quando a pessoa digitou a credencial no VNUV ID. O
  // oidc-provider só o inclui quando o authorize pede `max_age` (ver `reauthenticate` nas rotas).
  const authTime = typeof payload.auth_time === "number" ? payload.auth_time : undefined;

  return authTime === undefined ? { sub, amr } : { sub, amr, authTime };
}

/** Métodos de `amr` (RFC 8176) que contam como segundo fator. */
const SECOND_FACTOR_AMR = new Set(["otp", "mfa", "hwk", "swk", "sms", "fpt", "face", "iris"]);

/** O VNUV ID já exigiu segundo fator nesta autenticação? */
export function idpUsedSecondFactor(amr: readonly string[] | undefined): boolean {
  return (amr ?? []).some((m) => SECOND_FACTOR_AMR.has(m));
}

const BACKCHANNEL_LOGOUT_EVENT = "http://schemas.openid.net/event/backchannel-logout";

/**
 * Valida um Logout Token de OIDC Back-Channel Logout 1.0 enviado pelo VNUV ID ao
 * `backchannel_logout_uri` do app: assinatura, issuer, audience, `iat`, evento de logout,
 * presença de `sub` e/ou `sid` e ausência de `nonce`. Devolve quem deve ser deslogado.
 */
export async function verifyVnuvIdLogoutToken(
  config: Pick<VnuvIdConfig, "issuer" | "clientId">,
  logoutToken: string
): Promise<{ sub?: string; sid?: string }> {
  const { payload } = await jwtVerify(logoutToken, getJwks(config.issuer), {
    issuer: normalizeIssuer(config.issuer),
    audience: config.clientId,
    requiredClaims: ["iat"],
    maxTokenAge: "5m",
  });

  const events = payload.events as Record<string, unknown> | undefined;
  if (!events || typeof events !== "object" || !(BACKCHANNEL_LOGOUT_EVENT in events)) {
    throw new Error("VNUV ID logout token sem o evento de back-channel logout");
  }
  if ("nonce" in payload) {
    throw new Error("VNUV ID logout token não pode conter nonce");
  }

  const sub = typeof payload.sub === "string" ? payload.sub : undefined;
  const sid = typeof payload.sid === "string" ? payload.sid : undefined;
  if (!sub && !sid) {
    throw new Error("VNUV ID logout token sem sub nem sid");
  }
  return { sub, sid };
}

export async function fetchVnuvIdUserinfo(
  config: Pick<VnuvIdConfig, "issuer">,
  accessToken: string
): Promise<VnuvIdProfile> {
  const res = await fetch(`${normalizeIssuer(config.issuer)}/me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!res.ok) {
    throw new Error(`VNUV ID userinfo request failed: ${res.status}`);
  }

  const data = (await res.json()) as {
    sub?: string;
    email?: string;
    email_verified?: boolean;
    name?: string;
    picture?: unknown;
    vnuv_avatar_color?: unknown;
  };

  if (!data.sub || !data.email) {
    throw new Error("VNUV ID userinfo missing sub/email");
  }

  const picture = profilePictureUrl(data.picture);
  const avatarColor = avatarColorHex(data.vnuv_avatar_color);

  return {
    sub: data.sub,
    email: data.email.trim().toLowerCase(),
    emailVerified: data.email_verified === true,
    name: data.name,
    ...(picture ? { picture } : {}),
    ...(avatarColor ? { avatarColor } : {}),
  };
}

export { timingSafeEqualStr } from "./crypto-web";
