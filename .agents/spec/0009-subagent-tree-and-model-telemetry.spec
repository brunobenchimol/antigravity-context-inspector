# 0009 — Subagent Tree, Rollup & Real Model Telemetry

Especificação SDD para telemetria real de modelos (`modelId` / `modelLabel` / `models` / `primaryModel`), tratamento seguro de sessões explícitas com 0 turnos ou vínculo `parentConversationId` em `mine --sessions`, e resolução/agregação de árvore pai → filhos diretos (`SubagentTreeReport`) no CLI (`inspect --subagents`/`--tree` e `mine --sessions ... --with-subagents`).

---

## 1. Achados Empíricos do Passo 0 (Read-Only)

Sondagem realizada sobre `conversation_summaries.db` e os arquivos `.db` da sessão raiz `b811b236` e seus 9 subagentes diretos (`64a2d3c8`, `3fd6e62f`, `f7cb32e9`, `e6468cf1`, `62029431`, `e12e7800`, `a7647123`, `57de5e9a`, `a1fd0c3d`):

1. **Campos de modelo em `gen_metadata` (`inner`, campo 1 do root):**
   * `inner.f19` (`modelId`): slug bruto do modelo usado pela API, distinguindo com precisão os modos de invocação:
     * `inherit` (`3fd6e62f`, pai `b811b236`) → `gemini-4-hydrogen`
     * `flash` (`f7cb32e9`, `62029431`, etc.) → `gemini-3.8-flash`
     * `flash_lite` (`e6468cf1`) → `gemini-3.1-flash-lite`
     * tentativa abortada (`64a2d3c8`) → ausente (`"unknown"`)
   * `inner.f21` (`modelLabel`): rótulo humano exibido na UI (`"Gemini 4 Hydrogen (High)"`, `"Gemini 3.8 Flash (Medium)"`, `"Gemini 3.1 Flash Lite"`, `"Gemini 4 Argon (High)"`).
   * `inner.f20`: pares chave/valor contendo `model_enum` (ex.: `MODEL_PLACEHOLDER_M461`, `MODEL_PLACEHOLDER_M319`, `MODEL_PLACEHOLDER_M50`, `MODEL_PLACEHOLDER_M417`) e `subagent_type` (ex.: `"research"`, `"probe_worker_rw_mcp"`).
2. **Subagentes com falha de 0 turnos (`64a2d3c8`):**
   * Em `conversation_summaries.db`: `title = ""`, `agent_name = "research"`, `step_count = 2`, `status = "CASCADE_RUN_STATUS_IDLE"`, `parent_conversation_id = "b811b236-..."`.
   * Em `gen_metadata`: 1 registro `g0` pré-alocado com `freshInputTokens = 0`, `cacheReadTokens = 0`, `totalOutputTokens = 0`, `stepIndices = []` (e `modelId = "unknown"`). Não houve turno executado/faturado pelo modelo.
   * Em `steps`: `step[0]` (`step_type = 101`) + `step[1]` (`step_type = 17` com payload de erro `Error 404 ... NOT_FOUND` em `step_payload.f24` e `error_details = NULL`).
3. **Fonte de timestamps e erros por subagente:**
   * `gen_metadata` não armazena timestamps de parede por turno.
   * Todos os `steps` (`101`, `15`, `17`, `132`) armazenam `createdAtMs` (`meta.f1`) e `completedAtMs` (`meta.f8`) em milissegundos, inclusive em subagentes de 0 ou 1 turno que não possuem chamadas de ferramenta (`step_type = 132`). `last_modified_time` em `conversation_summaries.db` coincide com o último `completedAtMs`.

---

## 2. Invariantes e Modularidade

* **Zero dependências externas de runtime** e **zero rede/telemetria**.
* **Leitura 100% *read-only* via snapshot WAL** em `os.tmpdir()` (`openBunReadOnlyDb`); nunca abrir `.db` vivo diretamente.
* **Ferramenta 100% genérica:** nenhum termo, caminho ou regra específica de domínio/repositório hardcoded.
* **Teto rígido de `≤ 500` linhas por arquivo:**
  * Extrair parser de argumentos/ajuda do CLI para `src/cli/args.ts`.
  * Isolar carregamento/execução do `mine` em `src/cli/mine-runner.ts` (reexportado por `src/cli/mine-formatter.ts` para retrocompatibilidade).
  * Criar módulos dedicados `src/core/subagent-tree.ts` e `src/cli/subagent-formatter.ts`.

---

## 3. Telemetria de Modelo Real (`src/core/gen-metadata.ts`, `src/core/analyzer.ts`)

1. **`GenTurnTelemetry` (`src/core/gen-metadata.ts`):**
   * Preserva `modelId` (`inner.f19 || "unknown"`) e `modelLabel` (`inner.f21 || inner.f19 || "unknown"`).
   * Extrai opcionalmente `modelEnum` e `subagentType` de `inner.f20` (retrocompatível).
2. **`TurnAnalysis` e `SessionAnalysis` (`src/core/analyzer.ts`):**
   * Entradas abortadas de `gen_metadata` com `totalInputTokens === 0 && totalOutputTokens === 0 && stepIndices.length === 0` não contam como turnos completados (mantendo `turnCount === 0` para casos como `64a2d3c8`).
   * `TurnAnalysis` expõe `modelId?: string | null` (`null` quando `"unknown"` ou ausente) junto de `modelLabel`.
   * `SessionAnalysis` expõe:
     * `models: string[]`: modelos distintos (`modelLabel` válidos) observados nos turnos completados, em ordem de aparição.
     * `primaryModel: string | null`: modelo predominante por contagem de turnos (desempate por primeira aparição), ou `null` quando `turnCount === 0`.
     * `modelsUsed: string[]`: mantido por retrocompatibilidade (mesmo conteúdo de `models`).
3. **Exibição no CLI:**
   * `formatSessionInspectMd` exibe linha **`Modelo`** no cabeçalho (mostrando `— (0 turns)` quando `turnCount === 0` ou `primaryModel === null`).
   * **Tabela 5** (`formatMineReportMd`) adiciona a coluna **`Modelo`**, exibindo `— (0 turns)` quando `turns === 0` ou `primaryModel === null`.

---

## 4. Regra de Borda em `mine --sessions` (`src/core/mine.ts`, `src/cli/mine-runner.ts`)

* Qualquer sessão informada explicitamente em `--sessions <id1,id2,...>`:
  * **Nunca** é descartada por possuir `parentConversationId` (mesmo sem `--include-subagents`), nem em `executeMineReport` nem em `minePatterns`.
  * Define `effectiveMinTurns = 0`, permitindo analisar e exibir sessões explícitas com **0 turnos** (ex.: `64a2d3c8` ou `.db` sem turnos) sem erro de runtime e sem descartar por `discardedLowTurns`.
* Quando `--with-subagents` é combinado com `--sessions`, `executeMineReport` expande cada sessão informada para incluir seus filhos diretos (`parent_conversation_id === root.conversationId` via lookup em `conversation_summaries.db` sem varrer a base inteira), `minePatterns` aceita filhos cujos pais correspondam a `sessionIds`, os filhos aparecem identificados na Tabela 5 (ex.: `↳ <shortId>`) e o relatório anexa `subagentTrees?: SubagentTreeReport[]`.

---

## 5. ViewModel Puro `SubagentTreeReport` (`src/core/subagent-tree.ts`)

### 5.1 Lookup Storage (`src/storage/bun-sqlite.ts`)

* `loadChildSessionSummaries(summariesDbPath, parentId): SessionSummary[]`: abre `conversation_summaries.db` via snapshot WAL read-only, resolve `parentId` (UUID completo ou prefixo), e retorna todos os filhos diretos via `parent_conversation_id` (e fallback em `conversation_parents`) sem varrer os `.db` individuais de outras conversas.
* `SessionSummary` ganha campo opcional `agentName?: string` populado com segurança quando a coluna `agent_name` existir no schema.

### 5.2 Contagem de Timestamps e Erros de Steps (`src/core/steps.ts`)

* `extractStepWindowStats(stepRows)`: varre todos os `stepRows` (independentemente de `step_type`), extraindo:
  * `startedAtMs`: menor `createdAtMs`/`completedAtMs` válido entre os steps (`null` se ausente).
  * `endedAtMs`: maior `completedAtMs`/`createdAtMs` válido entre os steps (`null` se ausente).
  * `stepErrorCount`: soma erros de `step_type === 132` (`isError`) + falhas em outros steps (`step_type === 17 || has_error === 1 || status === 4 || status === 7`).

### 5.3 Estrutura `SubagentTreeReport` (pronta para reuso no Sidecar)

* **Função pura:** `buildSubagentTree(parent: SubagentTreeNodeInput, children: readonly SubagentTreeNodeInput[]): SubagentTreeReport`
* **Nós (`nodes`: `parent` seguido pelos `children` ordenados cronologicamente por `startedAtMs`, desempate `endedAtMs` e `id`):**
  * `id`, `shortId`, `title`, `role ("parent" | "subagent")`, `primaryModel`, `models`, `turns`, `t0Fresh`, `peakContextTokens`, `currentContextTokens`, `totalFreshInput`, `totalCacheRead`, `mcpCalls`, `writeCalls` (`edit_file` + `write_file` e aliases de escrita), `shellCalls` (`run_command`), `errorCount`, `startedAtMs`, `endedAtMs`, `durationMs`, `statusNote` (`"0 turns / failed"` quando `turns === 0 && errorCount > 0`, `"0 turns"` quando `turns === 0 && errorCount === 0`, `"${errorCount} error(s)"` quando `turns > 0 && errorCount > 0`, ou `null`).
* **Rollup consolidado (`rollup`):**
  * `subagentCount`, `zeroTurnCount`, `parentPeakContextTokens`, `maxChildPeakContextTokens`, `combinedTurns`, `combinedFreshInput`, `combinedCacheRead`, `combinedMcpCalls`, `combinedWriteCalls`, `combinedShellCalls`, `combinedErrors`.
* **Formatação Markdown (`src/cli/subagent-formatter.ts`):**
  * Tabela `Role | ID | Título | Modelo | Turnos | T0 | Pico Ctx | Fresh In | Cache | MCP | Writes | Erros | Janela (HH:MM:SS)` + linha **Rollup (Pai + N Filhos)** destacando `Pico Pai` vs. `Max Filho` e totais combinados.

---

## 6. Novas Flags de CLI

* `bun run dev inspect <id> --subagents` (alias `--tree`, combinável com `--mine` e `--format json`): carrega apenas pai + filhos diretos via snapshot WAL (incluindo filhos de 0 ou 1 turno) e anexa `Árvore de Subagentes & Rollup` (ou `subagentTree` no JSON).
* `bun run dev mine --sessions <id1,...> --with-subagents`: expande cada raiz informada para incluir filhos diretos, mantém agregados coerentes, identifica filhos na Tabela 5 e renderiza `Árvore de Subagentes & Rollup` (ou `subagentTrees` no JSON).
* Atualizar `formatMineHelp()` e `README.md`.

---

## 7. Etapa 2 — Integração Visual no Sidecar (`POST /api/subagent-tree`)

1. **Paridade Node SQLite (`src/storage/node-sqlite.ts`, `src/storage/driver.ts`):**
   * `loadSummaryHintsNode` expõe `parentConversationId`, `agentName`, `lastModifiedTime` e `stepCount` via snapshot WAL.
   * `loadChildSessionSummariesNode(dataDirOrDbPath, parentId)` lista filhos diretos via snapshot WAL isolado.
   * `loadConversationLiveNode` expõe `stepWindowStats` (`extractStepWindowStats` sobre todos os `steps`, incluindo `step_type = 17` e timestamps `meta.f1`/`meta.f8`).
2. **Estado e Filtragem de Raiz (`src/sidecar/state.ts`, `src/sidecar/cache.ts`):**
   * `recentSessions` (dropdown `<select>`) e `activeSessions` listam estritamente sessões raiz (`!parentConversationId`), expondo `subagentCount` por raiz calculado apenas via `conversation_summaries.db` (zero leitura de `.db` dos filhos durante o polling de 5s).
   * `SidecarStateResponse` expõe `primaryModel`, `parentConversationId`, `agentName`, `rootConversationId`, `rootSubagentCount` e `rootSignature`.
   * Ao focar `<childId>`, o backend analisa normalmente o subagente para `Live`, `Turns & AUC`, `Context Breakdown` e `Session Hygiene`, mantendo `recentSessions` apenas com raízes e `rootConversationId` apontando para o pai.
3. **Endpoint sob demanda (`src/sidecar/subagents.ts`, `src/sidecar/main.ts`):**
   * `POST /api/subagent-tree` recebe `{ parentConversationId, forceRefresh? }`, mantém cache LRU de 10 raízes indexado por assinatura WAL combinada (`parentSignature + summariesSignature + childrenSignatures`) e retorna `{ tree, signature, computedAtMs }`.
   * Nunca executa no startup, `/api/state` nem `/api/ttl-curve`.
4. **UI Ancorada (`src/sidecar/index.html`, `src/sidecar/subagents-ui.js`, `src/sidecar/client.js`):**
   * Posicionada logo abaixo do `<select>` e da linha `Workspace: · <primaryModel>`, visível em `Live` e `Turns & AUC` e oculta em `TTL Curve`.
   * `<select>` exibe sufixo compacto `· N sub` e permanece marcado em `rootConversationId` mesmo quando um subagente está em foco.
   * Pill accordion `▸ Subagents (N)` fechado por padrão; quando um subagente está em foco, exibe ao lado o badge `↳ <shortId> [agentName]` e botão `← Parent`.
   * Ao expandir, exibe barra de Rollup (`Parent Peak`, `Max Child Peak`, `Combined Fresh / Cache`, `MCP / Writes / Err` + `Refresh`) e lista clicável cronológica (`ID`, `Parent` / `[agentName]`, modelo abreviado com tooltip completo, `turns`, `peak`, `duration`, tags `ERR`/`MCP`/`W`).
   * Trocar a raiz no `<select>` limpa o foco de subagente e colapsa `Subagents (N)`; mudanças detectadas enquanto aberto exibem `Updates available · Refresh` sem recálculo automático.
