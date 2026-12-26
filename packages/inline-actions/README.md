# @handsforbots/inline-actions

Plugin. Inline actions in speech for Hands for Bots: fire-and-forget actions embedded in streamed text, validated through ActionRegistry and synced word-by-word with voice and captions.

```bash
npm install @handsforbots/core @handsforbots/inline-actions
```

## Usage

```ts
import { createH4B } from '@handsforbots/core'
import { inlineActionsPlugin } from '@handsforbots/inline-actions'

const h4b = createH4B({
  actions: [
    {
      name: 'wink',
      description: 'Make the character wink',
      handler: () => playAnimation('wink'),
    },
  ],
  plugins: [
    // Backend extracts markers with `inlineActions()` and sends `h4b.inline.actions` / `inline_actions`:
    inlineActionsPlugin(),
    // Or for legacy text-only backends, extract markers on the client before text reaches history/TTS:
    // inlineActionsPlugin({ extract: true }),
  ],
})
```

See the [inline actions guide](https://github.com/handsforbots/handsforbots/blob/main/docs/en-us/inline-actions.md) and [ADR 0031](https://github.com/handsforbots/handsforbots/blob/main/docs/adr/0031-acoes-inline-na-fala.md).
