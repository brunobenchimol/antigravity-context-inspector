# 0014 — Deduplicação de `read_file` por Intervalos de Linhas (`File Reads (Paginated)`)

Especificação SDD para substituir a heurística booleana por `path` na classificação de leituras de arquivo (`read_file` / `view_file`) por um motor puro de rastreamento de intervalos fechados `[start, end]`, eliminando falsos positivos de `DUPLICATE_READ_BLOAT` em leituras paginadas disjuntas e mantendo 100% da soma calibrada da janela ativa.

---

## 1. Motivação e Achado Empírico

Na arquitetura anterior, `src/core/context-attribution.ts` marcava toda leitura subsequente de um mesmo `path` normalizado como `File Reads (Duplicate)`, mesmo quando o modelo paginava deliberadamente fatias disjuntas (`StartLine`/`EndLine`).

Em sondagem *read-only* sobre uma sessão real com subagente de leitura exaustiva de documentos extensos:

* **Schema confirmado** tanto em `steps` (`step_payload` → `meta.f4.f3`) quanto em `gen_metadata` (`snapshot.messages`, `role = 2` → `toolCalls[].argsJson`):
  * Leituras integrais usam `{"Path": "..."}`;
  * Leituras paginadas usam `{"Path": "...", "StartLine": N, "EndLine": M}` (com `ByteOffset` opcional);
  * Não há chaves `start_line`, `end_line`, `offset` ou `limit`.
* **Formato do retorno** (`exec.f2.f1` em `steps` e `f3` em `role = 4` do snapshot):
  * Fatia completa: `Showing lines X-Y of Z\n...`;
  * Fatia truncada no limite de ~46 KB (`46080` bytes): `Partial read (lines X-Y of Z). Showing bytes 0-46080 of ...\n...`.
* **Impacto observado no falso positivo:** 2 arquivos lidos em 26 fatias (24 paginadas após a 1ª leitura de cada arquivo) tinham apenas 10 linhas sobrepostas reais em 3 fatias parciais — mas eram classificados como 24 leituras duplicadas (65,7% do contexto em `DUPLICATE_READ_BLOAT = HIGH`).

---

## 2. Invariantes Obrigatórias

* **Spec-First:** especificação aprovada/registrada antes da implementação.
* **Zero dependências externas de runtime:** `src/core/file-read-intervals.ts` é puro (zero I/O, zero rede, zero libs); `dist/plugin/sidecars/monitor/main.mjs` importa exclusivamente `node:*` e `sidecar_sdk`.
* **Leitura 100% *read-only* via snapshot WAL isolado:** nenhuma alteração no mecanismo de snapshot em `os.tmpdir()` / `ANTIGRAVITY_EXECUTABLE_DATA_DIR`.
* **Ferramenta 100% genérica:** sem caminhos absolutos de máquina local ou nomes de casos privados em código, SPEC ou testes.
* **Teto modular (`≤ 500` linhas por arquivo):** lógica de intervalos isolada em `src/core/file-read-intervals.ts` e testes em `tests/file-read-intervals.test.ts`.
* **Núcleo único (`src/core/`):** `inspect`, `inspect --mine`, `mine` e Sidecar UI consomem exatamente a mesma classificação via `context-attribution.ts` → `context-breakdown.ts` → `mine-attribution.ts`.
* **Versão de desenvolvimento:** ciclo `1.4.1-dev` em `package.json`.

---

## 3. Modelo de Intervalos (`src/core/file-read-intervals.ts`)

### 3.1 Normalização de Caminhos

Reutiliza `normalizeReadPath(rawPath)` (normaliza `file:///`, barras `\` → `/`, colapsa barras repetidas e converte drive letter Windows `C:/` → `c:/`).

### 3.2 Extração e Fechamento Finito (Sem `Infinity` / Sem `NaN`)

Para cada chamada `read_file` / `view_file`:

1. Extrai `{ path, startLine, endLine }` de `argsJson` (`StartLine` e `EndLine` inteiros positivos finitos).
2. Extrai `{ headerStart, headerEnd, returnedLineCount, isTruncated }` do texto de retorno:
   * Se a 1ª linha corresponder a `Partial read (lines X-Y of Z)`: `headerStart = X`, `headerEnd = Y`, `isTruncated = true`.
   * Se a 1ª linha corresponder a `Showing lines X-Y of Z`: `headerStart = X`, `headerEnd = Y`, `isTruncated = false`.
   * `returnedLineCount` conta as linhas de conteúdo retornadas após o cabeçalho (descartando eventual `\n` terminal único).
3. Resolve o intervalo fechado finito `[start, end]`:
   * Se `start` (`startLine ?? headerStart`) e `requestedEnd` (`endLine ?? headerEnd`) existirem com `requestedEnd >= start`:
     * Se `isTruncated` e `returnedLineCount > 0`: `effectiveEnd = Math.min(requestedEnd, start + returnedLineCount - 1)`;
     * Senão, se não houver cabeçalho `Showing lines` e `returnedLineCount > 0` for estritamente menor que `requestedEnd - start + 1`: `effectiveEnd = start + returnedLineCount - 1`;
     * Senão: `effectiveEnd = requestedEnd`.
   * Senão, se `start` ou `returnedLineCount > 0` existir:
     * `effectiveStart = start ?? 1`;
     * `effectiveEnd = effectiveStart + returnedLineCount - 1` (se `returnedLineCount > 0`).
   * Senão (nem faixa nem contagem de linhas recuperáveis):
     * Classifica como `{ kind: "full" }` (comparado apenas por flag `hasFullRead`, sem divisão por `Infinity` e sem `NaN`).

### 3.3 Invalidação por Mutação e Escopo Pós-Compactação

* **Mutação:** qualquer chamada de escrita/edição (`write_file`, `edit_file`, `write_to_file`, `replace_file_content`, `multi_replace_file_content`) no mesmo `path` normalizado remove o registro daquele `path` no tracker. A próxima leitura volta a ser tratada como 1ª leitura (`Unique`), preservando os tokens normalmente na janela.
* **Pós-compactação (`/compact`):** o tracker opera apenas sobre os blocos ativos da janela atual:
  * No modo `snapshot`: itera exclusivamente `snapshot.messages` (já pós-compactação);
  * No modo `steps-fallback`: itera exclusivamente `activeSteps` após o último turno `COMPACTION`.

### 3.4 União de Intervalos e Partição Exata de Tokens

Para um `path` já presente no tracker (sem mutação intermediária), calcula-se a união dos intervalos cobertos `[s, e]` (mesclando sobreposições e adjacências `s <= prev.end + 1`). A partição de `tokens` preserva exatamente `uniqueTokens + paginatedTokens + duplicateTokens === tokens`:

| Caso | Classificação | Alocação de Tokens | `Top Duplicate` / `DUPLICATE_READ_BLOAT` |
| :--- | :--- | :--- | :---: |
| 1ª leitura do `path` (ou 1ª pós-mutação) | `unique` | 100% em `File Reads (Unique)` | Não |
| Leitura subsequente disjunta (`overlapLines === 0`) | `paginated` | 100% em `File Reads (Paginated)` | Não |
| Sobreposição parcial (`0 < overlapLines < totalLines`) | `partial` | `dup = Math.round(tokens * (overlapLines / totalLines))` em `File Reads (Duplicate)`; `tokens - dup` em `File Reads (Paginated)` | Sim (apenas `dup`) |
| Sobreposição integral (`overlapLines === totalLines`) ou `full` repetido sem edição | `duplicate` | 100% em `File Reads (Duplicate)` | Sim |

Após classificar cada leitura, o intervalo é mesclado na lista coberta do `path` (ou marca `hasFullRead = true` para leituras `{ kind: "full" }`).

---

## 4. Integração e Paridade (CLI & Sidecar UI)

1. **`src/core/context-attribution.ts` e `src/core/context-breakdown.ts`:**
   * Nova categoria `File Reads (Paginated)` em `DynamicCategoryName`, ordenada *Largest First* junto às demais categorias dinâmicas (exibida quando `tokens > 0` ou `rawTokens > 0`).
   * `File Reads (Unique) + File Reads (Paginated) + File Reads (Duplicate) + demais == total calibrado` preservado via `apportionIntegers`.
   * `topDuplicateFiles` contabiliza apenas leituras com `hasDuplicate === true` e soma exclusivamente a fração `rawDuplicateTokens`.
2. **`src/core/mine-attribution.ts`, `src/core/mine-types.ts`, `src/core/mine.ts`:**
   * `ReadBreakdownSummary` e `SessionScoreRow` expõem `paginatedReadsCount`, `paginatedReadsTokens` e `paginatedShareOfContext`.
   * `DUPLICATE_READ_BLOAT` em `src/core/session-hygiene.ts` continua lendo `activeWindow.duplicateReadsTokens` / `duplicateSharePct`, agora refletindo exclusivamente sobreposição real ou releitura sem edição intermediária.
3. **CLI (`src/cli/hygiene-formatter.ts`, `src/cli/mine-formatter.ts`):**
   * `Janela Ativa — File Reads` exibe `Paginados` quando `> 0`.
   * Tabela 5 do `mine` inclui coluna `Reads Paginados` para paridade com `inspect`.
4. **Sidecar UI (`src/sidecar/index.html`, `breakdown-ui.js`, `hygiene-ui.js`, `mine-render.js`):**
   * Variável CSS `--ci-cat-paginated` derivada de `--ci-fg` (compatível com Light e Dark mode).
   * `Context Breakdown` (`Live`) exibe `File Reads (Paginated)` quando houver blocos paginados.
   * `Session Hygiene` (`Active Window File Reads`) exibe `Paginated` quando `> 0`.
   * Aba `Mine` (`Session Scoreboard`) preserva a largura calibrada de `Uniq / Dup` (`128px`) e inclui `Paginated` no tooltip da célula.

---

## 5. Plano de Testes (`tests/file-read-intervals.test.ts`)

1. Leitura paginada disjunta (`1–500`, `501–1000`, `1001–1413`) → 1ª em `Unique`, 2ª e 3ª em `Paginated`, `0` tokens duplicados, `DUPLICATE_READ_BLOAT = OK`.
2. Sobreposição parcial (`1–500`, `400–900`) → `101/501` em `Duplicate` e `400/501` em `Paginated`, somando exatamente `100%` dos tokens.
3. Releitura integral repetida sem `StartLine`/`EndLine` e sem `edit_file` → `100%` em `Duplicate`, disparando `DUPLICATE_READ_BLOAT`.
4. Releitura após `edit_file` / `write_file` no mesmo `path` → intervalos limpos, `0` duplicação.
5. `EndLine` omitido ou retorno truncado (`Partial read`) → fechamento finito por contagem de linhas retornadas (zero `NaN` / `Infinity`).
6. Reset de intervalos após `/compact` (somente blocos ativos pós-compactação).
