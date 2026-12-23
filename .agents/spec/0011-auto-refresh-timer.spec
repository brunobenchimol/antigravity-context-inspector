# 0011 — Auto-Refresh Timer (30s) & Top-Bar `Auto` Toggle

Especificação SDD para adicionar atualização automática com contagem regressiva de 30s quando accordions abertos ficam desatualizados (*stale*), acompanhada de um toggle compacto **`Auto`** na barra superior fixa, sem regressão de performance ou carga desnecessária no WAL.

---

## 1. Invariantes e Escopo

* **Zero dependências externas de runtime:** `dist/plugin/main.mjs` deve importar apenas módulos nativos `node:*` e `sidecar_sdk`.
* **Leitura 100% *read-only* via snapshot WAL isolado em `os.tmpdir()` / `ANTIGRAVITY_EXECUTABLE_DATA_DIR`.**
* **Ferramenta 100% genérica:** nenhum caminho, nome ou regra específica de projeto hardcoded.
* **Teto modular rígido:** todos os arquivos-fonte e de teste tocados ou criados com **≤ 500 linhas** (extraindo o controle de refresh, estado stale e timer para `src/sidecar/refresh-controller.js`, deixando `src/sidecar/client.js` confortavelmente abaixo de `450` linhas).
* **Sem bump de versão ainda:** não alterar `package.json`, não criar tag e não fazer `git push` antes da validação visual.

---

## 2. Persistência e Constantes (`src/sidecar/refresh-controller.js`)

* `AUTO_REFRESH_DELAY_MS = 30_000` (30 segundos).
* `AUTO_REFRESH_STORAGE_KEY = "ag_ctx_auto_refresh"`.
* **Valor padrão:** `true` (`Auto ON`) quando a chave estiver ausente ou quando `localStorage` estiver indisponível/lançar exceção (acesso sempre envolvido em `try/catch`).
* Valores `"false"` (ou `"0"`) carregam como `false`; qualquer outro valor válido diferente disso mantém `true`.
* Ao alternar o toggle, persiste `"true"` ou `"false"` em `localStorage` (melhor esforço, protegido por `try/catch`).

---

## 3. Máquina de Estados e Travas de Performance

### 3.1 Elegibilidade para Armar o Timer
O timer só pode estar armado quando **todas** as condições abaixo forem verdadeiras:
1. `autoEnabled === true`;
2. aba ativa é `"live"` ou `"turns"` (nunca `"ttl"`);
3. `document.visibilityState === "visible"`;
4. pelo menos um accordion aberto reporta `isStale() === true` (`turnsStale || subStale`);
5. nenhum refresh está em andamento (`!refreshInFlight`).

```text
IDLE (deadlineMs = null)
  ──[elegível]──▶ ARMED (deadlineMs = now() + 30_000, tick 1s)
  ◀─[não elegível / cancelamento / manualRefresh]── ARMED
ARMED
  ──[onStaleChange() enquanto ainda elegível]──▶ ARMED (NÃO reseta deadlineMs)
  ──[tick 1s, remainingMs > 0]──▶ ARMED (atualiza contagem regressiva)
  ──[tick 1s, remainingMs <= 0]──▶ REFRESHING (force: false)
  ──[manualRefresh()]──▶ REFRESHING (force: true, cancela timer imediato)
REFRESHING
  ──[finally]──▶ reavalia elegibilidade (IDLE ou novo ARMED se continuar stale)
```

### 3.2 Throttle Sem Reset em Rajadas
* Ao armar, fixa `deadlineMs = now() + 30_000` e agenda um tick leve de no máximo `1000ms` (via `setTimeout`) apenas para atualizar o rótulo regressivo.
* Sinais subsequentes de `onStaleChange()` enquanto `deadlineMs !== null` **não** alteram `deadlineMs` nem reiniciam o timer, garantindo no máximo 1 auto-refresh a cada 30s.

### 3.3 Disparo Automático vs. Clique Manual
* **Disparo automático (timer atinge `0s`):** limpa o timer e executa `refreshAll({ force: false })`, permitindo que o cache WAL do backend evite recálculo redundante.
* **Clique manual em `#globalRefreshBtn`:** cancela imediatamente qualquer timer pendente e executa `refreshAll({ force: true })`:
  * Em `Live` / `Turns & AUC`: executa `pollState()` em paralelo com `refresh(true)` apenas nos accordions abertos (`Subagents`, `Context Breakdown`, `Session Hygiene`). Sincroniza `subagents.markRootSynced(...)` quando `Subagents` atualizar no mesmo lote que `/api/state`.
  * Em `TTL Curve`: executa `fetchTtlCurve(true)`.

### 3.4 Cancelamento e Pausa Limpa
O timer é cancelado imediatamente quando qualquer uma das condições ocorrer:
* `Auto` é desligado (`OFF`);
* nenhum accordion aberto continua *stale* (ex.: fechado, atualizado ou troca de conversa raiz);
* usuário troca para a aba `TTL Curve`;
* `visibilitychange` muda para `hidden` (ou qualquer valor diferente de `"visible"`).

Quando a aba/webview voltar a `"visible"`, ou `Auto` for religado, ou o usuário voltar de `TTL Curve` para `Live`/`Turns & AUC` ainda com algum accordion aberto *stale*, o controlador rearma um novo ciclo completo de `30s`.

---

## 4. UI na Barra Superior Fixa (`src/sidecar/index.html`, `src/sidecar/client.js`)

### 4.1 Toggle `Auto`
* Botão compacto posicionado imediatamente ao lado de `#globalRefreshBtn` na `.top-bar`:
  * `id="autoRefreshToggle"`, `type="button"`, `aria-pressed="true|false"`, tooltip `"Auto-refresh open panels 30s after updates"`.
  * Estilo discreto e coerente com a barra, usando apenas variáveis `--ci-*` derivadas de `--foreground` / `--ci-ok` (contraste em Light e Dark mode):
    * `ON`: pílula suave com indicador circular (`--ci-ok`).
    * `OFF`: estilo neutro/apagado para diferenciação imediata sem competir com `#globalRefreshBtn`.

### 4.2 Rótulos e Estados de `#globalRefreshBtn`

| Estado | Estilo | Rótulo | `disabled` |
| :--- | :--- | :--- | :--- |
| Normal (não *stale*, ocioso) | azul padrão | `↻ Refresh` | `false` |
| Atualizando (`busy`) | azul padrão | `↻ Refreshing…` | `true` |
| *Stale* + `Auto ON` (timer armado) | âmbar `.is-stale` + ponto | `↻ Refresh · <N>s` (ex.: `↻ Refresh · 30s`, `↻ Refresh · 29s`) | `false` |
| *Stale* + `Auto OFF` (ou timer não armado) | âmbar `.is-stale` + ponto | `↻ Refresh · New turns` (se `turnsStale`) ou `↻ Refresh · Updates` (se apenas `subStale`) | `false` |

Tooltips no estado *stale*:
* `Auto ON`: explica que o auto-refresh disparará em `<N>s` ou imediatamente ao clicar.
* `Auto OFF`: explica que há novos turnos / atualizações disponíveis ao clicar.

---

## 5. Empacotamento e Testes

* `src/sidecar/main.ts` faz inline de `refresh-controller.js` em `app.page("/")` antes de `client.js` e também expõe a rota `/refresh-controller.js`.
* `scripts/install-plugin.ts` copia `refresh-controller.js` tanto para `dist/plugin/sidecars/monitor/` quanto para o diretório instalado.
* `tests/refresh-controller.test.ts` valida com clock/timers controlados:
  * default `Auto = ON` e persistência `OFF`/`ON` no storage (incluindo fallback seguro quando storage lança erro);
  * disparo automático após 30s chamando `force: false` vs. clique manual chamando `force: true` e cancelando timer;
  * throttle sem reset de `deadlineMs` em múltiplos `onStaleChange()`;
  * cancelamento ao desligar `Auto`, fechar accordions, trocar para `TTL Curve` ou ficar `hidden` (e rearmamento ao voltar `visible` ainda *stale*);
  * rótulos corretos (`↻ Refresh · 30s` / `29s` com `Auto ON` vs. `↻ Refresh · New turns` / `Updates` com `Auto OFF`).
