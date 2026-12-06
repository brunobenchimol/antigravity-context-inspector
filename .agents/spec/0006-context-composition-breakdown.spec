# 0006 — Context Composition Breakdown (v1.2.0)

Especificação para a análise forense sob demanda de **Composição da Janela de Contexto Ativa** (estilo `/context`), em duas etapas:
- **Etapa 1 (Core & CLI):** Decodificador isolado de snapshot `gN` (`src/core/g-snapshot.ts`), motor puro de breakdown com calibração contábil e fallback (`src/core/context-breakdown.ts`), helpers opt-in de leitura de `gN` em `src/storage/bun-sqlite.ts` e `src/storage/node-sqlite.ts`, novo subcomando `context` e seção integrada no `inspect` (`src/cli/index.ts`, `src/cli/formatters.ts`).
- **Etapa 2 (Sidecar API & UI):** Endpoint sob demanda `POST /api/context-breakdown` em `src/sidecar/main.ts` / `src/sidecar/cache.ts` e accordion colapsável no card de Contexto da aba `Live` em `src/sidecar/index.html` / `src/sidecar/client.js`.

---

## 1. Objetivo e Invariantes

* Preservar integralmente as invariantes do repositório:
  * **Zero dependências externas de runtime** no bundle do Sidecar (apenas `node:*` e `sidecar_sdk`) e **zero dependências** em `src/core/`.
  * **Zero rede e zero telemetria.**
  * **Acesso estritamente *read-only* via snapshot WAL:** nunca abrir diretamente `conversations/*.db`; copiar `.db`, `-wal` e `-shm` para `ANTIGRAVITY_EXECUTABLE_DATA_DIR` / `os.tmpdir()`, abrir com `readOnly: true` e remover em `finally`.
  * **Núcleo único (`src/core/`):** CLI e Sidecar compartilham exatamente o mesmo motor de breakdown (`analyzeContextBreakdown`).
  * **Isolamento obrigatório do hot path:** `parseGenMetadata()`, `analyzeSession()`, `watch`, `ttl-curve` e `/api/state` não decodificam `inner.f2` nem `ctxInner.f3`.
  * **Teto modular:** todos os arquivos-fonte ≤ 500 linhas.

---

## 2. Etapa 1 — Core, Storage e CLI (`context` & `inspect`)

### 2.1 Isolamento no Storage (`src/storage/bun-sqlite.ts` & `src/storage/node-sqlite.ts`)

* `loadConversationRaw` (`bun-sqlite.ts`) e `loadConversationLiveNode` (`node-sqlite.ts`) ganham parâmetro opcional `options?: { includeLastGenBlob?: boolean }` (padrão `false`), mantendo 100% de compatibilidade com os chamadores existentes.
* Quando `includeLastGenBlob === true`, retornam `lastGenBlob?: Uint8Array` correspondente ao último `gen_metadata` válido (não vazio).
* Expor helpers leves dedicados sob demanda:
  * `loadLastGenBlob(conversationsDir, conversationId)` em `bun-sqlite.ts`;
  * `loadLastGenBlobNode(conversationsDir, conversationId, snapDir?)` em `node-sqlite.ts`, que consulta os registros mais recentes de `gen_metadata` via snapshot WAL sem carregar todo o histórico em memória e limpa o snapshot em `finally`.

### 2.2 Decodificação Profunda Isolada (`src/core/g-snapshot.ts`)

* Função pura `parseGenSnapshot(blob: Uint8Array): GenSnapshotPayload` executada apenas sob demanda sobre o blob do último `gen_metadata` válido (`gN`, ou o mais recente com payload completo / `totalInputTokens > 0`):
  * Extrai metadados de contexto (`totalInputTokens`, `estimatedContextTokens`, `contextLimitTokens`).
  * **Fixed Overhead (`ctxInner.f3`):** lê entradas `f3.f1` (`id`, `name`, `tokens`, `itemsCount`), ignorando `"Chat Messages"` (dinâmico).
  * **Dynamic Window (`inner.f2`):** lê mensagens `f2` em ordem cronológica da janela ativa (`role` em `f2`, texto em `f3`, tokens estimados em `f4`, chamadas `f6[]` com `{ callId, toolName, argsJson, argsBytes, thoughtSignatureBytes }`, `callId` de retorno em `f7`, thinking trace em `f11`, `stepIdx` em `f18`, mais `rawBytes` do envelope).

### 2.3 Motor Puro de Breakdown (`src/core/context-breakdown.ts`)

* Função pura `analyzeContextBreakdown(input: ContextBreakdownInput): ContextBreakdown` recebendo `{ analysis, lastGenBlob, steps, lastGenTelemetry? }`:
  * **Modo primário (`source: "snapshot"` — quando `gN` contiver `ctxInner.f3` e/ou `inner.f2`):**
    * **Fixed Overhead:** categorias extraídas de `ctxInner.f3` (`System Prompt`, `Tools`, `Rules`, `Skills`, `Subagents`, `Plugins`, `Mcp Tools`, excluindo `Chat Messages`), ordenadas por `tokens` decrescente.
    * **Dynamic Window:** percorre `inner.f2` cruzando `f18` (`stepIdx`) e `callId` com `steps` para classificar cada mensagem/bloco em:
      1. `File Reads (Unique)` — primeira leitura de cada `Path` normalizado (`read_file`, `view_file`) na janela ativa.
      2. `File Reads (Duplicate)` — leituras subsequentes do mesmo `Path` normalizado na janela ativa, acumulando `topDuplicateFiles` (top 5: `path`, `reads`, `duplicateReads`, `duplicateTokens`).
      3. `File Writes / Edits` — argumentos e retornos efetivamente enviados de `write_file`, `edit_file`, `write_to_file`, `replace_file_content`, `multi_replace_file_content` (sem contar `exec.f2.f6` de UI).
      4. `Command Outputs` — `run_command` (args + retorno enviado).
      5. `MCP & Other Tools` — `call_mcp_tool` e demais ferramentas (`invoke_subagent`, `update_focus`, `update_steps`, `manage_task`, `exit_plan_mode`, etc.).
      6. `Conversation & Summary` — `role=1` (prompts do usuário e `<CONTEXT_SUMMARY>` pós-compactação), texto visível (`f3`) de `role=2` e `step_type=101`.
      7. `Protocol & Signatures` — overhead de envelope, `f11` e `thought_signature` (`r2.f6.f7`).
    * **Calibração contábil:** ajusta proporcionalmente todas as fatias (Fixed + Dynamic) contra `currentContextTokens` real do `gen_metadata` usando arredondamento conservativo (maior resto / Hamilton), registrando `calibrationRatio` e garantindo soma exata `fixedOverheadTotal + dynamicTotal === currentContextTokens`.
  * **Modo fallback (`source: "steps-fallback"` — quando `gN` estiver podado ou sem `inner.f2`/`ctxInner.f3`):**
    * Reconstrói sobre os `steps` da janela ativa (desde Turno 0 ou último `COMPACTION`) usando `3.3` bytes/token (`argsBytes + resultBytes`, sem `exec.f2.f6`).
    * Usa como baseline fixa `Turn 0 Fresh Input` (ou `Post-Compaction Baseline` quando houver compactação) e atribui explicitamente a diferença para `currentContextTokens` à categoria `Residual / Unattributed`.
  * **Ordenação e Headroom:**
    * Sempre retorna `fixedOverhead` primeiro (ordenado por `tokens` ↓), depois `dynamicCategories` ordenadas dos maiores vilões para os menores (`tokens` ↓), mantendo `Protocol & Signatures` e `Residual / Unattributed` ao final.
    * Retorna `topDuplicateFiles` (até 5) e `headroom` (`contextLimit`, `to200kTokens`, `toContextLimitTokens`, `over200k`).

### 2.4 CLI (`src/cli/index.ts` & `src/cli/formatters.ts`)

* `formatContextBreakdownMd(breakdown)` em `src/cli/formatters.ts` renderiza:
  * Modo (`snapshot` vs `steps-fallback`), resumo `Used / Limit`, `calibrationRatio` e folga/excesso até `200k`.
  * Tabela **Fixed Overhead** (total + subcategorias ordenadas por tokens ↓).
  * Tabela **Dynamic Window (Largest First)** (maiores vilões primeiro; `Protocol & Signatures` / `Residual` ao final).
  * Tabela **Top Duplicate File Reads** (quando houver leituras duplicadas).
* Novo subcomando `bun run dev context [id]` (aceita prefixo de ID, `--workspace`, `--data-dir`, `--format md|json`; sem ID seleciona a sessão mais recente filtrada).
* `bun run dev inspect [id]` anexa a mesma seção `formatContextBreakdownMd(breakdown)` ao final do relatório (e inclui `contextBreakdown` no JSON quando `--format json`).

---

## 3. Etapa 2 — Sidecar API & UI (Escopo Futuro)

### 3.1 Endpoint Sob Demanda (`POST /api/context-breakdown`)

* Em `src/sidecar/main.ts` e `src/sidecar/cache.ts`, adicionar rota `app.api<ContextBreakdownRequest, SidecarContextBreakdownResponse>("/api/context-breakdown", ...)`:
  * **Nunca** executada no polling de `/api/state`.
  * Recebe `{ conversationId: string }` (ou usa a sessão ativa), carrega o blob de `gN` + `steps` via `loadConversationLiveNode(..., { includeLastGenBlob: true })` (ou cache por assinatura WAL) e chama `analyzeContextBreakdown` de `src/core/context-breakdown.ts`.

### 3.2 Accordion Colapsável na Aba `Live` (`src/sidecar/index.html` & `src/sidecar/client.js`)

* No card de Contexto da aba `Live`, adicionar accordion colapsável em inglês (`Context Composition Breakdown`):
  * Dispara `POST /api/context-breakdown` somente quando expandido (ou ao clicar em `Refresh` / trocar sessão com o accordion aberto).
  * Exibe badge de fonte (`Snapshot` vs `Fallback`), barras/linhas para `Fixed Overhead`, `Dynamic Window (Largest First)`, `Top Duplicate Reads` e `Headroom to 200k`, usando variáveis `--ci-*` derivadas de `--foreground`.

---

## 4. Critérios de Aceite (Etapa 1)

1. `bun run typecheck` com 0 erros (`strict` + `noUncheckedIndexedAccess`).
2. `bun test` 100% passando sem `SKIP`, cobrindo `tests/context-breakdown.test.ts` (protobuf sintético para `ctxInner.f3` e `inner.f2`, detecção de duplicatas + `topDuplicateFiles`, fechamento contábil exato, `steps-fallback` com `Residual / Unattributed`, ordenação).
3. `bun run build:plugin` sem erros e sem dependências externas no bundle.
4. Todos os arquivos modificados/criados com `≤ 500` linhas.
