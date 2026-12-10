# 0029 — Núcleo fora do navegador e entrada sem comando descartada

**Contexto.** Um app em React Native quer usar o H4B só com comandos locais, sem backend de conversa. Ele leu o código do `core`, do `memory` e do `menu` na 2.0.0-alpha.9 e achou o seguinte:

- Sem comando que case, o kernel manda a entrada ao transporte (`kernel.ts` `runTurn`). Quando não há transporte, `runTransport` lança `No transport configured` e o turno termina em `error`, com um evento `error` e um estímulo `{ type: 'error' }`. A fala já fica gravada no histórico antes disso, porque `appendUser` roda antes da rota.
- O `menu` não casa texto digitado que termina em `?` (a não ser com `typedQuestions: 'command'`), então uma pergunta digitada cai no mesmo erro.
- `id.ts` lança quando não há `crypto.randomUUID` nem `crypto.getRandomValues`. É o caso do React Native sem polyfill.
- `patch.ts` chama `structuredClone` sem conferir se ele existe.

A ADR 0001 já define o kernel como "sem DOM" e válido no navegador e no Node. A ADR 0023 já aceita `overrides` de capacidades para apps fora do navegador. O que faltava era dizer até onde isso vai e resolver esses quatro pontos.

**Decisão.**

- **Escopo.** O `core` e os plugins headless (`menu`, `memory`, `conversation-state`, `cues`, transportes de rede, `observability`) devem rodar em qualquer runtime JavaScript com ES2022, `AbortController` e `setTimeout`: navegador, Node, workers e React Native com Hermes. Os pacotes de interface ou que dependem de API do navegador (`widget`, `react`, captura e reprodução do `voice`, `storage-local`, `storage-backend`, que guarda o id no `localStorage`, `tab-sync`, `expose-webmcp`) ficam no navegador. Os transportes precisam de um `fetch` com corpo em streaming e de `TextDecoder`; no React Native, o app passa um pela opção `fetch` (por exemplo, o `expo/fetch`). O H4B não vai ter pacote de UI para React Native: o app desenha a própria UI, como já fazem os hosts React e Vue.
- **`H4BOptions.unmatched: 'transport' | 'drop'`.** O padrão é `'transport'`, que mantém o comportamento de hoje. Com `'drop'`, uma entrada que nenhum `capture` nem comando pega termina na fase nova `unmatched`, sem rota. Nesse caso:
  - nada vai para o histórico;
  - não há evento `error` nem estímulo;
  - o transporte não é chamado, mesmo que exista um montado;
  - os sinais `once` ficam no contexto.

  A entrada passa pelo `signal.before` e pela junção com o que chegou enquanto ela era roteada (ADR 0011) antes de cair fora. A pergunta digitada segue a mesma regra, então o `menu` não muda. O app vê a fase pelo `turn.status`, que leva o sinal, e decide se mostra alguma coisa. A opção é explícita para que um app web que esqueceu o transporte continue vendo o erro.
- **`unmatched` é fase final.** O `ask()`/`h4b.when()` resolvem com ela e com `messages: []`. Os plugins que esperam o fim do turno (`memory`, `conversation-state`, `tab-sync`, `observability`) tratam essa fase como fim. A `observability` grava `turn.unmatched`.
- **Ids com fonte trocável.** `setIdSource(source?)` no `core` troca, no processo inteiro, a função que gera a parte aleatória dos ids. Sem argumento, volta a usar `crypto`. A troca é global, e não uma opção do kernel, porque os transportes e plugins chamam `createId` direto do `core`. A fonte tem de ser criptograficamente segura, porque ids de conversa e de chamada servem de chave no backend. `Math.random` continua proibido. A documentação indica o polyfill `react-native-get-random-values`, e a mensagem de erro aponta as duas saídas.
- **`cloneJson`.** Usa `structuredClone` quando ele existe. Sem ele, faz a cópia por JSON. O documento de um JSON Patch é JSON pela RFC 6902, então as duas cópias dão o mesmo resultado. O `patch.ts` e o `a2ui` passam a usar `cloneJson`. O `voice` e o `testkit` ficam como estão: o primeiro é do navegador, o segundo roda no Node.
- **`safeSourceUrl` falha fechado.** Se o `URL` do runtime lança ao ler `protocol` ou `hostname` (o `URL` do React Native não implementa essas leituras sem polyfill), a fonte fica sem URL em vez de o turno quebrar.

**Consequências.** Um app sem backend de conversa usa o kernel só com o menu, e o que não casa não vira erro nem histórico. Testamos o core sem `structuredClone` e sem `crypto` no Node. Não testamos no Hermes de verdade. Também não conferimos se a versão de Hermes do app tem `Object.hasOwn`, `Array.prototype.at` e `AbortController`, que o core usa; essa conferência fica com quem integra. Uma fase nova em `TurnPhase` quebra quem faz `switch` exaustivo nas fases. Referências em [references](../en-us/references.md#javascript-runtimes-outside-the-browser).
