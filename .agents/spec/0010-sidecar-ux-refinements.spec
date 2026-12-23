# 0010 — Sidecar UX Refinements (v1.3.3)

Especificação SDD para o micro-update de UX do Sidecar e paridade de rollup no CLI: recorte exclusivo de tokens de subagentes (`childrenFreshInput` / `childrenCacheRead`), botão global unificado `↻ Refresh`, e preservação do estado aberto/fechado dos accordions ao navegar dentro da mesma família pai ↔ subagentes.

---

## 1. Invariantes e Escopo

* **Zero dependências externas de runtime:** `dist/plugin/main.mjs` deve importar apenas módulos nativos `node:*` e `sidecar_sdk`.
* **Leitura 100% *read-only* via snapshot WAL isolado em `os.tmpdir()` / `ANTIGRAVITY_EXECUTABLE_DATA_DIR`.**
* **Ferramenta 100% genérica:** nenhum caminho, nome ou regra específica de projeto hardcoded.
* **Teto modular rígido:** todos os arquivos-fonte e de teste tocados ou criados com **≤ 500 linhas**.
* **Sem bump de versão ainda:** não alterar `package.json`, não criar tag e não fazer `git push` antes da validação visual.

---

## 2. Refinamento 1 — Totais Exclusivos de Subagentes (`childrenFreshInput` / `childrenCacheRead`)

### 2.1 Core (`src/core/subagent-tree.ts`)
Adicionar ao `SubagentTreeRollup`:
* `childrenFreshInput: number`: soma de `totalFreshInput` apenas dos nós filhos (`role === "subagent"`), excluindo o pai.
* `childrenCacheRead: number`: soma de `totalCacheRead` apenas dos nós filhos (`role === "subagent"`), excluindo o pai.

Casos de borda:
* `0` filhos → `childrenFreshInput = 0`, `childrenCacheRead = 0`.
* Filho com `0` turnos → contribui `0` em ambos os campos sem erro.
* Invariante algébrica: `combinedFreshInput === parent.totalFreshInput + childrenFreshInput` e `combinedCacheRead === parent.totalCacheRead + childrenCacheRead`.

### 2.2 CLI (`src/cli/subagent-formatter.ts`)
Incluir no resumo Markdown logo abaixo da tabela da árvore o recorte exclusivo dos filhos, mantendo paridade 1:1 com a UI:
* `**Somente Filhos:** **<X>** Fresh In, **<Y>** Cache Read`

### 2.3 Sidecar UI (`src/sidecar/index.html`, `src/sidecar/subagents-ui.js`)
Reorganizar `.sub-rollup-grid` para grade responsiva **4×1** (`grid-template-columns: repeat(4, minmax(0, 1fr))`) com padding e tipografia compacta para evitar quebra de valores como `1.25M / 9.00M`, e fallback `@media (max-width: 560px)` para grade **2×2** (`repeat(2, minmax(0, 1fr))`) em painéis estreitos, mantendo os 4 cards na ordem:
1. `Parent Peak`
2. `Max Child Peak`
3. `Subagents Fresh / Cache` (`childrenFreshInput` / `childrenCacheRead`)
4. `Combined Fresh / Cache` (`combinedFreshInput` / `combinedCacheRead`)

---

## 3. Refinamento 2 — Botão Global Unificado `↻ Refresh` (Sticky + Estado Stale)

* Remover os botões `Refresh` internos dos accordions `Subagents`, `Context Breakdown` e `Session Hygiene` (`src/sidecar/subagents-ui.js`, `src/sidecar/breakdown-ui.js`, `src/sidecar/hygiene-ui.js`), as faixas âmbar redundantes (`New turns available · Refresh` / `Updates available · Refresh`) dentro dos accordions e o botão `ttlRefreshBtn` da barra de filtros de `TTL Curve` (`src/sidecar/index.html`, `src/sidecar/client.js`).
* Tornar a barra superior (abas + `#globalRefreshBtn` + versão/relógio) fixa no topo (`position: sticky; top: 0; z-index: 20`, fundo sólido e borda inferior sutil) para manter o botão sempre acessível durante o scroll.
* Estilizar `#globalRefreshBtn` com destaque azul suave (borda azul definida, `font-weight: 600`, padding confortável) no estado normal e derivação de contraste com `--foreground` para Light/Dark mode.
* **Estado stale unificado:** quando qualquer accordion aberto detectar novos dados (`isStale()`):
  * O próprio `#globalRefreshBtn` muda para o estilo âmbar chamativo com indicador circular e rótulo **`↻ Refresh · New turns`** (se `Context Breakdown` ou `Session Hygiene` estiver stale) ou **`↻ Refresh · Updates`** (se apenas `Subagents` estiver stale).
  * Em `TTL Curve`, mantém o estado normal azul.
  * Ao clicar, executa `refreshAll` e retorna ao estado normal azul assim que os dados atualizarem (ou se o accordion stale for fechado).
* Comportamento ao clicar em `#globalRefreshBtn`:
  * Em `Live` ou `Turns & AUC`: executa `pollState()` (`/api/state`) **em paralelo** com `refresh(true)` (`forceRefresh: true`) apenas nos accordions atualmente abertos (`Subagents`, `Context Breakdown`, `Session Hygiene`). Accordions fechados têm custo zero.
  * Em `TTL Curve`: dispara `fetchTtlCurve(true)`.
  * Previne chamadas concorrentes duplicadas (`refreshing` guard) e desabilita temporariamente `#globalRefreshBtn` enquanto atualiza.
  * Se `Subagents` for atualizado com sucesso no mesmo lote `refreshAll` que `/api/state`, sincroniza `loadedRootSig` com a assinatura retornada pelo `/api/state` do mesmo lote para evitar falso-positivo de `Updates`.

---

## 4. Refinamento 3 — Preservação de Estado Aberto/Fechado na Mesma Família

Diferenciar explicitamente os dois tipos de troca de alvo em `src/sidecar/client.js`, `src/sidecar/breakdown-ui.js` e `src/sidecar/hygiene-ui.js`:

1. **Mesma conversa raiz (`prevRootId === nextRootId`):**
   * Ex.: clicar em outro subagente na lista de `Subagents`, clicar no nó pai ou clicar em `← Parent`.
   * **Preservar** o estado `open` de `Context Breakdown` e `Session Hygiene` (e do próprio `Subagents`).
   * Se `Context Breakdown` estiver aberto, limpar o cache local do alvo anterior e recarregar automaticamente para o novo `conversationId` usando cache normal do backend (`forceRefresh: false`). Se fechado, apenas limpar o alvo anterior sem disparar requisição.
   * Se `Session Hygiene` estiver aberto, aplicar o mesmo comportamento: limpar o alvo anterior e recarregar com `forceRefresh: false`. Se fechado, zero requisição.
2. **Outra conversa raiz (`prevRootId !== nextRootId`):**
   * Troca pelo `<select>` principal ou clique em outra linha de `Active Sessions`: colapsar `Subagents`, `Context Breakdown` e `Session Hygiene`.

### Proteção contra Race Condition
* `pollState()` mantém contador monotônico `pollSeq` e ignora respostas de requisições anteriores à troca mais recente.
* `breakdown-ui.js`, `hygiene-ui.js` e `subagents-ui.js` incrementam `requestSeq` ao trocar/resetar alvo e ignoram qualquer resposta assíncrona cujo `seq !== requestSeq` ou `targetId !== activeSessionId`.
* Ao alternar rapidamente entre múltiplos subagentes com um accordion aberto, o reset libera `loading` para permitir que a requisição do novo alvo seja disparada imediatamente, descartando respostas tardias do alvo anterior.
