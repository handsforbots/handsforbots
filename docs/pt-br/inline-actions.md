# Comandos inline na fala

Comandos inline permitem que o assistente embuta ações ***fire-and-forget*** diretamente no stream de texto — como `[@wink]` ou `[@open_gallery {"id":"autotrac"}]` — para executarem pelo `ActionRegistry` na **palavra exata** em que o bot as menciona, sincronizadas com `@handsforbots/voice` (ADR [0020](../adr/0020-legendas-palavra-por-palavra.md)) ou `@handsforbots/captions` (ADR [0021](../adr/0021-legendas-sem-voz-cadencia-e-apresentacao.md)).

Decisão arquitetural completa: [ADR 0031](../adr/0031-acoes-inline-na-fala.md).

## Quando usar cada canal

O Hands for Bots tem seis canais complementares. Escolha conforme quem dispara, se precisa de retorno para o LLM e se é estado macro da mensagem ou um momento pontual na fala:

| Canal | Quem dispara | Precisa de LLM? | Round-trip ao LLM? | Escopo e timing | Uso típico |
|---|---|---|---|---|---|
| **`@handsforbots/menu`** | Visitante direto | Não | Não (tool call sintética) | Imediato, determinístico | Navegação, comandos rápidos, atalhos |
| **`action.call` (`ActionRegistry` via tool calling)** | Assistente / agente externo | Sim | Sim (devolve resultado ao LLM) | Nível de turno, suporta `destructive` + `confirm` | Consultas, mutações, formulários, qualquer efeito crítico ou com retorno |
| **`@handsforbots/cues`** | Backend / `set_cues` / regras no cliente | Opcional | Opcional | Estado macro por mensagem (`persist: 'message' \| 'sticky'`, `streak`, `count`, `levels`, `max`) | Clima/tom base, cenário, urgência, modo da conversa |
| **`inlineCitations` (`[c1]`)** | Backend / transporte | Sim | Não | Âncoras UTF-16 posicionadas no texto | Referências a fontes do RAG |
| **`inlineMedia` (`[m1]`)** | Backend / transporte | Sim | Não | Ids de mídia conhecida do turno | Imagens, gráficos e vídeos inline |
| **`@handsforbots/inline-actions` (`[@...]`)** | Assistente no stream de texto | Sim (até LLMs só-texto) | Não (fire-and-forget) | Offset UTF-16 exato na fala (`voice.word` / `captions`) ou chegada | Micro-atuações (careta, gesto), abrir galeria ao dizer *"olha aqui como ficou"*, chatbots legados sem tool calling |

## Sintaxe

Os delimitadores padrão são `[@` e `]` (ASCII, com balanceamento 1-para-1 para que `}]` após o JSON coincida com a emissão natural dos LLMs, sem colisão com `[c1]`, `[m1]`, Markdown `[label](url)`, arrays 2D `[[1], [2]]` nem colchetes comuns):

- **Sem argumentos:** `[@wink]` ou `[@character.wink]` → `{ name: 'wink', args: {} }`
- **Com argumentos JSON:** `[@open_gallery {"id":"autotrac"}]` → `{ name: 'open_gallery', args: { id: 'autotrac' } }`
- **Migração da v1 (opt-in):** passe `{ delimiters: ['[•', '•]'], legacyV1: true }` para aceitar `[•{"action":"myPlugin.alert","params":"Olá"}•]`, mantendo toda a validação do `ActionRegistry` e sem `window[...]`.

O scanner em streaming rastreia strings JSON e profundidade de `{}`/`[]` (evitando fechar cedo em `]` dentro de strings ou arrays aninhados), aborta um marcador quebrado ao encontrar uma nova abertura (preservando o texto intermediário) e, com os delimitadores padrão `['[@', ']']`, recupera automaticamente quando o modelo omite o `]` logo após um objeto JSON raiz completo e seguro `{...}`.

Qualquer marcador fechado que case com os delimitadores — válido, desconhecido, malformado, inseguro ou acima de `maxPerMessage` — é **sempre removido do texto** para nunca vazar para Markdown, legendas, TTS ou histórico salvo.

## Dois modos de extração

### 1. Backend consciente de H4B (AG-UI / HTTP)

Extraia no servidor com `inlineActions()` do `@handsforbots/core` (zero dependências de navegador), envie o texto já limpo em `TEXT_MESSAGE_CONTENT` / SSE e envie as ações posicionadas em `h4b.inline.actions` (AG-UI) ou `inline_actions` (HTTP):

```ts
import { inlineActions } from '@handsforbots/core'

const extrator = inlineActions({
  known: ['wink', 'open_gallery'],
  maxPerMessage: 10,
})

for await (const delta of llmStream) {
  const { text, actions } = extrator.push(delta)
  if (text) sendAgui({ type: 'TEXT_MESSAGE_CONTENT', messageId, delta: text })
  if (actions.length) {
    sendAgui({ type: 'CUSTOM', name: 'h4b.inline.actions', value: { messageId, actions } })
  }
}
const resto = extrator.end()
if (resto.text) sendAgui({ type: 'TEXT_MESSAGE_CONTENT', messageId, delta: resto.text })
if (resto.actions.length) {
  sendAgui({ type: 'CUSTOM', name: 'h4b.inline.actions', value: { messageId, actions: resto.actions } })
}
```

No cliente, monte `inlineActionsPlugin()`:

```ts
import { createH4B } from '@handsforbots/core'
import { inlineActionsPlugin } from '@handsforbots/inline-actions'
import { agui } from '@handsforbots/transport-agui'

const h4b = createH4B({
  actions: [
    {
      name: 'open_gallery',
      description: 'Abre a galeria do projeto',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
      handler: ({ id }) => abrirGaleria(id),
    },
  ],
  plugins: [
    agui({ url: '/api/agent' }),
    inlineActionsPlugin({ allow: ['wink', 'open_gallery'] }),
  ],
})
```

### 2. Chatbot legado / backend só-texto (extração no cliente)

Se o backend não conhece H4B e envia os marcadores `[@...]` crus no texto, ligue `extract: true` (ou passe `InlineActionsOptions`) no plugin. Ele roda em `stimulus.before` antes de o texto entrar no histórico, Markdown, legendas ou TTS:

```ts
import { inlineActionsPlugin } from '@handsforbots/inline-actions'

// Funciona com qualquer transporte (http, rasa, agui, custom…)
inlineActionsPlugin({
  extract: true,
  allow: ['wink', 'open_gallery'],
})

// Migrando um bot da v1 que ainda emite [•{"action":"...","params":...}•]:
inlineActionsPlugin({
  extract: { delimiters: ['[•', '•]'], legacyV1: true },
  allow: ['myPlugin.alert'],
})
```

## Timing e sincronização com a fala

Por padrão `sync: 'speech'`:

- **Com `@handsforbots/voice` falando:** agenda pelos offsets UTF-16 de `voice.word`.
- **Modo silencioso com `@handsforbots/captions` (`driver: 'text'`):** agenda pela cadência de leitura de `captions.forMessage(messageId)`.
- **Regra por offset:**
  - `at === 0` dispara quando a primeira palavra fica ativa.
  - `0 < at < text.length` dispara quando a primeira palavra com `word.to > at` fica ativa.
  - `at >= text.length` dispara quando a fala/cadência termina normalmente (`done` + `replyEnded`).
- **Interrupção (`barge-in`, `h4b.interrupt()`, `h4b.abort()`, `reset()`):** todos os comandos pendentes cujo offset ainda não foi alcançado são **cancelados** (`inline-action.cancelled`).
- **Fallback e override:** quando nem voz nem legendas estão ativos para a resposta, cai automaticamente para `'arrival'`. Use `sync: 'arrival'` ou uma função `sync: (action) => ...` para sobrescrever por ação.

## Padrões de composição

### Combinando `cues` + `inline-actions`

Use `@handsforbots/cues` para o **clima base** da mensagem (persistido no histórico, contado entre turnos com `streak`/`levels`/`max`), e `@handsforbots/inline-actions` para **pontuações no meio da fala** (uma careta, um gesto ou abrir a galeria exatamente quando o bot diz *"olha aqui como ficou"*).

### Encadeando `inlineMedia` + `inlineActions` + `inlineCitations`

Como `inlineActions` e `inlineCitations` calculam offsets UTF-16 no texto limpo, encadeá-los diretamente deslocaria os offsets do primeiro quando o segundo remove marcadores. Use `composeInline()` do `@handsforbots/core` para manter **todos** os offsets UTF-16 exatos em um único pipeline de streaming:

```ts
import { composeInline } from '@handsforbots/core'

const pipe = composeInline({
  media: { known: ['m1'] },
  actions: { known: ['wink', 'open_gallery'] },
  citations: { known: ['c1', 'c2'] },
})

for await (const delta of llmStream) {
  const { text, mediaIds, actions, citations } = pipe.push(delta)
  // text já está limpo; actions[].at e citations[].start/end batem exatamente com `text`
}
const resto = pipe.end()
```

## Segurança

- **Allowlist no servidor e no cliente:** passe `known` em `inlineActions()` no servidor e `allow` em `inlineActionsPlugin()` no cliente.
- **Passagem obrigatória pelo `ActionRegistry`:** toda ação passa por `ActionRegistry.invoke` (`exposeTo: ['assistant']`, `assistantChannels`, `action.before`, validação por `input` Standard Schema ou `validateJsonSchema(parameters)`).
- **Manter ações inline-only fora de `body.tools`:** defina `assistantChannels: ['inline']` em ações *fire-and-forget* para que `actions.describe('assistant')` não as anuncie em `request.actions` / `tools` do transporte e recuse `action.call` round-trip. Defina `assistantChannels: ['tool']` para restringir uma ação apenas a tool calls round-trip. O padrão é `['tool', 'inline']`.
- **Sem ações `destructive` ou `confirm: 'always'`:** bloqueadas no canal inline (`inline-action.rejected` com `reason: 'destructive'`); exigem `action.call` explícito.
- **Anti-spam e proteção JSON:** `maxPerMessage` (padrão `20`), `maxMarkerLength` (padrão `1024`), `maxDepth` (padrão `16`) e rejeição de chaves `__proto__`/`constructor`/`prototype`.
- **Nunca reexecutado no restore:** comandos inline são estímulos efêmeros de stream, nunca gravados como histórico reexecutável — restaurar do storage ou `tab-sync` nunca os dispara novamente.
