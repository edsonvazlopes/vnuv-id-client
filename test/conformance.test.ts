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
