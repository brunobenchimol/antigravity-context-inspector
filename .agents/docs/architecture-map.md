# Sonda Forense Arquitetural — `antigravity-context-inspector` (`v1.5.0`)

> **Escopo:** Varredura 100% *read-only* no commit `6633634` (`HEAD -> main`, tag `v1.5.0`). Nenhum arquivo do repositório foi criado, editado ou removido. Caminhos locais foram sanitizados com `<repo>`, `<user-home>` e `~/.gemini/antigravity`.

---

## 1. Identidade, Stack, Scripts & Releases

| Atributo | Valor |
| :--- | :--- |
| **Nome / Versão** | `antigravity-context-inspector` / `1.5.0` (`package.json`, `"type": "module"`) |
| **Binário CLI** | `"agy-ctx": "./src/cli/index.ts"` |
| **Runtime CLI** | **Bun** (executado via `bun run src/cli/index.ts`; driver `bun:sqlite`, `Bun.spawnSync` em `discovery.ts`) |
| **Runtime Sidecar** | **Node.js embutido** no Antigravity App (`sidecar.json`: `"command": "node"`, `"args": ["main.mjs"]`), driver `node:sqlite` carregado via `createRequire(import.meta.url)("node:sqlite")`, SDK externo `sidecar_sdk` |
| **Toolchain / TS** | `devDependencies`: `@types/bun: latest`, `typescript: ^5.7.0` (`tsconfig.json`: `target: ES2022`, `module: ESNext`, `moduleResolution: Bundler`, `allowImportingTsExtensions: true`, `strict: true`, `noUncheckedIndexedAccess: true`, `skipLibCheck: true`, `noEmit: true`) |
| **Licença / Autoria** | MIT / Bruno Benchimol |
| **Verificação atual** | `bun run typecheck`: **0 erros** · `bun test`: **125 pass, 0 fail, 1,356 expect() calls em 28 arquivos (2.87s)** |

### Scripts (`package.json`)

| Script | Comando |
| :--- | :--- |
| `dev` | `bun run src/cli/index.ts` |
| `test` | `bun test` |
| `typecheck` | `bunx tsc --noEmit` |
| `build:plugin` | `bun run scripts/install-plugin.ts` |
| `install:plugin` | `bun run scripts/install-plugin.ts --install` |

### Invariantes Obrigatórias (`AGENTS.md`)

1. **Zero dependências de runtime no plugin:** `main.mjs` ESM (`minify: false`) usa apenas módulos nativos `node:*` e `sidecar_sdk` (externos); zero `node_modules` distribuído.
2. **Zero rede e zero telemetria:** zero chamadas HTTP externas, zero CDNs em `index.html`, zero OAuth ou CDP (`--remote-debugging-port`).
3. **Acesso estritamente *read-only* sem *lock*:** nunca abrir `conversations/*.db` ativos diretamente; sempre copiar snapshot (`.db`, `-wal`, `-shm`) para `ANTIGRAVITY_EXECUTABLE_DATA_DIR` (ou `os.tmpdir()`) e abrir apenas a cópia com `readOnly: true`.
4. **Núcleo único (`src/core/`):** parser protobuf, detecção de *Cache Bust* / *Model Switch* e cálculo de AUC compartilhados entre CLI e Sidecar.
5. **Idioma e UI:** interface do Sidecar em inglês; CSS próprio com prefixo `--ci-*` derivado de `--foreground` (compatível Light/Dark mode).
6. **Opt-in explícito:** nunca alterar `~/.gemini/config/config.json` silenciosamente sem mostrar bloco/diff e obter aprovação explícita.
7. **Padrões SDD:** spec numerada em `.agents/spec/NNNN-nome.spec` antes de novas features; teto **≤ 500 linhas** por arquivo-fonte; sufixo `-dev` durante desenvolvimento removido apenas no commit de release; sincronização local multi-ambiente via `bun run install:plugin -- --all`.

### Histórico de Tags & Marcos (`git tag -l` / `git log -n 20`)

* **Tags (`20`):** `v1.0.0`, `v1.0.1`, `v1.0.2`, `v1.1.0`, `v1.1.1`, `v1.1.2`, `v1.2.0`, `v1.2.1`, `v1.3.0`, `v1.3.1`, `v1.3.2`, `v1.3.3`, `v1.3.4`, `v1.3.5`, `v1.4.0`, `v1.4.1`, `v1.4.2`, `v1.4.3`, `v1.4.4`, `v1.5.0`.
* **Marcos recentes (`v1.4.0` → `v1.5.0`):**
  * `7e8ddfc` (`v1.4.0`) — Release com aba `Mine` (SPEC 0013).
  * `a55a0a6` / `a1d23a8` (`v1.4.1`) — Rastreamento de intervalos de linha em `read_file` (`Paginated` vs `Duplicate`, SPEC 0014).
  * `d90515f` / `acbd43b` / `5a8708b` (`v1.4.2`) — Sync da aba `Mine` ao focar sessão e deduplicação de título de subagente no header `Live`.
  * `1e6ab5d` / `70bbcbd` / `5426e0b` (`v1.4.3`) — Extração e exibição de `taskTitle` junto a `[role]` (SPEC 0015) e separador em-dash no painel `Subagents`.
  * `c4fdb22` / `4c84f69` / `7ecc629` (`v1.4.4`) — Timestamps nativos `PLANNER_RESPONSE`, proibição de *carry-over*, restauração da `TTL Curve` e rótulos empíricos `CACHE_BUST_IDLE` / `5m` (SPEC 0016).
  * `ac7f9a9` / `e7da75d` / `4967a0f` / `114a2d0` / `9531301` / `f8dc29e` / `98ba52c` (`v1.5.0`) / `6633634` (`HEAD`, tag `v1.5.0`) — Comando `bundle` + `zip-writer.ts` + `help.ts`, endpoint `/api/bundle`, popover `Export ▾`, gravação segura direta em disco com fallback `Downloads → Home → Temp`, resiliência a respostas raw `BundleDocument` / `sidecar_sdk` minimal `Response`, e remoção da dependência de `dist/` em `tests/sidecar-bundle.test.ts`.

---

## 2. Catálogo Completo de SPECs (`.agents/spec/`)

| Nº | Arquivo | Escopo / Contrato Principal | Módulos Afetados |
| :--- | :--- | :--- | :--- |
| 0001 | `0001-initial-foundation.spec` | CLI forense offline *read-only* (`workspaces`, `sessions`, `inspect`, `report`), decoder protobuf 64-bit, `gen_metadata`, `steps`, AUC quadrático. | `core/{protobuf,gen-metadata,steps,analyzer}.ts`, `storage/{driver,bun-sqlite,discovery}.ts`, `cli/{index,formatters}.ts` |
| 0002 | `0002-antigravity-sidecar-ui.spec` | Sidecar nativo `AUX_PANE` via `sidecar_sdk`, driver `node:sqlite` + snapshot WAL, UI `Live` e `Turns & AUC`, script de build/instalação. | `storage/node-sqlite.ts`, `sidecar/{main,sidecar_sdk.d.ts,index.html}`, `scripts/install-plugin.ts` |
| 0003 | `0003-ttl-curve.spec` | Curva empírica de retenção do Prompt Cache por ociosidade (7 buckets `0-2m`..`>60m`), estratificada em `<200k` vs `>=200k`, `lowSample < 15`. | `core/ttl-curve.ts`, `cli/{index,formatters}.ts` |
| 0004 | `0004-cli-watch-multisession.spec` | Subcomando `watch` multi-sessão com cache por assinatura `.db`/`-wal` e extração de métricas ao vivo para `live-metrics.ts`. *(Nota: spec original citava `DEFAULT_CONTEXT_LIMIT = 512_000`; código atual usa `1_000_000`.)* | `core/live-metrics.ts`, `cli/watch.ts`, `storage/bun-sqlite.ts`, `sidecar/state.ts` |
| 0005 | `0005-sidecar-radar-and-ttl-curve.spec` | Extração de `routing.ts`, `scanSessionsResilient`, `wal-signature.ts`, `listAllConversationsNode`, Active Radar na aba `Live`, toggle `Last 12 \| Events Only`, aba `TTL Curve` (`POST /api/ttl-curve`). | `core/routing.ts`, `storage/{wal-signature,node-sqlite}.ts`, `sidecar/{main,cache,state,index.html,client.js}`, `cli/index.ts` |
| 0006 | `0006-context-composition-breakdown.spec` | Decodificador isolado de `gN` (`ctxInner.f3` e `inner.f2`), calibração Hamilton, fallback `steps-fallback`, CLI `context`, `POST /api/context-breakdown` e accordion `Context Breakdown`. | `core/{g-snapshot,context-attribution,context-breakdown}.ts`, `storage/{bun-sqlite,node-sqlite}.ts`, `cli/{index,formatters}.ts`, `sidecar/{breakdown,breakdown-ui.js}` |
| 0007 | `0007-cli-pattern-mining.spec` | Mineração offline `mine`, bitmask 6-bit, perfis primários, normalizador de `run_command`, Tabelas 1–4B, `isError` (incluindo exit code != 0 e `status 4/7`). | `core/{steps,mine-normalize,mine}.ts`, `cli/mine-formatter.ts`, `storage/bun-sqlite.ts` |
| 0008 | `0008-session-hygiene-and-mine-v2.spec` | Normalizador multi-linha/here-string (`mine-command.ts`), saneamento `Baseline T0` (`19_822`), `--sessions`, Tabela 5, `SessionHygieneReport` (6 alertas), `inspect --mine`, `POST /api/session-hygiene`. | `core/{mine-command,mine-attribution,mine,session-hygiene}.ts`, `cli/{mine-runner,hygiene-formatter}.ts`, `sidecar/{hygiene,hygiene-ui.js}` |
| 0009 | `0009-subagent-tree-and-model-telemetry.spec` | `modelId`/`modelLabel`/`models`/`primaryModel`, tratamento de 0 turnos abortados, `SubagentTreeReport` + rollup, `inspect --subagents`/`--tree`, `mine --sessions --with-subagents`, `POST /api/subagent-tree` e UI ancorada. | `core/{gen-metadata,analyzer,steps,subagent-tree}.ts`, `storage/{driver,bun-sqlite,node-sqlite}.ts`, `cli/{args,mine-runner,subagent-formatter}.ts`, `sidecar/{subagents,subagents-ui.js,state,cache}` |
| 0010 | `0010-sidecar-ux-refinements.spec` | `childrenFreshInput`/`childrenCacheRead` + grade 4×1 (2×2 `<560px`), botão global sticky `↻ Refresh` com estado stale, preservação open/closed na mesma família e guardas `requestSeq`/`pollSeq`. | `core/subagent-tree.ts`, `cli/subagent-formatter.ts`, `sidecar/{index.html,client.js,breakdown-ui.js,hygiene-ui.js,subagents-ui.js}` |
| 0011 | `0011-auto-refresh-timer.spec` | Timer de auto-refresh de `30s` sem reset em rajadas, toggle `Auto` persistido em `localStorage`, disparo `force: false` vs manual `force: true`, pausa em `hidden`/`mine`/`ttl`. | `sidecar/{refresh-controller.js,index.html,client.js,main.ts}`, `scripts/install-plugin.ts` |
| 0012 | `0012-thinking-telemetry-and-inline-drilldown.spec` | Telemetria exata `Thinking`/`Reply` (`f9`/`f10`) em `SessionAnalysis`/`AggregateReport`/`SubagentTree`, colunas `Out`/`Thk %`, motor `inline-scripts.ts` (9 subcategorias, compact 140 chars) e `--expand-inline-scripts`. | `core/{analyzer,subagent-tree,inline-scripts}.ts`, `cli/{formatters,subagent-formatter,inline-scripts-formatter,args,index,mine-runner}.ts`, `sidecar/{client.js,subagents-ui.js,index.html}` |
| 0013 | `0013-sidecar-mine-tab.spec` | 3ª aba `Mine` (antes de `TTL Curve`), `POST /api/mine` (cache LRU 8), escopo `Current` + `3d\|5d\|7d\|14d`, drilldown `Inline Scripts Breakdown`, loop bidirecional `Session Hygiene → Mine` e `Scoreboard → Turns & AUC`. | `sidecar/{mine-api.ts,mine-render.js,mine-ui.js,main.ts,client.js,refresh-controller.js,index.html}`, `scripts/install-plugin.ts` |
| 0014 | `0014-paginated-file-reads-dedup.spec` | Rastreamento de intervalos fechados `[start, end]` em `read_file`/`view_file`, nova categoria `File Reads (Paginated)`, invalidação por escrita/compactação e paridade em CLI/Sidecar. | `core/{file-read-intervals,context-attribution,context-breakdown,mine-attribution,mine-types,mine,steps,g-snapshot}.ts`, `cli/{hygiene-formatter,mine-formatter}.ts`, `sidecar/{index.html,breakdown-ui.js,hygiene-ui.js,mine-render.js}` |
| 0015 | `0015-subagent-task-titles.spec` | Extração de `agentName` e `taskTitle` (`raw_summary.f17.f8`, `trajectory_metadata_blob.f8`, fallback `invoke_subagent`), rótulo canônico `<taskTitle> [<role>]` e truncamento preservando sufixo. | `core/{subagent-labels,subagent-tree,mine}.ts`, `storage/{driver,bun-sqlite,node-sqlite}.ts`, `cli/{formatters,mine-formatter,subagent-formatter,mine-runner,index}.ts`, `sidecar/{state,cache,breakdown,subagents,mine-api,subagents-ui.js,mine-render.js,mine-ui.js,client.js}` |
| 0016 | `0016-turn-timestamps-gap-and-ttl-curve.spec` | Timestamps nativos `PLANNER_RESPONSE` (`step_type === 15`, `meta.f1`/`meta.f8`), semântica `end→start`, proibição estrita de *carry-over*, `null` em clock skew, renomeação `CACHE_BUST_TTL` → `CACHE_BUST_IDLE`. | `core/{turn-timestamps,analyzer,mine-attribution}.ts`, `cli/{formatters,index,mine-runner,watch}.ts`, `sidecar/{cache,breakdown,subagents,index.html,client.js}` |
| 0017 | `0017-forensic-session-bundle.spec` | `zip-writer.ts` PKZIP zero-dep, `bundle-family.ts`, `bundle.ts`, `bundle-markdown.ts`, CLI `bundle`, `help.ts` contextual, `bundle-api.ts`, `bundle-save.ts` (fallback `Downloads → Home → Temp` + `protectedDirs`) e popover `Export ▾` (`bundle-ui.js`). | `core/{zip-writer,bundle-family,bundle,bundle-markdown}.ts`, `cli/{bundle-runner,help,index}.ts`, `sidecar/{bundle-api,bundle-save,bundle-ui.js,main.ts,index.html,client.js}`, `scripts/install-plugin.ts` |

---

## 3. Mapa Completo da Base de Código & Orçamento de Linhas (`wc -l <= 500`)

Total: **62 arquivos** (`src/` + `scripts/`), **17,953 linhas** (`wc -l`). Todos abaixo de 500 linhas.

### `src/core/` (25 arquivos — zero deps externas; apenas `zip-writer.ts` usa `node:zlib`)

| Caminho | Linhas | Margem até 500 | Responsabilidade | Exports / Símbolos Principais |
| :--- | ---: | ---: | :--- | :--- |
| `src/core/analyzer.ts` | **433** ⚠️ | 67 | Curva por turno, eventos, Pareto e AUC | `TurnEvent`, `TurnAnalysis`, `SessionAnalysis`, `AggregateReport`, `analyzeSession`, `aggregateSessions`, reexport `compareRoutingModes` |
| `src/core/bundle-family.ts` | 163 | 337 | Auto-climb, BFS recursivo com guarda de ciclo, slugs | `DEFAULT_SLUG_MAX_LEN`, `buildBundleBaseName`, `slugifyBundleSegment`, `resolveBundleFamily` |
| `src/core/bundle-markdown.ts` | **467** ⚠️ | 33 | Renderização Markdown/JSON de bundles + convergência de tamanhos | `renderOverviewMarkdown`, `renderSessionMarkdown`, `renderSingleFileMarkdown`, `stringifyBundleDocument`, `buildBundleFiles` |
| `src/core/bundle.ts` | **483** ⚠️ | 17 | Montagem do `BundleDocument` (`schemaVersion: 1`) | `BUNDLE_SCHEMA_VERSION`, `BundleDocument`, `BundleOverview`, `BundleSessionEntry`, `BundleHygieneMatrixRow`, `buildBundleDocument` |
| `src/core/context-attribution.ts` | 350 | 150 | Caminhada dinâmica sobre `inner.f2` / `steps` + Hamilton | `DynamicCategoryName`, `apportionIntegers`, `addWalkBucket`, `attributeSnapshotMessages`, `reconstructDynamicFromSteps` |
| `src/core/context-breakdown.ts` | 360 | 140 | Calibração contábil `snapshot` vs `steps-fallback` e headroom | `ContextBreakdown`, `selectLatestSnapshotBlob`, `analyzeContextBreakdown` |
| `src/core/file-read-intervals.ts` | 382 | 118 | União/sobreposição de intervalos `[start, end]` em leituras | `normalizeReadPath`, `extractReadArgsMeta`, `parseReadResultMeta`, `mergeReadRangeMeta`, `resolveEffectiveReadInterval`, `partitionReadTokens`, `FileReadIntervalTracker` |
| `src/core/g-snapshot.ts` | 158 | 342 | Decoder profundo opt-in do último `gen_metadata` (`gN`) | `SnapshotContextCategory`, `SnapshotToolCall`, `SnapshotMessage`, `GenSnapshotPayload`, `parseGenSnapshot` |
| `src/core/gen-metadata.ts` | 92 | 408 | Telemetria leve por turno de `gen_metadata` | `GenTurnTelemetry`, `parseGenMetadata` |
| `src/core/inline-scripts.ts` | 348 | 152 | Taxonomia (9 subcategorias) e compactação segura de inline scripts | `InlineScriptSubcategory`, `isInlineScriptBucket`, `hasRealGitCommit`, `classifyInlineScriptSubcategory`, `compactInlineCommand`, `extractInlineScriptEvents`, `buildInlineScriptsReport` |
| `src/core/live-metrics.ts` | 109 | 391 | Constantes e métricas temporais/zonas ao vivo | `CACHE_TTL_MS`, `DEFAULT_CONTEXT_LIMIT`, `ContextZone`, `classifyContextZone`, `formatContextZoneLabel`, `computeTtlRemainingMs`, `computeIdleMs`, `computeLatestStepTs`, `computeLastActivityMs`, `computeContextUsageRatio`, `computeLiveSessionMetrics` |
| `src/core/mine-attribution.ts` | 129 | 371 | Atribuição passo→turno, split de idle tax e resumo de leituras | `DEFAULT_BASELINE_T0`, `ReadBreakdownSummary`, `buildStepAttributionMap`, `computeIdleSplit`, `extractReadBreakdownSummary` |
| `src/core/mine-command.ts` | 390 | 110 | Pipeline canônico de normalização de `run_command` | `normalizeCommandLine` |
| `src/core/mine-normalize.ts` | 203 | 297 | Bitmask 6-bit, perfis, paths relativos, artefatos transitórios | `BIT_HAS_*`, `PrimaryProfile`, `READ_TOOL_NAMES`, `WRITE_TOOL_NAMES`, `normalizeSlashPath`, `buildWorkspaceDescriptor`, `assignWorkspaceDisplayLabels`, `toWorkspaceRelativePath`, `isBrainArtifact`, `isSpilledOutput`, `isTransientArtifact`, `extractStepFilePath`, `classifySessionProfile` |
| `src/core/mine-types.ts` | 229 | 271 | Contratos de tipos e acumuladores de `mine` | `MineSessionInput`, `MineOptions`, `MineReport`, `SessionScoreRow`, `IdleTaxMatrixRow`, `CommandStatRow`, `CommandChainRow`, `CoEditedPairRow`, `EarlyWorkspaceProbeRow`, `EarlyReadFileRow`, `MineAccumulators` |
| `src/core/mine.ts` | **474** ⚠️ | 26 | Agregador multi-sessão de padrões empíricos | `minePatterns`, reexport `mine-types.ts`, `DEFAULT_BASELINE_T0` |
| `src/core/protobuf.ts` | 99 | 401 | Wire decoder protobuf 64-bit puro | `WireField`, `readVarint`, `decodeMessage`, `decodePackedVarints`, `getVarint`, `getBytes`, `getString`, `decodeTimestampMs`, `decodeDurationMs` |
| `src/core/routing.ts` | 117 | 383 | Comparativo Orchestrator vs. Modelo Fixo | `RoutingBucketStats`, `RoutingComparisonReport`, `compareRoutingModes` |
| `src/core/session-hygiene.ts` | **449** ⚠️ | 51 | ViewModel de higiene de sessão e 6 alertas determinísticos | `HygieneAlertSeverity`, `HygieneAlertCode`, `SessionHygieneReport`, `buildSessionHygiene` |
| `src/core/steps.ts` | 214 | 286 | Decoder de `step_type = 132` e stats de janela/erros de todos os steps | `ToolStepRecord`, `ParsedStep`, `parseToolStep`, `StepWindowStats`, `extractStepWindowStats` |
| `src/core/subagent-labels.ts` | 223 | 277 | Extração protobuf/fallback de `agentName`/`taskTitle`, formatação e truncamento | `SubagentMeta`, `isPlaceholderTitle`, `isRedundantSessionLabel`, `normalizeRoleTag`, `normalizeTaskTitle`, `extractSubagentMetaFromMetadataBlob`, `extractSubagentMetaFromRawSummary`, `extractInvokeSubagentMetaMap`, `formatSubagentLabel`, `resolveSubagentDisplayLabel`, `truncatePreservingSuffix`, `truncateSubagentLabel` |
| `src/core/subagent-tree.ts` | 306 | 194 | Construção e rollup cronológico Pai → filhos diretos | `SubagentTreeNodeInput`, `SubagentTreeNode`, `SubagentTreeRollup`, `SubagentTreeReport`, `buildSubagentTree` |
| `src/core/ttl-curve.ts` | 285 | 215 | Curva empírica de retenção por bucket e estratificação `<200k`/`>=200k` | `TTL_BUCKETS`, `DEFAULT_*`, `TtlCurveReport`, `computeMedian`, `findTtlBucketId`, `classifyRetention`, `analyzeTtlCurve` |
| `src/core/turn-timestamps.ts` | 131 | 369 | Extração `PLANNER_RESPONSE` e `gap` estrito `end→start` | `STEP_TYPE_PLANNER_RESPONSE`, `extractStepTimestampFromPayload`, `extractPlannerStepTimestamps`, `resolveTurnTimestampSpan`, `computeStrictTurnGapMs` |
| `src/core/zip-writer.ts` | 171 | 329 | Encoder PKZIP zero-dep (`node:zlib` `deflateRawSync` + CRC-32) | `ZipEntryInput`, `computeCrc32`, `createZipArchive` |

### `src/storage/` (5 arquivos)

| Caminho | Linhas | Margem até 500 | Responsabilidade | Exports / Símbolos Principais |
| :--- | ---: | ---: | :--- | :--- |
| `src/storage/bun-sqlite.ts` | 312 | 188 | Driver CLI (`bun:sqlite`) com cópia WAL em `os.tmpdir()` | `statDbSignature`, `openBunReadOnlyDb`, `loadSessionSummaries`, `loadChildSessionSummaries`, `loadConversationRaw`, `loadLastGenBlob` |
| `src/storage/discovery.ts` | 100 | 400 | Discovery CLI (`--data-dir`, `AG_DATA_DIR`, home, WSL→Windows) | `AntigravityPaths`, `CandidateProbe`, `probeAntigravityCandidates`, `discoverAntigravityPaths` |
| `src/storage/driver.ts` | 189 | 311 | Interface `ReadOnlyDb`, tipos e helpers SQL compartilhados | `ReadOnlyDb`, `SessionSummary`, `RawGenRow`, `RawStepRow`, `SummaryHint`, `SummaryColumnMap`, `normalizeUri`, `parseWorkspaceUris`, `parseSummaryWorkspaces`, `loadParentLinksMap`, `detectSummaryColumns`, `buildSummarySelectExpr`, `resolveSummarySubagentMeta`, `readSubagentMetaFromDb`, `toChildSessionSummary` |
| `src/storage/node-sqlite.ts` | 425 | 75 | Driver Sidecar (`node:sqlite` lazy) + snapshots WAL com limpeza em `finally` | `statDbSignatureNode`, `resolveSidecarSnapDir`, `resolveAntigravityDataDir`, `openNodeSqliteReadOnly`, `listAllConversationsNode`, `listRecentConversationsNode`, `loadConversationLiveNode`, `loadLastGenBlobNode`, `loadSummaryHintsNode`, `loadChildSessionSummariesNode` |
| `src/storage/wal-signature.ts` | 31 | 469 | Assinatura leve via `statSync` de `.db` + `-wal` | `DbFileSignature`, `statDbSignature` |

### `src/cli/` (11 arquivos)

| Caminho | Linhas | Margem até 500 | Responsabilidade | Exports / Símbolos Principais |
| :--- | ---: | ---: | :--- | :--- |
| `src/cli/args.ts` | 94 | 406 | Parser geral de flags da CLI | `CliFlags`, `parsePositiveInt`, `parseArgs` |
| `src/cli/bundle-runner.ts` | 259 | 241 | Parse/resolução/execução do comando `bundle` | `BundleOutputMode`, `BundleCliOptions`, `parseBundleArgs`, `resolveBundleOutputPath`, `runBundleCommand` |
| `src/cli/formatters.ts` | 364 | 136 | Formatadores MD (`workspaces`, `context`, `inspect`, `report`, `models`, `ttl-curve`) | `formatTurnTime`, `formatWorkspacesTable`, `formatContextBreakdownMd`, `formatSessionInspectMd`, `formatAggregateReportMd`, `formatRoutingComparisonMd`, `formatTtlCurveMd` |
| `src/cli/help.ts` | 184 | 316 | Help principal e contextual por subcomando | `formatMainHelp`, `formatMineHelp`, `formatBundleHelp`, `formatCommandHelp` |
| `src/cli/hygiene-formatter.ts` | 101 | 399 | Formatação MD de `SessionHygieneReport` | `formatSessionHygieneMd` |
| `src/cli/index.ts` | **462** ⚠️ | 38 | Entrypoint `agy-ctx`, roteamento e `scanSessionsResilient` | `SessionScanResult`, `scanSessionsResilient`, `main()` |
| `src/cli/inline-scripts-formatter.ts` | 114 | 386 | Formatação MD de inline scripts (`inspect` e `mine`) | `formatInspectInlineScriptsMd`, `formatMineInlineScriptsMd` |
| `src/cli/mine-formatter.ts` | 325 | 175 | Formatação MD de `mine` (Tabelas 1–5) + reexports de runner | `formatMineHelp` (duplicado), `formatMineReportMd`, reexports `mine-runner.ts` |
| `src/cli/mine-runner.ts` | 279 | 221 | Loader/expansão de filhos e executor de `mine` | `MineCliArgs`, `MineScanResult`, `loadMineSessionInput`, `resolveSessionSummariesForIds`, `executeMineReport` |
| `src/cli/subagent-formatter.ts` | 106 | 394 | Formatação MD de árvores de subagentes e rollups | `formatSubagentTreeMd`, `formatSubagentTreesMd` |
| `src/cli/watch.ts` | **481** ⚠️ | 19 | Radar ao vivo no terminal com cache WAL e SIGINT/SIGTERM | `parseWatchArgs`, `WatchMonitor`, `formatCompactTokens`, `formatTtlCountdown`, `formatIdleDuration`, `formatWatchRowCells`, `formatWatchFrame`, `runWatchCommand` |

### `src/sidecar/` (20 arquivos)

| Caminho | Linhas | Margem até 500 | Responsabilidade | Exports / Símbolos Principais |
| :--- | ---: | ---: | :--- | :--- |
| `src/sidecar/breakdown-ui.js` | 360 | 140 | Accordion `Context Breakdown` (barra empilhada + seções 1–3) | `window.ContextBreakdownUI` |
| `src/sidecar/breakdown.ts` | 247 | 253 | Serviço on-demand `/api/context-breakdown` (LRU 10) + helper 1-pass | `MAX_BREAKDOWN_CACHE_ENTRIES`, `decodeSessionWithBreakdown`, `ContextBreakdownService` |
| `src/sidecar/bundle-api.ts` | **464** ⚠️ | 36 | Serviço `/api/bundle` (`defaultDir`, `save`, `copy`) + handler Fetch GET | `BundleApiService`, `handleBundleHttpRequest`, `handleBundleApiRequest` |
| `src/sidecar/bundle-save.ts` | 273 | 227 | Resolução `Downloads→Home→Temp`, guarda `protectedDirs`, escrita segura | `resolveDefaultExportDir`, `validateTargetDir`, `saveBundleToDisk` |
| `src/sidecar/bundle-ui.js` | **487** ⚠️ | 13 | Popover `Export ▾`, tolerância de resposta, clipboard fallback, Copy Path | `window.BundleUI` |
| `src/sidecar/cache.ts` | **497** ⚠️ | 3 | Orquestrador central `SidecarService`, cache WAL de `/api/state` e `/api/ttl-curve` | `SidecarCacheStats`, `SidecarServiceDeps`, `SidecarService` |
| `src/sidecar/client.js` | **493** ⚠️ | 7 | Shell da UI, polling 5s, TTL 1s, tabs, `Live`/`Turns`/`TTL Curve` | `setTab`, `pollState`, `fetchTtlCurve`, `render`, `updateTtlClock` (escopo script) |
| `src/sidecar/hygiene-ui.js` | 365 | 135 | Accordion `Session Hygiene` + botão `Drilldown in Mine →` | `window.SessionHygieneUI` |
| `src/sidecar/hygiene.ts` | 208 | 292 | Serviço on-demand `/api/session-hygiene` (LRU 10) | `MAX_HYGIENE_CACHE_ENTRIES`, `SessionHygieneService` |
| `src/sidecar/index.html` | **464** ⚠️ | 36 | Markup + CSS `--ci-*` Light/Dark de todo o `AUX_PANE` | DOM IDs + `<script src="/...">` |
| `src/sidecar/logo.svg` | 6 | 494 | Ícone SVG vetorial do plugin | Asset `assets/logo.svg` |
| `src/sidecar/main.ts` | 261 | 239 | Registro `SidecarApp`, inline HTML/JS, rotas `/api/*`, `app.run()` | Boot do Sidecar + versão `__SIDECAR_VERSION__` |
| `src/sidecar/mine-api.ts` | **494** ⚠️ | 6 | Serviço on-demand `/api/mine` (`current`/`days`, LRU 8) | `MAX_MINE_CACHE_ENTRIES`, `ALLOWED_MINE_DAYS`, `formatMineSessionTitle`, `buildErrorMineResponse`, `MineApiService` |
| `src/sidecar/mine-render.js` | **430** ⚠️ | 70 | Renderização HTML pura da aba `Mine` + `cleanSessionLabel` | `window.MineRender` |
| `src/sidecar/mine-ui.js` | 400 | 100 | Estado, filtros, `requestSeq`, sync de aba e handlers da aba `Mine` | `window.MineUI` |
| `src/sidecar/refresh-controller.js` | 386 | 114 | Botão global `↻ Refresh`, toggle `Auto`, timer 30s com throttle | `window.RefreshController` (`AUTO_REFRESH_DELAY_MS`, `AUTO_REFRESH_STORAGE_KEY`, `create`) |
| `src/sidecar/sidecar_sdk.d.ts` | 10 | 490 | Declaração mínima de tipos do `sidecar_sdk` | `class SidecarApp` (`page`, `api`, `run`) |
| `src/sidecar/state.ts` | **465** ⚠️ | 35 | Helpers puros de estado, workspace root, seleção de sessão, filtros TTL | `ACTIVE_SESSION_WINDOW_MS`, `MAX_ACTIVE_SESSIONS`, `resolveWorkspaceRoot`, `selectTargetSession`, `collectTtlCurveFilterOptions`, `filterTtlCurveSessions`, `buildChildCountsByParent`, `resolveStateCandidates` |
| `src/sidecar/subagents-ui.js` | 414 | 86 | Accordion `Subagents (N)`, rollup 4×1, navegação pai↔filho | `window.SubagentTreeUI` |
| `src/sidecar/subagents.ts` | 327 | 173 | Serviço on-demand `/api/subagent-tree` (LRU 10 por assinatura combinada) | `MAX_SUBAGENT_TREE_CACHE_ENTRIES`, `SubagentTreeService` |

### `scripts/` (1 arquivo)

| Caminho | Linhas | Margem até 500 | Responsabilidade | Exports / Símbolos Principais |
| :--- | ---: | ---: | :--- | :--- |
| `scripts/install-plugin.ts` | 311 | 189 | Build ESM via `Bun.build` + cópia UI + instalador multi-SO (`--install`, `--target`, `--all`) | `SIDECAR_UI_FILES`, `discoverInstallCandidates`, `chooseTargets`, `run()` |

### Zona de Atenção (`>= 430` linhas — 15 arquivos)

| Prioridade | Arquivo | Linhas | Margem |
| :--- | :--- | ---: | ---: |
| Crítica (`>= 480`) | `src/sidecar/cache.ts` | 497 | **3** |
| Crítica (`>= 480`) | `src/sidecar/mine-api.ts` | 494 | **6** |
| Crítica (`>= 480`) | `src/sidecar/client.js` | 493 | **7** |
| Crítica (`>= 480`) | `src/sidecar/bundle-ui.js` | 487 | **13** |
| Crítica (`>= 480`) | `src/core/bundle.ts` | 483 | **17** |
| Crítica (`>= 480`) | `src/cli/watch.ts` | 481 | **19** |
| Alta (`460–479`) | `src/core/mine.ts` | 474 | 26 |
| Alta (`460–479`) | `src/core/bundle-markdown.ts` | 467 | 33 |
| Alta (`460–479`) | `src/sidecar/state.ts` | 465 | 35 |
| Alta (`460–479`) | `src/sidecar/index.html` | 464 | 36 |
| Alta (`460–479`) | `src/sidecar/bundle-api.ts` | 464 | 36 |
| Alta (`460–479`) | `src/cli/index.ts` | 462 | 38 |
| Moderada (`430–459`) | `src/core/session-hygiene.ts` | 449 | 51 |
| Moderada (`430–459`) | `src/core/analyzer.ts` | 433 | 67 |
| Moderada (`430–459`) | `src/sidecar/mine-render.js` | 430 | 70 |

---

## 4. Camada de Dados, SQLite, Discovery & Mapa Protobuf

### Discovery Multi-SO

* **CLI (`src/storage/discovery.ts`):** ordem de candidatos em `probeAntigravityCandidates(explicitRoot)`:
  1. `flag` (`--data-dir`);
  2. `env` (`AG_DATA_DIR`);
  3. `wsl-home` (`join(homedir(), ".gemini", "antigravity")` — cobre Linux, macOS, Windows nativo e WSL home);
  4. `windows-home` (tenta `cmd.exe /c echo %USERPROFILE%` + `wslpath <winHome>`, concatenando `.gemini/antigravity` — falha silenciosamente fora de WSL).
  * Deduplica por `rootDir`, exige `conversation_summaries.db` existente. Respeita `flag` ou `env` se válidos; caso contrário, escolhe o candidato com maior `conversationDbCount` (`*.db` em `conversations/`).
* **Sidecar (`src/storage/node-sqlite.ts`):** `resolveAntigravityDataDir()` usa `AG_DATA_DIR` (se existir) ou `join(homedir(), ".gemini", "antigravity")`. `resolveSidecarSnapDir()` usa `ANTIGRAVITY_EXECUTABLE_DATA_DIR/snapshots` ou `<tmpdir>/agy-ctx-sidecar/snapshots`.
* **Instalador (`scripts/install-plugin.ts`):** distingue explicitamente `darwin` (`macos`), `win32` (`windows`), `isWsl()` (`WSL_DISTRO_NAME || WSL_INTEROP` → `windows-via-wsl` + `wsl-linux`) e fallback `linux` (além de `--target` → `flag`), olhando `~/.gemini` e contando `antigravity/conversations/*.db`.

### Snapshot WAL Isolado *Read-Only* & Contrato `driver.ts`

* **Contrato comum (`src/storage/driver.ts`):** `ReadOnlyDb = { all<T>(sql, params?): T[]; get<T>(sql, params?): T | null; close(): void }`. Fornece detecção defensiva de colunas (`PRAGMA table_info` via `detectSummaryColumns`), `buildSummarySelectExpr`, `loadParentLinksMap`, `resolveSummarySubagentMeta`, `readSubagentMetaFromDb` e `toChildSessionSummary`.
* **Assinatura leve (`src/storage/wal-signature.ts`):** `statDbSignature(dbPath)` retorna `{ signature: "${db.mtimeMs}:${db.size}|${wal.mtimeMs}:${wal.size}", fileMtimeMs: Math.max(db.mtimeMs, wal.mtimeMs) }` ou `null`, sem copiar arquivos nem abrir SQLite.
* **Driver CLI (`src/storage/bun-sqlite.ts`):**
  * `copySnapshotToTmp`: cria `mkdtempSync(join(tmpdir(), "agy-ctx-cli-"))`, copia `<db>`, `-wal` e `-shm` (ignorando erro transitório de checkpoint nos sidecar files).
  * `openBunReadOnlyDb`: abre `new Database(snapDb, { readonly: true })`; em falha (ex.: reconstrução de `-shm` a partir de `-wal`), faz fallback **somente sobre a cópia isolada** com `new Database(snapDb)`. `close()` fecha e executa `rmSync(snapDir, { recursive: true, force: true })` em `finally`.
* **Driver Sidecar (`src/storage/node-sqlite.ts`):**
  * Carrega `node:sqlite` via `createRequire(import.meta.url)("node:sqlite")`.
  * Cada leitura (`loadConversationLiveNode`, `loadLastGenBlobNode`, `loadSummaryHintsNode`, `loadChildSessionSummariesNode`) cria subdiretório exclusivo com `mkdtempSync` (`snap-`, `snap-g-`, `summaries-`, `children-`), copia `.db`, `-wal` e `-shm`, abre **estritamente** com `new DatabaseSync(dstDb, { readOnly: true })` (sem fallback writable), tolera erros por sessão retornando `null`/`Map`/`[]`, fecha e remove o diretório em `finally`.

### Tabelas SQLite Lidas

| Banco | Tabela | Colunas Lidas | Uso / Arquivo |
| :--- | :--- | :--- | :--- |
| `conversation_summaries.db` | `conversation_summaries` *(e fallback dinâmico via `detectSummaryColumns` em `node-sqlite.ts`)* | `conversation_id`/`id`, `title`/`summary`, `step_count`, `last_modified_time`, `workspace_uris`/`workspace`/`workspace_uri`/`workspaces`, `parent_conversation_id`/`parent_id`, `agent_name` *(opc.)*, `raw_summary` *(opc.)* | Índice de sessões, filtro workspace, contagem de subagentes, `taskTitle`/`agentName` (`bun-sqlite.ts`, `node-sqlite.ts`, `driver.ts`) |
| `conversation_summaries.db` | `conversation_parents` *(opcional)* | `conversation_id`, `parent_id` | Fallback de vínculos pai→filho (`driver.ts`, `bun-sqlite.ts`, `node-sqlite.ts`) |
| `conversations/<id>.db` | `gen_metadata` | `idx`, `data` (`WHERE data IS NOT NULL`) | Telemetria de turnos e snapshot `gN` opt-in (`bun-sqlite.ts`, `node-sqlite.ts`) |
| `conversations/<id>.db` | `steps` | `idx`, `step_type`, `status`, `error_details` (projetado como `has_error = 0\|1`), `step_payload` | Chamadas/retornos de tools, timestamps `PLANNER_RESPONSE`, erros de envelope (`bun-sqlite.ts`, `node-sqlite.ts`) |
| `conversations/<id>.db` | `trajectory_metadata_blob` *(opcional)* | `data` (`LIMIT 1`) | Metadados `{ agentName, taskTitle }` direto do filho (`driver.ts:readSubagentMetaFromDb`) |

### `step_type` & `steps.status` Conhecidos

| Campo / Valor | Significado / Tratamento no Código | Arquivo |
| :--- | :--- | :--- |
| `step_type = 15` | `PLANNER_RESPONSE`: fonte primária de timestamps nativos (`meta.f1` / `meta.f8`) | `core/turn-timestamps.ts` |
| `step_type = 17` | Erro de step/envelope (contado em `stepErrorCount`) | `core/steps.ts` |
| `step_type = 101` | Mensagem/prompt do usuário ou resumo de entrada (classificado em `Conversation & Summary` no snapshot) | `core/context-attribution.ts` |
| `step_type = 132` | Chamada e retorno de ferramenta (único tipo decodificado por `parseToolStep`) | `core/steps.ts` |
| `status = 4 \| 7` | Erro explícito da ferramenta/step (`isError = true` / `stepErrorCount++`) | `core/steps.ts`, `core/analyzer.ts`, `core/mine.ts`, `core/session-hygiene.ts`, `core/subagent-tree.ts` |
| `run_command` exit `!= 0` | Regex `/^Command exited with code ([1-9]\d*)\b/i` nos primeiros 48 bytes de `exec.f2.f1` (`isError = true`) | `core/steps.ts` |

### Mapa Completo de Wire-Fields Protobuf Decodificados

| Origem | Caminho Protobuf | Wire Type | Significado | Arquivo Responsável |
| :--- | :--- | :---: | :--- | :--- |
| `Timestamp` / `Duration` | `f1`, `f2` | 0 (varint) | `seconds`, `nanos` → `sec*1000 + floor(nanos/1e6)` | `core/protobuf.ts` |
| `gen_metadata.data` | `f2` | 2 (packed varints) | `stepIndices[]` associados ao turno | `core/gen-metadata.ts` |
| `gen_metadata.data` | `f1` | 2 (msg `inner`) | Mensagem interna de geração | `core/gen-metadata.ts`, `core/g-snapshot.ts` |
| `inner` | `f4.f2` | 0 | `freshInputTokens` (uncached input) | `core/gen-metadata.ts`, `core/g-snapshot.ts` |
| `inner` | `f4.f5` | 0 | `cacheReadTokens` (prompt cache read) | `core/gen-metadata.ts`, `core/g-snapshot.ts` |
| `inner` | `f4.f3` | 0 | `totalOutputTokens` | `core/gen-metadata.ts` |
| `inner` | `f4.f9` | 0 | `thinkingTokens` | `core/gen-metadata.ts` |
| `inner` | `f4.f10` | 0 | `replyTokens` | `core/gen-metadata.ts` |
| `inner` | `f9.f10.f1` | 0 | `estimatedContextTokens` | `core/gen-metadata.ts`, `core/g-snapshot.ts` |
| `inner` | `f9.f10.f4` | 0 | `contextLimitTokens` | `core/gen-metadata.ts`, `core/g-snapshot.ts` |
| `inner` | `f11` / `f12` | 2 (`Duration`) | `latencyMs` / `ttftMs` | `core/gen-metadata.ts` |
| `inner` | `f19` | 2 (string) | `modelId` bruto | `core/gen-metadata.ts` |
| `inner` | `f20` (repeated KV: `f1`=key, `f2`=val) | 2 | Tags: `"model_enum"`, `"subagent_type"` | `core/gen-metadata.ts` |
| `inner` | `f21` | 2 (string) | `modelLabel` humano | `core/gen-metadata.ts` |
| `inner` *(opt-in `gN`)* | `f9.f10.f3.f1[]` | 2 (repeated msg) | Categorias fixas (`f1`=name, `f2`=id, `f4`=tokens, count de `f5`=itemsCount) | `core/g-snapshot.ts` |
| `inner` *(opt-in `gN`)* | `f2[]` | 2 (repeated msg) | Mensagens da janela ativa: `f2`=role (`1\|2\|4\|...`), `f3`=text, `f4`=tokens, `f6[]`=toolCalls (`f1`=callId, `f2`=toolName, `f3`=argsJson, `f7`=thoughtSignature), `f7`=callId retorno, `f11`=thinking trace, `f18`=stepIdx | `core/g-snapshot.ts` |
| `steps.step_payload` | `f5.f1` / `f5.f8` | 2 (`Timestamp`) | `createdAtMs` / `completedAtMs` (`meta`) | `core/steps.ts`, `core/turn-timestamps.ts` |
| `steps.step_payload` (`132`) | `f5.f4` (`f1`, `f2`, `f3`) | 2 (string) | `callId`, `toolName`, `argsJson` | `core/steps.ts` |
| `steps.step_payload` (`132`) | `f5.f20.f3` | 0 | `genIdxRef` | `core/steps.ts` |
| `steps.step_payload` (`132`) | `f140.f2.f1` | 2 (bytes/utf8) | `resultText` (tamanho `resultBytes`, exit code, headers de leitura) | `core/steps.ts` |
| `steps.step_payload` (`132`) | `f140.f2.f7` | 2 (string) | `artifactUri` → `spilledToDisk = length > 0` | `core/steps.ts` |
| `conversation_summaries.raw_summary` | `f17.f8.f1` / `f17.f8.f2` | 2 (string) | `agentName` (`TypeName`) / `taskTitle` (`Role`) | `core/subagent-labels.ts` |
| `trajectory_metadata_blob.data` | `f8.f1` / `f8.f2` | 2 (string) | `agentName` / `taskTitle` direto no `.db` do filho | `core/subagent-labels.ts` |

---

## 5. Motores Analíticos (`src/core/`) & Regras de Negócio Exatas

### `analyzer.ts` & `routing.ts` & `live-metrics.ts`
* **Descarte de turnos abortados:** filtra `genTurns` onde `totalInputTokens === 0 && totalOutputTokens === 0 && stepIndices.length === 0`.
* **Constantes:** `COMPACTION_DROP_THRESHOLD = 5_000`, `LONG_CONTEXT_THRESHOLD = 200_000`, `CACHE_TTL_MS = 300_000`, `DEFAULT_CONTEXT_LIMIT = 1_000_000` (`live-metrics.ts`).
* **Precedência de `classifyTurnEvent(prev, curr, gapMs)`** (turno 0 é sempre `"NORMAL"`):
  1. `prev.modelId !== curr.modelId && prev.modelId !== "unknown" && curr.modelId !== "unknown"` → `"MODEL_SWITCH"`. (`isColdStartSwitch` = `MODEL_SWITCH` + `prev.totalInput >= 10_000` + `curr.cacheRead < 0.6 * prev.totalInput` + `curr.freshInput > 0.4 * prev.totalInput`.)
  2. `prev.totalInputTokens - curr.totalInputTokens >= 5_000` → `"COMPACTION"`.
  3. `prev.totalInputTokens >= 10_000 && curr.cacheReadTokens < 0.6 * prev.totalInputTokens && curr.freshInputTokens > 0.4 * prev.totalInputTokens` → `gapMs !== null && gapMs >= 300_000 ? "CACHE_BUST_IDLE" : "CACHE_BUST"`.
  4. Caso contrário → `"NORMAL"`.
* **Atribuição & AUC:** para cada turno `i >= 1` com `event !== "COMPACTION"`, `deltaInputTokens > 0` e `precedingTools.length > 0`, `remainingTurns = max(1, nextCompactionIdx[i] - i)` (até próxima `COMPACTION` ou fim da sessão). Peso por step = `max(1, resultBytes + argsBytes)`. `attributedDelta = round(deltaInputTokens * weight / totalWeight)`. `quadraticTokenCost = attributedDelta * remainingTurns`.
* **Output/Thinking/Reply:** somas diretas de `totalOutputTokens`, `thinkingTokens`, `replyTokens` (sem subtração no core).
* **`longContextTurns`:** `t.totalInputTokens > 200_000` (estritamente maior no `analyzer.ts`; zonas em `live-metrics.ts` usam `>=`: `<160k` `SAUDAVEL` / `HEALTHY`, `160k–199,999` `APROXIMANDO_200K` / `NEAR 200K`, `200k–299,999` `LONG_CONTEXT` / `LONG-CTX >=200k`, `>=300k` `EVICTION_RISK` / `EVICTION >=300k`).
* **`primaryModel`:** `modelLabel` válido mais frequente nos turnos concluídos (desempate pela 1ª aparição). `isOrchestrator = uniqueModelIds.size > 1`.
* **`routing.ts`:** `compareRoutingModes(workspaceFilter, allSessions, minTurns = 5)` separa Orchestrator vs Modelo Fixo e faixas `<200k` vs `>=200k` por `peakInputTokens`.

### `turn-timestamps.ts`
* `resolveTurnTimestampSpan`: prioridade (1) primeiro step `step_type === 15` em `stepIndices` (`startMs = createdAtMs ?? completedAtMs`, `endMs = completedAtMs ?? createdAtMs`, `source: "planner"`); (2) fallback `toolSteps` (`min(createdAtMs)` → `max(completedAtMs)`, `source: "tool_fallback"`); (3) `{ startMs: null, endMs: null, source: "none" }`.
* `computeStrictTurnGapMs(prev, curr)`: semântica **`end(T_{n-1}) → start(T_n)`** (`curr.startMs - (prev.endMs ?? prev.startMs)`). **Zero carry-over:** `analyzer.ts` sempre avança `prevSpan = currSpan` mesmo quando `null`. Se faltar timestamp ou `gap < 0` (*clock skew*), retorna `null` (nunca faz clamp para `0` e nunca emite `CACHE_BUST_IDLE`).

### `file-read-intervals.ts`
* Aplica-se a `read_file` e `view_file`. Normaliza paths (`normalizeReadPath`: `file:///`, `\` → `/`, colapsa `//`, drive letter minúscula).
* Extrai `StartLine`/`EndLine` de `argsJson` + headers `Partial read (lines X-Y of Z)` / `Showing lines X-Y of Z` + contagem real de linhas retornadas. Truncamento fecha `effectiveEnd = min(requestedEnd, start + returnedLines - 1)` — **nunca** gera `Infinity`/`NaN`. Sem intervalo recuperável → `{ kind: "full" }`.
* `FileReadIntervalTracker`: mantém união de intervalos fechados mesclando adjacentes (`s <= prev.end + 1`). Escrita/edição (`write_file`, `edit_file`, `write_to_file`, `replace_file_content`, `multi_replace_file_content`) chama `invalidate(path)`.
* Classificação & partição exata (`uniqueTokens + paginatedTokens + duplicateTokens === tokens`):
  * 1ª leitura (ou 1ª pós-escrita): `unique` (100% `Unique`).
  * `overlapLines === 0`: `paginated` (100% `Paginated`).
  * `0 < overlapLines < totalLines`: `partial` (`round(tokens * overlap/total)` em `Duplicate`, resto em `Paginated`).
  * `overlapLines >= totalLines` ou `full` repetido: `duplicate` (100% `Duplicate`).

### `context-breakdown.ts` & `context-attribution.ts` & `session-hygiene.ts`
* **Modo `"snapshot"`** (quando `gN` possui `ctxCategories` ou `messages`): exclui `"Chat Messages"` de `fixedOverhead`, atribui `inner.f2` (`role=1` → `Conversation & Summary`, `role=2` → texto/args/thinking/thoughtSignature, `role=4` → retorno cruzado por `callId`/`stepIdx`, outro `stepType=101` → `Conversation & Summary`, demais → `Protocol & Signatures`). Calibra tudo proporcionalmente contra `currentContextTokens` via `apportionIntegers` (Hamilton / maior resto).
* **Modo `"steps-fallback"`:** estima `(argsBytes + resultBytes) / 3.3` sobre `steps` pós-última `COMPACTION`, usa baseline (`Turn 0 Fresh Input Baseline` ou `Post-Compaction Baseline`) e lança saldo em `Residual / Unattributed`.
* **Categorias dinâmicas (`DynamicCategoryName`):** `File Reads (Unique)`, `File Reads (Paginated)`, `File Reads (Duplicate)`, `File Writes / Edits`, `Command Outputs`, `MCP & Other Tools`, `Conversation & Summary`, `Protocol & Signatures` *(penúltima)*, `Residual / Unattributed` *(última)*. `topDuplicateFiles`: top 5 por `duplicateTokens`.
* **`session-hygiene.ts` — 6 alertas determinísticos (`OK` | `WARN` | `HIGH`):**
  1. `IMPLICIT_STEP0_PROBE`: `WARN` se `(subagentCalls === 0 && earlyReadsBeforeWrite(T1–T3) >= 5)` ou `earlyReadAuc > 1_000_000`.
  2. `INLINE_SCRIPT_HEAVY`: `WARN` se `inlineSharePct >= 30 || inlineCalls >= 5`; `HIGH` se `>= 50 || >= 10`.
  3. `HIGH_CMD_ERROR_RATE`: `WARN` se algum bucket de comando tiver `calls >= 3 && errorRate >= 0.3`.
  4. `WRITE_FILE_ERRORS`: `HIGH` se `errors(write_file | write_to_file) > 0`.
  5. `ARTIFACT_BLOAT`: `WARN` se algum `BRAIN_ARTIFACT` (`.gemini/antigravity/brain/<uuid>/...`) tiver `deltaTokens > 5_000`.
  6. `DUPLICATE_READ_BLOAT`: `WARN` se `duplicateSharePct >= 15 || duplicateReadsTokens >= 20_000`; `HIGH` se `>= 30 || >= 50_000`.

### `inline-scripts.ts`
* Elegibilidade: `run_command` cujo bucket normalizado satisfaz `bucket.endsWith(":inline_script") || bucket === "ps:inventory"`.
* **9 subcategorias (ordem de precedência estrita):** `eval:js_ts`, `eval:python`, `ps:git_chained` (com `hasGitCommit` ignorando refspecs `^{commit}`), `ps:here_string`, `ps:search_inventory`, `ps:file_read`, `ps:file_mutate`, `ps:control_flow`, `shell:other_inline`.
* `compactInlineCommand`: dobra `@'...'@`/`@"..."@` em `<here-string: N lines>`, junta linhas com ` ↵ ` e trunca em `140` chars (`…`).

### `subagent-labels.ts` & `subagent-tree.ts`
* Precedência `taskTitle`: `summary.taskTitle` (`raw_summary.f17.f8.f2`) → `raw.subagentMeta.taskTitle` (`trajectory_metadata_blob.f8.f2`) → fallback opcional `invoke_subagent` (`Role`→`conversationId`) → `summary.title` (se não for placeholder nem redundante com ID/role).
* Precedência `role`: `summary.agentName` (`agent_name` / `raw_summary.f17.f8.f1`) → `genTurns[].subagentType` → `raw.subagentMeta.agentName` → `invoke_subagent.TypeName`.
* Rótulo canônico (`formatSubagentLabel`): `<taskTitle> [<role>]` (ou `<taskTitle>` ou `[<role>]`, nunca duplica `[role] [role]` nem `id — id`). Placeholders filtrados: `"(sem título)"`, `"(direto do .db)"`.
* Truncamento (`truncateSubagentLabel`, padrão `72`): trunca **apenas o miolo** com `…` preservando sufixo discriminante (`tailLen = max(8, floor((maxLen-1)*0.55))`) e `[<role>]`.
* `buildSubagentTree`: `[parent, ...children]` ordenados por `startedAtMs`, desempate `endedAtMs`, `id`; calcula `rollup` com totais exclusivos de filhos (`childrenFreshInput`, `childrenCacheRead`, `childrenOutput`, `childrenThinking`, `childrenReply`) e combinados (`combined*`), mais `statusNote` (`"0 turns / failed"`, `"0 turns"`, `"N error(s)"`).

### `ttl-curve.ts`
* `minPrevTokens = 10_000`, `MIN_CONTINUITY_RATIO = 0.75`, `lowSampleThreshold = 15`, `LONG_CONTEXT_STRATUM_THRESHOLD = 200_000`.
* **Filtros de descarte (`excludedCounts`):** `modelSwitch` (`MODEL_SWITCH` ou `prev.modelLabel !== curr.modelLabel`), `modelFilterMismatch` (substring case-insensitive), `belowMinPrevTokens` (`prev.totalInput < 10_000`), `compactionOrTruncation` (`COMPACTION` ou `curr.totalInput < 0.75 * prev.totalInput`), `invalidGap` (`gapFromPrevMs === null` ou não finito / `< 0`).
* Retenção = `min(1, max(0, curr.cacheReadTokens) / prev.totalInputTokens)`. Classes: `HIT >= 0.70`, `PARTIAL >= 0.10`, `MISS < 0.10`.
* **7 buckets:** `0-2m` (`<120s`), `2-5m` (`120-299s`), `5-8m` (`300-479s`), `8-12m` (`480-719s`), `12-20m` (`720-1199s`), `20-60m` (`1200-3599s`), `>60m` (`>=3600s`).
* Estratificação: `under200k` (`prev.totalInput < 200_000`) vs `atOrAbove200k` (`>= 200_000`). `scannedSessions` = `sessions.length` (todas as sessões analisadas com sucesso que entraram no `analyzeTtlCurve`, mesmo as sem transições limpas).

### `mine.ts`, `mine-types.ts`, `mine-attribution.ts`, `mine-normalize.ts`, `mine-command.ts`
* Bitmask 6-bit: `BIT_HAS_MCP (1)`, `BIT_HAS_DOMAIN_PATH (2)`, `BIT_HAS_CODE_WRITE (4)`, `BIT_HAS_DOC_WRITE (8)`, `BIT_HAS_SHELL (16)`, `BIT_HAS_SUBAGENT (32)`. Precedência `PrimaryProfile`: `MCP_OR_DOMAIN` > `CODE_ENG` > `DOCS_ONLY` > `PLAN_OR_AUDIT` (fallback `"OTHER"` tipado).
* `DEFAULT_BASELINE_T0 = 19_822`. Resolução: `--baseline-t0` > mediana `NO_WORKSPACE` raiz com `T0 >= 10_000` e `N >= 3` > `19_822`.
* `mine-command.ts`: desencapsula `wsl`/`bash`/`sh`/`zsh`/`powershell`/`pwsh`/`cmd /c` (com `[\s\S]*` dotAll), detecta inline/heredoc/here-string **antes** de normalizar barras ou dividir `;`/`|`/`\n`, anonimiza `<WS_PATH>`, `<ID>`, `<VER>` e normaliza `bun/npm/pnpm/yarn run`, `bun test (full|targeted)`, `dotnet <subcmd>`, `git <subcmd>` e fallback de 2 tokens.
* Tabelas produzidas (`MineReport`):
  1. `idleTaxMatrix` (Tabela 1: `Workspace × Perfil`, `idleFreshEst` vs `idleCacheEst`);
  2. `topCommands` (Tabela 2: top 20 por AUC);
  3. `topCommandChains` (Subtabela 2B: top 10 bigramas/trigramas colapsados; piso `>=1 sess, >=2 ocorr.` com `--sessions`, senão `>=3 sess, >=3 ocorr.`);
  4. `coEditedPairs` (Tabela 3: top 15 pares excluindo artefatos transitórios; piso `>=1` com `--sessions`, senão `3` ou fallback `2`);
  5. `earlyProbeByWorkspace` (Bloco 4A) & `topEarlyReads` (Bloco 4B: top 15 leituras `T1–T3`);
  6. `sessionScores` (Tabela 5: placar com `unique`, `paginated`, `duplicate`, `topDuplicate`, ordenado por `duplicateReadsTokens` desc);
  7. `subagentTrees?` (com `withSubagents`) e `inlineScripts?` (com `expandInlineScripts`).

### `bundle.ts`, `bundle-family.ts`, `bundle-markdown.ts`, `zip-writer.ts`
* **`BundleDocument` (`schemaVersion: 1`):** `{ meta, overview: { kpis, subagentTree, hygieneMatrix }, mine, sessions[] }` — arquivo único `bundle.json`, **sem** `manifest.json`.
* **Auto-climb:** `resolveBundleFamily` sobe pela cadeia `parent_conversation_id`/`conversation_parents` (com `seenAncestors`) até a raiz (salvo `--no-climb`), faz BFS recursivo protegido contra ciclos (`depthById`).
* **Nomes e slugs:** base determinística sem timestamp `agy-ctx-bundle-<rootShortId>`. Arquivos: `00-overview.md`, `01-parent-<rootShortId>.md`, `02-sub-<childShortId>-<slug>.md` (pad 3 dígitos se `totalSessions >= 100`), `bundle.json`. Slug ASCII hifenizado máx `40` chars truncando no miolo para preservar sufixos.
* **`--compact`:** `JSON.stringify(doc)` sem indentação; Markdown omite turnos `NORMAL` sem erro de ferramenta, preservando `genIdx === 0`, todos os eventos, erros, resumo, breakdown, hygiene, Pareto e inline scripts. `compactInlineCommand` usa `maxLen = 140` (em modo full: `Infinity`).
* **Conversão de tamanhos:** `buildBundleFiles` converge tamanhos UTF-8 exatos de `00-overview.md` e `bundle.json` em até `4` iterações.
* **`zip-writer.ts`:** PKZIP puro (`0x04034b50`, `0x02014b50`, `0x06054b50`), flag UTF-8 `0x0800`, método `0` (store) para vazios e `8` (deflate nível 6 via `node:zlib.deflateRawSync`) para não-vazios, CRC-32 IEEE 802.3 em TS puro.

---

## 6. Superfície Completa da CLI (`src/cli/`)

| Subcomando | Posicionais | Flags / Aliases | Defaults | Saída |
| :--- | :--- | :--- | :--- | :--- |
| `workspaces` | — | `--format md\|json`, `--data-dir <p>` | `format=md` | `stdout` |
| `sessions` | — | `--workspace <f>`, `--last\|--limit <N>`, `--include-subagents`, `--format md\|json`, `--data-dir <p>` | `last=10`, `format=md` | `stdout` (alias de `report`) |
| `report` | — | Mesmas de `sessions` | `last=10`, `format=md` | `stdout` |
| `inspect` | `<id\|prefixo>` *(obrig.)* | `--mine`, `--subagents\|--tree`, `--expand-inline-scripts`, `--baseline-t0 <N>`, `--domain-path <s>`, `--format md\|json`, `--data-dir <p>` | `format=md`; aceita 0 turnos | `stdout` |
| `context` | `[id\|prefixo]` *(opc.)* | `--workspace <f>`, `--include-subagents`, `--format md\|json`, `--data-dir <p>` | mais recente filtrada, `format=md` | `stdout` |
| `models` | — | `--workspace <f>`, `--min-turns <N>`, `--last\|--limit <N>`, `--include-subagents`, `--format md\|json`, `--data-dir <p>` | `minTurns=5`, sem limite salvo `--last` | `stdout` |
| `ttl-curve` | — | `--model <t>`, `--workspace <f>`, `--limit\|--last <N>`, `--include-subagents`, `--format md\|json`, `--data-dir <p>` | todas as sessões, `format=md` | `stdout` + aviso em `stderr` se `skippedErrors > 0` |
| `mine` | — | `--sessions <id1,id2>` *(aceita `=`)*, `--with-subagents`, `--expand-inline-scripts`, `--workspace <all\|nome>`, `--min-turns <N>`, `--days <N>`, `--baseline-t0 <N>`, `--domain-path <s>`, `--include-subagents`, `--format md\|json`, `--data-dir <p>` | `workspace=all`, `minTurns=5`, `format=md` *(com `--sessions`, ignora `--days`/`--min-turns`)* | `stdout` |
| `watch` | — | `--interval <seg>` (`>=2`), `--limit <N>` (`>=1`), `--max-idle <min>` (`>=0`, `0`=off; ignorado com `--sessions`), `--workspace <f>`, `--sessions <id1,id2>`, `--once`, `--include-subagents`, `--data-dir <p>` *(todos suportam `=`)* | `interval=10`, `limit=5`, `maxIdle=60`, `once=false` | `stdout` (limpa tela se TTY e sem `--once`) |
| `bundle` | `<id\|prefixo>` *(obrig.)* | **Modos mutuamente exclusivos:** `--single-file`, `--zip`, `--dir` *(sem flag = `stdout`)*. Opções: `--to <p>`, `--format md\|json`, `--compact`, `--no-climb`, `--baseline-t0 <N>`, `--domain-path <s>`, `--data-dir <p>` *(aceitam `=`)* | `mode=stdout`, `format=md`, `to=.` | `stdout` ou disco (resumo em `stdout`; avisos de filhos ilegíveis em `stderr`) |
| `doctor` | — | `--data-dir <p>` | — | `stdout` (tabela MD fixa; ignora `--format json`) |
| `help` | `[comando]` | `-h`, `--help` | — | `stdout` |

* **Help contextual (`src/cli/index.ts` + `src/cli/help.ts`):** `agy-ctx help`, `agy-ctx --help`/`-h`, `agy-ctx help <cmd>` e `agy-ctx <cmd> --help`/`-h` retornam `formatMainHelp()` ou `formatCommandHelp(cmd)` (incluindo `bundle` via `parseBundleArgs` antes do `parseArgs`).

---

## 7. Arquitetura do Sidecar, APIs & Frontend (`src/sidecar/`)

### Contrato `sidecar_sdk.d.ts` e Build/Inline (`main.ts`)
* `SidecarApp`: `page(path, () => string | Promise<string>)`, `api<TReq, TRes>(path, (data: TReq) => TRes | Promise<TRes>)`, `run()`.
* `app.page("/")` lê `index.html` e os 8 arquivos JS do disco, injeta placeholders e **faz inline** de cada `<script src="/...js"></script>` diretamente no HTML:
  * `<!--__APP_VERSION__-->` → `v<version> ·` (de `__SIDECAR_VERSION__` ou fallback `plugin.json`/`package.json`);
  * `<!--__DEFAULT_CONTEXT_LIMIT__-->` → `1,000,000`;
  * Globals injetados no primeiro `<script>` (antes de `breakdown-ui.js`): `window.__DEFAULT_CONTEXT_LIMIT__`, `window.__AGY_DEFAULT_EXPORT_DIR__`, `window.__AGY_DEFAULT_EXPORT_SOURCE__`.
* Todas as 8 rotas `.js` também são servidas individualmente via `app.page("/<arquivo>.js", ...)`.

### Rotas `app.page` e `app.api`

| Rota | Tipo | Entrada (Request) | `action` / Comportamento | Saída / Erros |
| :--- | :---: | :--- | :--- | :--- |
| `/` | `page` | — | HTML completo com CSS e 8 scripts inline + globals | `string` (HTML) |
| `/breakdown-ui.js`, `/hygiene-ui.js`, `/subagents-ui.js`, `/mine-render.js`, `/mine-ui.js`, `/refresh-controller.js`, `/bundle-ui.js`, `/client.js` | `page` | — | Conteúdo bruto UTF-8 do asset | `string` (JS) |
| `/api/state` | `api` | `{ conversationId?, workspaceUris?, activeConversationId?, preloadProbe? }` | Polling 5s, lista **apenas raízes** (`recentSessions` max 20, `activeSessions` ≤60m max 5), cache WAL | `SidecarStateResponse` (erro → `buildEmptyStateResponse`) |
| `/api/ttl-curve` | `api` | `{ modelFilter?, workspaceFilter?, forceRefresh? }` | Sob demanda; varre todos os `.db` via `listAllConversationsNode` + cache WAL | `SidecarTtlCurveResponse` `{ report, models, workspaces, skippedErrors, computedAtMs }` |
| `/api/context-breakdown` | `api` | `{ conversationId?, forceRefresh? }` | Sob demanda; LRU **10** chaveado por `(conversationId, dbSignature)` | `SidecarContextBreakdownResponse` `{ breakdown, signature, turnCount, computedAtMs, cached, error? }` |
| `/api/session-hygiene` | `api` | `{ conversationId?, forceRefresh?, domainPath?, workspaceUris? }` | Sob demanda; LRU **10** chaveado por `(conversationId, dbSignature, domainPath)` | `SidecarSessionHygieneResponse` `{ report, signature, turnCount, computedAtMs, cached, error? }` |
| `/api/subagent-tree` | `api` | `{ parentConversationId?, forceRefresh? }` | Sob demanda; LRU **10** por assinatura combinada `parent\|summaries\|children` | `SidecarSubagentTreeResponse` `{ tree, signature, computedAtMs, cached?, error? }` |
| `/api/mine` | `api` | `{ scope?: "days"\|"current", days?: 3\|5\|7\|14\|30, sessionId?, workspace?, withSubagents?, forceRefresh? }` | Sob demanda; LRU **8** chaveado por `filterKey\0walSignature`; `current` usa `minTurns=1`, `days` usa `minTurns=5` | `SidecarMineResponse` `{ report, scope, days, sessionId, sessionTitle, workspace, withSubagents, workspaces, kpis, elapsedMs, cached, generatedAt, error? }` |
| `/api/bundle` | `api` | `{ action?: "defaultDir"\|"save"\|"copy", sessionId?, mode?, compact?, noClimb?, outputDir? }` | `defaultDir`: retorna pasta segura; `save`: grava `md\|zip\|json\|dir` fora de `protectedDirs`; `copy` *(padrão)*: retorna `body` (`utf8` ou `base64` p/ zip) + `headers` (`Content-Type`, `Content-Disposition`, `Cache-Control: no-store`, `X-Bundle-*`) | `SidecarBundleApiResponse` (`ok: true`, `status: 200` ou `ok: false`, `status: 400\|403\|404\|500`, `error`). *Também exporta `handleBundleHttpRequest` (Fetch `GET /api/bundle?sessionId=...&mode=...`).* |

### Abas, Componentes UI & Fluxo de Estado

* **Top bar sticky:** 4 abas (`Live`, `Turns & AUC`, `Mine`, `TTL Curve`), botão global `↻ Refresh` (azul padrão, âmbar `.is-stale` com `· <N>s` / `· New turns` / `· Updates`), toggle `Auto` (30s, throttle sem reset em rajadas, desativado em `Mine`/`TTL Curve`/`hidden`), botão **`Export ▾`** (popover persistente: fecha via `Esc`, clique fora ou toggle), versão e relógio `#statusDot`.
* **Controles ancorados (ocultos em `Mine` e `TTL Curve`):** `#sessionSelect` (apenas raízes, sufixo `· N sub`), `#workspaceBar` (`Workspace: ... · <primaryModel>`), accordion `#subagentBar` (`Subagents (N)` com rollup 4×1 / 2×2 `<560px`, lista clicável cronológica, foco `↳ <shortId> — <taskTitle>` e `← Parent`).
* **Aba `Live`:** Context Bar + zone badge + accordion `Context Breakdown`; Card `Prompt Cache Idle Ref. (5m)` (countdown local 1s, `WARM` / `< 1 MIN` / `IDLE ≥5M`); grid 2×2 (`Active Model`, `Cache Hit (Global / Last)`, `Total Input`, `Turns / Output` com `Thk`/`Rep`); tabela `Active Sessions (≤60m)` (até 5 sessões clicáveis).
* **Aba `Turns & AUC`:** accordion `Session Hygiene` (badges, Identity & Prefix, Step 0, Commands & Writes + botão `Drilldown in Mine →`); tabela `Last 12` | `Events Only` (`T#`, `Time`, `Event`, `Fresh`, `Cache`, `Δ`, `Out`, `Thk %`); `Top 10 Tools (AUC)`; `Top 10 Injections`.
* **Aba `Mine`:** pílulas `Current` (padrão; sincroniza ao vir de `Live`/`Turns & AUC`) | `3d` | `5d` | `7d` | `14d`; dropdown `Workspace` (ou pílula `Session:` em `Current`); toggle `Subagents`; `Run Mine`; KPI strip 4×1; `Top 12 Normalized Commands` + `Inline Scripts Breakdown` (`GROUP BY` + `Per-Turn Detail` até 30 linhas em `Current`) + `Repetitive Chains`; `Session Scoreboard` clicável (volta para `Turns & AUC`); accordions fechados `Prefix & Step 0` e `Hot Co-Edits`.
* **Aba `TTL Curve`:** filtros `Model` / `Workspace`; tabelas `Context < 200k` e `Context >= 200k` (7 buckets, `[low sample]` quando `N < 15`).
* **Popover `Export ▾` (`bundle-ui.js`):** campo `Save to folder` + botão `Default`, checkboxes `Compact (AI chat)` e `Current node only` (visível só em subagente), ações **Save to disk** (`.md`, `.zip`, `.json`, `folder/`) e **Copy to clipboard** (`Copy Markdown`, `Copy JSON`), feedback persistente com caminho completo e botão `Copy Path`.
* **Chaves `localStorage`:** `"ag_ctx_auto_refresh"` (`refresh-controller.js`, padrão `true`) e `"agy-ctx-export-dir"` (`bundle-ui.js`).
* **Segurança de gravação em disco (`bundle-save.ts`):** `resolveDefaultExportDir` verifica em ordem **`Downloads → Home → Temp`** (existência, diretório, `W_OK` e fora de `protectedDirs`). `validateTargetDir` expande `~`, bloqueia qualquer caminho (inclusive via `realpathSync`) dentro de `protectedDirs` (`dataDir`, `conversationsDir`) com status **`403`**, e rejeita pasta inexistente/não-gravável com **`400`**. `saveBundleToDisk` sanitiza `basename` e valida contenção (`isPathInside`) antes de `writeFileSync`.

---

## 8. Empacotamento, Instalação Multi-Ambiente & CI/CD

### `scripts/install-plugin.ts`
1. Lê `version` de `package.json`.
2. Cria `dist/plugin/{assets,sidecars/monitor}` e roda `Bun.build`:
   * `entrypoints: ["src/sidecar/main.ts"]`, `outdir: dist/plugin/sidecars/monitor`, `naming: "main.mjs"`, `target: "node"`, `format: "esm"`, `external: ["sidecar_sdk", "node:sqlite"]`, `minify: false`, `define: { __SIDECAR_VERSION__: JSON.stringify(version) }`.
3. Copia os **9 arquivos** de `SIDECAR_UI_FILES`: `index.html`, `breakdown-ui.js`, `hygiene-ui.js`, `subagents-ui.js`, `mine-render.js`, `mine-ui.js`, `refresh-controller.js`, `bundle-ui.js`, `client.js`, mais `logo.svg` → `assets/logo.svg`.
4. Gera `plugin.json` (`version` sincronizado, `logo: "assets/logo.svg"`) e `sidecar.json` (`command: "node"`, `args: ["main.mjs"]`, `restart_policy: "on-failure"`, `has_web_ui: true`, `entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE"`).
5. Se `--install`: detecta candidatos (`--target`, `macos`, `windows`, `windows-via-wsl` + `wsl-linux`, `linux`). `--all` instala sem prompt em todos os ambientes encontrados; sem `--all` em TTY, pergunta `[1-N, all, q]`; não-TTY escolhe o mais populado (maior `.db`).
6. **Preservação de `config.json`:** nunca edita `config.json`; apenas imprime o bloco JSON opt-in para `"antigravity-context-inspector/monitor": { "enabled": true }`.

### `.github/workflows/release.yml`
* Triggers: `push` em tags `"v*"` e `workflow_dispatch`. Permissions: `contents: write`. Runner: `ubuntu-latest`.
* Ordem exata dos steps: (1) `actions/checkout@v4` → (2) `oven-sh/setup-bun@v2` (`latest`) → (3) `bun install --frozen-lockfile` → (4) `bun run typecheck` → (5) `bun test` → (6) `bun run build:plugin` → (7) verificação `test -f dist/plugin/sidecars/monitor/main.mjs && test -f dist/plugin/sidecars/monitor/bundle-ui.js` → (8) `zip -r release-assets/antigravity-context-inspector-${TAG}.zip .` em `dist/plugin` + `sha256sum > SHA256SUMS.txt` → (9) `softprops/action-gh-release@v2` (`generate_release_notes: true`, publica `*.zip` e `SHA256SUMS.txt`).

### Auditoria de Imports de `dist/plugin/sidecars/monitor/main.mjs` (`6,819` linhas, `265,292` bytes)
* **Imports estáticos ESM:** exclusivamente `sidecar_sdk` (`SidecarApp`), `node:fs`, `node:module`, `node:os`, `node:path`, `node:zlib` (`deflateRawSync`).
* **Import dinâmico via `createRequire(import.meta.url)`:** exclusivamente `"node:sqlite"` (linha 921).
* **Dependências de terceiros / `node_modules`:** **zero**.

---

## 9. Inventário de Testes (`tests/`)

Total: **28 arquivos**, **8,831 linhas** (`wc -l`), **125 testes**, **0 fail**, **1,356 `expect()` calls**. Verificação `grep -rnE 'dist/' tests/`: **zero dependências de `dist/`**.

| Arquivo | Linhas | Testes | O que valida |
| :--- | ---: | ---: | :--- |
| `tests/analyzer.test.ts` | 134 | 2 | `CACHE_BUST_IDLE` (≥5m), compactação, AUC até compactação, Orchestrator vs fixo, cold-start `MODEL_SWITCH` |
| `tests/bundle-save.test.ts` | 247 | 3 | Fallback `Downloads→Home→Temp`, bloqueio `protectedDirs` (`403`) e pasta ausente (`400`), `defaultDir`/`copy`/`save` (`md`,`zip`,`json`,`dir`) |
| `tests/bundle.test.ts` | 329 | 7 | Auto-climb vs `--no-climb`, ciclos, slugs homônimos, ordem de arquivos sem `manifest.json`, `--compact`, modos exclusivos, help contextual |
| `tests/cli-ttl-curve-resilience.test.ts` | 213 | 2 | `scanSessionsResilient` e CLI `ttl-curve` pulando `.db` corrompidos |
| `tests/context-breakdown.test.ts` | 369 | 3 | `ctxInner.f3`/`inner.f2`, fechamento exato, `steps-fallback` pós-compaction, `lastGenBlob` opt-in e `loadLastGenBlob` |
| `tests/file-read-intervals.test.ts` | 370 | 6 | Disjuntos (`Paginated`), sobreposição parcial exata, leitura integral repetida, invalidação em escrita, truncamento finito, reset pós-compaction |
| `tests/inline-scripts.test.ts` | 300 | 7 | 9 subcategorias, prioridade `eval:*`, `git commit` real vs `^{commit}`, folding/140 chars, `inspect` (cap 30), `mine`, parser CLI |
| `tests/mine-v2.test.ts` | 310 | 4 | `DEFAULT_BASELINE_T0`, escopo `Subagentes ignorados`, `--sessions` + Tabela 5, here-string com eval, `mine --help` |
| `tests/mine.test.ts` | 480 | 5 | Normalização `run_command`, artefatos transitórios, bitmask 6-bit, `commandLine`/`targetPath`/`isError`, Tabelas 1–4B |
| `tests/node-sqlite.test.ts` | 257 | 6 | `statDbSignatureNode`, `listAllConversationsNode` sem teto 25, WAL read-only + cleanup `finally`, tolerância a corrupção, paridade com `bun-sqlite` |
| `tests/protobuf.test.ts` | 44 | 2 | Varint 64-bit (`uint64` max), mensagem mista e packed varints |
| `tests/refresh-controller.test.ts` | 476 | 5 | `Auto` default ON + `localStorage`, 30s `force: false` vs manual `force: true`, throttle sem reset, cancelamentos (`ttl`/`mine`/`hidden`), `Refreshing…` |
| `tests/session-hygiene.test.ts` | 233 | 3 | 6 badges (`OK`/`WARN`/`HIGH`), paridade com breakdown, `inspect --mine` |
| `tests/sidecar-breakdown.test.ts` | 325 | 2 | Isolamento de `/api/state`, cache WAL, invalidação, `forceRefresh`, LRU 10 |
| `tests/sidecar-bundle-ui.test.ts` | 314 | 5 | Fetch `Response`, `sidecar_sdk` minimal `Response`, fallback texto/null, `defaultDir` preload/reset/erro, `BundleDocument` raw em `Copy JSON` |
| `tests/sidecar-bundle.test.ts` | 370 | 6 | `handleBundleHttpRequest` (`md`/`zip`/`json`), `compact`/`noClimb`, erros `400`/`404`, adapter `SidecarApp.api`, `SIDECAR_UI_FILES`, `defaultDir`/save |
| `tests/sidecar-cache.test.ts` | 376 | 3 | Cache WAL em polls, TTL em memória, `activeSessions` ≤60m/5, invalidação granular, `getTtlCurve` resiliente |
| `tests/sidecar-hygiene.test.ts` | 286 | 2 | Paridade `buildSessionHygiene`, isolamento de `/api/state`/`ttl-curve`, LRU 10, `domainPath` |
| `tests/sidecar-mine.test.ts` | 442 | 3 | Escopo `days`, escopo `current` (`minTurns=1`, LRU 8), deduplicação `id — id` |
| `tests/sidecar-state.test.ts` | 374 | 9 | URIs/paths, zonas, TTL, seleção de sessão, `workspaceRoot` sem colapsar para home, filtros TTL, `timestampMs`, `formatTurnTime` |
| `tests/sidecar-subagents.test.ts` | 330 | 2 | Paridade CLI `inspect --subagents`, filtragem de raízes, drilldown, LRU 10 |
| `tests/subagent-labels.test.ts` | 256 | 5 | `raw_summary.f17.f8`, `trajectory_metadata_blob.f8`, fallback `invoke_subagent`, rótulo sem duplicação, truncamento preservando sufixo |
| `tests/subagent-tree.test.ts` | 493 | 5 | `modelId`/`primaryModel`/0 turnos, `extractStepWindowStats`, rollup cronológico, `mine --sessions --with-subagents`, WAL CLI |
| `tests/thinking-telemetry.test.ts` | 261 | 5 | `totalReply`/`totalThinking` exatos, 0 turnos, `inspect` MD, rollup árvore, sanitização de targets |
| `tests/ttl-curve.test.ts` | 327 | 6 | Retenção por `prev.totalInputTokens`, filtros de descarte, `modelFilter`, 7 buckets, estratificação `<200k`/`>=200k`, mediana e `lowSample` |
| `tests/turn-timestamps.test.ts` | 297 | 5 | `PLANNER_RESPONSE` nativo, zero carry-over, clock skew → `null`, `end→start`, transição TTL pós-resposta final |
| `tests/watch.test.ts` | 491 | 9 | Defaults, flags/prefixos, validações, cache WAL, zonas/formatters, `max-idle`, CLI `--once` |
| `tests/zip-writer.test.ts` | 127 | 3 | CRC-32 IEEE, round-trip UTF-8/binário/vazio, arquivo vazio |

---

## 10. Mapa de Hotspots, Dívida Técnica & Pontos de Extensão para `v1.5.0+`

### Hotspots Imediatos (Refatorar Antes de Novas Features)
* **Margem crítica (`<= 19` linhas):** `src/sidecar/cache.ts` (497), `src/sidecar/mine-api.ts` (494), `src/sidecar/client.js` (493), `src/sidecar/bundle-ui.js` (487), `src/core/bundle.ts` (483), `src/cli/watch.ts` (481).
* **Próximos da borda:** `src/core/mine.ts` (474), `src/core/bundle-markdown.ts` (467), `src/sidecar/state.ts` (465), `src/sidecar/index.html` (464), `src/sidecar/bundle-api.ts` (464), `src/cli/index.ts` (462).

### Acoplamentos, Duplicações e Inconsistências Reais Encontrados
1. **Inconsistência `hasError` vs `isError` em `toolPareto` (`src/core/analyzer.ts:267,302`):** `toolPareto.errors` checa apenas `s.hasError`, ignorando `status === 4|7` e `run_command` exit `!= 0` (que `mine.ts`, `session-hygiene.ts` e `subagent-tree.ts` já contabilizam via `s.isError`).
2. **Inconsistência `>` vs `>=` em `200_000`:** `analyzer.ts:363` usa `totalInputTokens > 200_000` para `longContextTurns`, enquanto `live-metrics.ts`, `routing.ts` e `ttl-curve.ts` usam `>= 200_000`.
3. **Filtro `Events Only` divergente:** `src/sidecar/client.js:423` filtra `t.event !== "NORMAL"` (omite `genIdx === 0`), enquanto CLI `formatSessionInspectMd` e `bundle-markdown.ts` incluem `|| t.genIdx === 0`.
4. **Constantes e helpers duplicados:**
   * `CACHE_TTL_MS = 300_000` duplicado em `analyzer.ts` e `live-metrics.ts`; `LONG_CONTEXT_THRESHOLD = 200_000` repetido em `analyzer.ts`, `routing.ts`, `context-breakdown.ts`, `ttl-curve.ts`.
   * `toSessionSummary` e `decodeInput` / `decodeMineSessionInput` duplicados entre `src/sidecar/bundle-api.ts` e `src/sidecar/mine-api.ts`.
   * `formatMineHelp()` duplicado em `src/cli/help.ts` e `src/cli/mine-formatter.ts`.
   * `abbreviateModel` / `compactPath` / `cleanDisplayPath` / `cleanSessionLabel` duplicados entre os scripts browser (`client.js`, `breakdown-ui.js`, `hygiene-ui.js`, `subagents-ui.js`, `mine-render.js`) e os módulos TS (`state.ts`, `subagent-labels.ts`).
   * `normalizeReadPath` (`file-read-intervals.ts`) vs `normalizeSlashPath` (`mine-normalize.ts`).
5. **Pequenas lacunas de CLI:**
   * `src/cli/index.ts` → `doctor` não implementa `--format json`; `parseArgs` aceita `=` apenas para `--sessions=`.
   * `src/cli/help.ts` → `formatCommandHelp("watch")` omite `--max-idle` e `--include-subagents`.
   * `src/core/bundle.ts:336` → passa `nowMs: Date.now()` para `minePatterns` em vez de derivar de `params.generatedAt` (impacta determinismo estrito em testes/snapshots).
6. **Divergência SPEC 0004 vs código:** SPEC 0004 registra `DEFAULT_CONTEXT_LIMIT = 512_000`, mas o código real (`src/core/live-metrics.ts:5`) define `1_000_000`.
7. **Sem `CSS` externo separado:** `src/sidecar/index.html` carrega 180 linhas de `<style>` inline; extrair para `styles.css` (inlined por `main.ts` como os `.js`) abriria folga imediata no teto de 500 linhas.

### Pontos Naturais de Extensão (`v1.5.0+`)
* **Novo comando / rota on-demand:** seguir o padrão de `breakdown.ts` / `hygiene.ts` / `subagents.ts` / `mine-api.ts` / `bundle-api.ts` (motor puro em `src/core/` → serviço LRU em `src/sidecar/` com injeção `deps` para testes → registro em `main.ts` → asset `*-ui.js` registrado em `SIDECAR_UI_FILES` em `scripts/install-plugin.ts`).
* **Extração sugerida em `src/sidecar/`:** criar `src/sidecar/session-decode.ts` (unificando `toSessionSummary` + `decodeSessionWithBreakdown` + `MineSessionInput`) e `src/sidecar/ui-utils.js` (`abbreviateModel`, `compactPath`, `cleanSessionLabel`) para liberar dezenas de linhas em `cache.ts`, `mine-api.ts`, `bundle-api.ts`, `client.js` e `mine-render.js`.
* **Extração sugerida em `src/core/`:** extrair tipos de `bundle.ts` → `bundle-types.ts` (mesmo padrão de `mine-types.ts`) e constantes compartilhadas (`CACHE_TTL_MS`, `LONG_CONTEXT_THRESHOLD`) → único ponto em `live-metrics.ts`.
* **Exportação na aba `Mine` / `TTL Curve`:** `bundle-api.ts` já suporta qualquer `sessionId` e `BundleDocument` (`schemaVersion: 1`) está pronto para consumo direto por ferramentas externas/LLMs.
* **Desacoplamento de `watch.ts`:** mover formatters de terminal (`formatWatch*`) para `src/cli/watch-formatter.ts` para trazer `watch.ts` bem abaixo de 400 linhas.
