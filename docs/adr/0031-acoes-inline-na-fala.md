# 0031 — Comandos inline na fala: extração em streaming, execução segura e sincronia palavra por palavra

**Contexto.** A v1 do Hands for Bots tinha `BotsCommandsOutput` com marcadores `[•{"action":"...","params":...}•]` no texto da resposta, aposentado na v2 (ADR [0005](./0005-acoes-e-seguranca.md), ADR [0007](./0007-sem-compatibilidade-v1.md)) porque fazia `window[...]` sem schema, vazava marcadores em caso de erro e reexecutava comandos ao restaurar o histórico.

Na v2 já temos tool calling estruturado (`action.call`), comandos diretos do visitante (`@handsforbots/menu`), deixas por mensagem (`@handsforbots/cues`, ADR [0018](./0018-deixas.md)), citações posicionadas (`inlineCitations`, ADR [0014](./0014-fontes-e-citacoes.md)) e mídia inline (`inlineMedia`, ADR [0030](./0030-midia-nas-mensagens.md)). Ainda faltava um canal genérico de **comandos inline na fala** para quatro usos reais:

1. **Backends legados ou modelos sem tool calling** que só emitem texto;
2. **Economia de tokens** para comandos curtos e frequentes em comparação a tool calls completos;
3. **Streaming contínuo de texto** sem pausar a geração para round-trip de ferramenta;
4. **Timing intra-fala:** disparar qualquer ação registrada (careta, gesto, abrir galeria, navegar) no ponto exato da frase — sincronizado com o relógio de palavras de `@handsforbots/voice` (ADR [0020](./0020-legendas-palavra-por-palavra.md)) e `@handsforbots/captions` (ADR [0021](./0021-legendas-sem-voz-cadencia-e-apresentacao.md)).

**Decisão.**

- **Sintaxe padrão `[@...]` (ASCII, curta, balanceamento 1-para-1, sem colisão).**
  - Sem argumentos: `[@wink]` ou `[@character.wink]` → `{ name, args: {} }`.
  - Com argumentos JSON: `[@open_gallery {"id":"autotrac"}]` → `{ name, args: { id: 'autotrac' } }`.
  - Os delimitadores `['[@', ']']` mantêm balanceamento 1-para-1 (`[` abre, `]` fecha), de modo que `}]` ao final do JSON coincide com o padrão natural dos LLMs, evitando a omissão frequente do segundo `]` vista com `[[...]]`. Também não colidem com `inlineCitations` (`[c1]`), `inlineMedia` (`[m1]`), links Markdown (`[label](url)`), arrays 2D (`[[1], [2]]`) nem colchetes comuns na prosa. Por serem ASCII, custam menos tokens e têm menor taxa de erro em LLMs pequenos do que `[•` / `•]` (`U+2022`).
  - `delimiters?: [open, close]` é configurável, e `legacyV1: true` aceita o payload JSON legado da v1 (`[•{"action":"...","params":...}•]`), facilitando migração de bots antigos sem reintroduzir `window[...]`.
  - O scanner rastreia strings JSON (`"..."` com `\"`/`\\`) e profundidade de `{}`/`[]` fora de strings, então `]` (ou `close` personalizado) dentro de strings ou arrays aninhados não encerra o marcador antes da hora. Também aborta um marcador anterior se encontrar uma nova abertura `open` fora de string (evitando apagar texto até a próxima marca) e, com os delimitadores padrão `['[@', ']']`, recupera quando o modelo omite o `]` logo após um objeto JSON raiz completo e seguro `{...}` (aguardando o próximo delta se o buffer terminar logo após `}` ou espaços horizontais, e fechando após `}` quando outro caractere ou `end()` chega).
- **Extrator puro e compositor no `@handsforbots/core` (`packages/core/src/inline-actions.ts`).**
  - `inlineActions(options?)` / `stripInlineActions(text, options?)` extraem ações em streaming (`push`/`end`), seguram marcadores partidos e espaços horizontais adjacentes (e espaços no início da linha após remoção), e devolvem `{ text, actions: InlineAction[], rejected: InlineActionRejected[] }` com `at` em **unidades UTF-16 exatas no texto limpo**.
  - **Zero vazamento:** qualquer sequência fechada entre os delimitadores (dentro de `maxMarkerLength`, padrão `1024`) é **sempre removida do texto** — válida, desconhecida (`known`), malformada, insegura (`__proto__`/`constructor`/`prototype` ou profundidade > `maxDepth`, padrão `16`) ou acima de `maxPerMessage` (padrão `20`). Nunca chega a Markdown, legendas, TTS nem histórico.
  - `isInlineAction` / `toInlineAction` sanitizam payloads recebidos pela rede.
  - **`composeInline({ media?, actions?, citations? })`:** encadeia `inlineMedia` → `inlineActions` → `inlineCitations` fatiando o texto nos pontos das ações para garantir que **ambos** `actions[].at` e `citations[].start/end` apontem para offsets UTF-16 exatos no texto limpo final (inclusive com emojis/pares substitutos e chunks de 1 caractere).
- **Estímulo no core e dois modos de extração.**
  - Novo estímulo `{ type: 'message.inline_actions'; messageId: string; actions: InlineAction[] }`. O kernel valida/redireciona `messageId`, ignora mensagens já interrompidas, filtra itens malformados (`error` `message.inline_actions`) e **não grava** comandos inline no histórico (logo, restaurar do storage ou `tab-sync` nunca reexecuta comandos).
  - `stimulus.before` passa a aceitar também `Stimulus[]` no `deliver()` do kernel (retrocompatível), permitindo que um interceptor expanda um delta ou flush final em `[message.delta, message.inline_actions, message.end]`.
  - **Modo servidor (H4B-aware):** o backend extrai com `inlineActions()` / `composeInline()` e envia texto limpo + ações via AG-UI `CUSTOM_EVENTS.inlineActions = 'h4b.inline.actions'` (`{ messageId?, actions }`) ou HTTP `inline_actions` / `inlineActions` (JSON e SSE).
  - **Modo cliente (chatbots legados):** o plugin com `extract: true | InlineActionsOptions` roda o mesmo extrator em `stimulus.before` (prioridade `-100`), limpando o texto antes que chegue ao histórico, legendas e TTS em qualquer transporte.
- **Pacote `@handsforbots/inline-actions` (execução, segurança e sincronia).**
  - Plugin `inlineActionsPlugin({ allow?, maxPerMessage?, sync?, extract? })`, sem importar `voice` nem `captions` em runtime (descobre por `ctx.app.get()`).
  - **Semântica *fire-and-forget*:** invoca `h4b.actions.invoke(name, args, { origin: 'assistant', callId, signal })` fora da fila de turnos, sem pausar o stream, sem gravar `toolCalls`/`ToolMessage` e sem gerar round-trip automático.
  - **Segurança obrigatória:** toda ação passa pelo `ActionRegistry` (`exposeTo`, `action.before`, validação por `input` Standard Schema ou `validateJsonSchema(parameters)`), allowlist opcional `allow` e teto `maxPerMessage` no cliente. Ações com `destructive: true` ou `confirm: 'always'` são **bloqueadas** no canal inline (`inline-action.rejected` com `reason: 'destructive'`) e exigem `action.call` explícito.
  - **Sincronização (`sync`, padrão `'speech'`, aceita função por ação):**
    - Acompanha `voice.word` quando `voice` vai falar a resposta (`voice.track` / `willSpeakReplies()`), ou `captions.forMessage(messageId)` no modo silencioso/cadência (`driver: 'text'`), com fallback automático para `'arrival'` quando nenhum dos dois está ativo.
    - Regra por offset UTF-16: `at === 0` dispara quando a primeira palavra fica ativa; `0 < at < text.length` dispara quando a primeira palavra com `word.to > at` fica ativa; `at >= text.length` dispara quando a fala/cadência conclui normalmente (`done` + `replyEnded`). Mensagens sem texto disparam no `message.end`.
    - **Interrupção:** `turn.interrupted`, `voice.word` `end` (`interrupted`), `turn.status` (`aborted`), `reset()` e `dispose` cancelam todos os comandos pendentes cujo offset ainda não foi alcançado (`inline-action.cancelled`).
  - **Observabilidade:** eventos `inline-action.invoked`, `inline-action.rejected` e `inline-action.cancelled`, gravados por `@handsforbots/observability` (só campos estruturais sem `args` quando `includeContent` está desligado).

**Consequências.**

- Qualquer ação registrada e segura para `assistant` pode ser disparada no ponto exato da fala, com ou sem voz, tanto em backends modernos (AG-UI/HTTP) quanto em chatbots legados só-texto.
- A separação entre os canais fica explícita: `menu` (visitante direto), `action.call` (tool calling com round-trip ou efeitos destrutivos), `cues` (estado macro por mensagem com persistência e política de repetição), `inlineCitations` (fontes), `inlineMedia` (mídia) e `inline-actions` (ações *fire-and-forget* intra-fala). Guia: [Comandos inline na fala](../pt-br/inline-actions.md).
