# 0016 — Timestamps Nativos de Turno (`PLANNER_RESPONSE`), Proibição de *Carry-Over* de `Gap` e Restauração da `TTL Curve`

Especificação SDD para recuperar o timestamp real de cada turno (incluindo respostas finais sem `tool_calls`), eliminar o *carry-over* silencioso no cálculo de `gapFromPrevMs` e alinhar CLI (`inspect`), Sidecar (`Live`, `Turns & AUC`) e `TTL Curve` em uma única linha do tempo compartilhada.

---

## 1. Diagnóstico Empírico (Fase 1)

Em sondagem *read-only* sobre uma sessão longa real (76 turnos, 287 steps) e validação em lote sobre **608/608 bancos `.db` legíveis (43.398 turnos `gen_metadata`, 42.722 pares consecutivos)**:

1. **Causa raiz do timestamp deslocado e do `Time: —`:**
   * `analyzeSession` em `src/core/analyzer.ts` extraía timestamps exclusivamente de `toolSteps` (`step_type === 132`, passos filhos `GENERIC`).
   * Turnos **com** `tool_calls` recebiam o horário do primeiro tool step (deslocado em vários segundos em relação ao início do `PLANNER_RESPONSE`, ex.: +7s no T0, +9s no T24, +14s no T57, +12s no T68).
   * Turnos **sem** `tool_calls` ficavam com `timestampMs = null` (`Time: —`), mesmo possuindo timestamp nativo no banco.
2. **Fonte primária definitiva (100% SQLite, zero I/O extra em `brain/`):**
   * Todos os steps `PLANNER_RESPONSE` (`step_type === 15`) já armazenam **no próprio `steps.step_payload` (`meta = f5`)**:
     * `meta.f1`: `createdAtMs` (início do turno, precisão em milissegundos; coincide ao segundo com `transcript.jsonl.created_at`);
     * `meta.f8`: `completedAtMs` (fim da resposta do planejador, precisão em milissegundos).
   * Cobertura empírica nos 608 `.db`:
     * `step_type === 15` com `meta.f1`: **43.367 / 43.367 (100,00%)**;
     * `step_type === 15` com `meta.f8`: **43.365 / 43.367 (99,995%)**;
     * Turnos `gen_metadata` com step `PLANNER_RESPONSE` associado: **43.356 / 43.398 (99,90%)**, com **100,00%** possuindo tanto `meta.f1` quanto `meta.f8`;
     * Os **42** turnos restantes têm `stepIndices = []` (sem step associado no banco nem em ferramentas).
   * Como `meta.f1` e `meta.f8` estão 100% presentes no `.db` (com precisão de ms), **não** há necessidade de leitura de `transcript.jsonl` no caminho de execução — mantendo `src/core/` 100% puro e sem acesso ao sistema de arquivos `brain/`.
3. **Causa raiz do *carry-over* de `Gap` e falsos `CACHE_BUST_IDLE`:**
   * Em `src/core/analyzer.ts`, `prevLastTs` só era atualizado quando `currRange.max !== null`. Quando `T_{n-1}` não tinha `tool_calls`, `prevLastTs` permanecia com o timestamp de `T_{n-2}` (ou anterior), produzindo gaps inflados e falsas classificações `CACHE_BUST_IDLE` (antes `CACHE_BUST_TTL`, ex.: `T68` herdando `T66` → `311s`, quando o intervalo real após `T67` era `285.6s` `end→start` / `298.9s` `start→start`, ambos `< 300s`).
4. **Causa da perda de transições na `TTL Curve`:**
   * `analyzeTtlCurve` descarta pares com `gapFromPrevMs === null` (`invalidGap`). Antes da correção, todos os turnos sem `tool_calls` (ex.: respostas intermediárias/finais) tinham `timestampMs = null`, gerando centenas de descartes `gap_inválido` (229 apenas no modelo principal amostrado), e os turnos após pausa tinham o horário deslocado pelo primeiro tool call.

---

## 2. Semântica de Timestamps e `Gap` (`src/core/turn-timestamps.ts`)

### 2.1 Resolução por Turno (`resolveTurnTimestampSpan`)

1. **Prioridade 1 — `PLANNER_RESPONSE` nativo (`step_type === 15`):**
   * Localiza o primeiro step `step_type === 15` referenciado em `genTurn.stepIndices` presente em `plannerTimestamps`.
   * `startMs = createdAtMs` (exibido na coluna `Time` de `inspect`, `Turns & AUC` e demais superfícies);
   * `endMs = completedAtMs ?? createdAtMs`.
2. **Prioridade 2 — Fallback de compatibilidade (`toolSteps`):**
   * Usado **apenas** quando o turno não possui registro `PLANNER_RESPONSE` em `plannerTimestamps` (ex.: fixtures sintéticas ou registros legados sem `step_type === 15`).
   * `startMs = min(createdAtMs) ?? max(completedAtMs)`, `endMs = max(completedAtMs ?? createdAtMs)`.
3. **Ausência de timestamp verificável:**
   * Retorna `{ startMs: null, endMs: null, source: "none" }`. Nunca inventa horário a partir de `USER_INPUT`.

### 2.2 Semântica Adotada para `gapFromPrevMs`: `end(T_{n-1}) → start(T_n)`

* A sondagem empírica confirmou `meta.f8` (`completedAtMs`) em **42.722 / 42.722** pares consecutivos com `PLANNER_RESPONSE` (`missingEndCount = 0`), e monotonicidade estrita `curr.createdAtMs >= prev.completedAtMs` em **99,993%** dos pares (apenas 3 anomalias em 42.722).
* Em contraste, `tool.completedAtMs` (`tLast`) gera deltas negativos frequentes devido a ferramentas paralelas/background que encerram depois do início do próximo turno, e `start → start` mistura tempo de geração do modelo com ociosidade real do cache (ex.: uma resposta de 185s seguida imediatamente em 0,045s seria alocada erroneamente em `2-5m` em vez de `0-2m`).
* Portanto:
  * **Coluna `Time` exibida:** `curr.startMs` (`PLANNER_RESPONSE.meta.f1`), preservando o horário exato de início do turno;
  * **Cálculo de `gapFromPrevMs`:** `curr.startMs - (prev.endMs ?? prev.startMs)`.

### 2.3 Proibição Estrita de *Carry-Over* (`computeStrictTurnGapMs`)

* O `Gap` do turno `T_n` é calculado **exclusivamente** em relação ao turno imediatamente anterior `T_{n-1}` (`prevSpan` é sempre sobrescrito pelo span atual, mesmo quando `null`).
* Se `!prev`, `prevAnchor === null`, `curr.startMs === null`, ou `curr.startMs < prevAnchor` (clock skew / sobreposição): retorna **`null`** (`Gap: -`).
* Nunca recua para `T_{n-2}` e nunca classifica como `CACHE_BUST_IDLE` quando `gapFromPrevMs === null`.

### 2.4 Rótulo Observacional (`CACHE_BUST_IDLE`) e Transparência UI/CLI

Como o protocolo não informa a causa de um *cache miss* (mutação de prefixo, *eviction*/troca de réplica ou decaimento probabilístico por ociosidade), o corte de `300s` (`5 min`) é mantido apenas como **referência empírica**:

* **Core (`src/core/analyzer.ts`, `src/core/mine-attribution.ts`):** evento de bust com `gapFromPrevMs >= 300_000` renomeado de `CACHE_BUST_TTL` para **`CACHE_BUST_IDLE`**. Os campos numéricos `ttlCacheBustCount` / `totalTtlCacheBusts` são preservados para compatibilidade de schema JSON.
* **CLI (`src/cli/formatters.ts`):** resumo alterado para `Cache Busts (idle ≥ 5m)` (e `Cache Busts Totais (idle ≥ 5m)` no relatório agregado, coluna `Busts (≥5m idle)`), com nota discreta de 1 linha abaixo da tabela `Eventos Relevantes` sempre que houver `CACHE_BUST` ou `CACHE_BUST_IDLE`.
* **Sidecar UI (`src/sidecar/index.html`, `src/sidecar/client.js`):**
  * Aba `Live` — Card do Timer: título `Prompt Cache Idle Ref. (5m)` (tooltip de decaimento probabilístico); badge âmbar **`IDLE ≥5M`** ao zerar (e `≥5m` âmbar na tabela `Active Sessions`); subtextos transparentes remetendo à `TTL Curve`.
  * Aba `Live` — Card `Cache Hit (Global / Last)`: `X busts (Y ≥5m idle)` com tooltip explicativo.
  * Aba `Turns & AUC`: badges `CACHE_BUST` e `CACHE_BUST_IDLE` com `.tip` (sublinhado pontilhado + `cursor: help`) e tooltips explicando ausência de causa no protocolo e caráter empírico do corte de `5m`.
  * Aba `TTL Curve`: legenda discreta reforçando sobrevivência empírica por faixa de ociosidade (decaimento probabilístico, não TTL fixo).

---

## 3. Invariantes Obrigatórias

* **Zero dependências de runtime:** `src/core/turn-timestamps.ts` importa apenas `./protobuf.ts` e `./steps.ts` (tipos). Nenhum import `node:*`, zero rede, zero leitura de `brain/`.
* **Acesso 100% *read-only* via snapshot WAL isolado** (inalterado).
* **Teto modular (`≤ 500` linhas por arquivo)**, incluindo `src/sidecar/cache.ts`.
* **Núcleo único (`src/core/`):** todos os 6 pontos de chamada de `analyzeSession` (CLI `inspect`/`report`/`ttl-curve`, `mine-runner`, `watch`, Sidecar `cache`, `breakdown`, `subagents`) extraem `plannerTimestamps` via `extractPlannerStepTimestamps(raw.stepRows)` e passam para `analyzeSession`.
* **Limiar de `CACHE_BUST_IDLE` (`300s`):** mantido como referência empírica (não determinística) sobre a `TTL Curve` regenerada.
* **Versão de desenvolvimento:** ciclo `1.4.4-dev` em `package.json`.

---

## 4. Plano de Testes (`tests/turn-timestamps.test.ts`)

1. Extração de timestamp nativo para `PLANNER_RESPONSE` (`step_type === 15`) sem `tool_calls` e precisão de `PLANNER_RESPONSE.meta.f1` sobre o tool step filho (`step_type === 132`).
2. Proibição estrita de *carry-over*: sequência `T66 (01:34:28)`, `T67 (null)`, `T68 (01:39:39)` → `T68.gapFromPrevMs === null`, nunca `311_000` e nunca `CACHE_BUST_IDLE`.
3. Deltas negativos por clock skew retornam `gapFromPrevMs === null` (nunca `0`).
4. Semântica `end→start`: turno longo de 185s seguido imediatamente em 0,045s resulta em `gapFromPrevMs === 45` (`0-2m`), não `185_045` (`2-5m`).
5. Contabilização na `TTL Curve` de transição cruzando resposta final sem `tool_calls` seguida de `USER_INPUT` após pausa > 10 min (`780s` / `13m00s` → bucket `12-20m`, `HIT 99.0%`).
