export function formatMainHelp(): string {
  return `Uso: agy-ctx <comando> [opções]

Comandos:
  workspaces                                      Lista workspaces e quantidade de sessões
  sessions [--workspace <filtro>] [--last 10]     Lista sessões filtradas com resumo de tokens
  inspect <conversation_id|prefixo> [--mine] [--subagents|--tree] [--expand-inline-scripts]
                                                  Curva detalhada, Pareto, janela, higiene, subagentes e scripts inline
  bundle <conversation_id|prefixo> [--single-file|--zip|--dir] [--to <caminho>] [--compact] [--no-climb]
                                                  Empacota dossiê forense completo da família (Pai + descendentes)
  context [conversation_id|prefixo]               Composição da janela de contexto ativa (/context)
  report [--workspace <filtro>] [--last 10]       Relatório consolidado de baseline
  models [--workspace <filtro>] [--min-turns 5]   Comparativo Orchestrator vs. Modelo Fixo
  ttl-curve [--model <texto>] [--workspace <filtro>] [--limit <n>]
                                                  Curva empírica de TTL do Prompt Cache
  mine [--sessions <id1,id2>] [--with-subagents] [--expand-inline-scripts] [--workspace <all|nome>] [--min-turns 5] [--days <N>] [--baseline-t0 <N>] [--domain-path <substr>]
                                                  Mineração empírica de padrões de uso (use help mine)
  watch [--interval 10] [--limit 5] [--max-idle 60] [--workspace <filtro>] [--sessions <id1,id2>] [--include-subagents] [--once]
                                                  Radar ao vivo multi-sessão no terminal
  doctor                                          Diagnostica instalações e bancos locais detectados
  help [comando]                                  Exibe ajuda geral ou contextual de um comando

Opções globais:
  --format md|json       Formato de saída (padrão: md)
  --data-dir <caminho>   Sobrescreve o diretório ~/.gemini/antigravity
  --include-subagents    Inclui subtrajetórias no filtro de sessões
  -h, --help             Exibe ajuda do comando`;
}

export function formatMineHelp(): string {
  return `Uso: agy-ctx mine [opções]

Mineração empírica offline de padrões de uso (ociosidade de prefixo/MCP, comandos,
co-edições, Passo 0 e placar de leituras na janela ativa).

Opções:
  --sessions <id1,id2,...>   Filtra IDs/prefixos específicos diretamente (ignora --days e --min-turns)
  --with-subagents           Com --sessions, expande filhos diretos e anexa Árvore de Subagentes & Rollup
  --expand-inline-scripts    Anexa drilldown GROUP BY de comandos em buckets inline (*:inline_script, ps:inventory)
  --workspace <all|nome>     Filtro case-insensitive por workspace (padrão: all)
  --min-turns <N>            Mínimo de turnos gen_metadata por sessão (padrão: 5)
  --days <N>                 Filtra sessões modificadas nos últimos N dias
  --baseline-t0 <N>          Sobrescreve o baseline T0 Fresh (padrão: mediana NO_WORKSPACE >=3 ou 19,822)
  --domain-path <substr>     Habilita bit HAS_DOMAIN_PATH para arquivos contendo <substr>
  --include-subagents        Inclui subtrajetórias com parentConversationId
  --data-dir <caminho>       Sobrescreve o diretório ~/.gemini/antigravity
  --format md|json           Formato de saída (padrão: md)
  -h, --help                 Exibe esta ajuda sem varrer a base`;
}

export function formatBundleHelp(): string {
  return `Uso: agy-ctx bundle <conversation_id|prefixo> [opções]

Empacota uma sessão e toda a sua família (sobe ao Pai raiz por padrão e inclui
todos os descendentes recursivos em ordem cronológica) de forma 100% read-only.

Nome determinístico (sem timestamp):
  agy-ctx-bundle-<rootShortId>

Modos de saída (mutuamente exclusivos; sem flag escreve no stdout):
  --single-file              Grava agy-ctx-bundle-<rootShortId>.md (ou .json com --format json)
  --zip                      Grava agy-ctx-bundle-<rootShortId>.zip (todos os .md + bundle.json)
  --dir                      Grava pasta agy-ctx-bundle-<rootShortId>/ (todos os .md + bundle.json)

Opções:
  --to <caminho>             Diretório de destino (padrão: .) ou caminho exato .md/.json/.zip
  --format md|json           Formato para stdout e --single-file (padrão: md)
  --compact                  Versão enxuta para chats de IA (JSON minificado; MD omite turnos NORMAL triviais)
  --no-climb                 Não sobe ao Pai raiz quando o ID informado for subagente
  --baseline-t0 <N>          Sobrescreve o baseline T0 Fresh para higiene/mine
  --domain-path <substr>     Habilita bit HAS_DOMAIN_PATH para arquivos contendo <substr>
  --data-dir <caminho>       Sobrescreve o diretório ~/.gemini/antigravity
  -h, --help                 Exibe esta ajuda`;
}

export function formatCommandHelp(command: string): string {
  const cmd = command.trim().toLowerCase();
  switch (cmd) {
    case "bundle":
      return formatBundleHelp();
    case "mine":
      return formatMineHelp();
    case "inspect":
      return `Uso: agy-ctx inspect <conversation_id|prefixo> [opções]

Inspeciona uma sessão em detalhe: resumo de tokens, Pareto de ferramentas,
maiores injeções (AUC), eventos relevantes e composição da janela de contexto.

Opções:
  --mine                     Anexa relatório de higiene e mineração da sessão
  --subagents, --tree        Expande filhos diretos e anexa Árvore de Subagentes & Rollup
  --expand-inline-scripts    Anexa drilldown GROUP BY e detalhe por turno de scripts inline
  --baseline-t0 <N>          Sobrescreve o baseline T0 Fresh (usado com --mine)
  --domain-path <substr>     Habilita bit HAS_DOMAIN_PATH (usado com --mine)
  --format md|json           Formato de saída (padrão: md)
  --data-dir <caminho>       Sobrescreve o diretório ~/.gemini/antigravity
  -h, --help                 Exibe esta ajuda`;
    case "context":
      return `Uso: agy-ctx context [conversation_id|prefixo] [opções]

Exibe a composição da janela de contexto ativa (/context) para a sessão informada
ou para a sessão mais recente que satisfaça o filtro.

Opções:
  --workspace <filtro>       Filtro case-insensitive de workspace (quando ID omitido)
  --include-subagents        Inclui subtrajetórias ao selecionar a sessão mais recente
  --format md|json           Formato de saída (padrão: md)
  --data-dir <caminho>       Sobrescreve o diretório ~/.gemini/antigravity
  -h, --help                 Exibe esta ajuda`;
    case "workspaces":
      return `Uso: agy-ctx workspaces [opções]

Lista todos os workspaces detectados em conversation_summaries.db e o total de sessões.

Opções:
  --format md|json           Formato de saída (padrão: md)
  --data-dir <caminho>       Sobrescreve o diretório ~/.gemini/antigravity
  -h, --help                 Exibe esta ajuda`;
    case "sessions":
    case "report":
      return `Uso: agy-ctx ${cmd} [opções]

Gera relatório consolidado de baseline das sessões mais recentes filtradas.

Opções:
  --workspace <filtro>       Filtro case-insensitive por workspace
  --last <N>, --limit <N>    Quantidade máxima de sessões (padrão: 10)
  --include-subagents        Inclui subtrajetórias no filtro
  --format md|json           Formato de saída (padrão: md)
  --data-dir <caminho>       Sobrescreve o diretório ~/.gemini/antigravity
  -h, --help                 Exibe esta ajuda`;
    case "models":
      return `Uso: agy-ctx models [opções]

Compara desempenho e custo de cache entre Orchestrator e modelos fixos.

Opções:
  --workspace <filtro>       Filtro case-insensitive por workspace
  --min-turns <N>            Mínimo de turnos por sessão (padrão: 5)
  --last <N>, --limit <N>    Limita a quantidade de sessões varridas
  --include-subagents        Inclui subtrajetórias no filtro
  --format md|json           Formato de saída (padrão: md)
  --data-dir <caminho>       Sobrescreve o diretório ~/.gemini/antigravity
  -h, --help                 Exibe esta ajuda`;
    case "ttl-curve":
      return `Uso: agy-ctx ttl-curve [opções]

Calcula a curva empírica de retenção do Prompt Cache por faixa de ociosidade
(estratificada em < 200k vs. >= 200k tokens).

Opções:
  --model <texto>            Filtra transições por trecho do nome/ID do modelo
  --workspace <filtro>       Filtro case-insensitive por workspace
  --limit <N>                Limita o número de sessões varridas
  --include-subagents        Inclui subtrajetórias no filtro
  --format md|json           Formato de saída (padrão: md)
  --data-dir <caminho>       Sobrescreve o diretório ~/.gemini/antigravity
  -h, --help                 Exibe esta ajuda`;
    case "watch":
      return `Uso: agy-ctx watch [opções]

Radar ao vivo multi-sessão no terminal (somente leitura via snapshot WAL).

Opções:
  --interval <seg>           Intervalo de atualização em segundos (padrão: 10)
  --limit <N>                Máximo de sessões exibidas (padrão: 5)
  --max-idle <min>           Oculta sessões ociosas acima de N minutos (padrão: 60; 0 desativa)
  --workspace <filtro>       Filtro case-insensitive por workspace
  --sessions <id1,id2,...>   Monitora IDs/prefixos específicos
  --include-subagents        Inclui subtrajetórias com parentConversationId
  --once                     Executa uma única varredura e encerra
  --data-dir <caminho>       Sobrescreve o diretório ~/.gemini/antigravity
  -h, --help                 Exibe esta ajuda`;
    case "doctor":
      return `Uso: agy-ctx doctor [opções]

Diagnostica candidatos de instalação do Antigravity, presença de
conversation_summaries.db e quantidade de sessões .db legíveis.

Opções:
  --format md|json           Formato de saída (padrão: md)
  --data-dir <caminho>       Sobrescreve o diretório ~/.gemini/antigravity
  -h, --help                 Exibe esta ajuda`;
    default:
      return formatMainHelp();
  }
}
