# 0007 — Empirical Pattern Mining CLI (`mine`)

Especificação para o subcomando CLI offline e determinístico `bun run dev mine`, destinado à mineração empírica de padrões de uso (ociosidade de prefixo/MCP, comandos repetitivos, arquivos co-editados e Passo 0 / subagentes) sobre a base local de sessões do Antigravity.

---

## 1. Objetivo e Invariantes

* Preservar integralmente as invariantes do repositório:
  * **Zero dependências externas de runtime** em `src/core/`, `src/storage/` e `src/cli/`.
  * **Zero rede e zero telemetria.**
  * **Leitura 100% *read-only* via snapshot WAL isolado em `os.tmpdir()`:** reutiliza `loadSessionSummaries`, `loadConversationRaw` (`openBunReadOnlyDb`) e `scanSessionsResilient`; nunca abre `.db` vivo diretamente.
  * **Isolamento do hot path do Sidecar:** nenhuma alteração em `src/sidecar/*` ou `src/storage/node-sqlite.ts`.
  * **Teto modular:** todos os arquivos criados ou modificados devem permanecer com `≤ 500` linhas.

---

## 2. Descobertas Empíricas (Passo 0 — Schema Real de `steps`)

Sondagem read-only via snapshot WAL sobre as 306 sessões locais confirmou:
* `steps.status` (para `step_type = 132`):
  * `3`: concluído (Antigravity 2.x).
  * `5`: concluído (versões anteriores, sem `error_details`).
  * `6`: cancelado/interrompido (sem `error_details`).
  * `4` e `7`: erro explícito da tool (`error_details` sempre preenchido, ex.: argumentos inválidos, tool desconhecida, falha de permissão ou falha de MCP).
* **Exit code != 0 em `run_command`:** comandos que terminam com código diferente de zero gravam `status = 3` e `error_details = NULL`, porém `exec.f2.f1` (`resultText`) inicia com `Command exited with code <N>.` (`N >= 1`).
* **Campos JSON em `meta.f4.f3`:**
  * `run_command`: `CommandLine`, `WaitMsBeforeAsync`, `toolSummary`, `BypassSandbox`, `NotificationTimeoutSeconds`.
  * `edit_file`: `Path`, `Replacement`, `Target`, `Edits`.
  * `write_file`: `ArtifactMetadata`, `Content`, `Overwrite`, `Path`.
  * `read_file`: `Path`, `EndLine`, `StartLine`, `ByteOffset`.

---

## 3. Interface CLI e Filtros

```bash
bun run dev mine \
  [--workspace <all|nome>] \
  [--min-turns 5] \
  [--days <N>] \
  [--baseline-t0 <N>] \
  [--domain-path <substr>] \
  [--include-subagents] \
  [--data-dir <path>] \
  [--format md|json]
```

* **`--workspace <all|nome>`:** filtro case-insensitive sobre os URIs/nomes de workspace da sessão (padrão: `all` / todos).
* **`--min-turns <N>`:** mínimo de turnos (`gen_metadata`) para incluir a sessão na mineração (padrão: `5`). Sessões abaixo do corte são contabilizadas em `Descartadas (<min-turns)`.
* **`--days <N>`:** filtra sessões por `lastModifiedTime` dentro dos últimos `N` dias.
* **`--baseline-t0 <N>`:** sobrescreve o baseline de `T0 Fresh` para cálculo de `Δ T0 Ocioso`. Quando omitido, usa a mediana de `T0 Fresh` das sessões raiz `NO_WORKSPACE` válidas (ou o P10 das sessões raiz válidas caso não existam sessões `NO_WORKSPACE`), registrando valor e método de origem no cabeçalho.
* **`--domain-path <substr>`:** habilita a detecção do bit `HAS_DOMAIN_PATH` quando alguma chamada `read_file`/`edit_file`/`write_file` (e equivalentes legadas) contiver `<substr>` (case-insensitive).
* **`--include-subagents`:** inclui sessões com `parentConversationId` não vazio (por padrão são excluídas e contabilizadas em `Subagentes ignorados`).

---

## 4. Extensões no Parser e Storage

* **`src/core/steps.ts` (`ToolStepRecord` / `ParsedStep`):**
  * `commandLine?: string` — extraído sem truncamento de `meta.f4.f3` (`CommandLine`).
  * `targetPath?: string` — extraído de `meta.f4.f3` (`Path`, `path`, `AbsolutePath`, `TargetFile`) para `read_file`, `edit_file`, `write_file` e equivalentes.
  * `isError: boolean` — `true` quando `hasError` (`error_details` não vazio), `status === 4 || status === 7`, ou `toolName === "run_command"` com prefixo `Command exited with code [1-9]\d*` em `exec.f2.f1`.
* **`src/storage/bun-sqlite.ts`:**
  * `loadConversationRaw` preserva seleção retrocompatível de `status` e `has_error` (derivado de `error_details`).
  * `loadSessionSummaries` expõe `parentConversationId` a partir de `conversation_summaries.parent_conversation_id` e `conversation_parents`.

---

## 5. Normalização, Artefatos Transitórios e Classificação (`src/core/mine-normalize.ts`)

### 5.1 Caminhos e Artefatos Transitórios
* Normalização de barras (`\` → `/`), normalização de letra de drive Windows (`C:/` → `c:/`) e mapeamento de `/mnt/<drive>/` ↔ `<drive>:/` para relativização case-insensitive contra `workspaceRoot`.
* Classificadores de artefatos transitórios (excluídos das Tabelas 3 e 4B e da detecção de escrita de código/doc):
  * `isBrainArtifact(path)`: `.gemini/antigravity/brain/<uuid>/...`
  * `isSpilledOutput(path)`: `.system_generated/steps/*/output.txt`

### 5.2 Bitmask Generalizado (6 bits) e Perfil Primário
* `HAS_MCP`: `calls(call_mcp_tool) > 0`
* `HAS_DOMAIN_PATH`: apenas com `--domain-path <substr>`, quando `read_file`/`edit_file`/`write_file` (ou equivalentes) contiver `<substr>` (case-insensitive).
* `HAS_CODE_WRITE`: `edit_file`/`write_file` (ou equivalentes) fora de artefatos transitórios em `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.cs`, `.csproj`, `.py`, `.ps1`, `.sh`, `.json`, `.yml`, `.yaml`, `.toml`, `.sql`.
* `HAS_DOC_WRITE`: `edit_file`/`write_file` (ou equivalentes) fora de artefatos transitórios em `.md`.
* `HAS_SHELL`: `calls(run_command) > 0`
* `HAS_SUBAGENT`: `calls(invoke_subagent) > 0`

Precedência do **Perfil Primário** (mutuamente exclusivo):
1. `MCP_OR_DOMAIN`: `HAS_MCP || HAS_DOMAIN_PATH`
2. `CODE_ENG`: `!MCP_OR_DOMAIN && HAS_CODE_WRITE`
3. `DOCS_ONLY`: `!MCP_OR_DOMAIN && !HAS_CODE_WRITE && HAS_DOC_WRITE`
4. `PLAN_OR_AUDIT`: `!MCP_OR_DOMAIN && !HAS_CODE_WRITE && !HAS_DOC_WRITE`
5. `OTHER`: fallback.

### 5.3 Pipeline Canônico de `run_command`
1. **Desencapsular wrappers** (iterativo): `wsl bash -lc "..."`, `wsl -- ...`, `wsl ...`, `powershell -Command "..."`, `pwsh -c "..."`, `cmd /c ...` (removendo preâmbulos triviais como `export PATH=...;`/`pwd;` no início de scripts POSIX).
2. **Reduzir binários absolutos** ao nome curto (`bun`, `dotnet`, `git`, `pwsh`, `node`, `python`, etc., sem `.exe`).
3. **Anonimizar** caminhos do workspace (`<WS_PATH>`), UUIDs/hashes hex `>= 7` chars (`<ID>`) e semver `v?\d+\.\d+\.\d+` (`<VER>`).
4. **Regras canônicas** (primeira que casar vence):
   * `(bun|npm|pnpm|yarn) run <script>` → `<bin> run <script>`
   * `bun test` sem arquivo/filtro → `bun test (full)`; com argumentos de arquivo/filtro → `bun test (targeted)`
   * `bun -e ...` → `bun -e <inline>`
   * `dotnet (test|build|publish|run)` → `dotnet <subcmd>` (em `dotnet run`, preserva a primeira flag `--<nome>` não-caminho como `dotnet run --<nome>`, priorizando flags após `--` quando presentes)
   * `git (status|diff|log|commit|add|tag|push|checkout|branch|switch|stash)` → `git <subcmd>`
   * Scripts inline PowerShell (`$var =`, `Get-ChildItem`, `Select-String`, `foreach`) → `ps:inventory` (quando houver `Get-ChildItem`) ou `ps:inline_script`
   * Fallback: primeiros 2 tokens não-flag (`<bin> <subcmd>`).

---

## 6. Agregação e Tabelas (`src/core/mine.ts` & `src/cli/mine-formatter.ts`)

### Cabeçalho do Relatório
Exibe: `Sessões válidas | Descartadas (<min-turns) | Subagentes ignorados | Ilegíveis (skippedErrors) | Período | Baseline T0 (valor + origem) | Tempo de execução (ms)`.

### Tabela 1 — Matriz de Ociosidade de Tools & Imposto Estimado de Prefixo
* Agrupada por `Workspace × Perfil Primário`, ordenada por `Turnos` decrescente.
* Colunas: `Workspace | Perfil | Sessões | Turnos | T0 Médio | % MCP=0 | Busts | Δ T0 Ocioso (Fresh Est.) | Δ T0 Ocioso (Cache Est.)`.
* Fechamento exato: soma de `Sessões` === `Sessões válidas` e soma de `Turnos` === total de turnos válidos.
* `Δ T0 Ocioso`: para sessões com `MCP = 0`, `idleT0 = max(0, T0 - Baseline)`. Turno 0 e turnos de reidratação (`CACHE_BUST`, `CACHE_BUST_TTL`, cold `MODEL_SWITCH` ou `cacheRead == 0`) contabilizam `Fresh Est.`; demais turnos contabilizam `Cache Est.`. Inclui nota obrigatória de que `Δ T0 Ocioso` é um limite superior estimado sobre o baseline (pode incluir `Rules`/`Skills` além de schemas MCP).

### Tabela 2 — Top 20 Comandos Normalizados (`run_command`) + Subtabela 2B
* **Tabela 2:** ordenada por `AUC Total` decrescente (`Comando Normalizado | Sessões | Chamadas | Erros | Δ Tokens Total | AUC Total`).
* **Subtabela 2B:** Top 10 bigramas/trigramas de comandos consecutivos colapsados presentes em `>= 3` sessões (`Cadeia | Tipo | Sessões | Ocorrências`).

### Tabela 3 — Top 15 Pares de Arquivos Co-Editados (`edit_file` + `write_file`)
* Exclui artefatos transitórios; gera pares `(A, B)` com `A < B` por sessão/workspace.
* Filtra pares em `>= 3` sessões (fallback `>= 2` se nenhum atingir 3); ordena por `Sessões` desc e `Turnos Méd.` desc.
* Colunas: `Workspace | Par Co-Editado (A + B) | Sessões | % Workspace | Calls (Edit+Write) | Turnos Méd.`.

### Tabela 4 — Raio-X de Passo 0 & Subagentes
* **Bloco 4A (por Workspace):** `Workspace | Sessões | Com invoke_subagent | Sonda Implícita T1–T3 | Subagent Δ Méd. | Early Read AUC`.
  * **T1–T3:** `turnIndex` `1..3` (primeiros 3 turnos pós-T0).
  * **Sonda Implícita T1–T3:** sessões sem `invoke_subagent` com `>= 5` chamadas de `read_file` em `turnIndex` `1..3` antes do primeiro `edit_file`/`write_file` fora de artefatos transitórios.
* **Bloco 4B (Top 15 Arquivos Lidos no Passo 0 — `turnIndex` 1..3):** ordenada por `AUC Total (T1–T3)` desc (`Workspace | Arquivo (Relativo) | Sessões | Leituras (T1–T3) | Δ Tokens Méd. | AUC Total (T1–T3)`), excluindo `BRAIN_ARTIFACT` e `spilled outputs`.

---

## 7. Critérios de Aceite

1. `wc -l` de todos os arquivos criados/modificados `<= 500` linhas.
2. `bun run typecheck` com 0 erros.
3. `bun test` 100% passando sem `SKIP`, cobrindo `tests/mine.test.ts`.
4. `bun run build:plugin` passando sem erros.
5. `bun run dev mine --domain-path /cases/` executado com sucesso sobre a base local via snapshot WAL.
