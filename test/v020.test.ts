import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import {
  idpUsedSecondFactor,
  verifyVnuvIdLogoutToken,
  verifyVnuvIdToken,
} from "../src/protocol.js";
import { completeVnuvIdLogin, type VnuvIdAdapter } from "../src/orchestrator.js";

// Issuer único por arquivo: o cache de JWKS é por issuer, a nível de módulo.
const config = { issuer: "https://id.test.vnuv/api/oidc", clientId: "cli_test" };
let privateKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey as CryptoKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL) => {
      if (String(url).endsWith("/jwks")) {
        return new Response(JSON.stringify({ keys: [jwk] }), {
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    })
  );
});

afterEach(() => vi.clearAllMocks());

function sign(claims: Record<string, unknown>, opts: { aud?: string; iat?: number } = {}) {
  const jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(config.issuer)
    .setAudience(opts.aud ?? config.clientId);
  if (opts.iat !== undefined) jwt.setIssuedAt(opts.iat);
  else jwt.setIssuedAt();
  return jwt.sign(privateKey);
}

const LOGOUT_EVENTS = { "http://schemas.openid.net/event/backchannel-logout": {} };

describe("verifyVnuvIdToken — amr", () => {
  it("devolve amr quando o IdP informa", async () => {
    const token = await sign({ sub: "s1", amr: ["pwd", "otp"] });
    await expect(verifyVnuvIdToken(config, token)).resolves.toEqual({ sub: "s1", amr: ["pwd", "otp"] });
  });

  it("devolve amr vazio em tokens antigos", async () => {
    const token = await sign({ sub: "s1" });
    await expect(verifyVnuvIdToken(config, token)).resolves.toEqual({ sub: "s1", amr: [] });
  });
});

describe("verifyVnuvIdToken — auth_time", () => {
  it("devolve authTime quando o IdP informa", async () => {
    const token = await sign({ sub: "s1", auth_time: 1_800_000_000 });
    await expect(verifyVnuvIdToken(config, token)).resolves.toEqual({ sub: "s1", amr: [], authTime: 1_800_000_000 });
  });

  it("ignora auth_time que não é número", async () => {
    const token = await sign({ sub: "s1", auth_time: "ontem" });
    await expect(verifyVnuvIdToken(config, token)).resolves.toEqual({ sub: "s1", amr: [] });
  });
});

describe("verifyVnuvIdToken — nonce", () => {
  it("aceita o nonce igual ao enviado", async () => {
    const token = await sign({ sub: "s1", nonce: "n1" });
    await expect(verifyVnuvIdToken(config, token, { nonce: "n1" })).resolves.toMatchObject({ sub: "s1" });
  });

  it("recusa nonce diferente ou ausente quando esperado", async () => {
    const other = await sign({ sub: "s1", nonce: "outro" });
    await expect(verifyVnuvIdToken(config, other, { nonce: "n1" })).rejects.toThrow(/nonce/);
    const missing = await sign({ sub: "s1" });
    await expect(verifyVnuvIdToken(config, missing, { nonce: "n1" })).rejects.toThrow(/nonce/);
  });

  it("sem nonce esperado, não confere (chamadas avulsas antigas)", async () => {
    const token = await sign({ sub: "s1", nonce: "qualquer" });
    await expect(verifyVnuvIdToken(config, token)).resolves.toMatchObject({ sub: "s1" });
  });
});

describe("idpUsedSecondFactor", () => {
  it("reconhece segundo fator", () => {
    expect(idpUsedSecondFactor(["pwd", "otp"])).toBe(true);
    expect(idpUsedSecondFactor(["pwd"])).toBe(false);
    expect(idpUsedSecondFactor(undefined)).toBe(false);
  });
});

describe("verifyVnuvIdLogoutToken", () => {
  it("aceita logout token válido", async () => {
    const token = await sign({ sub: "s1", sid: "sid-1", events: LOGOUT_EVENTS, jti: "j1" });
    await expect(verifyVnuvIdLogoutToken(config, token)).resolves.toEqual({ sub: "s1", sid: "sid-1" });
  });

  it("rejeita token sem o evento de logout (ex.: um id_token comum)", async () => {
    const token = await sign({ sub: "s1" });
    await expect(verifyVnuvIdLogoutToken(config, token)).rejects.toThrow(/evento/);
  });

  it("rejeita token com nonce", async () => {
    const token = await sign({ sub: "s1", nonce: "n", events: LOGOUT_EVENTS });
    await expect(verifyVnuvIdLogoutToken(config, token)).rejects.toThrow(/nonce/);
  });

  it("rejeita token sem sub nem sid", async () => {
    const token = await sign({ events: LOGOUT_EVENTS });
    await expect(verifyVnuvIdLogoutToken(config, token)).rejects.toThrow(/sub nem sid/);
  });

  it("rejeita token de outro client", async () => {
    const token = await sign({ sub: "s1", events: LOGOUT_EVENTS }, { aud: "cli_outro" });
    await expect(verifyVnuvIdLogoutToken(config, token)).rejects.toThrow();
  });

  it("rejeita token velho", async () => {
    const token = await sign({ sub: "s1", events: LOGOUT_EVENTS }, { iat: Math.floor(Date.now() / 1000) - 3600 });
    await expect(verifyVnuvIdLogoutToken(config, token)).rejects.toThrow();
  });
});

type U = { id: string; email: string; name: string | null; mfa: boolean };

function adapterWith(user: U, overrides: Partial<VnuvIdAdapter<U>> = {}): VnuvIdAdapter<U> {
  return {
    findExternalIdentity: async () => ({ userId: user.id }),
    findUserById: async () => user,
    findUserByEmail: async () => null,
    createExternalIdentity: async () => {},
    createUserWithExternalIdentity: async () => user,
    markUserEmailVerified: async () => {},
    isUserEmailVerified: () => true,
    hasExternalIdentity: () => false,
    discardLocalCredentials: async () => {},
    isAccountLocked: () => false,
    getMfaRequirement: (u, ctx) => (u.mfa && !ctx.idpSecondFactor ? { challengeToken: "c" } : null),
    createSession: async () => {},
    ...overrides,
  };
}

const profile = { sub: "s1", email: "novo@example.com", emailVerified: true, name: "Pessoa" };

describe("completeVnuvIdLogin — v0.2", () => {
  it("passa idpSecondFactor ao adapter (adapter dispensa o MFA local)", async () => {
    const user: U = { id: "u1", email: "novo@example.com", name: null, mfa: true };
    const spy = vi.fn((_u: U, ctx: { idpSecondFactor: boolean }) => (ctx.idpSecondFactor ? null : { challengeToken: "c" }));
    const a = adapterWith(user, { getMfaRequirement: spy });

    await expect(completeVnuvIdLogin(profile, a, { amr: ["pwd", "otp"] })).resolves.toMatchObject({ ok: true });
    expect(spy).toHaveBeenLastCalledWith(user, { idpSecondFactor: true });

    await expect(completeVnuvIdLogin(profile, a, { amr: ["pwd"] })).resolves.toMatchObject({ ok: false, code: "MFA_REQUIRED" });
    expect(spy).toHaveBeenLastCalledWith(user, { idpSecondFactor: false });
  });

  it("chama syncProfile e usa o usuário devolvido", async () => {
    const user: U = { id: "u1", email: "velho@example.com", name: null, mfa: false };
    const synced: U = { ...user, email: "novo@example.com", name: "Pessoa" };
    const syncProfile = vi.fn(async () => synced);
    const result = await completeVnuvIdLogin(profile, adapterWith(user, { syncProfile }));
    expect(syncProfile).toHaveBeenCalledWith(user, profile);
    expect(result).toMatchObject({ ok: true, user: synced });
  });

  it("syncProfile que falha não bloqueia o login", async () => {
    const user: U = { id: "u1", email: "x@example.com", name: null, mfa: false };
    const result = await completeVnuvIdLogin(
      profile,
      adapterWith(user, { syncProfile: async () => { throw new Error("db"); } })
    );
    expect(result).toMatchObject({ ok: true, user });
  });
});
