# Antigravity Context Inspector

Ferramenta local de observabilidade e auditoria forense para sessões do **Google Antigravity App (2.x)**. Combina um **CLI forense offline** (análise em lote de sessões, comparativo Orchestrator vs. Modelo Fixo e Pareto de AUC) com uma **UI Extension / Sidecar nativa** (`AUX_PANE`) executada dentro do próprio Antigravity App.

---

## Garantias de Segurança e Arquitetura

* **Zero dependências de runtime no plugin:** o sidecar é empacotado em um único `main.mjs` auditável e roda no runtime Node.js embutido do Antigravity usando apenas módulos nativos (`node:sqlite`, `node:fs`) e o `sidecar_sdk` oficial. Nenhum `node_modules` é instalado no host.
* **Zero rede e zero telemetria:** nenhuma requisição externa, nenhum CDN no HTML, nenhum uso de OAuth ou CDP (`--remote-debugging-port`).
* **Acesso estritamente *read-only* e sem *lock*:** o sidecar nunca abre diretamente os bancos ativos em `~/.gemini/antigravity/conversations/*.db`. A cada ciclo de leitura, copia o snapshot (`.db`, `-wal` e `-shm`) para `ANTIGRAVITY_EXECUTABLE_DATA_DIR` e abre apenas a cópia em modo `readOnly: true`.
* **Núcleo único (`src/core/`):** o decodificador protobuf 64-bit, o detector de *Cache Bust* / *Model Switch* e o cálculo de AUC são compartilhados entre o CLI e o Sidecar.

---

## Instalação do Plugin (Sidecar Nativo no Antigravity App)

### Instalação rápida em 1 frase (direto no Antigravity App)

**Via GitHub Release (não exige Bun nem Node.js instalados):**
> Instale o plugin `antigravity-context-inspector` a partir da última release de `https://github.com/brunobenchimol/antigravity-context-inspector`, valide o arquivo `SHA256SUMS.txt`, extraia o `.zip` em `~/.gemini/config/plugins/antigravity-context-inspector/` e me mostre o diff antes de habilitar o sidecar no `config.json`.

**Via código-fonte (`git clone` — inclui o CLI forense):**
> Clone `https://github.com/brunobenchimol/antigravity-context-inspector`, rode `bun run typecheck && bun test && bun run install:plugin` e me peça confirmação antes de habilitar o sidecar no `config.json`.


### 1. Pré-requisitos de build
* [Bun](https://bun.sh/) instalado no ambiente de desenvolvimento (WSL2, Linux, macOS ou Windows).
* Google Antigravity App 2.22+ com suporte a UI Extensions.

### 2. Validar e instalar
No diretório do repositório:

```bash
bun run typecheck && bun test
bun run install:plugin
```

O instalador detecta automaticamente o sistema operacional. Em ambientes **WSL2**, ele sonda simultaneamente o diretório `.gemini` do Windows e o do Linux, exibe a contagem de sessões (`.db`) de cada um e pergunta interativamente em qual destino instalar.

Também é possível informar o destino diretamente:

```bash
bun run install:plugin -- --target /caminho/para/.gemini
```

### 3. Ativação manual (Opt-in)
O instalador não altera automaticamente suas configurações globais. Adicione o bloco abaixo ao arquivo `~/.gemini/config/config.json` (no Windows: `%USERPROFILE%\.gemini\config\config.json`):

```json
{
  "sidecars": {
    "antigravity-context-inspector/monitor": {
      "enabled": true
    }
  }
}
```

Reinicie o Antigravity App e abra o painel em **⋮ → Plugins → Context Inspector**.

> **Logs de diagnóstico do Sidecar:** `~/.gemini/antigravity/sidecar_data/antigravity-context-inspector/monitor/logs/`

---

## CLI Forense (Auditoria Offline)

Para análise histórica entre sessões e validação de experimentos de engenharia de contexto:

```bash
# Verifica caminhos descobertos e integridade dos bancos locais
bun run dev doctor

# Lista workspaces encontrados nas sessões
bun run dev workspaces

# Relatório agregado das últimas sessões (padrão ou filtrado por workspace)
bun run dev report --limit 10
bun run dev report --workspace <project>

# Autópsia detalhada turno a turno + composição da janela de contexto de uma sessão
bun run dev inspect <conversation_id>
bun run dev inspect <conversation_id> --mine         # anexa seção Higiene & Mineração da Sessão
bun run dev inspect <conversation_id> --subagents    # (alias --tree) anexa Árvore de Subagentes & Rollup (com Out Thk/Rep)
bun run dev inspect <conversation_id> --expand-inline-scripts  # anexa Drilldown de Scripts Inline (GROUP BY + detalhe por turno)

# Composição detalhada da janela de contexto ativa (estilo /context; sem ID usa a sessão mais recente)
bun run dev context [conversation_id]
bun run dev context --workspace <project>

# Comparativo Orchestrator (Multi-Modelo) vs. Modelo Fixo pareado por faixa (<200k vs. >=200k)
bun run dev models
bun run dev models --workspace <project>

# Curva empírica de sobrevivência do Prompt Cache por janela de inatividade (<200k vs. >=200k)
bun run dev ttl-curve
bun run dev ttl-curve --model hydrogen --workspace <project> --limit 50

# Mineração empírica de padrões de uso (ociosidade de prefixo/MCP, comandos, co-edições, Passo 0 e Tabela 5)
bun run dev mine --help
bun run dev mine --workspace <project> --min-turns 5 --days 30 --domain-path /cases/
bun run dev mine --sessions <id1,id2>
bun run dev mine --sessions <id1> --with-subagents   # expande filhos diretos e anexa Árvore & Rollup
bun run dev mine --days 7 --expand-inline-scripts    # anexa Drilldown de Scripts Inline (GROUP BY multi-sessão)

# Radar ao vivo multi-sessão no terminal (baixo I/O com cache por assinatura .db/-wal)
bun run dev watch
bun run dev watch --interval 15 --limit 3 --max-idle 60 --workspace <project>
bun run dev watch --max-idle 0 --once
bun run dev watch --sessions <id1,id2> --once
```

---

## Dicionário de Métricas (Interface do Monitor)

A interface do Sidecar é padronizada em inglês para alinhar com os termos técnicos de LLMs e do Antigravity (polling leve a cada `5s` com cache em memória por assinatura `.db`/`-wal` e relógio local de TTL em `1s`). Abaixo está a referência de cada indicador exibido nas 4 abas: **Live**, **Turns & AUC**, **Mine** e **TTL Curve**:

### Aba `Live`

| Termo na UI | Significado |
| :--- | :--- |
| **Cabeçalho & `↻ Refresh` Global + `Auto`** | O botão compacto **`↻ Refresh`** no cabeçalho (ao lado da versão/relógio) unifica a atualização em todas as abas: em `Live` e `Turns & AUC`, atualiza `/api/state` e recarrega em paralelo (`forceRefresh: true`) apenas os accordions atualmente abertos (`Subagents`, `Context Breakdown`, `Session Hygiene`); em `Mine`, re-executa a mineração (`POST /api/mine` com `forceRefresh: true`); em `TTL Curve`, re-executa a varredura da curva TTL. Ao lado dele, o toggle **`Auto`** (ligado por padrão, persistido em `localStorage`) arma uma contagem regressiva de **30s** (`↻ Refresh · <N>s`) quando algum accordion aberto fica desatualizado, executando *throttle* sem reset em rajadas, pausando quando oculto ou em `Mine`/`TTL Curve` e disparando `forceRefresh: false` no ciclo automático; desligar **`Auto`** mantém o aviso manual (`New turns` / `Updates`). |
| **Seletor de Sessão & `Workspace: · Model`** | O seletor lista apenas conversas raiz (exibindo `· N sub` quando houver subagentes) e permanece ancorado na raiz mesmo durante *drilldown* em um subagente. Abaixo dele, exibe o workspace detectado e o `primaryModel` da sessão em foco. |
| **Subagents (N)** *(ancorado, sob demanda)* | Pill accordion logo abaixo de `Workspace:` (visível em `Live` e `Turns & AUC`, oculto em `TTL Curve`, fechado por padrão). Ao expandir, chama `POST /api/subagent-tree` (cache LRU de 10 raízes por assinatura WAL combinada) e exibe grade **4×1** (responsiva 2×2) de **Rollup** (`Parent Peak`, `Max Child Peak`, `Subagents Fresh / Cache`, `Combined Fresh / Cache`), linha `MCP / Writes / Err` + `Sub Out (% thk)` (com tooltip completo `Children` / `Combined` de `Thinking` e `Reply`) e lista clicável cronológica (`ID`, `Parent` / `[agentName]`, modelo, `turns`, `peak`, `duration`, tags `ERR`/`MCP`/`W`, com `Output / Thinking / Reply` no tooltip). Clicar em qualquer nó alterna o foco preservando o estado aberto/fechado de `Context Breakdown` e `Session Hygiene` dentro da mesma família e exibe `↳ <shortId> [agentName]` + **`← Parent`** para retorno imediato. |
| **Context Bar & Zones** | Ocupação atual da janela de contexto em relação ao limite do modelo:<br>• **`HEALTHY`** (`< 160k`): faixa segura.<br>• **`NEAR 200K`** (`160k–199k`): aproximação da troca de faixa.<br>• **`LONG-CTX ≥200K`** (`200k–299k`): faixa de contexto longo (maior consumo de cota).<br>• **`EVICTION ≥300K`** (`≥ 300k`): zona crítica com maior risco de despejo de cache (*eviction*). |
| **Context Breakdown** *(sob demanda)* | Accordion colapsável dentro do card de Contexto (fechado por padrão; nunca roda no polling de 5s). Ao expandir, chama `POST /api/context-breakdown` (cache em memória por assinatura `.db`/`-wal`) e exibe barra empilhada, **Fixed Overhead** (`System`, `Tools`, `Rules`, `Skills`, `Subagents`, `Plugins`, `MCP`), **Dynamic Window** ordenado dos maiores vilões para os menores, **Top Duplicate Reads** (top 5 arquivos relidos) e modo (`snapshot` vs `fallback`). Colapsa ao trocar de conversa raiz, preserva estado aberto/fechado ao navegar entre pai ↔ subagentes da mesma família (recarregando se aberto) e exibe `New turns available · Refresh` sem recálculo automático caso cheguem novos turnos enquanto aberto. |
| **Prompt Cache TTL (5 min idle)** | Cronômetro regressivo de **inatividade entre turnos** (não é o tempo total da sessão). Cada nova mensagem ou chamada de ferramenta zera o relógio para `05:00`. Se atingir `00:00` (`EXPIRED`), o próximo turno paga reidratação (*Fresh Input*) e volta a aquecer o cache. *(Diferente das janelas de renovação de cota de 5 horas / 7 dias do Antigravity.)* |
| **Active Model** | Modelo utilizado no último turno registrado da sessão. |
| **Switches (`X cold`)** | Quantidade de trocas de modelo dentro da mesma conversa (comum ao usar Orchestrator). **`cold`** indica quantas dessas trocas perderam o cache e forçaram o reprocessamento do histórico como *Fresh Input*. |
| **Cache Hit (Global / Last)** | Percentual de tokens de entrada servidos a partir do *Prompt Cache*: acumulado da sessão inteira (`Global`) vs. turno mais recente (`Last`). |
| **Busts (`X TTL`)** | Eventos de **Cache Bust** (perda abrupta de cache exigindo reprocessamento completo). **`TTL`** indica quantos ocorreram por pausa superior a 5 minutos; os demais ocorrem por troca de modelo, mutação no prefixo ou *eviction* sob contexto alto. |
| **Total Input (`Fresh` \| `Cache`)** | Soma acumulada de tokens enviados ao modelo ao longo de todos os turnos da sessão, quebrada entre tokens cobrados integralmente (`Fresh`) e tokens lidos em cache (`Cache`). |
| **Turns / Output** | Total de turnos de geração (`gen_metadata`) e quebra exata de tokens de saída gerados pelo modelo (`Output: total (Thk X · % | Rep Y)` baseada nos campos protobuf `f9`/`f10`, com totais exatos no tooltip). |
| **Active Sessions (≤60m)** | Radar clicável exibindo até 5 sessões ativas na última hora (`Session`, `Context`, `TTL`, `Cache`). Clicar em uma linha fixa imediatamente aquela conversa no monitor superior (sincronizado com o seletor). |

### Aba `Turns & AUC`

| Termo na UI | Significado |
| :--- | :--- |
| **`Last 12` \| `Events Only`** | Alterna a tabela de turnos entre os últimos 12 turnos em ordem reversa (`Last 12`) ou apenas turnos com eventos relevantes (`t.event !== "NORMAL"`, como `CACHE_BUST`, `CACHE_BUST_TTL`, `MODEL_SWITCH` e `COMPACTION`). |
| **Session Hygiene** *(sob demanda)* | Accordion colapsável no topo da aba `Turns & AUC` (fechado por padrão; nunca roda no polling de 5s nem em `Mine`/`TTL Curve`). Ao expandir, chama `POST /api/session-hygiene` (cache LRU de 10 sessões por assinatura `.db`/`-wal` + `domainPath`) e exibe badges de diagnóstico (`OK` / `WARN` / `HIGH`), **Identity & Prefix** (perfil, `T0 Fresh` vs. `Baseline`, `MCP calls`, `Idle T0 Est.`), **Step 0 (`T1–T3`)** (subagente vs. sonda implícita, `Early Read AUC` e top 5 arquivos), **Commands & Writes** (top 5 comandos normalizados, `% inline script`, atalho **`Drilldown in Mine →`** que abre a aba `Mine` em modo `Current` com o breakdown de scripts inline já expandido, cadeias `A → B`, top 5 arquivos editados e resumo único/duplicado da janela ativa). Colapsa ao trocar de conversa raiz, preserva estado aberto/fechado ao navegar entre pai ↔ subagentes da mesma família (recarregando se aberto) e exibe `New turns available · Refresh` sem recálculo automático caso cheguem novos turnos enquanto aberto. |
| **T#** | Índice sequencial do turno na sessão. |
| **Event** | Classificação do turno (`NORMAL`, `CACHE_BUST`, `MODEL_SWITCH`, `COMPACTION`, etc.). |
| **Fresh / Cache** | Tokens de entrada não cacheados (`Fresh`) e servidos do cache (`Cache`) naquele turno específico. |
| **Δ / Δ In** | Crescimento líquido da janela de contexto (em tokens) atribuído àquele turno ou ferramenta. |
| **Out** | Tokens de saída gerados naquele turno e percentual de raciocínio (`total · %t`), com detalhamento exato de `Thinking` vs. `Reply` no tooltip. |
| **AUC** | **Area Under the Curve (Custo Quadrático):** `tokens injetados × turnos restantes na sessão`. Como o histórico inteiro é reenviado a cada novo turno, ler um arquivo grande no turno 2 custa ordens de grandeza a mais do que lê-lo perto do fim da sessão. |
| **Top 10 Tools (AUC)** | Ranking das ferramentas (`read_file`, `run_command`, `edit_file`, etc.) que mais geraram tráfego acumulado na sessão. |
| **Top 10 Injections** | Os 10 eventos individuais (arquivo ou comando) com maior custo quadrático (`AUC`) na sessão atual. |

### Aba `Mine` (Sob Demanda — 3ª Aba, Antes de `TTL Curve`)

| Termo na UI | Significado |
| :--- | :--- |
| **Carregamento sob demanda & Cache LRU** | Nunca executa no startup nem no polling de 5s, e o timer `Auto` de 30s permanece inativo nesta aba. Na primeira abertura direta dispara automaticamente `POST /api/mine` com o padrão **`5d`**, `All Workspaces` e `Subagents: OFF`, mantendo o resultado em memória (cache LRU de 8 entradas chaveado por filtro + assinatura WAL) e atualizando via **`Run Mine`** ou **`↻ Refresh`** global (`forceRefresh: true`). |
| **Escopo (`Current` \| `3d` \| `5d` \| `7d` \| `14d`) + `Workspace` + `Subagents`** | Alterna entre a janela de dias (com `minTurns: 5` e filtro por `Workspace` populado com os workspaces da janela) e o escopo **`Current`** (que executa sobre a sessão em foco com `minTurns: 1`, suportando sessões curtas de 1–4 turnos). O toggle **`Subagents`** (`OFF` por padrão) inclui filhos diretos na mineração. |
| **KPI Strip (4×1)** | Resumo imediato de `Sessions / Turns`, `Idle T0 Tax` (Fresh / Cache estimado), `Inline Script Share` (`%` e `inline / total cmds`) e `Duplicate Reads` (contagem e tokens estimados). |
| **Top 12 Commands & Inline Scripts Breakdown** | Exibe os 12 buckets de `run_command` com maior AUC (`Sess`, `Calls`, `Err`, `Δ`, `AUC`) e o painel expansível **`Inline Scripts Breakdown`** (acionável pelo botão ou clicando em qualquer linha de bucket `*:inline_script` / `ps:inventory`), mostrando o **`GROUP BY`** por subcategoria (`eval:js_ts`, `eval:python`, `ps:*`, etc.) e, no escopo **`Current`**, a tabela **`Per-Turn Detail`** (`T#` alinhado a `Top 10 Injections`). Inclui ainda sub-bloco colapsável **`Repetitive Chains`** quando houver cadeias recorrentes. |
| **Session Scoreboard & Navegação Bidirecional** | Lista as sessões mineradas (`Session`, `Model`, `T`, `Ctx`, `Uniq / Dup`). Clicar em qualquer linha seleciona aquela sessão no seletor global e navega diretamente para **`Turns & AUC`**, fechando o loop bidirecional com o atalho **`Drilldown in Mine →`** presente em `Session Hygiene`. |
| **Accordions Secundários (`Prefix & Step 0` / `Hot Co-Edits`)** | Fechados por padrão; detalham a matriz `Workspace × Profile`, `Top Early Reads (T1–T3)` e pares de arquivos co-editados com recorrência. |

### Aba `TTL Curve` (Sob Demanda)

| Termo na UI | Significado |
| :--- | :--- |
| **Carregamento sob demanda** | Nunca executa varredura global no startup nem no polling de 5s; dispara `POST /api/ttl-curve` apenas ao abrir a aba pela primeira vez, alterar filtros ou clicar em **`↻ Refresh`** no cabeçalho (`forceRefresh`), reutilizando o cache WAL por assinatura. |
| **Filtros (`Model` / `Workspace`)** | Filtra as transições limpas por modelo e/ou workspace detectado nas sessões locais; o botão global **`↻ Refresh`** força a re-leitura dos bancos via snapshot WAL. |
| **`Context < 200k` / `Context >= 200k`** | Tabelas estratificadas nos 7 intervalos de pausa (`0-2m` até `>60m`) com contagem de amostras (`N`), **`Hit Rate`** (retenção `≥ 70%`), **`Median`** (retenção mediana) e destaque discreto **`[low sample]`** quando `N < 15`. |

---

## Estrutura do Projeto e Documentação

```text
antigravity-context-inspector/
├── .agents/spec/                     # Especificações SDD (0001, 0002...)
├── scripts/
│   └── install-plugin.ts             # Build ESM e instalador interativo multiplataforma
├── src/
│   ├── core/                         # Parser protobuf, gen_metadata, steps e analyzer (zero deps)
│   ├── storage/                      # Drivers SQLite read-only (bun:sqlite e node:sqlite + WAL)
│   ├── cli/                          # Comandos forenses offline
│   └── sidecar/                      # Backend SidecarApp, UI AUX_PANE e ícone SVG
└── tests/                            # Testes determinísticos (bun test)
```
