# 0008 — Session Hygiene ViewModel & Empirical Pattern Mining v2

Especificação SDD para a evolução v2 do minerador offline (`mine`), adição do placar por sessão alinhado à aba `Live` (`Tabela 5`), criação do ViewModel puro `SessionHygieneReport` e exposição em `inspect <id> --mine` (Etapa 1) e no Sidecar (`POST /api/session-hygiene` na aba `Turns & AUC`, Etapa 2).

---

## 1. Objetivo e Invariantes

* Preservar integralmente todas as invariantes do repositório:
  * **Zero dependências externas de runtime** em `src/core/`, `src/storage/`, `src/cli/` e no bundle do Sidecar (`main.mjs` usando apenas `node:*` e `sidecar_sdk`).
  * **Zero rede e zero telemetria.**
  * **Leitura 100% *read-only* via snapshot WAL isolado em `os.tmpdir()`** (ou `ANTIGRAVITY_EXECUTABLE_DATA_DIR` no Sidecar); nunca abrir `.db` vivo diretamente.
  * **Ferramenta 100% genérica:** proibido *hardcodar* nomes de projetos, funções de domínio ou caminhos específicos de um único repositório.
  * **Núcleo único (`src/core/`):** regras de normalização de comandos, atribuição passo→turno, cálculo de *Idle Tax*, Passo 0, *File Reads* (via `analyzeContextBreakdown`) e alertas de higiene são compartilhados entre `mine`, `inspect --mine` e Sidecar.
  * **Teto modular:** todos os arquivos criados ou modificados devem permanecer com **`≤ 500` linhas**.

---

## 2. Etapa 1 — Core & CLI (`mine` v2, Tabela 5, `SessionHygieneReport`, `inspect --mine`)

### 2.1 Normalizador de `run_command` para Blocos Multi-Linha e *Here-Strings* (`src/core/mine-command.ts`)

Extrai `normalizeCommandLine` de `src/core/mine-normalize.ts` (reexportado por compatibilidade) para `src/core/mine-command.ts`, corrigindo a ordem do pipeline:

1. **Desencapsulamento de wrappers compatível com multi-linha:** todas as expressões de `wsl`, `bash`/`sh`/`zsh`, `powershell`/`pwsh` e `cmd /c` utilizam quantificadores *dotAll* (`[\s\S]*`) para não falhar quando o corpo interno contém quebras de linha.
2. **Detecção sintática ANTES de normalizar barras (`\` → `/`) ou dividir por `;`/`|`/`\n`:**
   * Detecta blocos multi-linha (`>= 2` quebras de linha com sintaxe JS/TS/PowerShell/Python), *here-strings* PowerShell (`@' ... '@`, `@" ... "@`), *heredocs* POSIX (`<<'EOF'`, `<<EOF`), flags de avaliação inline (`bun -e`/`--eval`, `node -e`/`--eval`/`-p`, `python`/`python3 -c`) e pipes/scripts inline.
   * Classificação puramente sintática e genérica:
     * `bun -e` / `bun` com *heredoc* ou bloco inline JS/TS (`console.log`, `import `, `await `, etc.) → **`bun:inline_script`**
     * `node -e` / `node` com *heredoc* → **`node:inline_script`**
     * `python -c` / `python3 -c` / `python` com *heredoc* → **`py:inline_script`**
     * PowerShell inline (`$var =`, `Get-`, `Select-String`, `foreach`, `@'...'@`, `@"..."@`) → **`ps:inventory`** (quando predominar `Get-ChildItem`) ou **`ps:inline_script`**
   * **Invariante de qualidade:** nenhum fragmento cru de JS/TS (ex.: `console.log(...)`, `html.indexOf(...)`, `i);`) pode vazar para a Tabela 2.
3. **Demais regras canônicas preservadas:** `(bun|npm|pnpm|yarn) run <script>`, `bun test (full|targeted)`, `dotnet <subcmd>`, `git <subcmd>` e fallback de 2 tokens não-flag.

### 2.2 Saneamento do `Baseline T0` e Escopo de `Subagentes ignorados`

* **Ordem fixa de resolução do `Baseline T0`** (constante `DEFAULT_BASELINE_T0 = 19_822`):
  1. `--baseline-t0 <N>` explícito (`flag (--baseline-t0)`).
  2. Mediana de `T0 Fresh` das sessões raiz `NO_WORKSPACE` dentro do **próprio recorte filtrado**, **somente se `N_no_ws >= 3`** considerando apenas sessões com `turn0FreshInput >= 10_000`.
  3. Constante padrão `19_822` (`default (19_822)`).
  * Removido o scan secundário de sessões `NO_WORKSPACE` fora do recorte e removido o uso de P10 em amostra pequena.
* **Escopo de `Subagentes ignorados`:** filtros de `--sessions`, `--workspace` e `--days` são aplicados **antes** de contabilizar `subagentsIgnored`, tanto em `executeMineReport` quanto em `minePatterns`, garantindo que o cabeçalho reflita exatamente o recorte consultado.
* **Suporte a `--help` / `-h` no `mine`:** `bun run dev mine --help` (ou `-h`) imprime uso e todas as flags suportadas (`--sessions`, `--workspace`, `--min-turns`, `--days`, `--baseline-t0`, `--domain-path`, `--include-subagents`, `--data-dir`, `--format`, `--help`) e encerra com código `0` sem varrer a base.

### 2.3 Flag `--sessions`, IDs Filtrados no Cabeçalho e Tabela 5

* **Flag `--sessions <id1,id2,...>`** (aceita prefixos de 8 chars como `inspect` e `watch`):
  * Ignora `--days` e `--min-turns`.
  * Resolve os IDs a partir de `conversation_summaries.db` (ou fallback por prefixo no diretório) e abre **apenas os `.db` correspondentes** via snapshot WAL (`< 1s`).
  * Ajusta o piso mínimo de exibição da **Subtabela 2B** para **`>= 1` sessão** (mantendo `>= 2` ocorrências da cadeia) e da **Tabela 3** para **`>= 1` sessão**.
* **IDs das sessões filtradas no cabeçalho:**
  * Se `validSessions <= 15`, lista explicitamente IDs curtos (8 chars) e títulos.
  * Se `validSessions > 15`, exibe a contagem total e uma amostra dos primeiros IDs.
* **Breakdown de `File Reads` & Tabela 5 — Placar por Sessão (Janela Ativa & Releituras):**
  * Ao carregar cada sessão válida em `loadMineSessionInput`, lê o blob de `gN` via snapshot WAL (`includeLastGenBlob: true` + `selectLatestSnapshotBlob`), executa `analyzeContextBreakdown` de `src/core/context-breakdown.ts` e descarta o blob bruto imediatamente após extrair o resumo (mantendo baixo uso de RAM).
  * Colunas da Tabela 5 em `src/cli/mine-formatter.ts`:
    `Session | Workspace | Perfil | Turnos | T0 Fresh | Ctx Atual | Reads Únicos | Reads Duplicados | Top Duplicado`
  * Exibe **todas** as sessões quando `<= 20`; quando `> 20`, exibe o **Top 15** ordenado por `duplicateReadsTokens` decrescente + linha de resumo/total.
  * Paridade 100% com `bun run dev context <id>` e a aba `Live` em `Ctx Atual`, `Reads Únicos`, `Reads Duplicados` (blocos, tokens e `%` da janela ativa) e `Top Duplicado`.

### 2.4 ViewModel Puro `SessionHygieneReport` (`src/core/session-hygiene.ts`) & `inspect <id> --mine`

Função pura `buildSessionHygiene(analysis, steps, breakdown, options?): SessionHygieneReport` reutilizando `classifySessionProfile`, `normalizeCommandLine`, `isTransientArtifact`, `isBrainArtifact` e helpers compartilhados de atribuição passo→turno e `computeIdleSplit`:

1. **Identidade & Prefixo:** `profile`, `bitmask`, `t0Fresh`, `baselineT0`, `baselineSource`, `idleT0FreshEst`, `idleT0CacheEst`, `mcpCalls`.
2. **Passo 0 (`turnIndex` 1..3):** `usedSubagent`, `subagentCount`, `subagentDelta`, `implicitProbeT1T3`, `earlyReadAuc`, `topEarlyReads[]` (top 5 fora de artefatos transitórios).
3. **Comandos Normalizados (`run_command`):** `topCommands[]` (`bucket`, `calls`, `errors`, `errorRate`, `deltaTokens`, `auc`), `inlineScriptSharePct` (`0..100`), `inlineScriptCalls`, `totalCommandCalls`, `topChains[]` (`chain`, `kind`, `occurrences >= 2`).
4. **Churn de Escrita:** `topEditedFiles[]` (`path`, `editCalls`, `writeCalls`, `errors`, `deltaTokens`, `auc`) e `writeFileErrors`.
5. **Janela Ativa — File Reads (do `breakdown`):** `mode`, `currentContextTokens`, `uniqueReadsCount`, `uniqueReadsTokens`, `duplicateReadsCount`, `duplicateReadsTokens`, `duplicateSharePct` (`0..100`), `topDuplicateFiles[]` (top 5).
6. **Badges Determinísticos Genéricos (`alerts[]` com `{ code, severity: "OK" | "WARN" | "HIGH", message }`):**
   * `IMPLICIT_STEP0_PROBE` (`WARN`): `implicitProbeT1T3 === true` ou `earlyReadAuc > 1_000_000`.
   * `INLINE_SCRIPT_HEAVY` (`WARN` se `inlineScriptSharePct >= 30` ou `>= 5` chamadas de `*:inline_script` / `ps:inventory`; `HIGH` se `>= 50` ou `>= 10` chamadas).
   * `HIGH_CMD_ERROR_RATE` (`WARN`): qualquer bucket normalizado de comando com `calls >= 3` e `errorRate >= 0.3` (30%).
   * `WRITE_FILE_ERRORS` (`HIGH`): `errors(write_file) > 0`.
   * `ARTIFACT_BLOAT` (`WARN`): qualquer arquivo `BRAIN_ARTIFACT` (`.gemini/antigravity/brain/<uuid>/...`) com `deltaTokens > 5_000`.
   * `DUPLICATE_READ_BLOAT` (`WARN` se `duplicateSharePct >= 15` ou `duplicateReadsTokens >= 20_000`; `HIGH` se `>= 30` ou `>= 50_000`).

* **CLI `inspect <id> --mine`:** anexa a seção formatada **Higiene & Mineração da Sessão** (`formatSessionHygieneMd`) na saída Markdown e inclui `sessionHygiene` na saída JSON.

---

## 3. Etapa 2 — Sidecar API & UI (Escopo Futuro)

### 3.1 Paridade de Storage em `src/storage/node-sqlite.ts`

* Garantir que `loadConversationLiveNode` (ou helper dedicado sob demanda) exponha `step_payload` completo (incluindo `CommandLine`, `Path`) e `error_details` (`has_error`) mantendo o hot path de polling de 5s leve e isolado via snapshot WAL.

### 3.2 Endpoint Sob Demanda (`POST /api/session-hygiene`)

* Em `src/sidecar/main.ts` e `src/sidecar/cache.ts`, expor `app.api<{ conversationId?: string; forceRefresh?: boolean }, SessionHygieneReport>("/api/session-hygiene", ...)`:
  * Nunca executado no polling automático de `/api/state`.
  * Reutiliza cache em memória por assinatura `.db`/`-wal` (LRU limitado) e executa `analyzeContextBreakdown` + `buildSessionHygiene` sobre a cópia WAL read-only.

### 3.3 Accordion `▸ Session Hygiene` na Aba `Turns & AUC` (`src/sidecar/index.html`)

* Adicionar accordion colapsável **`▸ Session Hygiene`** (fechado por padrão) na aba `Turns & AUC`:
  * Dispara `POST /api/session-hygiene` sob demanda ao expandir.
  * Exibe pílulas de badges (`OK` / `WARN` / `HIGH`), resumo de Prefixo & Passo 0, Top Comandos Normalizados, Churn de Escrita e Duplicatas da Janela Ativa, usando variáveis `--ci-*` e interface integralmente em inglês.

---

## 4. Critérios de Aceite (Etapa 1)

1. `wc -l` de todos os arquivos criados/modificados `≤ 500` linhas.
2. `bun run typecheck` com 0 erros (`strict` + `noUncheckedIndexedAccess`).
3. `bun test` 100% passando sem `SKIP`, cobrindo `tests/mine.test.ts` e `tests/session-hygiene.test.ts`.
4. `bun run build:plugin` passando sem erros.
5. Execução validada de `mine --help`, `mine --domain-path /cases/ --days 1`, `mine --sessions ...` e `inspect <id> --mine`.
