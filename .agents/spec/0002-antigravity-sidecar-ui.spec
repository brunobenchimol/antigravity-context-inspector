# SPEC 0002 — Antigravity Native Sidecar UI Extension (v0.2)

## 1. Objetivo
Adicionar ao `antigravity-context-inspector` uma **UI Extension nativa** (`AUX_PANE`) executada como **Sidecar** gerenciado pelo Antigravity App 2.22+, reutilizando 100% do motor forense em `src/core/` para monitorar contexto, saúde de *Prompt Cache*, TTL de 5 minutos, trocas de modelo e AUC ao vivo dentro do próprio App.

## 2. Escopo e Não-Objetivos
*   **No escopo:**
    *   Driver SQLite read-only compatível com Node.js 24+ (`node:sqlite` / `DatabaseSync`) com snapshot WAL seguro.
    *   Backend Sidecar usando `sidecar_sdk` embutido do Antigravity.
    *   Frontend autocontido em `AUX_PANE` (`/`) com duas abas (*Ao Vivo* e *Turnos & AUC*).
    *   Script local de build e instalação em `~/.gemini/config/plugins/antigravity-context-inspector/`.
*   **Fora de escopo (v0.2):**
    *   Extensão VSIX para VS Code/IDE, suporte a `.pb` legado, overlays via CDP (`--remote-debugging-port`) ou captura de cota via OAuth/rede.
    *   Edição automática silenciosa de `~/.gemini/config/config.json`.
    *   Servidor web desacoplado fora do ciclo de vida do Antigravity.

## 3. Restrições de Segurança e Arquitetura (Invariantes)
1.  **Zero dependências de runtime:** nenhum `node_modules` distribuído no plugin; apenas módulos nativos `node:*` e `sidecar_sdk` do runtime embutido do App.
2.  **Zero rede e zero telemetria:** nenhuma chamada HTTP externa, nenhum CDN no HTML (CSS e JS 100% inline/locais).
3.  **Acesso estritamente read-only e sem lock:** nunca abrir diretamente os arquivos ativos em `~/.gemini/antigravity/conversations/*.db` sem snapshot. O sidecar deve copiar `<id>.db`, `-wal` e `-shm` para `ANTIGRAVITY_EXECUTABLE_DATA_DIR` (com fallback em `os.tmpdir()`), limpando resíduos antes de cada cópia, e abrir apenas a cópia em modo `readOnly: true`.
4.  **Reaproveitamento total de `src/core/`:** nenhuma duplicação de parser protobuf, detecção de *Cache Bust*, *Model Switch* ou cálculo de AUC.
5.  **Teto modular:** todos os arquivos-fonte ≤ 500 linhas.
6.  **Opt-in explícito:** o script de instalação copia os artefatos do plugin e exibe no terminal o bloco exato de configuração para ativação manual em `~/.gemini/config/config.json`.

## 4. Contrato de Integração (Antigravity Sidecar & UI Extension)

### 4.1 Layout Instalado no Host (`%USERPROFILE%\.gemini\config\plugins\antigravity-context-inspector\`)
```text
antigravity-context-inspector/
├── plugin.json
└── sidecars/
    └── monitor/
        ├── sidecar.json
        ├── main.mjs         # Bundle ESM gerado via bun build (--target=node --external=sidecar_sdk)
        └── index.html       # Interface AUX_PANE
```

4.2 Contrato de sidecar.json
JSON
{
  "command": "node",
  "args": ["main.mjs"],
  "restart_policy": "on-failure",
  "display_name": "Context Inspector",
  "description": "Live context window, prompt cache TTL, model switches and AUC monitor.",
  "has_web_ui": true,
  "ui_config": {
    "views": [
      {
        "path": "/",
        "entrypoint": "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
        "title": "Context Inspector"
      }
    ]
  }
}
4.3 Rotas do Backend (src/sidecar/main.ts)
GET / (app.page('/')): serve index.html.

POST /api/state (app.api('/api/state', handler)):

Entrada: { workspaceUris?: string[], conversationId?: string }.

Seleção de sessão: usa conversationId se fixado pelo usuário; caso contrário, prioriza a sessão mais recente compatível com workspaceUris (com fallback para a sessão modificada mais recentemente em conversations/).

Saída JSON: { session, contextLimit, lastActivityMs, ttlRemainingMs, recentSessions, workspaceMatched, updatedAtMs }.

4.4 Frontend (src/sidecar/index.html)
Carrega <script src="/preload.js"></script> no <head> para sincronizar variáveis de tema do Antigravity e acessar window.sidecar.fetch() e window.sidecar.getWorkspaceUris().

Polling leve de estado (3s) + atualização local do contador regressivo de TTL (1s).

Aba 1 — Ao Vivo:

Seletor de sessão (Auto (Workspace) ou fixar uma das 10 sessões mais recentes).

Barra de contexto com faixas visuais baseadas no baseline:

< 160k: Saudável

160k – 199k: Aproximando 200k

200k – 299k: Long-Context Tier

≥ 300k: Zona de Cache Eviction

Cronômetro regressivo do TTL de 5 minutos (300s) com alerta visual abaixo de 60s e indicação de expirado.

Cartões de resumo: Modelo ativo, Cache Hit % (global e último turno), Cache Busts (total e TTL), Trocas de Modelo e Cold Starts.

Aba 2 — Turnos & AUC:

Últimos 12 turnos (T#, Evento, Fresh In, Cache Read, Total In, Δ In, Modelo).

Top ferramentas por AUC e Top 5 maiores injeções (toolName, target, Δ tokens, AUC) da sessão ativa.

5. Plano de Arquivos e Micro-Commits
feat(storage): add node:sqlite read-only WAL snapshot driver — src/storage/node-sqlite.ts + testes determinísticos.

feat(sidecar): add SidecarApp backend and AUX_PANE web UI — src/sidecar/main.ts, src/sidecar/index.html, src/sidecar/sidecar_sdk.d.ts.

feat(build): add plugin bundle and local installer script — scripts/install-plugin.ts, atualização de package.json (build:plugin, install:plugin).

6. Critérios de Aceite (Gate de Verificação)
bun run typecheck passa com 0 erros (strict + noUncheckedIndexedAccess).

bun test passa 100% sem SKIP (incluindo testes de seleção de sessão por workspace e cálculo de TTL/zonas).

bun run build:plugin gera dist/plugin/sidecars/monitor/main.mjs válido em ESM mantendo sidecar_sdk e node:sqlite como imports externos.

Smoke test no Antigravity App:

Plugin reconhecido após ativação em ~/.gemini/config/config.json.

Abre pelo menu ⋮ → Extensions no AUX_PANE herdando o tema do App.

Atualiza ao vivo durante turnos reais sem erros em ~/.gemini/antigravity/sidecar_data/antigravity-context-inspector/monitor/logs/.