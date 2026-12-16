import { describe, expect, it, vi } from "vitest";
import {
  VNUV_PROVIDER,
  completeVnuvIdLogin,
  type MfaRequirement,
  type VnuvIdAdapter,
  type VnuvIdAuthEvent,
} from "../src/orchestrator.js";
import type { VnuvIdProfile } from "../src/protocol.js";

type FakeUser = {
  id: string;
  email: string;
  emailVerifiedAt: Date | null;
  lockedUntil: Date | null;
  mfaEnabled: boolean;
  passwordHash: string | null;
};

function makeProfile(overrides: Partial<VnuvIdProfile> = {}): VnuvIdProfile {
  return {
    sub: "sub-1",
    email: "pessoa@example.com",
    emailVerified: true,
    ...overrides,
  };
}

class FakeAdapter implements VnuvIdAdapter<FakeUser> {
  users = new Map<string, FakeUser>();
  identities = new Map<string, string>(); // providerSub -> userId
  sessions: string[] = [];
  events: VnuvIdAuthEvent<FakeUser>[] = [];
  mfaChallengeFor: Set<string> = new Set();
  discarded: string[] = [];
  calls: string[] = [];

  seedUser(user: FakeUser) {
    this.users.set(user.id, user);
    return user;
  }

  async findExternalIdentity(providerSub: string) {
    const userId = this.identities.get(providerSub);
    return userId ? { userId } : null;
  }

  async findUserById(userId: string) {
    return this.users.get(userId) ?? null;
  }

  async findUserByEmail(email: string) {
    return [...this.users.values()].find((u) => u.email === email) ?? null;
  }

  async createExternalIdentity(user: FakeUser, providerSub: string) {
    this.calls.push("createExternalIdentity");
    this.identities.set(providerSub, user.id);
  }

  hasExternalIdentity(user: FakeUser) {
    return [...this.identities.values()].includes(user.id);
  }

  isUserEmailVerified(user: FakeUser) {
    return user.emailVerifiedAt !== null;
  }

  async discardLocalCredentials(user: FakeUser) {
    this.calls.push("discardLocalCredentials");
    this.discarded.push(user.id);
    user.passwordHash = null;
    user.mfaEnabled = false;
  }

  async createUserWithExternalIdentity(email: string, providerSub: string) {
    const user: FakeUser = {
      id: `user-${this.users.size + 1}`,
      email,
      emailVerifiedAt: new Date(),
      lockedUntil: null,
      mfaEnabled: false,
      passwordHash: null,
    };
    this.users.set(user.id, user);
    this.identities.set(providerSub, user.id);
    return user;
  }

  async markUserEmailVerified(user: FakeUser) {
    user.emailVerifiedAt = new Date();
  }

  isAccountLocked(user: FakeUser) {
    return Boolean(user.lockedUntil && user.lockedUntil.getTime() > Date.now());
  }

  getMfaRequirement(user: FakeUser): MfaRequirement | null {
    if (!user.mfaEnabled || this.mfaChallengeFor.has(user.id)) return null;
    return { challengeToken: `challenge-${user.id}` };
  }

  async createSession(user: FakeUser) {
    this.sessions.push(user.id);
  }

  async onAuthEvent(event: VnuvIdAuthEvent<FakeUser>) {
    this.events.push(event);
  }
}

describe("completeVnuvIdLogin", () => {
  it("cria conta nova sem senha quando não existe usuário nem identidade", async () => {
    const adapter = new FakeAdapter();
    const result = await completeVnuvIdLogin(makeProfile(), adapter);

    expect(result).toMatchObject({ ok: true, event: "signup" });
    expect(adapter.users.size).toBe(1);
    expect(adapter.sessions).toEqual([(result as { user: FakeUser }).user.id]);
    expect(adapter.events.map((e) => e.type)).toEqual(["signup", "login"]);
  });

  it("vincula automaticamente por e-mail quando já existe conta local verificada, sem duplicar", async () => {
    const adapter = new FakeAdapter();
    const existing = adapter.seedUser({
      id: "user-existing",
      email: "pessoa@example.com",
      emailVerifiedAt: new Date(),
      lockedUntil: null,
      mfaEnabled: false,
      passwordHash: "hash",
    });

    const result = await completeVnuvIdLogin(makeProfile(), adapter);

    expect(result).toMatchObject({ ok: true, event: "linked" });
    expect(adapter.users.size).toBe(1);
    expect(existing.emailVerifiedAt).not.toBeNull();
    expect(adapter.identities.get("sub-1")).toBe("user-existing");
    // Conta local já verificada: o dono provou o e-mail, então as credenciais ficam.
    expect(adapter.discarded).toEqual([]);
    expect(existing.passwordHash).toBe("hash");
    expect(adapter.events[0]).toMatchObject({ type: "linked", credentialsDiscarded: false });
  });

  it("descarta as credenciais locais antes de vincular conta com e-mail não verificado (sequestro de conta pré-criada)", async () => {
    const adapter = new FakeAdapter();
    const existing = adapter.seedUser({
      id: "user-unverified",
      email: "pessoa@example.com",
      emailVerifiedAt: null,
      lockedUntil: null,
      mfaEnabled: true,
      passwordHash: "hash-do-atacante",
    });

    const result = await completeVnuvIdLogin(makeProfile(), adapter);

    expect(result).toMatchObject({ ok: true, event: "linked" });
    expect(adapter.discarded).toEqual(["user-unverified"]);
    expect(existing.passwordHash).toBeNull();
    expect(existing.emailVerifiedAt).not.toBeNull();
    // O descarte vem antes do vínculo: se o vínculo falhar, a conta fica sem senha, e não
    // vinculada com a senha de quem a cadastrou.
    expect(adapter.calls).toEqual(["discardLocalCredentials", "createExternalIdentity"]);
    // O MFA configurado por quem cadastrou não pode travar o dono do e-mail.
    expect(adapter.sessions).toEqual(["user-unverified"]);
    expect(adapter.events[0]).toMatchObject({ type: "linked", credentialsDiscarded: true });
  });

  it("recusa vincular por e-mail uma conta já ligada a outro sub (e-mail reaproveitado depois de exclusão)", async () => {
    const adapter = new FakeAdapter();
    const first = await completeVnuvIdLogin(makeProfile({ sub: "sub-antigo" }), adapter);
    expect(first).toMatchObject({ ok: true, event: "signup" });

    const result = await completeVnuvIdLogin(makeProfile({ sub: "sub-novo" }), adapter);

    expect(result).toEqual({ ok: false, code: "IDENTITY_CONFLICT" });
    expect(adapter.identities.get("sub-novo")).toBeUndefined();
    expect(adapter.users.size).toBe(1);
    expect(adapter.sessions).toHaveLength(1); // só a do primeiro login
    expect(adapter.events.at(-1)?.type).toBe("identity_conflict");
  });

  it("recusa perfil com e-mail não verificado no VNUV ID, sem procurar nem criar conta", async () => {
    const adapter = new FakeAdapter();
    adapter.seedUser({
      id: "user-existing",
      email: "pessoa@example.com",
      emailVerifiedAt: new Date(),
      lockedUntil: null,
      mfaEnabled: false,
      passwordHash: "hash",
    });

    const result = await completeVnuvIdLogin(makeProfile({ emailVerified: false }), adapter);

    expect(result).toEqual({ ok: false, code: "EMAIL_UNVERIFIED" });
    expect(adapter.identities.size).toBe(0);
    expect(adapter.users.size).toBe(1);
    expect(adapter.sessions).toEqual([]);
  });

  it("não cria conta duplicada em logins repetidos com a mesma sub", async () => {
    const adapter = new FakeAdapter();
    await completeVnuvIdLogin(makeProfile(), adapter);
    const second = await completeVnuvIdLogin(makeProfile(), adapter);

    expect(adapter.users.size).toBe(1);
    expect(second).toMatchObject({ ok: true, event: "login" });
  });

  it("rejeita login de conta bloqueada", async () => {
    const adapter = new FakeAdapter();
    adapter.seedUser({
      id: "user-locked",
      email: "pessoa@example.com",
      emailVerifiedAt: new Date(),
      lockedUntil: new Date(Date.now() + 60_000),
      mfaEnabled: false,
      passwordHash: "hash",
    });

    const result = await completeVnuvIdLogin(makeProfile(), adapter);
    expect(result).toEqual({ ok: false, code: "ACCOUNT_LOCKED" });
    expect(adapter.sessions).toEqual([]);
  });

  it("exige o MFA local quando o adapter pede, mesmo autenticando via VNUV ID", async () => {
    const adapter = new FakeAdapter();
    adapter.seedUser({
      id: "user-mfa",
      email: "pessoa@example.com",
      emailVerifiedAt: new Date(),
      lockedUntil: null,
      mfaEnabled: true,
      passwordHash: "hash",
    });

    const result = await completeVnuvIdLogin(makeProfile(), adapter);
    expect(result).toEqual({
      ok: false,
      code: "MFA_REQUIRED",
      mfa: { challengeToken: "challenge-user-mfa" },
    });
    expect(adapter.sessions).toEqual([]);
  });

  it("emite o evento de vínculo mesmo quando o MFA bloqueia a sessão em seguida", async () => {
    // Replica o comportamento original do Nicho: o alerta de vínculo/audit de conta
    // dispara no momento em que a conta é resolvida, não só quando o login termina
    // com sucesso — senão um e-mail de "sua conta foi vinculada" nunca seria enviado
    // pra quem tem MFA habilitado.
    const adapter = new FakeAdapter();
    adapter.seedUser({
      id: "user-mfa-linked",
      email: "pessoa@example.com",
      emailVerifiedAt: new Date(),
      lockedUntil: null,
      mfaEnabled: true,
      passwordHash: "hash",
    });

    const result = await completeVnuvIdLogin(makeProfile(), adapter);
    expect(result).toMatchObject({ ok: false, code: "MFA_REQUIRED" });
    expect(adapter.events.map((e) => e.type)).toEqual(["linked", "mfa_required"]);
  });

  it("onAuthEvent que lança erro não derruba o login", async () => {
    const adapter = new FakeAdapter();
    adapter.onAuthEvent = vi.fn().mockRejectedValue(new Error("boom"));

    const result = await completeVnuvIdLogin(makeProfile(), adapter);
    expect(result.ok).toBe(true);
  });

  it("expõe VNUV_PROVIDER como constante fixa", () => {
    expect(VNUV_PROVIDER).toBe("vnuv");
  });
});
