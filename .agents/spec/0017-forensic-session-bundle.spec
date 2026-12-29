# 0017 — Forensic Session Bundle (`bundle`), Zero-Dep ZIP Writer e Help Contextual

Especificação SDD para empacotamento forense completo e portátil de uma família de sessões (Pai raiz + descendentes recursivos em ordem cronológica) em formatos prontos para análise em chats de IA, automação e arquivamento local.

---

## 1. Escopo e Fases da Release `v1.5.0`

* **Etapa 1 (este documento / implementação imediata — `1.5.0-dev`):**
  * Encoder ZIP puro zero-dependência (`src/core/zip-writer.ts`), usando exclusivamente `node:zlib` (`deflateRawSync`) + CRC-32 puro em TypeScript;
  * Motor de empacotamento forense puro (`src/core/bundle.ts`), reutilizando integralmente `src/core/` sem duplicação de regras;
  * Renderização Markdown pura (`src/core/bundle-markdown.ts`) para `00-overview.md`, dossiês individuais de sessão e arquivo único consolidado;
  * Runner CLI (`src/cli/bundle-runner.ts`), comando `agy-ctx bundle <id|prefixo>` e ajuda contextual (`src/cli/help.ts`) corrigindo `help <comando>` e `<comando> --help`.
* **Etapa 2 (implementada neste ciclo `v1.5.0-dev`):**
  * Backend Sidecar `src/sidecar/bundle-api.ts` reaproveitando integralmente `src/core/bundle.ts`, `src/core/bundle-markdown.ts`, `src/core/zip-writer.ts` e `src/storage/node-sqlite.ts` (zero `bun:sqlite`, zero gravação em disco);
  * Handler HTTP padrão `handleBundleHttpRequest` (`GET /api/bundle?sessionId=...&mode=md|zip|json&compact=1&noClimb=1`) com status `200`/`400`/`404` e headers `Content-Type`, `Content-Disposition: attachment; filename="..."`, `Cache-Control: no-store`, `X-Bundle-Filename`, `X-Bundle-Root-Id` e `X-Bundle-Sessions`;
  * Adaptador `handleBundleApiRequest` registrado via `app.api("/api/bundle", ...)` (contrato documentado de `sidecar_sdk`), mantendo compatibilidade nativa com `window.sidecar.fetch` no `AUX_PANE`;
  * Asset `src/sidecar/bundle-ui.js` (inline em `/` e servido em `/bundle-ui.js`) com botão **`Export ▾`** na barra superior, popover fechável por `Esc`/clique fora, checkboxes `Compact (AI chat)` e `Current node only` (subagentes), downloads `.md`/`.zip`/`.json` e `Copy Markdown` com fallback `textarea` + `execCommand('copy')`.

---

## 2. Invariantes e Segurança

1. **Zero dependências externas de runtime:** o bundle do plugin (`dist/plugin/sidecars/monitor/main.mjs`) deve importar exclusivamente `node:*` (incluindo `node:zlib` quando usado na Etapa 2) e `sidecar_sdk`.
2. **Acesso estritamente *read-only* via snapshot WAL:** nunca abrir diretamente `conversations/*.db` ativos nem escrever em `~/.gemini/antigravity` ou `brain/`. Escrita em disco ocorre **somente** no caminho explícito solicitado pelo usuário via `--single-file`, `--zip`, `--dir` e `--to`.
3. **Núcleo único (`src/core/`):** reutiliza integralmente `turn-timestamps.ts`, `file-read-intervals.ts`, `subagent-labels.ts`, `analyzer.ts`, `context-breakdown.ts`, `session-hygiene.ts`, `subagent-tree.ts`, `inline-scripts.ts` e `mine.ts`.
4. **Ferramenta 100% genérica:** zero caminhos absolutos de máquina local ou identificadores de casos privados em código, SPEC, testes ou documentação.
5. **Teto modular:** todos os arquivos-fonte permanecem em `≤ 500` linhas.

---

## 3. Convenção de Nomes Determinística (Sem Timestamp)

O nome base não inclui timestamp para manter exportações determinísticas e idempotentes:

```text
agy-ctx-bundle-<rootShortId>
```

Onde `<rootShortId>` são os primeiros 8 caracteres do `rootSessionId` efetivo (após eventual *auto-climb* ao Pai raiz).

### Arquivos no modo `--zip` e `--dir` (sempre completos)

| Arquivo | Conteúdo |
| :--- | :--- |
| `00-overview.md` | KPIs consolidados da família, árvore de subagentes (`taskTitle [role]`), Matriz de Hygiene & Anomalias, `mine` agregado com scripts inline expandidos e índice dos arquivos da família |
| `01-parent-<rootShortId>.md` | Dossiê completo da sessão raiz (ou do nó travado quando `--no-climb`) |
| `02-sub-<childShortId>-<slug>.md` ... | Dossiê completo de cada descendente em ordem cronológica |
| `bundle.json` | Documento único autossuficiente (`BundleDocument`), **sem** `manifest.json` separado |

* O prefixo numérico usa zero-padding de 2 dígitos (`02`, `03`...) ou 3 dígitos quando `totalSessions >= 100`.
* `<slug>` é ASCII minúsculo hifenizado derivado de `taskTitle || role || "subagent"` (máx. 40 caracteres), truncando no **miolo** quando excede o limite para preservar sufixos discriminantes (ex.: `tempo-1`, `fatia-01`, `tempo-3`).

---

## 4. Resolução da Família, *Auto-Climb* e Travessia Recursiva

1. **Auto-climb (padrão):** se o ID alvo possuir `parentConversationId` resolvível, sobe pela cadeia de pais até encontrar a sessão Pai raiz, com proteção contra ciclos (`visited: Set<string>`). Registra em `meta`:
   * `requestedSessionId`: ID resolvido diretamente do argumento CLI;
   * `rootSessionId`: ID efetivo após subida (ou igual ao pedido se já for raiz / `--no-climb`);
   * `climbedToParent: boolean`.
2. **`--no-climb`:** trava a raiz no próprio ID informado, coletando apenas os descendentes dele.
3. **Travessia recursiva:** descobre todos os descendentes (filhos, netos, etc.) a partir do mapa `childrenByParent` (combinando `conversation_summaries.parent_conversation_id` e tabela opcional `conversation_parents`), com proteção contra ciclos.
4. **Ordenação cronológica:** descendentes ordenados por `startedAtMs` (1º turno / timestamp nativo de step), desempate por `endedAtMs` e `conversationId`.

---

## 5. Estrutura Única `BundleDocument` (`bundle.json`)

Não existe `manifest.json` separado. O único arquivo JSON é `bundle.json`:

```ts
export interface BundleDocument {
  meta: {
    schemaVersion: 1;
    inspectorVersion: string;
    generatedAt: string;
    rootSessionId: string;
    rootShortId: string;
    requestedSessionId: string;
    climbedToParent: boolean;
    totalSessions: number;
    compact: boolean;
    files: Array<{ name: string; bytes: number }>;
  };
  overview: BundleOverview;
  mine: MineReport;
  sessions: BundleSessionEntry[];
}
```

* `overview`: KPIs consolidados (`parent + N subagents`, `wallClockMs`, `sumDurationMs`, `parallelismRatio`, tokens combinados `Fresh`/`Cache`/`Output`/`Thinking`/`Reply`, `MCP`, `Writes`, `Shell`, `Errors`), `subagentTree` (com `taskTitle [role]` e rollup da família), `hygieneMatrix` (1 linha por sessão: modelo, turnos, pico, `Step 0`, `Inline %`, `Paginated`, `Duplicate`, `Cache Busts (idle ≥5m)`, erros e badges `WARN`/`HIGH`), e índice dos arquivos.
* `mine`: equivalente a `mine --sessions <rootId> --with-subagents --expand-inline-scripts --min-turns 1` sobre toda a família recursiva.
* `sessions[]`: Pai raiz + cada descendente em ordem cronológica, contendo `summary`, `analysis` (incluindo todos os turnos), `contextBreakdown` (`Paginated` vs `Duplicate`), `sessionHygiene`, `inlineScripts` (expandidos) e metadados de árvore (`role`, `depth`, `parentId`, `fileName`, `displayLabel`).

---

## 6. Modos de Saída CLI e `--compact`

Comando: `agy-ctx bundle <conversation_id|prefixo> [opções]`

Modos de saída (mutuamente exclusivos — combinações falham com mensagem clara):

* *(sem flag de modo)*: escreve no `stdout` (Markdown único por padrão, ou JSON único com `--format json`).
* `--single-file`: grava `<dest>/agy-ctx-bundle-<rootShortId>.md` (ou `.json` com `--format json`).
* `--zip`: grava `<dest>/agy-ctx-bundle-<rootShortId>.zip` contendo todos os `.md` + `bundle.json`.
* `--dir`: grava a pasta `<dest>/agy-ctx-bundle-<rootShortId>/` contendo todos os `.md` + `bundle.json`.

Opções adicionais:

* `--to <caminho>`: diretório de destino (padrão `.`), criando diretórios intermediários com `mkdirSync(..., { recursive: true })`. Em `--single-file` ou `--zip`, se o caminho terminar explicitamente em `.md`, `.json` ou `.zip`, respeita o caminho exato de arquivo informado.
* `--format md|json`: controla `stdout` e `--single-file` (padrão `md`).
* `--compact`: versão enxuta para chats de IA:
  * JSON minificado (sem indentação);
  * Markdown omitindo turnos triviais `NORMAL` sem eventos/erros na tabela de turnos, **preservando 100%** das anomalias, `Eventos Relevantes`, resumo, `Context Breakdown`, `Session Hygiene`, Pareto e scripts inline expandidos.
* `--no-climb`: não sobe ao Pai raiz quando o ID informado for subagente.
* `-h`, `--help`: exibe ajuda específica do comando `bundle`.

Ao gravar em disco (`--single-file`, `--zip`, `--dir`), imprime no `stdout` um resumo limpo com o caminho final, quantidade de sessões, arquivos empacotados e tamanho em KB.

---

## 7. Help Contextual (`src/cli/help.ts`)

* Extrai os textos de ajuda para `src/cli/help.ts` para manter `src/cli/index.ts` abaixo de 500 linhas.
* Inclui `bundle` no `help` principal (`agy-ctx help`).
* Corrige `agy-ctx help <comando>` e `<comando> --help` (ex.: `help inspect`, `help bundle`, `help mine`, `bundle --help`) para exibir ajuda contextual do comando solicitado.

---

## 8. Plano de Testes

1. `tests/zip-writer.test.ts`: estrutura binária PKZIP (`0x04034b50`, `0x02014b50`, `0x06054b50`), flag UTF-8 (`0x0800`), CRC-32, entradas vazias (store method `0`), e round-trip byte-a-byte via `node:zlib.inflateRawSync`.
2. `tests/bundle.test.ts`:
   * Auto-climb de subagente para Pai raiz vs. `--no-climb`;
   * Proteção contra ciclos na cadeia de pais/descendentes;
   * Subagentes homônimos com slugs determinísticos preservando sufixo e ordem cronológica;
   * Presença obrigatória de `00-overview.md`, `01-parent-*.md`, `02-sub-*.md` e `bundle.json` (e ausência de `manifest.json`) em `--dir` e `--zip`;
   * Modo completo vs `--compact` (JSON minificado + omissão apenas de turnos triviais `NORMAL` preservando anomalias);
3. `tests/sidecar-bundle.test.ts`:
   * `GET /api/bundle` (`handleBundleHttpRequest`) nos 3 modos (`md`, `zip`, `json`), verificando `200`, `Content-Type`, `Content-Disposition`, `Cache-Control: no-store` e `X-Bundle-*`;
   * Validação binária do ZIP HTTP (`PK\x03\x04`, EOCD, round-trip com `00-overview.md`, `01-parent-*.md`, filhos e `bundle.json`, sem `manifest.json`);
   * `compact=1` (JSON minificado) e auto-climb vs `noClimb=1`;
   * Erros `400` (`sessionId` ausente / `mode` inválido) e `404` (sessão inexistente);
   * Adaptador `handleBundleApiRequest` (`sidecar_sdk`) e presença de `bundle-ui.js` em `dist/plugin/sidecars/monitor/`.
