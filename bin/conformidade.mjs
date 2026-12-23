#!/usr/bin/env node
// Verificador do contrato de integração com o VNUV ID (ADR do contrato v1 em
// eco-vnuv/docs/padrao-integracao-vnuv-id.md). Confere, por leitura dos arquivos do app, os itens do
// checklist que dá para conferir sem rodar o app. Os outros saem como "conferir à mão".
//
//   npx vnuv-id-conformidade [pasta do app]        (padrão: pasta atual)
//   npx vnuv-id-conformidade --json
//
// Na CI, rodar o verificador da versão mais recente do pacote, e não a que o app fixou: é ele que
// sabe a versão mínima do contrato.
//   npx --yes --package=github:edsonvazlopes/vnuv-id-client vnuv-id-conformidade
//
// JavaScript puro e sem dependências: o Node não remove tipos de arquivos .ts dentro de node_modules.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const CONTRATO = { versao: 1, pacoteMinimo: "0.9.0" };

const PASTAS_IGNORADAS = new Set([
  "node_modules", ".git", ".next", ".open-next", ".vercel", ".wrangler", ".worktrees", "dist", "build", "coverage", "out",
]);

/** Funções que montam o fluxo OIDC à mão. Fora dos três arquivos e dos testes, indicam login escrito no app. */
const FUNCOES_DE_PROTOCOLO = [
  "buildAuthorizeUrl", "createNonce", "createPkcePair", "createState", "exchangeCodeForTokens",
  "fetchVnuvIdUserinfo", "verifyVnuvIdLogoutToken", "verifyVnuvIdToken", "handleVnuvIdCallback",
];

const ROTAS = [
  { nome: "start", metodo: "GET", funcao: "start" },
  { nome: "callback", metodo: "GET", funcao: "callback" },
  { nome: "backchannel-logout", metodo: "POST", funcao: "backchannelLogout" },
];

export const ITENS_MANUAIS = [
  "Client registrado pelo script do VNUV ID, com o par dev e produção e backchannelLogoutUri",
  "Middleware redireciona deslogado no servidor, com returnTo",
  "Sair usa purpose=force-login; Criar conta leva ao start",
  "Favicon e ícones com Cross-Origin-Resource-Policy: cross-origin",
  "Tema do app em vnuv-id/app/client-themes/ e client_id em registry.ts",
  "Nenhum login próprio; tag legado/login-proprio e docs/legado/login-proprio.md quando o app teve",
];

/** @param {string} a @param {string} b */
function compararVersao(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/** @param {string} raiz @returns {string[]} caminhos relativos, com "/" */
function listarArquivos(raiz) {
  /** @type {string[]} */
  const saida = [];
  /** @param {string} pasta */
  const visitar = (pasta) => {
    for (const nome of readdirSync(pasta)) {
      if (PASTAS_IGNORADAS.has(nome)) continue;
      const caminho = join(pasta, nome);
      const info = statSync(caminho);
      if (info.isDirectory()) visitar(caminho);
      else if (/\.(ts|tsx|mts|js|mjs|cjs)$/.test(nome)) saida.push(relative(raiz, caminho).split(sep).join("/"));
    }
  };
  visitar(raiz);
  return saida;
}

const ehTeste = (/** @type {string} */ f) => /(\.|\/)(test|spec)\.(ts|tsx|mts|js|mjs)$/.test(f) || /(^|\/)(tests?|__tests__)\//.test(f);
const ehArquivoDaIntegracao = (/** @type {string} */ f) => /(^|\/)vnuv-id-(config|adapter|routes)\.ts$/.test(f);

/**
 * Pastas da raiz do app até a raiz do repositório (a que tem `.git`), no máximo 4 níveis. Num
 * monorepo com workspaces, o app fica em `apps/web` e o lockfile e a documentação, na raiz.
 * @param {string} raiz
 */
function pastasAteORepo(raiz) {
  const pastas = [];
  let pasta = resolve(raiz);
  for (let nivel = 0; nivel < 4; nivel++) {
    pastas.push(pasta);
    if (existsSync(join(pasta, ".git"))) break;
    const acima = dirname(pasta);
    if (acima === pasta) break;
    pasta = acima;
  }
  return pastas;
}

/** Caminho de um arquivo relativo à raiz do app, com `/`. @param {string} raiz @param {string} arquivo */
function relativoAoApp(raiz, arquivo) {
  return relative(resolve(raiz), arquivo).split(sep).join("/");
}

/**
 * Versão do vnuv-id-client que o package-lock.json instala: vale o primeiro lockfile achado
 * subindo até a raiz do repositório.
 * @param {string} raiz
 * @returns {{ arquivo?: string; versao?: string }}
 */
function versaoNoLockfile(raiz) {
  for (const pasta of pastasAteORepo(raiz)) {
    const arquivo = join(pasta, "package-lock.json");
    if (!existsSync(arquivo)) continue;
    /** @type {Record<string, { version?: string }>} */
    const pacotes = JSON.parse(readFileSync(arquivo, "utf8")).packages ?? {};
    const doApp = relative(pasta, resolve(raiz)).split(sep).join("/");
    const chave = [doApp && `${doApp}/node_modules/vnuv-id-client`, "node_modules/vnuv-id-client"].find((k) => k && pacotes[k]);
    return { arquivo: relativoAoApp(raiz, arquivo), versao: chave ? pacotes[chave]?.version : undefined };
  }
  return {};
}

/** Nomes importados de "vnuv-id-client" (sem os `type`). @param {string} codigo */
function importsDoPacote(codigo) {
  const nomes = [];
  const re = /import\s+(type\s+)?\{([^}]*)\}\s*from\s*["']vnuv-id-client["']/g;
  for (const m of codigo.matchAll(re)) {
    if (m[1]) continue;
    for (const parte of (m[2] ?? "").split(",")) {
      const nome = parte.trim();
      if (!nome || nome.startsWith("type ")) continue;
      nomes.push(nome.split(/\s+as\s+/)[0]?.trim() ?? nome);
    }
  }
  return nomes;
}

/**
 * Confere um app. Cada item tem `id`, `ok`, `titulo` e `detalhe` (o que falta, quando falha).
 * @param {string} raiz
 */
export function verificarApp(raiz) {
  /** @type {{ id: string; ok: boolean; titulo: string; detalhe?: string }[]} */
  const itens = [];
  const add = (/** @type {string} */ id, /** @type {boolean} */ ok, /** @type {string} */ titulo, /** @type {string=} */ detalhe) =>
    itens.push({ id, ok, titulo, ...(ok || !detalhe ? {} : { detalhe }) });

  const pkgPath = join(raiz, "package.json");
  const pkg = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, "utf8")) : {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const spec = deps["vnuv-id-client"];
  const versao = typeof spec === "string" ? /#v(\d+\.\d+\.\d+)$/.exec(spec)?.[1] : undefined;
  add(
    "pacote",
    Boolean(versao && compararVersao(versao, CONTRATO.pacoteMinimo) >= 0),
    `vnuv-id-client fixado numa tag, v${CONTRATO.pacoteMinimo} ou mais nova`,
    spec ? `package.json tem "${spec}"` : "vnuv-id-client não está no package.json",
  );

  if (versao) {
    const instalada = versaoNoLockfile(raiz);
    add(
      "lockfile",
      instalada.versao === versao,
      `package-lock.json resolve vnuv-id-client na v${versao}`,
      instalada.versao
        ? `${instalada.arquivo} instala a v${instalada.versao}: rode npm install github:edsonvazlopes/vnuv-id-client#v${versao} (mudar só o package.json não atualiza dependência do GitHub)`
        : instalada.arquivo
          ? `${instalada.arquivo} não tem vnuv-id-client`
          : "package-lock.json não encontrado",
    );
  }

  if (deps.next) {
    const nextConfig = ["next.config.ts", "next.config.mjs", "next.config.js"].map((f) => join(raiz, f)).find(existsSync);
    const conteudo = nextConfig ? readFileSync(nextConfig, "utf8") : "";
    add(
      "transpile",
      /transpilePackages\s*:\s*\[[^\]]*["']vnuv-id-client["']/.test(conteudo),
      "transpilePackages com vnuv-id-client no next.config",
      nextConfig ? "o next.config não lista vnuv-id-client em transpilePackages" : "next.config não encontrado",
    );
  }

  const arquivos = listarArquivos(raiz);
  const ler = (/** @type {string} */ f) => readFileSync(join(raiz, f), "utf8");

  for (const nome of ["vnuv-id-config.ts", "vnuv-id-adapter.ts", "vnuv-id-routes.ts"]) {
    const achados = arquivos.filter((f) => f === nome || f.endsWith(`/${nome}`));
    add(
      `arquivo:${nome}`,
      achados.length === 1,
      `um arquivo ${nome}`,
      achados.length === 0 ? "não encontrado" : `mais de um: ${achados.join(", ")}`,
    );
  }

  const rotasArquivo = arquivos.find((f) => f.endsWith("/vnuv-id-routes.ts") || f === "vnuv-id-routes.ts");
  if (rotasArquivo) {
    const codigo = ler(rotasArquivo);
    add("rotas:pacote", /createVnuvIdRoutes\s*[<(]/.test(codigo), "rotas montadas por createVnuvIdRoutes", `${rotasArquivo} não chama createVnuvIdRoutes`);
    add("rotas:guard", /\bguard\s*[(:]/.test(codigo), "limite de taxa nas três rotas (guard)", `${rotasArquivo} não define guard`);
    add(
      "rotas:backchannel",
      /\brevokeSessionsForSubject\s*[(:]/.test(codigo),
      "back-channel encerra as sessões da conta (revokeSessionsForSubject)",
      `${rotasArquivo} não define revokeSessionsForSubject`,
    );
  }

  for (const rota of ROTAS) {
    const caminho = [`app/api/auth/vnuv-id/${rota.nome}/route.ts`, `src/app/api/auth/vnuv-id/${rota.nome}/route.ts`].find((f) =>
      arquivos.includes(f),
    );
    if (!caminho) {
      add(`rota:${rota.nome}`, false, `rota ${rota.nome} de uma linha`, `app/api/auth/vnuv-id/${rota.nome}/route.ts não existe`);
      continue;
    }
    const codigo = ler(caminho);
    const linhas = codigo
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("//") && !l.startsWith("import ") && !/^export const (dynamic|runtime|revalidate)\b/.test(l));
    const problemas = [];
    if (!/from\s*["'][^"']*vnuv-id-routes["']/.test(codigo)) problemas.push("não importa de vnuv-id-routes");
    if (/from\s*["']vnuv-id-client["']/.test(codigo)) problemas.push("importa vnuv-id-client direto");
    if (!new RegExp(`export\\s+(const|async function|function)\\s+${rota.metodo}\\b`).test(codigo)) problemas.push(`não exporta ${rota.metodo}`);
    if (!new RegExp(`\\.${rota.funcao}\\s*\\(`).test(codigo)) problemas.push(`não chama .${rota.funcao}(...)`);
    if (linhas.length > 2) problemas.push(`tem ${linhas.length} linhas de código; a rota só repassa para vnuv-id-routes`);
    add(`rota:${rota.nome}`, problemas.length === 0, `rota ${rota.nome} de uma linha`, `${caminho}: ${problemas.join("; ")}`);
  }

  const testes = arquivos.filter(ehTeste);
  const testeConformidade = testes.find((f) => {
    const codigo = ler(f);
    return /["']vnuv-id-client\/conformance["']/.test(codigo) && /checkVnuvIdAdapterConformance\s*[<(]/.test(codigo);
  });
  add(
    "conformidade",
    Boolean(testeConformidade),
    "teste de conformidade do adapter (checkVnuvIdAdapterConformance)",
    "nenhum teste importa vnuv-id-client/conformance e chama checkVnuvIdAdapterConformance",
  );

  const foraDoPadrao = [];
  for (const f of arquivos) {
    if (ehTeste(f) || ehArquivoDaIntegracao(f)) continue;
    const codigo = ler(f);
    if (!codigo.includes("vnuv-id-client")) continue;
    const proibidos = importsDoPacote(codigo).filter((n) => FUNCOES_DE_PROTOCOLO.includes(n));
    if (proibidos.length) foraDoPadrao.push(`${f} (${proibidos.join(", ")})`);
  }
  add(
    "sem-fluxo-proprio",
    foraDoPadrao.length === 0,
    "protocolo OIDC só nos três arquivos da integração",
    `funções de protocolo usadas fora de vnuv-id-*.ts: ${foraDoPadrao.join("; ")}`,
  );

  // Na pasta do app ou, num monorepo, na raiz do repositório.
  const doc = pastasAteORepo(raiz)
    .map((pasta) => join(pasta, "docs/integracao-vnuv-id.md"))
    .find((arquivo) => existsSync(arquivo));
  add("doc", doc !== undefined, doc === undefined ? "docs/integracao-vnuv-id.md" : relativoAoApp(raiz, doc), "docs/integracao-vnuv-id.md não existe no app nem na raiz do repositório");

  return { contrato: CONTRATO.versao, pacoteMinimo: CONTRATO.pacoteMinimo, conforme: itens.every((i) => i.ok), itens, manuais: ITENS_MANUAIS };
}

function main() {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const raiz = args.find((a) => !a.startsWith("--")) ?? process.cwd();
  const resultado = verificarApp(raiz);

  if (json) {
    console.log(JSON.stringify(resultado, null, 2));
  } else {
    console.log(`Contrato de integração com o VNUV ID v${resultado.contrato} (pacote mínimo v${resultado.pacoteMinimo})\n`);
    for (const item of resultado.itens) {
      console.log(`${item.ok ? "ok   " : "FALHA"} ${item.titulo}${item.detalhe ? `\n      ${item.detalhe}` : ""}`);
    }
    console.log("\nConferir à mão:");
    for (const manual of resultado.manuais) console.log(`  - ${manual}`);
    console.log(`\n${resultado.conforme ? "Conforme." : "Fora do contrato."}`);
  }
  process.exitCode = resultado.conforme ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) main();
