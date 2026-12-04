# 0004 — Radar Multi-Sessão ao Vivo no CLI (`watch`)

Especificação para o subcomando `watch` do CLI (`bun run dev watch`), projetado para monitorar múltiplas sessões do Antigravity App em paralelo no terminal com baixo custo de I/O em ambientes WSL2.

---

## 1. Objetivo e Escopo

* Exibir um painel ao vivo em terminal (sem dependências de TUI) para acompanhar múltiplas sessões em paralelo, reutilizando integralmente as regras de negócio de `src/core/`.
* Minimizar I/O no filesystem (especialmente `/mnt/c` no WSL2), evitando copiar snapshots WAL para `/tmp` ou abrir SQLite quando os arquivos não mudaram desde o último ciclo de polling.
* Preservar as invariantes do repositório: núcleo puro em `src/core/`, driver `src/storage/bun-sqlite.ts` estritamente *read-only* sobre cópia temporária, compatibilidade integral com `src/sidecar/state.ts` e bundle do plugin (`bun run build:plugin`), e arquivos-fonte ≤ 500 linhas.

---

## 2. Reaproveitamento de Núcleo (`src/core/live-metrics.ts`)

Para cumprir a Invariante 4 (zero duplicação entre CLI e Sidecar):

* Extrair constantes e funções puras de métricas ao vivo para `src/core/live-metrics.ts`:
  * `CACHE_TTL_MS = 300_000` (5 minutos).
  * `DEFAULT_CONTEXT_LIMIT = 512_000`.
  * `ContextZone = "SAUDAVEL" | "APROXIMANDO_200K" | "LONG_CONTEXT" | "EVICTION_RISK"`.
  * `classifyContextZone(tokens: number): ContextZone`:
    * `< 160_000`: `"SAUDAVEL"` (`HEALTHY`)
    * `160_000–199_999`: `"APROXIMANDO_200K"` (`NEAR 200K`)
    * `200_000–299_999`: `"LONG_CONTEXT"` (`LONG-CTX >=200k`)
    * `>= 300_000`: `"EVICTION_RISK"` (`EVICTION >=300k`)
  * `formatContextZoneLabel(zone: ContextZone): string`.
  * `computeTtlRemainingMs(lastActivityMs: number, nowMs?: number): number`.
  * `computeIdleMs(lastActivityMs: number, nowMs?: number): number`.
  * `computeContextUsageRatio(currentTokens: number, contextLimit?: number): number`.
  * `computeLiveSessionSnapshot(...)`: calcula os indicadores derivados da sessão em um instante `nowMs` (Context tokens, limit, ratio, zone, TTL restante, Idle, Cache Global/Last, modelo ativo, turns) sem tocar em disco.
* `src/sidecar/state.ts` passa a reexportar `CACHE_TTL_MS`, `DEFAULT_CONTEXT_LIMIT`, `type ContextZone`, `classifyContextZone`, `computeTtlRemainingMs` e helpers compatíveis de `../core/live-metrics.ts`, mantendo 100% de compatibilidade com `src/sidecar/main.ts`, `tests/sidecar-state.test.ts` e `bun run build:plugin`.

---

## 3. Interface de CLI e Flags (`bun run dev watch`)

### Flags suportadas

* `--interval <segundos>`: intervalo de polling no disco em segundos.
  * Padrão: `10`.
  * Validação: deve ser um número finito `>= 2`. Valores inválidos (`NaN`, `Infinity`, não numéricos ou `< 2`) falham imediatamente com mensagem de erro amigável e exit code `1`.
* `--limit <n>`: quantidade máxima de sessões mais recentes monitoradas.
  * Padrão: `5`. Deve ser inteiro finito `>= 1` (erro amigável se inválido).
* `--max-idle <minutos>`: oculta sessões cuja ociosidade (`idleMs`) exceda `maxIdleMin * 60_000`.
  * Padrão: `60`. `0` desativa o filtro. Valores negativos ou não finitos (`< 0`, `NaN`, `Infinity`) falham com erro amigável e exit code `1`.
  * Ignorado quando `--sessions` é informado explicitamente.
  * Se nenhuma sessão passar no filtro, exibe linha informando o `max-idle` ativo e a dica `--max-idle 0`.
* `--workspace <texto>`: filtro opcional case-insensitive por substring em `workspaceUris`.
* `--sessions <id1,id2,...>`: lista opcional separada por vírgula para fixar sessões específicas (aceita prefixo de `conversationId`).
  * Quando informado, resolve os IDs/prefixos contra `conversation_summaries.db` (incluindo subagentes se o ID for explicitamente fixado) e faz fallback para `<id>.db` direto em `conversationsDir` caso ainda não esteja indexado no resumo.
  * Se `--limit` também for informado explicitamente, aplica o teto `--limit` sobre a lista fixada; caso contrário exibe todas as sessões fixadas resolvidas.
* `--once`: renderiza um único frame sem limpar a tela (`\x1b[2J\x1b[H`) e encerra com código `0`.
* `--data-dir <caminho>` e `--include-subagents`: compatíveis com os demais subcomandos do CLI.

---

## 4. Otimização de I/O para WSL2 (Cache por Assinatura `statSync`)

* Definir assinatura leve de arquivo SQLite WAL (`statDbSignature(dbPath)` em `src/storage/bun-sqlite.ts`):
  * Lê apenas `statSync` de `<dbPath>` (`mtimeMs` + `size`) e de `<dbPath>-wal` (`mtimeMs` + `size`, ou ausente), compondo `signature` e `fileMtimeMs = Math.max(dbMtimeMs, walMtimeMs)`.
* **Cache de `conversation_summaries.db`:**
  * Comparar a assinatura atual de `conversation_summaries.db` (+ `-wal`) com a última assinatura em cache.
  * Só copiar snapshot e chamar `loadSessionSummaries()` na primeira leitura ou quando a assinatura mudar.
* **Cache por `conversationId`:**
  * Manter `Map<conversationId, CachedSessionEntry>` em memória guardando: `signature`, `fileMtimeMs`, `analysis: SessionAnalysis | null`, `contextLimit`, `latestStepTs` e `lastActivityMs`.
  * A cada ciclo, verificar apenas `statDbSignature(<conversationsDir>/<id>.db)` das sessões selecionadas.
  * Se a assinatura coincidir com a entrada em cache, **não** copiar snapshot WAL para `/tmp`, **não** abrir SQLite e **não** executar `analyzeSession()`. Reaproveitar a análise em cache e recalcular em memória apenas os campos dependentes de relógio (`ttlRemainingMs` e `idleMs`).
  * Se a assinatura mudar (ou na primeira leitura), copiar snapshot WAL, reparsear e atualizar o cache em memória.

---

## 5. Renderização no Terminal e Ciclo de Vida

* **Limpeza de tela:** emitir `\x1b[2J\x1b[H` antes de imprimir o frame **apenas** quando `process.stdout.isTTY` for verdadeiro e `--once` não estiver ativo.
* **Cabeçalho compacto:**
  * Hora local atual (`HH:MM:SS`), `interval: Xs`, filtros ativos (`limit`, `max-idle: Xm` ou `off`, `workspace`, `sessions`) e dica `Ctrl+C to exit`.
* **Tabela alinhada em inglês (uma linha por sessão):**
  * Colunas: `ID | Title | Model | Context (% + Zone) | TTL | Cache (Global/Last) | Turns | Idle`
  * Largura máxima da coluna `Model`: `26` caracteres (comportando integralmente `Gemini 4 Hydrogen (Medium)`).
  * Exemplos de valores:
    * `TTL`: `04:12` ou `EXPIRED` quando `ttlRemainingMs === 0`.
    * `Context (% + Zone)`: `23.5% (120.4k) HEALTHY`, `35.2% (180.0k) NEAR 200K`, `43.0% (220.0k) LONG-CTX >=200k`, `62.5% (320.0k) EVICTION >=300k`.
    * `Cache (Global/Last)`: `89.2% / 95.1%`.
    * `Idle`: `42s`, `4m12s`, `2h15m`, `3d04h`.
* **Encerramento limpo:**
  * Registrar handlers para `SIGINT` e `SIGTERM` durante o modo contínuo para limpar o timer de polling e encerrar com exit code `0` sem stack trace.

---

## 6. Testes Determinísticos (`tests/watch.test.ts`)

* Parsing e validação de flags (`--interval` padrão `10`, rejeição para `< 2` / `NaN` / não numérico, `--limit` padrão `5`, `--workspace`, `--sessions` com prefixo, `--once`).
* Invalidação de cache por assinatura `.db` e `-wal`: confirmar que ticks consecutivos sem alteração não invocam `loadConversationRaw` nem `loadSessionSummaries`, e que alterações em `.db` ou `-wal` invalidam o cache e disparam novo parse.
* Recálculo em memória de `TTL` e `Idle` conforme `nowMs` avança sem re-parsear o banco, além da formatação correta das linhas e zonas (`HEALTHY`, `NEAR 200K`, `LONG-CTX >=200k`, `EVICTION >=300k`).
