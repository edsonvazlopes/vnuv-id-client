# vnuv-id-client

Camada de protocolo e orquestração compartilhada para apps do ecossistema VNUV delegarem
login ao [VNUV ID](https://id.vnuv.net) (Identity Provider OIDC central do ecossistema).

Este pacote existe pra que integrar um novo app ao VNUV ID seja instalar uma dependência e
implementar uma interface pequena — não ler um guia e reimplementar tudo do zero. O `nicho`
é a implementação de referência que consome este pacote.

## O que este pacote resolve (e o que não resolve)

Resolve, de forma idêntica em qualquer runtime (Node/Vercel ou Cloudflare Workers):

- Gerar `state`, `nonce` e par PKCE, montar a URL de autorização e conferir o `nonce` no `id_token`.
- Trocar o `code` por tokens, verificar o `id_token` (assinatura/issuer/audience via JWKS
  remoto), buscar o perfil real no `/me` (userinfo) e conferir que o `sub` bate nos dois passos.
- A política de auto-vínculo de conta (seção 12 do `PLANO_ECOSSISTEMA_VNUV.md`): recusar perfil
  sem e-mail verificado no VNUV ID → achar por `sub` → se não achar, achar por e-mail; recusar
  (`IDENTITY_CONFLICT`) se essa conta já é de outro `sub`, ou vincular (sem duplicar),
  descartando antes as credenciais locais se a conta local nunca verificou o e-mail → ou criar
  conta nova → checar bloqueio de conta → checar MFA → só então criar sessão.
- As rotas `start`, `callback` e `backchannel-logout` (`createVnuvIdRoutes`, desde a v0.4.0):
  cookie de `state`/PKCE, validação do destino de retorno, `prompt=login` depois de "Sair" e
  verificação do Logout Token.
- Uma suíte de conformidade do adapter (`vnuv-id-client/conformance`).

**Não resolve** (fica no app cliente, por design):
- O middleware/redirect automático quando a pessoa está deslogada (decisão de UX de cada app).
- Como o app guarda usuário/sessão no seu próprio banco — isso é o `VnuvIdAdapter`.
- A resposta depois do login (cookie de sessão, tela de MFA), que o app monta em `onLoginResult`.
- Limite de taxa, e-mail e auditoria: o app liga pelos ganchos `guard` e `onAuthEvent`.
- O que um fluxo próprio do app faz com a identidade verificada (ex.: reautenticação do Nicho),
  que entra em `purposes`.

## Instalação

```json
{
  "dependencies": {
    "vnuv-id-client": "github:edsonvazlopes/vnuv-id-client#v0.10.1"
  }
}
```

Em Next.js, adicione ao `next.config.ts`:

```ts
const nextConfig = {
  transpilePackages: ["vnuv-id-client"],
};
```

Sempre fixe uma **tag exata** (`#v0.10.1`), nunca `#master` nem um hash de commit — assim
atualizar de versão é um diff de uma linha, revertível sem migração de dados, e todos os apps do
ecossistema ficam na mesma tag (`eco-vnuv/docs/padrao-integracao-vnuv-id.md`).

## Uso

Integrar um app são quatro passos: registrar o client, configurar três variáveis, implementar o
adapter e criar três arquivos de rota de uma linha. Todos os apps do ecossistema usam Next.js;
a camada de rotas usa só `Request`/`Response` da Fetch API e roda em Node, na Vercel e no
Cloudflare Workers (OpenNext).

### 1. Registrar o client

Ainda não há painel admin: registre rodando `scripts/register-oidc-client.ts` no repo
`vnuv-id`, com `redirect_uri` do callback e `backchannel_logout_uri`. Guarde
`VNUV_ID_ISSUER`, `VNUV_ID_CLIENT_ID` e `VNUV_ID_CLIENT_SECRET`.

### 2. Implementar o `VnuvIdAdapter`

O adapter é a ponte entre o pacote e o banco e a sessão do app.

```ts
import type { VnuvIdAdapter } from "vnuv-id-client";

const adapter: VnuvIdAdapter<MeuUser> = {
  findExternalIdentity: (providerSub) => db.externalIdentity.findByProviderSub(providerSub),
  findUserById: (id) => db.user.findById(id),
  findUserByEmail: (email) => db.user.findByEmail(email),
  createExternalIdentity: (user, providerSub, email) =>
    db.externalIdentity.create({ userId: user.id, providerSub, email }),
  createUserWithExternalIdentity: (email, providerSub) =>
    db.user.createWithExternalIdentity(email, providerSub), // sem senha local
  markUserEmailVerified: (user) => db.user.markEmailVerified(user.id),
  // Vínculo por e-mail só confia na conta local que provou o e-mail. Se não provou, o pacote
  // chama discardLocalCredentials antes de vincular (evita sequestro de conta pré-criada).
  isUserEmailVerified: (user) => user.emailVerifiedAt !== null,
  // Conta já ligada a outro sub não é vinculada por e-mail (e-mail reaproveitado depois de uma
  // exclusão no VNUV ID): o login devolve IDENTITY_CONFLICT.
  hasExternalIdentity: (user) => db.externalIdentity.existsForUser(user.id),
  discardLocalCredentials: (user) =>
    db.user.discardCredentials(user.id), // senha, MFA, dispositivos de confiança, sessões, tokens
  isAccountLocked: (user) => Boolean(user.lockedUntil && user.lockedUntil > new Date()),
  // ctx.idpSecondFactor: o VNUV ID já pediu segundo fator nesta autenticação (`amr`).
  getMfaRequirement: (user, ctx) =>
    user.mfaEnabled && !ctx.idpSecondFactor ? { challengeToken: gerarChallenge(user) } : null,
  createSession: (user, opts) => criarSessaoLocal(user, opts.remember),
  // opcional: VNUV ID é a fonte de verdade de nome/e-mail — atualiza a cada login.
  // `profile.picture` (foto) e `profile.avatarColor` (cor das iniciais) vêm juntos desde a 0.9.0.
  syncProfile: (user, profile) => db.user.syncFromVnuvId(user.id, profile),
  onAuthEvent: (event) => auditLog.write(event), // opcional
};
```

### 3. Montar as rotas

```ts
// src/vnuv-id.ts
import { createVnuvIdRoutes } from "vnuv-id-client";

export const vnuvId = createVnuvIdRoutes({
  config: {
    issuer: process.env.VNUV_ID_ISSUER!,
    clientId: process.env.VNUV_ID_CLIENT_ID!,
    clientSecret: process.env.VNUV_ID_CLIENT_SECRET!,
  },
  redirectUri: "https://seuapp.vnuv.net/api/auth/vnuv-id/callback",
  cookiePrefix: "seuapp",
  adapter: (request) => criarAdapter(request), // uma instância por requisição
  onLoginResult: (result, { returnTo }) => {
    if (result.ok) return Response.redirect(new URL(returnTo, "https://seuapp.vnuv.net"), 302);
    if (result.code === "MFA_REQUIRED") return redirecionarParaMfa(result.mfa.challengeToken);
    return Response.redirect("https://seuapp.vnuv.net/login?error=" + result.code, 302);
  },
  revokeSessionsForSubject: (sub) => encerrarSessoesDoSub(sub),
  guard: (request, route) => limiteDeTaxa(request, route), // opcional: Response interrompe
});
```

```ts
// app/api/auth/vnuv-id/start/route.ts
export const GET = (request: Request) => vnuvId.start(request);
// app/api/auth/vnuv-id/callback/route.ts
export const GET = (request: Request) => vnuvId.callback(request);
// app/api/auth/vnuv-id/backchannel-logout/route.ts
export const POST = (request: Request) => vnuvId.backchannelLogout(request);
```

O que as rotas fazem:

- `start?returnTo=/caminho`: guarda `state`, `nonce`, verificador PKCE e destino num cookie httpOnly de
  10 minutos (`{prefixo}_vnuv_oauth`) e redireciona ao VNUV ID. `purpose=force-login` manda
  `prompt=login` (use depois de um "Sair" explícito); `purpose=signup` manda `prompt=create`.
  **Ainda não use `purpose=signup`:** o VNUV ID recusa `prompt=create` (`invalid_request`,
  conferido em produção em 2026-12-17). Até ele aceitar, "Criar conta" no app leva ao login comum,
  que tem o link de cadastro dentro da interação.
- `callback`: confere o `state`, troca o code, verifica o id_token (com o `nonce`), busca o `/me`, confere o
  `sub` dos dois, recusa e-mail não verificado e aplica a política de conta
  (`completeVnuvIdLogin`). Apaga o cookie do fluxo em toda resposta, inclusive nas de erro.
  Erros vão para `onError` ou, por padrão, para `/login?error={código}`.
- `backchannel-logout`: valida o Logout Token e chama `revokeSessionsForSubject`. Responde 200,
  ou 400 para token inválido ou falha ao encerrar (OIDC Back-Channel Logout 1.0).
- `returnTo` só aceita caminho interno; qualquer outra coisa vira `defaultReturnTo`.

Fluxos extras com a identidade já verificada, como reautenticar antes de uma ação sensível,
entram em `purposes`: `/start?purpose=reauth` termina em `purposes.reauth.complete(ctx)` em vez
do login.

Para que a reautenticação peça a senha de novo, mesmo com a sessão do VNUV ID aberta, declare
`reauthenticate` no purpose:

```ts
purposes: {
  reauth: {
    reauthenticate: { maxAgeSeconds: 300 },
    async complete({ profile, authTime }) {
      // confira que profile.sub é a conta da sessão local e emita a prova de reautenticação
    },
  },
},
```

O authorize sai com `prompt=login` e `max_age=0`, e o callback só chama `complete` se o
`id_token` trouxer `auth_time` de no máximo `maxAgeSeconds` atrás; senão responde
`reauth_required`. Sem `reauthenticate`, o purpose aceita a sessão SSO como está.

### 4. Testes de conformidade do adapter

O contrato do adapter tem uma suíte pronta. Rode no teste do app, contra o banco de teste:

```ts
import { checkVnuvIdAdapterConformance } from "vnuv-id-client/conformance";

it("adapter do VNUV ID cumpre o contrato", async () => {
  const failures = await checkVnuvIdAdapterConformance({
    createAdapter: () => criarAdapter(),
    uniqueEmail: (tag) => `conf-${tag}-${crypto.randomUUID()}@test.invalid`,
    seedVerifiedUser, seedUnverifiedUserWithCredentials, seedLockedUser,
    userId: (u) => u.id,
    hasLocalCredentials, countSessions, countUsersByEmail, cleanup,
  });
  expect(failures).toEqual([]);
});
```

Ela cobre conta nova, login repetido, vínculo com conta verificada (mantém a senha), vínculo
com conta não verificada (perde todo acesso local), conta já vinculada a outro `sub` (recusa) e
conta bloqueada. App que não guarda o e-mail da conta declara `storesEmail: false`: os cenários de
vínculo saem, e outro `sub` com o mesmo e-mail precisa cair numa conta nova.

### 5. Redirect automático quando deslogado

Fica no middleware/edge do seu app, não em `useEffect` (evita flash da tela antiga). Depois
de um logout explícito, mande para `/api/auth/vnuv-id/start?purpose=force-login`: sem
`prompt=login`, a sessão do VNUV ID reautentica na hora e "Sair" parece quebrado.

### Peças avulsas

As funções de protocolo (`createState`, `createPkcePair`, `buildAuthorizeUrl`,
`exchangeCodeForTokens`, `verifyVnuvIdToken`, `fetchVnuvIdUserinfo`, `verifyVnuvIdLogoutToken`) e
o orquestrador (`completeVnuvIdLogin`, `handleVnuvIdCallback`) continuam exportados, para testes e
para a camada de rotas. Num app do ecossistema, usá-los fora de `vnuv-id-*.ts` é fluxo próprio, e o
verificador acusa (item `sem-fluxo-proprio`).

## Contrato do app: gerador e verificador

O formato da integração num app é o contrato v1, definido em
`eco-vnuv/docs/padrao-integracao-vnuv-id.md` (seção "Contrato v1"). O pacote traz dois executáveis
que o aplicam. Rode sempre a versão mais recente do pacote, e não a que o app fixou: é ela que sabe
a versão mínima exigida.

```bash
# App novo: escreve os três arquivos, as três rotas de uma linha, o teste de conformidade e
# docs/integracao-vnuv-id.md. Nunca sobrescreve arquivo existente.
npx --yes --package=github:edsonvazlopes/vnuv-id-client vnuv-id-init --app <nome> [--dir src/lib] [--dry-run]

# Qualquer app: confere o contrato e sai com código 1 se faltar algo.
npx --yes --package=github:edsonvazlopes/vnuv-id-client vnuv-id-conformidade [pasta] [--json]
```

O gerador deixa com `throw new Error("TODO ...")` o que é do app: o acesso ao banco no adapter, a
criação da sessão, o encerramento de sessões no back-channel e as funções do teste de
conformidade. Até esses pontos existirem, o teste de conformidade falha.

O verificador lê os arquivos do app, sem rodá-lo, e confere:

| Item | O que exige |
| --- | --- |
| `pacote` | `vnuv-id-client` fixado numa tag (`#vX.Y.Z`) igual ou mais nova que a mínima do contrato |
| `lockfile` | O `package-lock.json` (o do app ou, num monorepo, o da raiz) instala a mesma versão da tag. Mudar só o `package.json` não atualiza dependência do GitHub: instale com `npm install github:edsonvazlopes/vnuv-id-client#vX.Y.Z` |
| `transpile` | Em app Next.js, `transpilePackages` com `vnuv-id-client` no `next.config` |
| `arquivo:*` | Exatamente um `vnuv-id-config.ts`, um `vnuv-id-adapter.ts` e um `vnuv-id-routes.ts` |
| `rotas:pacote`, `rotas:guard`, `rotas:backchannel` | `vnuv-id-routes.ts` chama `createVnuvIdRoutes` e define `guard` e `revokeSessionsForSubject` |
| `rota:*` | `start`, `callback` e `backchannel-logout` em `app/api/auth/vnuv-id/` (ou `src/app/`), cada uma só repassa para `vnuv-id-routes` |
| `conformidade` | Um teste importa `vnuv-id-client/conformance` e chama `checkVnuvIdAdapterConformance` |
| `sem-fluxo-proprio` | Nenhuma função de protocolo importada fora de `vnuv-id-*.ts` e dos testes |
| `doc` | `docs/integracao-vnuv-id.md` existe no app ou, num monorepo, na raiz do repositório |

Os itens que dependem de banco, de outro repositório ou de navegador (client registrado, tema no
VNUV ID, middleware, "Sair", ícones, legado do login próprio) saem na lista "Conferir à mão".

## Pitfalls já sofridos

- `id_token` não traz e-mail/nome — vem só do `/me` (por isso `handleVnuvIdCallback` já faz
  isso por você).
- Cookie de `Cross-Origin-Resource-Policy: same-origin` em toda resposta bloqueia o favicon do
  seu app na vitrine do VNUV ID (`/account`) — abra exceção `cross-origin` só pra assets
  estáticos públicos.
- Logout do seu app não desloga do VNUV ID (comportamento correto de SSO) — use
  `prompt=login` depois de um logout explícito, senão a sessão do VNUV ID reautentica na hora
  e "Sair" parece quebrado.

Lista completa e ADRs relacionados: `vnuv-id/docs/integracao-clientes-oidc.md`.

## Desenvolvimento

```
npm install
npm run typecheck
npm test
```
