import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CONTRATO, verificarApp } from "../bin/conformidade.mjs";
import { gerar } from "../bin/init.mjs";

const PACOTE = resolve(import.meta.dirname, "..");
const raizes: string[] = [];

function appVazio(pkg: Record<string, unknown> = {}): string {
  const raiz = mkdtempSync(join(tmpdir(), "vnuv-id-cli-"));
  raizes.push(raiz);
  writeFileSync(join(raiz, "package.json"), JSON.stringify({ name: "app-teste", ...pkg }));
  return raiz;
}

function escrever(raiz: string, caminho: string, conteudo: string): void {
  const destino = join(raiz, caminho);
  mkdirSync(dirname(destino), { recursive: true });
  writeFileSync(destino, conteudo);
}

/** App Next.js recém-gerado pelo init, com o pacote na versão mínima do contrato. */
function appGerado(): string {
  const raiz = appVazio({
    dependencies: { next: "16.0.0", "vnuv-id-client": `github:edsonvazlopes/vnuv-id-client#v${CONTRATO.pacoteMinimo}` },
  });
  escrever(raiz, "next.config.ts", 'export default { transpilePackages: ["vnuv-id-client"] };\n');
  escrever(raiz, "package-lock.json", lockfile({ "node_modules/vnuv-id-client": CONTRATO.pacoteMinimo }));
  mkdirSync(join(raiz, "src"));
  gerar(raiz, { app: "meu-app" });
  return raiz;
}

function lockfile(versoes: Record<string, string>): string {
  const packages = Object.fromEntries(Object.entries(versoes).map(([k, version]) => [k, { version }]));
  return JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...packages } });
}

const item = (raiz: string, id: string) => verificarApp(raiz).itens.find((i) => i.id === id);

afterEach(() => {
  for (const raiz of raizes.splice(0)) rmSync(raiz, { recursive: true, force: true });
});

describe("vnuv-id-init", () => {
  it("gera um app que o verificador dá como conforme", () => {
    const raiz = appGerado();
    const resultado = verificarApp(raiz);
    expect(resultado.itens.filter((i) => !i.ok)).toEqual([]);
    expect(resultado.conforme).toBe(true);
  });

  it("põe os três arquivos em src/lib quando há src/, e em lib/ quando não há", () => {
    expect(existsSync(join(appGerado(), "src/lib/vnuv-id-routes.ts"))).toBe(true);
    const semSrc = appVazio();
    expect(gerar(semSrc, { app: "x" }).pasta).toBe("lib");
  });

  it("rotas importam vnuv-id-routes por caminho relativo", () => {
    const raiz = appGerado();
    const rota = readFileSync(join(raiz, "app/api/auth/vnuv-id/start/route.ts"), "utf8");
    expect(rota).toContain('from "../../../../../src/lib/vnuv-id-routes"');
  });

  it("não sobrescreve arquivo que já existe", () => {
    const raiz = appVazio();
    escrever(raiz, "lib/vnuv-id-config.ts", "// do app\n");
    const { escritos, ignorados } = gerar(raiz, { app: "x" });
    expect(ignorados).toEqual(["lib/vnuv-id-config.ts"]);
    expect(escritos).not.toContain("lib/vnuv-id-config.ts");
    expect(readFileSync(join(raiz, "lib/vnuv-id-config.ts"), "utf8")).toBe("// do app\n");
  });

  it("--dry-run não escreve nada", () => {
    const raiz = appVazio();
    const { escritos } = gerar(raiz, { app: "x", dryRun: true });
    expect(escritos.length).toBeGreaterThan(0);
    expect(existsSync(join(raiz, "lib"))).toBe(false);
  });

  it("recusa nome de app fora do formato e pasta fora do app", () => {
    const raiz = appVazio();
    expect(() => gerar(raiz, { app: "Meu App" })).toThrow(/--app/);
    expect(() => gerar(raiz, { app: "x", dir: "../fora" })).toThrow(/--dir/);
    expect(() => gerar(raiz, { app: "x", dir: "/abs" })).toThrow(/--dir/);
  });

  it("o código gerado compila contra a API atual do pacote", () => {
    const raiz = appGerado();
    writeFileSync(
      join(raiz, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          lib: ["ES2022", "DOM"],
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noUncheckedIndexedAccess: true,
          skipLibCheck: true,
          noEmit: true,
          types: ["node"],
          typeRoots: [join(PACOTE, "node_modules/@types")],
          paths: {
            "vnuv-id-client": [join(PACOTE, "src/index.ts")],
            "vnuv-id-client/conformance": [join(PACOTE, "src/conformance.ts")],
            vitest: [join(PACOTE, "node_modules/vitest")],
          },
        },
        include: ["src/**/*.ts", "app/**/*.ts"],
      }),
    );
    const tsc = join(PACOTE, "node_modules/typescript/bin/tsc");
    let saida = "";
    try {
      execFileSync(process.execPath, [tsc, "-p", raiz], { encoding: "utf8" });
    } catch (e) {
      saida = (e as { stdout?: string }).stdout ?? String(e);
    }
    expect(saida).toBe("");
  }, 60_000);
});

describe("vnuv-id-conformidade", () => {
  it("app sem nada falha em todos os itens automáticos", () => {
    const resultado = verificarApp(appVazio());
    expect(resultado.conforme).toBe(false);
    expect(resultado.itens.filter((i) => i.ok).map((i) => i.id)).toEqual(["sem-fluxo-proprio"]);
  });

  it("pacote: exige tag igual ou mais nova que a mínima", () => {
    const antigo = appVazio({ dependencies: { "vnuv-id-client": "github:edsonvazlopes/vnuv-id-client#v0.8.0" } });
    expect(item(antigo, "pacote")?.ok).toBe(false);
    const semTag = appVazio({ dependencies: { "vnuv-id-client": "github:edsonvazlopes/vnuv-id-client" } });
    expect(item(semTag, "pacote")?.ok).toBe(false);
    const novo = appVazio({ dependencies: { "vnuv-id-client": "github:edsonvazlopes/vnuv-id-client#v99.0.0" } });
    expect(item(novo, "pacote")?.ok).toBe(true);
  });

  it("lockfile: tem de instalar a versão da tag do package.json", () => {
    const raiz = appGerado();
    expect(item(raiz, "lockfile")?.ok).toBe(true);
    escrever(raiz, "package-lock.json", lockfile({ "node_modules/vnuv-id-client": "0.7.0" }));
    expect(item(raiz, "lockfile")?.detalhe).toMatch(/instala a v0\.7\.0: rode npm install github:edsonvazlopes\/vnuv-id-client#v/);
    rmSync(join(raiz, "package-lock.json"));
    expect(item(raiz, "lockfile")?.detalhe).toBe("package-lock.json não encontrado");
  });

  it("lockfile: num monorepo, vale o da raiz do repositório", () => {
    const repo = appVazio();
    mkdirSync(join(repo, ".git"));
    const web = join(repo, "apps/web");
    escrever(repo, "apps/web/package.json", JSON.stringify({ dependencies: { "vnuv-id-client": "github:x/vnuv-id-client#v1.2.3" } }));
    escrever(repo, "package-lock.json", lockfile({ "node_modules/vnuv-id-client": "1.2.3" }));
    expect(item(web, "lockfile")?.ok).toBe(true);
    // Versão própria do workspace, quando não foi içada para a raiz.
    escrever(repo, "package-lock.json", lockfile({ "node_modules/vnuv-id-client": "9.9.9", "apps/web/node_modules/vnuv-id-client": "1.2.3" }));
    expect(item(web, "lockfile")?.ok).toBe(true);
  });

  it("lockfile: sem tag no package.json, o item não aparece (o pacote já falha)", () => {
    expect(item(appVazio(), "lockfile")).toBeUndefined();
  });

  it("transpile: só cobrado de app Next.js", () => {
    expect(item(appVazio(), "transpile")).toBeUndefined();
    const raiz = appVazio({ dependencies: { next: "16.0.0" } });
    escrever(raiz, "next.config.mjs", "export default {};\n");
    expect(item(raiz, "transpile")?.ok).toBe(false);
  });

  it("arquivos: dois vnuv-id-config.ts é falha", () => {
    const raiz = appGerado();
    escrever(raiz, "src/outro/vnuv-id-config.ts", "export {};\n");
    expect(item(raiz, "arquivo:vnuv-id-config.ts")?.detalhe).toMatch(/mais de um/);
  });

  it("arquivos em node_modules e .worktrees não contam", () => {
    const raiz = appGerado();
    escrever(raiz, "node_modules/x/vnuv-id-config.ts", "export {};\n");
    escrever(raiz, ".worktrees/b/src/lib/vnuv-id-config.ts", "export {};\n");
    expect(item(raiz, "arquivo:vnuv-id-config.ts")?.ok).toBe(true);
  });

  it("rotas: sem guard e sem revokeSessionsForSubject é falha", () => {
    const raiz = appGerado();
    const caminho = join(raiz, "src/lib/vnuv-id-routes.ts");
    const codigo = readFileSync(caminho, "utf8").replace(/guard\(/, "semGuard(").replace(/revokeSessionsForSubject\(/, "semRevoke(");
    writeFileSync(caminho, codigo);
    expect(item(raiz, "rotas:guard")?.ok).toBe(false);
    expect(item(raiz, "rotas:backchannel")?.ok).toBe(false);
  });

  it("rota com lógica própria é falha", () => {
    const raiz = appGerado();
    escrever(
      raiz,
      "app/api/auth/vnuv-id/callback/route.ts",
      [
        'import { getVnuvIdRoutes } from "../../../../../src/lib/vnuv-id-routes";',
        "export async function GET(request: Request) {",
        "  console.log(request.url);",
        "  return getVnuvIdRoutes().callback(request);",
        "}",
      ].join("\n"),
    );
    expect(item(raiz, "rota:callback")?.detalhe).toMatch(/4 linhas de código/);
  });

  it("rota que importa o pacote direto é falha", () => {
    const raiz = appGerado();
    escrever(
      raiz,
      "app/api/auth/vnuv-id/start/route.ts",
      'import { createVnuvIdRoutes } from "vnuv-id-client";\nexport const GET = (r: Request) => createVnuvIdRoutes({} as never).start(r);\n',
    );
    expect(item(raiz, "rota:start")?.detalhe).toMatch(/não importa de vnuv-id-routes; importa vnuv-id-client direto/);
  });

  it("rota em src/app também vale", () => {
    const raiz = appGerado();
    const rota = readFileSync(join(raiz, "app/api/auth/vnuv-id/start/route.ts"), "utf8");
    rmSync(join(raiz, "app"), { recursive: true });
    for (const nome of ["start", "callback", "backchannel-logout"]) {
      const metodo = nome === "backchannel-logout" ? "POST" : "GET";
      const funcao = { start: "start", callback: "callback", "backchannel-logout": "backchannelLogout" }[nome];
      escrever(
        raiz,
        `src/app/api/auth/vnuv-id/${nome}/route.ts`,
        rota.replace("../../../../../src/lib/", "../../../../lib/").replace(/GET = .*/, `${metodo} = (request: Request) => getVnuvIdRoutes().${funcao}(request);`),
      );
    }
    expect(verificarApp(raiz).itens.filter((i) => i.id.startsWith("rota:") && !i.ok)).toEqual([]);
  });

  it("conformidade: aceita a chamada genérica e recusa teste que não chama a suíte", () => {
    const raiz = appGerado();
    const teste = join(raiz, "src/lib/vnuv-id-adapter.conformance.test.ts");
    expect(readFileSync(teste, "utf8")).toContain("checkVnuvIdAdapterConformance<AppUser>(");
    expect(item(raiz, "conformidade")?.ok).toBe(true);
    writeFileSync(teste, 'import "vnuv-id-client/conformance";\n');
    expect(item(raiz, "conformidade")?.ok).toBe(false);
  });

  it("sem-fluxo-proprio: função de protocolo fora dos três arquivos é falha; em teste, não", () => {
    const raiz = appGerado();
    escrever(raiz, "src/lib/meu-login.ts", 'import { buildAuthorizeUrl, type VnuvIdConfig } from "vnuv-id-client";\nexport { buildAuthorizeUrl };\n');
    escrever(raiz, "tests/proto.test.ts", 'import { verifyVnuvIdToken } from "vnuv-id-client";\nexport { verifyVnuvIdToken };\n');
    expect(item(raiz, "sem-fluxo-proprio")?.detalhe).toBe("funções de protocolo usadas fora de vnuv-id-*.ts: src/lib/meu-login.ts (buildAuthorizeUrl)");
  });

  it("sem-fluxo-proprio: import só de tipos não conta", () => {
    const raiz = appGerado();
    escrever(raiz, "src/lib/tipos.ts", 'import type { VnuvIdConfig } from "vnuv-id-client";\nexport type C = VnuvIdConfig;\n');
    expect(item(raiz, "sem-fluxo-proprio")?.ok).toBe(true);
  });

  it("doc: exige docs/integracao-vnuv-id.md", () => {
    const raiz = appGerado();
    rmSync(join(raiz, "docs/integracao-vnuv-id.md"));
    expect(item(raiz, "doc")?.ok).toBe(false);
  });

  it("doc: num monorepo, aceita a da raiz do repositório e não passa dela", () => {
    const repo = appVazio();
    mkdirSync(join(repo, ".git"));
    const web = join(repo, "apps/web");
    mkdirSync(web, { recursive: true });
    expect(item(web, "doc")?.ok).toBe(false);
    escrever(repo, "docs/integracao-vnuv-id.md", "# Integração\n");
    expect(item(web, "doc")).toMatchObject({ ok: true, titulo: "../../docs/integracao-vnuv-id.md" });
    // Acima do .git já é outro repositório: a doc de lá não vale para este app.
    const externo = appVazio();
    escrever(externo, "docs/integracao-vnuv-id.md", "# Outro\n");
    const interno = join(externo, "app");
    mkdirSync(join(interno, ".git"), { recursive: true });
    expect(item(interno, "doc")?.ok).toBe(false);
  });

  it("linha de comando: código 1 fora do contrato e 0 conforme, com --json", () => {
    const cli = join(PACOTE, "bin/conformidade.mjs");
    const rodar = (raiz: string) => {
      try {
        return { codigo: 0, saida: execFileSync(process.execPath, [cli, raiz, "--json"], { encoding: "utf8" }) };
      } catch (e) {
        const erro = e as { status: number; stdout: string };
        return { codigo: erro.status, saida: erro.stdout };
      }
    };
    const fora = rodar(appVazio());
    expect(fora.codigo).toBe(1);
    expect(JSON.parse(fora.saida).conforme).toBe(false);
    const conforme = rodar(appGerado());
    expect(conforme.codigo).toBe(0);
    expect(JSON.parse(conforme.saida).contrato).toBe(CONTRATO.versao);
  });
});
