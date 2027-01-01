# Conceitos

## Sinais → turnos → estímulos

Tudo o que entra no H4B é um **sinal**; tudo o que volta é um **stream de estímulos**.

```mermaid
flowchart LR
  S["Sinal<br/>texto, transcrição, imagem, arquivo,<br/>vídeo, sensor, evento da GUI, comando"] --> R{"Router"}
  R -->|"comando direto"| A["Ação"]
  R -->|"capturado (ex.: tour)"| C["Plugin que captura"]
  R -->|"demais casos"| T["Transporte"]
  T --> ST["Estímulos<br/>mensagem, action.call, ui.surface,<br/>ui.effect, estado, áudio, erro"]
  A --> ST
  ST --> H["Histórico"]
  ST --> UI["UI / voz / efeitos na GUI"]
```

- Um sinal **trigger** inicia um turno. Um sinal de **contexto** (`kind: 'context'`) fica guardado e vai junto em todo turno até ser substituído (mesma `key`) ou removido: página atual, seleção, leituras de sensores, quadros da câmera. Com `once: true`, vai só na próxima requisição ao backend, para notícias como uma interrupção ([ADR 0015](../adr/0015-retorno-da-interrupcao.md)).
- **Parts** carregam o conteúdo: `text` (com `citations` opcionais), mídia (`image`, `audio`, `video`, `file` como Blob, base64 ou URL), `data` (valores estruturados) e `source` (de onde saiu uma resposta; veja [Fontes e citações](./sources.md)).
- **Estímulos** são o que os backends (e os comandos diretos) produzem: `message.start/delta/part/end`, `message.citations`, `action.call`, `action.result`, `ui.surface`, `ui.effect`, `state.snapshot/patch`, `audio`, `custom`, `error`. Um backend síncrono é só um stream com um lote.

## Superfícies e efeitos

O H4B separa superfícies de interface persistentes de reações pontuais:

- **`ui.surface`** (`{ surfaceId?, kind?, op?: 'snapshot' | 'delta' | 'delete', component?, payload?, slot?, messageId? }`): UI persistente e endereçável com ciclo de vida (`snapshot` cria ou substitui, `delta` atualiza incrementalmente, `delete` remove por `surfaceId`). Quando vai no slot de mensagem (sem `slot` ou `slot: 'message'`), o `snapshot` é salvo na mensagem do assistente como uma parte `data` chamada `'surface'` (substituindo qualquer parte existente com o mesmo `surfaceId`) e removido com `delete`, permanecendo no histórico e na restauração; outros valores de `slot` e operações `delta` ficam para os plugins de superfície e o host aplicarem. Unifica componentes do host (`kind: 'component'`, ex.: `gallery`), MCP Apps (`kind: 'mcp-app'`) e superfícies declarativas (`kind: 'a2ui'`).
- **`ui.effect`** (`{ name, value? }`): reação ou efeito colateral efêmero sem estado montado, sem ciclo de atualização/remoção e sem replay ao recarregar a página (ex.: `scroll`, `highlight`, som, `cues` ou canais de plugins como `conversation.state`).

## Rotas

Cada trigger é resolvido por uma rota, registrada nas mensagens e no status do turno:

| Rota | Quando |
|------|--------|
| `direct` | Um matcher (ex.: o menu) reconheceu um comando: a ação roda sem backend. Fica registrada como tool call sintética + resultado, então o LLM a vê no turno seguinte. |
| `capture` | Um plugin está capturando a entrada (ex.: "próximo" durante um tour). Só os sinais que ele aceita são capturados. |
| `transport` | O backend configurado trata. |
| `agent` | Um agente externo (WebMCP) executou uma ação. |
| `push` | O backend mandou estímulos fora de um turno (WebSocket, jobs longos). |

Os turnos rodam um por vez, em ordem. Cada um tem status: `received → acting → done | error | aborted`. Com `unmatched: 'drop'`, a entrada que nenhum comando nem captura pega termina em `received → unmatched`, sem nada no histórico e sem erro ([Fora do navegador](./outside-the-browser.md#comandos-sem-backend-de-conversa)). O que acontece com uma mensagem digitada ou falada enquanto um turno roda é a política de entrada (abaixo). As UIs devem mostrar a rota rápida (direta) e a lenta (LLM) com os mesmos estados, segurando cada um brevemente para comandos instantâneos não piscarem. O widget já faz isso.

## Ações

Uma ação é uma capacidade da sua interface: nome, descrição, schema de entrada (Standard Schema ou JSON Schema) e handler.

- **Uma ação, três gatilhos:** o assistente (tool call), o usuário (menu, botões, `runAction`) e agentes do navegador (WebMCP).
- **Origens e confiança:** `user` > `assistant` > `agent`. `exposeTo` limita quem pode chamar; `destructive: true` pede confirmação (pelo serviço `confirm`) para qualquer origem.
- **Validação** acontece antes do handler; chamadas inválidas devolvem erro a quem chamou, nunca estouram na sua UI.
- `call.surface({ component, payload })` permite que um handler mostre ou atualize uma superfície de UI rica na resposta (ex.: uma galeria).

## Entrada com o assistente ocupado

Como no modo de voz dos assistentes de mercado, uma mensagem digitada ou falada enquanto o assistente responde **interrompe** a resposta por padrão: a resposta para (o transporte recebe o abort), a mensagem do assistente fica só com o que foi exibido, marcada com `interrupted: true`, e a mensagem nova vira o próximo turno. Se ainda não saiu nada do turno em andamento, ele é **retomado**: abortado e rodado de novo com as duas entradas numa mensagem só (uma chamada ao backend em vez de duas). Mensagens enviadas em sequência rápida são unidas do mesmo jeito.

```ts
createH4B({ input: { whileBusy: 'interrupt' } })      // padrão
h4b.setInput({ whileBusy: 'queue' })                  // muda em runtime: espera o turno atual
h4b.setInput({ whileBusy: { text: 'merge', transcript: 'interrupt' } }) // por modalidade
h4b.signal({ modality: 'text', parts, source: 'x', whileBusy: 'queue' }) // por sinal
```

- `queue`: espera a vez. `interrupt`: corta a resposta em andamento. `merge`: junta-se a uma mensagem ainda não respondida, sem cortar a resposta.
- Só triggers `text`, `transcript` e `audio` seguem a política; eventos de GUI, comandos, ações e pushes sempre entram na fila, e comandos diretos (menu) e capturas nunca são unidos. O `ask()` entra na fila, a não ser que se peça outra coisa, porque o resultado dele é aguardado.
- `h4b.interrupt()` faz o mesmo corte sob demanda (botão de parar, Escape, barge-in). Sem turno rodando, só corta a última resposta se um interceptador `interrupt.before` disser que parte dela não chegou à pessoa (o plugin de voz informa o que foi falado). Eventos: `turn.interrupted`, `signal.merged`.
- Backends devem aceitar mensagens do assistente truncadas e usar o histórico que recebem, não um próprio, e devem parar de gerar quando a requisição é abortada.

Guia completo, incluindo a conversa contínua por voz: [Interrupção e conversa por voz](./conversation.md).

## Síncrono e assíncrono

| Mecanismo | Para quê | O fluxo espera? |
|-----------|----------|-----------------|
| Notificação (`on` / `emit`) | Observar: UI, telemetria, sincronização | Não. Listeners lentos ou com erro nunca afetam o turno |
| Interceptador (`intercept`) | Transformar ou vetar: ocultar dados pessoais, bloquear ação, descartar estímulo | Sim, por prioridade. Retornar `null` descarta/cancela |
| Contrato de serviço | Fazer o trabalho: transporte, ações, matchers, storage, confirmação | Sim |
| API aguardável do host | Usar o H4B como uma função | Sim |

Todos aceitam funções síncronas ou assíncronas. Pontos de interceptação: `signal.before`, `request.before`, `action.before`, `stimulus.before`, `storage.before` (o que é salvo; veja [Consentimento](./consent.md)), `interrupt.before` (quanto de uma resposta interrompida chegou à pessoa).

```ts
const { status, messages } = await h4b.ask('mostrar pedidos atrasados') // aguarda o turno
await h4b.runAction('open_order', { id: '1042' })                        // pela fila, registrado
await h4b.push([{ type: 'message.delta', messageId: 'x', delta: 'Seu relatório ficou pronto.' }]) // fora de turno
await h4b.when('turn.status', (s) => s.phase === 'done')                 // espera um evento
h4b.interrupt()                                                          // para a resposta e guarda o que foi exibido (barge-in)
h4b.abort()                                                              // cancela o turno atual, sem mexer em nada
```

### Pausar a fila

`h4b.pause(motivo?)` segura a fila: o job em andamento termina, e turnos, `runAction` e `push` seguintes esperam até a pausa ser liberada. Isso inclui o texto das respostas, não só a voz. A chamada devolve a função que libera. Várias pausas se somam, e a fila só anda quando a última for liberada. Plugins usam `ctx.pause()`, liberada sozinha no dispose. O que dispara a liberação (um diálogo, um gesto, o consentimento) fica com o app.

```ts
const liberar = h4b.pause('dialogo') // o cumprimento e as respostas esperam
botaoOk.onclick = () => {
  h4b.get('voice')?.unlockAudio() // Safari: o áudio só toca depois de um gesto
  liberar()
}
h4b.paused                // true enquanto houver pausa
h4b.getSnapshot().paused  // ['dialogo'], ou também 'voice' com whileLoading: 'hold'
h4b.on('queue.paused', ({ paused, reasons }) => {})
```

Com `voice({ load: { whileLoading: 'hold' } })`, a voz também pausa a fila enquanto o modelo baixa e as respostas seriam faladas. Se o app liberar antes de o modelo ficar pronto, a fila continua esperando por ele ([Voz](./speech.md)). Com a fila pausada, `busy` fica `false`. Mensagens digitadas esperam na fila (`queued`), e o `timeout` do `ask()` conta o tempo de pausa ([ADR 0025](../adr/0025-pausa-da-fila.md)).

### Tentar de novo um turno que falhou

Quando um turno que foi ao transporte termina em `error`, `h4b.retry()` o refaz. Nenhuma mensagem nova do visitante é criada: o que o turno falho deixou no histórico (a mensagem do visitante, uma resposta parcial, chamadas de ação) sai, e o mesmo gatilho entra na fila como um turno novo. A requisição leva o `turnId` original em `retryOf`, então o backend distingue uma repetição de uma entrada nova. O contexto é coletado de novo, e os sinais de contexto de um turno só que o turno falho tinha enviado vão mais uma vez.

```ts
h4b.getSnapshot().retriable // true enquanto o último turno de transporte falhou e pode ser refeito
const sinal = h4b.retry()   // o gatilho do turno novo, ou undefined quando não há o que refazer
h4b.on('turn.status', (s) => {
  if (s.phase === 'error') console.log(s.code, s.retryable, s.retryAfterMs) // o que o backend ou o transporte disse
  if (s.retryOf) console.log('repete', s.retryOf)
})
```

A janela fecha quando a pessoa manda uma entrada nova (o turno falho então fica como está no histórico), no `reset()` e quando uma conversa é restaurada. Um `push` ou um `runAction` no meio não fecha. Três casos não são refeitos:

- O erro disse `retryable: false` (uma recusa, um limite atingido). O `force` não passa por cima.
- O turno falho executou uma ação que não é `readOnly`: `retriable` fica `false` e só `h4b.retry({ force: true })` refaz, porque a ação pode rodar duas vezes. Marque como `readOnly` as ações que não mudam nada.
- O turno não foi ao transporte (comando direto, captura), ou era um `push` ou um `runAction`.

O backend encerra um turno em `error` com o estímulo `error`: `{ type: 'error', message, code?, retryable?, retryAfterMs? }`. O AG-UI mapeia o `RUN_ERROR` para ele e o `http` mapeia um corpo com `error` ([Plugins](./plugins.md)). Um erro lançado pelo transporte (rede, status HTTP) pode ser refeito, e o `retryAfterMs` vem do header `Retry-After`. A mensagem do visitante refeita ganha um `id` novo e mantém o `signalId`. O `ask()` do turno original já resolveu com o erro: para esperar o reenvio, ouça o `turn.status` do sinal que o `retry()` devolve. Os widgets ainda não mostram um botão de tentar de novo ([ADR 0033](../adr/0033-reenvio-do-turno-que-falhou.md)).

## Plugins e serviços

O kernel é pequeno; o resto é plugin: `{ name, inject, provides, config, apply(ctx, config) }`. Plugins **fornecem serviços** com chaves estáveis (`transport`, `storage`, `voice`, `menu`, `camera`…) e podem **injetar** outros (montam depois das dependências). Tudo o que um plugin registra pelo `ctx` (listeners, serviços, ações, matchers, interceptadores, efeitos) é desfeito quando ele é descartado, então plugins podem entrar e sair em runtime (`h4b.use(plugin)`). Veja [Escrevendo plugins](./writing-plugins.md).

## Estado e histórico

- `h4b.messages`: mensagens do usuário, do assistente e de ferramentas (imutáveis; seguras para `useSyncExternalStore` do React).
- `h4b.state`: estado compartilhado que o backend define com `state.snapshot` / `state.patch` (JSON Patch).
- Persistência e sincronização entre abas são plugins: `storage-local`, `storage-backend`, `tab-sync`; quanto é enviado e guardado é o plugin `memory`, montado por padrão.
- Para registrar decisões da interface no histórico e montar uma linha do tempo, veja [Histórico](./history.md).
