import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { createVnuvIdRoutes, safeReturnTo, type VnuvIdRoutesOptions } from "../src/routes.js";
import type { VnuvIdAdapter } from "../src/orchestrator.js";

// Issuer único por arquivo: o cache de JWKS é por issuer, a nível de módulo.
const config = { issuer: "https://id.routes.test/api/oidc", clientId: "cli_routes", clientSecret: "s" };
const redirectUri = "https://app.test/api/auth/vnuv-id/callback";
const LOGOUT_EVENTS = { "http://schemas.openid.net/event/backchannel-logout": {} };

let privateKey: CryptoKey;
let userinfo: Record<string, unknown>;
let idTokenClaims: Record<string, unknown>;
let tokenStatus: number;

function sign(claims: Record<string, unknown>) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(config.issuer)
    .setAudience(config.clientId)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey as CryptoKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith("/jwks")) return Response.json({ keys: [jwk] });
      if (u.endsWith("/token")) {
        if (tokenStatus !== 200) return new Response("bad", { status: tokenStatus });
        return Response.json({ id_token: await sign(idTokenClaims), access_token: "at" });
      }
      if (u.endsWith("/me")) return Response.json(userinfo);
      return new Response("not found", { status: 404 });
    })
  );
});

beforeEach(() => {
  userinfo = { sub: "sub-1", email: "pessoa@example.com", email_verified: true, name: "Pessoa" };
  idTokenClaims = { sub: "sub-1", amr: ["pwd"] };
  tokenStatus = 200;
});

type U = { id: string; email: string };

function memoryAdapter(): VnuvIdAdapter<U> & { sessions: string[] } {
  const users = new Map<string, U>();
  const identities = new Map<string, string>();
  const sessions: string[] = [];
  return {
    sessions,
    findExternalIdentity: async (sub) => (identities.has(sub) ? { userId: identities.get(sub)! } : null),
    findUserById: async (id) => users.get(id) ?? null,
    findUserByEmail: async (email) => [...users.values()].find((u) => u.email === email) ?? null,
    createExternalIdentity: async (u, sub) => void identities.set(sub, u.id),
    createUserWithExternalIdentity: async (email, sub) => {
      const u = { id: `u${users.size + 1}`, email };
      users.set(u.id, u);
      identities.set(sub, u.id);
      return u;
    },
    markUserEmailVerified: async () => {},
    isUserEmailVerified: () => true,
    hasExternalIdentity: () => false,
    discardLocalCredentials: async () => {},
    isAccountLocked: () => false,
    getMfaRequirement: () => null,
    createSession: async (u) => void sessions.push(u.id),
  };
}

function setup(overrides: Partial<VnuvIdRoutesOptions<U>> = {}) {
  const adapter = memoryAdapter();
  const revoked: string[] = [];
  const routes = createVnuvIdRoutes<U>({
    config,
    redirectUri,
    cookiePrefix: "app",
    adapter: () => adapter,
    onLoginResult: (result, ctx) =>
      result.ok
        ? new Response(null, { status: 302, headers: { Location: ctx.returnTo } })
        : new Response(null, { status: 302, headers: { Location: `/login?error=${result.code}` } }),
    revokeSessionsForSubject: (sub) => void revoked.push(sub),
    ...overrides,
  });
  return { routes, adapter, revoked };
}

/** Roda o start e devolve o state e o cookie do fluxo, como o navegador guardaria. */
async function begin(routes: ReturnType<typeof setup>["routes"], query = "") {
  const res = await routes.start(new Request(`https://app.test/api/auth/vnuv-id/start${query}`));
  const authorize = new URL(res.headers.get("Location")!);
  const cookie = res.headers.get("Set-Cookie")!;
  // O VNUV ID devolve no id_token o nonce recebido no authorize.
  idTokenClaims = { ...idTokenClaims, nonce: authorize.searchParams.get("nonce") };
  return { res, authorize, state: authorize.searchParams.get("state")!, cookie: cookie.split(";")[0] ?? "" };
}

function callbackRequest(state: string, cookie: string | null, extra = "") {
  return new Request(`https://app.test/api/auth/vnuv-id/callback?code=c1&state=${state}${extra}`, {
    headers: cookie ? { cookie } : {},
  });
}

describe("safeReturnTo", () => {
  it.each([
    ["/c/123?x=1#y", "/c/123?x=1#y"],
    ["https://evil.test/", "/"],
    ["//evil.test/", "/"],
    ["/\\evil.test", "/"],
    ["javascript:alert(1)", "/"],
    ["", "/"],
    [null, "/"],
  ])("%s → %s", (input, expected) => {
    expect(safeReturnTo(input as string | null)).toBe(expected);
  });
});

describe("start", () => {
  it("redireciona ao authorize com PKCE S256 e grava o fluxo num cookie httpOnly de uso curto", async () => {
    const { routes } = setup();
    const { res, authorize } = await begin(routes);
    expect(res.status).toBe(302);
    expect(authorize.origin + authorize.pathname).toBe(`${config.issuer}/auth`);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("redirect_uri")).toBe(redirectUri);
    expect(authorize.searchParams.get("prompt")).toBeNull();
    const cookie = res.headers.get("Set-Cookie")!;
    expect(cookie).toMatch(/^app_vnuv_oauth=/);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("Path=/api/auth/vnuv-id");
    expect(cookie).toContain("Max-Age=600");
  });

  it("purpose=force-login pede prompt=login; purpose=signup pede prompt=create", async () => {
    const { routes } = setup();
    expect((await begin(routes, "?purpose=force-login")).authorize.searchParams.get("prompt")).toBe("login");
    expect((await begin(routes, "?purpose=signup")).authorize.searchParams.get("prompt")).toBe("create");
  });

  it("o guard interrompe a rota", async () => {
    const { routes } = setup({ guard: () => new Response("limite", { status: 429 }) });
    const res = await routes.start(new Request("https://app.test/api/auth/vnuv-id/start"));
    expect(res.status).toBe(429);
  });

  it("recusa purpose personalizado com nome reservado", () => {
    expect(() => setup({ purposes: { login: { complete: () => new Response() } } })).toThrow(/reservado/);
  });
});

describe("callback", () => {
  it("conclui o login, volta ao returnTo validado e apaga o cookie do fluxo", async () => {
    const { routes, adapter } = setup();
    const { state, cookie } = await begin(routes, "?returnTo=/c/42");
    const res = await routes.callback(callbackRequest(state, cookie));
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/c/42");
    expect(adapter.sessions).toEqual(["u1"]);
    expect(res.headers.get("Set-Cookie")).toMatch(/^app_vnuv_oauth=; .*Max-Age=0/);
  });

  it("descarta returnTo externo guardado no início", async () => {
    const { routes } = setup();
    const { state, cookie } = await begin(routes, "?returnTo=//evil.test");
    const res = await routes.callback(callbackRequest(state, cookie));
    expect(res.headers.get("Location")).toBe("/");
  });

  it("state diferente ou cookie ausente: state_mismatch, sem trocar o code", async () => {
    const { routes, adapter } = setup();
    const { cookie } = await begin(routes);
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockClear();

    const wrong = await routes.callback(callbackRequest("outro", cookie));
    expect(wrong.headers.get("Location")).toBe("/login?error=state_mismatch");
    const missing = await routes.callback(callbackRequest("x", null));
    expect(missing.headers.get("Location")).toBe("/login?error=state_mismatch");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(adapter.sessions).toEqual([]);
    expect(wrong.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });

  it("erro devolvido pelo VNUV ID vira access_denied", async () => {
    const { routes } = setup();
    const { state, cookie } = await begin(routes);
    const res = await routes.callback(callbackRequest(state, cookie, "&error=access_denied"));
    expect(res.headers.get("Location")).toBe("/login?error=access_denied");
  });

  it("falha na troca do code vira exchange_failed e o onError recebe o erro", async () => {
    tokenStatus = 400;
    const onError = vi.fn((code: string, _ctx: { request: Request; error?: unknown }) => new Response(code, { status: 400 }));
    const { routes } = setup({ onError });
    const { state, cookie } = await begin(routes);
    const res = await routes.callback(callbackRequest(state, cookie));
    expect(await res.text()).toBe("exchange_failed");
    expect(onError.mock.calls[0]?.[1].error).toBeInstanceOf(Error);
  });

  it("id_token com nonce diferente do enviado: exchange_failed, sem sessão", async () => {
    const { routes, adapter } = setup();
    const { state, cookie, authorize } = await begin(routes);
    expect(authorize.searchParams.get("nonce")).toBeTruthy();
    idTokenClaims = { ...idTokenClaims, nonce: "nonce-de-outra-tentativa" };
    const res = await routes.callback(callbackRequest(state, cookie));
    expect(res.headers.get("Location")).toBe("/login?error=exchange_failed");
    expect(adapter.sessions).toEqual([]);
  });

  it("cookie de fluxo sem nonce (gravado antes da v0.7.0): state_mismatch", async () => {
    const { routes } = setup();
    const { state } = await begin(routes);
    const legacy = btoa(JSON.stringify({ state, verifier: "v", returnTo: "/", purpose: "login" }))
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const res = await routes.callback(callbackRequest(state, `app_vnuv_oauth=${legacy}`));
    expect(res.headers.get("Location")).toBe("/login?error=state_mismatch");
  });

  it("sub do userinfo diferente do id_token: exchange_failed", async () => {
    userinfo = { ...userinfo, sub: "outra-pessoa" };
    const { routes, adapter } = setup();
    const { state, cookie } = await begin(routes);
    const res = await routes.callback(callbackRequest(state, cookie));
    expect(res.headers.get("Location")).toBe("/login?error=exchange_failed");
    expect(adapter.sessions).toEqual([]);
  });

  it("e-mail não verificado no VNUV ID: email_unverified", async () => {
    userinfo = { ...userinfo, email_verified: false };
    const { routes, adapter } = setup();
    const { state, cookie } = await begin(routes);
    const res = await routes.callback(callbackRequest(state, cookie));
    expect(res.headers.get("Location")).toBe("/login?error=email_unverified");
    expect(adapter.sessions).toEqual([]);
  });

  it("purpose personalizado recebe a identidade verificada em vez do login", async () => {
    const complete = vi.fn((_ctx: { profile: { sub: string }; amr: string[] }) => new Response("reauth ok"));
    const { routes, adapter } = setup({ purposes: { reauth: { complete } } });
    const { state, cookie } = await begin(routes, "?purpose=reauth");
    const res = await routes.callback(callbackRequest(state, cookie));
    expect(await res.text()).toBe("reauth ok");
    expect(complete.mock.calls[0]?.[0]).toMatchObject({ profile: { sub: "sub-1" }, amr: ["pwd"] });
    expect(adapter.sessions).toEqual([]);
    expect(res.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });

  describe("purpose com reauthenticate", () => {
    const now = () => Math.floor(Date.now() / 1000);

    function reauthSetup() {
      const complete = vi.fn((_ctx: { authTime?: number }) => new Response("reauth ok"));
      const { routes } = setup({ purposes: { reauth: { reauthenticate: { maxAgeSeconds: 300 }, complete } } });
      return { routes, complete };
    }

    it("pede prompt=login e max_age=0 no authorize", async () => {
      const { routes } = reauthSetup();
      const { authorize } = await begin(routes, "?purpose=reauth");
      expect(authorize.searchParams.get("prompt")).toBe("login");
      expect(authorize.searchParams.get("max_age")).toBe("0");
    });

    it("aceita auth_time recente e o entrega ao complete", async () => {
      const { routes, complete } = reauthSetup();
      const { state, cookie } = await begin(routes, "?purpose=reauth");
      const authTime = now() - 10;
      idTokenClaims = { ...idTokenClaims, auth_time: authTime };
      const res = await routes.callback(callbackRequest(state, cookie));
      expect(await res.text()).toBe("reauth ok");
      expect(complete.mock.calls[0]?.[0]).toMatchObject({ authTime });
    });

    it.each([
      ["sem auth_time (prompt tirado da URL, sessão SSO)", undefined],
      ["auth_time antigo", -3600],
      ["auth_time no futuro além da tolerância", 600],
    ])("recusa %s com reauth_required", async (_label, offset) => {
      const { routes, complete } = reauthSetup();
      const { state, cookie } = await begin(routes, "?purpose=reauth");
      if (offset !== undefined) idTokenClaims = { ...idTokenClaims, auth_time: now() + offset };
      const res = await routes.callback(callbackRequest(state, cookie));
      expect(res.headers.get("Location")).toBe("/login?error=reauth_required");
      expect(complete).not.toHaveBeenCalled();
      expect(res.headers.get("Set-Cookie")).toContain("Max-Age=0");
    });

    it("purpose sem reauthenticate não muda o authorize nem confere auth_time", async () => {
      const complete = vi.fn(() => new Response("ok"));
      const { routes } = setup({ purposes: { outro: { complete } } });
      const { authorize, state, cookie } = await begin(routes, "?purpose=outro");
      expect(authorize.searchParams.get("prompt")).toBeNull();
      expect(authorize.searchParams.get("max_age")).toBeNull();
      await routes.callback(callbackRequest(state, cookie));
      expect(complete).toHaveBeenCalled();
    });
  });

  it("purpose desconhecido no start cai no login comum", async () => {
    const { routes, adapter } = setup();
    const { state, cookie } = await begin(routes, "?purpose=qualquer");
    await routes.callback(callbackRequest(state, cookie));
    expect(adapter.sessions).toEqual(["u1"]);
  });

  it("aceita resposta de cabeçalho imutável vinda do app", async () => {
    const { routes } = setup({ onLoginResult: () => Response.redirect("https://app.test/c", 302) });
    const { state, cookie } = await begin(routes);
    const res = await routes.callback(callbackRequest(state, cookie));
    expect(res.headers.get("Location")).toBe("https://app.test/c");
    expect(res.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });
});

describe("backchannelLogout", () => {
  function post(body: Record<string, string>) {
    return new Request("https://app.test/api/auth/vnuv-id/backchannel-logout", {
      method: "POST",
      body: new URLSearchParams(body),
    });
  }

  it("encerra as sessões do sub e responde 200 sem cache", async () => {
    const { routes, revoked } = setup();
    const token = await sign({ sub: "sub-1", events: LOGOUT_EVENTS, jti: "j1" });
    const res = await routes.backchannelLogout(post({ logout_token: token }));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(revoked).toEqual(["sub-1"]);
  });

  it("token inválido ou ausente: 400 sem encerrar nada", async () => {
    const { routes, revoked } = setup();
    const idToken = await sign({ sub: "sub-1" });
    expect((await routes.backchannelLogout(post({ logout_token: idToken }))).status).toBe(400);
    expect((await routes.backchannelLogout(post({}))).status).toBe(400);
    expect(revoked).toEqual([]);
  });

  it("falha ao encerrar sessões responde 400 (logout_failed)", async () => {
    const { routes } = setup({
      revokeSessionsForSubject: () => {
        throw new Error("banco fora");
      },
    });
    const token = await sign({ sub: "sub-1", events: LOGOUT_EVENTS, jti: "j2" });
    const res = await routes.backchannelLogout(post({ logout_token: token }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "logout_failed" });
  });

  it("recusa GET", async () => {
    const { routes } = setup();
    const res = await routes.backchannelLogout(new Request("https://app.test/api/auth/vnuv-id/backchannel-logout"));
    expect(res.status).toBe(405);
  });
});
