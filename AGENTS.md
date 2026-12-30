# AGENTS.md — Antigravity Context Inspector

Instruções operacionais para agentes atuando neste repositório. Mantenha este arquivo enxuto e carregue specs em `.agents/spec/` apenas quando a tarefa exigir.

---

## 1. Mapa do Repositório

```text
.agents/docs/        # Documentação viva de arquitetura e playbook de engenharia — carregar sob demanda
.agents/spec/        # Especificações SDD (leia apenas a SPEC relevante à tarefa)
scripts/             # Build ESM e instalador interativo multi-SO
src/core/            # Motores forenses puros — zero dependências externas
src/storage/         # Drivers SQLite read-only (bun:sqlite para CLI; node:sqlite + WAL para Sidecar)
src/cli/             # CLI forense offline, runners e formatadores
src/sidecar/         # Backend SidecarApp, estado/caches puros e UI AUX_PANE
tests/               # Testes determinísticos (bun test)
```

---

## 2. Invariantes Obrigatórias (Não Quebrar)

1. **Zero dependências de runtime no plugin:** `src/sidecar/main.ts` empacota para um único `main.mjs` ESM (`minify: false`) usando apenas módulos nativos `node:*` e `sidecar_sdk` (externos). Nunca introduzir `node_modules` no pacote distribuído.
2. **Zero rede e zero telemetria:** nenhuma chamada HTTP externa, nenhum CDN em `index.html`, nenhum uso de OAuth ou CDP (`--remote-debugging-port`).
3. **Acesso estritamente *read-only* e sem *lock*:** nunca abrir diretamente `conversations/*.db` ativos sem copiar o snapshot (`.db`, `-wal`, `-shm`) para `ANTIGRAVITY_EXECUTABLE_DATA_DIR` (ou `os.tmpdir()`) e abrir apenas a cópia com `readOnly: true`. Gravações em disco ocorrem somente na exportação explícita de bundles (CLI `bundle` / Sidecar `Export ▾`), com bloqueio estrito contra qualquer escrita dentro do `dataDir` do Antigravity.
4. **Núcleo único (`src/core/`):** não duplicar lógica de parser protobuf, detecção de *Cache Bust* / *Model Switch* ou cálculo de AUC entre CLI e Sidecar.
5. **Idioma e UI:** toda a interface do Sidecar (`index.html`, badges, tooltips) deve permanecer em **inglês**; variáveis CSS próprias devem usar prefixo `--ci-*` derivadas de `--foreground` para preservar contraste em Light e Dark mode.
6. **Opt-in explícito:** nunca modificar `~/.gemini/config/config.json` silenciosamente sem mostrar o bloco/diff e obter aprovação explícita do usuário.
7. **Testes independentes de `dist/`:** `bun test` deve passar em clone limpo (`rm -rf dist`) sem depender de artefatos pré-gerados (verificações de artefatos ficam no build/CI).

---

## 3. Padrões de Engenharia (SDD)

* **Spec-First:** novas funcionalidades ou mudanças arquiteturais exigem uma SPEC numerada em `.agents/spec/NNNN-nome.spec` aprovada antes da implementação.
* **Teto modular:** manter arquivos-fonte em **≤ 500 linhas**. Extrair lógica pura (como `src/sidecar/state.ts`) para viabilizar testes unitários sem acoplar ao runtime do host.
* **Versionamento em desenvolvimento (`-dev`):** ao abrir trabalho para uma próxima release `X.Y.Z`, atualizar `package.json` para `"X.Y.Z-dev"` para identificar builds de desenvolvimento na UI/CLI; remover `-dev` (`"X.Y.Z"`) apenas no commit final de release (`chore(release): bump version to X.Y.Z`) antes de criar a tag.
* **Instalação local multi-ambiente:** usar `bun run install:plugin -- --all` para sincronizar automaticamente todas as instalações locais detectadas do Antigravity durante validação e fechamento de release.
* **Micro-commits atômicos:** um commit por unidade coesa (`feat(...)`, `fix(...)`, `docs(...)`).
* **Uso econômico de contexto:** consulte `.agents/docs/architecture-map.md` sob demanda antes de varrer múltiplos arquivos do repositório; atualize-o apenas em releases minor ou mudanças estruturais relevantes (nunca liste SPECs individuais neste arquivo). Prefira leitura cirúrgica ou delegação read-only via `invoke_subagent` e não releia arquivos grandes já presentes no histórico.

---

## 4. Gate de Verificação (Obrigatório Antes de Concluir)

```bash
bun run typecheck   # tsc --noEmit (strict + noUncheckedIndexedAccess) — 0 erros
bun test            # 100% dos testes passando sem SKIP
bun run build:plugin
```

Para instalar localmente no Antigravity App após validar (sincronizando todos os ambientes detectados sem prompt):

```bash
bun run install:plugin -- --all
```

*(Para seleção interativa ou destino específico, use `bun run install:plugin` ou `bun run install:plugin -- --target <caminho>`.)*

---

## 5. Protocolo para Instalação Agêntica (Usuário Final)

Se um usuário pedir para instalar este plugin a partir do repositório ou de uma GitHub Release:
1. **Via Release:** baixar o `.zip` do plugin e `SHA256SUMS.txt`, validar o hash SHA-256 e extrair em `~/.gemini/config/plugins/antigravity-context-inspector/`.
2. **Via Source (`git clone`):** rodar `bun run typecheck && bun test && bun run install:plugin`.
3. **Ativação:** exibir o trecho necessário em `~/.gemini/config/config.json` (`"antigravity-context-inspector/monitor": { "enabled": true }`) e pedir confirmação antes de editar o arquivo.

---

## 6. Ponteiros sob Demanda

* Mapa arquitetural, protobufs, APIs, hotspots e catálogo completo de SPECs: `.agents/docs/architecture-map.md`
* Playbook operacional, evidências empíricas e post-mortems (WebView, `sidecar_sdk`, CI): `.agents/docs/engineering-playbook.md`
* Especificações individuais: `.agents/spec/` (localizar pelo `architecture-map.md` e ler somente a SPEC da tarefa)
