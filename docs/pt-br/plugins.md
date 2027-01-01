# Plugins

Cada pacote exporta uma fábrica de plugin: chame com as opções e passe para `createH4B({ plugins })`. Serviços opcionais (voz, menu, arquivos, câmera…) são descobertos em runtime: o widget, por exemplo, só mostra o microfone quando `voice` está instalado.

| Pacote | Plugin(s) | Fornece |
|--------|-----------|---------|
| [`core`](#core) | — | kernel |
| [`transport-agui`](#transport-agui) | `agui` | `transport` |
| [`transport-rasa`](#transport-rasa) | `rasa` | `transport` |
| [`transport-http`](#transport-http) | `http`, `universalLLM`, `openAICompatible` | `transport` |
| [`transport-ai-sdk`](#transport-ai-sdk) | `aiSdk` | `transport` |
| [`widget`](#widget) | `widget` | — |
| [`react`](#react) | hooks | — |
| [`copilotkit`](#copilotkit) | `useCopilotKitBridge`, `<CopilotKitBridge>` | `transport` (opcional) |
| [`assistant-ui`](#assistant-ui) | `useH4BAssistantRuntime` | — |
| [`menu`](#menu) | `menu` | `menu` |
| [`voice`](#voice) | `voice` | `voice` |
| [`voice-models`](#voice-models) | `piperTTS`, `kokoroTTS`, `transformersTTS`, `workerTTS`, `whisperSTT`, `sileroVad`, `whisperAligner`, `espeakPhonemizer` (provedores) | — |
| [`voice-effects`](#voice-effects) | `voiceEffects`, presets, `toSSML`, `toFFmpeg` | — |
| [`keyboard`](#keyboard) | `keyboard` | — |
| [`inputs`](#inputs) | `camera`, `files`, `gui`, `sensors` | `camera`, `files`, `sensors` |
| [`guided`](#guided) | `guided` | `guided` |
| [`expose-webmcp`](#expose-webmcp) | `webmcp` | `webmcp` |
| [`mcp-apps`](#mcp-apps) | `mountMcpApp`, `mcpAppRenderer` | — |
| [`a2ui`](#a2ui) | `a2ui` | `a2ui` |
| [`cues`](#cues) | `cues` | `cues` |
| [`captions`](#captions) | `captions` | `captions` |
| [`conversation-state`](#conversation-state) | `conversationState`, `httpStateUpdater` | `conversationState` |
| [`memory`](#memory) | `memory`, `httpSummarizer`, `localSummary`, `groupTurns` | `memory` |
| [`storage-local`](#storage-local) | `storageLocal`, `cookieKey`, `backendKey` | `storage`, `retention` |
| [`storage-backend`](#storage-backend) | `storageBackend` | `storage`, `retention` |
| [`tab-sync`](#tab-sync) | `tabSync` | — |
| [`consent`](#consent) | `redact`, presets, `loadConsentRules`, `regionFromMeta`, `regionFromUrl` | — |
| [`observability`](#observability) | `observability` | `observability` |
| [`testkit`](#testkit) | utilitários de teste, `transportConformance` | — |

## core

```ts
const h4b = createH4B({
  plugins: [...],
  actions: [...],            // registradas na hora
  threadId?: string,
  matchThreshold?: 0.75,     // confiança mínima para comandos diretos
  maxActionRoundtrips?: 5,   // idas e voltas assistente ↔ ações por turno
  onError?: (error, source) => void,
  input?: { whileBusy?: 'interrupt' | 'queue' | 'merge' | { [modality]: … } | (signal) => … }, // o que a entrada faz com o assistente ocupado (veja Conceitos)
  memory?: { … } | false,    // veja memory
  consent?: { rules?, region?, initial?, manage?, channel? }, // veja Consentimento
  unmatched?: 'transport' | 'drop', // entrada que nenhum comando pega: vai ao transporte (padrão) ou termina `unmatched`, em silêncio
})
await h4b.start()
```

API principal: `signal()`, `send()`, `ask()`, `runAction()`, `push()`, `interrupt()`, `setInput()`, `abort()`, `reset()`, `persist()`, `actions.register()`, `provide()/get()`, `on()/when()`, `intercept()`, `addMatcher()`, `capture()`, `subscribe()/getSnapshot()`, `use(plugin)`, `stop()`, `consent` (`state()`, `granted()`, `set()`, `setRegion()`, `ready()`, `snapshot()`, `subscribe()`). O `withConsent(plugin, finalidade | false)` condiciona um plugin a uma finalidade de consentimento, ou o deixa sempre livre. Guia: [Consentimento](./consent.md).

Fora do navegador ([guia](./outside-the-browser.md)): `setIdSource(source?)` troca, no processo inteiro, a fonte aleatória segura do `createId` (para runtimes sem `crypto`); `cloneJson` copia JSON com `structuredClone` ou, sem ele, por JSON.

Fontes e citações ([guia](./sources.md)): `sourceView`, `sourceGroups`, `sourcesOf`, `citedSources`, `citationSegments`, `validCitations`, `isCitation`, `safeSourceUrl`, `toSourcePart`, `inlineCitations` / `stripInlineCitations` (marcadores como `[c3]` → citações, para backends e transportes) e `utf8OffsetToIndex`.

Mídia do assistente ([ADR 0030](../adr/0030-midia-nas-mensagens.md)): `MediaPart` aceita `id`, `alt`, `caption`, `width` e `height` opcionais (mídia com o mesmo `id` substitui no lugar e não quebra a `TextPart`). Helpers: `mediaOf`, `isMediaPart`, `toMediaPart`, `safeMediaUrl` (`http(s)` absoluta sem credenciais nem `#âncora`, com lista opcional de `hosts`) e `inlineMedia` / `stripInlineMedia` (remove marcadores `[m1]`, devolve ids validados em `known` e descarta silenciosamente marcadores desconhecidos que casem com `pattern` para nunca vazar marcador cru).

Comandos inline na fala ([guia](./inline-actions.md), [ADR 0031](../adr/0031-acoes-inline-na-fala.md)): `inlineActions` / `stripInlineActions` (extrai marcadores `[@nome]` / `[@nome {...}]` com offsets UTF-16 exatos, rastreando profundidade de `{}`/`[]`, abortando em nova abertura, recuperando `]` omitido após objetos JSON completos e sempre removendo marcadores desconhecidos/malformados/inseguros/acima do limite; `legacyV1: true` aceita payloads v1 `[•{"action":…,"params":…}•]`), `isInlineAction`, `toInlineAction` e `composeInline({ media?, actions?, citations? })` (mantém offsets UTF-16 exatos tanto para comandos inline quanto para citações).

Capacidades do dispositivo ([guia](./speech.md#peso-dos-modelos-impacto-no-dispositivo-seleção-por-capacidade-e-descarregamento-dinâmico)): `readDeviceCapabilities(overrides?)`, `classifyDeviceTier`, `matchesDevice` e `selectByDevice(choices, device?)` (também reexportados no `@handsforbots/voice`). Seguro em SSR e funciona fora do navegador via `overrides`.

## transport-agui

`agui({ url, headers?, agent?, forwardedProps?, maxEventBytes?, idempotencyHeader?, retry? })`: HTTP POST + SSE. Cada run leva `forwardedProps.h4b = { turnId, requestId }` (quando `forwardedProps` é um objeto ou não foi passado), mais `retryOf` (o `turnId` do turno que falhou) quando o turno vem do [`h4b.retry()`](./concepts.md#tentar-de-novo-um-turno-que-falhou); `idempotencyHeader: true | 'Nome-Do-Header'` também manda o `requestId` num header (desligado por padrão: o CORS precisa liberar). `retry: { attempts, delayMs? }` repete uma run que falhou antes do primeiro evento (erro de rede, 408/425/429/5xx) com a mesma entrada. No backend, `@handsforbots/transport-agui/server` tem `readAguiSignals(context, nomes)` (as partes `data` dos sinais de contexto, lidas com cuidado) e `readAguiRequestKeys(forwardedProps)`. `headers` pode ser uma função (renovar tokens, cabeçalhos de trace). `agent` aceita qualquer agente AG-UI (ex.: `new HttpAgent()` de `@ag-ui/client`, ou um local). Eventos CUSTOM `h4b.ui.effect` e `h4b.ui.surface` viram efeitos efêmeros na GUI e superfícies de UI persistentes; `h4b.sources` (`{ messageId?, sources: [...] }`) e `h4b.citations` (`{ messageId?, citations }`) viram [fontes e citações](./sources.md); `h4b.media` (`{ messageId?, media: [...] }`) vira partes de mídia (`message.part`); `h4b.inline.actions` (`{ messageId?, actions: [...] }`) vira `message.inline_actions` ([comandos inline na fala](./inline-actions.md)). Eventos `ACTIVITY_SNAPSHOT` e `ACTIVITY_DELTA` com `activityType: 'a2ui-surface'` (`A2UI_ACTIVITY_TYPE`, emitidos por `@ag-ui/a2ui-middleware`) mapeiam diretamente para `ui.surface` (`kind: 'a2ui'`, `op: 'snapshot' | 'delta'`), enquanto outros tipos de atividade continuam como `agui.ACTIVITY_*`. As fontes não voltam no histórico. Um evento SSE acima de `maxEventBytes` (1 MiB) faz o turno falhar; `RUN_ERROR` mostra à pessoa `Agent run failed` e mantém só um `code` de verdade, mais `retryable` (booleano) e `retryAfterMs` (ms) quando o evento os traz; uma falha HTTP lê a espera do `Retry-After`.

## transport-rasa

`rasa({ url, headers?, sender?, metadata?, reportActionResults? })`: canal REST. O id da conversa no H4B é o sender do Rasa; sinais de contexto vão em `metadata.h4b_context`. Texto, imagens e botões viram balões e respostas rápidas (o clique envia o payload do botão). O Rasa pode comandar a interface com `custom`:

```yaml
responses:
  utter_mostra_salvar:
  - text: Está aqui!
    custom:
      h4b:
        action: { name: guided_highlight, args: { target: 'save', text: 'Salve aqui' } } # <button data-h4b-target="save">
        # effect: { name: scroll, value: '#top' }
        # surface: { component: gallery, payload: { images: [...] } }
```

## transport-http

- `http({ url, method?, headers?, session?, body?, parse?, parseChunk?, sendToolResults?, maxEventBytes?, maxResponseBytes?, onSessionIssue? })`: API genérica de turnos. `session: { url, method, extract }` abre uma sessão no backend por conversa (com o id da conversa como reserva; um id fora de `[A-Za-z0-9._:-]{1,256}` é recusado, informado a `onSessionIssue` e não fica em cache). Respostas: texto puro, `{ response | content | text | message }`, listas de mensagens (`text`, `image`, `buttons`), chat completions, `tool_calls`; `text/event-stream` é lido em streaming (deltas no estilo OpenAI, tool calls fragmentadas). `sources` e `citations` numa resposta ou num chunk SSE viram [fontes e citações](./sources.md). Limites: um evento SSE até `maxEventBytes` (1 MiB), a resposta inteira até `maxResponseBytes` (10 MiB). Erros do backend chegam à pessoa como `Backend error (HTTP 500)` ou `Backend error`; o corpo vai em `error.detail` (erro lançado) e só um `code` com cara de identificador chega ao estímulo `error`, com `retryable` (booleano) e `retry_after_ms` (ms) do objeto `error` quando presentes; uma falha HTTP lê a espera do `Retry-After`. O corpo padrão leva `retry_of` (o `turn_id` do turno que falhou) quando o turno vem do [`h4b.retry()`](./concepts.md#tentar-de-novo-um-turno-que-falhou).
- `universalLLM({ url, provider?, model?, systemPrompt?, contextWindow?, parameters?, stream?, backendSession? })`: o formato de requisição do UniversalLLM da v1, com histórico, tools e contexto.
- `openAICompatible({ baseUrl, model, systemPrompt?, apiKey?, stream?, temperature? })`: `/chat/completions` com tools nativas. Uma chave no navegador é pública: use para desenvolvimento local (ex.: Ollama em `http://localhost:11434/v1`) ou aponte `baseUrl` para o seu proxy.

## transport-ai-sdk

`aiSdk({ url, headers?, body?, fetch?, maxEventBytes?, maxResponseBytes? })`: conversa com uma rota do Vercel AI SDK que devolve `streamText(...).toUIMessageStreamResponse()`. A requisição segue o `DefaultChatTransport` (`id`, `messages` como UIMessages, `trigger`) e acrescenta `tools` (as ações do H4B) e `context`; declare as tools sem `execute` na rota para o cliente executá-las:

```ts
export async function POST(req: Request) {
  const { messages, tools, context } = await req.json()
  return streamText({
    model,
    system: `Tela: ${JSON.stringify(context)}`,
    messages: await convertToModelMessages(messages),
    tools: Object.fromEntries(tools.map((t) => [t.name, tool({ description: t.description, inputSchema: jsonSchema(t.parameters) })])),
  }).toUIMessageStreamResponse()
}
```

Data parts `data-ui-effect`, `data-ui-surface` e `data-state` viram efeitos na GUI, superfícies de UI persistentes e estado compartilhado. Partes `source-url` e `source-document` viram [fontes](./sources.md) (o documento como referência só texto) e `data-citations` (`{ citations }`) vira citações.

## widget

`widget({ container?, layout?: 'floating' | 'sidebar' | 'inline', corner?, startOpen?, alwaysOpen?, title?, botName?, botJob?, avatar?, language?, strings?, theme?: 'auto' | 'light' | 'dark', color?: 'blue' | 'purple' | 'orange' | 'green', colors?, greeting?: string | string[] | { random: (string | string[] | { text, attributes? })[], experiment? }, disclaimer?, pace?, showActions?, captions?, showPrivacy?, autofocus?: boolean | { onLoad?: boolean, onClick?: boolean }, renderers?, sources?: { hosts?, action?, consulted? } | false })`

Um Web Component (`<h4b-chat>`, shadow DOM) que funciona em qualquer página ou framework: Markdown seguro, imagens, respostas rápidas, cartões de ação identificados por origem, linha de status comum a todas as rotas, cadência entre mensagens do bot, sugestões do menu ao digitar, controles de microfone e alto-falante (com `voice`), uma mensagem que diz ao usuário por que a escuta falhou e por que a voz do bot não saiu (textos `micDenied`, `speechServiceOff`, `micMissing`, `voiceNetwork`, `voiceFailed`, `voiceOutputBlocked`, `voiceSpeakFailed`; o teste de ruído: `noiseChecking`, `noiseHint`, `noiseTooLoud`, substituíveis em `strings`), botões de anexo e câmera (com `files` / `camera`), colar e arrastar. Estilize com variáveis CSS (`--h4b-primary`, `--h4b-bg`, `--h4b-radius`…) ou `::part()`. Adicione componentes para conteúdo rico com `renderers: { nome: (props) => HTMLElement }`; `gallery` já vem pronto. As fontes de uma resposta aparecem como referências numeradas e uma lista (citadas, depois consultadas); `sources.action` roda uma ação registrada em vez de seguir o link ([Fontes e citações](./sources.md#widget)). `links: { hosts }` limita os links absolutos no texto das mensagens a esses hosts (`example.com`, `*.example.com`; por padrão `sources.hosts`, senão qualquer host http(s)). As atualizações são desenhadas uma vez por quadro de animação.

`greeting` é mostrado e gravado no histórico quando a conversa está vazia. Uma string é uma mensagem; um array são várias mensagens em ordem. Para começar cada conversa nova de um jeito diferente, use `{ random: [...] }`: o widget sorteia uma opção, e cada opção é uma string ou um array de mensagens. A opção mostrada por último não é sorteada de novo no mesmo navegador (o índice fica no `localStorage`, na chave `h4b-widget-greeting`; sem storage, qualquer opção pode sair). Nada é sorteado nem mostrado se a conversa já tiver mensagens quando o widget monta. `pickGreeting(greeting, previous?, random?)` faz o mesmo sorteio para uma interface que você desenha. Para um teste A/B, uma opção pode ser `{ text, attributes }`: o widget põe os atributos da opção sorteada na conversa e registra uma exposição; com `consent`, o último índice só vai para o `localStorage` com `persistence` ([Experimentos](./experiments.md#o-cumprimento-como-experimento)).

```ts
widget({
  greeting: {
    random: [
      'Oi! Como posso ajudar?',
      ['Que bom te ver de novo.', 'Pergunte o que quiser sobre esta página.'],
      'Olá! Procurando alguma coisa?',
    ],
  },
})
```

`autofocus` foca o compositor. Cada comportamento é um interruptor. `true` ou `{ onLoad: true }` foca quando a janela abre, inclusive numa página que carrega com a janela já aberta. `{ onClick: true }` foca quando a pessoa clica em qualquer lugar da página que seja um ponto livre: o texto das mensagens, um espaço vazio, a página em volta do chat. Cliques em botões, links, outros campos e seleções de texto continuam fazendo o que já faziam. Com a janela fechada, o clique não a abre. No celular, o foco ao carregar costuma ser ignorado até o primeiro toque.

Para um campo que você mesmo desenha, marque-o e ligue os mesmos interruptores. `bindTextFocus` devolve uma função que tira o listener do clique:

```html
<input data-h4b-text>
```

```ts
import { bindTextFocus } from '@handsforbots/widget'

const parar = bindTextFocus({ onLoad: true, onClick: false })
```

`input` aceita o elemento, um seletor CSS (`'#composer'`) ou uma função que devolve o elemento. Sem `input`, o primeiro `[data-h4b-text]` da página é o campo. `within` limita os cliques a um elemento (ou a um seletor); o padrão é o documento inteiro. Um campo escondido ou desabilitado fica quieto.


**Legendas.** Com o plugin [`captions`](#captions), o widget desenha a fala do bot palavra por palavra acima do campo de texto: `.captions` (part `captions`, `aria-hidden`, `data-status` `speaking`, `gap` ou `idle`) com um `.word` por palavra (`data-state` `spoken`, `active` ou `upcoming`; `data-quality`; `--progress` de 0 a 1 na ativa). `captions: false` desliga. Estilize de fora com `h4b-chat::part(captions)`.

## react

`<H4BProvider value={h4b}>`, `useH4B()`, `useH4BState(selector)`, `useMessages()`, `useTurn()`, `useBusy()`, `useSharedState()`, `useAction(definição)` (registrada enquanto o componente existe, sempre chama o handler mais recente), `useContextSignal(key, valor)`, `useH4BEvent(nome, listener)`, `useStimulus(listener)`, `useStore(serviço)` (para serviços com estado, como `voice`), `useSources(mensagem)` ([fontes](./sources.md) separadas do texto), `useTextFocus(ref, { onLoad?, onClick?, within? })`.

`useTextFocus` é o mesmo par de interruptores para um campo que você renderiza. O ref diz qual elemento é o campo. `onLoad` foca depois da montagem, que é também o momento da prop `autoFocus` do React, e o hook roda de novo se você ligar esse interruptor mais tarde. `onClick` foca num clique em qualquer ponto livre. O hook não precisa de `H4BProvider`.

```tsx
const campo = useRef<HTMLInputElement>(null)
useTextFocus(campo, { onLoad: true, onClick: true })
return <input ref={campo} />
```

## vue

`app.use(h4bVue(h4b))` (ou `provideH4B(h4b)` num componente), `useH4B()`, `useH4BState(seletor)`, `useMessages()`, `useTurn()`, `useBusy()`, `useSharedState()`, `useAction(definição)`, `useContextSignal(key, refOuGetter)`, `useH4BEvent(nome, listener)`, `useStimulus(listener)`, `useService(chave)` (acompanha o serviço sendo fornecido ou removido depois), `useStore(refOuGetter)`, `useSources(refOuGetter)` ([fontes](./sources.md) separadas do texto, como computed ref), `useTextFocus(refOuGetter, { onLoad?, onClick?, within? })`, `v-text-focus`. O estado volta como shallow refs somente leitura que só disparam quando o valor selecionado muda; os registros acabam junto com o componente (ou `effectScope`).

`v-text-focus` nomeia o campo: o elemento em que ela está é o compositor. O `h4bVue` registra a diretiva (`vTextFocus` é a mesma diretiva, para um import local). `v-text-focus="true"` é o interruptor de carregar. `v-text-focus="{ onLoad: true, onClick: false }"` liga cada um. O atributo `autofocus` do navegador é esse interruptor de carregar aplicado uma vez, sem o comportamento de clique. `useTextFocus` recebe um template ref quando a diretiva fica desajeitada.

```ts
const estadoDaVoz = useStore(useService('voice'))   // listening, speaking, partial…
const mensagens = useMessages()
```

## copilotkit

Dentro de `<CopilotKitProvider>` e `<H4BProvider>`: `useCopilotKitBridge({ agentId?, transport?, contextDescription? })`. As ações do H4B viram frontend tools do CopilotKit, os sinais de contexto viram contexto do agente e (salvo `transport: false`) o agente do CopilotKit vira o transporte do H4B, então voz, fallbacks do menu e sensores chegam a ele e as respostas podem ser faladas. Comandos diretos são espelhados no histórico do agente.

## assistant-ui

`useH4BAssistantRuntime()` devolve um runtime do assistant-ui apoiado no H4B: `<AssistantRuntimeProvider runtime={useH4BAssistantRuntime()}><Thread /></AssistantRuntimeProvider>`. O assistant-ui desenha a thread e o composer; tool calls aparecem com seus resultados, conteúdo rico chega como partes `data-h4b-ui`, cancelar aborta o turno do H4B. Qualquer transporte funciona por trás. As imagens só aparecem de URLs https, `blob:` e dados base64 de um tipo rasterizado; as URLs blob são revogadas quando a thread muda.

## menu

`menu({ commands, language?, fuzzyThreshold?: 0.8, maxFuzzyWords?: 6, fuzzyMargin?: 0.05, uncertain?: 'llm' | 'ask', askThreshold?: 0.6, askText?, negations?, typedQuestions?: 'llm' | 'command', sources?, sets?, units?, fillers? })`. O casamento de texto digitado e falado (barra, padrões, fuzzy) só lê entradas de `sources`, por padrão `widget`, `assistant-ui`, `react`, `voice`, `menu`, `shortcut` e `host` (`h4b.send`); texto vindo de `gui`, `mcp-app` ou de nomes de origem seus nunca dispara um comando, a menos que você o liste. Sinais `command` sempre disparam. Um comando: `{ action, label?, slash?, patterns?, phrases?, trigger?, slots?, fillers?, args?, reply? }`.

- `slash: 'atrasados'` → `/atrasados …` (o resto da linha vira `rest`).
- `patterns: ['mostrar pedidos {status}', /^pedidos? (?<status>\w+)$/]`: templates sem diferenciar maiúsculas e acentos, ou RegExps com grupos nomeados. Um placeholder pode ter tipo: `'descartar item {item:number}'` aceita "descartar item 4" e "descartar item quatro" e entrega `{ item: 4 }`. Os tipos são `number`, `money` e `quantity`.
- `slots`: valores ditos numa frase, cada um depois de uma palavra-chave, em qualquer ordem e quantos o usuário quiser. `trigger` é a abertura opcional, e `fillers` lista os verbos que podem vir entre ela e a primeira palavra-chave. Com `trigger: ['no item {item:number}']`, `fillers: ['alterar']` e `slots: { nome: { keywords: ['nome', 'produto'] }, preco: { keywords: ['preço', 'valor'], type: 'money' } }`, a frase "no item 2 alterar nome para arroz Camil e preço para 39,90" vira `{ item: 2, nome: 'arroz Camil', preco: 39.9 }`. Já "item 2" sozinho vira `{ item: 2 }`. Tipos: `text` (padrão, guarda as palavras como foram ditas), `number`, `money` ("39,90", "R$ 39,90", "3 e 57", "trinta e nove e noventa"), `quantity` ("300 gramas" → `{ value: 300, unit: 'g' }`, unidades em `units`), `flag` (a palavra-chave sozinha, como "incluir", vira `true`), `{ enum: { kg: ['quilo'] } }` ou uma função. Os números podem vir em algarismos ou por extenso, em pt, es e en. A frase inteira precisa caber: palavra fora de `fillers` antes da primeira palavra-chave, ou valor que não se lê no tipo, faz o comando não casar. Quando vários comandos leem a frase, ganha o que tem `trigger` e, depois, o que preencheu mais slots. Os parsers também são exportados: `parseNumber`, `parseMoney`, `parseQuantity`.
- `sets: { 'revisar-cupom': [...] }`: conjuntos de comandos desligados até `h4b.get('menu').enable('revisar-cupom')`, que devolve a função que desliga de novo. Servem para os comandos de uma tela ou etapa. Os conjuntos ligados são tentados antes dos `commands` sempre ativos, e o ligado por último vem primeiro. `enable` empilha: o conjunto só desliga quando todas as funções devolvidas rodarem, ou com `disable(nome)`. `define(nome, comandos)` cria ou troca um conjunto em tempo de execução, e um nome ligado antes de existir passa a valer quando é definido.
- `phrases: { pt: ['pedidos atrasados'], en: ['late orders'] }`: reconhecimento tolerante a erros para entradas curtas (ótimo com voz).
- O que o fuzzy recusa, e por isso vai ao LLM: uma negação que a frase não tem ("não abrir detalhes do pedido" nunca roda "abrir detalhes do pedido"; palavras por `language` em pt, es e en, todas sem idioma, ou a sua lista em `negations`), texto digitado que termina em `?` ("fechar modal?" é pergunta; `typedQuestions: 'command'` reconhece mesmo assim; transcrições nunca são afetadas) e um melhor comando que não vence outro comando por `fuzzyMargin`.
- Entradas incertas (score entre `askThreshold` e `fuzzyThreshold`, ou dois comandos a menos de `fuzzyMargin`) vão ao LLM por padrão. Com `uncertain: 'ask'`, o menu responde "Você quis dizer "pedidos atrasados"?" (`askText` para mudar) com as frases candidatas como `quick_replies`, sem LLM; escolher ou falar uma delas a executa. A pergunta fica gravada como a ação `menu.clarify`, então o LLM a vê no turno seguinte.
- Serviço: `suggest(texto)`, `list()` (conjuntos ligados e comandos sempre ativos), `add(comando)`, `enable(conjunto)`, `disable(conjunto)`, `define(conjunto, comandos)`, `enabled()`, `commandSignal(ação, args, rótulo)` para botões e paletas.

## voice

`voice({ stt, tts?, language?, mode?: 'push-to-talk' | 'hands-free', output?: 'auto' | 'voice' | 'text', bargeIn?: true | { minWords?: 2, ignore? }, endOfTurn?, echo?: textEchoFilter() | EchoFilter | false, turn?: { silence?: 800, minSilence?: 300, maxSilence?: 2000, threshold?: 0.5, timeout?: 600, audioSeconds?: 8 }, voiceName?, load?: { start?: 'first-use' | 'eager' | 'idle' | 'manual', whileLoading?: 'fallback' | 'wait' | 'silent' | 'hold' }, effects?, player?, reactions?: true, noise?: false | true | { check?: 'hands-free' | 'manual', tooNoisy?: 'push-to-talk' | 'warn', maxAgeMs?, durationMs?, timeoutMs?, settleMs?, thresholds?, processing?, measure? }, levelGate?: false | true | { scope?: 'barge-in' | 'all', gapDb?: 10, lookbackMs?: 3000, remember?: 5, open? }, align?: WordAligner | { aligner, waitMs?: 0 }, fillers?: false | null | VoiceFillersOptions })`. Com `reactions`, os backchannels ouvidos por cima do bot vão ao backend no turno seguinte como `voice.reactions` ([Interrupção e conversa por voz](./conversation.md#barge-in)). `stt`/`tts` recebem um provedor ou uma lista (testados em ordem, com troca em erro de rede ou suporte e quando o serviço de fala do navegador está desligado).

| Provedor | Observações |
|----------|-------------|
| `webSpeechSTT({ continuous? })`, `webSpeechTTS({ voice?, rate?, pitch?, startTimeout? })` | APIs do navegador; textos longos são divididos em frases. O `webSpeechTTS` recebe só a prosódia dos efeitos |
| `httpSTT({ url, headers?, parse?, silenceMs?, timeoutMs?: 30000, deviceId?, format?: 'raw' \| 'wav', sampleRate?, maxDurationSeconds?, vad? })`, `httpTTS({ url, headers?, body?, prosody?, playback?: 'webaudio' \| 'element', stream?: { encoding: 'pcm-s16le', sampleRate } })` | Seu backend faz proxy para qualquer provedor em nuvem (chaves ficam no servidor). O `httpSTT` aceita `deviceId` exato do microfone, reamostragem WAV (`format: 'wav'`) e um `vad` plugável (como `sileroVad` do `@handsforbots/voice-models`). O `httpTTS` decodifica o áudio e toca pelos efeitos, ou expõe `synthesizeStream` para streaming PCM16 sem pausas (`stream`); `prosody: true` manda a prosódia no corpo. Uma resposta JSON `{ audio (base64), words? \| vtt? }` traz tempos por palavra ([legendas](./speech.md#legendas-palavra-por-palavra)) |
| `websocketSTT({ url, sampleRate?, onOpen?, parse, finish?, endOfTurn?, consent? })` | Envia PCM 16 bits em streaming; `url` pode ser uma função que busca um token temporário (os erros citam só o host, nunca a query). `endOfTurn: true` quando o serviço detecta o turno sozinho: `parse` devolve `{ final, endOfTurn }` |

Serviço: `listen({ until? })`, `stop()`, `cancel()`, `endTurn()`, `discardTurn()`, `toggle()`, `setMode()`, `setOutput()`, `setEndOfTurn()`, `setEcho()`, `configure({ turn?, bargeIn? })`, `speak()`, `cancelSpeech()`, `loadSpeech(nome?)`, `setTTS(provedores)`, `unload(alvo?)` (`'all' | 'stt' | 'tts' | 'align' | 'fillers'` ou `name` do provedor), `setProviders({ stt?, tts?, align? })` (troca ou desliga com `false` em runtime, descarregando os substituídos), `setEffects(efeitos | null)`, `setFillers(fillers | false | null)`, `setLanguage(idioma)`, `unlockAudio()`, `willSpeakReplies()` (se uma resposta que chegasse agora seria falada), `checkNoise()` (mede o ambiente agora; relatório em `noise`), `getSpeechPosition()` (a frase sendo falada: as palavras, a atual e o progresso dela), `wordsOf(texto)` (como as legendas dividem o texto em palavras), `getState()` (`phase`, `listening`, `speaking`, `filling`, `synthesizing`, `partial`, `pauseSince`, `endOfTurnAt`, `endOfTurnCheckAt`, `interrupted`, `lastInput`, `endOfTurn`, `echo`, `effects`, `ttsStatus`, `error`…), `subscribe()`. Também exporta `openMicrophone({ deviceId?, signal? })`, `resampleToWav(input, { sampleRate?, maxDurationSeconds? })`, contratos de VAD plugável (`VoiceActivityDetector`, `VadSession`, `VadSpeechSegment`) e reexporta `readDeviceCapabilities`, `classifyDeviceTier`, `matchesDevice`, `selectByDevice` do `@handsforbots/core`.

- **Síntese de voz.** Provedores que devolvem áudio (`synthesize`: `httpTTS`, os modelos do `voice-models`) tocam pelo Web Audio com os efeitos, e a próxima frase é sintetizada enquanto a atual toca. `load` decide quando os modelos baixam (`start`) e quem fala enquanto isso (`whileLoading`); `ttsStatus` tem o `state` de cada provedor (`unloaded`, `loading`, `ready`, `failed`) e o progresso. O áudio é liberado no primeiro gesto na página. Guia: [Síntese de voz e efeitos](./speech.md).

- `stop()` encerra a escuta e ainda envia o que foi dito; `cancel()` encerra e descarta a fala (nada é enviado, nem uma transcrição final que o provedor entregue depois).
- No push-to-talk a fala termina na primeira pausa por padrão (bom para clicar e falar). `listen({ until: 'stop' })` é segurar para falar: o reconhecimento continua entre pausas (reiniciando se o navegador encerrar a sessão), `partial` mostra tudo o que foi dito até ali e uma única mensagem sai no `stop()`. O botão de microfone do widget e o atalho `talk` do teclado usam esse modo.
- `getState().error.code` é um destes: `not-supported`, `not-allowed` (o microfone foi negado), `service-not-allowed` (o microfone está liberado, mas o serviço de fala do navegador está desligado ou bloqueado, como o ditado desativado no Safari; o próximo provedor da lista é tentado), `no-speech`, `audio-capture`, `network`, `output-blocked` (o navegador bloqueou a voz do bot até a pessoa interagir), `synthesis-failed` (a voz do bot falhou ou nunca começou), `unknown`. `getState().error.stage` diz onde falhou: `listen` (ouvindo a pessoa) ou `speak` (falando a resposta). Confira o `stage` antes de culpar o microfone: um erro na fala nunca é "não consegui ouvir". Use os dois para mostrar a ajuda certa ao usuário; o widget já faz isso. Todo erro de voz também vai para o evento `error` do kernel (`h4b.on('error', …)`) com `source: 'voice'`, ou `voice:tts:<provedor>` durante a fala, então logs e observabilidade o enxergam.
- `voice.speech` informa cada trecho falado: `{ phase: 'start', provider, chars }`, depois `{ phase: 'end', provider, ms, interrupted? }` ou `{ phase: 'error', provider, code, message }`. Um `start` sem nada depois quer dizer que a voz ficou muda. Trechos de uma resposta também levam `messageId`, `from` e `to` (posições UTF-16 no texto da resposta), e um trecho de resposta que nunca foi falado termina como `{ phase: 'skip', reason: 'no-provider' | 'cancelled' }`. Trechos do `speak(texto)` não têm posição.
- `voice.word` informa cada frase falada palavra por palavra (ADR 0020): `{ phase: 'chunk', words }` quando ela começa a tocar, `{ phase: 'word', index, word }` quando uma palavra começa, `{ phase: 'gap', index }` numa pausa, `{ phase: 'end', reason: 'done' | 'interrupted' | 'error' }`; com o `provider`, `messageId`, `from` e `to` do trecho. Cada palavra é `{ text, start, end, from, to, quality: 'measured' | 'aligned' | 'estimated', source: 'model' | 'backend' | 'boundary' | 'asr' | 'estimate' }`. Os tempos vêm do provedor (`SpeechAudio.words`), de um alinhador (`align`: chamado para áudio sem tempos ou só com tempos estimados; um resultado atrasado emite `chunk` de novo com `revised: true`; falhas viram `error` com `source: 'voice:align:<nome>'`), dos eventos `boundary` do navegador ou de uma estimativa. Funções: `splitWords`, `estimateWords`, `alignWords`, `parseWordVtt`, `toWordVtt` (também em `@handsforbots/voice/words`, sem o plugin). Guia: [Legendas palavra por palavra](./speech.md#legendas-palavra-por-palavra).
- `voice.track` (`{ messageId, speak }`) diz, quando o texto de uma resposta começa a chegar, se ela vai ser falada. Use com o `voice.speech` para sincronizar a página com a fala em vez de adivinhar um atraso (o plugin `cues` faz isso).
- `voice.tts` informa o modelo e o funcionamento interno de cada provedor de fala, `{ provider, event, ... }`, sem conteúdo: `load.start` (`size`), `load.progress` (a cada quarto do download), `load.done` (`ms`), `load.error` (`message`), `load.aborted`, e `speech.while-loading` quando um trecho é pedido antes de o modelo ficar pronto (`policy`: o `whileLoading` em vigor; `action`: `fallback` com `to`, `wait` (também com `hold`) ou `silent`). Provedores com `trace(listener)` acrescentam os próprios passos (`workerTTS`: a vida do Worker e cada pedido, abaixo).
- Quando o último provedor falha numa frase, o evento `error` dispara uma vez, com `source: 'voice:tts:<provedor>'`.
- Guia com exemplos, opções de provedores e ajustes: [Interrupção e conversa por voz](./conversation.md).
- **Conversa contínua (mãos-livres).** O microfone fica aberto; os resultados finais se acumulam num turno pendente (`partial` mostra tudo) e saem como uma mensagem quando o turno termina: depois de `turn.silence` de silêncio ou, com um provedor de fim de turno, assim que ele disser que a pessoa terminou (consultado depois de `minSilence`, aceito a partir de `threshold`, abandonado depois de `timeout`) e no máximo depois de `maxSilence`. Voltar a falar antes disso mantém o turno aberto. `endTurn()` envia agora (botão "enviar"), `discardTurn()` descarta e continua ouvindo (botão "lixeira"), `stop()` envia e fecha o microfone. Se o turno já saiu, o kernel junta a continuação a ele enquanto a resposta não começou (veja [Conceitos](./concepts.md#entrada-com-o-assistente-ocupado)).
- **Provedores de fim de turno** (`EndOfTurn`: `{ name, input: 'text' | 'audio', historyTurns?, remote?, consent?, isSupported(), load?(), predict({ partial, history, language, audio? }, signal) → probabilidade }`): `httpEndOfTurn({ url, headers?, parse?, historyTurns?, consent? })` consulta seu backend (um classificador como o turn-detector da LiveKit ou um BERT, um modelo de decisão tipada ou o seu LLM; as chaves ficam no servidor). Modelos locais (por exemplo o Smart Turn em ONNX) seguem o mesmo contrato. Modelos de áudio precisam de um reconhecedor que exponha o áudio (`capabilities.audio`: `websocketSTT`, `whisperSTT` ou `httpSTT` com `vad`); o Web Speech não expõe, então use um modelo de texto com ele. Um reconhecedor que detecta o fim do turno sozinho (`capabilities.endOfTurn`, marcando os resultados com `endOfTurn`) substitui o modelo. Sem provedor, ou enquanto ele carrega, está sem consentimento, falha ou demora, o silêncio decide. Troque em runtime com `setEndOfTurn(provedor | null)`; cada consulta custa o que o seu provedor custa.
- **Barge-in.** Fala por cima do bot (falando, ou exibindo uma resposta que ainda chega) chama `h4b.interrupt()`: a fala para, a resposta é cancelada e a mensagem fica só com as frases já faladas. Uma transcrição parcial precisa de `minWords` palavras; um resultado final sempre conta. Backchannels ("aham", "tá", "ok"…, uma lista por idioma; troque com `ignore`) nunca interrompem e são descartados. Apertar para falar enquanto o bot responde também interrompe. Com `bargeIn: false`, o reconhecimento pausa enquanto o bot fala.
- **Filtro de eco** (`EchoFilter`: `{ name, tail?, filter({ text, final, speech, language }) → texto }`): descarta o que o microfone ouve da própria fala do bot, para ele não se interromper nem responder a si mesmo. Consultado em cada transcrição parcial e resultado final enquanto o bot fala e por `tail` ms depois. Padrão `textEchoFilter({ threshold?: 0.6, minRun?: 2, tail?: 2000 })`: compara palavras, tudo ou nada, uma palavra sozinha sempre passa. `echo: false` desliga; `setEcho(filtro | null)` em runtime. Detalhes: [Filtro de eco](./conversation.md#filtro-de-eco).
- As respostas são faladas frase a frase enquanto chegam, então a fala começa antes de a resposta terminar.
- `phase` é `idle`, `listening`, `userSpeaking`, `waitingEndOfTurn` (até `endOfTurnAt`) ou `botSpeaking`; `interrupted` fica `true` depois que a pessoa cortou a última resposta. Toda interrupção, backchannel ou eco ignorado e fim de turno é informado no evento `voice.decision`.
- Provedores dizem se o áudio ou o texto saem da página (`remote`; o `webSpeechSTT` conta como remoto, porque navegadores como o Chrome mandam o áudio para o serviço deles) e podem exigir uma finalidade de consentimento (`consent`, veja [Consentimento](./consent.md)): enquanto ela não está concedida, são pulados, e retirá-la os para na hora: a escuta é abortada (mesmo se ainda estava abrindo) e o que foi ouvido é descartado, a fala em andamento para e um turno pendente passa a ser decidido pelo silêncio. Mostrar o aviso é do app. Provedores que abrem o microfone usam cancelamento de eco, supressão de ruído e ganho automático; o Web Speech cuida do próprio microfone.
- **Teste de ruído.** `checkNoise({ durationMs?: 1500, timeoutMs?, processing?: false, deviceId?, thresholds?, signal? })` abre o microfone, mede o ambiente e fecha; `measureNoise(stream, opções)` mede um stream que você abriu; `createNoiseMeter()` e `assessNoise()` trabalham com amostras ou níveis. O relatório traz `verdict` (`quiet`, `noisy`, `too-noisy`), `reasons`, o piso de ruído, a SNR e a flutuação. Uma abertura de frames no piso de entrada morta (−90 dBFS) ou abaixo fica de fora desse piso quando um frame mais alto chega; se nenhum chega, a abertura é o relatório. O `detectEndOfSpeech` (usado pelo `httpSTT`) sobe o limite de fala acima do piso de ruído (`margin`, `floorMs`). `noise: true` roda o teste antes do mãos-livres e troca para push-to-talk quando há ruído demais (`checkingNoise`, `noise`, `noiseFallback` no estado; evento `voice.noise`). Detalhes: [Ambientes com ruído](./conversation.md#ambientes-com-ruído).
- **Portão de nível.** `levelGate: true` (mãos-livres) aprende o volume das falas aceitas da pessoa e descarta fala `gapDb` mais baixa: vozes de fundo não interrompem o bot nem (com `scope: 'all'`) abrem turnos. Abre uma segunda captura enquanto ouve; `getState().userLevelDb`; `voice.decision` `reason: 'background'`. Detalhes: [Vozes por perto](./conversation.md#vozes-por-perto-o-portão-de-nível).
- **Sons de espera.** `fillers` (desligado por padrão, ADR 0032) toca interjeições gravadas ou geradas pré-carregadas por idioma enquanto espera o modelo (`thinking`, `700 ms`) ou a síntese da primeira frase (`opening`, `400 ms`), fora do histórico e das legendas, com transição `graceMs`/`fadeOutMs`, integração com o filtro de eco, estado `filling` / `'botFilling'`, troca em runtime por `setFillers()`/`setLanguage()` e eventos `voice.filler`. Detalhes: [Sons de espera](./speech.md#sons-de-espera).
- O `webSpeechSTT` se declara sem suporte fora de um contexto seguro (`http` simples), então `supported.stt` é `false` nesse caso, a não ser que outro provedor funcione.
- `webSpeechSTT({ continuous: 'auto' })` (padrão) usa o reconhecimento contínuo do navegador no segurar para falar e no mãos-livres, menos no Android, onde o Chrome repete o que já foi dito nesse modo: ali cada sessão ouve uma fala e o serviço de voz inicia a seguinte, então uma palavra dita bem na troca pode se perder. `continuous: true` força o modo contínuo do navegador e `false` o desliga em todos os aparelhos.

## voice-models

Provedores de fala que rodam modelos neurais na página (STT, TTS, VAD e alinhamento de palavras). Entram em `voice({ stt, tts, align })`; nada pesado é importado até um modelo carregar (passe `runtime: () => import('onnxruntime-web')` ou `onnx: () => import('onnxruntime-web')`). Todo provedor com modelo implementa `unload()` e aceita `idleUnloadMs?: number` para liberar memória após inatividade.

| Provedor | Opções |
|----------|--------|
| `piperTTS({ model, config, phonemizer, runtime, speaker?, noiseScale?, lengthScale?, noiseW?, sessionOptions?, cache?, size?, name?, durations?, idleUnloadMs? })` | Vozes do Piper (VITS). `piperVoice('pt_BR-faber-medium')` dá `{ model, config }` no Hugging Face. Velocidade pelo `length_scale` |
| `kokoroTTS({ model, tokenizer, voices, voice?, phonemizer, runtime, language?, sessionOptions?, cache?, size?, name?, durations?, idleUnloadMs? })` | Kokoro 82M. `kokoroModel({ dtype?: 'q8', voices, repo?, revision? })` dá os arquivos no Hugging Face. O idioma da voz segue a primeira letra (`p` → português do Brasil) |
| `transformersTTS({ name, pipeline, call?, prosody?, size?, idleUnloadMs? })` | Qualquer pipeline `text-to-speech` do transformers.js; `transformersProgress(onProgress)` adapta os eventos de progresso |
| `whisperSTT({ pipeline, language?, call?, vad?, deviceId?, silenceMs?, name?, size?, idleUnloadMs?, consent? })` | STT offline no navegador via `AsrPipeline` do transformers.js. Mapeia o idioma BCP 47 para a subtag principal (`pt-BR` → `pt`; `language: false` para modelos `.en`). Usa `vad` (recomendado: `sileroVad(...)`) ou fallback embutido por energia RMS |
| `sileroVad({ onnx, model?, sessionOptions?, cache?, fetch?, threshold?: 0.5, minSpeechMs?: 250, minSilenceMs?: 500, maxSpeechMs?: 30000, onsetPaddingMs?: 300, name?, size?, idleUnloadMs? })` | Silero VAD v5 ONNX (~1,8 MB) rodando localmente a 16 kHz / janelas de 512 amostras; `sileroVadModel()` fixa revisão, `bytes` exatos e SHA-256. `onsetPaddingMs` preserva o áudio pré-fala para não cortar a primeira sílaba |
| `whisperAligner({ pipeline, language?, call?, name?, size?, idleUnloadMs? })` | Mede os tempos por palavra de áudio sintetizado via `automatic-speech-recognition` do transformers.js (`return_timestamps: 'word'`, ex.: `onnx-community/whisper-tiny_timestamped`). Passe para `voice({ align })`. Funções: `asrWords(saída)`, `resample(amostras, taxa)` |
| `espeakPhonemizer({ module, wasm, data, voices?, cache?, size? })` | Texto para fonemas com espeak-ng (GPL-3.0, não incluído: você passa o build do piper-phonemize) |
| `workerTTS({ worker, config?, name?, size?, prosody?, idleUnloadMs? })` + `serveTTS(provedor \| (config) => provedor)` | Roda qualquer provedor com `synthesize` num Web Worker, e a síntese nunca congela a página. O `serveTTS` vai no arquivo do Worker; o `workerTTS` devolve o provedor para a página (`terminate()` / `unload()` para o Worker). Os pedidos esperam o Worker avisar que está ouvindo (`ready`), e a configuração é reenviada nessa hora, então um navegador que perde as primeiras mensagens enviadas a um Worker de módulo ainda carregando recebe a configuração mesmo assim. `trace(listener)` informa cada passo com um número por Worker; o `voice` emite esses passos como `voice.tts`. [Guia](./speech.md#rodando-o-modelo-num-worker) |

`durations: true` (ou `{ output: 'nome' }`) em `piperTTS`/`kokoroTTS` lê as durações de fonema do modelo e devolve tempos por palavra para as legendas; precisa de um modelo exportado com essa saída (Kokoro: `repo: 'onnx-community/Kokoro-82M-v1.0-ONNX-timestamped'`; as vozes oficiais do Piper não têm). Sem ela, a voz estima. O `workerTTS` repassa os tempos. [Guia](./speech.md#legendas-palavra-por-palavra).

Fontes (`ModelSource`): uma URL (absoluta ou relativa à página), `{ url, mirrors?, bytes?, sha256? }`, `huggingFace(repo, arquivo, { revision?, endpoint?, endpoints?, bytes?, sha256? })` (repo, arquivo e revisão não podem ter `..`, `\` nem `%`; `bytes` é conferido antes de `sha256` na rede e no cache, e uma divergência é baixada de novo), um `Blob`, um `ArrayBuffer`/`Uint8Array` ou uma função assíncrona que devolve qualquer um deles. `sourceUrls(fonte)` lista as URLs candidatas; `orderModelSources(urls, { timeoutMs?, signal?, fetch? })` sonda espelhos em paralelo com `HEAD` e coloca o primeiro OK na frente. `fetchModel(fonte, { onProgress?, signal?, cache?, fetch?, bytes?, sha256?, validate? })` baixa com progresso e guarda o arquivo no Cache Storage (`h4b-voice-models`; `cache: false` desliga); respostas HTML, corpos vazios, JSON inválido (`fetchJson`) e `.wasm` inválido são recusados antes de gravar e apagados se já estiverem em cache (assim como modelos que falham ao abrir no ONNX/WebAssembly); `clearModelCache()` apaga. Guia: [Síntese de voz e efeitos](./speech.md).

## voice-effects

`voiceEffects(cadeia | preset = 'clean', { effects? })` → uma cadeia de efeitos viva para `voice({ effects })`: `get()`, `set(cadeia | preset)`, `update(índice | id, patch)`, `setProsody(prosódia)`, `subscribe()`, `definitions()`, `render(áudio)`.

- Uma cadeia é JSON: `{ version: 1, name?, description?, prosody?: { rate?, pitch?, volume? }, effects: [{ type, id?, bypass?, ...parâmetros }] }`. Tipos e nomes de parâmetros seguem o Web Audio; os descritores de parâmetros seguem os Web Audio Modules; a prosódia usa as unidades do SSML (semitons, dB).
- Tipos de efeito: `highpass`, `lowpass`, `bandpass`, `peaking`, `lowshelf`, `highshelf`, `notch`, `allpass`, `gain`, `compressor`, `limiter`, `gate`, `varispeed`, `vibrato`, `tremolo`, `chorus`, `delay`, `reverb`, `distortion`, `ringmod`, `dispersion`. Acrescente os seus com `defineEffect({ type, label, params, process?, build?, tail?, speed?, ffmpeg? })`.
- Presets (`presets`): `clean`, `denoise`, `radio`, `telephone`, `megaphone`, `robot`, `underwater`, `cave`, `ice`, `chipmunk`, `giant`.
- `validateChain(cadeia)` lista todos os problemas; `chainSchema()` é o JSON Schema; `fx.render(áudio)` renderiza offline (com as caudas).
- Pontes: `toSSML(texto, prosódia, { language?, voice?, pitch?: 'st' | '%', fragment? })` e `toFFmpeg(cadeia | preset, { sampleRate?, prosody? })` → `{ filter, warnings, args(entrada, saída), command(entrada, saída) }` (valida a cadeia antes; rode `execFile('ffmpeg', args(...))`, nunca um shell; `command` está obsoleto).
- O pacote só precisa do `@handsforbots/voice` para tipos: cadeias, SSML e exportação para FFmpeg funcionam também fora do H4B (um script de build, um servidor).

## keyboard

`keyboard({ talk?: 'Alt+KeyM', interrupt?: 'Escape', palette?: 'Mod+KeyK', target? })`. Segure `talk` para falar, enviado ao soltar (alterna em mãos-livres), `interrupt` para a fala e cancela o turno atual, `palette` emite `keyboard.palette` para a sua paleta de comandos. `false` desliga um atalho. Os atalhos ignoram eventos sintéticos (`isTrusted`), composição de IME e eventos sem `key`; `talk` e `interrupt` não agem em inputs, textareas, selects e contenteditable.

## inputs

- `camera({ facingMode?, maxSide?: 1280, mimeType?, quality? })`: serviço `open(video?)`, `capture(pergunta?)` (envia uma foto), `frame()`, `startFrames(intervalMs)` (último quadro como contexto `camera.frame`), `stopFrames()`, `close()`.
- `files({ accept?, maxSizeMB?: 10, maxFiles?: 5 })`: serviço `pick(pergunta?)`, `attach(arquivos, pergunta?)`.
- `gui({ route?, selection?, declarative?, idle?, root? })`: a rota como contexto (`gui.route`, ligado por padrão: só o caminho e o título; `route: { query: true, hash: true }` acrescenta essas partes, que muitas vezes levam tokens); o texto selecionado como contexto (`gui.selection`, até 1000 caracteres) só com `selection: true`; os atributos `data-h4b-say`, `data-h4b-command` + `data-h4b-args`, `data-h4b-context` + `data-h4b-value` só com `declarative: true`, e só para cliques feitos pela pessoa (`event.isTrusted`; `el.click()` de um script não faz nada). `data-h4b-context="route"` e `"selection"` são reservados e ignorados com `error`. `root` limita os atributos declarativos a um elemento. `idle: { minutes, text }` reengaja uma vez após inatividade.
- `sensors({ enable?, throttleMs? })`: `geolocation`, `orientation`, `network` como sinais de contexto, opt-in via `enable` ou pelo serviço.

## guided

`guided({ tours?, autoStart?, language?, narrate?, vocabulary?, sectionsAttribute?, gallery?, targetsAttribute?, allowAssistantSelectors? })`. Ações: `guided_tour` (`{ name }` ou `{ steps }`), `guided_highlight` (`{ target, text?, title? }`), `guided_close`, além de `show_section` (com `sectionsAttribute`) e `image_gallery` (com `gallery: true`). Um passo: `{ title?, text, target?, next?, previous?, close? }`; os alvos são encontrados também dentro de shadow roots abertos (ex.: `#chat_input` no widget). Quando o assistente ou um agente chama `guided_highlight` ou envia seus próprios `steps`, o alvo é um nome, não um seletor (os tours que você definiu em `tours` mantêm seus seletores, seja quem for que os inicie): `checkout` quer dizer `[data-h4b-target="checkout"]` (troque o atributo com `targetsAttribute`), o widget nunca é vasculhado, e `guided_highlight` responde `{ shown: true }` exista ou não o alvo, para que um modelo não sonde a página (`meta[content^="a"]`). O seu código (`h4b.get('guided')`, tours iniciados pelo usuário) continua aceitando seletores CSS; `allowAssistantSelectors: true` os devolve ao assistente. Com um tour aberto, "próximo", "voltar", "pular" (e equivalentes em inglês), digitados ou falados, navegam; outras perguntas continuam indo ao assistente.

## expose-webmcp

`webmcp({ include?: 'explicit' | 'all', prefix?, modelContext? })`. Publica ações para agentes do navegador via `document.modelContext` (origin trial do Chrome). Por padrão, só ações cujo `exposeTo` inclua `'agent'`. As chamadas passam pelo kernel: validação, interceptadores, confirmação quando a ação pede, e registro visível no histórico (rota `agent`). Uma ferramenta se recusa a rodar se a ação dela foi removida, trocada ou deixou de ser exposta a `agent`, mesmo que o navegador ainda a liste.

## mcp-apps

Renderiza [MCP Apps](https://modelcontextprotocol.io) (recursos `ui://`, `text/html;profile=mcp-app`) que o seu backend, como cliente MCP, envia como `ui.surface` (`kind: 'mcp-app'` / `component: 'mcp-app'`) com `payload` `{ html, toolName?, input?, result?, csp? }`. O app roda num iframe com sandbox (`allow-scripts`, origem opaca; formulários só com `allowForms: true`) e CSP restritiva (`form-action 'none'`, `base-uri 'none'`) posta antes de qualquer marcação do app, então nenhum script do app roda antes dela. Os domínios declarados em `csp` precisam ser `https://host[:porta]` ou `https://*.host`; `allowDomains` mantém só os da sua lista (`[]` não libera nenhum). A CSP limita o que o app carrega, não para onde ele navega: o JSON-RPC passa por um `MessageChannel` que o primeiro documento do app abre (handshake com nonce); quando esse documento é trocado o canal fica para trás, então a página nova não tem ponte, e o iframe sair da página ou `unmountMcpApp(elemento)` a fecha. O H4B é o host: `ui/initialize`, entrada e resultado da ferramenta depois do `initialized`, `tools/call` ligado às ações do H4B listadas em `allowTools` (nenhuma por padrão; origem `agent`, registrado no histórico), `size-changed`. Desligados até você ligar: `ui/message` como entrada do usuário (`allowMessages: true`; no máximo uma por segundo e 20 por app, 4000 caracteres, `messageRate`) e `ui/update-model-context` como sinal de contexto (`allowModelContext: true`; até 16 KB). `ui/open-link` abre http(s) sem credenciais, no máximo um por segundo e 10 por app (`linkRate`); `confirmLink(url)` pode perguntar à pessoa antes.

```ts
widget({ renderers: { 'mcp-app': mcpAppRenderer({ allowTools: ['filter_orders'] }) } })
// ou na sua própria UI: elemento.append(mountMcpApp(h4b, props, { allowTools }))
```

Quando usar o CopilotKit como dono do chat (Modo A), o próprio CopilotKit já renderiza MCP Apps e superfícies A2UI, então não é preciso montar o renderizador do H4B ali.

## a2ui

`a2ui({ catalogs?, allowActions?, reportDataModel?: true, reportCapabilities?: false })`: host headless A2UI 1.0 sobre `@a2ui/web_core`. A apresentação e a renderização ficam com o app host (React, Lit, Angular, Vue ou um renderer próprio).

- `catalogs`: catálogos A2UI 1.0 aceitos pelo `MessageProcessor`; o padrão é `[basicCatalog]` (reexportado junto com `MessageProcessor` de `@a2ui/web_core/v1_0`).
- `ui.surface` (`kind: 'a2ui'`): aplica `snapshot` (inclusive snapshots reidratados do histórico restaurado do assistente), `delta` (JSON Patch sobre o conteúdo de atividade `a2ui-surface` do AG-UI ou operações A2UI diretas) e `delete`, e limpa as superfícies no `h4b.reset()`.
- `allowActions`: nomes de ações do H4B que interações da superfície podem executar localmente (`origin: 'agent'`, passando `action.context`). Qualquer outra ação da superfície vira um sinal `trigger` `gui-event` (`source: 'a2ui'`) levando `action.userMessage` (quando não vazio) e a parte de dados `a2ui.action`.
- `reportDataModel` (`true` por padrão) e `reportCapabilities` (`false` por padrão): anexam modelos de dados das superfícies ativas (`sendDataModel: true`) como `a2ui.dataModel` e capacidades do renderer A2UI 1.0 como `a2ui.capabilities` em `request.before`.

```ts
const a2uiService = h4b.get('a2ui')!
// O seu renderer React / Lit / Angular / Vue lê a2uiService.processor / getState()
// e encaminha interações do usuário com a2uiService.dispatchAction(action)
```

`A2UIService`: `processor` (`MessageProcessor` subjacente de `@a2ui/web_core`), `getState()` (`{ surfaces }`), `getSurface(surfaceId)`, `subscribe(listener)`, `process(messages)`, `dispatchAction(action)`, `deleteSurface(surfaceId)`. Quando usar o CopilotKit como dono do chat (Modo A), o próprio CopilotKit já gerencia e renderiza superfícies A2UI.

## captions

`captions({ scope?: 'chunk' | 'message', follow?: 'auto' | 'voice' | 'text', pace?, reducedMotion?: 'auto' | 'instant' | 'words', cutOnInterrupt?: true })`: legendas palavra por palavra e cadência de leitura (ADRs 0020 e 0021). Funciona com ou sem `voice`: em `follow: 'auto'` (padrão), segue `voice.word` quando a resposta é falada e roda a cadência de leitura em texto nos demais casos; `follow: 'text'` sempre usa cadência de texto; `follow: 'voice'` só escuta `voice.word`. Serviço `captions`: `getState()` → `{ status: 'speaking' | 'gap' | 'idle', messageId?, from?, to?, words, active, ended?, replyEnded?, driver? }` (cada palavra: `text`, `from`, `to`, `state: 'spoken' | 'active' | 'upcoming' | 'skipped'`, além de `start`, `end`, `quality`, `source`), `subscribe()`, `progress()` (0 a 1 da palavra ativa; leia a cada quadro), `forMessage(id)` (store independente por resposta, para balões de fala), `skip()`, `scope`, `follow`. No modo texto, `cutOnInterrupt` (padrão `true`) corta a resposta interrompida no que já apareceu. Primitivos avulsos: `createCadence()` em `@handsforbots/captions/cadence` e `renderCaption()` / `<h4b-caption mode="karaoke|reveal" aria="mirror|standalone">` em `@handsforbots/captions/element`. O widget usa `renderCaption` (`captions: boolean | { mode }`); em React ou Vue, leia qualquer store de legenda com `useCaption(store)`. Guia: [Legendas palavra por palavra](./speech.md#legendas-palavra-por-palavra).

## cues

`cues({ channels, rules?, classify?, report?: false, action?: true, sync?: 'speech' })`. Deixas são categorias de apresentação com vocabulário fechado a que a página reage: o humor de um personagem, o cenário, a urgência de um atendimento, o modo da conversa (ADR 0018). Cada canal declara seus valores (códigos, `[A-Za-z0-9_.:-]{1,64}`), um `default`, `persist` (`'message'`, o padrão, volta ao `default` numa mensagem sem valor; `'sticky'` mantém o anterior) e, opcionalmente, uma política `repeat` por valor. O rótulo exibido e o que cada valor faz são seus.

```ts
cues({
  channels: {
    tom: {
      values: ['neutro', 'curioso', 'contente', 'empolgado', 'confuso', 'serio', 'ofendido'],
      default: 'neutro',
      repeat: {
        confuso: { levels: [2, 4] },                        // nível 2 a partir do 2º seguido, 3 a partir do 4º
        ofendido: { max: 1, by: 'count', then: 'serio' },  // avisa uma vez por conversa
      },
    },
    cenario: { values: ['dia', 'noite', 'oficina'], default: 'dia', persist: 'sticky' },
  },
  classify: (fonte) => (fonte.url?.includes('/projetos/') ? ['projetos'] : []),
  rules: [
    { when: { taxonomy: 'projetos' }, set: { tom: 'empolgado' } },
    { when: { event: 'action.failed' }, set: { tom: 'confuso' } },
  ],
  report: true,
})
```

Os valores vêm de três lugares, todos validados: um valor fora da lista vira o `default` e um canal desconhecido é descartado, os dois com `error` (`source: 'cues'`).

- **Estímulo do backend**: `ui.effect` com `name: 'cues'` e `{ tom: 'curioso' }` ou `{ tom: { value: 'confuso', level: 3 } }`, mais um `messageId` opcional. Sem ele, o valor vai para a próxima resposta com texto do turno. Aparece na hora, com `pending: true`, e é guardado quando a mensagem termina; nomear uma mensagem já guardada a decide de novo.
- **Ação `set_cues`**: para backends que só usam tool calling. O JSON Schema tem um `enum` por canal (com a `description` do canal); roda para as origens `assistant` e `agent` sem confirmação e devolve o estado aplicado. `action: false` a deixa de fora; uma string a renomeia.
- **Regras**: `{ when, set, priority? }`, rodadas quando uma mensagem do assistente termina. O `when` é uma função de `{ message, text, sources, taxonomies, actions, errors, interrupted, trigger }` ou um objeto em que todas as chaves precisam bater: `source` (`urlPrefix`, `trail`, `title`, `taxonomy`), `taxonomy` (vinda do `classify(fonte)`), `action`, `event` (`error`, `action.failed`, `interrupted`), `trigger` (a modalidade que abriu o turno) e `text` (uma RegExp).

Precedência por canal e mensagem: backend, depois regras (maior `priority`; no empate, a última declarada), depois `sticky` ou `default`. A política de repetição vem por último. `levels` sobe o nível conforme o valor se repete (`by: 'streak'`, o padrão, conta mensagens seguidas; `'count'`, a conversa inteira); um nível mandado pelo backend fica dentro da faixa declarada. `max` limita quantas vezes o valor vale: passado o limite, ele vira `then` (ou o `default`), guardado com `from: 'repeat'` e `requested`. A H4B só aplica a política ao que a página mostra; o que o assistente diz continua sendo do backend, então ligue o `report` junto com `max`: toda requisição leva o sinal de contexto `cues.state` (`{ tom: { value, streak, count, level, requested? } }`).

Com `voice`, uma resposta que vai ser falada (`voice.track`) mostra as deixas quando o primeiro trecho dela começa a tocar (`voice.speech` com o `messageId` dela), e não quando chega: o personagem muda quando a voz chega naquela resposta, depois do que ainda estava tocando, sem atraso fixo. Também mostra se esse trecho falhar ou for pulado, e no `h4b.interrupt()`. Respostas que não são faladas mostram na chegada, e tudo mostra na chegada com `sync: 'arrival'`. Até lá o `getState()` mantém o estado anterior; o `report` e o resultado do `set_cues` já levam o que foi decidido. Respostas sem texto (só chamadas de ferramenta) não recebem deixas. Cada resposta guarda o que foi decidido numa parte `data` chamada `cues` (`{ tom: { value, level, from, requested? } }`). Por isso o storage, a restauração e o `tab-sync` trazem o estado de volta e as contagens são refeitas a partir do histórico; as regras nunca rodam de novo sobre mensagens antigas, e o `reset()` volta aos padrões. A parte fica na página: os transportes AG-UI e HTTP só mandam de volta o texto do assistente, então o backend sabe do estado pelo `report`.

No backend, `readCuesState(origem, permitidos, { maxCount?, maxLevel? })` de `@handsforbots/cues/server` lê o estado informado sem depender do core nem do navegador. A `origem` pode ser o array `context` do AG-UI (a entrada cujo valor começa com `cues.state: `), o objeto de contexto do transporte HTTP (`{ 'cues.state': [estado] }`), um array de sinais ou o próprio estado (objeto, `cues.state: {…}` ou JSON). `permitidos` diz os valores de cada canal, como lista ou com a mesma declaração que a página usa. Ficam só canais permitidos cujo `value` (e `requested`) são permitidos, com `streak` e `count` inteiros de 0 a `maxCount` (10000) e `level` de 1 até o que os `levels` da declaração permitem (`maxLevel`, 16, para listas simples); o resto é deixado de fora, e a função nunca lança.

```ts
import { readCuesState } from '@handsforbots/cues/server'

const deixas = readCuesState(input.context, { tom: ['neutro', 'curioso', 'confuso', 'serio', 'ofendido'] })
if (deixas.tom?.requested === 'ofendido') promptDoSistema += '\nVocê já avisou o visitante uma vez; responda curto e sério.'
```

O estado vem do navegador, então qualquer um pode forjá-lo: use-o para escolher as palavras da resposta. Uma regra que precisa valer, como avisar só uma vez, precisa de uma contagem que o próprio backend guarda.

O serviço `cues` tem `getState()` (por canal: `value`, `previous`, `streak`, `count`, `level`, `from`, `requested?`, `messageId?`, `pending?`), `subscribe()`, `channels` e `schema()`. Eventos: `cue.changed` (`{ channel, ...estado }`, quando algo mudou) e `cue.repeat` (`{ channel, value, level, streak, count, replaced?, messageId }`, quando um nível é alcançado ou um valor é trocado). No React, `useStore(useH4B().get('cues'))`; no Vue, `useStore(useService('cues'))`. O widget espelha cada canal em `data-cue-<canal>` e `data-cue-<canal>-level` no `<h4b-chat>`, para o CSS:

```css
h4b-chat[data-cue-tom='confuso'][data-cue-tom-level='3'] .avatar { animation: tremer 0.6s; }
```

## conversation-state

`conversationState({ sections?, updates?: 'response' | 'manual' | StateUpdater, action?: true, persist?: true, send?: true, maxChars?: 4000, maxRemovals?: 3, journal?: 50, screen?, wait?: 2000 })`. O estado explícito da conversa (ADR 0019): assunto, objetivo, profundidade, entidades, decisões, fatos com fonte e pendências, como afirmações atômicas com fonte, data, escopo e confiança. Vai em toda requisição como o sinal de contexto `conversation.state`, separado das mensagens. O backend só o muda por operações (`set`, `add`, `update`, `remove`) que a página confere antes: um fato precisa de um trecho achado, tal como foi escrito, na mensagem que ele cita; o que o usuário afirmou só muda com evidência do usuário; e uma atualização com remoções demais ou acima do limite de tamanho é recusada inteira. As atualizações vêm com a resposta (`ui.effect` `conversation.state` ou a ação `update_conversation_state`), por um canal à parte (`httpStateUpdater({ url })`) ou só da página. Seções com `writer: 'server'` guardam estado determinístico que o seu servidor escreve durante a run (`ui.effect` `conversation.state.server`, `conversationStatePatch()`), sem evidência e fora do `maxChars`. Serviço `conversationState`: `getState()`, `subscribe()`, `view()`, `update()`, `revert()`, `history()`, `settled()`; evento `conversation.state`. No backend, `readConversationState` (tipado com `{ sections }` de `defineSections`), `conversationStatePatch`, `stateItems`, `stateUpdateSchema` (parâmetros da ação), `conversationStateSchema` (saída estruturada que só aceita ops aplicáveis) e `conversationStatePrompt(sections?, { opShape? })` (seções, regras e, salvo com `opShape: false`, o JSON de uma op) de `@handsforbots/conversation-state/server`. Guia: [Estado explícito da conversa](./conversation-state.md).

## memory

Montado pelo `createH4B` por padrão; `createH4B({ memory: { … } })` ajusta, `memory: false` desliga, e um `memory(...)` em `plugins` o substitui.

`memory({ send?: 20 | 'all' | 'none', keep?: 100 | 'all', compact?: 'local' | false | Summarizer, maxSummaryChars?: 4000 })`. Conta **turnos** (um job do kernel: uma mensagem do usuário e a resposta, um `runAction`, um `push`; as mensagens levam `turnId`). Envia os últimos `send` turnos e resume os anteriores no sinal de contexto `memory.summary` (`'local'` sem LLM, ou `httpSummarizer({ url })` → o seu backend recebe `{ previous, messages }` e responde `{ summary }`); guarda os últimos `keep` turnos no histórico, removendo só o que já está no resumo. `compact: false` não envia resumo nenhum; um `Summarizer` que devolve `''`/`null` não deixa resumo. Serviço `memory`: `options`, `summary`, `view(request)`, `maintain()`; evento `memory.changed`. Guia: [Persistência, memória e privacidade](./persistence.md).

## storage-local

Guarda a conversa no navegador. **Criptografada por padrão** (AES-GCM): a chave fica fora do dado guardado e expira, então depois do prazo não sobra nada legível, mesmo que a pessoa nunca volte ao site.

```ts
storageLocal() // chave num cookie que expira após 30 min sem uso
storageLocal({ keySource: cookieKey({ ttlMinutes: 15, path: '/app' }) })
storageLocal({ keySource: backendKey({ url: '/api/h4b/key' }) }) // o seu servidor guarda a chave e decide quando ela expira
storageLocal({ retention: 'tab', userChoices: ['key', { ttlMinutes: 5 }] })
```

| Opção | Padrão | |
|---|---|---|
| `encrypt` | `true` | `false` guarda JSON legível (e descarta sobras criptografadas) |
| `keySource` | `cookieKey()` | `cookieKey({ ttlMinutes: 30, name: 'h4b-key', path: '/', domain?, sameSite: 'Strict' })` ou `backendKey({ url, ttlMinutes?, headers?, credentials: 'same-origin', fetch? })` |
| `retention` | `'key'` | `'key'` (até a chave expirar), `{ ttlMinutes }` (também apaga após esse tempo sem atividade), `'tab'` (sessionStorage, some ao fechar a aba) |
| `userChoices` | `[]` | Retenções que quem usa o site pode escolher; o widget as mostra |
| `key` | `'h4b:conversation'` | |

- A chave no cookie é renovada a cada carregamento e gravação (`Max-Age`, `SameSite=Strict`, `Secure` em https). Em https, sem `domain` nem `path` diferente de `/`, o cookie se chama `__Host-h4b-key`, para que um subdomínio vizinho não consiga plantar um; se aparecerem dois cookies com o nome da chave, a chave e a conversa são descartadas. Ela é legível pelos scripts da página e vai no cabeçalho `Cookie` de toda requisição ao `path` (uns 60 bytes); use `backendKey` se isso for um problema.
- O registro salvo é versionado e amarra seu horário e o id da conversa à cifragem (dados adicionais do AES-GCM), então editar `savedAt` no `localStorage` para estender o prazo o torna ilegível. Registros de alphas anteriores são descartados. Uma conversa malformada é recusada com `error` (`source: 'storage-local'`), e uma falha da fonte de chave também; o registro fica para o próximo carregamento.
- Protocolo do `backendKey`: `GET url` → `200 { "key": "<base64url, 32 bytes>" }` (renovando) ou `404`; `POST url` → `200` com a chave existente ou uma nova. O servidor reconhece o usuário pela própria sessão (cookie HttpOnly, enviado com `credentials: 'same-origin'`). A chave é buscada a cada carregamento e gravação e fica só em memória. Não responda esse endpoint com CORS permissivo (`Access-Control-Allow-Origin` ecoando qualquer origem com credenciais): outro site poderia ler a chave.
- Sem chave, o dado não pode ser lido: ele é apagado no próximo carregamento ou pela varredura que roda a cada minuto. Se não houver fonte de chave (sem Web Crypto, cookies bloqueados), nada é salvo e o `save()` reporta um `error` com origem `storage`.
- Blobs viram marcadores.
- **Não protege contra XSS:** um script injetado na página consegue ler a chave. Isto limita o tempo em que a conversa fica legível no navegador.
- Exige a finalidade de consentimento `persistence` quando o `createH4B` tem `consent`: nada (nem o cookie da chave) é gravado antes de ela ser concedida; ao revogar, a conversa, a escolha de retenção e a chave são apagadas (o `backendKey` recebe `DELETE url`). Veja [Consentimento](./consent.md).

## storage-backend

Guarda a conversa no seu servidor.

```ts
storageBackend({ url: '/api/h4b/conversation', retention: 'server', userChoices: [{ ttlMinutes: 30 }, 'tab'] })
```

`GET url` carrega (`200` com o snapshot, ou `204`/`404`), `PUT url` salva o snapshot (JSON, Blobs viram marcadores), `DELETE url` apaga. Toda requisição leva `X-H4B-Conversation` (um id aleatório guardado no localStorage, ou no sessionStorage com `'tab'`, para que uma aba fechada não o alcance mais) e `X-H4B-Retention` (`server`, `tab` ou o TTL em minutos); o seu servidor aplica a retenção. Quem tem o id consegue ler a conversa: vincule-o à sessão do usuário quando houver uma. Opções: `url`, `retention` (`'server'`), `userChoices`, `headers`, `credentials` (`'same-origin'`), `fetch`, `idKey`.

Com `createH4B({ consent })`, exige `persistence`, envia as finalidades concedidas em `X-H4B-Consent` (por exemplo `persistence,review`) e salva de novo quando elas mudam; ao revogar, envia `DELETE` e esquece o id. Veja [Consentimento](./consent.md).

## Retenção

Os dois storages fornecem o serviço `retention` (`RetentionControl` no `core`): `current`, `choices` (o padrão do desenvolvedor seguido de `userChoices`), `location` (`'browser'` ou `'server'`), `encrypted`, `keyTtlMinutes`, `set(retenção)` (move o que está guardado e lembra a escolha neste navegador, para todas as abas) e `subscribe`. O widget mostra um botão 🔒 com onde a conversa fica, as escolhas e *Apagar a conversa agora* (`widget({ showPrivacy: false })` esconde).

## tab-sync

`tabSync({ mode?: 'sync', channel?, throttleMs?, context? })`. Todo app H4B na mesma origem divide o canal padrão `h4b:default`: dê a cada app o seu `channel` (`tabSync({ channel: 'loja' })`) para que não misturem conversas. Snapshots de outras abas são conferidos (`parseSessionSnapshot`) antes de aplicados; os ids de chamadas já executadas são unidos, então uma chamada que outra aba rodou não roda de novo.

| `mode` | Comportamento |
|---|---|
| `sync` (padrão) | As abas compartilham uma conversa; históricos da mesma conversa são mesclados por id de mensagem, uma conversa diferente substitui |
| `notify` | Cada aba tem a sua conversa; as outras recebem o evento `tabs.activity` (`{ kind: 'action', name, origin, ok, error? }`, `{ kind: 'turn', phase, route }` para turnos do assistente, `{ kind: 'reset' }`, mais `tab` e `at`) e um sinal de contexto `tab-sync.activity` com as últimas `context.limit` (10) atividades, para o assistente saber; `context: false` deixa só o evento |
| `off` | Abas isoladas: nada é transmitido |

Com `notify` ou `off`, use a retenção `'tab'`: senão abas que gravam na mesma chave do localStorage (ou no mesmo id do backend) sobrescrevem a conversa uma da outra.

O `tab-sync` não depende de consentimento: ele não guarda nada, só compartilha a conversa em memória entre as abas abertas.

## consent

Conjuntos de regras e utilitários para o `createH4B({ consent })` (o mecanismo em si fica no `core`). Guia: [Consentimento](./consent.md).

- `lgpd`, `gdpr`, `ccpa`, `optIn` e `presets` (os quatro): pontos de partida com as finalidades `persistence`, `review` e `analytics`; também em `@handsforbots/consent/rules/*.json`.
- `loadConsentRules(url, { parse?, fetch? })`: busca um conjunto ou uma lista (JSON, ou YAML com `parse: YAML.parse`) e valida.
- `regionFromMeta(name = 'h4b-region')`, `regionFromUrl(url)`: a região de quem visita, pela página ou por um endpoint seu. `regionFromMeta` só lê `<meta>` dentro do `<head>` e não dá região quando há mais de uma com o nome, então HTML injetado não escolhe o regime; prefira `regionFromUrl` ou uma região decidida pelo seu servidor.
- `redact({ patterns?, custom?, replace?, media?: 'omit' | 'keep', hooks?: ['storage.before'], when? })`: anonimiza e-mails, telefones, CPF, CNPJ e números de cartão (e mídia) no que é guardado, opcionalmente só enquanto uma finalidade (por exemplo `review`) estiver concedida. Também `redactText`, `redactMessages`, `redactor`, `PATTERNS`.

## testkit

Para quem escreve plugins e transportes: `scriptedTransport`, `reply`, `citedReply` (fontes, texto limpo e citações, como um backend com RAG), `eventually`, `waitForIdle` e `transportConformance(nome, { create(cenário) })`, uma suíte Vitest (resposta em texto, ida e volta de ação, erro do backend, cancelamento, e `duplicateCall`: o mesmo `callId` entregue duas vezes roda uma vez; pule com `skip: ['duplicateCall']` se o seu protocolo não consegue expressá-lo) em que todos os transportes deste repositório passam.

## observability

`observability({ includeContent?: false, clientEnvironment?: false, propagateTo?, exposeGlobal?: false, ...opçõesDoCreateObservability })`. Turnos, fases por rota, ações, sinais e estímulos como eventos semânticos, além da latência percebida por rota (`h4b_first_response_ms`, `h4b_turn_duration_ms`) para calibrar comandos diretos frente às respostas do LLM, para Grafana (Faro/OTel), Langfuse e LangSmith. Com `voice`, também registra cada trecho falado (`voice.speech.start`, `.end`, `.error`), `voice.decision` (transcrições só com `includeContent`) e cada evento `voice.tts` como `voice.tts.<evento>` (carga do modelo, fala durante a carga, vida do Worker de fala), o teste de ruído como `voice.noise` (veredito, motivos, níveis, `action`) e o portão de nível como `voice.level.<evento>` (`monitor.open`, `monitor.close`, `learned`, `learn.skipped`); os erros levam `code` e `stage`. Com `cues`, registra `cue.changed` e `cue.repeat` (só códigos). Sem `includeContent`, os erros (turno, ação, estímulo, kernel) guardam só `name`, `code`, `stage` e `source`, nunca a mensagem nem os argumentos, e os eventos de voz e de deixas guardam uma lista fixa de campos estruturais (fase, provedor, ids, números, códigos), nunca texto falado nem URLs; as prévias enviadas aos exportadores também mascaram tokens, e-mails, IBANs e sequências longas de dígitos. Com `clientEnvironment: true`, registra o navegador no início (`client.environment`: `userAgent`, `language`). O `withFetch` só põe cabeçalhos de trace na mesma origem, a não ser que `propagateTo` (prefixos de URL, `RegExp`s ou uma função) permita mais, para os ids de trace não chegarem a terceiros; o `getTraceHeaders()` não mudou. Os atributos da conversa vão em todo span e, pelo `getTraceHeaders()`, ao seu backend como W3C `baggage`; exposições e o primeiro turno do visitante em cada conversa viram `experiment.exposed` e os contadores `h4b_experiment_exposed_total` e `h4b_conversation_engaged_total`, inclusive exposições de antes do `analytics` ser concedido. `@handsforbots/observability/server` lê o cabeçalho no seu backend ([Experimentos](./experiments.md)). `exposeGlobal: true` (opt-in) publica `.getTimeline()`, `.getMetrics()`, `.getExporterStatus()` e `.getPolicyStats()` em `globalThis` sob a chave de identidade do semantic-event-observability após o `init`, para outros scripts na página lerem telemetria sem importar o plugin.

Para depurar no celular, sem devtools: adicione o exporter `devPanel` (`observability({ exporters: ['memory', 'devPanel'] })`) e ligue-o naquele navegador com `localStorage.setItem('semantic-event-observability:debug', 'true')`, depois recarregue. Um painel flutuante lista os eventos recentes. **export** baixa esses eventos junto com o navegador (`environment`: user agent, idioma, plataforma, tamanho da tela), **−** recolhe o painel até a barra do título (a escolha fica neste navegador) e **×** desliga o painel. Veja [`packages/semantic-event-observability`](../../packages/semantic-event-observability/README.md) e [`examples/OBSERVABILITY.md`](../../examples/OBSERVABILITY.md).
