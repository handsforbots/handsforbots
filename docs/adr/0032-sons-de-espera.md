# 0032 — Sons de espera (fillers) na resposta por voz

**Contexto.** Em conversas por voz com LLMs e síntese neural no navegador (Piper, Kokoro), há duas lacunas perceptíveis entre o fim da fala da pessoa e o início da resposta falada: o tempo até o primeiro token do modelo (~1,6 s de mediana em medições reais) e o tempo de síntese da primeira frase (~1,0 s localmente). O silêncio seco nesse intervalo faz o sistema parecer travado. Usar `voice.speak()` não resolve porque entra na mesma `speechQueue` da resposta (atrasando-a), conta como fala da resposta nas legendas e no corte por interrupção, e sintetiza sob demanda.

Testes reais com Piper pt-BR também mostraram que interjeições sem palavra (*"mhm"*) soam mecânicas ou soletradas no TTS, pontuação e acentos quase não mudam a entonação, fonemas repetidos com velocidade reduzida alongam melhor que letras repetidas, e certas expressões (*"hum, hum"*) têm carga semântica indesejada em português.

**Decisão.**

- **Opção `fillers` no `@handsforbots/voice`, desligada por padrão e sem lista embutida.** Configurada por idioma (BCP 47 com fallback para o subtag principal) e alterável em runtime por `setFillers()`. Também adicionamos `setLanguage()` ao `VoiceService` para trocar o idioma em runtime.
- **Duas origens na mesma lista:**
  - **gravado** (`url` ou `audio: SpeechAudio | Blob | ArrayBuffer`) como cidadão de primeira classe — recomendado para interjeições sem palavra; aceita `echoText` opcional para o filtro de eco;
  - **gerado** (`text`, com `rate` opcional) sintetizado pelo provedor TTS ativo com `synthesize`.
- **Dois momentos, espera e probabilidade:**
  - `thinking` (após `turn.status` `received` em turno conversacional, antes do primeiro texto do assistente; padrão `delayMs: 700`) e `opening` (enquanto a primeira frase da resposta sintetiza; padrão `delayMs: 400`).
  - Probabilidade `0..1` geral (padrão `0.5`) e por momento (sobrescreve a geral), peso por som (`weight`, padrão `1`), sem repetir o último som quando há dois ou mais elegíveis, e `maxPerTurn: 1` por padrão para evitar cacoete (configurável até `2`, no máximo 1 por momento).
- **Nunca atrasa a resposta:** o som de espera roda fora da `speechQueue` e fora de `tracks`. Se a resposta chega ou fica pronta antes do `delayMs`, o som é cancelado (`reply-arrived` / `reply-ready`). Se já começou quando o primeiro áudio da resposta fica pronto, termina apenas se restarem até `graceMs` (padrão `200` ms); senão é cortado com fade-out linear de `fadeOutMs` (padrão `80` ms) no `AudioPlayer`.
- **Isolamento total da resposta e integração com áudio/eco:**
  - Só toca quando `willSpeakReplies()` é verdadeiro (nunca em modo texto).
  - Não entra no histórico, nas legendas (`voice.word`), em `voice.speech`, em `voice.track`, no que o modelo recebe nem em `interrupt.before`.
  - Alimenta `recentSpeech()` do filtro de eco (`text` nos gerados; `echoText` nos gravados) e atualiza `spokeUntil` do `levelGate`.
  - Passa pelos `effects` ativos no `AudioPlayer`, com `effectsOnRecorded: false` para pular efeitos nos gravados.
  - Quando a pessoa volta a falar, para imediatamente (`cut: 'user'`, aborto imediato sem fade) sem acionar `interrupt()` nem marcar `state.interrupted`.
- **Pré-carregamento resiliente:** áudios gravados são baixados/decodificados e áudios gerados são pré-sintetizados quando a voz fica pronta; trocar de TTS ou de idioma refaz apenas os gerados. Falhas de carga ou bloqueio de áudio (`output-blocked`) pulam o som sem gerar erro visível para a pessoa. Respeita consentimento (do provedor TTS e `fillers.consent` opcional para URLs) e `unload()` (`'all'`, `'tts'`, `'fillers'` ou nome do provedor).
- **Estado e depuração:** `VoiceState` ganha `filling: boolean` e `VoicePhase` ganha `'botFilling'`, mantendo `speaking: false` durante o som de espera para que interfaces e personagens animados saibam que há áudio saindo sem tratar como resposta. Toda decisão, reprodução, corte ou falha de carga emite o evento `voice.filler`.

**Consequências.** Quem não configura `fillers` não vê nenhuma mudança de comportamento, rede ou estado. Aplicações com avatares/personagens ganham distinção clara entre `'botFilling'` e `'botSpeaking'` mantendo o áudio no mesmo grafo Web Audio (`AudioPlayer`). Provedores que só implementam `speak` (como `webSpeechTTS`) não suportam sons gerados em cache, mas funcionam normalmente com sons gravados. `PlayOptions` ganha `fadeOutMs?` opcional e retrocompatível. Guia: [Síntese de voz e efeitos → Sons de espera](../pt-br/speech.md#sons-de-espera).
