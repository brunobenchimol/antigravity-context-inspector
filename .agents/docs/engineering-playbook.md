# Handover Operacional, Memória Arquitetural & Decisões — `antigravity-context-inspector` (`v1.5.0+`)

> **Baseline:** `v1.5.0` (commit `6633634`, tag `v1.5.0` publicada no GitHub Releases com CI verde). **Companion obrigatório:** `agy-ctx-repo-probe-v1.5.0.md` (mapa integral dos 62 arquivos de código, 17 specs, 28 suites de teste, wire-fields protobuf, fórmulas de `src/core/`, CLI, Sidecar e hotspots). **Propósito:** Permitir que um novo chat assuma a continuidade de `v1.5.0+` sem perda de contexto tácito, sem redescobrir armadilhas já resolvidas e mantendo exatamente o mesmo padrão de engenharia e colaboração.

---

## 1. Filosofia do Produto & Invariantes Inegociáveis

 1. **100% Local, Offline e Zero Telemetria:** nenhuma chamada de rede externa, nenhuma CDN no HTML, nenhum OAuth ou CDP (`--remote-debugging-port`).
 2. **Zero Dependências Externas de Runtime no Plugin:** `dist/plugin/sidecars/monitor/main.mjs` (`format: "esm"`, `minify: false`) pode importar **exclusivamente** módulos nativos `node:*` (`node:fs`, `node:module`, `node:os`, `node:path`, `node:zlib`, mais `node:sqlite` via `createRequire(import.meta.url)`) e `sidecar_sdk`. Jamais deixar `bun:sqlite` ou pacotes npm vazarem para o bundle.
 3. **Leitura 100% *Read-Only* nas Bases do Antigravity:** nunca abrir `conversations/*.db` ou `conversation_summaries.db` ativos diretamente. Sempre copiar `.db`, `-wal` e `-shm` para um snapshot isolado em diretório temporário (`os.tmpdir()` / `ANTIGRAVITY_EXECUTABLE_DATA_DIR`) e limpar em `finally`.
    * **Exceção controlada de escrita:** apenas na exportação explícita de bundles (`CLI bundle --single-file|--zip|--dir` e Sidecar `Export ▾` via `bundle-save.ts`), com trava rígida (`403`) proibindo qualquer gravação dentro do `dataDir` do Antigravity (`~/.gemini/antigravity`, `conversations/`, `brain/`).
 4. **Núcleo Único (`src/core/`):** toda regra de parsing protobuf, classificação de eventos, intervalos de leitura, timestamps, hygiene, mineração e empacotamento vive em `src/core/` e é consumida igualmente pela CLI (Bun) e pelo Sidecar (Node.js).
 5. **Transparência Forense Acima de Heurísticas Categóricas:** nunca fabricar certeza onde o protocolo só entrega contadores brutos (exemplo canônico: `CACHE_BUST_IDLE` e `Prompt Cache Idle Ref. (5m)`).
 6. **Teto Rígido de `≤ 500` Linhas por Arquivo:** válido para `src/`, `scripts/` e `tests/`. Antes de adicionar funcionalidade em arquivo já próximo de 480 linhas, extrair módulo auxiliar puro.
 7. **Spec-First (SDD):** toda nova feature ou mudança arquitetural cria ou atualiza `.agents/spec/NNNN-nome.spec` antes de tocar em `src/`.
 8. **Ferramenta 100% Genérica & Higienizada:** zero caminhos absolutos de máquina local, zero nomes de projetos privados e zero IDs de sessões reais dentro de código, specs, testes ou README. Sessões reais entram apenas em sondagens e smoke tests *read-only* (gravando temporários em `/tmp/` e limpando ao final).
 9. **Testes Independentes de `dist/`:** `rm -rf dist && bun run typecheck && bun test && bun run build:plugin` deve sempre passar em clone limpo (mesma ordem do `AGENTS.md` e do `.github/workflows/release.yml`).
10. **Opt-in de Configuração & Idioma:** nunca editar `~/.gemini/config/config.json` silenciosamente; interface do Sidecar sempre em **inglês** com CSS `--ci-*` compatível com Light/Dark mode.

---

## 2. Modelo de Operação & Divisão de Papéis (Como Trabalhamos)

O desenvolvimento funciona em tríade bem definida:

* **Usuário (Product Owner, Auditor & Operador Local):** define prioridades, reporta sintomas com prints reais do Sidecar/CLI, executa os prompts no agente local dentro do repositório, testa visualmente no Antigravity App e decide quando fechar e publicar cada release.
* **Este Chat (Arquiteto Principal & Engenheiro de Prompts):**
  * Discute trade-offs de design de forma direta, objetiva e sem enrolação, fechando lacunas antes de gerar código;
  * Redige prompts cirúrgicos, autocontidos e determinísticos para o agente local (com fases claras, gates de parada, orçamento de linhas e critérios de aceitação);
  * Audita rigorosamente cada entrega do agente (linhas `wc -l`, `typecheck`, `test`, imports de `main.mjs`, resultados de smoke tests e prints de UI) antes de aprovar o próximo passo ou o fechamento da release;
  * Quando surge um bug ou dúvida sobre o comportamento real do Antigravity (protobuf, SQLite, WebView, SDK), **nunca chuta**: exige **Fase 1 de Sondagem Empírica *Read-Only*** antes de qualquer edição.
* **Agente Local (Executor no Workspace):** executa as fases no repositório real usando Bun/Node/git, respeitando `AGENTS.md` e as SPECs, e devolve evidências verificáveis (outputs de comandos, contagens e diffs resumidos).

### Ritmo Canônico de Ciclo de Release

1. **Abertura (`X.Y.Z-dev`):**
   * Bump no `package.json` para `"X.Y.Z-dev"`;
   * Criação da SPEC `.agents/spec/00XX-*.spec` (ou atualização da SPEC ativa);
   * Implementação modular em commits locais atômicos (Conventional Commits: `feat(...)`, `fix(...)`, `refactor(...)`, `test(...)`, `style(...)`) — **sem criar tag e sem `git push`** durante o `-dev`.
2. **Gate Obrigatório em Cada Iteração `-dev`:**
   * `wc -l <= 500` em todos os arquivos criados/tocados;
   * `bun run typecheck && bun test && bun run build:plugin`;
   * Auditoria de imports de `dist/plugin/sidecars/monitor/main.mjs` (apenas `node:*` e `sidecar_sdk`);
   * Smoke tests reais *read-only* em sessões do ambiente local (removendo artefatos temporários em `/tmp/` ao fim);
   * Instalação multi-ambiente sem prompt: `bun run install:plugin -- --all`.
3. **Validação Real pelo Usuário:**
   * Usuário reinicia o Sidecar/Antigravity App (obrigatório para descarregar o processo antigo de memória) e valida visualmente e via CLI;
   * Micro-fixes entram como novos commits atômicos ainda em `X.Y.Z-dev`.
4. **Fechamento & Publicação (`vX.Y.Z`):**
   * Atualiza `package.json` de `"X.Y.Z-dev"` para `"X.Y.Z"`;
   * Simulação de clone limpo: `rm -rf dist && bun run typecheck && bun test && bun run build:plugin`;
   * Reinstala em todos os ambientes: `bun run install:plugin -- --all`;
   * Confirma `git status --short` contendo apenas `package.json`;
   * `git add package.json && git commit -m "chore(release): bump version to X.Y.Z" && git tag vX.Y.Z`;
   * Push não-interativo: `GIT_TERMINAL_PROMPT=0 git push origin main && GIT_TERMINAL_PROMPT=0 git push origin vX.Y.Z`;
   * Confirma o workflow `.github/workflows/release.yml` verde no GitHub Actions.

---

## 3. Descobertas Empíricas no Corpus Real (Evidências que Governam o Design)

Estas medições foram feitas em centenas de sessões reais (`608` `.db` no ambiente Windows/WSL) e fundamentam decisões críticas do `src/core/`:

### A. Leituras de Arquivo Paginadas vs. Duplicadas (`v1.4.1`, SPEC 0014)

* Agentes leem arquivos grandes em fatias disjuntas (`read_file` / `view_file` com `StartLine`/`EndLine` e cabeçalhos `Partial read (lines X-Y of Z)` / `Showing lines X-Y of Z`). Contar toda 2ª leitura do mesmo caminho como "Duplicate" gerava falsos alarmes severos em `Context Breakdown` e `Session Hygiene`.
* Solução consolidada em `src/core/file-read-intervals.ts`: união de intervalos fechados `[start, end]`, separação exata (`uniqueTokens + paginatedTokens + duplicateTokens === tokens`), fechamento finito em truncamento (`min(requestedEnd, start + returnedLines - 1)`, nunca `Infinity`/`NaN`), invalidação após qualquer tool de escrita e reset após `COMPACTION`.

### B. Títulos de Subagentes Homônimos (`v1.4.3`, SPEC 0015)

* Em `301/301` subagentes reais, `conversation_summaries.title` vem vazio, fazendo vários subagentes paralelos do mesmo papel (ex.: 8 `[ingestor_extractor]` rodando fatias distintas) parecerem idênticos.
* **Descoberta protobuf:** `conversation_summaries.raw_summary` já carrega `f17.f8.f1` (`agentName`/`role`) e `f17.f8.f2` (`taskTitle`) com **100% de cobertura** sem nenhum I/O adicional. No `.db` individual do filho, `trajectory_metadata_blob.data` (`f8.f1`/`f8.f2`) fornece a mesma informação diretamente; `invoke_subagent` no pai atua apenas como fallback.
* **Regra de truncamento:** `truncateSubagentLabel` corta o **miolo** com `…`, preservando obrigatoriamente o sufixo discriminante (`tempo-1`, `fatia-01`..`06`, `tempo-3`) e a tag `[<role>]`.

### C. Timestamps Nativos, Semântica de `Gap` e Proibição de *Carry-Over* (`v1.4.4`, SPEC 0016)

* `gen_metadata` **não contém** timestamps (`0/N`).
* Antes da `v1.4.4`, o parser lia timestamps apenas de `toolSteps` (`step_type = 132`), deixando turnos `PLANNER_RESPONSE` sem `tool_calls` (exatamente respostas finais ao usuário que precedem pausas humanas longas) com `Time: —` e causando:
  1. *Carry-over* silencioso de `prevLastTs` (pulando `T_{n-1}` sem timestamp e subtraindo `T_n - T_{n-2}`, gerando falsos `CACHE_BUST_IDLE`);
  2. Cegueira quase total da `TTL Curve` nos buckets `>= 5m` (`229` descartes por `gap_inválido` só em `Gemini Neon (High)`).
* **Descoberta protobuf (corpus de 608 `.db`, 43.398 turnos):** `steps` (`step_type = 15`, `PLANNER_RESPONSE`, `step_payload.f5`) já grava diretamente no SQLite:
  * `meta.f1` (`createdAtMs`): **43.367 / 43.367 (100,00%)** — coincide ao segundo com `transcript.jsonl.created_at`;
  * `meta.f8` (`completedAtMs`): **43.365 / 43.367 (99,995%)**;
  * Pareamento com `gen_metadata`: **43.356 / 43.398 (99,90%)** — tornando totalmente desnecessário ler `transcript.jsonl` em runtime.
* **Por que `end(T_{n-1}) → start(T_n)` (`meta.f8 → meta.f1`):**
  * `tool.completedAtMs` (`step_type = 132`) produz deltas negativos frequentes com ferramentas assíncronas/background (`-6.4s` a `-66.1s`);
  * `start → start` mistura tempo de geração longo (ex.: `185.3s` gerando um plano) com ociosidade real;
  * `meta.f8 → meta.f1` foi **99,993% monotônico** em `42.722` pares consecutivos (apenas 3 anomalias negativas → tratadas como `gapFromPrevMs = null`).
* **Invariante de *carry-over*:** `prevSpan` **sempre** avança para `currSpan` (mesmo quando `null`). Nunca recuar para `T_{n-2}`.

### D. Curva Empírica de Prompt Cache & Transparência (`v1.4.4`, SPEC 0016)

* Medição real pós-fix sobre **38.925 transições limpas** (`ALL`, 301 sessões raiz, `gap_inválido = 3`):

| Faixa Idle | Hit Rate `< 200k` | Mediana Ret. `< 200k` | Hit Rate `>= 200k` | Mediana Ret. `>= 200k` |
| :--- | ---: | ---: | ---: | ---: |
| `0-2m` | `98.5%` | `98.6%` | `98.2%` | `99.2%` |
| `2-5m` | `84.0%` | `98.3%` | `80.7%` | `99.2%` |
| `5-8m` | `60.0%` | `97.1%` | `54.3%` | `98.9%` |
| `8-12m` | `47.0%` | `0.0%` | `38.9%` | `0.0%` |
| `12-20m` | `33.6%` | `0.0%` | `31.7%` | `0.0%` |
| `20-60m` | `14.9%` | `0.0%` | `8.6%` | `0.0%` |
| `>60m` | `1.4%` | `0.0%` | `2.2%` | `0.0%` |

* **Conclusão operacional:** o protobuf **não** expõe `cache_miss_reason`. Um `cache_read = 0` pode decorrer de **mutação de prefixo**, **eviction/troca de réplica no servidor** (mesmo com `Gap = 5s–19s`) ou **decaimento probabilístico por ociosidade** (sessões `> 260k` sobreviveram `12–13 min` com `98%–99%` de cache hit).
* **Decisão vinculante de UX:** manter o corte operacional de `5 min` (`300s`), mas **nunca** afirmar "TTL expirado". Usar `CACHE_BUST_IDLE`, `Cache Busts (idle ≥ 5m)`, card `Prompt Cache Idle Ref. (5m)`, badge âmbar `IDLE ≥5M` e tooltips explicativos em `CACHE_BUST` / `CACHE_BUST_IDLE` + legenda na `TTL Curve`.

---

## 4. Decisões de Produto, UX & Caminhos Explicitamente Rejeitados

| Tema | Decisão Adotada | Caminho Rejeitado (Não Reintroduzir) |
| :--- | :--- | :--- |
| **Comando de empacotamento** | Subcomando dedicado `agy-ctx bundle <id>` com modos mutuamente exclusivos (`stdout` padrão, `--single-file`, `--zip`, `--dir`) + `--to <path>` + `--compact` + `--no-climb`. | Flag `inspect --bundle --out <path>` (poluía `inspect` e exigia combinar 4 flags). |
| **Nomenclatura do bundle** | Determinística e sem timestamp: `agy-ctx-bundle-<rootShortId>` (`.md`, `.json`, `.zip` ou pasta). | Nomes com timestamp no diretório ou prefixo longo `agy-ctx-bundle-inspect-*`. |
| **JSON do bundle** | Um único **`bundle.json`** autossuficiente (`schemaVersion: 1`, com `meta.files`, `overview`, `mine`, `sessions`), **sempre incluído** em `--zip` e `--dir`. | Criar dois JSONs separados (`manifest.json` + `bundle.json`). |
| **Compactação ZIP** | Encoder PKZIP próprio em `src/core/zip-writer.ts` usando apenas `node:zlib` (`deflateRawSync`) + CRC-32 IEEE em TS puro. | Adicionar dependência externa (`jszip`, `archiver`, `fflate`, etc.). |
| **Exportação no Sidecar** | Gravação direta em disco via backend Node.js (`bundle-save.ts`, fallback `Downloads → Home → Temp`, trava `403` contra `protectedDirs`) + campo editável + confirmação persistente + `Copy Path` + `Copy Markdown` + `Copy JSON`. | Download via `<a download href="blob:...">` no navegador (bloqueado pela WebView). |
| **Harmonia visual `Subagents`** | Travessão `—` entre `<shortId>` e `<taskTitle> [<role>]` no header `Live`, linhas filhas e pílula de foco (`↳ <shortId> — <taskTitle>`). Na linha `Parent`, a pílula azul `Parent` serve como separador (sem `—` extra). | Duplicar `[role] [role]`, exibir `id — id` ou omitir o `taskTitle`. |
| **Sincronização da aba `Mine`** | Ao trocar de `Live`/`Turns & AUC` para `Mine` no escopo `Current`, sincronizar automaticamente com a sessão em foco (incluindo subagente focado). | Exigir re-seleção manual de sessão ao abrir `Mine`. |
| **Comportamento de popovers** | Popover `Export ▾` **nunca fecha automaticamente** ao clicar numa ação; mantém estado `Exporting...` e exibe confirmação verde ou erro vermelho persistente até `Esc`, clique fora ou toggle. | Fechar o popover imediatamente no clique ou usar `catch {}` silencioso. |

---

## 5. Post-Mortem de Pegadinhas Técnicas (Não Regredir)

1. **WebView do `AUX_PANE` bloqueia `<a download href="blob:...">` silenciosamente:**
   * O clique programático em `<a download>` não lança exceção JS, mas nenhum arquivo é gravado pelo host. Qualquer exportação de arquivo no Sidecar deve passar por gravação em disco no backend Node.js (`bundle-save.ts`), retornando tamanho real gravado e `savedPath` + botão `Copy Path`.
2. **Contrato real do `sidecar_sdk` (`sidecar_sdk.d.ts`) e transporte de `/api/bundle`:**
   * `SidecarApp` expõe apenas `app.page(path, fn)` e `app.api(path, fn)` (não existe rota GET raw com headers binários arbitrários).
   * No frontend (`bundle-ui.js`), `window.sidecar.fetch` pode entregar respostas em formatos distintos (objeto minimal `Response`, envelope `{ ok, body }` ou **`BundleDocument` JSON bruto** `{ meta, overview, mine, sessions }`). O bug do `Copy JSON` em `1.5.0-dev` aconteceu porque `JSON.parse` teve sucesso no `BundleDocument` bruto e o código exigiu `.body` de envelope. Manter sempre os testes de `tests/sidecar-bundle-ui.test.ts` cobrindo todos esses formatos.
3. **Pré-carga server-side de `defaultDir` no HTML:**
   * `main.ts` injeta `window.__AGY_DEFAULT_EXPORT_DIR__` e `window.__AGY_DEFAULT_EXPORT_SOURCE__` no carregamento de `/` para o popover `Export ▾` abrir preenchido em `0 ms` sem depender de roundtrip assíncrono nem travar em placeholder `Loading...`.
4. **Processo antigo do Sidecar em memória no Antigravity App:**
   * Após `bun run install:plugin -- --all`, o Antigravity mantém o processo anterior de `main.mjs` rodando até o Sidecar/App ser reiniciado. Se uma rota nova retornar `400` inesperado ou a UI parecer desatualizada logo após instalar, confirmar reinício do Sidecar primeiro.
5. **Ordem do CI em clone limpo (`.github/workflows/release.yml`):**
   * O CI executa `Typecheck → Run tests → Build plugin bundle` com `dist/` ausente (`.gitignore`). Na 1ª tentativa da `v1.5.0`, um teste verificando `existsSync("dist/plugin/.../bundle-ui.js")` quebrou o release no GitHub Actions apesar de passar localmente. **Regra permanente:** testes em `tests/` nunca podem depender de `dist/`; verificações de artefatos gerados pertencem ao step pós-build do `release.yml`.
6. **Retag no GitHub Actions:**
   * Se for necessário mover uma tag remota já enviada, apagar antes a tag remota (`git push origin :refs/tags/vX.Y.Z`) e só então enviar a nova (`git push origin vX.Y.Z`) para garantir disparo limpo do workflow `release.yml`.
7. **Dual Runtime (`bun:sqlite` vs `node:sqlite`):**
   * Nunca importar `bun:sqlite` em `src/core/` ou `src/sidecar/`. O Sidecar usa exclusivamente `src/storage/node-sqlite.ts` (`createRequire(import.meta.url)("node:sqlite")`, marcado como `external` no `Bun.build`).

---

## 6. Backlog Técnico & Hotspots Priorizados para `v1.5.0+`

Extraído diretamente da sonda forense em `v1.5.0` (`agy-ctx-repo-probe-v1.5.0.md`, Seções 3 e 10):

### Trilha A — Candidata Natural à `v1.5.1` (Hardening, Paridade & Margem de Linhas)

**1. Bugs/Inconsistências Reais Já Identificados:**

* `src/core/analyzer.ts:267,302`: `toolPareto.errors` checa apenas `s.hasError`, perdendo erros de `status === 4|7` e `run_command` exit `!= 0` (alinhar para `s.isError`, igual a `mine.ts`, `session-hygiene.ts` e `subagent-tree.ts`).
* `src/core/analyzer.ts:363`: `longContextTurns` usa `totalInputTokens > 200_000`, enquanto `live-metrics.ts`, `routing.ts` e `ttl-curve.ts` usam `>= 200_000`.
* `src/sidecar/client.js:423`: filtro `Events Only` usa `t.event !== "NORMAL"` (omite `T0` / `genIdx === 0`), divergindo da CLI `formatSessionInspectMd` e de `bundle-markdown.ts` (`|| t.genIdx === 0`).
* `src/core/bundle.ts:336`: passa `nowMs: Date.now()` para `minePatterns` em vez de derivar de `params.generatedAt` (afeta determinismo em snapshots/testes).
* `src/cli/help.ts` & `src/cli/index.ts`: `formatCommandHelp("watch")` omite `--max-idle` e `--include-subagents`; `doctor` ignora `--format json`; `parseArgs` aceita `=` apenas para `--sessions=`.
* `SPEC 0004` vs código: documentar/alinhar que `DEFAULT_CONTEXT_LIMIT` atual é `1_000_000` (`live-metrics.ts:5`), não `512_000`.

**2. Descompressão Obrigatória da Zona Crítica (`>= 480` linhas) Antes de Novas Features:**

* `src/sidecar/cache.ts` (**497**, margem 3), `src/sidecar/mine-api.ts` (**494**, margem 6), `src/sidecar/client.js` (**493**, margem 7), `src/sidecar/bundle-ui.js` (**487**, margem 13), `src/core/bundle.ts` (**483**, margem 17), `src/cli/watch.ts` (**481**, margem 19), além de `src/sidecar/index.html` (**464**).
* **Extrações limpas recomendadas:**
  * `src/sidecar/session-decode.ts`: unificar `toSessionSummary`, `decodeSessionWithBreakdown` e `decodeMineSessionInput` (hoje duplicados entre `bundle-api.ts` e `mine-api.ts`);
  * `src/sidecar/ui-utils.js`: centralizar `abbreviateModel`, `compactPath`, `cleanDisplayPath`, `cleanSessionLabel` (hoje replicados nos scripts browser);
  * `src/sidecar/styles.css`: extrair as \~180 linhas de `<style>` inline de `index.html` (inlined por `main.ts` no mesmo padrão dos `.js`, lembrando de registrar em `SIDECAR_UI_FILES`);
  * `src/core/bundle-types.ts`: separar contratos de tipos de `bundle.ts` (mesmo padrão de `mine-types.ts`);
  * `src/cli/watch-formatter.ts`: extrair `formatWatch*` de `watch.ts`;
  * Centralizar constantes duplicadas (`CACHE_TTL_MS`, `LONG_CONTEXT_THRESHOLD`) em `live-metrics.ts` e eliminar `formatMineHelp()` duplicado em `mine-formatter.ts`.

### Trilha B — Pontos Naturais de Extensão (`v1.6.0+`)

* Novo painel ou comando on-demand segue o padrão consolidado: motor puro em `src/core/` → serviço LRU em `src/sidecar/` com injeção `deps` → registro em `main.ts` → asset `*-ui.js` registrado em `SIDECAR_UI_FILES` (`scripts/install-plugin.ts`) → testes unitários independentes de `dist/`.
* `BundleDocument` (`schemaVersion: 1`) e `bundle-api.ts` já estão prontos para alimentar exportações futuras (ex.: exportação de relatório `Mine` ou `TTL Curve` a partir das respectivas abas).

---

## 7. Esqueletos Canônicos de Prompt para o Agente Local

### A. Ciclo de Feature / Fix (`X.Y.Z-dev`)

```text
1. Ler AGENTS.md + SPEC anterior relevante; reforçar invariantes (Spec-First, <=500 linhas, zero deps externas, WAL read-only, sem caminhos privados, manter X.Y.Z-dev sem tag/push).
2. [Se envolver DB/protobuf/UI/SDK] Fase 1 — Sondagem Empírica Read-Only + Gate de Parada.
3. Fase 2 — Atualizar/criar SPEC + implementar no core/ + CLI + Sidecar (extraindo módulos se algum arquivo encostar em 480 linhas).
4. Fase 3 — Testes unitários (sem depender de dist/) + Gate:
   rm -rf dist && bun run typecheck && bun test && bun run build:plugin
   + auditoria de imports em dist/plugin/sidecars/monitor/main.mjs
   + smoke tests reais read-only (limpando /tmp ao final)
   + bun run install:plugin -- --all
   + commit atômico local (Conventional Commits).
5. Devolver: achados/causa raiz, wc -l dos arquivos tocados, saída do gate, auditoria de imports, smoke tests, output de --all e git log -n 3 --oneline.
```

### B. Fechamento & Publicação de Release (`vX.Y.Z`)

```text
1. Atualizar package.json de "X.Y.Z-dev" para "X.Y.Z".
2. Simular clone limpo CI: rm -rf dist && bun run typecheck && bun test && bun run build:plugin.
3. Auditar imports de dist/plugin/sidecars/monitor/main.mjs (apenas node:* e sidecar_sdk).
4. Reinstalar localmente: bun run install:plugin -- --all.
5. Confirmar git status --short (apenas package.json), commitar "chore(release): bump version to X.Y.Z" e criar tag vX.Y.Z.
6. Push não-interativo: GIT_TERMINAL_PROMPT=0 git push origin main && GIT_TERMINAL_PROMPT=0 git push origin vX.Y.Z.
7. Devolver resumo do gate, imports, --all, status do push, git log -n 4 --oneline e git tag -l "v1.*".
```