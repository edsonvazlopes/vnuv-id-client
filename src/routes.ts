import type { VnuvIdConfig, VnuvIdProfile } from "./protocol";
import {
  buildAuthorizeUrl,
  createNonce,
  createPkcePair,
  createState,
  exchangeCodeForTokens,
  fetchVnuvIdUserinfo,
  timingSafeEqualStr,
  verifyVnuvIdLogoutToken,
  verifyVnuvIdToken,
} from "./protocol";
import { completeVnuvIdLogin, type VnuvIdAdapter, type VnuvIdLoginResult } from "./orchestrator";

/**
 * Camada de rotas: `start`, `callback` e `backchannelLogout` prontos, sobre `Request`/`Response`
 * do padrão web. Não importa nada de framework: serve a route handlers do Next.js (Node, Vercel,
 * OpenNext no Cloudflare Workers) e a qualquer runtime com a Fetch API.
 *
 * O app continua dono do que é dele: banco e sessão (adapter), a resposta depois do login
 * (`onLoginResult`), o encerramento de sessões no back-channel logout e limites de taxa (`guard`).
 */

export type VnuvIdRouteErrorCode =
  | "access_denied"
  | "invalid_request"
  | "state_mismatch"
  | "exchange_failed"
  | "email_unverified"
  /** `purpose` com `reauthenticate`: o `id_token` não comprova uma autenticação recente. */
  | "reauth_required";

export type VnuvIdRouteName = "start" | "callback" | "backchannel-logout";

export type VnuvIdLoginContext = {
  request: Request;
  /** Caminho interno, já validado, para onde a pessoa queria voltar. */
  returnTo: string;
  profile: VnuvIdProfile;
};

/**
 * Fluxo extra além do login, com a identidade do VNUV ID já verificada. Ex.: reautenticar uma
 * pessoa já logada antes de uma ação sensível (`/start?purpose=reauth`).
 */
export type VnuvIdPurpose = {
  /** Opcional: impede o início do fluxo (ex.: exige sessão local). Devolva uma Response para parar. */
  start?(request: Request): Promise<Response | null> | Response | null;
  /**
   * Exige que a pessoa se autentique de novo no VNUV ID, mesmo com a sessão SSO aberta. O
   * authorize sai com `prompt=login` e `max_age=0`, e o callback recusa (`reauth_required`) o
   * `id_token` sem `auth_time` ou com `auth_time` mais antigo que `maxAgeSeconds`. A conferência
   * do `auth_time` é a garantia: quem tirar o `prompt` da URL entra pela sessão SSO antiga e é
   * recusado.
   */
  reauthenticate?: { maxAgeSeconds: number };
  complete(ctx: VnuvIdLoginContext & { amr: string[]; authTime?: number }): Promise<Response> | Response;
};

export interface VnuvIdRoutesOptions<TUser> {
  config: VnuvIdConfig;
  /** URL absoluta do callback, idêntica à registrada no client. */
  redirectUri: string;
  /** Prefixo do cookie temporário do fluxo (ex.: "nicho" gera `nicho_vnuv_oauth`). */
  cookiePrefix: string;
  /** Caminho do cookie temporário. Padrão: o diretório das rotas, `/api/auth/vnuv-id`. */
  cookiePath?: string;
  /** Padrão: `true` quando `redirectUri` usa https. */
  secureCookies?: boolean;
  /** Destino quando não há `returnTo` válido. Padrão: "/". */
  defaultReturnTo?: string;
  /** Adapter do app. Uma instância por requisição, para guardar estado da requisição. */
  adapter(request: Request): VnuvIdAdapter<TUser> | Promise<VnuvIdAdapter<TUser>>;
  /** Monta a resposta do login: sucesso (cookie de sessão, redirect), MFA ou conta bloqueada. */
  onLoginResult(
    result: VnuvIdLoginResult<TUser>,
    ctx: VnuvIdLoginContext
  ): Promise<Response> | Response;
  /** Encerra todas as sessões locais da conta vinculada a este `sub`. */
  revokeSessionsForSubject(sub: string, request: Request): Promise<void> | void;
  /** Resposta de erro do fluxo. Padrão: redirect para `/login?error={code}`. */
  onError?(code: VnuvIdRouteErrorCode, ctx: { request: Request; error?: unknown }): Promise<Response> | Response;
  /** Limite de taxa ou outra barreira. Devolva uma Response para interromper a rota. */
  guard?(request: Request, route: VnuvIdRouteName): Promise<Response | null> | Response | null;
  purposes?: Record<string, VnuvIdPurpose>;
}

export interface VnuvIdRoutes {
  /** GET `/api/auth/vnuv-id/start?returnTo=/caminho&purpose=force-login|signup|<purpose>` */
  start(request: Request): Promise<Response>;
  /** GET `/api/auth/vnuv-id/callback` */
  callback(request: Request): Promise<Response>;
  /** POST `/api/auth/vnuv-id/backchannel-logout` (OIDC Back-Channel Logout 1.0) */
  backchannelLogout(request: Request): Promise<Response>;
}

/** Fluxo temporário guardado num único cookie httpOnly entre `start` e `callback`. */
type FlowState = { state: string; nonce: string; verifier: string; returnTo: string; purpose: string };

const FLOW_MAX_AGE_SECONDS = 600;
const BUILTIN_PURPOSES = new Set(["login", "force-login", "signup"]);
const SAFE_ORIGIN = "https://vnuv-id-client.invalid";

/**
 * Aceita só caminho interno: começa com uma barra, sem `//` nem `/\` (que o navegador trata como
 * outro host), e continua na mesma origem depois de resolvido. Qualquer outra coisa vira o padrão.
 */
export function safeReturnTo(value: string | null | undefined, fallback = "/"): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) {
    return fallback;
  }
  let destination: URL;
  try {
    destination = new URL(value, SAFE_ORIGIN);
  } catch {
    return fallback;
  }
  if (destination.origin !== SAFE_ORIGIN) return fallback;
  return `${destination.pathname}${destination.search}${destination.hash}`;
}

function encodeFlow(flow: FlowState): string {
  const bytes = new TextEncoder().encode(JSON.stringify(flow));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeFlow(value: string): FlowState | null {
  try {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const flow = JSON.parse(new TextDecoder().decode(bytes)) as Partial<FlowState>;
    if (
      typeof flow.state !== "string" ||
      typeof flow.nonce !== "string" ||
      typeof flow.verifier !== "string" ||
      typeof flow.returnTo !== "string" ||
      typeof flow.purpose !== "string"
    ) {
      return null;
    }
    return flow as FlowState;
  } catch {
    return null;
  }
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

function serializeCookie(
  name: string,
  value: string,
  opts: { path: string; secure: boolean; maxAge: number }
): string {
  const parts = [`${name}=${value}`, `Path=${opts.path}`, `Max-Age=${opts.maxAge}`, "HttpOnly", "SameSite=Lax"];
  if (opts.secure) parts.push("Secure");
  return parts.join("; ");
}

/** Redirect com cabeçalhos mutáveis; `Response.redirect` devolve cabeçalhos imutáveis. */
function redirect(location: string, status = 302): Response {
  return new Response(null, { status, headers: { Location: location, "Cache-Control": "no-store" } });
}

/** Acrescenta Set-Cookie a qualquer Response, inclusive às de cabeçalho imutável. */
function withCookie(response: Response, cookie: string): Response {
  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", cookie);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function json(body: Record<string, string>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// Tolerância para relógios fora de sincronia entre o VNUV ID e o app.
const CLOCK_SKEW_SECONDS = 60;

function isRecentAuthentication(authTime: number | undefined, maxAgeSeconds: number): boolean {
  if (authTime === undefined) return false;
  const now = Math.floor(Date.now() / 1000);
  return authTime <= now + CLOCK_SKEW_SECONDS && now - authTime <= maxAgeSeconds;
}

export function createVnuvIdRoutes<TUser>(options: VnuvIdRoutesOptions<TUser>): VnuvIdRoutes {
  const cookieName = `${options.cookiePrefix}_vnuv_oauth`;
  const cookiePath = options.cookiePath ?? "/api/auth/vnuv-id";
  const secure = options.secureCookies ?? options.redirectUri.startsWith("https://");
  const defaultReturnTo = safeReturnTo(options.defaultReturnTo, "/");
  const purposes = options.purposes ?? {};
  for (const name of Object.keys(purposes)) {
    if (BUILTIN_PURPOSES.has(name)) throw new Error(`purpose reservado pelo vnuv-id-client: ${name}`);
  }

  const clearFlowCookie = serializeCookie(cookieName, "", { path: cookiePath, secure, maxAge: 0 });

  const fail = (code: VnuvIdRouteErrorCode, request: Request, error?: unknown) =>
    options.onError
      ? options.onError(code, { request, error })
      : redirect(`/login?error=${encodeURIComponent(code)}`);

  async function start(request: Request): Promise<Response> {
    const blocked = await options.guard?.(request, "start");
    if (blocked) return blocked;

    const url = new URL(request.url);
    const requested = url.searchParams.get("purpose") ?? "login";
    const purpose = BUILTIN_PURPOSES.has(requested) || requested in purposes ? requested : "login";

    const custom = purposes[purpose];
    if (custom?.start) {
      const stop = await custom.start(request);
      if (stop) return stop;
    }

    const state = createState();
    const nonce = createNonce();
    const { verifier, challenge } = await createPkcePair();
    const returnTo = safeReturnTo(url.searchParams.get("returnTo"), defaultReturnTo);

    const authorize = new URL(
      buildAuthorizeUrl(options.config, { state, nonce, codeChallenge: challenge, redirectUri: options.redirectUri })
    );
    // force-login: depois de um "Sair" explícito, sem isso a sessão SSO do VNUV ID entra de novo
    // na hora e o "Sair" parece quebrado. signup: abre direto a tela de criar conta.
    if (purpose === "force-login") authorize.searchParams.set("prompt", "login");
    if (purpose === "signup") authorize.searchParams.set("prompt", "create");
    if (custom?.reauthenticate) {
      authorize.searchParams.set("prompt", "login");
      authorize.searchParams.set("max_age", "0");
    }

    const flow = encodeFlow({ state, nonce, verifier, returnTo, purpose });
    return withCookie(
      redirect(authorize.toString()),
      serializeCookie(cookieName, flow, { path: cookiePath, secure, maxAge: FLOW_MAX_AGE_SECONDS })
    );
  }

  async function callback(request: Request): Promise<Response> {
    const blocked = await options.guard?.(request, "callback");
    if (blocked) return blocked;

    // O cookie do fluxo é de uso único: sai em toda resposta, também nas de erro.
    const response = await handleCallback(request);
    return withCookie(response, clearFlowCookie);
  }

  async function handleCallback(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.searchParams.get("error")) return fail("access_denied", request);

    const code = url.searchParams.get("code");
    const returnedState = url.searchParams.get("state");
    if (!code || !returnedState) return fail("invalid_request", request);

    const rawFlow = readCookie(request, cookieName);
    const flow = rawFlow ? decodeFlow(rawFlow) : null;
    if (!flow || !timingSafeEqualStr(returnedState, flow.state)) return fail("state_mismatch", request);

    let profile: VnuvIdProfile;
    let amr: string[];
    let authTime: number | undefined;
    try {
      const tokens = await exchangeCodeForTokens(options.config, {
        code,
        codeVerifier: flow.verifier,
        redirectUri: options.redirectUri,
      });
      const verified = await verifyVnuvIdToken(options.config, tokens.id_token, { nonce: flow.nonce });
      amr = verified.amr;
      authTime = verified.authTime;
      // id_token não traz e-mail nem nome: vêm do /me, e o sub dos dois tem que ser o mesmo.
      profile = await fetchVnuvIdUserinfo(options.config, tokens.access_token);
      if (profile.sub !== verified.sub) throw new Error("sub do userinfo diferente do id_token");
    } catch (error) {
      return fail("exchange_failed", request, error);
    }

    if (!profile.emailVerified) return fail("email_unverified", request);

    const returnTo = safeReturnTo(flow.returnTo, defaultReturnTo);
    const custom = purposes[flow.purpose];
    if (custom) {
      if (custom.reauthenticate && !isRecentAuthentication(authTime, custom.reauthenticate.maxAgeSeconds)) {
        return fail("reauth_required", request);
      }
      return custom.complete({ request, returnTo, profile, amr, authTime });
    }

    const adapter = await options.adapter(request);
    const result = await completeVnuvIdLogin(profile, adapter, { remember: false, amr });
    return options.onLoginResult(result, { request, returnTo, profile });
  }

  async function backchannelLogout(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "invalid_request" }, 405);

    const blocked = await options.guard?.(request, "backchannel-logout");
    if (blocked) return blocked;

    let token: string | null = null;
    try {
      const value = (await request.formData()).get("logout_token");
      token = typeof value === "string" && value ? value : null;
    } catch {
      token = null;
    }
    if (!token) return json({ error: "invalid_request" }, 400);

    let sub: string | undefined;
    try {
      ({ sub } = await verifyVnuvIdLogoutToken(options.config, token));
    } catch {
      return json({ error: "invalid_request" }, 400);
    }

    // Token só com `sid`: o VNUV ID não emite hoje (P-018). Sem `sub` não há de quem encerrar.
    if (sub) {
      try {
        await options.revokeSessionsForSubject(sub, request);
      } catch {
        // OIDC Back-Channel Logout 1.0, seção 2.8: logout que falhou responde 400.
        return json({ error: "logout_failed" }, 400);
      }
    }
    return json({}, 200);
  }

  return { start, callback, backchannelLogout };
}
