# 0025 — Pausa da fila (`h4b.pause()`) e voz que segura até o modelo

**Contexto.** Um bot que fala assim que a página carrega (o `greeting` do widget, um `push` do app) às vezes precisa esperar. No Safari, o áudio só toca depois de um gesto da pessoa, então o app mostra um diálogo com "OK" antes do bot falar. Quando a voz é um modelo na página (Piper, Kokoro), a fala também precisa esperar o download. O `whileLoading: 'wait'` já segurava a fala, mas o texto saía na hora, e a voz chegava depois, fora de sincronia com o texto. Não havia como segurar a resposta inteira, texto incluído, nem como juntar duas esperas independentes (o diálogo do app e o modelo da voz).

**Decisão.**

- **`h4b.pause(reason?)` segura a fila única.** O job em andamento termina; turnos, `runAction` e `push` seguintes esperam, em ordem, até a pausa ser liberada. A chamada devolve a função que libera (idempotente). As pausas se somam: a fila só volta a andar quando a última for liberada. `h4b.paused` diz se há pausa, `getSnapshot().paused` lista os motivos (padrão `app`) e o evento `queue.paused` `{ paused, reasons }` sai na primeira pausa e na última liberação.
- **`ctx.pause(reason = ctx.name)` para plugins.** Liberada automaticamente no dispose do plugin.
- **O kernel não observa a interface.** O que dispara a liberação (clique num diálogo, consentimento, gesto) é do app. O H4B só oferece o ponto de espera.
- **`voice({ load: { whileLoading: 'hold' } })`.** Enquanto as respostas seriam faladas (`willSpeakReplies()`) e o modelo preferido está baixando, a voz segura a fila com `ctx.pause('voice')`. Texto e fala saem juntos quando o modelo fica pronto. Um modelo que falha passa ao próximo sem soltar a fila no meio (`unloaded` com a carga pedida conta como espera). Sem download em andamento (`manual` antes do `loadSpeech()`, saída só em texto), não há pausa. Para uma frase pedida mesmo assim, `hold` se comporta como `wait`.

**Consequências.**

- O app combina as duas esperas sem coordenar nada: pausa antes do diálogo e libera no "OK". Se o modelo ainda estiver baixando, a pausa da voz continua segurando a fila.
- Enquanto há pausa, nada novo roda. Mensagens que a pessoa digitar ficam na fila (`getSnapshot().queued`) e seguem a política `whileBusy` entre si (`merge` junta com a última da fila). `ask()` espera, e o `timeout` dele conta o tempo de pausa.
- `busy` fica `false` com a fila pausada e sem job rodando. Interfaces que querem mostrar a espera leem `paused`.
