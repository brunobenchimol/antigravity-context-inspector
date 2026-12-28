# 0015 — Títulos de Tarefa de Subagentes (`taskTitle`) junto ao `role`

Especificação SDD para recuperar e exibir o título descritivo da tarefa (`taskTitle`, campo `Role` passado ao `invoke_subagent`) junto ao tipo/agente (`agentName` / `role`), desambiguando múltiplos subagentes homônimos em todas as superfícies do CLI e da Sidecar UI.

---

## 1. Motivação e Achado Empírico

Quando um agente pai executa *fan-out* de múltiplos subagentes do mesmo tipo (`TypeName`, ex.: `worker_agent`, `research`), o registro em `conversation_summaries.title` permanece vazio (`""`). Como resultado, as visualizações anteriores exibiam apenas `[<role>]`, tornando filhos paralelos indistinguíveis entre si e gerando `(sem título)` na inspeção direta de um filho (`inspect <ID_FILHO>`).

Em sondagem *read-only* sobre uma base real (301 subagentes analisados), três fontes armazenam o par `(agentName, taskTitle)` com correspondência 1:1:

1. **Fonte primária (zero I/O adicional) — `conversation_summaries.raw_summary`:**
   * Submensagem protobuf `f17.f8`:
     * `f17.f8.f1`: `agentName` (`TypeName`, ex.: `worker_agent`, `research`) — presente em 301/301 subagentes (100%);
     * `f17.f8.f2`: `taskTitle` (`Role`, ex.: `Worker Phase 1`, `Worker Phase 2 - Slice 01`) — presente em 301/301 subagentes (100%);
     * `conversation_summaries.title` estava vazio em 301/301 subagentes (0%).
2. **Fonte secundária direta no filho (sem varrer outras sessões) — `<child_id>.db` → `trajectory_metadata_blob.data`:**
   * Mesma submensagem protobuf `f8` (`f8.f1` = `agentName`, `f8.f2` = `taskTitle`);
   * `steps[0]` (`step_type = 101`) também contém os argumentos JSON serializados (`"Role"`, `"TypeName"`).
3. **Fonte terciária (fallback opcional via pai) — `<parent_id>.db` → `steps` (`step_type = 132`, `toolName = "invoke_subagent"`):**
   * Argumentos JSON contêm `Role` (`taskTitle`) e `TypeName` (`agentName`);
   * Retorno textual (`exec.f2.f1`) contém `"conversationId": "<child_uuid>"`.

---

## 2. Invariantes Obrigatórias

* **Spec-First:** especificação registrada em `.agents/spec/0015-subagent-task-titles.spec` antes da implementação.
* **Zero dependências externas de runtime:** `src/core/subagent-labels.ts` importa apenas `./protobuf.ts`; `dist/plugin/sidecars/monitor/main.mjs` importa exclusivamente `node:*` e `sidecar_sdk`.
* **Leitura 100% *read-only* via snapshot WAL isolado:** nenhum acesso direto a `.db` ativo sem snapshot em `ANTIGRAVITY_EXECUTABLE_DATA_DIR` / `os.tmpdir()`.
* **Ferramenta 100% genérica:** sem caminhos absolutos locais ou nomes de casos privados em código, SPEC, testes ou README.
* **Teto modular (`≤ 500` linhas por arquivo):** toda lógica de extração, normalização, formatação e truncamento seguro centralizada em `src/core/subagent-labels.ts`.
* **Núcleo único (`src/core/`):** CLI (`inspect`, `mine`) e Sidecar UI (`Live`, `Subagents`, `Mine`) compartilham exatamente as mesmas regras de precedência e rótulo.
* **Versão de desenvolvimento:** ciclo `1.4.3-dev` em `package.json`.

---

## 3. Precedência e Regra de Formatação (`src/core/subagent-labels.ts`)

### 3.1 Precedência de Resolução

1. `taskTitle`:
   * `summary.taskTitle` (extraído de `conversation_summaries.raw_summary` → `f17.f8.f2`);
   * `raw.subagentMeta.taskTitle` (extraído de `trajectory_metadata_blob.data` → `f8.f2` no próprio `.db` do filho);
   * Fallback opcional via `invoke_subagent` no pai (`Role` associado ao `conversationId` retornado);
   * `summary.title` quando não for placeholder (`""`, `"(sem título)"`, `"(direto do .db)"`), não for redundante com `conversationId`/`shortId` e não for igual ao `role`.
2. `role` (`agentName`):
   * `summary.agentName` (coluna `agent_name`, fallback `raw_summary.f17.f8.f1`);
   * `genTurns[].subagentType`;
   * `raw.subagentMeta.agentName` (de `trajectory_metadata_blob.data` → `f8.f1`);
   * Fallback opcional via `invoke_subagent` no pai (`TypeName`).

### 3.2 Regra Canônica de Exibição (`formatSubagentLabel`)

* Normaliza `role` removendo espaços e colchetes externos (`[research]` → `research`).
* Normaliza `taskTitle` colapsando quebras de linha e espaços duplicados; zera se for vazio, placeholder, igual a `conversationId`/`shortId`, ou igual ao `role` (*case-insensitive*, sem colchetes).
* Saída:
  * Quando `taskTitle` existe e difere de `role`: **`<taskTitle> [<role>]`** (ex.: `Worker Phase 2 - Slice 01 [worker_agent]`);
  * Quando apenas `taskTitle` existe: **`<taskTitle>`**;
  * Quando apenas `role` existe (sem `taskTitle` ou `taskTitle === role`): **`[<role>]`** (nunca duplica `[role] [role]`);
  * Nunca produzir `(sem título)` quando houver `taskTitle` ou `role`;
  * Nunca produzir duplicação `id — id` nos cabeçalhos ou pílulas.

### 3.3 Política de Não-Truncamento do Sufixo Discriminante

* Quando um título de tarefa precisar caber em coluna tabular estreita (`Markdown`), `truncateSubagentLabel(taskTitle, role, maxLen)` aplica limite amplo (padrão `72` caracteres para árvore de subagentes e placar do `mine`) e, caso exceda o teto, trunca **apenas o miolo** do `taskTitle` com `…`, preservando o início, o **sufixo discriminante** (ex.: `Phase 1`, `Slice 01`, `Phase 3`) e a tag `[<role>]`.
* Na Sidecar UI (`Subagents (N)`), o `taskTitle` é exibido em destaque com quebra limpa ou truncamento intermediário que prioriza visibilidade do sufixo discriminante, seguido da tag `[role]` discreta (`muted`) e tooltip completo (`title`).

---

## 4. Integração nas 6 Superfícies

1. **CLI `inspect <PARENT> --subagents` e `mine --with-subagents` (Árvore de Subagentes):**
   * Coluna `Título` exibe `<taskTitle> [<role>]` preservando o sufixo discriminante.
2. **CLI `inspect <ID_FILHO>` direto:**
   * Cabeçalho exibe `# Sessão <shortId> — <taskTitle> [<role>]` (sem `(sem título)`).
3. **CLI `mine --with-subagents` (Tabela 5 — Placar por Sessão):**
   * Linhas filhas exibem `↳ <shortId> <taskTitle> [<role>]` (ou fallback `[<role>]`), preservando o sufixo discriminante.
4. **Sidecar UI — Árvore `Subagents (N)` e pílula de foco (`src/sidecar/subagents-ui.js`):**
   * Linhas filhas destacam `taskTitle` + `[role]` discreto/secundário com tooltip completo;
   * Pílula de foco (`↳ <shortId> <taskTitle>`) exibe o título da tarefa e `[role]` no texto/tooltip.
5. **Sidecar UI — Cabeçalho `Live` (`src/sidecar/client.js`):**
   * Exibe `<shortId> — <taskTitle> [<role>]` (sem nunca repetir `id — id`).
6. **Sidecar UI — Aba `Mine` (`src/sidecar/mine-api.ts`, `src/sidecar/mine-render.js`, `src/sidecar/mine-ui.js`):**
   * Pílula `Current`, subtexto do KPI `Sessions / Turns` e linhas filhas do `Session Scoreboard` (com `+ Subagents`) exibem o mesmo rótulo `<taskTitle> [<role>]`.

---

## 5. Plano de Testes (`tests/subagent-labels.test.ts`)

1. Extração protobuf de `raw_summary` (`f17.f8.f1`, `f17.f8.f2`) e `trajectory_metadata_blob` (`f8.f1`, `f8.f2`).
2. Múltiplos subagentes homônimos com `taskTitle` distintos vinculados 1:1 aos respectivos IDs.
3. Fallback sem `taskTitle` (`[research]`) e quando `taskTitle === role` (sem `[worker] [worker]`).
4. Fallback opcional de mapeamento via `invoke_subagent` no pai (`Role` + `TypeName` → `conversationId`).
5. Cabeçalho `formatSessionInspectMd` de filho direto com `taskTitle [role]` (zero `(sem título)`).
6. Preservação do sufixo discriminante em `truncateSubagentLabel` para títulos extensos.
