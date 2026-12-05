# 0026 — Slots que sobrevivem ao reset da conversa

**Contexto.** O [ADR 0024](./0024-slots-de-plugin-na-conversa.md) deu aos plugins slots guardados com a conversa, e todos somem no `reset()`. Algumas escolhas valem para mais de uma conversa na mesma sessão do navegador: o perfil ou a lente que a pessoa escolheu, por exemplo. Sem lugar no H4B, um app real passou a guardá-las direto no `sessionStorage`, fora da criptografia, do TTL da chave, do consentimento `persistence`, do `storage.before` e do `tab-sync`.

**Decisão.**

- `ctx.slot(key, { reset: 'clear' | 'keep' })` e `h4b.slot(key, { reset })`. O padrão continua `'clear'`.
- Um slot `'keep'` fica em `SessionSnapshot.plugins` como os outros. No `reset()`, a `Conversation` o leva para a thread nova (sem evento `plugin.state` `reset` para ele) e o kernel, depois de `storage.clear()`, chama `h4b.persist()` quando sobrou algum slot. O `tab-sync` manda a thread nova com o slot às outras abas sem mudança, porque thread diferente já substitui o snapshot.
- Por continuar no snapshot, o slot mantido herda as regras de expiração e consentimento: some quando a chave do storage ou o TTL expira (o storage não devolve nada), e revogar `persistence` o apaga do storage como as mensagens. Na memória, fica até a página recarregar, a mesma regra do [ADR 0010](./0010-consentimento.md).
- A primeira chamada que informa `reset` fixa a política da chave. Outra diferente é ignorada com `error` (`plugin.state`); chamadas sem `reset` só leem e escrevem, para que `h4b.slot(key)` sirva de leitura.

**Consequências.** Preferências por sessão ficam no storage unificado, sem `sessionStorage` à parte. Um slot mantido não é uma preferência permanente: com retenção `'tab'` ou uma chave que expira, ele vai junto. Preferência que deve durar mais que isso continua sendo do app (com o consentimento dele). A política vale para o kernel inteiro: dois plugins que usam a mesma chave precisam concordar.
