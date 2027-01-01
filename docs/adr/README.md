# Decisões de arquitetura (ADRs)

Registro curto das decisões da v2: contexto, decisão e consequências. Para mudar uma decisão, escreva um novo ADR que a substitua.

| # | Decisão | Estado |
|---|---------|--------|
| [0001](./0001-kernel-proprio-semantica-cordis.md) | Kernel próprio com semântica de plugins inspirada no Cordis | Aceita |
| [0002](./0002-sinal-turno-estimulo.md) | Modelo Sinal → Turno → Estímulo, com rotas | Aceita |
| [0003](./0003-sincrono-assincrono.md) | Notificações, interceptadores, serviços e API aguardável | Aceita |
| [0004](./0004-plugins-em-codigo.md) | Plugins compostos em código; nada de código remoto | Aceita |
| [0005](./0005-acoes-e-seguranca.md) | Ações declaradas uma vez, com origens, confirmação e allowlist | Aceita |
| [0006](./0006-adapters-substituiveis.md) | Ferramentas externas como adapters substituíveis, provados por conformidade | Aceita |
| [0007](./0007-sem-compatibilidade-v1.md) | Sem compatibilidade com a v1 | Aceita |
| [0008](./0008-persistencia-e-abas.md) | Persistência com prazo garantido (chave que expira, backend) e abas configuráveis | Aceita |
| [0009](./0009-memoria.md) | Política de memória (turnos enviados, guardados e compactados) como plugin montado por padrão | Aceita |
| [0010](./0010-consentimento.md) | Consentimento por finalidade, com regras declarativas por região, apagando o storage ao revogar | Aceita (sobras: ver 0012) |
| [0011](./0011-interrupcao-e-fim-de-turno.md) | Interrupção e retomada no core (texto e voz), fim de turno plugável e barge-in completo na voz | Aceita |
| [0012](./0012-apagar-sobras-sem-montar.md) | Apagar sobras de consentimento negado sem montar o plugin (substitui parte do 0010) | Aceita |
| [0013](./0013-sintese-de-voz-e-efeitos.md) | Síntese de voz com provedores que devolvem áudio, política de carga dos modelos e efeitos em JSON (Web Audio, WAM, SSML) com pontes para SSML e FFmpeg | Aceita |
| [0014](./0014-fontes-e-citacoes.md) | Fontes como parte da mensagem e citações como anotações com posição no texto (marcadores ficam no backend); URLs só absolutas ou âncoras | Aceita |
| [0015](./0015-retorno-da-interrupcao.md) | Sinais de contexto de um turno (`once`); `conversation.interrupted` e `voice.reactions` contam ao backend o que aconteceu enquanto ele respondia | Aceita |
| [0016](./0016-baixar-a-voz-ao-ligar.md) | `first-use` baixa o modelo de voz quando a pessoa liga a voz do bot (ou ao montar com `output: 'voice'`), não só na primeira fala; o microfone não baixa (substitui parte do 0013) | Aceita |
| [0017](./0017-atributos-da-conversa.md) | Atributos da conversa (só códigos) no kernel, exposições em memória até o `analytics`, `baggage` para o backend e contadores de experimento | Aceita |
| [0018](./0018-deixas.md) | Deixas (`@handsforbots/cues`): categorias de apresentação com vocabulário fechado (tom, cenário, urgência…), entrada por estímulo, ação ou regras ligadas ao conteúdo, contagem e política de repetição por valor, guardadas na mensagem | Aceita |
| [0019](./0019-estado-explicito-da-conversa.md) | Estado explícito da conversa (`@handsforbots/conversation-state`): afirmações atômicas com fonte, escopo e confiança, mudadas só por operações conferidas (trecho verificado na mensagem, o que o usuário disse protegido, limites que recusam em vez de cortar, diário e `revert`), enviadas em campo próprio | Aceita |
| [0020](./0020-legendas-palavra-por-palavra.md) | Legendas palavra por palavra: tempos por palavra no `voice` (`voice.word`, relógio do player), um contrato com `quality` e `source` para backend (JSON ou WebVTT inline), `boundary` do navegador, durações de fonema do Piper/Kokoro e estimativa, mapeado para uma tokenização só; pacote `@handsforbots/captions` | Aceita |
| [0021](./0021-legendas-sem-voz-cadencia-e-apresentacao.md) | Legendas independentes da voz: `splitWords`/`WordSpan` no `core`, cadência de leitura (`createCadence`), apresentador compartilhado (`renderCaption` / `<h4b-caption>`), `follow: 'auto' \| 'voice' \| 'text'`, `forMessage`, `skipped`/`replyEnded` e `useCaption` (estende o 0020) | Aceita |
| [0022](./0022-a2ui-e-mcp-apps.md) | A2UI e MCP Apps: H4B como runtime de host, estímulo único `ui.surface` (removido `ui.render`), separação de `ui.effect`, `a2ui-surface` direto no `transport-agui` e `@handsforbots/a2ui` headless sobre `@a2ui/web_core` | Aceita |
| [0023](./0023-modelos-locais-capacidades-e-voz.md) | Remoção do Vosk, capacidades do dispositivo no `core` (`selectByDevice`), descarregamento dinâmico (`unload`/`idleUnloadMs`/`setProviders`), Silero VAD, `whisperSTT`, streaming PCM16 e espelhos com `bytes` | Aceita |
| [0024](./0024-slots-de-plugin-na-conversa.md) | Slots persistidos por conversa para plugins (`SessionSnapshot.plugins`, `ctx.slot()`/`h4b.slot()`, evento `plugin.state`, validação defensiva e merge por chave no `tab-sync`) | Aceita |
| [0025](./0025-pausa-da-fila.md) | Pausa da fila (`h4b.pause()` / `ctx.pause()`, pausas somadas, evento `queue.paused`) e `whileLoading: 'hold'` na voz: texto e fala esperam juntos o modelo | Aceita |
| [0026](./0026-slots-que-sobrevivem-ao-reset.md) | Slots que sobrevivem ao reset da conversa (`ctx.slot(key, { reset: 'keep' })`), ainda sujeitos a expiração da chave/TTL e à revogação de `persistence` | Aceita |
| [0027](./0027-secoes-do-servidor-no-estado.md) | Seções do servidor no estado explícito (`writer: 'server'`, `ui.effect` `conversation.state.server` aplicado na hora, `server-owned`/`model-owned`, fora do `maxChars`, leitura tipada com `defineSections`) | Aceita |
| [0028](./0028-chave-por-requisicao-e-sinais-no-backend.md) | Chave por requisição (`TurnRequest.requestId`, `forwardedProps.h4b`, `request_id`), `retry` do AG-UI antes do primeiro evento, `readAguiSignals` no `/server` e `@handsforbots/core/schema` | Aceita |
| [0029](./0029-nucleo-fora-do-navegador.md) | Núcleo e plugins headless fora do navegador (React Native/Hermes, Node), sem pacote de UI para RN; `unmatched: 'drop'` encerra em silêncio a entrada sem comando (fase `unmatched`, fora do histórico); `setIdSource`, `cloneJson` e `safeSourceUrl` que falha fechado | Aceita |
| [0030](./0030-midia-nas-mensagens.md) | Mídia nas mensagens do assistente (`MediaPart` com `id`/`alt`/`caption`/`width`/`height`, deduplicação por `id` sem quebrar texto, `mediaOf`, `toMediaPart`, `safeMediaUrl`, `inlineMedia`) e evento AG-UI `h4b.media` | Aceita |
| [0031](./0031-acoes-inline-na-fala.md) | Comandos inline na fala (`inlineActions`, `composeInline`, estímulo `message.inline_actions`, pacote `@handsforbots/inline-actions`, sincronia por palavra com `voice`/`captions`, AG-UI `h4b.inline.actions` e HTTP `inline_actions`) | Aceita |
| [0032](./0032-sons-de-espera.md) | Sons de espera (`fillers`) no `@handsforbots/voice`: áudios gravados e gerados por idioma, momentos `thinking`/`opening`, pré-carregamento, janela de graça + fade-out, eco, estado `botFilling`/`filling` e evento `voice.filler` | Aceita |
| [0033](./0033-reenvio-do-turno-que-falhou.md) | Reenvio do turno que falhou (`h4b.retry()`, `getSnapshot().retriable`, `turnId` novo com `retryOf`, trava para ação que grava, `retryable`/`retryAfterMs` no estímulo `error` e `code` no `turn.status`) | Aceita |
