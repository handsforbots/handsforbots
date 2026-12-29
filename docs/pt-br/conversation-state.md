# Estado explícito da conversa

Um registro pequeno e confiável da conversa, ao lado do histórico bruto: o assunto ativo, o objetivo de quem conversa, a profundidade atual, as entidades (com versões e datas), as decisões tomadas, os fatos já declarados com suas fontes e as pendências. Com ele, o backend retoma "o Terraform daquele projeto" sem buscar no histórico inteiro e sem confundir com outro projeto.

Não é um resumo. Um resumo que inventa um fato repete esse fato em toda requisição dali em diante. Por isso o estado é feito de **afirmações atômicas com fonte, data, escopo e confiança**, e só muda por operações que a página confere antes. Decisão e pesquisa: [ADR 0019](../adr/0019-estado-explicito-da-conversa.md), [referências](./references.md#estado-explícito-da-conversa).

## As três camadas de memória

| Camada | O quê | No H4B |
|---|---|---|
| (a) Mensagens brutas recentes | Os últimos turnos, como foram | O `memory` manda os últimos 20 turnos ([Persistência, memória e privacidade](./persistence.md)) |
| (b) Estado factual | Afirmações atômicas com fonte, data, escopo e confiança, reescritas com cuidado | **`conversation-state`** (esta página) |
| (c) Memória episódica | Conversas e documentos anteriores, recuperados quando preciso | O seu backend. O estado dá as âncoras: `scope`, ids de entidades, ids de mensagens |

O `memory.summary` dos turnos que saíram da janela continua indo. Ele é um apanhado grosseiro. O estado é o que o backend pode tomar como confiável.

## Instalação

```ts
import { createH4B } from '@handsforbots/core'
import { conversationState } from '@handsforbots/conversation-state'

const h4b = createH4B({
  plugins: [conversationState()], // seções padrão, atualizações junto com a resposta
})
```

A partir daí, toda requisição leva o sinal de contexto `conversation.state` num campo próprio, separado das mensagens:

- transporte HTTP: `context['conversation.state']`
- AG-UI: uma entrada de `context` cujo valor começa com `conversation.state: `
- outros transportes: um sinal de contexto com uma parte `data` chamada `conversation.state`

```json
{
  "revision": 4,
  "sections": {
    "topic": { "id": "topic", "text": "State do Terraform do projeto Acme", "origin": "user", "confidence": "high", "src": ["msg_12"] },
    "goal": null,
    "depth": { "id": "depth", "text": "passo a passo", "origin": "unsourced", "confidence": "low" },
    "entities": [
      { "id": "e1", "text": "Terraform", "scope": "acme", "attrs": { "version": "1.9" }, "origin": "user", "confidence": "high", "src": ["msg_12"], "stated": "2026-11-14T13:02:11.000Z" }
    ],
    "decisions": [],
    "facts": [
      { "id": "f1", "text": "A Acme faz deploy às quintas", "scope": "acme", "origin": "user", "confidence": "high", "src": ["msg_15"], "stated": "2026-11-14T13:05:40.000Z" }
    ],
    "pending": []
  },
  "rejected": [{ "index": 0, "reason": "quote-not-found", "op": "add", "section": "facts", "detail": "the quote is not in message msg_14" }]
}
```

O `rejected` vai uma vez, depois de uma atualização que teve problemas, para o modelo corrigir.

## Seções

| Seção | Tipo | Regras padrão |
|---|---|---|
| `topic` | valor | 160 caracteres; acompanha a conversa (`keepUserStated: false`) |
| `goal` | valor | 240 caracteres |
| `depth` | valor | 60 caracteres; acompanha a conversa |
| `entities` | lista | 20 itens, 120 caracteres; versões e datas em `attrs` |
| `decisions` | lista | 15 itens, 240 caracteres; pede um id de mensagem (`evidence: 'message'`) |
| `facts` | lista | 25 itens, 240 caracteres; pede um id de mensagem **e um trecho copiado dela** (`evidence: 'quote'`) |
| `pending` | lista | 15 itens, 200 caracteres |

Troque ou acrescente:

```ts
import { conversationState, DEFAULT_SECTIONS } from '@handsforbots/conversation-state'

conversationState({
  sections: {
    ...DEFAULT_SECTIONS,
    depth: { kind: 'value', description: 'Quão fundo estamos.', values: ['visao-geral', 'passo-a-passo', 'especialista'] },
    ambientes: { kind: 'list', description: 'Ambientes citados (dev, staging, prod), por projeto.', max: 10, maxChars: 80 },
  },
})
```

## Itens

Cada item é uma afirmação:

| Campo | |
|---|---|
| `id` | Estável dentro da seção (`f1`, ou o do backend) |
| `text` | A afirmação. Passou de `maxChars`, é **recusada, nunca cortada** |
| `attrs` | Até 8 atributos curtos: `version`, `date`, `project`… (texto, número, booleano) |
| `scope` | A que pertence (projeto, produto, conta). O mesmo texto em dois escopos são dois itens |
| `origin` | Vem da evidência, nunca da palavra do modelo: `user`, `tool`, `assistant`, `app` (a página), `server` (uma [seção do servidor](#seções-do-servidor)) ou `unsourced` |
| `confidence` | `high`, `medium`, `low`: o que quem escreveu pediu, **limitado pela origem**. O usuário, uma ferramenta ou a página chegam a `high`, a própria mensagem do assistente a `medium`, e sem evidência fica `low` |
| `evidence` | Mensagens que sustentam o item (`messageId`, `quote`, `role`, `at`). O backend vê os ids em `src` e a data mais nova em `stated` |
| `locked` | Marcado pela página; o backend não muda |
| `rev`, `since`, `by`, `turnId`, `at` | Última mudança, criação, quem escreveu, turno e hora |

## Atualizar

O backend nunca manda um estado inteiro novo, só **operações**:

```json
{
  "base": 4,
  "ops": [
    { "op": "set", "section": "topic", "text": "Agenda de deploy da Acme", "evidence": [{ "messageId": "msg_15" }] },
    { "op": "add", "section": "facts", "text": "A Acme faz deploy às quintas", "scope": "acme",
      "evidence": [{ "messageId": "msg_15", "quote": "o deploy passou para as quintas" }] },
    { "op": "update", "section": "entities", "id": "e1", "attrs": { "version": "1.10" }, "evidence": [{ "messageId": "msg_16" }] },
    { "op": "remove", "section": "pending", "id": "p2", "reason": "respondido na msg_15" }
  ]
}
```

`set` vale para seções de valor, `add`/`update` para listas, e `remove` para as duas (`id` nas listas), sempre com `reason`. No `update`, os `attrs` são juntados (`null` remove um) e `scope: ''` tira o escopo. Um campo `null` conta como ausente (a saída estruturada estrita manda todos os campos). `base` é a revisão que o backend leu.

De onde vêm as atualizações (`updates`):

- **`'response'`** (padrão). Junto com a resposta, de um destes dois jeitos:
  - um `ui.effect` chamado `conversation.state`, com a atualização no `value`. É aplicado no fim do turno, para que os trechos da resposta inteira possam ser conferidos. No AG-UI, é o evento CUSTOM `h4b.ui.effect`;
  - a ação `update_conversation_state`, para backends que só usam tool calling. O JSON Schema dela sai das seções, com `confirm: 'never'`, e ela fica exposta a `assistant` e `agent`. Devolve `{ revision, applied, rejected }` na hora. `action: false` desliga.
- **Um `StateUpdater`**: um canal à parte, chamado depois de cada turno concluído com o estado e as mensagens daquele turno. Roda fora da fila do kernel. A próxima requisição espera por ele até `wait` ms (2000) e depois segue com o estado que tem. Uma conversa nova o aborta. Sem `base`, vale a revisão que ele recebeu.

  ```ts
  import { conversationState, httpStateUpdater } from '@handsforbots/conversation-state'

  conversationState({ updates: httpStateUpdater({ url: '/api/h4b/state' }) })
  // POST { state, messages, threadId, turnId } → 200 { base?, ops } ou 204
  ```

- **`'manual'`**: só `h4b.get('conversationState').update(...)`, por exemplo vindo de um WebSocket do app.

A página escreve como `by: 'app'` (o padrão do `update()`). Não precisa de evidência, pode travar itens (`locked: true`) e pode mudar os travados e o que o usuário afirmou.

## Seções do servidor

Parte do estado não é inferida por um modelo, e sim decidida pelo código do seu servidor durante a run: o assunto da busca ativa, as seções já mostradas, a etapa de um fluxo. Declare essas seções com `writer: 'server'` e elas moram no mesmo estado, ao lado das do modelo:

```ts
import { conversationState, defineSections, DEFAULT_SECTIONS, httpStateUpdater } from '@handsforbots/conversation-state'

export const secoes = defineSections({
  ...DEFAULT_SECTIONS,
  focoBusca: { kind: 'value', writer: 'server', description: 'Assunto da busca ativa.', maxChars: 120 },
  vistas: { kind: 'list', writer: 'server', description: 'Seções já mostradas.', max: 50, maxChars: 80 },
  fluxo: { kind: 'value', writer: 'server', description: 'Etapa do fluxo.', values: ['inicio', 'explorando', 'fechando'] },
})

conversationState({ sections: secoes, updates: httpStateUpdater({ url: '/api/h4b/state' }) })
```

O servidor as escreve no próprio stream da run, com um `ui.effect` chamado `conversation.state.server` cujo valor é uma atualização normal (`{ base?, ops }`). No AG-UI, `conversationStatePatch()` do `/server` monta o evento:

```ts
import { conversationStatePatch, readConversationState } from '@handsforbots/conversation-state/server'

const estado = readConversationState(input.context, { sections: secoes })
send(conversationStatePatch({
  base: estado?.revision,
  ops: [
    { op: 'set', section: 'focoBusca', text: 'Terraform', scope: 'acme', attrs: { topK: 5 } },
    { op: 'add', section: 'vistas', id: 'precos', text: 'Preços', attrs: { profundidade: 2 } },
  ],
}))
```

No que diferem das seções do modelo:

- **Aplicadas assim que chegam**, não no fim do turno: não há trecho para conferir. A próxima requisição do mesmo turno (depois de uma ida e volta de ação) já as leva. O canal fica sempre ligado, qualquer que seja o `updates`, então funciona junto com um `StateUpdater`.
- **Sem evidência.** Os itens têm origem `server` e confiança até `high`. `keepUserStated` e `maxRemovals` não se aplicam.
- **Cada lado escreve as suas.** O modelo (efeito `conversation.state`, a ação ou o atualizador) escrevendo uma seção do servidor é recusado com `server-owned`; o servidor escrevendo uma seção do modelo, com `model-owned`. A página (`by: 'app'`) escreve as duas. As seções do servidor ficam fora do `stateUpdateSchema` e aparecem como só leitura no `conversationStatePrompt`.
- **Fora do `maxChars`.** O `max` e o `maxChars` delas as limitam, então uma escrita determinística nunca é recusada porque o modelo encheu o estado.
- **Recusas à parte.** O que a última escrita do servidor recusou vai uma vez como `serverRejected`, não em `rejected`, para o modelo não tentar corrigir.

O resto continua valendo: limpeza do texto e `screen` (com `by: 'server'`), `values`, `stale` contra `base`, `locked`, o diário, `revert`, a persistência com a conversa (criptografada pelo `storage-local`) e o `tab-sync`. Os itens são texto mais até 8 `attrs` rasos: uma seção de lista funciona como uma tabela pequena (`id` é a linha, `attrs` as colunas). Dado aninhado ou grande não mora aqui; guarde num [slot de plugin](./persistence.md), em `STATE_SNAPSHOT`/`STATE_DELTA` do AG-UI (`conversation.state`) ou no seu servidor.

### Manter seções após `h4b.reset()`

Qualquer seção (`writer: 'server'` ou `'model'`) pode declarar `reset: 'keep'` (padrão `'clear'`) para que seus itens sobrevivam a `h4b.reset()` na mesma sessão do navegador — por exemplo, o perfil declarado pelo visitante ou uma preferência. Os itens carregados entram na nova conversa na revisão 1 sem `evidence` nem `turnId` da thread antiga (já que as mensagens anteriores não existem mais), preservando `origin`, `confidence`, `attrs`, `scope` e `locked`. Com `persist` ligado, ficam apoiados num slot de plugin `reset: 'keep'` (ADR 0026) e herdam criptografia, TTL, consentimento e `tab-sync`.

## Proteções

Cada operação é conferida sozinha. A ruim é recusada com um motivo e as outras passam. Duas checagens olham o resultado e recusam a atualização inteira.

| Motivo | Quando |
|---|---|
| `invalid`, `unknown-section`, `unknown-item`, `not-allowed-value` | Formato, seção ou id errados, ou valor fora de `values` |
| `too-long` | Texto acima de `maxChars` (nunca cortado) |
| `evidence-required` | A seção pede id de mensagem (ou trecho) e o backend não mandou |
| `evidence-not-found` | O id de mensagem não está nesta conversa |
| `quote-not-found` | O trecho não está naquela mensagem (ignorando maiúsculas, aspas tipográficas e espaços). **É a checagem contra fato inventado** |
| `user-stated` | Mudar ou remover o que o usuário afirmou sem evidência de uma mensagem do usuário (`keepUserStated`) |
| `locked` | A página travou o item |
| `stale` | O item mudou depois do `base` |
| `duplicate` | Mesmo texto no mesmo escopo (ou nenhuma mudança) |
| `section-full` | Passou do `max` da seção; remova ou junte antes, se quiser na mesma atualização |
| `reason-required` | `remove` sem motivo |
| `screened` | O seu `screen` recusou |
| `too-many-removals` | **Atualização inteira**: mais remoções que `maxRemovals` (3). É a cara de um modelo que "esqueceu" metade do estado |
| `over-budget` | **Atualização inteira**: os itens passam de `maxChars` (4000); o `detail` diz quanto liberar. Nada é compactado sozinho |
| `server-owned` | O modelo escreveu uma seção com `writer: 'server'` |
| `model-owned` | O servidor escreveu uma seção do modelo |

Além disso:

- O texto é limpo antes de ser guardado: saem caracteres de controle, invisíveis, bidi e tags Unicode, e os espaços se juntam. Depois o seu `screen(texto, { section, by })` pode reescrever o texto (tirar dados pessoais, por exemplo com o `redact` do `@handsforbots/consent`) ou devolver `false`. A limpeza é feita antes de guardar, não depois.
- Na mesma conversa, a revisão só anda para a frente. Uma restauração com revisão mais antiga (outra aba, um salvamento atrasado) é desfeita e emite `error` (`source: 'conversation-state'`).
- O diário (as últimas `journal`, 50, entradas) guarda cada mudança com o item antes e depois, e cada recusa. Ele é salvo com a conversa. `revert(revisão, motivo)` desfaz as mudanças pelo diário e registra uma revisão nova.

Um trecho conferido prova que o texto foi dito, não que é verdade: um usuário pode afirmar algo falso. A `origin` diz quem afirmou.

## Opções

| Opção | Padrão | |
|---|---|---|
| `sections` | `DEFAULT_SECTIONS` | |
| `updates` | `'response'` | `'response'`, `'manual'` ou um `StateUpdater` |
| `action` | `true` | Registra `update_conversation_state` (só com `'response'`) |
| `persist` | `true` | Salva com a conversa (`SessionSnapshot.conversationState`), e os storages guardam (criptografado com o `storage-local`). `false`: só nesta aba |
| `send` | `true` | Manda `conversation.state` em toda requisição. `false` se o backend guarda o estado do lado dele |
| `maxChars` | `4000` | Texto, escopo e atributos de todos os itens (seções do servidor não contam) |
| `maxRemovals` | `3` | Por atualização do backend |
| `journal` | `50` | Entradas guardadas |
| `screen` | — | `(texto, { section, by }) => string \| false` |
| `wait` | `2000` | ms que uma requisição espera por um atualizador em andamento |

## Na página

```ts
const estado = h4b.get('conversationState')!
estado.getState() // { revision, items, size, pending, rejected }; o mesmo objeto até mudar
estado.subscribe(() => desenhar(estado.getState()))
estado.update({ ops: [{ op: 'set', section: 'goal', text: 'Migrar a Acme para OpenTofu', locked: true }] })
estado.history() // diário
estado.revert(3, 'o modelo se perdeu')
```

`getState`/`subscribe` funcionam com o `useStore` do `@handsforbots/react` e do `@handsforbots/vue`. Evento `conversation.state` `{ revision, reason: 'update' | 'revert' | 'restored' | 'reset', by?, applied, rejected }`.

## No backend

`@handsforbots/conversation-state/server` roda sem navegador e sem o core:

```ts
import { conversationStatePrompt, conversationStateSchema, readConversationState, stateItems } from '@handsforbots/conversation-state/server'

const estado = readConversationState(body.context) // context do AG-UI, objeto de contexto do HTTP, sinais ou o próprio valor
const acme = stateItems(estado, { scope: 'acme' }) // só os itens desse projeto
const system = `${conversationStatePrompt()}\n\nEstado atual:\n${JSON.stringify(estado)}`
```

`conversationStatePrompt(sections?)` descreve as seções, o formato de uma op (`op`, `section`, `id`, `text`, `reason`, `scope`, `confidence`, `attrs`, `evidence: [{ messageId, quote }]`), que ops cabem numa seção de valor (`set`, `remove`) e numa lista (`add`, `update`, `remove`), e que as seções do servidor nunca são escritas. Basta para um modelo que escreve o estado numa chamada à parte, em texto simples. Quando o provedor já recebe o formato como schema (saída estruturada abaixo, ou os parâmetros da ação), `conversationStatePrompt(sections, { opShape: false })` tira do texto o JSON de uma op e mantém as regras derivadas das seções. Estilo, como "responda só com o objeto", fica no seu próprio prompt.

Quando o provedor aceita saída estruturada, peça `conversationStateSchema(sections?)`: um JSON Schema de `{ base, ops }` que só aceita ops que a página consegue aplicar (uma variante por seção e op, com `maxChars`, `values` e a regra de evidência da seção; seções do servidor ficam de fora). Ele serve às duas famílias de saída estruturada: o subconjunto estrito da OpenAI (a raiz é um objeto com `properties`; todo objeto com `additionalProperties: false` e todas as chaves em `required`, as não usadas mandadas como `null`, que a página lê como ausentes) e os motores de gramática (vLLM/xgrammar, outlines, llguidance), só com `type`, `properties`, `required`, `additionalProperties`, `items`, `anyOf`, `const`, `enum`, `$defs`/`$ref` sem recursão, `pattern` e limites de tamanho. Por isso ficam de fora `attrs` e a troca de escopo no `update`; a API da página e a ação ainda aceitam. OpenAI e Azure aplicam as regras estritas mesmo sem `strict: true`:

```ts
const body = {
  messages: [{ role: 'system', content: `${conversationStatePrompt(sections, { opShape: false })}\n\nEstado atual:\n${JSON.stringify(estado)}` }, ...turnos],
  response_format: { type: 'json_schema', json_schema: { name: 'state_update', schema: conversationStateSchema(sections), strict: true } },
}
```

`stateUpdateSchema(sections?)` é o schema mais plano e tolerante que a ação `update_conversation_state` usa como parâmetros (campos opcionais podem faltar). Não mande como `response_format`: OpenAI e Azure recusam.

Passe as seções declaradas (o mesmo objeto de `defineSections` que a página usa) para uma visão **tipada**: toda seção declarada está lá (`null` ou `[]` quando vazia), um valor do tipo errado é descartado, e também o texto fora de `values`.

```ts
const estado = readConversationState(body.context, { sections: secoes })
estado?.sections.focoBusca?.text           // ViewItem | null
estado?.sections.vistas.map((item) => item.id) // ViewItem[]
```

`readConversationState` nunca lança, descarta itens malformados e devolve `undefined` quando não há estado. Guarda no máximo `maxSections` (64) seções, ignora nomes como `__proto__` e refaz cada rejeição só com os campos conhecidos (`detail` cortado em 500 caracteres). O estado vem do navegador e quem usa a página pode editá-lo: use como contexto, nunca como autorização.
