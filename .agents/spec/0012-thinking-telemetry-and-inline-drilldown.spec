# 0012 — Telemetria Exata `Thinking` vs. `Reply` & Drilldown de Scripts Inline (`--expand-inline-scripts`)

Especificação SDD para:
1. **Bloco A:** expor de ponta a ponta (Core, CLI e Sidecar UI leve) a telemetria exata de tokens de saída `Thinking` (`f9`) vs. `Reply` (`f10`), incluindo rollups de subagentes (`Somente Filhos` e `Total Combinado`).
2. **Bloco B:** criar um motor puro, reutilizável e sem I/O (`src/core/inline-scripts.ts`) para sub-classificação determinística (`GROUP BY`) e compactação segura de comandos `run_command` classificados nos buckets inline, exposto via flag opt-in `--expand-inline-scripts` no CLI (`inspect` e `mine`).

> **Escopo de UI (`v1.4.0`):** o drilldown visual de scripts inline / `mine` no Sidecar fica explicitamente reservado para a **`v1.4.0`**, consumindo diretamente o ViewModel puro (`InlineScriptsReport`) criado neste SPEC.

---

## 1. Invariantes Obrigatórias

* **Zero dependências externas de runtime:** `dist/plugin/main.mjs` deve importar exclusivamente módulos nativos `node:*` e `sidecar_sdk`.
* **Leitura 100% *read-only* via snapshot WAL isolado** em `os.tmpdir()` / `ANTIGRAVITY_EXECUTABLE_DATA_DIR`.
* **Ferramenta 100% genérica:** nenhuma regra, caminho ou identificador específico de projeto hardcoded.
* **Teto modular rígido:** todos os arquivos-fonte e de teste criados ou editados com **≤ 500 linhas** (extraindo `src/core/inline-scripts.ts`, `src/cli/inline-scripts-formatter.ts`, `tests/thinking-telemetry.test.ts` e `tests/inline-scripts.test.ts`; mantendo `src/core/mine.ts < 470` linhas).
* **Compatibilidade estrita com higiene existente:** **não** alterar a classificação de `src/core/mine-command.ts` nem os limiares/alertas de `INLINE_SCRIPT_HEAVY` em `src/core/session-hygiene.ts`.
* **Idioma da UI do Sidecar:** textos, badges e tooltips do Sidecar permanecem em **inglês**, usando apenas variáveis CSS `--ci-*`.
* **Sem release ainda:** não alterar `package.json`, não criar tag e não fazer `git push` antes da validação visual/CLI.

---

## 2. Bloco A — Telemetria Exata `Thinking` vs. `Reply` (`f9` / `f10`)

### 2.1 Core (`src/core/analyzer.ts`, `src/core/subagent-tree.ts`)

* **`SessionAnalysis`:**
  * Adiciona `totalReply: number` = soma exata de `t.replyTokens` nos turnos concluídos (`turns`), preservando consistência com `totalThinking` e `totalOutput` (sem inferir por subtração).
* **`AggregateReport`:**
  * Expõe `totalThinking: number` e `totalReply: number` (somas das sessões agregadas).
* **`SubagentTreeNode`:**
  * Adiciona `totalOutput: number`, `totalThinking: number` e `totalReply: number` diretamente da `SessionAnalysis` de cada nó (`0` em nós com `0` turnos).
* **`SubagentTreeRollup`:**
  * Somente filhos (`role === "subagent"`): `childrenOutput: number`, `childrenThinking: number`, `childrenReply: number`.
  * Combinado (`pai + filhos`): `combinedOutput: number`, `combinedThinking: number`, `combinedReply: number`.

### 2.2 CLI (`src/cli/formatters.ts`, `src/cli/subagent-formatter.ts`)

* **`inspect <id>` (`formatSessionInspectMd`):**
  * Cabeçalho (`Output (Thinking / Reply)`): usa `s.totalReply` diretamente e exibe o percentual de thinking quando `s.totalOutput > 0`:
    * `totalOutput > 0`: `32,872 (18,592 / 14,280 · 56.6% think)`
    * `totalOutput === 0`: `0 (0 / 0)`
  * Tabela de eventos/turnos: adiciona a coluna **`Out (Thk/Rep)`** formatada compactamente (ex.: `1.8k (1.2k/600)` ou `—` quando `totalOutputTokens === 0`).
* **`inspect <id> --subagents` e `mine --with-subagents` (`formatSubagentTreeMd`):**
  * Adiciona a coluna **`Out (Thk/Rep)`** na tabela da árvore (ex.: `311 (251/60)`, `32.9k (18.6k/14.3k)` ou `—` quando `0`) e na linha **Rollup** (usando `combinedOutput`, `combinedThinking`, `combinedReply`).
  * Na linha de resumo (`>`), inclui `Out / Thinking / Reply` (% thinking) tanto em **Somente Filhos** quanto em **Total Combinado**.

### 2.3 Sidecar UI (Leve — Sem Novos Cards e Sem Alterar Grade 4×1 / `Session Hygiene`)

* **Aba `Live` (`src/sidecar/client.js`):**
  * No card existente **`Turns / Output`** (`#kpiOutput`):
    * `totalOutput > 0`: `Output: 32.9k (Thk 18.6k · 57% | Rep 14.3k)` com tooltip completo (`Output: 32,872 (Thinking: 18,592 · 56.6% | Reply: 14,280)`).
    * `totalOutput === 0`: `Output: 0`.
* **Aba `Turns & AUC` (`src/sidecar/index.html`, `src/sidecar/client.js`):**
  * Separa **`Out`** (`3.3k`, `545`, ou `—` quando `0`; tooltip do cabeçalho `Total output tokens (Thinking + Reply)`) e **`Thk %`** (`52%`, `71%`, ou `—` quando `0`; tooltip do cabeçalho `Thinking share of output tokens`) em duas colunas alinhadas à direita, ambas exibindo o tooltip completo por linha (`Output: 3,338 (Thinking: 1,740 | Reply: 1,598)`), com `<colgroup>` compacto fixo nas colunas de índice/data/números e `Event` flexível (`28px / 114px / auto / 54px / 56px / 60px / 52px / 46px`) para preservar `Time`, `Δ`, `Out` e `Thk %` sem truncamento.
* **Accordion `Subagents` (`src/sidecar/subagents-ui.js`):**
  * Mantém a grade `.sub-rollup-grid` 4×1 intacta.
  * Na linha de metadados (`MCP · Writes · Err`), acrescenta recorte compacto de saída (ex.: `Sub Out: 42.1k (64% thk)` ou `Out: 0` quando zero) com tooltip detalhando `Children` e `Combined` (`Output / Thinking / Reply`).
  * No tooltip (`title`) de cada linha da árvore (`renderNodeRow`), inclui `Out / Thk / Rep`.

---

## 3. Bloco B — Motor Puro `inline-scripts` & Flag `--expand-inline-scripts`

### 3.1 Módulo Puro `src/core/inline-scripts.ts` (Zero I/O)

* **Elegibilidade:** atua exclusivamente sobre `ToolStepRecord` com `toolName === "run_command"` cujo bucket normalizado por `normalizeCommandLine(rawCmd, workspaceUris)` satisfaz `bucket.endsWith(":inline_script") || bucket === "ps:inventory"`.
* **Sub-classificação determinística (`InlineScriptSubcategory`) — ordem de precedência estrita:**
  1. `eval:js_ts` — `bun -e`/`--eval`, `node -e`/`--eval`/`-p`/`--print`, `tsx -e`/`--eval`, `deno eval`, pipe `| bun -`/`| node -`, ou bucket `bun:inline_script`/`node:inline_script`.
  2. `eval:python` — `python -c`, `python3 -c`, `python2 -c`, `py -c` (com flags opcionais como `py -3 -c`), pipe `| python -`, ou bucket `py:inline_script`.
  3. `ps:git_chained` — cadeias contendo invocação real de `git <subcmd>` misturada com cmdlets/variáveis PowerShell; calcula booleano `hasGitCommit` apenas para subcomando `git commit` real (ignorando refspecs como `v2.0.0^{commit}`).
  4. `ps:here_string` — blocos PowerShell `@'...'@` ou `@"..."@` fora de eval JS/Python e `ps:git_chained`.
  5. `ps:search_inventory` — `Get-ChildItem`, `Select-String`, bucket `ps:inventory`, ou `dir`/`ls`/`gci`/`sls` com pipes/filtros PowerShell.
  6. `ps:file_read` — `Get-Content`, `[IO.File]::Read*` / `[System.IO.File]::Read*`.
  7. `ps:file_mutate` — `Remove-Item`, `New-Item`, `Set-Content`, `Add-Content`, `Copy-Item`, `Move-Item`, `Rename-Item`, `Clear-Content`, `[IO.File]::Write*`/`Append*`/`Delete*`/`Copy*`/`Move*`.
  8. `ps:control_flow` — `foreach`, `ForEach-Object`, `if (`, ou atribuições `$var =`.
  9. `shell:other_inline` — fallback para qualquer outro comando em bucket inline.
* **Compactação e sanitização segura (`compactInlineCommand`):**
  * Dobra blocos *here-string* (`@'...'@` / `@"..."@`) para `<here-string: N lines>`.
  * Normaliza `\r\n`, remove espaços repetidos e junta linhas não-vazias com ` ↵ `.
  * Trunca em no máximo **`140`** caracteres com reticências (`…`).
* **Tipos e agregador exportados:**
  * `InlineScriptEvent`: `{ sessionId, turnIndex, stepIdx, bucket, subcategory, isError, hasGitCommit, compactCommand }`.
  * `InlineScriptGroup`: `{ subcategory, primaryBucket, calls, sharePct, errors, gitCommitCalls, sessionCount, turnRefs, sample }`.
  * `InlineScriptsReport`: `{ totalInlineCalls, totalInlineErrors, sessionCount, groups, events }`.
  * `extractInlineScriptEvents(...)` e `buildInlineScriptsReport(events, opts)`: `groups` ordenado por `calls` desc (desempate por `errors` desc, `subcategory` asc); `events` preservando ordem cronológica.

### 3.2 CLI e Formatador (`src/cli/inline-scripts-formatter.ts`, `src/cli/args.ts`, `src/cli/index.ts`, `src/cli/mine-runner.ts`)

* Flag opt-in **`--expand-inline-scripts`** no `parseArgs` (`args.ts`), suportada em **`inspect`** e **`mine`**.
* **`inspect <id> --expand-inline-scripts`** (combinável com `--mine`, `--subagents`, `--format json`):
  * Markdown: anexa **`## Drilldown de Scripts Inline`** contendo:
    * **Tabela 1 — Resumo (`GROUP BY`):** `Subcategoria | Bucket | Calls | % | Erros | Turnos | Amostra Compactada`.
    * **Tabela 2 — Detalhe por Turno:** `T# | Subcategoria | Status | Comando Compactado` (máximo 30 linhas por padrão, indicando `+N restantes` quando exceder).
  * JSON (`--format json`): adiciona `inlineScripts: InlineScriptsReport`.
* **`mine ... --expand-inline-scripts`** (combinável com `--days`, `--sessions`, `--with-subagents`, `--format json`):
  * Markdown: anexa **`## Drilldown de Scripts Inline (GROUP BY)`** com a tabela agregada multi-sessão (`Subcategoria | Bucket | Calls | % | Erros | Sessões | Amostra Compactada`).
  * JSON (`--format json`): adiciona `inlineScripts: InlineScriptsReport` no `MineReport`.

---

## 4. Plano de Testes e Validação

* `tests/thinking-telemetry.test.ts`:
  * `totalReply` em `SessionAnalysis` e `totalThinking`/`totalReply` em `AggregateReport`;
  * `SubagentTreeNode` e `SubagentTreeRollup` (`children*` e `combined*`), incluindo caso de `0` turnos e `0` filhos;
  * formatação CLI (`formatSessionInspectMd` e `formatSubagentTreeMd`) com `Out (Thk/Rep)` e percentuais.
* `tests/inline-scripts.test.ts`:
  * todas as 9 subcategorias e ordem de prioridade (`eval:*` antes de `ps:here_string`, `git commit` real vs. `v2.0.0^{commit}`);
  * dobramento de *here-string* (`<here-string: N lines>`), colapso ` ↵ ` e truncamento `<= 140` chars;
  * modo single-session (`inspect` com limite de 30 linhas + `+N restantes`) e multi-session (`mine` com `GROUP BY`);
  * garantia de não-regressão em `mine-command.ts` e `session-hygiene.ts`.
* Gate obrigatório: `wc -l <= 500`, `bun run typecheck && bun test && bun run build:plugin`, verificação de imports de `dist/plugin/main.mjs`, instalação local (`--target /home/bruno/.gemini`) e smoke tests reais na CLI.
