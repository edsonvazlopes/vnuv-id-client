#!/usr/bin/env node
// Gerador da integração com o VNUV ID num app novo, no formato do contrato v1 (ADR em
// eco-vnuv/docs/padrao-integracao-vnuv-id.md). Escreve os três arquivos, as três rotas de uma linha,
// o teste de conformidade do adapter e o docs/integracao-vnuv-id.md. Nunca sobrescreve: arquivo que
// já existe fica como está e sai na lista de ignorados.
//
//   npx --yes --package=github:edsonvazlopes/vnuv-id-client vnuv-id-init --app <nome> [--dir src/lib] [--dry-run]
//
// O que é do app fica com `throw new Error("TODO ...")`: o adapter, a sessão e o encerramento de
// sessões no back-channel. O teste de conformidade falha até o adapter existir de verdade, e o
// verificador (vnuv-id-conformidade) aponta o que mais faltar.

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const PACOTE = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

/** @param {string} app */
function configTs(app) {
  return `// Configuração do VNUV ID no ${app}: variáveis de ambiente e URL de callback. Protocolo, rotas e
// política de conta ficam no pacote vnuv-id-client (ver vnuv-id-routes.ts).
import type { VnuvIdConfig } from "vnuv-id-client";

export const VNUV_ID_ROUTES_PATH = "/api/auth/vnuv-id";

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(\`Missing required env: \${name}\`);
  return value;
}

/**
 * Origem pública do app, de APP_URL. Atrás de proxy ou túnel, request.url traz o endereço de escuta
 * do servidor, e o callback e os redirects sairiam com a origem errada.
 */
export function appOrigin(): string {
  return new URL(requiredEnv("APP_URL")).origin;
}

export function getVnuvIdConfig(): VnuvIdConfig {
  return {
    issuer: requiredEnv("VNUV_ID_ISSUER"),
    clientId: requiredEnv("VNUV_ID_CLIENT_ID"),
    clientSecret: requiredEnv("VNUV_ID_CLIENT_SECRET"),
  };
}

/** Callback registrado no client do ${app}, idêntico nos dois lados. */
export function getVnuvIdRedirectUri(): string {
  return \`\${appOrigin()}\${VNUV_ID_ROUTES_PATH}/callback\`;
}

/** Início do login. \`forceLogin\` depois de "Sair": sem ele, a sessão do VNUV ID entra de novo na hora. */
export function loginStartPath(options: { returnTo?: string; forceLogin?: boolean } = {}): string {
  const params = new URLSearchParams();
  if (options.returnTo && options.returnTo !== "/") params.set("returnTo", options.returnTo);
  if (options.forceLogin) params.set("purpose", "force-login");
  const query = params.toString();
  return \`\${VNUV_ID_ROUTES_PATH}/start\${query ? \`?\${query}\` : ""}\`;
}
`;
}

/** @param {string} app */
function adapterTs(app) {
  return `// Adapter do vnuv-id-client sobre o banco e a sessão do ${app}, uma instância por requisição.
// O pacote decide a política de conta (completeVnuvIdLogin): vínculo pelo sub, vínculo por e-mail
// verificado no primeiro login, conta bloqueada, MFA. O adapter só lê e grava.
//
// Cada método abaixo é do app. Troque os throw pelo acesso ao banco; o teste de conformidade
// (vnuv-id-adapter.conformance.test.ts) diz quando o contrato está cumprido.
import type { VnuvIdAdapter, VnuvIdProfile } from "vnuv-id-client";

// TODO: o tipo da conta local do ${app}.
export type AppUser = { id: string };

const issuedSessions = new WeakMap<Request, string>();

/** Token de sessão emitido no login desta requisição, para o onLoginResult montar o cookie. Lê uma vez só. */
export function takeIssuedSession(request: Request): string | null {
  const token = issuedSessions.get(request) ?? null;
  issuedSessions.delete(request);
  return token;
}

function todo(what: string): never {
  throw new Error(\`TODO (${app}): \${what}\`);
}

export function create${pascal(app)}VnuvIdAdapter(request?: Request): VnuvIdAdapter<AppUser> {
  return {
    // Conta vinculada a este sub (iss + sub identificam a pessoa).
    async findExternalIdentity(_providerSub) {
      return todo("buscar o vínculo pelo sub");
    },
    async findUserById(_userId) {
      return todo("buscar a conta pelo id");
    },
    // App sem e-mail guardado: devolva null (e storesEmail: false no teste de conformidade).
    async findUserByEmail(_email) {
      return todo("buscar a conta pelo e-mail normalizado");
    },
    async createExternalIdentity(_user, _providerSub, _email) {
      return todo("gravar o vínculo da conta existente com o sub");
    },
    // Dois primeiros logins simultâneos do mesmo sub: o índice único (iss, sub) impede a duplicata.
    async createUserWithExternalIdentity(_email, _providerSub) {
      return todo("criar conta e vínculo numa transação");
    },
    async markUserEmailVerified(_user) {
      return todo("marcar o e-mail como verificado");
    },
    isUserEmailVerified: (_user) => todo("dizer se o e-mail local está verificado"),
    hasExternalIdentity: (_user) => todo("dizer se a conta já tem vínculo com o VNUV ID"),
    // Senha, MFA, tokens e dispositivos locais: o VNUV ID passa a ser o único login.
    async discardLocalCredentials(_user) {
      return todo("apagar os acessos locais");
    },
    isAccountLocked: (_user) => todo("dizer se a conta está bloqueada no app"),
    // Sem MFA próprio, devolva null: o segundo fator é do VNUV ID.
    getMfaRequirement: (_user) => null,
    async syncProfile(_user: AppUser, _profile: VnuvIdProfile) {
      // Opcional: guardar nome, foto e cor que chegaram no login.
    },
    async createSession(_user) {
      const token = todo("criar a sessão revogável no servidor e devolver o token do cookie");
      if (request) issuedSessions.set(request, token);
    },
  };
}
`;
}

/** @param {string} app */
function routesTs(app) {
  return `// Rotas do VNUV ID no ${app}, montadas pela camada de rotas do vnuv-id-client (createVnuvIdRoutes).
// O pacote cuida do protocolo (PKCE, state, nonce, troca do code, verificação do id_token e do
// logout token), do cookie do fluxo, da validação do destino e da política de conta. Aqui fica o que
// é do ${app}: adapter, resposta depois do login, limite de taxa e encerramento de sessões no
// back-channel logout.
import { createVnuvIdRoutes, type VnuvIdLoginResult, type VnuvIdRouteName, type VnuvIdRoutes } from "vnuv-id-client";
import { appOrigin, getVnuvIdConfig, getVnuvIdRedirectUri } from "./vnuv-id-config";
import { create${pascal(app)}VnuvIdAdapter, takeIssuedSession, type AppUser } from "./vnuv-id-adapter";

const SESSION_COOKIE = "${app}_session";
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60; // TODO: o prazo da sessão do ${app}

const RATE_LIMIT_WINDOW_MS = 15 * 60_000;
// Por IP, na janela acima. O back-channel vem só dos servidores do VNUV ID; a folga cobre uma
// revogação em massa. Mesmos números dos outros apps.
const RATE_LIMIT_BY_ROUTE: Record<VnuvIdRouteName, number> = { start: 30, callback: 30, "backchannel-logout": 120 };

// Janela fixa em memória, por processo. Em ambiente com várias instâncias (serverless), cada uma
// conta separado: troque por um contador compartilhado se o app tiver um.
const hits = new Map<string, { count: number; resetAt: number }>();
// Teto de chaves: acima dele, as janelas vencidas saem antes de abrir outra. Sem isso, cada IP novo
// ficaria na memória para sempre.
const MAX_KEYS = 10_000;

function overLimit(key: string, limit: number): boolean {
  const now = Date.now();
  const entry = hits.get(key);
  if (!entry || entry.resetAt <= now) {
    if (hits.size >= MAX_KEYS) {
      for (const [k, e] of hits) if (e.resetAt <= now) hits.delete(k);
    }
    hits.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > limit;
}

// TODO: o cabeçalho do IP real atrás do proxy do ${app} (ex.: CF-Connecting-IP no túnel da Cloudflare).
function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
}

function redirectTo(path: string): Response {
  return new Response(null, { status: 302, headers: { Location: new URL(path, appOrigin()).toString(), "Cache-Control": "no-store" } });
}

function loginError(code: string): Response {
  return redirectTo(\`/login?\${new URLSearchParams({ error: code })}\`);
}

function sessionCookie(token: string): string {
  const parts = [\`\${SESSION_COOKIE}=\${token}\`, "Path=/", \`Max-Age=\${SESSION_MAX_AGE_SECONDS}\`, "HttpOnly", "SameSite=Lax"];
  if (appOrigin().startsWith("https://")) parts.push("Secure");
  return parts.join("; ");
}

function loginResultResponse(result: VnuvIdLoginResult<AppUser>, request: Request, returnTo: string): Response {
  if (result.ok) {
    const token = takeIssuedSession(request);
    // Login aceito sem token emitido é defeito do adapter: falha visível em vez de entrar sem sessão.
    if (!token) return loginError("session_failed");
    const response = redirectTo(returnTo);
    response.headers.append("Set-Cookie", sessionCookie(token));
    return response;
  }
  switch (result.code) {
    case "EMAIL_UNVERIFIED":
      return loginError("email_unverified");
    case "IDENTITY_CONFLICT":
      return loginError("identity_conflict");
    case "ACCOUNT_LOCKED":
      return loginError("account_locked");
    case "MFA_REQUIRED":
      // Sem MFA próprio, o adapter nunca pede; chegar aqui é defeito.
      return loginError("session_failed");
  }
}

function buildRoutes(): VnuvIdRoutes {
  return createVnuvIdRoutes<AppUser>({
    config: getVnuvIdConfig(),
    redirectUri: getVnuvIdRedirectUri(),
    cookiePrefix: "${app}",
    defaultReturnTo: "/",
    adapter: (request) => create${pascal(app)}VnuvIdAdapter(request),
    onLoginResult: (result, { request, returnTo }) => loginResultResponse(result, request, returnTo),
    onError(code, { error }) {
      if (error) console.error("[vnuv-id] falha no login:", code, error instanceof Error ? error.message : "erro desconhecido");
      return loginError(code);
    },
    // Back-channel logout: a pessoa saiu de todos os apps, revogou uma sessão ou excluiu a conta.
    // Encerre todas as sessões locais da conta vinculada a este sub. Sem conta vinculada, nada a fazer.
    async revokeSessionsForSubject(_sub) {
      throw new Error("TODO (${app}): encerrar as sessões da conta vinculada ao sub");
    },
    guard(request, route) {
      if (!overLimit(\`vnuv-id:\${route}:\${clientIp(request)}\`, RATE_LIMIT_BY_ROUTE[route])) return null;
      return new Response(JSON.stringify({ error: "rate_limited" }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": String(RATE_LIMIT_WINDOW_MS / 1000) },
      });
    },
  });
}

let routes: VnuvIdRoutes | undefined;

/** Montadas na primeira requisição: o build importa as rotas sem as variáveis de ambiente. */
export function getVnuvIdRoutes(): VnuvIdRoutes {
  routes ??= buildRoutes();
  return routes;
}
`;
}

/** @param {string} app */
function conformanceTestTs(app) {
  return `// Contrato do VnuvIdAdapter (padrão de integração do ecossistema, regra 4): a suíte do pacote roda
// contra o adapter real do ${app} e um banco de teste, na CI.
import { describe, expect, it } from "vitest";
import { checkVnuvIdAdapterConformance } from "vnuv-id-client/conformance";
import { create${pascal(app)}VnuvIdAdapter, type AppUser } from "./vnuv-id-adapter";

describe("adapter do VNUV ID", () => {
  it("cumpre o contrato do vnuv-id-client", async () => {
    const failures = await checkVnuvIdAdapterConformance<AppUser>({
      // App que guarda o e-mail da conta: storesEmail: true (o padrão), com seedVerifiedUser,
      // seedUnverifiedUserWithCredentials, seedLockedUser e countUsersByEmail.
      storesEmail: false,
      createAdapter: () => create${pascal(app)}VnuvIdAdapter(),
      uniqueEmail: (tag) => \`conf-\${tag}-\${crypto.randomUUID()}@test.invalid\`,
      userId: (user) => user.id,
      hasLocalCredentials: async () => {
        throw new Error("TODO (${app}): a conta ainda tem senha, MFA, token ou dispositivo local?");
      },
      countSessions: async () => {
        throw new Error("TODO (${app}): quantas sessões ativas a conta tem");
      },
    });
    expect(failures).toEqual([]);
  });
});
`;
}

/** @param {string} importPath */
function routeTs(importPath, /** @type {string} */ metodo, /** @type {string} */ funcao) {
  return `import { getVnuvIdRoutes } from "${importPath}";

export const dynamic = "force-dynamic";
export const ${metodo} = (request: Request) => getVnuvIdRoutes().${funcao}(request);
`;
}

/** @param {string} app @param {string} dir */
function docMd(app, dir) {
  return `# Integração com o VNUV ID

**Estado:** em andamento · gerado por vnuv-id-init (contrato v1, vnuv-id-client v${PACOTE.version}).

O ${app} segue o [padrão de integração do ecossistema](../../docs/padrao-integracao-vnuv-id.md).

## Arquivos

Em \`${dir}/\`:

| Arquivo | Conteúdo |
| --- | --- |
| \`vnuv-id-config.ts\` | Lê \`VNUV_ID_ISSUER\`, \`VNUV_ID_CLIENT_ID\`, \`VNUV_ID_CLIENT_SECRET\` e \`APP_URL\`, e monta o callback |
| \`vnuv-id-adapter.ts\` | \`VnuvIdAdapter\` sobre o banco e a sessão do ${app} |
| \`vnuv-id-routes.ts\` | \`createVnuvIdRoutes\` com adapter, \`onLoginResult\`, \`onError\`, \`guard\` e \`revokeSessionsForSubject\` |

Rotas de uma linha em \`app/api/auth/vnuv-id/start\`, \`callback\` e \`backchannel-logout\`.

## Decisões próprias do app

- TODO: o que o adapter faz no vínculo por e-mail, MFA, sessão e \`purposes\`.

## Clients registrados

| Campo | Produção: \`cli_${app}\` | Desenvolvimento: \`cli_${app}_dev\` |
| --- | --- | --- |
| \`redirect_uris\` | TODO | TODO |
| \`backchannel_logout_uri\` | TODO | nenhum (o VNUV ID não alcança \`localhost\`) |

## Checklist de conformidade

Os itens automáticos são conferidos por \`npx --yes --package=github:edsonvazlopes/vnuv-id-client vnuv-id-conformidade\`.

\`\`\`txt
[ ] Verificador vnuv-id-conformidade sem falhas (pacote, arquivos, rotas, guard, back-channel, teste, doc)
[ ] Client registrado pelo script do VNUV ID, com o par dev e produção e backchannelLogoutUri
[ ] Middleware redireciona deslogado no servidor, com returnTo
[ ] Sair usa purpose=force-login; Criar conta leva ao start
[ ] Favicon e ícones com Cross-Origin-Resource-Policy: cross-origin
[ ] Tema do app em vnuv-id/app/client-themes/ e client_id em registry.ts
[ ] Nenhum login próprio; tag legado/login-proprio e docs/legado/login-proprio.md quando o app teve
\`\`\`

## Problemas encontrados

- Nenhum ainda.
`;
}

/** @param {string} app */
function pascal(app) {
  return app
    .split(/[-_]/)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
}

/**
 * Arquivos que o gerador escreve, com caminho relativo à raiz do app (sempre com "/").
 * @param {{ app: string; dir: string }} opcoes
 * @returns {{ caminho: string; conteudo: string }[]}
 */
export function planejarArquivos({ app, dir }) {
  const rotas = [
    { nome: "start", metodo: "GET", funcao: "start" },
    { nome: "callback", metodo: "GET", funcao: "callback" },
    { nome: "backchannel-logout", metodo: "POST", funcao: "backchannelLogout" },
  ];
  const appDir = dir;
  return [
    { caminho: `${appDir}/vnuv-id-config.ts`, conteudo: configTs(app) },
    { caminho: `${appDir}/vnuv-id-adapter.ts`, conteudo: adapterTs(app) },
    { caminho: `${appDir}/vnuv-id-routes.ts`, conteudo: routesTs(app) },
    { caminho: `${appDir}/vnuv-id-adapter.conformance.test.ts`, conteudo: conformanceTestTs(app) },
    ...rotas.map((r) => {
      const caminho = `app/api/auth/vnuv-id/${r.nome}/route.ts`;
      let importPath = posix.relative(posix.dirname(caminho), `${appDir}/vnuv-id-routes`);
      if (!importPath.startsWith(".")) importPath = `./${importPath}`;
      return { caminho, conteudo: routeTs(importPath, r.metodo, r.funcao) };
    }),
    { caminho: "docs/integracao-vnuv-id.md", conteudo: docMd(app, appDir) },
  ];
}

/**
 * Escreve os arquivos que ainda não existem. Devolve o que foi escrito e o que já existia.
 * @param {string} raiz @param {{ app: string; dir?: string; dryRun?: boolean }} opcoes
 */
export function gerar(raiz, { app, dir, dryRun = false }) {
  if (!/^[a-z][a-z0-9-]*$/.test(app)) throw new Error(`--app "${app}": use letras minúsculas, números e hífen, começando por letra`);
  const pasta = (dir ?? (existsSync(join(raiz, "src")) ? "src/lib" : "lib")).replace(/\\/g, "/").replace(/^\.\/|\/$/g, "");
  if (pasta.startsWith("/") || pasta.split("/").includes("..")) throw new Error(`--dir "${dir}": use uma pasta dentro do app`);

  /** @type {string[]} */ const escritos = [];
  /** @type {string[]} */ const ignorados = [];
  for (const { caminho, conteudo } of planejarArquivos({ app, dir: pasta })) {
    const destino = join(raiz, caminho);
    if (existsSync(destino)) {
      ignorados.push(caminho);
      continue;
    }
    if (!dryRun) {
      mkdirSync(dirname(destino), { recursive: true });
      writeFileSync(destino, conteudo);
    }
    escritos.push(caminho);
  }
  return { pasta, escritos, ignorados };
}

function main() {
  const args = process.argv.slice(2);
  const valor = (/** @type {string} */ nome) => {
    const i = args.indexOf(nome);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const app = valor("--app");
  if (!app) {
    console.error("Uso: vnuv-id-init --app <nome> [--dir <pasta dos três arquivos>] [--dry-run] [pasta do app]");
    process.exitCode = 2;
    return;
  }
  const posicionais = args.filter((a, i) => !a.startsWith("--") && !["--app", "--dir"].includes(args[i - 1] ?? ""));
  const raiz = posicionais[0] ?? process.cwd();
  const dryRun = args.includes("--dry-run");

  const { pasta, escritos, ignorados } = gerar(raiz, { app, dir: valor("--dir"), dryRun });
  console.log(dryRun ? "Arquivos que seriam escritos:" : "Arquivos escritos:");
  for (const f of escritos) console.log(`  + ${f}`);
  if (ignorados.length) {
    console.log("\nJá existiam (não foram tocados):");
    for (const f of ignorados) console.log(`  = ${f}`);
  }
  console.log(`
Próximos passos:
  1. npm install github:edsonvazlopes/vnuv-id-client#v${PACOTE.version}
     e, no next.config, transpilePackages: ["vnuv-id-client"].
  2. Resolva os TODO em ${pasta}/vnuv-id-adapter.ts, vnuv-id-routes.ts e no teste de conformidade.
  3. Registre os clients cli_${app} e cli_${app}_dev pelo script do VNUV ID e preencha
     VNUV_ID_ISSUER, VNUV_ID_CLIENT_ID, VNUV_ID_CLIENT_SECRET e APP_URL.
  4. Rode o verificador até sair "Conforme.":
     npx --yes --package=github:edsonvazlopes/vnuv-id-client vnuv-id-conformidade`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) main();
