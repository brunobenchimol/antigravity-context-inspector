# 0003 — Curva Empírica de Sobrevivência do Prompt Cache (`ttl-curve`)

Especificação para o subcomando forense `ttl-curve`, projetado para medir empiricamente a curva de retenção do Prompt Cache em função do tempo de inatividade entre turnos consecutivos, a partir das sessões locais gravadas pelo Antigravity App 2.x.

---

## 1. Objetivo e Escopo

* Medir, sem chamadas de rede e em modo estritamente *read-only*, a probabilidade de sobrevivência e a fração retida do prefixo em cache conforme o intervalo de ociosidade (`gapSec`) entre turnos consecutivos `(t-1 -> t)` dentro de uma mesma sessão.
* Separar o efeito de decaimento temporal puro (TTL de cache) do efeito combinado de tempo + pressão de *eviction* sob contexto longo (`>= 200k` tokens).
* Preservar todas as invariantes do repositório: núcleo puro em `src/core/ttl-curve.ts` (zero dependências de I/O ou runtime), CLI consumindo o driver `src/storage/bun-sqlite.ts` com snapshot WAL e arquivos ≤ 500 linhas.

---

## 2. Semântica do Gap de Ociosidade (`gapFromPrevMs` -> `gapSec`)

Conforme implementado em `src/core/analyzer.ts` (`analyzeSession` e `findTurnTimestampRange`):

* Para cada turno `gen_metadata[i]`, o analisador coleta os `ToolStepRecord`s referenciados em `curr.stepIndices` e calcula:
  * `currRange.min`: menor `createdAtMs` entre os steps do turno atual;
  * `currRange.max`: maior `completedAtMs ?? createdAtMs` entre os steps do turno atual.
* `gapFromPrevMs` é calculado como `Math.max(0, currRange.min - prevLastTs)`, onde `prevLastTs` guarda o `currRange.max` mais recente dos turnos anteriores (ou `null` caso não haja timestamp anterior ou no turno atual).
* Portanto, `gapFromPrevMs` mede o intervalo de ociosidade (em milissegundos) entre o término do último step com timestamp antes do turno atual e o início do primeiro step do turno atual.
* O módulo `src/core/ttl-curve.ts` preserva integralmente essa definição de `src/core/analyzer.ts`, derivando `gapSec = curr.gapFromPrevMs === null ? null : curr.gapFromPrevMs / 1000` e aceitando apenas transições onde `gapSec !== null && Number.isFinite(gapSec) && gapSec >= 0`.

---

## 3. Critério de Transições Limpas

Para cada sessão em `SessionAnalysis[]` e cada par consecutivo `(prev = turns[t - 1], curr = turns[t])` com `t > 0`, a transição só é incluída se satisfizer todas as condições:

1. **Mesmo modelo:** `prev.modelLabel === curr.modelLabel` e `curr.event !== "MODEL_SWITCH"`.
2. **Filtro de modelo (opcional):** quando `modelFilter` (não vazio após `.trim()`) for informado, `curr.modelLabel.toLowerCase().includes(modelFilter.trim().toLowerCase())`.
3. **Prefixo elegível:** `prev.totalInputTokens >= minPrevTokens` (padrão `minPrevTokens = 10_000`, e `prev.totalInputTokens > 0`).
4. **Sem compactação ou truncamento:** `curr.event !== "COMPACTION"` e `curr.totalInputTokens >= prev.totalInputTokens * 0.75`.
5. **Gap válido:** `gapSec !== null && Number.isFinite(gapSec) && gapSec >= 0`.

---

## 4. Métrica de Retenção, Buckets e Estratificação

### 4.1 Retenção do Prefixo Anterior

$$\text{retention} = \min\left(1,\; \frac{\max(0,\; \text{curr.cacheReadTokens})}{\text{prev.totalInputTokens}}\right)$$

* Utiliza-se `prev.totalInputTokens` como denominador (não `curr.totalInputTokens`), pois novos tokens adicionados no turno `t` naturalmente não existiam no prefixo cacheado de `t - 1`.
* Classificação da transição:
  * `HIT`: `retention >= 0.70`
  * `PARTIAL`: `0.10 <= retention < 0.70`
  * `MISS`: `retention < 0.10`

### 4.2 Buckets de Pausa (`gapSec`)

| Bucket | Intervalo (s) | Regra |
| :--- | :--- | :--- |
| `0-2m` | `< 120s` | `gapSec < 120` |
| `2-5m` | `120–299s` | `120 <= gapSec < 300` |
| `5-8m` | `300–479s` | `300 <= gapSec < 480` |
| `8-12m` | `480–719s` | `480 <= gapSec < 720` |
| `12-20m` | `720–1199s` | `720 <= gapSec < 1200` |
| `20-60m` | `1200–3599s` | `1200 <= gapSec < 3600` |
| `>60m` | `>= 3600s` | `gapSec >= 3600` |

### 4.3 Estratificação por Tamanho do Contexto Anterior

* **Camada 1 (`under200k` / `Contexto < 200k`):** `prev.totalInputTokens < 200_000` (decaimento temporal puro).
* **Camada 2 (`atOrAbove200k` / `Contexto >= 200k`):** `prev.totalInputTokens >= 200_000` (tempo + pressão de *eviction*).

### 4.4 Estatísticas por Bucket

Cada bucket reporta:

* `transitions` (`N`): quantidade de transições limpas no bucket.
* `uniqueSessions`: sessões distintas (`conversationId`) com ao menos uma transição no bucket.
* `hits`, `partials`, `misses`: contagens por classe de retenção.
* `hitRate`: `N > 0 ? hits / N : 0`.
* `medianRetention`: mediana dos valores de `retention` no bucket (`0` se `N === 0`).
* `lowSample`: `N < lowSampleThreshold` (padrão `lowSampleThreshold = 15`).

---

## 5. Superfície de CLI e Testes

* Subcomando: `bun run dev ttl-curve [--model <texto>] [--workspace <texto>] [--limit <n>] [--format md|json]`
* Sem `--limit`, todas as sessões disponíveis (após filtros `--workspace` e `--include-subagents`) são analisadas via `loadSessionSummaries` + `loadConversationRaw` (`src/storage/bun-sqlite.ts`).
* Saída Markdown (`formatTtlCurveMd`): cabeçalho com filtros e totais + duas tabelas separadas (`Contexto < 200k` e `Contexto >= 200k`), marcando `[low sample]` quando `N < 15`.
* Testes determinísticos em `tests/ttl-curve.test.ts` cobrindo: filtros (`MODEL_SWITCH`, `COMPACTION`, truncamento `< 0.75`, prefixo `< 10k`, `gapFromPrevMs` inválido, `--model` case-insensitive), cálculo de retenção por `prev.totalInputTokens`, fronteiras exatas dos 7 buckets, estratificação `< 200k` vs `>= 200k`, mediana par/ímpar e flag `lowSample`.
