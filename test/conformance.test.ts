import { describe, expect, it } from "vitest";
import { checkVnuvIdAdapterConformance, type VnuvIdConformanceHarness } from "../src/conformance.js";
import type { VnuvIdAdapter } from "../src/orchestrator.js";

type U = { id: string; email: string; verified: boolean; password: string | null; locked: boolean };

/** Banco em memória com um adapter configurável para simular adapters corretos e defeituosos. */
function harnessWith(opts: { discardWorks?: boolean; reportsVerified?: (u: U) => boolean } = {}) {
  const users = new Map<string, U>();
  const identities = new Map<string, string>();
  const sessions: string[] = [];
  let n = 0;
  const seed = (email: string, verified: boolean, locked = false) => {
    const u: U = { id: `u${++n}`, email, verified, password: "hash", locked };
    users.set(u.id, u);
    return Promise.resolve(u);
  };
  const adapter: VnuvIdAdapter<U> = {
    findExternalIdentity: async (sub) => (identities.has(sub) ? { userId: identities.get(sub)! } : null),
    findUserById: async (id) => users.get(id) ?? null,
    findUserByEmail: async (email) => [...users.values()].find((u) => u.email === email) ?? null,
    createExternalIdentity: async (u, sub) => void identities.set(sub, u.id),
    createUserWithExternalIdentity: async (email, sub) => {
      const u: U = { id: `u${++n}`, email, verified: true, password: null, locked: false };
      users.set(u.id, u);
      identities.set(sub, u.id);
      return u;
    },
    markUserEmailVerified: async (u) => void (u.verified = true),
    hasExternalIdentity: (u) => [...identities.values()].includes(u.id),
    isUserEmailVerified: (u) => (opts.reportsVerified ?? ((x: U) => x.verified))(u),
    discardLocalCredentials: async (u) => {
      if (opts.discardWorks !== false) u.password = null;
    },
    isAccountLocked: (u) => u.locked,
    getMfaRequirement: () => null,
    createSession: async (u) => void sessions.push(u.id),
  };
  const harness: VnuvIdConformanceHarness<U> = {
    createAdapter: () => adapter,
    uniqueEmail: (tag) => `${tag}-${Math.random().toString(36).slice(2)}@test.invalid`,
    seedVerifiedUser: (e) => seed(e, true),
    seedUnverifiedUserWithCredentials: (e) => seed(e, false),
    seedLockedUser: (e) => seed(e, true, true),
    userId: (u) => u.id,
    hasLocalCredentials: async (id) => users.get(id)?.password != null,
    countSessions: async (id) => sessions.filter((s) => s === id).length,
    countUsersByEmail: async (e) => [...users.values()].filter((u) => u.email === e).length,
  };
  return harness;
}

describe("checkVnuvIdAdapterConformance", () => {
  it("adapter correto passa sem falhas", async () => {
    expect(await checkVnuvIdAdapterConformance(harnessWith())).toEqual([]);
  });

  it("acusa adapter que não descarta as credenciais", async () => {
    const failures = await checkVnuvIdAdapterConformance(harnessWith({ discardWorks: false }));
    expect(failures).toEqual([
      expect.objectContaining({ scenario: expect.stringContaining("não verificada") }),
    ]);
  });

  it("acusa adapter que diz que toda conta é verificada", async () => {
    const failures = await checkVnuvIdAdapterConformance(harnessWith({ reportsVerified: () => true }));
    expect(failures.map((f) => f.problem)).toContain(
      "isUserEmailVerified devolveu true para conta não verificada"
    );
  });
});

describe("checkVnuvIdAdapterConformance — app sem e-mail guardado", () => {
  /** Adapter de app que identifica a conta só por sub: findUserByEmail nunca acha nada. */
  function noEmailHarness(opts: { linksByEmail?: boolean } = {}): VnuvIdConformanceHarness<U> {
    const base = harnessWith();
    const users = new Map<string, U>();
    const identities = new Map<string, string>();
    const sessions: string[] = [];
    let n = 0;
    const adapter: VnuvIdAdapter<U> = {
      findExternalIdentity: async (sub) => (identities.has(sub) ? { userId: identities.get(sub)! } : null),
      findUserById: async (id) => users.get(id) ?? null,
      findUserByEmail: async (email) =>
        opts.linksByEmail ? [...users.values()].find((u) => u.email === email) ?? null : null,
      createExternalIdentity: async (u, sub) => void identities.set(sub, u.id),
      createUserWithExternalIdentity: async (email, sub) => {
        const u: U = { id: `n${++n}`, email, verified: true, password: null, locked: false };
        users.set(u.id, u);
        identities.set(sub, u.id);
        return u;
      },
      markUserEmailVerified: async () => {},
      hasExternalIdentity: () => false,
      isUserEmailVerified: () => true,
      discardLocalCredentials: async () => {},
      isAccountLocked: (u) => u.locked,
      getMfaRequirement: () => null,
      createSession: async (u) => void sessions.push(u.id),
    };
    return {
      storesEmail: false,
      createAdapter: () => adapter,
      uniqueEmail: base.uniqueEmail,
      userId: (u) => u.id,
      lockUser: async (id) => void (users.get(id)!.locked = true),
      hasLocalCredentials: async () => false,
      countSessions: async (id) => sessions.filter((s) => s === id).length,
    };
  }

  it("adapter que só conhece o sub passa", async () => {
    expect(await checkVnuvIdAdapterConformance(noEmailHarness())).toEqual([]);
  });

  it("acusa adapter sem e-mail declarado que ainda assim junta contas pelo e-mail", async () => {
    const failures = await checkVnuvIdAdapterConformance(noEmailHarness({ linksByEmail: true }));
    expect(failures.map((f) => f.scenario)).toContain("conta já vinculada a outro sub (e-mail reaproveitado)");
  });

  it("app que guarda e-mail sem as funções de preparo recebe aviso de harness incompleto", async () => {
    const { seedVerifiedUser: _omit, ...incomplete } = harnessWith();
    const failures = await checkVnuvIdAdapterConformance(incomplete);
    expect(failures).toEqual([expect.objectContaining({ scenario: "harness" })]);
  });
});
