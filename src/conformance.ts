import type { VnuvIdProfile } from "./protocol";
import { completeVnuvIdLogin, type VnuvIdAdapter } from "./orchestrator";

/**
 * Testes de conformidade do `VnuvIdAdapter`. Roda os cenários do contrato contra o adapter real
 * do app, com o banco de teste dele, e devolve a lista de falhas (vazia quando conforme).
 * Não depende de framework de teste: o app chama dentro do próprio teste.
 *
 *   const failures = await checkVnuvIdAdapterConformance(harness);
 *   expect(failures).toEqual([]);
 *
 * Cenários: conta nova e login repetido, vínculo com conta verificada, vínculo com conta não
 * verificada, conta já vinculada a outro `sub` e conta bloqueada.
 *
 * App que não guarda e-mail (ex.: vnuvCar, por minimização de dados) declara `storesEmail: false`.
 * Nele toda conta nasce pelo VNUV ID e não existe vínculo por e-mail: os cenários de vínculo saem,
 * e outro `sub` com o mesmo e-mail precisa cair numa conta nova, separada da primeira.
 *
 * Cada cenário usa e-mails e `sub` únicos (prefixo `harness.uniqueEmail`), então pode rodar num
 * banco compartilhado com outros testes. Limpeza fica com o app (`harness.cleanup`).
 */
export interface VnuvIdConformanceHarness<TUser> {
  /** Padrão `true`. `false` para app que não guarda o e-mail da conta. */
  storesEmail?: boolean;
  /** Adapter novo, como o app cria por requisição. */
  createAdapter(): VnuvIdAdapter<TUser> | Promise<VnuvIdAdapter<TUser>>;
  /** E-mail único e descartável para um cenário (ex.: `conf-${random}@test.invalid`). */
  uniqueEmail(tag: string): string;
  /** Cria conta local com senha e e-mail verificado. Obrigatório quando o app guarda e-mail. */
  seedVerifiedUser?(email: string): Promise<TUser>;
  /** Cria conta local com acessos locais e e-mail NÃO verificado. Obrigatório quando o app guarda e-mail. */
  seedUnverifiedUserWithCredentials?(email: string): Promise<TUser>;
  /** Cria conta local verificada e bloqueada. Obrigatório quando o app guarda e-mail. */
  seedLockedUser?(email: string): Promise<TUser>;
  /** Bloqueia uma conta existente. Usado quando o app não guarda e-mail; sem ele, o cenário sai. */
  lockUser?(userId: string): Promise<void>;
  userId(user: TUser): string;
  /** Se a conta ainda tem algum acesso local: senha, MFA, dispositivo de confiança, token. */
  hasLocalCredentials(userId: string): Promise<boolean>;
  /** Quantas sessões locais ativas a conta tem. */
  countSessions(userId: string): Promise<number>;
  /** Quantas contas locais existem com este e-mail. Obrigatório quando o app guarda e-mail. */
  countUsersByEmail?(email: string): Promise<number>;
  cleanup?(emails: string[]): Promise<void>;
}

export type VnuvIdConformanceFailure = { scenario: string; problem: string };

function profileFor(email: string, sub: string): VnuvIdProfile {
  return { sub, email, emailVerified: true, name: "Pessoa de Teste" };
}

export async function checkVnuvIdAdapterConformance<TUser>(
  harness: VnuvIdConformanceHarness<TUser>
): Promise<VnuvIdConformanceFailure[]> {
  const failures: VnuvIdConformanceFailure[] = [];
  const emails: string[] = [];
  const nonce = Math.random().toString(36).slice(2);
  const storesEmail = harness.storesEmail !== false;

  if (
    storesEmail &&
    !(harness.seedVerifiedUser && harness.seedUnverifiedUserWithCredentials && harness.seedLockedUser && harness.countUsersByEmail)
  ) {
    return [{
      scenario: "harness",
      problem: "app que guarda e-mail precisa de seedVerifiedUser, seedUnverifiedUserWithCredentials, seedLockedUser e countUsersByEmail",
    }];
  }

  async function scenario(name: string, run: (fail: (problem: string) => void) => Promise<void>) {
    const fail = (problem: string) => failures.push({ scenario: name, problem });
    try {
      await run(fail);
    } catch (error) {
      fail(`lançou erro: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const email = (tag: string) => {
    const value = harness.uniqueEmail(tag);
    emails.push(value);
    return value;
  };

  try {
    await scenario("conta nova", async (fail) => {
      const e = email("novo");
      const sub = `conf-novo-${nonce}`;
      const first = await completeVnuvIdLogin(profileFor(e, sub), await harness.createAdapter());
      if (!first.ok) return fail(`primeiro login devolveu ${first.code}`);
      if (first.event !== "signup") fail(`evento ${first.event}, esperado signup`);
      const id = harness.userId(first.user);
      if (await harness.hasLocalCredentials(id)) fail("conta criada pelo VNUV ID tem senha ou acesso local");
      if ((await harness.countSessions(id)) < 1) fail("login não criou sessão");

      const second = await completeVnuvIdLogin(profileFor(e, sub), await harness.createAdapter());
      if (!second.ok) return fail(`segundo login devolveu ${second.code}`);
      if (harness.userId(second.user) !== id) fail("segundo login com o mesmo sub caiu em outra conta");
      if (second.event !== "login") fail(`segundo login com evento ${second.event}, esperado login`);
      if (harness.countUsersByEmail && (await harness.countUsersByEmail(e)) !== 1) {
        fail("logins repetidos duplicaram a conta");
      }
    });

    if (storesEmail) {
      await scenario("vínculo com conta verificada", async (fail) => {
        const e = email("verificada");
        const seeded = await harness.seedVerifiedUser!(e);
        const id = harness.userId(seeded);
        const result = await completeVnuvIdLogin(profileFor(e, `conf-verif-${nonce}`), await harness.createAdapter());
        if (!result.ok) return fail(`login devolveu ${result.code}`);
        if (harness.userId(result.user) !== id) fail("não vinculou à conta existente");
        if (result.event !== "linked") fail(`evento ${result.event}, esperado linked`);
        if (!(await harness.hasLocalCredentials(id))) fail("conta verificada perdeu a senha no vínculo");
        if ((await harness.countUsersByEmail!(e)) !== 1) fail("vínculo duplicou a conta");
      });

      await scenario("vínculo com conta não verificada (sequestro de conta pré-criada)", async (fail) => {
        const e = email("nao-verificada");
        const seeded = await harness.seedUnverifiedUserWithCredentials!(e);
        const id = harness.userId(seeded);
        const adapter = await harness.createAdapter();
        if (await adapter.isUserEmailVerified(seeded)) {
          return fail("isUserEmailVerified devolveu true para conta não verificada");
        }
        const result = await completeVnuvIdLogin(profileFor(e, `conf-naoverif-${nonce}`), adapter);
        if (!result.ok) return fail(`login devolveu ${result.code}; o MFA de quem cadastrou não pode travar o dono`);
        if (harness.userId(result.user) !== id) fail("não vinculou à conta existente");
        if (await harness.hasLocalCredentials(id)) fail("acesso local de quem cadastrou continuou depois do vínculo");
      });

    }

    await scenario("conta já vinculada a outro sub (e-mail reaproveitado)", async (fail) => {
      const e = email("reaproveitado");
      const first = await completeVnuvIdLogin(profileFor(e, `conf-reap-antigo-${nonce}`), await harness.createAdapter());
      if (!first.ok) return fail(`primeiro login devolveu ${first.code}`);
      const id = harness.userId(first.user);
      const sessionsBefore = await harness.countSessions(id);
      const second = await completeVnuvIdLogin(profileFor(e, `conf-reap-novo-${nonce}`), await harness.createAdapter());
      if (storesEmail) {
        if (second.ok || second.code !== "IDENTITY_CONFLICT") {
          fail("outro sub com o mesmo e-mail entrou na conta já vinculada; esperado IDENTITY_CONFLICT");
        }
      } else if (!second.ok) {
        fail(`outro sub devolveu ${second.code}; sem e-mail guardado, esperado conta nova`);
      } else if (harness.userId(second.user) === id) {
        fail("outro sub com o mesmo e-mail entrou na conta de outra pessoa");
      }
      if ((await harness.countSessions(id)) !== sessionsBefore) fail("o outro sub recebeu sessão na conta");
    });

    if (storesEmail || harness.lockUser) await scenario("conta bloqueada", async (fail) => {
      const e = email("bloqueada");
      let id: string;
      if (storesEmail) {
        id = harness.userId(await harness.seedLockedUser!(e));
      } else {
        const first = await completeVnuvIdLogin(profileFor(e, `conf-bloq-antes-${nonce}`), await harness.createAdapter());
        if (!first.ok) return fail(`login antes do bloqueio devolveu ${first.code}`);
        id = harness.userId(first.user);
        await harness.lockUser!(id);
      }
      const sessionsBefore = await harness.countSessions(id);
      const sub = storesEmail ? `conf-bloq-${nonce}` : `conf-bloq-antes-${nonce}`;
      const result = await completeVnuvIdLogin(profileFor(e, sub), await harness.createAdapter());
      if (result.ok || result.code !== "ACCOUNT_LOCKED") fail("conta bloqueada não devolveu ACCOUNT_LOCKED");
      if ((await harness.countSessions(id)) > sessionsBefore) fail("conta bloqueada recebeu sessão");
    });
  } finally {
    await harness.cleanup?.(emails);
  }

  return failures;
}
