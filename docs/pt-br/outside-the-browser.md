# Fora do navegador (React Native, Node)

O kernel (`@handsforbots/core`) não usa DOM, e os plugins headless também não. Eles rodam em qualquer runtime JavaScript com ES2022, `AbortController` e `setTimeout`: navegadores, Node, workers e React Native com Hermes ([ADR 0029](../adr/0029-nucleo-fora-do-navegador.md)).

## O que roda onde

| Roda em qualquer lugar | Só no navegador |
|---|---|
| `core`, `menu`, `memory`, `conversation-state`, `cues`, `captions` (serviço), `a2ui` (headless), transportes de rede (`transport-agui`, `transport-http`, `transport-rasa`, `transport-ai-sdk`), `observability`, `consent` | `widget`, `react`, `copilotkit`, `assistant-ui`, captura do microfone e reprodução de áudio no `voice`, `voice-models`, `storage-local`, `storage-backend` (guarda o id no `localStorage`), `tab-sync`, `expose-webmcp`, `mcp-apps` |

O H4B não tem pacote de UI para React Native. O app desenha as próprias telas e lê o kernel por `subscribe()`/`getSnapshot()` e `on()`, como fazem os hosts React e Vue.

## O que o runtime precisa ter

- **Ids aleatórios.** O `createId` usa `crypto.randomUUID` ou `crypto.getRandomValues`. O React Native não tem nenhum dos dois por padrão. Escolha uma destas saídas:
  - Importe um polyfill como o `react-native-get-random-values` antes de qualquer coisa de `@handsforbots/*`.
  - Chame `setIdSource(() => uuid())` com um gerador criptograficamente seguro, como o `randomUUID` do `expo-crypto`. Ele vale para o processo inteiro, então os ids criados pelos plugins e transportes também passam por ele. Chame `setIdSource()` sem argumento para voltar ao `crypto`.

  Sem nenhum dos dois, o primeiro id lança um erro que cita as duas saídas. Nunca use `Math.random`: os ids de conversa e de chamada são chaves no seu backend.
- **`structuredClone`.** É opcional. Quando o runtime não tem, o `cloneJson` (usado nos patches de estado e no A2UI) faz uma cópia por JSON.
- **`URL`.** O `safeSourceUrl` precisa de um `URL` que leia `protocol` e `hostname`. Se o `URL` do runtime lança nessas leituras, como o do React Native sem `react-native-url-polyfill`, as fontes ficam sem URL e o turno continua.
- **Transportes com streaming.** Os transportes leem a resposta por `response.body` (`ReadableStream`) e `TextDecoder`. O `fetch` nativo do React Native não entrega o corpo em streaming. Passe um que entregue na opção `fetch` do transporte, como o `fetch` do `expo/fetch`.
- **Confira o motor.** O core também usa `Object.hasOwn` e `Array.prototype.at`. Confirme que a sua versão do Hermes tem os dois.

## Comandos sem backend de conversa

Um app pode usar o kernel só com o `menu` e as próprias ações. Por padrão, a entrada que nenhum comando nem `capture` pega vai para o transporte, e sem transporte o turno termina em `error`. Com `unmatched: 'drop'`, o turno termina na fase `unmatched`. Nesse caso:

- nada entra no histórico;
- não há evento `error` nem estímulo;
- o transporte não é chamado, mesmo que exista um montado;
- os sinais de contexto `once` ficam para uma próxima requisição.

```ts
import 'react-native-get-random-values' // antes de @handsforbots/*
import { createH4B } from '@handsforbots/core'
import { menu } from '@handsforbots/menu'

const h4b = createH4B({
  unmatched: 'drop',
  plugins: [menu({ commands: [{ action: 'abrir_pedidos', label: 'Abrir pedidos', slash: 'pedidos' }] })],
  actions: [{ name: 'abrir_pedidos', description: 'Abre a tela de pedidos', handler: () => abrirPedidos() }],
})
await h4b.start()

h4b.on('turn.status', (status) => {
  if (status.phase === 'unmatched') {
    // Nenhum comando casou: não mostre nada, ou mostre uma dica. status.signal traz a entrada.
  }
})
```

- Texto digitado que termina em `?` nunca é comando, a não ser com `typedQuestions: 'command'` no `menu`. Com `'drop'`, ele também termina em `unmatched`.
- Sem `uncertain: 'ask'`, um empate entre dois comandos (dentro do `fuzzyMargin`) não casa nada. Os cortes do fuzzy são `fuzzyThreshold` (padrão 0,8) e `fuzzyMargin` (padrão 0,05), e os dois podem ser calibrados.
- `ask()` e `when()` também resolvem em `unmatched`. O `ask()` devolve `messages: []`.
- O plugin `memory`, montado por padrão, não faz chamada de rede, a não ser que você passe um `Summarizer` como o `httpSummarizer`.

### Frases com valores

Num app sem LLM, o usuário pode ditar os dados de um formulário numa frase. Use `slots` e deixe os comandos de cada tela num conjunto, ligado só enquanto a tela está aberta:

```ts
const h4b = createH4B({
  unmatched: 'drop',
  plugins: [
    menu({
      language: 'pt-br',
      sets: {
        'revisar-cupom': [
          {
            action: 'editar_item',
            trigger: ['no item {item:number}', 'item {item:number}'],
            fillers: ['alterar', 'mudar'],
            slots: {
              nome: { keywords: ['nome', 'produto'] },
              preco: { keywords: ['preço', 'valor'], type: 'money' },
            },
          },
          { action: 'descartar_item', patterns: ['descartar item {item:number}'] },
        ],
      },
    }),
  ],
  actions: [
    { name: 'editar_item', description: 'Edita um item do cupom', handler: (args) => editarItem(args) },
    { name: 'descartar_item', description: 'Descarta uma linha do cupom', handler: (args) => descartarItem(args) },
  ],
})

const desligar = h4b.get('menu').enable('revisar-cupom') // ao abrir a revisão
// "no item 2 alterar nome para arroz Camil e preço para 39,90" → editar_item { item: 2, nome: 'arroz Camil', preco: 39.9 }
desligar() // ao sair
```

A ação recebe só o que foi dito. Juntar com o que já estava no formulário fica a cargo do app.

## Persistência

O `storage-local` usa o armazenamento do navegador, e o `storage-backend` guarda o id da conversa no `localStorage`. Fora do navegador, forneça um serviço `storage` próprio: `load()`, `save(snapshot)` e `clear()`, síncronos ou assíncronos. O kernel valida o que o `load()` devolve antes de restaurar. Um armazenamento no aparelho, por exemplo com AsyncStorage:

```ts
import AsyncStorage from '@react-native-async-storage/async-storage'
import { definePlugin } from '@handsforbots/core'

const CHAVE = 'h4b-conversa'

export const armazenamentoLocal = definePlugin({
  name: 'armazenamento-local',
  provides: ['storage'],
  apply(ctx) {
    ctx.provide('storage', {
      async load() {
        const raw = await AsyncStorage.getItem(CHAVE)
        return raw ? JSON.parse(raw) : null
      },
      save: (snapshot) => AsyncStorage.setItem(CHAVE, JSON.stringify(snapshot)),
      clear: () => AsyncStorage.removeItem(CHAVE),
    })
  },
})
// createH4B({ plugins: [armazenamentoLocal()], ... })
```

O AsyncStorage não criptografa. Se a conversa for sensível, use armazenamento criptografado (Keychain/Keystore) ou guarde a conversa no seu servidor.
