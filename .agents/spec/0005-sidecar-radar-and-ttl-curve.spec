# 0005 — Sidecar Active Radar, Toggle de Turnos e Aba TTL Curve (v1.1.1)

Especificação para evolução do **Sidecar UI** e preparação da base de **Core, CLI & Storage** em duas etapas:
- **Etapa 1:** Higiene modular de `src/core/analyzer.ts`, resiliência por sessão no CLI `ttl-curve` e assinatura leve WAL + listagem irrestrita + limpeza garantida de snapshots em `src/storage/node-sqlite.ts`.
- **Etapa 2:** Cache por assinatura WAL no Sidecar (`src/sidecar/main.ts`), *Active Radar* na aba `Live`, toggle `Last 12 | Events Only` em `Turns & AUC` e aba sob demanda `TTL Curve` via `POST /api/ttl-curve`.

---

## 1. Objetivo e Invariantes

* Preservar integralmente as invariantes do repositório:
  * **Zero dependências externas de runtime** no bundle `dist/plugin/sidecars/monitor/main.mjs` (apenas `node:*` e `sidecar_sdk`).
  * **Zero rede e zero telemetria** (sem chamadas HTTP externas ou CDNs em `index.html`).
  * **Acesso estritamente *read-only* via snapshot WAL:** toda leitura de `.db` ativo copia `.db`, `-wal` e `-shm` para subdiretório temporário em `ANTIGRAVITY_EXECUTABLE_DATA_DIR` (fallback `os.tmpdir()`), abre apenas a cópia com `readOnly: true` e remove o subdiretório em `finally`.
  * **Núcleo único (`src/core/`):** reutilizar `analyzeSession`, `analyzeTtlCurve` e `live-metrics.ts` entre CLI e Sidecar.
  * **UI em inglês** e CSS usando variáveis `--ci-*` derivadas de `--foreground`.
  * **Teto modular:** todos os arquivos-fonte ≤ 500 linhas.

---

## 2. Etapa 1 — Core, CLI & Storage do Sidecar

### 2.1 Modularização de `src/core/analyzer.ts`

* Extrair a comparação de modos de roteamento (`RoutingBucketStats`, `RoutingComparisonReport`, `buildRoutingBucket`, `compareRoutingModes`) para `src/core/routing.ts`.
* Manter re-exportação pública de `compareRoutingModes`, `type RoutingBucketStats` e `type RoutingComparisonReport` em `src/core/analyzer.ts` para preservar 100% de compatibilidade com importadores existentes.
* Ambos os módulos (`src/core/analyzer.ts` e `src/core/routing.ts`) permanecem confortavelmente abaixo de 500 linhas.

### 2.2 Resiliência por Sessão no CLI `ttl-curve` (`src/cli/index.ts`)

* Introduzir `scanSessionsResilient(...)` para varredura de sessões no subcomando `ttl-curve` (e reutilizável por `analyzeMatchedSessions`):
  * Cada sessão candidata tem sua leitura/parse (`loadConversationRaw` + `parseGenMetadata` + `parseToolStep` + `analyzeSession`) envolvida em `try/catch` individual.
  * Sessões corrompidas, bloqueadas ou com schema incompatível são contabilizadas em `skippedErrors` (e `failedConversationIds`) sem abortar o comando.
  * Sessões sem `gen_metadata` são contabilizadas em `skippedEmpty`.
  * Quando `skippedErrors > 0`, o CLI emite aviso em `stderr` mantendo `stdout` (`md` ou `json`) íntegro.

### 2.3 Assinatura WAL, Limpeza de Snapshot e Listagem Completa (`src/storage/node-sqlite.ts`)

* Compartilhar a função pura de assinatura WAL (`statDbSignature` / `DbFileSignature`) em `src/storage/wal-signature.ts` (usando apenas `node:fs`), re-exportada como:
  * `statDbSignature` em `src/storage/bun-sqlite.ts`;
  * `statDbSignatureNode` em `src/storage/node-sqlite.ts`.
* A assinatura combina `mtimeMs` e `size` do `.db` e de seu `-wal` (`"${db.mtimeMs}:${db.size}|${wal.mtimeMs}:${wal.size}"`), com `fileMtimeMs = Math.max(db.mtimeMs, wal.mtimeMs)`.
* **Leitura segura e limpeza em `finally`:**
  * `loadConversationLiveNode` e `loadSummaryHintsNode` criam subdiretório único por leitura via `mkdtempSync` dentro de `snapDir` (`ANTIGRAVITY_EXECUTABLE_DATA_DIR/snapshots` ou `os.tmpdir()/agy-ctx-sidecar/snapshots`), copiam `.db`, `-wal` e `-shm`, abrem exclusivamente a cópia com `{ readOnly: true }`, executam em `try/catch` por sessão (retornando `null` em erro no `loadConversationLiveNode`) e removem o subdiretório temporário em `finally` via `rmSync(..., { recursive: true, force: true })`.
* **Listagem completa sem limite fixo:**
  * Expor `listAllConversationsNode(conversationsDir)` retornando todos os arquivos `*.db` com `{ conversationId, mtimeMs, signature }` ordenados por `mtimeMs` decrescente (sem corte fixo de 25).
  * `listRecentConversationsNode(conversationsDir, limit = 15)` passa a delegar para `listAllConversationsNode(conversationsDir).slice(0, limit)`.

---

## 3. Etapa 2 — Sidecar Cache, Active Radar, Toggle de Turnos e Aba TTL Curve

### 3.1 Cache por Assinatura WAL no Sidecar (`src/sidecar/main.ts`)

* Manter cache em memória por `conversationId` (`Map<string, { signature, fileMtimeMs, analysis, contextLimit, latestStepTs, workspaces }>`) tanto para `/api/state` quanto para `/api/ttl-curve`.
* Em cada ciclo de polling (`3s`) de `/api/state`:
  * Comparar `entry.signature` (de `statDbSignatureNode`) com a entrada em cache.
  * Evitar cópia WAL para `tmpdir` e re-parse SQLite/protobuf quando a assinatura não mudou, recalculando apenas métricas temporais (`ttlRemainingMs`, `idleMs`) em memória.

### 3.2 Active Radar na Aba `Live`

* Estender `SidecarStateResponse` com lista resumida `radarSessions` (sessões recentes dentro de uma janela ativa ou últimas N sessões), computada a partir do cache WAL por assinatura:
  * Campos por sessão: `conversationId`, `title`, `activeModel`, `currentContextTokens`, `contextLimit`, `zone`, `ttlRemainingMs`, `idleMs`, `cacheHitRatio`, `turnCount`.
* Na aba `Live` de `src/sidecar/index.html`, exibir o bloco **Active Radar** listando essas sessões com barra compacta de contexto, badge de zona e contador de TTL, permitindo clicar em uma linha para fixar a sessão monitorada.

### 3.3 Toggle `Last 12 | Events Only` na Aba `Turns & AUC`

* Na aba `Turns & AUC` de `src/sidecar/index.html`, adicionar controle segmentado `Last 12 | Events Only`:
  * `Last 12` (padrão): exibe os 12 turnos mais recentes em ordem reversa.
  * `Events Only`: filtra `session.turns` para exibir apenas turnos com `event !== "NORMAL"` (`CACHE_BUST`, `CACHE_BUST_TTL`, `COMPACTION`, `MODEL_SWITCH`) ou `genIdx === 0`, facilitando o diagnóstico de sessões longas.

### 3.4 Aba `TTL Curve` Sob Demanda (`POST /api/ttl-curve`)

* **Contrato de backend (`src/sidecar/main.ts`):**
  * Nova rota `app.api<TtlCurveRequest, SidecarTtlCurveResponse>("/api/ttl-curve", ...)`.
  * **Execução estritamente sob demanda:** nunca executada no timer de polling de 3s; disparada apenas quando o usuário abre a aba `TTL Curve` ou aciona `Refresh`.
  * Usa `listAllConversationsNode(conversationsDir)` + cache WAL por assinatura + `loadConversationLiveNode` (com `try/catch` por sessão e remoção garantida de snapshot) + `analyzeTtlCurve` de `src/core/ttl-curve.ts`.
  * Aceita filtros opcionais `{ workspaceOnly?: boolean, workspaceUris?: string[], modelFilter?: string }` e retorna `{ report: TtlCurveReport, skippedErrors: number, computedAtMs: number }`.
* **Interface (`src/sidecar/index.html`):**
  * Nova aba `TTL Curve` ao lado de `Live` e `Turns & AUC`.
  * Controles de filtro (`All Workspaces` / `Current Workspace`, filtro de modelo e botão `Refresh`), resumo de transições limpas/descartadas e tabelas para `Context < 200k` e `Context >= 200k` com os 7 buckets (`0-2m` até `>60m`), `Hit Rate`, `Median Retention` e marcador `low sample` (`N < 15`).

---

## 4. Critérios de Aceite (Gate)

1. `bun run typecheck` passa com 0 erros (`strict` + `noUncheckedIndexedAccess`).
2. `bun test` passa 100% sem `SKIP`, cobrindo assinatura WAL em `node-sqlite.ts`, limpeza de snapshots em `finally`, tolerância a erro por sessão em `loadConversationLiveNode` e `ttl-curve`, e preservação de exports de `analyzer.ts`.
3. `bun run build:plugin` gera `dist/plugin/sidecars/monitor/main.mjs` sem dependências externas além de `node:*` e `sidecar_sdk`.
4. Todos os arquivos-fonte respeitam o teto de ≤ 500 linhas.
