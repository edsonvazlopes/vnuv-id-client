# Changelog

Formato baseado em [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/).

## [0.10.2] - 2026-12-23

### Corrigido

- Verificador: o item `doc` aceita `docs/integracao-vnuv-id.md` na raiz do repositório quando o
  app é um workspace de monorepo (vnuvCar, `apps/web`). Antes exigia a pasta `docs` dentro do app.
  A busca sobe da pasta do app até a que tem `.git`, a mesma regra do item `lockfile`, e não passa
  dela.

## [0.10.1] - 2026-12-23

### Corrigido

- Verificador: item novo `lockfile`. O `package-lock.json` tem de instalar a mesma versão da tag
  do `package.json`. Mudar só o `package.json` e rodar `npm install` mantém no lockfile o commit
  antigo de uma dependência do GitHub, sem aviso; o verificador dava "Conforme" mesmo assim
  (achado na atualização do vchat). Num monorepo com workspaces, o lockfile da raiz vale.
- Gerador: o limitador de taxa escrito em `vnuv-id-routes.ts` apaga as janelas vencidas quando
  passa de 10 mil chaves. Antes, cada IP novo ficava na memória para sempre.

## [0.10.0] - 2026-12-23

### Adicionado

- Executável `vnuv-id-conformidade` (`bin/conformidade.mjs`): confere, pela leitura dos arquivos
  do app, o contrato v1 de integração (`eco-vnuv/docs/padrao-integracao-vnuv-id.md`). Itens:
  tag do pacote, `transpilePackages`, os três arquivos, `createVnuvIdRoutes` com `guard` e
  `revokeSessionsForSubject`, as três rotas de uma linha, teste de conformidade do adapter,
  nenhuma função de protocolo fora dos arquivos da integração e `docs/integracao-vnuv-id.md`. Sai
  com código 1 quando falta algo; `--json` para scripts. Exporta `verificarApp` e `CONTRATO`.
- Executável `vnuv-id-init` (`bin/init.mjs`): gera a integração num app novo, no formato do
  contrato, sem sobrescrever arquivo existente. O que é do app fica marcado com `TODO`.
- Testes dos dois executáveis, incluindo a compilação do código gerado contra a API atual do
  pacote.
- CI no GitHub Actions (`.github/workflows/ci.yml`): `npm ci`, typecheck, testes e auditoria das
  dependências de produção em toda PR, push na `master` e tag.

### Compatibilidade

- Nada muda em tempo de execução: `src/` é o mesmo da 0.9.0. Os executáveis são JavaScript sem
  dependências, porque o Node não remove tipos de `.ts` dentro de `node_modules`.

## [0.9.0] - 2026-12-21

### Adicionado

- `picture` e `avatarColor` em `VnuvIdProfile`, lidos do userinfo (escopo `profile`). `picture` é
  a foto que a pessoa enviou no VNUV ID (claim `picture`, só https; http só em localhost);
  `avatarColor` é a cor das iniciais escolhida na conta (claim `vnuv_avatar_color`, `#RRGGBB`).
  Valores fora do formato são descartados. Com os dois, o app mostra o mesmo avatar que o VNUV ID
  sem consulta nova: chegam no login que já acontece, e o `syncProfile` guarda o que mudou.

### Compatibilidade

- Campos opcionais: sem foto, `picture` não vem; com um VNUV ID anterior à claim de cor,
  `avatarColor` também não. Nada muda para quem não usa.

## [0.8.0] - 2026-12-17

### Adicionado

- `reauthenticate: { maxAgeSeconds }` em `VnuvIdPurpose`. O `start` pede `prompt=login` e
  `max_age=0` no authorize, e o `callback` só chama `complete` se o `id_token` trouxer
  `auth_time` de no máximo `maxAgeSeconds` atrás (com 60 segundos de tolerância de relógio para
  o futuro); senão responde o erro novo `reauth_required`. A conferência do `auth_time` vale
  mesmo se alguém tirar o `prompt` da URL: a sessão SSO antiga traz um `auth_time` velho.
- `authTime` no contexto do `complete` e no retorno de `verifyVnuvIdToken` (claim `auth_time`,
  presente quando o authorize pede `max_age`).

### Compatibilidade

- Purpose sem `reauthenticate` continua igual: aceita a sessão SSO, como na 0.7.0.
- `VnuvIdRouteErrorCode` ganhou `reauth_required`; um `onError` com `switch` exaustivo precisa do
  caso novo.

## [0.7.0] - 2026-12-17

### Adicionado

- `nonce` no fluxo de login (OIDC Core 1.0, seção 3.1.2.1). A rota `start` gera o valor, guarda
  no cookie do fluxo e envia no authorize; o `callback` exige que o `id_token` traga o mesmo valor
  e, se não trouxer, responde `exchange_failed`. O VNUV ID (oidc-provider) já devolve o `nonce`
  no `id_token`, sem mudança do lado do IdP.
- `createNonce()`, `nonce` opcional em `buildAuthorizeUrl` e `handleVnuvIdCallback`, e
  `opts.nonce` em `verifyVnuvIdToken`, para quem monta o fluxo com as peças avulsas.

### Compatibilidade

- Quem usa `createVnuvIdRoutes` não muda nada no app.
- Login iniciado antes do deploy e concluído depois (até 10 minutos) encontra um cookie de fluxo
  sem `nonce` e responde `state_mismatch`; a pessoa só precisa entrar de novo.
- Nas peças avulsas, o `nonce` é opcional: sem ele, nada é conferido, como antes.

## [0.6.0] - 2026-12-16

### Adicionado

- Suíte de conformidade para app que não guarda o e-mail da conta (`storesEmail: false`): os
  cenários de vínculo por e-mail saem, e outro `sub` com o mesmo e-mail precisa cair numa conta
  nova. `lockUser` opcional cobre o cenário de conta bloqueada nesses apps.
- Aviso de harness incompleto quando um app que guarda e-mail não informa as funções de preparo.

### Corrigido

- O código-fonte compila em apps com `noUncheckedIndexedAccess` (o pacote é consumido como
  TypeScript cru e herda a configuração do app). O `tsconfig` do pacote passa a usar a mesma
  regra.

### Compatibilidade

- Harnesses existentes continuam valendo: `storesEmail` é `true` por padrão.

## [0.5.0] - 2026-12-16

Mudança incompatível: todo adapter precisa implementar `hasExternalIdentity`.

### Corrigido

- E-mail reaproveitado depois de exclusão no VNUV ID. Quem cria uma conta nova no VNUV ID com o
  e-mail de uma conta excluída tem outro `sub`; o vínculo por e-mail entregava a essa pessoa a
  conta antiga do app. Agora o vínculo por e-mail só vale para conta sem identidade do VNUV ID.

### Adicionado

- `VnuvIdAdapter.hasExternalIdentity(user)`.
- Resultado `{ ok: false, code: "IDENTITY_CONFLICT" }` e evento `identity_conflict`.
- Cenário "conta já vinculada a outro sub" na suíte de conformidade.

## [0.4.0] - 2026-12-14

### Adicionado

- `createVnuvIdRoutes(options)`: rotas `start`, `callback` e `backchannelLogout` prontas sobre
  `Request`/`Response` da Fetch API, sem dependência de framework. Cobre o cookie do fluxo
  (`state`, PKCE, destino e propósito num único cookie httpOnly de 10 minutos), a validação do
  `returnTo`, `purpose=force-login` (`prompt=login`), `purpose=signup` (`prompt=create`),
  propósitos do app (`purposes`), `guard` para limite de taxa e o back-channel logout.
- `safeReturnTo(value, fallback)`: aceita só caminho interno.
- `vnuv-id-client/conformance`: `checkVnuvIdAdapterConformance(harness)`, suíte do contrato do
  adapter para o app rodar contra o próprio banco de teste.

### Compatibilidade

- Nada muda para quem usa as peças avulsas ou o orquestrador direto.

## [0.3.0] - 2026-12-13

Mudança incompatível: todo adapter precisa implementar dois métodos novos.

### Corrigido

- Sequestro de conta pré-criada (P-026 do eco-vnuv). `completeVnuvIdLogin` vinculava a
  identidade do VNUV ID a qualquer conta local com o mesmo e-mail, mesmo quando o e-mail local
  nunca foi verificado, e quem cadastrou esse e-mail mantinha a senha. Agora, nesse caso, o
  orquestrador chama `discardLocalCredentials` antes de vincular.

### Adicionado

- `VnuvIdAdapter.isUserEmailVerified(user)`: se o e-mail da conta local foi verificado pelo app.
- `VnuvIdAdapter.discardLocalCredentials(user)`: remove senha, MFA, dispositivos de confiança,
  sessões e tokens antes do vínculo de uma conta não verificada.
- Evento `linked` com `credentialsDiscarded: boolean`, para o app auditar o descarte.

### Alterado

- `completeVnuvIdLogin` devolve `{ ok: false, code: "EMAIL_UNVERIFIED" }` quando o perfil do
  VNUV ID não tem e-mail verificado. Antes, só `handleVnuvIdCallback` fazia essa checagem.
- `markUserEmailVerified` é chamado sempre no vínculo por e-mail (o perfil já chega verificado).

## [0.2.0] - 2026-11-11

### Adicionado

- `verifyVnuvIdToken` devolve `amr` (RFC 8176) além do `sub`; `[]` quando o IdP não informa.
- `idpUsedSecondFactor(amr)` — se o VNUV ID já exigiu segundo fator nesta autenticação.
- `VnuvIdAdapter.getMfaRequirement(user, ctx)` recebe `ctx.idpSecondFactor`, para o app evitar
  pedir um segundo código quando o VNUV ID já pediu.
- `VnuvIdAdapter.syncProfile(user, profile)` opcional — mantém nome/e-mail locais em dia a cada
  login. Erros nele não bloqueiam o login.
- `verifyVnuvIdLogoutToken` — valida Logout Tokens de OIDC Back-Channel Logout 1.0.

### Alterado

- `completeVnuvIdLogin` aceita `opts.amr`; `handleVnuvIdCallback` repassa o `amr` do id_token.
  Adapters existentes continuam compilando (o segundo parâmetro de `getMfaRequirement` pode
  ser ignorado), e sem `amr` o comportamento é o mesmo da 0.1.x.

## [0.1.2] - 2026-09-29

### Corrigido

- Imports relativos internos (`./protocol.js`, `./orchestrator.js`, `./crypto-web.js`) trocados
  para extensionless (`./protocol`, `./orchestrator`, `./crypto-web`). A convenção de escrever
  `.js` em specifiers de arquivos `.ts` é entendida pelo `tsc` (por isso o typecheck do pacote
  nunca acusou nada), mas o bundler do Next.js, ao consumir o pacote como fonte TS crua via
  `transpilePackages`, não faz esse mapeamento — resultava em `Module not found` em runtime
  (só detectado rodando o app de verdade, não no typecheck nem nos testes unitários do pacote).

## [0.1.1] - 2026-09-29

### Corrigido

- `completeVnuvIdLogin` agora emite o evento `"linked"`/`"signup"` no momento em que a conta é
  resolvida, não só quando o login termina com sucesso. Na v0.1.0 esse evento só disparava após
  passar pelo gate de MFA — o que faria um app perder o alerta de "conta vinculada" (e o audit
  correspondente) sempre que a conta recém-vinculada/criada também tivesse MFA habilitado, já
  que o gate de MFA intercepta antes do fim do fluxo. Agora reproduz exatamente a ordem do
  Nicho em produção: vínculo/criação é registrado assim que acontece, independente do que o
  MFA decidir a seguir.

## [0.1.0] - 2026-09-29

### Adicionado

- Camada de protocolo (`protocol.ts`): PKCE/state, `buildAuthorizeUrl`, `exchangeCodeForTokens`,
  `verifyVnuvIdToken`, `fetchVnuvIdUserinfo` — portada de `nicho/src/lib/security/vnuv-id-oauth.ts`,
  trocando as chamadas de `crypto` do Node por Web Crypto para funcionar também em runtimes edge
  (Cloudflare Workers).
- Camada de orquestração (`orchestrator.ts`): `VnuvIdAdapter`, `completeVnuvIdLogin`,
  `handleVnuvIdCallback` — política de auto-vínculo por e-mail e gate de MFA idêntica à do Nicho
  em produção.
- Suíte de testes (protocolo + orquestrador com adapter fake em memória).
