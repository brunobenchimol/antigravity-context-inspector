# 0013 — Aba `Mine` na Sidecar UI com Drilldown de Scripts Inline e Navegação Bidirecional

Especificação SDD para adicionar a aba **`Mine`** (3ª aba, entre `Turns & AUC` e `TTL Curve`) na UI Extension / Sidecar do **Antigravity Context Inspector**, expondo o motor puro de mineração (`src/core/mine.ts` + `src/core/inline-scripts.ts`) de forma *read-only*, sob demanda e integrada ao fluxo forense da sessão.

---

## 1. Invariantes Obrigatórias

* **Spec-First:** especificação registrada antes da implementação.
* **Zero dependências externas de runtime:** `dist/plugin/sidecars/monitor/main.mjs` deve importar exclusivamente módulos nativos `node:*` e `sidecar_sdk`.
* **Leitura 100% *read-only* via snapshot WAL isolado:** toda leitura de `.db`, `-wal` e `-shm` ocorre via cópia temporária isolada em `ANTIGRAVITY_EXECUTABLE_DATA_DIR` / `os.tmpdir()` aberta com `readOnly: true`, usando os helpers existentes de `src/storage/node-sqlite.ts`.
* **Ferramenta 100% genérica:** sem caminhos absolutos de máquina local ou regras específicas de projeto em código ou documentação.
* **Teto modular rígido (`≤ 500` linhas por arquivo):** toda lógica de backend, renderização e estado da aba `Mine` fica isolada em `src/sidecar/mine-api.ts`, `src/sidecar/mine-render.js` e `src/sidecar/mine-ui.js`, mantendo `client.js`, `index.html`, `refresh-controller.js`, `hygiene-ui.js` e testes em `≤ 500` linhas.
* **Idioma e tema da UI:** interface do Sidecar em **inglês**, usando apenas variáveis CSS `--ci-*` derivadas de `--foreground` (compatível com Light e Dark mode).
* **Versão de desenvolvimento:** manter `"version": "1.4.2-dev"` em `package.json` durante a validação visual (sem remover `-dev`, sem tag e sem `git push`).

---

## 2. Ordem das Abas e Comportamento de Atualização

### 2.1 Ordem das 4 Abas (`.top-bar`)

```text
Live  |  Turns & AUC  |  Mine  |  TTL Curve
```

* `TTL Curve` passa a ocupar a 4ª posição.
* Os 4 botões de aba usam espaçamento horizontal compacto para conviver na `.top-bar` com **`↻ Refresh`**, **`Auto`**, versão e relógio sem quebrar o layout em painéis estreitos.
* Ao ativar `Mine`, os controles específicos de monitoramento da sessão (`#sessionRow`, `#workspaceBar`, `#subagentBar`, `#emptyBox`) ficam ocultos, da mesma forma que em `TTL Curve`; o escopo `Current` exibe o rótulo da sessão diretamente na barra de controles da aba `Mine`.

### 2.2 Política de Carregamento e Refresh (Paridade com `TTL Curve`)

* **Escopo padrão `Current` e sincronização ao trocar de aba:** o escopo inicial da aba `Mine` é `scope: "current"`. Ao entrar em `Mine` vindo de **`Live`** ou **`Turns & AUC`**, `Mine` sincroniza automaticamente para `scope: "current"` usando o ID efetivo atualmente em foco (subagente selecionado quando houver foco em subagente, ou sessão pai selecionada no dropdown), reutilizando o cache do backend e protegendo contra corridas via `requestSeq`. Se não houver nenhuma sessão ativa disponível (estado vazio inicial), faz fallback gracioso para `scope: "days"` (`5d`).
* **Persistência em modo multi-sessão e ao alternar com `TTL Curve`:** clicar em `3d` / `5d` / `7d` / `14d` dentro de `Mine` mantém o modo multi-sessão durante interações com `Workspace`, `Subagents`, `Run Mine` e accordions. Alternar `Mine` → `TTL Curve` → `Mine` preserva o escopo atual do `Mine` (recarregando apenas se estiver em `current` e o ID efetivo tiver mudado).
* **Sem polling em background:** `POST /api/mine` nunca é executado no startup nem no ciclo de `5s` de `/api/state`.
* **Timer `Auto` (30s) inativo:** `refresh-controller.js` trata `mine` exatamente como `ttl` — o timer de 30s nunca arma em `mine` e é cancelado imediatamente ao entrar na aba.
* **Botão global `↻ Refresh`:** quando a aba ativa é `mine`, o clique manual em `↻ Refresh` dispara `MineUI.refresh(true)` (`forceRefresh: true`), refletindo o estado de carregamento (`↻ Refreshing…` / botão desabilitado) enquanto a requisição estiver em andamento.
* **Proteção contra corridas:** toda troca de pílula de escopo (`Current` / `3d` / `5d` / `7d` / `14d`), `Workspace` ou toggle `Subagents` incrementa um contador monotônico `requestSeq` e descarta respostas fora de ordem.

---

## 3. Contrato do Endpoint `POST /api/mine` (`src/sidecar/mine-api.ts`)

### 3.1 Payload de Entrada (`MineApiRequest`)

```ts
export interface MineApiRequest {
  scope?: "days" | "current";     // default: "days"
  days?: number;                  // default: 5 (aceitos: 3, 5, 7, 14, 30)
  sessionId?: string;             // obrigatório quando scope === "current"
  workspace?: string;             // "" ou "all" para todos
  withSubagents?: boolean;        // default: false
  forceRefresh?: boolean;         // default: false
}
```

### 3.2 Regras de Execução

* **`scope === "current"`:**
  * Exige `sessionId` (aceita ID completo ou prefixo); retorna erro controlado (`report: null`, `error`) se ausente ou inexistente.
  * Executa `minePatterns(...)` sobre `[sessionId]` (expandindo filhos diretos via `loadChildSessionSummaries` quando `withSubagents: true`) com `minTurns: 1` e `expandInlineScripts: true`, garantindo retorno para sessões curtas (1–4 turnos) e eventos `T#` alinhados à convenção de turno de injeção (`genIdx`).
  * Formata `sessionTitle` evitando duplicação `id — id`: se `title` for vazio ou igual ao `shortId`/`sessionId`, usa `[<agentName>]` (ou `[<subagentType>]`) quando disponível; caso contrário retorna `""` para que a UI exiba apenas `Session: <shortId>`.
* **`scope === "days"`:**
  * Normaliza `days` dentro de `{3, 5, 7, 14, 30}` (fallback `5`).
  * Descobre conversas via `listAllConversations` e `loadSummaryHints` (read-only WAL), filtrando pela janela `days` e coletando a lista ordenada `workspaces` de todos os workspaces presentes na janela (antes do filtro opcional de `workspace`) para manter o dropdown sempre completo.
  * Executa `minePatterns(...)` com `days`, `minTurns: 5`, `workspaceFilter`, `withSubagents`, `includeSubagents: withSubagents` e `expandInlineScripts: true` (fornecendo o agregado `GROUP BY` em `report.inlineScripts`).

### 3.3 Resposta (`SidecarMineResponse`)

```ts
export interface MineApiKpis {
  inlineSharePct: number;
  totalCommands: number;
  totalInlineCalls: number;
  totalDuplicateReads: number;
  totalDuplicateTokens: number;
  idleFreshEst: number;
  idleCacheEst: number;
}

export interface SidecarMineResponse {
  report: MineReport | null;
  scope: "days" | "current";
  days: number;
  sessionId: string;
  sessionTitle: string;
  workspace: string;
  withSubagents: boolean;
  workspaces: string[];
  kpis: MineApiKpis;
  elapsedMs: number;
  cached: boolean;
  generatedAt: string;
  error?: string;
}
```

### 3.4 Cache em Memória (LRU 8 Entradas)

* Cache LRU limitado a **8 entradas** (`MAX_MINE_CACHE_ENTRIES = 8`).
* Chave lógica de filtro: `${scope}|${days}|${sessionId}|${workspace}|${withSubagents}`.
* Chave efetiva de cache: `${filterKey}|${walSignature}`, onde `walSignature` combina a assinatura WAL de `conversation_summaries.db` com as assinaturas WAL (`.db` + `-wal`) das sessões relevantes ao escopo/janela.
* `forceRefresh: true` ignora o cache de relatório e força releitura via snapshot WAL antes de atualizar a entrada.

---

## 4. Layout da Aba `Mine` (`mine-render.js` + `mine-ui.js`)

1. **Barra de Controles Compacta:**
   * Pílulas de escopo: **`Current`** *(padrão)* | **`3d`** | **`5d`** *(fallback quando sem sessão ativa)* | **`7d`** | **`14d`**.
   * Dropdown **`Workspace`** (`All Workspaces` + lista ordenada retornada); em `scope === "current"`, substituído por pílula compacta da sessão em foco (`Session: <shortId> — <title ou [agentName]>`, ou apenas `Session: <shortId>` quando não houver rótulo distinto do ID).
   * Toggle discreto **`Subagents`** (`OFF` por padrão).
   * Botão **`Run Mine`** (`forceRefresh: true`) + metadado discreto (`28 sess · 238 ms` / `cached` / `Mining…`).
2. **Bloco 1 — KPI Strip (grade 4×1 responsiva, 2×2 `< 560px`):**
   * `Sessions / Turns` (ex.: `28 / 412`; sub: janela ou título curto em `Current`);
   * `Idle T0 Tax` (Fresh / Cache estimado);
   * `Inline Script Share` (`X.Y%`; sub: `N / M cmds`);
   * `Duplicate Reads` (`N dup · Xk tok`).
3. **Bloco 2 — Commands & Inline Scripts Drilldown (Aberto por padrão):**
   * Tabela compacta **Top 12 Normalized Commands** (`Command` flexível + colunas numéricas compactas à direita `Sess` [omitida em `Current`], `Calls`, `Err`, `Δ`, `AUC`).
   * Botão expansível **`▸ Inline Scripts Breakdown (N calls · X%)`** abaixo da tabela (também alternável clicando em qualquer linha de bucket inline `*:inline_script` ou `ps:inventory`):
     * Tabela **`GROUP BY`**: `Subcategory` | `Calls` | `%` | `Err` | `Sess` (ou `Turns` em `Current`) | `Sample` (truncado com `title` completo);
     * Em **`Current`**, tabela **`Per-Turn Detail`** (`T#` | `Subcategory` | `Status` | `Command`, até 30 linhas + `+N more`).
   * Sub-bloco colapsável discreto **`▸ Repetitive Chains (N)`** quando houver cadeias recorrentes.
4. **Bloco 3 — Session Scoreboard (Aberto por padrão, Clicável):**
   * Tabela compacta (`Session`, `Model`, `T`, `Ctx`, `Uniq / Dup Reads`) com colunas numéricas à direita (`nowrap`).
5. **Bloco 4 — Accordions Secundários (Fechados por padrão):**
   * **`▸ Prefix & Step 0`** (Matriz Workspace × Perfil + Top Early Reads `T1–T3`);
   * **`▸ Hot Co-Edits`** (Pares de arquivos co-editados).

---

## 5. Loop de Navegação Bidirecional

1. **`Session Hygiene → Mine [Current]`:**
   * No bloco `4. Commands & Writes` de `Session Hygiene` (`src/sidecar/hygiene-ui.js`), exibe botão discreto **`Drilldown in Mine →`**.
   * Ao clicar: ativa a aba **`Mine`**, seleciona o escopo **`Current`** para a sessão atual, marca o breakdown de **Inline Scripts** como aberto e dispara (ou reexibe do cache) `POST /api/mine`.
2. **`Mine Scoreboard → Turns & AUC`:**
   * Clicar em qualquer linha da tabela **Session Scoreboard** na aba `Mine` aciona `openSessionFromMine(sessionId)` em `client.js`, selecionando a conversa no dropdown global, resetando accordions de sessão, alternando para **`Turns & AUC`** e disparando `pollState()`.

---

## 6. Plano de Testes e Verificação

* `tests/sidecar-mine.test.ts`:
  * Escopo `days`: filtro por `workspace`, `withSubagents`, lista ordenada de `workspaces`, `inlineScripts.groups`, KPIs pré-calculados, cache hit vs. invalidação por WAL e `forceRefresh: true`.
  * Escopo `current`: `minTurns = 1` em sessão curta de 2 turnos, eventos `T#` alinhados à injeção, erro quando `sessionId` ausente, isolamento de cache por `sessionId` e formatação limpa de `sessionTitle`/pílula/KPI sem duplicação `id — id` para subagentes.
* `tests/refresh-controller.test.ts`:
  * Valida que a aba `mine` nunca arma/cancela o timer `Auto` de 30s e executa refresh manual (`force: true`) quando acionado.
* Gate obrigatório: `wc -l <= 500` em todos os arquivos tocados/criados, `bun run typecheck && bun test && bun run build:plugin`, auditoria de imports de `dist/plugin/sidecars/monitor/main.mjs` e `bun run install:plugin -- --all`.
