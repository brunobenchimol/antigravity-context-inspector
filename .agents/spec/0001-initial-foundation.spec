Especificação enxuta para abrir o repositório no GitHub no modelo Spec-Driven Development (SDD), mantendo compatibilidade futura com plugin sidecar (agy-node / Node 24.x):1. Objetivo e Restrições de ArquiteturaEscopo v0.1: CLI forense 100% offline e read-only para perfilar consumo de tokens, saúde de Prompt Cache e custo quadrático por ferramenta/arquivo nas sessões locais do Antigravity App 2.x, agnóstico de projeto.Zero dependências de runtime: TypeScript (ESM puro), sem pacotes npm em produção.Segurança de acesso: abertura exclusiva com ?mode=ro&immutable=1 (ou cópia temporária quando houver -wal ativo), nunca escrevendo em ~/.gemini/antigravity/.Modularidade: arquivos-fonte ≤ 500 linhas; separação rígida entre src/core/ (puro, sem I/O) e src/storage/ (bun:sqlite no CLI hoje; node:sqlite no sidecar amanhã).2. Contrato de Dados (Validado no Antigravity 2.x)Índice de sessões (conversation_summaries.db):conversation_summaries: conversation_id, title, workspace_uris (JSON array para filtro --workspace), step_count, last_modified_time, parent_conversation_id.conversation_parents: vínculo pai → subagente (parent_id → conversation_id).Telemetria por turno (conversations/<id>.db → gen_metadata):f2 (raiz) e f1.f20["last_step_index"]: vínculo com os índices de steps.f1.f4.f2: Fresh / Uncached Input Tokens.f1.f4.f5: Prompt Cache Read Tokens.f1.f4.f3: Total Output (f9 Thinking + f10 Reply).f1.f9.f10: f1 contexto estimado / f4 limite da janela.f1.f11 / f1.f12: latência total e TTFT.f1.f19 / f1.f21: identificador e nome do modelo.Ações e payloads (conversations/<id>.db → steps):step_type = 132: chamadas e retornos de ferramenta (extração de call_id, nome da ferramenta, argumentos JSON e tamanho em bytes do payload).step_type = 15: resposta do modelo (pareamento com gen_metadata).Demais step_type (14, 17, 101, ou futuros): registrados sem falha de parsing.3. Métricas Forenses Obrigatórias (Saída da v0.1)Baseline Turno 0 (Fixed Overhead): fresh_input no gen_metadata[0] e divergência frente à estimativa interna (f9.f10.f1).Curva de Contexto & Prompt Cache: total_input[t] = fresh[t] + cache_read[t], taxa global de Cache Hit, contagem e localização exata de Cache Busts (queda abrupta em cache_read com salto em fresh_input) e Compactações (queda líquida de total_input > 5.000 tokens entre turnos consecutivos).Pareto por Ferramenta e Alvo (Área sob a Curva): para cada janela entre gen_metadata[t-1] e gen_metadata[t], atribui o delta de contexto (Δ_t) proporcionalmente ao peso dos steps (step_type = 132) executados no intervalo, multiplicado pelos turnos restantes até a próxima compactação ou fim da sessão:$$\text{Custo Quadrático Estimado} = \Delta_t \times \text{turnos\_restantes}$$Custo de Subagentes: agregação opcional via conversation_parents mostrando o custo isolado de cada subtrajetória.Faixa de Long-Context: contagem de turnos operando acima de 200k tokens.4. Superfície do CLI (agy-ctx)Plaintextagy-ctx workspaces                              # Lista workspaces encontrados e qtd de sessões
agy-ctx sessions --workspace <filtro> --last 10 # Lista as últimas N sessões com totais e cache %
agy-ctx inspect <conversation_id>               # Curva turno-a-turno + Top 10 injeções de contexto
agy-ctx report --workspace <filtro> --last 10 --format md|json  # Relatório consolidado de baseline
5. Estrutura de Diretórios e TestesPlaintextantigravity-context-inspector/
├── SPEC.md
├── package.json
├── tsconfig.json
├── src/
│   ├── core/
│   │   ├── protobuf.ts       # Wire decoder puro (varint, packed varints, length-delimited)
│   │   ├── gen-metadata.ts   # Extração de tokens, cache, modelo, latência
│   │   ├── steps.ts          # Extração de tool name, args JSON e tamanho de step_type=132
│   │   └── analyzer.ts       # Curva, cache busts, compactações, Pareto e AUC
│   ├── storage/
│   │   ├── driver.ts         # Interface ReadOnlyDb
│   │   ├── bun-sqlite.ts     # Implementação CLI (WSL2/Bun)
│   │   └── discovery.ts      # Resolução automática de ~/.gemini/antigravity (WSL2/Win/Linux)
│   └── cli/
│       ├── index.ts          # Roteamento de subcomandos
│       └── formatters.ts     # Saída Markdown e JSON
└── tests/
    ├── protobuf.test.ts      # Testes unitários determinísticos (sem SKIP)
    └── analyzer.test.ts      # Cenários de cache bust, compactação e custo quadrático
