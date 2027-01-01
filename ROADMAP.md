# Hands for Bots — Roadmap v2

**Horizonte:** 6–9 meses
**Última atualização:** dezembro/2026

Este documento substitui o roadmap de julho/2026. Ele redefine o posicionamento do Hands for Bots (H4B), descreve a arquitetura da v2 (tudo é plugin), mostra onde cada recurso atual se encaixa e ordena o trabalho em fases com critérios de saída.

**Sem compatibilidade com a v1:** não há implantações relevantes da v1, então a v2 é uma reescrita livre. A v1 só fica no repositório até os exemplos rodarem na v2; depois é removida.

**Relacionados:**

- [README](./README.md) — visão geral
- [Documentação da v2](./docs/pt-br/README.md) — primeiros passos, conceitos, plugins (a v1 e sua documentação saíram do repositório; ficam no histórico do git)
- [Observability roadmap (HfB)](./packages/semantic-event-observability/docs/handsforbots-roadmap.md) — métricas e traces

---

## 1. Tese

O H4B nunca foi pensado como janela de chat. Ele nasceu para dar "mãos" a bots: criar uma experiência de **trabalho colaborativo** entre pessoa e assistente sobre a própria GUI, e permitir que os chatbots da época respondessem com **mais do que texto** (agir na interface, guiar o usuário, mostrar conteúdo, falar). A janela de texto da v1 era só um dos canais.

Em 2026 essa ideia virou necessidade de mercado. Hoje existem assistentes dentro dos apps (CopilotKit, AI SDK, assistant-ui), agentes de navegador que operam sites (via WebMCP) e servidores que entregam UI aos clientes (MCP Apps). O que mudou é que a conversa em si virou commodity: threads, composers e streaming de texto já estão bem resolvidos por essas libs. O espaço que continua aberto é justamente o original do H4B: a colaboração na GUI, as respostas ricas e as entradas além do teclado.

**Posicionamento v2:**

> O H4B é a camada multimodal e de ação entre o usuário, a GUI e qualquer agente. Qualquer entrada (teclado, voz, foto, vídeo, sensores, eventos da GUI) vira um sinal. Qualquer backend responde com mensagens e/ou estímulos para a UI. As ações do app são declaradas uma vez e ficam disponíveis para o assistente do app, para agentes do navegador e para comandos diretos do usuário.

### Quando alguém escolhe o H4B em vez de gerar o código com IA

Código gerado é barato de escrever e caro de manter. O H4B se justifica onde o difícil é **manter**:

| Problema | Por que uma lib vence código gerado |
|----------|-------------------------------------|
| Voz de verdade (STT/TTS, barge-in, VAD, fallback navegador ↔ nuvem) | Quirks de navegador, permissões, eco, mobile; muda a cada versão de browser |
| Specs em movimento (AG-UI, WebMCP, MCP Apps) | O WebMCP mudou de API duas vezes em 2026; a lib absorve a mudança uma vez para todos |
| Segurança de ações (o LLM ou um agente externo acionando a GUI) | Allowlist, schema, confirmação e nível de confiança por origem: fácil de errar, caro de auditar |
| Menu / comandos diretos com histórico coerente | Exige integração entre roteamento, histórico e contexto do LLM |
| Troca de fornecedor (LLM, framework de agente, provedor de voz) | Contratos estáveis e adapters testados por suíte de conformidade |

### Relação com AG-UI, CopilotKit e afins

O H4B **não compete** com eles: ele se conecta a eles. A regra de arquitetura é:

> **O H4B tem seu próprio modelo interno. Cada ferramenta externa entra como adapter.** Trocar CopilotKit por assistant-ui, ou AG-UI pelo AI SDK, é trocar um plugin, não reescrever o app.

AG-UI e CopilotKit são os alvos **prioritários** porque são o padrão mais adotado hoje, mas não são dependências do core.

### Relação com UI generativa (A2UI) e MCP Apps

A2UI define o que desenhar; MCP Apps entrega UI em hosts de terceiros (Claude, ChatGPT) ou em iframes isolados; o H4B é o **runtime de host na página do dev** que faz essa UI agir, ouvir e lembrar com qualquer backend.

| Capacidade | Onde o H4B acrescenta valor sobre A2UI ou MCP Apps |
|---|---|
| Sessão e histórico | Integra superfícies declarativas e recursos `ui://` ao histórico, persistência, sincronia entre abas (`tab-sync`) e regras de consentimento |
| Voz e multimodalidade | Soma entrada/saída de voz, barge-in e legendas sincronizadas às interações visuais |
| Ações ("declare uma vez") | Uma mesma ação declarada no app fica disponível ao LLM, ao WebMCP, ao `@handsforbots/mcp-apps` e às superfícies A2UI (`allowActions` já entregue no `@handsforbots/a2ui`; `callRendererFunction` / `functions` do catálogo planejados), sob `exposeTo`, schema e `confirm` |
| Qualquer backend | Leva A2UI também a backends fora do AG-UI (como Laravel, Rasa e HTTP), sem prender o app a um framework |

Nesse desenho, `ui.surface` é o estímulo único do `@handsforbots/core` para superfícies persistentes e endereçáveis (componentes do host como `gallery`, MCP Apps e superfícies declarativas do A2UI), substituindo o antigo `ui.render`, enquanto `ui.effect` permanece para reações efêmeras ([ADR 0022](./docs/adr/0022-a2ui-e-mcp-apps.md)).

**Quando não faz sentido:** se o app só existe dentro de hosts de terceiros como Claude ou ChatGPT, o caminho é o servidor MCP do backend (fora do escopo do H4B). No modo A do CopilotKit (CopilotKit dono do chat), o CopilotKit já traz renderers de A2UI e MCP Apps; o H4B só agrega se o app quiser voz, menu, ações ou WebMCP.

### Relação com frameworks de agente e "browser hands"

Tutoriais e frameworks de agente (o ADK do Google, o Agents SDK da OpenAI e afins) ensinam a montar um "agente multimodal completo" em camadas, e algumas séries resumem isso como *hear · talk · act · remember · see*: SDK do modelo → framework de agente → tools → **hands** → memory → **eyes**. São os mesmos cinco verbos da tese do H4B, mas do **lado do agente**. No diagrama da seção 2.1, essa pilha inteira cabe na caixa **Transportes**.

| Capacidade | No framework de agente | No H4B | Relação |
|------------|------------------------|--------|---------|
| Ouvir / falar | Modelo fala-a-fala (Gemini Live, OpenAI Realtime): o áudio vai direto do navegador para o agente | `voice` (STT/TTS, barge-in, eco, modelos na página) | **Atrito real.** Quem segue esse caminho dispensa a voz do H4B. Resposta: transporte `realtime` (seção 2.7), em que o H4B continua cuidando da UI, do barge-in, do histórico e das ações |
| Agir (tools + hands) | Ferramentas no servidor e um navegador controlado pelo agente (Playwright, browser-use, computer use) | Ações declaradas, expostas ao assistente, ao menu e ao WebMCP | **Complementar.** As "mãos" do agente agem **de fora** da página e adivinham onde clicar; as do H4B agem **dentro** da página do usuário, com schema, confirmação, confiança por origem e o usuário vendo |
| Lembrar | Memória de longo prazo no servidor, entre sessões | `memory`: janela de turnos e resumo da conversa (ADR 0009) | **Escopos diferentes.** O H4B não guarda memória de longo prazo; o backend pode fornecer o `Summarizer` |
| Ver | Vídeo e câmera para o modelo | `inputs` (foto e quadros de vídeo) | Mesmo atrito do áudio: vídeo contínuo pede o transporte `realtime` |

**Posição:** o framework de agente dá capacidades ao agente; o H4B dá essas capacidades **na página do usuário, com o usuário presente**. O H4B não vira framework de agente (seção 6) e trata cada framework como mais um backend:

- **Por turno:** o agente fala AG-UI e usa o `transport-agui`. Para o ADK existe a ponte `ag_ui_adk`, que leva as ferramentas do cliente para dentro do agente ([referências](./docs/pt-br/references.md#frameworks-de-agente-e-browser-hands)); validar com a prova de conceito abaixo.
- **Fala-a-fala:** o agente usa uma sessão ao vivo e entra pelo transporte `realtime`, que passa a ser P1 (seção 5).
- **Agente de navegador externo:** usa as ações publicadas pelo `expose-webmcp`, com a menor confiança por origem, em vez de automatizar o DOM.

Se as "mãos" genéricas (automação do DOM ou por visão) ficarem boas o bastante, cai o incentivo para declarar ações. O argumento do H4B é o que elas não dão: execução determinística e instantânea pelo menu, validação e confirmação auditáveis, histórico coerente e a colaboração visível (destaques, tours, voz). Isso precisa aparecer na documentação e nos exemplos, não só neste roadmap.

### Prova de conceito: agente multimodal com as mãos do H4B

O posicionamento acima ainda é hipótese. Nada da pilha do vídeo foi testado por nós ([referências](./docs/pt-br/references.md#frameworks-de-agente-e-browser-hands)), a ponte `ag_ui_adk` não foi exercitada contra o `transport-agui`, e o transporte `realtime` está parado à espera de um provedor e de uma chave para validar (seção 3). Antes de investir no pacote `transport-realtime` e de repetir o argumento em documentação, precisamos de uma **demo que monte a mesma arquitetura em camadas, com o H4B no lugar das mãos e dos olhos na página**, e mostre na prática o que cada lado faz.

**Pergunta que a demo responde:** um agente montado do jeito que o vídeo ensina (ADK + Gemini, com tools, memória, voz e visão) consegue usar o H4B como suas mãos e seus olhos dentro da página do usuário, sem perder a voz ao vivo, e o resultado é melhor do que dar ao mesmo agente um navegador automatizado?

**Arquitetura da demo:**

```mermaid
flowchart LR
  subgraph Pagina["Navegador: app de pedidos (examples/react-agui)"]
    UI["Componentes do app"]
    H4B["H4B: ações, menu, confirm,<br/>voice, inputs (câmera), memory"]
    WebMCP["expose-webmcp"]
  end
  subgraph Backend["Backend Python"]
    Bridge["ag_ui_adk (AG-UI ⇄ ADK)"]
    Agent["Agente ADK (Gemini)<br/>tools de servidor + memória de sessão"]
    Token["Emissor de token efêmero"]
  end
  Live["Gemini Live API"]
  Externo["Agente de navegador externo<br/>(Playwright / browser-use)"]

  H4B -- "turnos via transport-agui (SSE)" --> Bridge
  Bridge --> Agent
  Agent -- "tool calls do cliente" --> H4B
  H4B -- "sessão realtime (áudio/vídeo + ações)" --> Live
  Token -. "token" .-> H4B
  Externo -- "ações declaradas" --> WebMCP
  Externo -. "comparação: automação do DOM" .-> UI
```

| Camada do vídeo | Na demo |
|-----------------|---------|
| SDK do modelo + framework | Agente ADK em Python com Gemini, servido pelo `ag_ui_adk` no lugar do `mockAgent` do `examples/react-agui` |
| Tools | Tools de servidor do ADK (ex.: consultar estoque) **e** as ações da página (`filter_orders`, `open_order`, `highlight`, `cancel_order`) como ferramentas do cliente |
| Hands | As ações do H4B: schema, confirmação da ação destrutiva, histórico, estados visíveis. Menu para o comando direto sem LLM |
| Memory | Decidir quem guarda o quê: a janela e o resumo do `memory` do H4B vs. a sessão/memória do ADK, sem resumir duas vezes |
| Hear / talk | Duas variantes da mesma conversa: (a) `voice` do H4B (STT/TTS) com o agente por turno; (b) sessão ao vivo do Gemini pelo protótipo do transporte `realtime` |
| See | Foto ou quadro da câmera pelo `inputs` como sinal do turno; vídeo contínuo só na variante (b) |

**Etapas** (cada uma é demonstrável sozinha, nessa ordem):

1. **Agente ADK por turno, em texto.** Trocar o `mockAgent` por um servidor ADK + `ag_ui_adk` sem mudar o front. Prova que ferramentas do cliente, sinais de contexto (`orders.view`), confirmação e histórico passam pela ponte. É o item 4.6 na sua forma mínima.
2. **Voz pelo H4B.** A mesma conversa com `voice` (push-to-talk, mãos-livres, barge-in) contra o agente ADK. Nenhum código novo esperado; valida que o H4B cobre "hear · talk" sem sessão ao vivo.
3. **Olhos pelo H4B.** Foto da câmera pelo `inputs` chegando ao agente como conteúdo do turno (ex.: "que pedido é esse?" mostrando uma etiqueta).
4. **Fala-a-fala.** Protótipo do transporte `realtime` com a Gemini Live API (direto ou via sessão ao vivo do ADK): token efêmero emitido pelo backend, ações da página chamadas na sessão e devolvidas pelo canal de dados, barge-in e histórico com transcrição. Pode viver no exemplo antes de virar pacote; o que ele ensinar decide a decisão em aberto 7 e alimenta um ADR.
5. **Comparação com mãos externas** (opcional, mas é o argumento da seção). O mesmo roteiro de tarefas feito por um agente de navegador externo de dois jeitos: automatizando o DOM e chamando as ações publicadas pelo `expose-webmcp`. Registrar acerto, tempo, número de passos e o que o usuário viu.

**Entregáveis:** `examples/adk-agui/` (ou um modo do `examples/react-agui` apontando para o ADK) com o agente em Python, instruções para rodar com uma chave do Gemini só no backend, um roteiro de demo de 3–5 minutos (texto → voz → câmera → fala-a-fala → comparação) e uma gravação; a seção de exemplos em `docs/en-us` e `docs/pt-br` atualizada quando a demo rodar.

**Critério de saída:** as etapas 1 a 3 rodam com o agente ADK real sem mudar o core; a etapa 4 conversa por voz ao vivo e executa ao menos uma ação da página com confirmação e transcrição no histórico; a tabela da etapa 5 existe, mesmo que mostre que as mãos externas vão bem. Se algum passo exigir mudança de contrato no core, ela entra por ADR, não pela demo.

**Riscos e o que precisamos:** maturidade da `ag_ui_adk` (ordem dos resultados das ferramentas do cliente, streaming); qualidade do pt-BR e custo da Gemini Live; uma chave do Gemini (ou projeto Vertex) para a equipe; WebMCP ainda atrás de flag no Chrome. A demo não é produto: nada dela vira dependência do core, e um agente de outro framework (Agents SDK, LangGraph) deve poder ocupar o mesmo lugar.

---

## 2. Arquitetura v2

### 2.1 Visão geral

```mermaid
flowchart LR
  subgraph Sources["Fontes de sinal (plugins de input)"]
    KB["Teclado"]
    MIC["Microfone"]
    CAM["Câmera foto/vídeo"]
    SEN["Sensores"]
    GUI["Eventos da GUI"]
  end

  subgraph Kernel["@handsforbots/core (headless, sem DOM)"]
    NORM["Normalizadores<br/>STT, visão, etc."]
    ROUTER["Router<br/>menu → captura → transporte"]
    ACT["Registro de ações"]
    HIST["Sessão / histórico"]
    BUS["Barramento tipado"]
  end

  subgraph Transports["Transportes (plugins)"]
    AGUI["AG-UI"]
    AISDK["AI SDK"]
    RASA["Rasa / UniversalLLM / TurnBased"]
    RT["Realtime voz"]
  end

  subgraph Sinks["Saídas (plugins)"]
    HOSTUI["UI do host<br/>React, Vue, CopilotKit…"]
    WIDGET["Widget H4B opcional"]
    TTS["TTS"]
    FX["Efeitos na GUI<br/>destaque, navegação, tour"]
  end

  subgraph Exposure["Exposição de ações"]
    WEBMCP["WebMCP<br/>agentes do navegador"]
    CK["CopilotKit / AG-UI<br/>frontend tools"]
  end

  Sources --> NORM --> ROUTER
  ROUTER -->|"comando direto"| ACT
  ROUTER -->|"turno"| Transports
  Transports -->|"stream de estímulos"| BUS
  BUS --> Sinks
  BUS -->|"chamada de ação"| ACT
  ACT --> FX
  ACT --- Exposure
  ROUTER --> HIST
  BUS --> HIST
```

### 2.2 Modelo de dados: Sinal → Turno → Estímulo

Tudo o que entra é um **Sinal**; tudo o que volta é um **stream de Estímulos**. Com esse contrato único, "qualquer entrada → qualquer backend → qualquer reação" fica possível sem casos especiais.

**Sinal** (entrada):

```ts
type Signal = {
  id: string
  kind: 'trigger' | 'context'      // inicia um turno, ou só anexa contexto ao próximo
  modality: 'text' | 'audio' | 'transcript' | 'image' | 'video' | 'sensor' | 'gui-event' | 'command'
  parts: Part[]                    // texto, blob, frame, leitura de sensor, payload de evento
  source: string                   // plugin de origem, ex. 'input-keyboard', 'sensor-geolocation'
  meta?: Record<string, unknown>   // idioma, confiança do STT, dispositivo…
}
```

- `trigger` inicia um turno (mensagem digitada, fala finalizada, foto enviada, Poke da GUI).
- `context` não inicia turno: fica anexado ao próximo (rota atual, item selecionado, localização, últimas leituras de sensor). Isso substitui o uso "proativo" do Poke quando não é preciso resposta.

**Estímulo** (saída, sempre em stream; backend síncrono = stream de 1 evento):

| Tipo | Uso | Equivalente AG-UI |
|------|-----|-------------------|
| `message.start / delta / end` | Texto progressivo | `TEXT_MESSAGE_*` |
| `audio` | Áudio pronto ou em stream (realtime) | `CUSTOM` |
| `action.call` | Pedido para executar ação registrada | `TOOL_CALL_*` |
| `ui.surface` | Superfície de UI persistente e endereçável (componente do host, MCP App ou A2UI) | `CUSTOM` (`h4b.ui.surface`) / `ACTIVITY_*` (`a2ui-surface`) |
| `ui.effect` | Destacar, rolar, navegar, tour, som, vibração | `CUSTOM` |
| `state.patch` | Estado compartilhado app ↔ agente | `STATE_DELTA` / `STATE_SNAPSHOT` |
| `turn.end / error` | Fim do turno | `RUN_FINISHED` / `RUN_ERROR` |

O modelo interno é próximo do AG-UI de propósito, para que o adapter seja fino, mas é do H4B: se o AG-UI mudar ou for substituído, só o adapter muda.

### 2.3 Kernel e plugins

O kernel é pequeno: contexto, barramento tipado, ciclo de vida de plugins, registro de serviços, router, ações e sessão. **Todo o resto é plugin**, inclusive transporte, voz, UI e telemetria.

**Formato de plugin** (inspirado no DeepSeek Harness / Cordis):

```ts
import { definePlugin } from '@handsforbots/core'

export default definePlugin({
  name: 'stt-webspeech',
  apiVersion: 2,
  provides: ['stt'],             // serviço com chave estável no contexto
  inject: ['signals'],           // espera estas dependências antes de aplicar
  config: Schema,                // Standard Schema (Zod, Valibot, ArkType…)
  apply(ctx, config) {
    ctx.provide('stt', new WebSpeechSTT(config))
    ctx.on('voice.listen', () => { /* … */ })        // removido automaticamente no unmount
    ctx.effect(() => {                                // recursos com descarte explícito
      const id = setInterval(tick, 1000)
      return () => clearInterval(id)
    })
  },
})
```

**Composição no app host:**

```ts
import { createH4B } from '@handsforbots/core'
import { agui } from '@handsforbots/transport-agui'
import { keyboard } from '@handsforbots/input-keyboard'
import { voice, webSpeechSTT, cloudSTT, webSpeechTTS } from '@handsforbots/voice'
import { menu } from '@handsforbots/menu'
import { webmcp } from '@handsforbots/expose-webmcp'

const h4b = createH4B({
  plugins: [
    agui({ url: '/api/agent' }),
    keyboard(),
    voice({
      stt: [cloudSTT({ tokenUrl: '/api/stt-token' }), webSpeechSTT()], // ordem = preferência + fallback
      tts: webSpeechTTS(),
    }),
    menu(),
    webmcp(),
  ],
})

h4b.actions.register({
  name: 'filter_orders',
  description: 'Filtra a lista de pedidos por período',
  input: FilterSchema,
  handler: ({ from, to }) => ordersStore.filter(from, to),
  confirm: 'never',                       // 'never' | 'destructive' | 'always'
  exposeTo: ['assistant', 'menu', 'webmcp'],
})
```

**O que aproveitamos do DeepSeek Harness e o que não aproveitamos:**

| Aproveitamos | Não aproveitamos |
|--------------|------------------|
| "Tudo é plugin", inclusive o loop e o transporte | Gerenciamento de plugins pelo backend (`settings.yaml`, console web) |
| Plugin = `name` + `inject` + `config` + `apply(ctx)` | Instalar ou carregar código em runtime: no navegador isso conflita com CSP, bundlers e segurança |
| Serviços com chave estável no contexto (`ctx.stt`, `ctx.transport`) | Kernel acoplado a Node |
| Registros feitos pelo `ctx` são desfeitos no unmount do plugin | |
| Montar e desmontar em runtime (ex.: carregar voz só quando o usuário ativa o microfone) | |

No H4B os plugins são **módulos ESM / pacotes npm compostos em código**, compatíveis com tree-shaking e qualquer bundler. Um plugin opcional `remote-config` pode ligar, desligar e configurar plugins **já incluídos no bundle**, mas nunca baixar código.

**Ecossistema:**

- Oficiais: `@handsforbots/<nome>`.
- Comunidade: `h4b-plugin-<nome>` + tópico `h4b-plugin` no GitHub.
- `apiVersion` no plugin; o kernel recusa versões incompatíveis com erro claro.
- Suíte de conformidade publicada (`@handsforbots/testkit`) para transportes, provedores de voz e plugins de exposição.

### 2.4 Síncrono e assíncrono

Na v1 tudo era evento, e não havia distinção entre "avisar que algo aconteceu" e "esperar alguém decidir". Na v2 são quatro mecanismos, e **todos aceitam funções síncronas ou assíncronas**:

| Mecanismo | Para quê | O fluxo espera? | Exemplo |
|-----------|----------|-----------------|---------|
| **Notificação** (`on` / `emit`) | Observar: UI, telemetria, sincronizar abas | Não. Listener lento ou com erro não afeta o turno; rejeições vão para `onError` | `h4b.on('stimulus', render)` |
| **Interceptador** (`intercept`) | Transformar ou vetar: filtrar PII, bloquear ação, descartar estímulo | Sim. Rodam em ordem de prioridade; retornar `null` descarta/cancela | `ctx.intercept('request.before', redact)` |
| **Contrato de serviço** | Fazer o trabalho: transporte, ações, matchers, storage, confirmação | Sim, cada chamada é aguardada | `handler: async (args) => api.save(args)` |
| **API aguardável do host** | Usar o H4B como chamada: "pergunte e me dê a resposta" | Sim | `const { messages } = await h4b.ask('…')` |

Pontos de interceptação: `signal.before`, `request.before`, `action.before` (vale para qualquer origem: assistente, menu ou agente externo) e `stimulus.before`. Pacotes podem declarar novos.

**Do lado do backend**, as três formas de resposta usam o mesmo stream de estímulos:

- **Síncrono** (REST request/response, ex.: Rasa): o transporte devolve um stream de um lote só.
- **Streaming** (SSE, AG-UI): o stream entrega estímulos conforme chegam.
- **Fora de turno** (WebSocket, jobs longos, mensagens proativas): o transporte implementa `connect()` ou o host chama `h4b.push(stimuli)`. Os estímulos entram na mesma fila dos turnos, então a ordem é preservada.

Turnos são processados um por vez, em ordem de chegada. Mensagens digitadas ou faladas com o kernel ocupado seguem a política de entrada (ADR 0011): por padrão interrompem a resposta, ou se juntam ao turno que ainda não respondeu. `h4b.interrupt()` corta a resposta guardando o que foi exibido ou falado, `h4b.abort()` só cancela, e todo transporte e ação recebe um `AbortSignal`.

### 2.5 Router: menu, captura e transporte

Todo sinal `trigger` passa pelo router nesta ordem:

1. **Menu** (comando direto): se um comando reconhece o sinal com confiança suficiente, executa a ação sem LLM.
2. **Captura**: um plugin pode pegar temporariamente a entrada (ex.: o GUIDed durante um tour). Substitui o `core.redirect_input` da v1, agora com prazo e liberação explícita.
3. **Transporte**: o turno vai ao backend configurado.

### 2.6 Menu: comandos sem LLM, dentro do histórico

**Objetivo:** executar ações frequentes e previsíveis imediatamente ("mostrar pedidos de março", "/ajuda", botão de resposta rápida, item da paleta de comandos) sem passar pelo LLM, e manter tudo isso no histórico.

**Como um comando é reconhecido** (matchers são plugins, em ordem de custo):

| Matcher | Exemplo | Custo |
|---------|---------|-------|
| Explícito | `/pedidos março`, botão, quick reply, paleta (Ctrl+K) | Zero ambiguidade |
| Padrão / gramática | Regex ou gramática por idioma: "mostrar pedidos de {mês}" | Determinístico |
| Fuzzy léxico | Frases curtas por idioma, tolerando erros de digitação e de transcrição ("porximo" → "próximo"). Evolução do Fuse.js usado no GUIDed da v1 | Determinístico, com score; frases longas, negações ("não abrir…"), perguntas digitadas ("…?") e empates entre comandos vão ao LLM; a faixa incerta pode perguntar "você quis dizer…?" (`uncertain: 'ask'`) |
| Semântico local (opcional) | Embeddings pequenos no navegador, para paráfrases ("me mostra o que falta pagar"), com limiar de confiança | Probabilístico; abaixo do limiar vai ao LLM |

Um comando do menu sempre aciona uma **ação do registro**. A mesma ação pode ser chamada pelo LLM (tool call), por um agente do navegador (WebMCP) ou pelo usuário (menu): **uma ação, três gatilhos**.

**Histórico:** o comando direto é gravado como um turno com `route: 'direct'`:

- o sinal original do usuário;
- uma **tool call sintética + resultado** da ação;
- a confirmação curta exibida ao usuário.

No turno seguinte, o transporte envia esse trecho como se o próprio modelo tivesse chamado a ferramenta. Os modelos já entendem esse formato nativamente, então o LLM continua a conversa sabendo o que aconteceu.

**Experiência: diferença de latência sem estranhamento**

O risco é o usuário perceber o assistente às vezes instantâneo, às vezes lento, sem entender por quê. As regras:

1. **Mesma gramática visual nas duas rotas.** Toda resposta passa pelo mesmo renderizador de estímulos, com os mesmos estados (`recebido → agindo → pronto`) e os mesmos componentes (bolha, cartão de ação).
2. **Confirmação imediata em qualquer rota (< 100 ms).** Eco do que o usuário pediu e estado "agindo". O LLM nunca deixa a tela parada; o menu nunca "pula" a etapa.
3. **Tornar a causa da rapidez visível.** Comandos diretos têm um selo discreto (ex.: "⚡ ação direta") e aparecem como sugestão enquanto o usuário digita ou fala. Rapidez com motivo visível parece intencional; sem motivo, parece inconsistência.
4. **Duração mínima de transição (~250–400 ms) para evitar piscar.** Não é atraso artificial na ação: a ação executa na hora; só a animação de estado respeita um mínimo.
5. **Voz:** confirmação falada curta ("Pronto, filtrei março") e um som de confirmação (earcon) consistente nas duas rotas.
6. **Desfazer** para ações diretas, e confirmação para ações destrutivas, independente da rota.
7. **Comentário do LLM em segundo plano (opcional, desligado por padrão):** após a ação direta, o LLM pode acrescentar um comentário sem bloquear a UI.
8. **Medir.** Telemetria de latência percebida por rota (`direct` vs `transport`) para calibrar limiares e animações.

### 2.7 Modalidades: teclado e microfone em pé de igualdade

Um **gerenciador de modalidades** (no kernel) decide como o usuário interage em cada momento e permite trocar a qualquer instante.

**Modos de entrada:**

| Modo | Quando faz sentido |
|------|--------------------|
| `keyboard` | Escritório, ambiente silencioso, privacidade, sem permissão de microfone |
| `push-to-talk` | Mobile, ambiente com ruído, controle explícito (botão ou tecla segurada) |
| `hands-free` | Mãos ocupadas, acessibilidade; VAD + cancelamento de eco, com barge-in |

**Regras:**

- **A saída segue a entrada por padrão:** se o usuário falou, a resposta é falada e exibida; se digitou, só texto. Configurável e sobrescrevível pelo usuário.
- **Seleção automática com override:** sem suporte ou sem permissão → teclado; preferência salva por usuário; dicas do host (ex.: "modo carro").
- **Barge-in:** em `hands-free`, voz detectada durante o TTS interrompe a fala (evolução do `ignore/unignore` da v1).
- **Teclado é cidadão de primeira classe:** atalhos configuráveis, paleta de comandos compartilhada com o menu, ARIA live regions para respostas em stream, foco gerenciado.

**Provedores de voz plugáveis** (navegador ou nuvem):

| Serviço | Provedores previstos |
|---------|---------------------|
| `stt` | Web Speech API do navegador, `whisperSTT` offline na página (`transformers.js` + `sileroVad`), `websocketSTT` (streaming PCM16), `httpSTT` (nuvem/backend com VAD e reamostragem WAV opcionais). Vosk removido ([ADR 0023](./docs/adr/0023-modelos-locais-capacidades-e-voz.md)). whisper.cpp na VPS está em teste (decisão 10), ainda não é provedor |
| `tts` | `speechSynthesis` do navegador, nuvem (adapter genérico), modelos no navegador (Piper, Kokoro, transformers.js) com efeitos declarativos ([ADR 0013](./docs/adr/0013-sintese-de-voz-e-efeitos.md)) |
| `realtime` | Modelos speech-to-speech (OpenAI Realtime, Gemini Live, sessões ao vivo do ADK etc.) como **transporte** que dispensa STT/TTS. P1: é por aqui que agentes multimodais "completos" entram sem tirar o H4B da página (seção 1) |

- Cada provedor declara capacidades (`partials`, `offline`, `languages`, `latency`, `cost`). O gerenciador escolhe pela ordem configurada, com fallback automático.
- **Chaves de nuvem nunca ficam no navegador:** o backend emite um token efêmero (`tokenUrl`).
- Com um transporte `realtime` ativo, o áudio vai direto ao transporte; o gerenciador apenas coordena UI, barge-in e histórico (com transcrição).

### 2.8 Outras entradas: foto, vídeo, sensores, GUI

| Plugin | Sinal | Observações |
|--------|-------|-------------|
| `input-camera` | `image` (foto) / `video` (frames amostrados ou stream para transporte realtime) | Evolução do plugin Photo |
| `input-files` | `image`, `file` (PDF etc.) | Anexos no composer do host ou do widget |
| `sensor-*` | `sensor` (`context` ou `trigger` por limiar) | Geolocalização, orientação, movimento, luz, gamepad; com throttling |
| `input-gui` | `gui-event` | Evolução do Poke: cliques, formulários, navegação, inatividade |

Requisitos transversais: consentimento explícito por modalidade, indicador visível de captura ativa e um hook `beforeSend` para filtrar ou anonimizar dados antes do transporte.

### 2.9 Ações e segurança

O registro de ações substitui o `BotsCommands` (que hoje executa `window[command.action]` a partir do texto do LLM).

- Ações só existem se registradas, com schema de entrada validado.
- `confirm`: `never` | `destructive` | `always`.
- **Confiança por origem:** usuário (menu) > assistente do app > agente externo (WebMCP). Cada ação declara para quem fica exposta (`exposeTo`) e pode exigir confirmação só para algumas origens.
- Ações do histórico **não** são reexecutadas no reload; o que precisa ser restaurado vira `state.patch`.
- **Um `callId` roda uma vez por conversa** (feito em 2026-11-14): um `action.call` repetido pelo transporte é ignorado com `error` (`action.call`); o handler recebe `ctx.callId` para usar como chave de idempotência no backend.
- Auditoria via telemetria: feita (`action.invoked` e o histórico com a origem). Limite de taxa: ainda não; até lá, um `action.before` do app. Pesa mais para a origem `agent` (WebMCP, MCP Apps), que não passa pelo backend; implementar antes de expor ações de escrita a agentes externos em produção.

### 2.10 Adapters externos

| Adapter | Papel | Prioridade |
|---------|-------|------------|
| `transport-agui` | Transporte padrão: envia turnos, consome eventos AG-UI | P0 |
| `bridge-copilotkit` | Duas direções: ações do H4B viram frontend tools do CopilotKit; voz, menu, sensores e WebMCP do H4B funcionam dentro de um app CopilotKit | P0 |
| `react` | Hooks finos (`useH4B`, `useAction`, `useModality`, `useStimuli`) | P0 |
| `expose-webmcp` | Publica ações em `document.modelContext` (absorve mudanças da spec) | P1 |
| `render-mcp-apps` | `@handsforbots/mcp-apps` (entregue): renderiza `ui://` de MCP Apps em iframe com sandbox dentro de slots e liga chamadas a ações H4B; complementar ao modo A do CopilotKit | P1 |
| `a2ui` | `@handsforbots/a2ui` (base headless entregue): runtime headless sobre `@a2ui/web_core` — superfícies A2UI 1.0 em `ui.surface` e no histórico, `action` → `allowActions` ou sinal `gui-event`, `a2ui.dataModel` / `a2ui.capabilities`; apresentação fica com o app host. Próximos passos: `callRendererFunction`, geração de `functions` no catálogo e bindings de renderers do host ([ADR 0022](./docs/adr/0022-a2ui-e-mcp-apps.md)) | P1 |
| `transport-ai-sdk` / `bridge-assistant-ui` | Alternativas ao AG-UI / CopilotKit; provam a substituibilidade | P1 |
| `transport-rasa`, `transport-universal-llm`, `transport-turn-based` | Backends existentes e APIs síncronas genéricas (ex.: Laravel) | P1 |
| `transport-realtime` | Sessão fala-a-fala (áudio e vídeo) com ações pelo canal de dados; provedor de referência em aberto (seção 8) | P1 |
| Frameworks de agente (ADK etc.) | Sem pacote próprio: entram via AG-UI (`ag_ui_adk` no ADK) ou pelo `transport-realtime`. Falta um exemplo que prove isso | P1 |
| `vue` | Composables (`useMessages`, `useAction`, `useContextSignal`, `useService`, `useStore`) — entregue | P2 |

**Dois modos de uso com CopilotKit:**

- **A — CopilotKit é dono do chat e da conexão com o agente.** O H4B entra só com voz, menu, sensores, ações e WebMCP via `bridge-copilotkit`.
- **B — o H4B é dono do transporte (AG-UI direto).** A UI é qualquer uma: do host, assistant-ui ou o widget do H4B.

### 2.11 Onde cada recurso da v1 se encaixa

Nada fica de fora: tudo vira plugin, serviço do kernel ou é aposentado com substituto.

| v1 | v2 | Observação |
|----|----|------------|
| `Bot.js`, `BotOrchestrator`, `EventEmitter` | Kernel (`createH4B`, barramento tipado, router) | Sem efeitos colaterais no construtor; ciclo de vida explícito |
| Core/Input/Text + `TextLayoutManager`, layouts, temas, cores | `input-keyboard` (headless) + `widget` (UI, layouts, temas) | Widget opcional |
| Core/Output/Text, `Marked`, `TextHelper`, `nl2br` | Renderizador do `widget` / componentes do host | |
| Core/Input/Voice, `SpeechRecognition`, `VoskConnector`, Vosk | `voice` + `stt-webspeech`, `stt-vosk-wasm`, `stt-vosk-remote` | Voz deixa de clicar no submit do Text: emite sinal `transcript` |
| Core/Output/Voice, `EasySpeech` | `tts-webspeech` | |
| Core/Input/Poke | `input-gui` + API `h4b.signal()` | `trigger` ou `context` |
| Core/Output/BotsCommands + action tags `[• •]` | Registro de ações + function calling | Action tags e `window[...]` removidos |
| Backend Rasa, UniversalLLM | `transport-rasa`, `transport-universal-llm` | Com streaming quando o backend suportar |
| Backend OpenAI, InsecureLocalOllama | `transport-dev-openai`, `transport-dev-ollama` | Só para desenvolvimento: chave no navegador |
| `MCPHelper` (tools via prompt + regex `<tool>`) | Ações + function calling nativo do transporte; `prompt-tools` (P2) só para modelos sem tool calling | Prompt com persona fixa é removido |
| Plugin Photo | `input-camera` | Foto + vídeo |
| Plugin GUIDed (tour, balões, `redirect_input`) | `guided`: ações `highlight`, `tour`, `explain_element` + captura no router | Agentes externos também podem guiar o usuário |
| ImageGallery, ShowRelevantContent | Componentes de `ui.surface` (slots) | Descritor compatível com MCP Apps |
| HexPresentation | Plugin de apresentação do `widget` | |
| Analytics | Aposentado → sink do `observability` | |
| Observability + SemanticEventObservability | `observability` (pacote já existente) | `traceparent` no transporte |
| `SessionManager`, `BackendSessionManager`, `BotSessionAdapter`, `WebStorage`, cripto | Serviço `retention` + provedores `storage-local`, `storage-backend` | Cripto local de volta como prazo de legibilidade: chave em cookie que expira ou no backend ([ADR 0008](./docs/adr/0008-persistencia-e-abas.md)); não protege contra XSS |
| `BroadcastChannel` (sincronia entre abas) | `tab-sync` | Nome de canal por instância; modos `sync`, `notify`, `off` |
| `quick_start` | Presets: `presets.text()`, `presets.voice()`, `presets.textAndVoice()` | Só arrays de plugins |
| `language`, `disclaimer`, `presentation` | Serviço `i18n` + config do `widget` | |

---

## 3. Estado da implementação (branch `v2`, 2026-10-03, fim do dia)

| Fase | Entregue | Pendente |
|------|----------|----------|
| 0 | Decisões registradas neste documento e em [ADRs](./docs/adr/README.md); kernel próprio com semântica Cordis (0.3) | — |
| 1 | Monorepo TS (pnpm, TS 7, vitest); `core` (plugins, Sinal/Estímulo, router, ações, interceptadores, captura seletiva, `ask`/`push`/`runAction`, conteúdo rico); `transport-agui` (SSE próprio); `react`; `testkit` com suíte de conformidade de transportes | — |
| 2 | `voice` (Web Speech, HTTP com VAD/WAV e streaming PCM16, WebSocket; push-to-talk, segurar para falar com pausas, `cancel()` que descarta a fala, mãos-livres com fim de turno plugável, saída segue entrada falada frase a frase, barge-in completo, filtro de eco plugável, VAD plugável, `unload()`/`setProviders()`; ADRs 0011, 0023); `voice-models` (Piper, Kokoro, transformers.js, `whisperSTT` offline, `sileroVad`, `whisperAligner`, `workerTTS`, espelhos + `bytes`, `idleUnloadMs`); `keyboard`; `vue` | Provedor de nuvem de referência (adapter genérico pronto). Teste do whisper.cpp na VPS da Hostinger (decisão 10): ainda não rodou |
| 3 | `menu` (explícito, padrão, fuzzy); `copilotkit` (modo A); estados unificados com duração mínima no `widget`; latência percebida por rota (`h4b_first_response_ms`) no `observability`; mensagens na fila visíveis; ponte CopilotKit validada contra o runtime real (agente self-managed) | Validar com um runtime CopilotKit remoto (CopilotRuntime) |
| 4 | `expose-webmcp`; `mcp-apps` (host de `ui://` em iframe com sandbox, validado no Chrome); `inputs` (câmera com foto e quadros de vídeo, arquivos, eventos da GUI, sensores); `ui.surface` persistido + renderizadores no widget | Transporte `realtime` (fala-a-fala via WebRTC): é baseado em sessão, precisa coordenar com o plugin `voice` e devolver resultados de ações pelo data channel; fica para quando houver um provedor e uma chave para validar |
| 5 | `transport-rasa`, `transport-http` (genérico + UniversalLLM + compatível com OpenAI/Ollama), `transport-ai-sdk` (validado contra o `streamText` real), `assistant-ui` (runtime real), `widget`, `guided` (tours, destaques, `show_section`, `image_gallery`), `storage-local`, `tab-sync`, `observability`; exemplo Rasa na v2; **v1 removida**; documentação v2 (en-us / pt-br). Substituibilidade provada: AG-UI ↔ AI SDK ↔ Rasa ↔ HTTP passam na mesma suíte; CopilotKit ↔ assistant-ui ↔ widget como superfícies; exemplo Rasa validado no Docker com o Rasa real | — |

Exemplos da v2: [examples/react-agui](./examples/react-agui/README.md) e [examples/vite](./examples/README.md) (Rasa), ambos validados em Chrome headless (o Rasa simulado por interceptação de rede).

Aprendizados que ajustaram o plano:

- `@ag-ui/client` traz zod, protobuf e rxjs (o bundle do exemplo caiu de 539 kB para 257 kB com um cliente SSE próprio). O `HttpAgent` continua aceito via `agent`.
- O CopilotKit 1.77 já registra frontend tools no WebMCP (`webmcp: true`). A ponte desliga isso para o H4B ser a única fonte, com as mesmas políticas para todas as origens.
- O "comando no front" da v1 era o Fuse.js do GUIDed (fuzzy léxico, `threshold: 0.8`, sem tratar "nenhum resultado"). Virou o matcher fuzzy do `menu`, com limiar seguro.
- No tour guiado, só comandos de navegação são capturados (`capture` com `accepts`); uma pergunta no meio do tour segue para o assistente, o que a v1 não fazia.
- `tab-sync` mescla históricos por id em vez de "último a escrever vence", que perdia mensagens.
- Os exporters Langfuse/LangSmith davam precedência ao módulo importado sobre o injetado; corrigido ao mover a lib para `packages/`.

Entregue depois (2026-10-06, [ADR 0008](./docs/adr/0008-persistencia-e-abas.md)): `storage-local` criptografado por padrão, com a chave num cookie que expira (`cookieKey`) ou no backend (`backendKey`), e varredura que apaga dados sem chave ou vencidos; pacote `storage-backend`; serviço `retention` com escolhas do desenvolvedor e de quem usa o site (painel de privacidade no `widget`); `tab-sync` com os modos `sync`, `notify` e `off`. Em seguida ([ADR 0009](./docs/adr/0009-memoria.md)): pacote `memory`, montado por padrão, com janela de envio e retenção medidas em turnos (20 e 100) e compactação dos turnos antigos num resumo (local ou via backend); `turnId` em cada mensagem; os transportes deixaram de cortar o histórico por conta própria.

Em 2026-10-07 ([ADR 0010](./docs/adr/0010-consentimento.md)): consentimento por finalidade no core (`createH4B({ consent })`, `h4b.consent`, `withConsent`, `ctx.onRevoke`), com plugins montados só enquanto a finalidade está concedida e o storage apagado ao revogar, sem tocar na conversa em memória; regras declarativas (JSON/YAML) escolhidas pela região do acesso; decisões levadas às outras abas; hook `storage.before` e `h4b.persist()`; `X-H4B-Consent` no `storage-backend`; pacote `consent` com presets (LGPD, GDPR, CCPA, opt-in), carregador de regras, região e anonimização (`redact`); consentimento no painel 🔒 do widget. Isso cobre o "consentimento explícito" de armazenamento; o consentimento por modalidade de captura (seção 2.8) continua em aberto, mas já pode usar `withConsent`.

Em 2026-10-16 ([ADR 0013](./docs/adr/0013-sintese-de-voz-e-efeitos.md)): síntese de voz com provedores que devolvem áudio (`synthesize`), tocados pelo Web Audio com a frase seguinte sintetizada em paralelo; política de carga (`load.start`: `first-use`, `eager`, `idle`, `manual`; `load.whileLoading`: `fallback`, `wait`, `silent`) com `ttsStatus` e `loadSpeech()`; prosódia dividida entre provedor e player; `httpTTS` com áudio decodificado. Pacote `voice-models` (fontes Hugging Face, URL, pasta própria, Blob; download com progresso e cache; `piperTTS`, `kokoroTTS`, `transformersTTS`; `espeakPhonemizer` com o build passado pelo app) e pacote `voice-effects` (cadeia JSON em termos de Web Audio, descritores de parâmetros dos WAM, prosódia SSML, 21 efeitos, 11 presets, render offline, `toSSML`, `toFFmpeg` conferido com FFmpeg real, JSON Schema). Exemplo `voice-lab`, com Piper e Kokoro validados no Chrome. Em 2026-10-22: `workerTTS` + `serveTTS` rodam qualquer provedor com `synthesize` num Web Worker (com o Piper no Chrome, o maior frame caiu de 950 ms para 33 ms). Pendente: hospedar plugins WAM de terceiros; Kokoro em WebGPU ou com threads (numa thread de CPU fica mais lento que o tempo real).

Em 2026-11-06 ([ADR 0014](./docs/adr/0014-fontes-e-citacoes.md)): fontes e citações nas mensagens. Parte `source` no core (substituída pelo `id`, não quebra o texto), `citations` nas partes de texto com posições UTF-16 e o estímulo `message.citations`; marcadores como `[c3]` tirados no backend ou no transporte (`inlineCitations`); URLs só absolutas ou âncoras (`safeSourceUrl`). Transportes AG-UI (`h4b.sources`, `h4b.citations`), AI SDK (`source-url`, `source-document`, `data-citations`) e HTTP (`sources`, `citations`), sem mandar as fontes de volta; referências numeradas e lista no `widget` (com `sources.action`); `sourceView` e `useSources` no React e no Vue; `citedReply` no `testkit`. Primeiro uso: o site do polvo (alexlana). Em 2026-11-08: `sourceGroups()` agrupa essa vista por artigo (título e página, a url sem o `#`); a seção é o `trail` depois do título, e o cliente desenha a lista. O widget continua com a lista plana. Em 2026-12-31: `inlineCitations` aceita `pattern` (o formato dos ids do app) para tirar do texto marcadores de fonte desconhecida ou quebrados (`[c9]`, `[c]`, `[c-]`) sem gerar citação, e `onDropped` para contá-los; sem `pattern`, o desconhecido segue no texto. Pendente: transporte para o Gemini, que vai precisar converter as posições de bytes.

Em 2026-11-06 ([ADR 0015](./docs/adr/0015-retorno-da-interrupcao.md)): o backend fica sabendo do que aconteceu enquanto respondia. Sinais de contexto de um turno (`once`); `conversation.interrupted` (`messageId`, `kept`, `total`, `by`) depois de toda interrupção que corta uma resposta; `interrupt({ by })`; `voice.reactions` com os backchannels e a posição falada de cada um. Pendente: reagir a backchannels ao vivo (pausar, repetir), junto com o transporte `realtime`.

Em 2026-11-08 ([ADR 0016](./docs/adr/0016-baixar-a-voz-ao-ligar.md)): com `load.start: 'first-use'`, o modelo de voz começa a baixar quando a pessoa liga a voz do bot (`setOutput('voice' | 'auto')`, o botão de alto-falante do widget) e ao montar com `output: 'voice'`, não só na primeira fala do bot. Junto, depuração da voz: eventos `voice.tts` (carga do modelo, fala durante a carga, vida do Worker numerada), handshake `ready` no `workerTTS`/`serveTTS` com `init` reenviado, um só `error` por falha de síntese e o navegador no export do `devPanel`.

Em 2026-11-10 ([ADR 0017](./docs/adr/0017-atributos-da-conversa.md)): atributos da conversa para testes A/B, só códigos (`setConversationAttributes`, `SessionSnapshot.attributes`, guardados, restaurados e zerados com a conversa); exposições em memória (`h4b.expose`, `experiment.exposed`) que a `observability` registra mesmo quando o `analytics` chega depois; `pickVariant` no core e opções `{ text, attributes }` no `greeting` do widget; atributos em todo span, cabeçalho W3C `baggage` no `getTraceHeaders()`, contadores `h4b_experiment_exposed_total` e `h4b_conversation_engaged_total` sem amostragem (`recordCounter`) e `readConversationAttributes` em `@handsforbots/observability/server`. Primeiro uso: o site do polvo (alexlana), que fazia isso à mão. Pendente: variantes no `idle` do `gui()` e em outros pontos da conversa; contagem agregada e anônima de visitas sem consentimento (precisa de decisão e leitura jurídica).

Em 2026-11-11 ([ADR 0018](./docs/adr/0018-deixas.md)): pacote `cues` com canais de vocabulário fechado (valor inválido vira o `default`), entrada por `ui.effect` `cues`, pela ação `set_cues` ou por regras no cliente (fontes, `classify` para taxonomias, ações, erros, texto), precedência backend > regra > `sticky`/`default`, contagem (`streak`, `count`) e política `repeat` por valor (`levels`, `max`/`then`), guardadas como parte `data` `cues` em cada resposta com texto e refeitas do histórico; `report` manda `cues.state` ao backend. O widget espelha os canais em `data-cue-<canal>` e `-level`; a `observability` grava `cue.changed` e `cue.repeat`. Com `voice`, `sync: 'speech'` (padrão) mostra as deixas de uma resposta falada quando o primeiro trecho dela começa a tocar: o `voice` emite `voice.track` e põe `messageId`/`from`/`to` (e a fase `skip`) no `voice.speech`, e o serviço ganha `willSpeakReplies()`. No backend, `readCuesState` (`@handsforbots/cues/server`) lê e valida o `cues.state`. Pendente: presets de `voice-effects` por valor, deixas por trecho da resposta, decaimento do nível por tempo, taxonomia nas partes `source`. Pendente na documentação (en-us e pt-br), com o polvo como caso real: guia de respostas fixas marcadas (fala de crise ou fora do escopo decidida pelo backend chega com uma deixa própria, e a página a destaca, por exemplo com o CVV e o 192 clicáveis) e guia de classificador no backend que decide a deixa (o agente classifica e manda `cues`; o H4B só mostra).

Em 2026-11-14 ([ADR 0019](./docs/adr/0019-estado-explicito-da-conversa.md)): pacote `conversation-state` com o estado explícito da conversa, a camada (b) da memória entre a janela do `memory` e a memória episódica do backend. Seções (`topic`, `goal`, `depth`, `entities`, `decisions`, `facts`, `pending`, trocáveis pelo app) com afirmações atômicas com fonte, data, escopo e confiança; origem e confiança deduzidas das mensagens citadas. O backend só manda operações (`set`, `add`, `update`, `remove`), conferidas antes de aplicar: trecho literal para fatos, `keepUserStated`, `locked`, `base`/`stale`, `maxRemovals`, `maxChars`, duplicatas, limpeza e `screen` antes de guardar, revisão monotônica, diário com `revert()`. Atualização com a resposta (`ui.effect` ou ação `update_conversation_state`), por canal à parte (`httpStateUpdater`) ou só pela página; vai em toda requisição como `conversation.state`, salva com a conversa (`SessionSnapshot.conversationState`). No backend, `@handsforbots/conversation-state/server`. Pendente: integrar com o resumo do `memory`, validade no tempo (`validUntil`), aprovação de escritas pela pessoa e eventos na `observability`.

Em 2026-11-25 ([ADR 0020](./docs/adr/0020-legendas-palavra-por-palavra.md)): legendas palavra por palavra. O `voice` passa a ter tempo por palavra dentro de cada trecho falado: `SpeechAudio.words`, `SpeakOptions.onProgress` (início e `boundary`), `PlayOptions.onStart(relógio)`, o evento `voice.word` (`chunk`, `word`, `gap`, `end`), `getSpeechPosition()` e `wordsOf()`. Uma tokenização só (sequências sem espaço), tempos mapeados para o texto original (`alignWords`, inclusive texto normalizado pelo TTS), estimativa proporcional sobre a parte com som do áudio, WebVTT com timestamps inline (`parseWordVtt`, `toWordVtt`, também em `@handsforbots/voice/words`). Fontes: resposta JSON do `httpTTS` (`words` ou `vtt`), `boundary` do `webSpeechTTS`, durações de fonema no Piper e no Kokoro (`durations`, só com export que tenha a saída), alinhador opcional que ouve o áudio (`voice({ align })`, `whisperAligner` com o Whisper do transformers.js; não espera a fala e revisa o trecho tocando), estimativa no resto. Pacote `captions` (serviço headless com `progress()` e `scope` `chunk`/`message`) e `.captions` no widget. Teste em navegador do relógio do player e do `boundary` (Chromium); Edge, Safari e Firefox sem teste automatizado.

Em 2026-11-29 ([ADR 0023](./docs/adr/0023-modelos-locais-capacidades-e-voz.md)): remoção do Vosk (`voskBrowserSTT` e `voskSTT` removidos do `voice`; `websocketSTT` permanece); capacidades do dispositivo no `@handsforbots/core` (`readDeviceCapabilities`, `classifyDeviceTier`, `matchesDevice`, `selectByDevice`, reexportados em `@handsforbots/voice`, com `overrides` para apps fora do navegador); descarregamento dinâmico (`unload()` em provedores e em `voice.unload(target?)`, `idleUnloadMs` nos modelos do `voice-models`, e `voice.setProviders()`); contratos de VAD plugável (`VoiceActivityDetector`, `VadSession`, `VadSpeechSegment`), `sileroVad` + `sileroVadModel()` (Silero VAD v5 ONNX ~1,8 MB com `onsetPaddingMs` padrão 300 ms); `whisperSTT` offline no navegador (`transformers.js`); `openMicrophone({ deviceId, signal })`, `resampleToWav` e `httpSTT` com `deviceId`/`format: 'wav'`/`vad`; streaming PCM16 sem pausas em `webAudioPlayer().playStream()` e `httpTTS({ stream })`; sondagem paralela de espelhos (`endpoints`/`mirrors`, `sourceUrls`, `orderModelSources`) e verificação de tamanho exato (`bytes`) antes do SHA-256 em `fetchModel`.

Em 2026-12-10 ([ADR 0029](./docs/adr/0029-nucleo-fora-do-navegador.md)): o core e os plugins headless rodam fora do navegador (React Native com Hermes, Node, workers); o H4B não terá pacote de UI para React Native. `createH4B({ unmatched: 'drop' })` encerra a entrada sem comando na fase `unmatched`, sem histórico, erro nem transporte, para apps só de comandos; `setIdSource()` para runtimes sem `crypto`; `cloneJson` no lugar de `structuredClone`; `safeSourceUrl` falha fechado com `URL` incompleto. Guia em `docs/*/outside-the-browser.md`. Primeiro uso: um app React Native que só usa o menu. Pendente: testar no Hermes de verdade.

Em 2026-12-10, no mesmo app: o `menu` lê valores ditos numa frase (`slots` depois de palavras-chave, em qualquer ordem, com `trigger` opcional e tipos `number`, `money`, `quantity`, `flag`, `enum`; números por extenso em pt, es e en) e tem conjuntos de comandos por tela, desligados até `enable(nome)`. É gramática, não modelo: frase que não cabe inteira não casa e, com `unmatched: 'drop'`, termina em silêncio. Referências em `docs/*/references.md` § Valores ditos numa frase.

Em 2026-12-25 ([ADR 0030](./docs/adr/0030-midia-nas-mensagens.md)): mídia nas mensagens do assistente seguindo o mesmo modelo de fontes e citações. `MediaPart` ganhou `id?`, `alt?`, `caption?`, `width?` e `height?`; partes de mídia com o mesmo `id` substituem-se no lugar e não quebram a `TextPart` em streaming. Novos helpers no core: `mediaOf`, `isMediaPart`, `toMediaPart`, `safeMediaUrl` (http(s) absoluta sem credenciais nem `#âncora`, com `hosts`) e `inlineMedia` / `stripInlineMedia` (remove marcadores `[m1]` e descarta alucinados fora do allowlist sem vazar para a UI). Novo evento AG-UI `CUSTOM_EVENTS.media = 'h4b.media'` (`{ messageId?, media }`), e o `widget` renderiza `alt`, dimensões, `<figcaption>` em texto puro e atualização no lugar por `id`.

Em 2026-12-28 ([ADR 0032](./docs/adr/0032-sons-de-espera.md)): sons de espera (`fillers`) no `@handsforbots/voice` para preencher a espera pelo modelo (`thinking`, padrão `700 ms`) e pela síntese da primeira frase (`opening`, padrão `400 ms`). Desligado por padrão e sem lista embutida; aceita áudios gravados (`url` ou `audio`, com `echoText` para o filtro de eco) e gerados (`text`, com `rate` opcional) na mesma lista por idioma, pré-carregados em cache. Roda fora de `speechQueue`/`tracks` (fora do histórico, legendas e `spoken`), nunca atrasa a resposta (janela de graça de `200 ms` + fade-out de `80 ms` no `AudioPlayer`), para na hora quando a pessoa volta a falar sem contar como interrupção, respeita consentimento/`unload()`/`output-blocked`, expõe `filling` e fase `'botFilling'` mantendo `speaking: false`, adiciona `setFillers()` e `setLanguage()`, e emite `voice.filler` para depuração.

Em 2027-01-01 ([ADR 0033](./docs/adr/0033-reenvio-do-turno-que-falhou.md)): `h4b.retry()` refaz o último turno de transporte que falhou, sem mensagem nova do visitante. O que o turno deixou sai do histórico, o mesmo gatilho vira um turno novo com `retryOf` (no `TurnRequest`, no `turn.status`, em `forwardedProps.h4b` do AG-UI e em `retry_of` do `http`), e os sinais `once` que ele enviou vão de novo. `getSnapshot().retriable` diz se dá para refazer; não dá depois de um erro com `retryable: false` nem, sem `force`, depois de uma ação que não é `readOnly`. O estímulo `error` ganhou `retryable` e `retryAfterMs`, e o `code` chega ao `turn.status`. Falta o botão no `widget` e no `vue`, e o reenvio depois de recarregar a página.

### Prioritário: revisão de XSS

Antes da 1.0, revisar o H4B contra XSS, de ponta a ponta. A cripto do `storage-local` só limita o tempo em que a conversa fica legível; um script injetado na página lê o cookie da chave (não pode ser `HttpOnly`, o JavaScript precisa dela), chama o `backendKey` com as credenciais da sessão e lê `h4b.messages` em memória. Pontos a revisar:

- Arquitetura da chave: chave não exportável (`extractable: false`) no IndexedDB combinada com expiração; chave só no servidor com descriptografia no servidor; vincular `X-H4B-Conversation` à sessão autenticada no `storage-backend`.
- Superfícies de renderização: Markdown do `widget`, renderizadores customizados, `gallery`, `mcp-apps` (sandbox e CSP), `ui.surface` vindo do backend, fontes e citações (URLs por `safeSourceUrl`, títulos e trechos como texto; ADR 0014).
- Entradas que viram HTML ou URL: links, imagens, `data-h4b-*` do `gui()`, argumentos de ações.
- Recomendações para quem integra: CSP, Trusted Types, `request.before` para dados pessoais, o que nunca guardar na conversa. Com duas receitas, sem pacote novo: lado cliente do Cloudflare Turnstile (pegar o token, anexá-lo ao pedido no `request.before` e renovar quando vencer; quem valida é o backend) e checagens de UX antes de enviar (limite de tamanho e aviso de dado pessoal com `request.before` + `redact` do `consent`; o backend refaz as checagens, porque no navegador elas são contornáveis).
- Testes automatizados com payloads conhecidos em cada superfície.

Andamento (2026-11-17): suíte de payloads em `packages/widget/test/xss.test.ts` sobre `renderMarkdown`, `renderCitedText`, galeria, partes de imagem e mensagens no `<h4b-chat>` (payloads conhecidos + propriedades com `fast-check`), e CodeQL (`security-extended`) na CI. O Markdown e as citações passaram sem mudança. Correções que a suíte trouxe: imagens só http(s), `blob:`, relativas ou base64 rasterizado (antes, partes de imagem aceitavam qualquer URL e a galeria fazia link para `data:`); renderizadores do `ui.surface` procurados só pelo nome próprio (antes, `constructor` ou `toString` alcançavam o `Object.prototype`). Em seguida: o `withCsp` do `mcp-apps` punha a CSP depois do primeiro `<head` do HTML, então um `<head>` num comentário, um `<header>` ou um script antes do `<head>` deixavam o app rodar sem política (conferido no Chrome 156: `fetch` liberado em 3 de 5 formatos). Agora a `<meta>` vai antes de toda marcação do app (depois de um doctype inicial; sem doctype, entra `<!doctype html>`), e os mesmos formatos ficam bloqueados.

Depois: testes no Chromium de verdade (`pnpm test:browser`, modo browser do Vitest com Playwright, job `browser` na CI). Canários contam qualquer payload que rode nas superfícies do widget, e o sandbox dos MCP Apps é conferido em 10 formatos de HTML; os dois pegam as falhas antigas quando reintroduzidas.

Andamento (2026-11-19): o `applyPatch` do `state.patch` deixava `/__proto__/x` e `/constructor/prototype/x` escreverem no `Object.prototype` da página; agora ele só percorre propriedades próprias e recusa `__proto__`, e `constructor` e `prototype` continuam valendo como chaves comuns do estado. O `cues` procurava canais vindos do backend sem `Object.hasOwn` (`constructor` derrubava a leitura das cues daquele estímulo). O `mcp-apps` ganhou `allowModelContext: false`, que recusa `ui/update-model-context`. Robustez: seletor inválido no `guided` vira "nada encontrado" em vez de `DOMException`; o SSE do `agui` ignora um `data: [DONE]` final e falha o turno com mensagem clara quando um evento não é JSON.

Falta: arquitetura da chave, React, Vue, `copilotkit`/`assistant-ui`, `gui()`, `ui/message` e `ui/update-model-context` do `mcp-apps` ligados por padrão (caminho de injeção de prompt; hoje dá para desligar com `allowMessages: false` e `allowModelContext: false`), Trusted Types nos exemplos, as recomendações para quem integra e avisos de segurança. Avisos: no `devPanel` da `observability` em desenvolvimento; em produção, só um sinal muitíssimo genérico (sem tipo, origem nem conteúdo), para não ensinar a quem ataca o que foi notado.

## 4. Fases

Os prazos assumem uma equipe pequena. Cada fase só termina quando o critério de saída é cumprido.

### Fase 0 — Decisões e protótipo (3–4 semanas)

| # | Entrega |
|---|---------|
| 0.1 | ADRs: modelo Sinal/Estímulo, formato de plugin, router, mapeamento AG-UI |
| 0.2 | Protótipo no exemplo Vite: 3 ações registradas, expostas ao mesmo tempo via AG-UI (assistente), WebMCP (Chrome com origin trial) e menu |
| 0.3 | Decidir: kernel próprio inspirado em Cordis vs. usar Cordis diretamente (avaliar tamanho de bundle e suporte a browser) |

**Saída:** protótipo demonstrável e ADRs aprovados.

### Fase 1 — Kernel e contratos (6–8 semanas)

| # | Entrega |
|---|---------|
| 1.1 | Monorepo TypeScript (`packages/*`), build ESM, publicação npm, CI |
| 1.2 | `@handsforbots/core`: contexto, plugins (`apply`/`inject`/`provide`/`effect`), barramento tipado, sessão, router, registro de ações |
| 1.3 | Streaming nativo no contrato de transporte (síncrono = stream de 1 evento) |
| 1.4 | `@handsforbots/testkit`: suíte de conformidade para transportes e plugins |
| 1.5 | `transport-agui` + `react` |

**Saída:** app React consome turnos em stream via AG-UI com ações registradas; core sem DOM; suíte de conformidade passando.

### Fase 2 — Modalidades: teclado e voz (6–8 semanas)

| # | Entrega |
|---|---------|
| 2.1 | Gerenciador de modalidades (`keyboard`, `push-to-talk`, `hands-free`), saída segue entrada |
| 2.2 | `stt-webspeech`, `tts-webspeech`, `stt-vosk-wasm`, `stt-vosk-remote` |
| 2.3 | Adapter genérico de STT/TTS em nuvem com token efêmero + 1 provedor de referência |
| 2.4 | Barge-in e cancelamento de eco |
| 2.5 | `input-keyboard`: atalhos, paleta de comandos, acessibilidade (ARIA live, foco) |

**Saída:** o mesmo app alterna teclado ↔ voz em tempo real e troca STT do navegador ↔ nuvem só por configuração.

### Fase 3 — Menu e CopilotKit (4–6 semanas)

| # | Entrega |
|---|---------|
| 3.1 | `menu`: matchers explícito e por padrão, histórico com tool call sintética |
| 3.2 | Renderizador de estados unificado (`recebido → agindo → pronto`), selo de ação direta, sugestões, desfazer |
| 3.3 | `bridge-copilotkit` (modos A e B) |
| 3.4 | Telemetria de latência percebida por rota |

**Saída:** dentro de um app CopilotKit, comando direto executa em < 100 ms, aparece no histórico e o LLM o reconhece no turno seguinte.

### Fase 4 — Exposição e entradas ricas (6–8 semanas)

| # | Entrega |
|---|---------|
| 4.1 | `expose-webmcp` |
| 4.2 | `render-mcp-apps` + slots `ui.surface` para componentes do host |
| 4.3 | `input-camera` (foto, frames de vídeo), `input-files`, `input-gui` |
| 4.4 | Primeiros `sensor-*` (geolocalização, orientação) com consentimento e `beforeSend` |
| 4.5 | Transporte `realtime` (1 provedor de referência), promovido a P1 em 2026-11 (seção 1) |
| 4.6 | Prova de conceito com um agente de framework (ADK) usando as ações do H4B via AG-UI, e a mesma conversa por voz via `realtime` (etapas na seção 1). Pode começar antes de 4.5: as etapas 1–3 não dependem do `realtime` e a etapa 4 é o protótipo dele |

**Saída:** um agente do navegador opera o app via WebMCP com as mesmas ações e políticas do assistente interno; foto e sensor chegam ao backend como sinais.

### Fase 5 — Migração completa e substituibilidade (4–6 semanas)

| # | Entrega |
|---|---------|
| 5.1 | Migrar todos os itens da tabela 2.11 (GUIDed, widget, tab-sync, Rasa, UniversalLLM, turn-based) e remover `handsforbots/` (v1) |
| 5.2 | `transport-ai-sdk` e `bridge-assistant-ui` |
| 5.3 | Exemplo Rasa rodando na v2 |
| 5.4 | Documentação v2 (en-us / pt-br) substituindo `docs/` e `docs-dev/` |

**Saída:** o mesmo exemplo roda trocando AG-UI ↔ AI SDK e CopilotKit ↔ assistant-ui só por configuração; nenhum recurso da v1 sem destino.

### Em paralelo — Observabilidade (baixa intensidade)

Seguir o [handsforbots-roadmap](./packages/semantic-event-observability/docs/handsforbots-roadmap.md) apenas no que a v2 precisa: `traceparent` no transporte, spans por turno e por rota (`direct` / `transport`), métricas de voz. Langfuse e o resto só com demanda.

---

## 5. Priorização

```text
P0 — sem isto não há v2
├── Revisão de XSS de ponta a ponta, incluindo a arquitetura da chave do storage (seção 3)
├── Kernel + formato de plugin + modelo Sinal/Estímulo
├── transport-agui + react + bridge-copilotkit
├── Registro de ações com políticas de segurança
└── Teclado + voz (navegador) com gerenciador de modalidades

P1 — diferenciais
├── Menu com histórico e UX de latência
├── STT/TTS em nuvem + Vosk + barge-in
├── expose-webmcp + render-mcp-apps
├── Câmera, arquivos, eventos de GUI
├── Transportes alternativos (AI SDK, Rasa, UniversalLLM, turn-based)
├── Transporte realtime (fala-a-fala) com ações e histórico
└── Prova de conceito "agente de framework com as mãos do H4B" (ADK via AG-UI + Gemini Live; seção 1)

P2 — expansão
├── Sensores, vídeo contínuo
├── Matcher semântico local no menu
├── vue, bridge-assistant-ui
└── remote-config

P3 — reavaliar com demanda
├── Gestos / captura de movimento
├── VR / ambientes imersivos
└── Wearables
```

- **Guia de arquiteturas de referência** (`docs/*/architectures.md`, planejado — não imediato): documentar topologias completas combinando H4B com A2UI, MCP Apps, AG-UI, CopilotKit, ADK/LangGraph, Laravel/Rasa e voz, para ajudar devs a montar a pilha e apoiar adoção.

---

## 6. O que não fazer

1. **Reduzir o H4B a uma janela de chat.** O widget é só uma superfície de conversa opcional; o produto é a colaboração na GUI.
2. **Depender de um fornecedor no core.** AG-UI e CopilotKit são prioridade, não acoplamento.
3. **Carregar plugins remotamente.** Configuração remota sim, código remoto não.
4. **Tools via prompt como caminho principal.** Function calling nativo é o padrão; prompt é fallback.
5. **Cliente A2A no navegador.** É protocolo servidor ↔ servidor; fora do escopo.
6. **Mascarar a latência do LLM com atrasos artificiais no menu.** Consistência vem da gramática visual, não de deixar o rápido lento.
7. **Virar framework de agente.** Tools no servidor, orquestração e memória de longo prazo são do backend (ADK, Agents SDK, LangGraph…). O H4B se conecta a eles; não compete com eles. O mesmo vale para proteger o endpoint do modelo (checagem de entrada e saída, sessões, limites, cota, disjuntor de gasto): no navegador seria contornável, então o H4B só mostra o que o backend decidiu.
8. **Automação genérica do DOM como caminho principal de ação.** As ações declaradas são o contrato. "Mãos" genéricas, se vierem, só como reserva e sob as mesmas políticas (seção 8).

---

## 7. Métricas de sucesso

| Indicador | Meta |
|-----------|------|
| Substituibilidade | Mesmo exemplo roda com AG-UI ↔ AI SDK e CopilotKit ↔ assistant-ui trocando só configuração |
| Troca de voz | STT navegador ↔ nuvem ↔ Vosk só por configuração |
| Menu | Confirmação p95 < 100 ms; comando direto visível ao LLM no turno seguinte (teste automatizado) |
| Overhead da lib | < 20 ms por turno, medido sem o tempo do backend |
| Bundle | `core` < 15 kB gzip sem plugins |
| Cobertura da v1 | 100% dos itens da tabela 2.11 com destino implementado ou aposentadoria documentada |
| Exposição | ≥ 1 ação executada por agente de navegador via WebMCP no exemplo oficial |
| Fala-a-fala | A mesma conversa troca `voice` (STT/TTS) ↔ transporte `realtime` só por configuração, com ações, barge-in e histórico com transcrição |
| Frameworks de agente | ≥ 1 agente de framework (ADK) usando as ações do H4B no exemplo oficial; prova de conceito com as etapas 1–4 rodando e a comparação da etapa 5 registrada |

---

## 8. Decisões em aberto

| # | Pergunta | Opções / recomendação |
|---|----------|----------------------|
| 1 | Kernel próprio ou Cordis? | Recomendação: kernel próprio com a mesma semântica; reavaliar após protótipo (0.3) |
| 2 | Biblioteca de schema | Standard Schema (aceita Zod, Valibot, ArkType) |
| 3 | Provedor de STT/TTS em nuvem de referência | Escolher 1 com streaming e pt-BR de qualidade; avaliar custo e latência na Fase 2 |
| 4 | Matcher semântico local no menu | Modelo de embeddings pequeno no navegador vs. só padrões; decidir com dados da Fase 3. Referência: o `@alexlana/agent-intents` (backend do polvo, repositório privado) responde intents fixas por exemplos, só quando a pontuação passa de um limiar **e** vence a segunda intent por uma margem, e manda o que não respondeu a uma caixa de entrada que uma pessoa classifica. As mesmas duas condições servem ao matcher do menu ([referências](./docs/pt-br/references.md#menu-matcher-semântico-local)) |
| 5 | Destino do widget atual | Reescrever sobre o core v2 vs. manter visual e trocar só o motor |
| 6 | Cripto local da sessão | Decidida no [ADR 0008](./docs/adr/0008-persistencia-e-abas.md) para limitar o tempo de legibilidade (chave em cookie que expira ou no backend). A proteção contra XSS segue em aberto: revisão prioritária (seção 3) |
| 7 | Provedor de referência do transporte `realtime` | Gemini Live (via ADK ou direto) vs. OpenAI Realtime; decidir por pt-BR, vídeo, chamadas de ferramenta na sessão e token efêmero para o navegador |
| 8 | "Mãos" genéricas de reserva | Ações genéricas (clicar, preencher, rolar) com destaque visível, sob `exposeTo`, confirmação e histórico, para partes do app sem ação declarada vs. só ações declaradas. Recomendação: só ações declaradas até haver demanda; reavaliar se agentes de navegador passarem a ignorar o WebMCP |
| 9 | Compensar a demora do resultado final do reconhecedor por navegador e aparelho | Desde 2026-11-08 a pausa do mãos-livres conta das últimas palavras ouvidas, não do final, e os padrões (`silence` 800, `minSilence` 300, `maxSilence` 2000) não mudaram. O `silence` efetivo ficou menor, e onde o final demora perto de 800 ms (Chrome no celular) o turno sai quase junto com ele. Não há compensação nem padrão por navegador. Antes de criar uma, medir o intervalo entre `pauseSince` e a chegada do final em vários navegadores, versões do Chrome e aparelhos. Importa para a experiência ser igual entre dispositivos; fora do foco por enquanto |
| 10 | whisper.cpp na VPS da Hostinger aguenta português com jargão em inglês? | O STT do navegador transcreveu "cloud native" como "claud native". É o efeito Claudinei: termo técnico em inglês no meio de uma frase em português vira palavra portuguesa por aproximação fonética (o mesmo tipo de erro em que "Harness" vira "Arnaldo Silva"). Modelos pequenos do Vosk são um idioma por modelo, então não são o candidato. O teste é o [whisper.cpp](https://github.com/ggml-org/whisper.cpp) na VPS, modelo multilíngue (`base` ou `small`, sem o sufixo `.en`), de preferência quantizado. A nota que motivou o teste pedia `tiny` fora, `base` quantizado "em ~140 MB de RAM" e `small` "em ~460 MB", com arquivo `ggml-base.bin-q4_0`. Esses números são o tamanho em disco dos modelos inteiros na tabela do projeto (base 142 MiB, small 466 MiB), não a RAM, e o nome `q4_0` não é um arquivo publicado. RAM publicada, não medida por nós: base ~388 MB, small ~852 MB. No disco, o Hugging Face do projeto tem `q5_1` e `q8_0` para base/small (um índice de 2026-10-26 mede ~60 MB e ~190 MB nos `q5_1`); `q5_0` é o método do exemplo, gerado localmente. A RAM quantizada se mede na VPS — o orçamento de 150 MB da nota não vem do projeto. Configuração do teste: `-l pt` e transcrever (não `--translate`); `--prompt` com os termos que a gente fala (cloud native, Kubernetes, Docker, DevOps, pipeline, Harness). O `--prompt` existe para puxar vocabulário. O próprio whisper.cpp erra troca de idioma dentro do áudio, puxando o trecho para o idioma dominante. Por isso o teste compara as mesmas frases curtas, com e sem prompt, e uma passagem sem idioma travado. Medir latência de um turno e RAM de verdade. Se passar, entra pelo `httpSTT` ou `websocketSTT` que já existem: o áudio sai do aparelho. Sem pacote novo antes desse número. Fontes: [referências](./docs/pt-br/references.md#reconhecimento-na-vps-a-testar) |
| 11 | Contrato de recusa e limite | Hoje cada backend avisa recusa, pausa por limite e "tente de novo em N s" no seu formato, e o widget e os transportes não sabem mostrar isso. Opção: um estímulo padrão no core (motivo, `retryAfter`), mapeado pelos transportes AG-UI, AI SDK e HTTP e mostrado igual pelo `widget`; o backend continua decidindo (no polvo, `agent-budget` e `agent-guard`). Não confundir com o limite de taxa de ações da seção 2.9. Parte feita no [ADR 0033](./docs/adr/0033-reenvio-do-turno-que-falhou.md): o estímulo `error` leva `code`, `retryable` e `retryAfterMs` até o `turn.status`, mapeados pelo AG-UI e pelo `http`. Falta o AI SDK, o motivo da recusa e mostrar isso no `widget`. Recomendação para o resto: esperar um segundo backend que precise dele e então escrever o ADR; até lá, documentar. A renovação do token do Turnstile (seção 3) pode usar o mesmo gancho |

---

## Changelog

| Data | Alteração |
|------|-----------|
| 2027-01-01 | `h4b.retry()` e `getSnapshot().retriable`: reenvio do turno de transporte que falhou, com `retryOf`; `retryable`/`retryAfterMs` no estímulo `error` e `code` no `turn.status`; `retryOf` e os campos do erro no AG-UI e no `http` (ADR 0033) |
| 2026-12-28 | Sons de espera (`fillers`) no `@handsforbots/voice`: áudios gravados e gerados por idioma, momentos `thinking`/`opening`, pré-carregamento, `graceMs`/`fadeOutMs` no `AudioPlayer`, `setFillers()`/`setLanguage()`, `filling`/`botFilling` e `voice.filler` (ADR 0032) |
| 2026-12-10 | `menu`: `slots`, `trigger`, placeholders tipados (`{item:number}`), conjuntos ativáveis (`sets`, `enable`/`disable`/`define`) e os parsers `parseNumber`, `parseMoney`, `parseQuantity` |
| 2026-12-10 | Core fora do navegador (ADR 0029): `unmatched: 'drop'` e fase `unmatched`, `setIdSource`, `cloneJson`, `safeSourceUrl` que falha fechado; guia `outside-the-browser.md` |
| 2026-12-04 | Dores de um app em produção (polvo): `memory` com `compact: false` sem resumo antigo e salvando por `persist()` (ADR 0009); slot que sobrevive ao `reset()` (`reset: 'keep'`, ADR 0026); seções do servidor no estado explícito, escritas no stream e lidas tipadas (ADR 0027); chave de idempotência por requisição (`requestId`), `retry` antes do primeiro evento e `readAguiSignals` no AG-UI, `@handsforbots/core/schema` para validar tool calls no backend (ADR 0028) |
| 2026-11-29 | Remoção do Vosk (`voskBrowserSTT`/`voskSTT`), capacidades do dispositivo no `core` (`selectByDevice`), `unload()`/`idleUnloadMs`/`setProviders()`, Silero VAD (`sileroVad`), `whisperSTT` offline, `httpSTT` com VAD/WAV, streaming PCM16 (`playStream`/`httpTTS`), espelhos (`orderModelSources`) e verificação de `bytes` (ADR 0023) |
| 2026-11-26 | `ui.surface` implementado no `@handsforbots/core` como estímulo único de superfície (unificando componentes do host, MCP Apps e A2UI; `ui.render` removido sem compatibilidade) com separação explícita de `ui.effect`; `transport-agui` mapeando `a2ui-surface` (`ACTIVITY_SNAPSHOT`/`ACTIVITY_DELTA`) e `h4b.ui.surface` diretamente para `ui.surface`; base headless de `@handsforbots/a2ui` sobre `@a2ui/web_core` implementada (mantendo apresentação no app host; `callRendererFunction` / geração de `functions` no catálogo, bindings de renderers do host e guia `docs/*/architectures.md` permanecem planejados; ADR 0022) |
| 2026-11-25 | Legendas palavra por palavra (`@handsforbots/captions`, `voice.word`, tempos por palavra de backend, `boundary`, Piper/Kokoro, Whisper na página ou estimativa) (ADR 0020) |
| 2026-11-17 | Testes de XSS e do sandbox dos MCP Apps no Chromium (`pnpm test:browser`, job `browser` na CI) (seção 3) |
| 2026-11-17 | CSP do `mcp-apps` antes de toda marcação do app; avisos de segurança em produção só genéricos (seção 3) |
| 2026-11-17 | Revisão de XSS começou: suíte de payloads e propriedades no widget, CodeQL na CI; imagens restritas a esquemas seguros e renderizadores só por nome próprio (seção 3) |
| 2026-11-14 | Um `callId` roda uma vez por conversa (repetição do transporte ignorada); limite de taxa de ações fica como pendência antes de expor escrita a agentes externos (seção 2.9) |
| 2026-11-14 | Estado explícito da conversa (`@handsforbots/conversation-state`): afirmações com fonte, mudadas só por operações conferidas, enviadas em campo próprio em toda requisição (ADR 0019) |
| 2026-11-12 | Oportunidades vindas do backend do polvo (alexlana): decisão em aberto 11 (contrato de recusa e limite), `agent-intents` como referência da decisão 4, guias pendentes de respostas fixas marcadas e de classificador no backend (seção 3, `cues`), receitas de Turnstile e checagens antes de enviar (seção 3, XSS), proteção do endpoint como trabalho do backend (seção 6, item 7) |
| 2026-11-11 | `readCuesState` em `@handsforbots/cues/server`: o backend lê e valida o `cues.state` vindo do AG-UI, do HTTP ou de sinais (ADR 0018) |
| 2026-11-11 | Deixas sincronizadas com a voz: aparecem quando a resposta começa a ser falada; `voice.speech` diz a mensagem e o trecho de cada frase, `voice.track` e `willSpeakReplies()` dizem se uma resposta será falada (ADR 0018) |
| 2026-11-11 | Deixas (`@handsforbots/cues`): categorias de apresentação com vocabulário fechado, regras ligadas ao conteúdo e política de repetição por valor, guardadas na mensagem; atributos `data-cue-*` no widget e eventos na `observability`. Primeiro uso: os tons de humor do polvo (ADR 0018) |
| 2026-11-10 | Atributos da conversa, exposições e contadores de experimento; `baggage` para o backend (ADR 0017) |
| 2026-11-09 | Teste marcado, ainda não rodado: whisper.cpp na VPS da Hostinger para jargão em inglês no meio do português (efeito Claudinei; o navegador escreveu "cloud native" como "claud native"). Decisão em aberto 10 |
| 2026-11-08 | Mãos-livres conta a pausa das últimas palavras ouvidas, não do resultado final; estado ganha `pauseSince` e `endOfTurnCheckAt`. Envios sem modelo de fim de turno ficam mais rápidos com os mesmos padrões; compensação por navegador fica em aberto (decisão 9) |
| 2026-11-06 | Interrupção e reações vão ao backend como sinais de contexto de um turno (ADR 0015) |
| 2026-11-06 | Fontes e citações nas mensagens: parte `source`, `citations` com posição, `message.citations`, transportes, widget e bindings (ADR 0014) |
| 2026-11-05 | Prova de conceito do agente multimodal em camadas (ADK + Gemini) com o H4B como mãos e olhos na página: arquitetura, etapas, entregáveis e critério de saída (seção 1); item 4.6, P1 e métrica ajustados |
| 2026-11-04 | Posicionamento diante de frameworks de agente e "browser hands" (seção 1); transporte `realtime` promovido a P1; exemplo com agente ADK; itens 7 e 8 em "O que não fazer"; decisões em aberto 7 e 8 |
| 2026-10-11 | Sobras de consentimento negado apagadas pelo `erase` do plugin, sem montá-lo: o `apply` nunca roda sem a finalidade (ADR 0012) |
| 2026-10-07 | Consentimento por finalidade com regras declarativas por região, apagando o storage ao revogar; pacote `consent` com presets e anonimização (ADR 0010); guia de consentimento; skill `handsforbots-consent` |
| 2026-10-07 | Política de memória: pacote `memory` montado por padrão, turnos enviados/guardados, compactação (ADR 0009); guia de persistência, memória e privacidade; skill `handsforbots-persistence` |
| 2026-10-06 | Persistência com chave que expira, `storage-backend`, retenção escolhível, modos do `tab-sync` (ADR 0008); revisão de XSS como prioridade P0 |
| 2026-07-02 | Documento inicial — roadmap 3–6 meses (runtime headless) |
| 2026-10-03 | Seção 3 atualizada: Fase 5 quase completa, v1 removida, docs v2 |
| 2026-10-02 | Seção 3: estado da implementação na branch `v2` |
| 2026-10-02 | Seção 2.4: modelo síncrono/assíncrono (notificações, interceptadores, serviços, API aguardável, push) |
| 2026-10-02 | Reescrita v2: camada multimodal e de ação; tudo é plugin; AG-UI/CopilotKit como adapters substituíveis; menu; modalidades teclado/voz; mapa v1 → v2; sem compatibilidade com a v1 |
