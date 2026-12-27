# The Learner hook

The Claude Code, Codex and AGY native hook (`src/index.ts`). `src/install.ts` wires it in; the main
README says how.

## Which Learner a chat uses

Every chat uses dev, the server in `~/.claude/learning-hook.json`, until something says otherwise. Each
chat can have its own Learner, and chats on different ones work at the same time:

- Before or while a test chat works: `bun run hook:target rc --session <id>`. The ID is the Claude
  Code session or the Codex thread. `dev` in place of `rc` takes it back.
- `bun run hook:target rc` changes every chat with no choice of its own. Avoid it while your own chats are open.
- `bun run hook:target status` lists the choices.

The hook looks in this order at each call: `LEARNER_HOOK_TARGET` (`dev` or `rc`), the chat's own
choice, the choice for every chat, then dev. The choices are small files beside the hook's
configuration, `hook-targets/<id>.json` and `hook-target.json`. The newest 200 chats are kept. A fork
or a cleared chat has a new ID, so it starts on dev again.

`rc` is the release candidate (Learner RC). It reads only `~/.claude/learning-hook-rc.json`, written
when the release candidate pairs:

```json
{ "serverUrl": "https://rc.example.test", "keyFile": "/path/to/key.env" }
```

`keyFile` holds `LEARNER_API_KEY=…`; `keyCommand` (an argv that prints the key) may stand in for it.
`LEARNER_URL`, `LEARNER_API_KEY` and `LEARNER_HOOK_KEY_FILE` are dev's and never apply to `rc`.

A choice that cannot be read, or `rc` without that file, stops the call with a message, so it never
ends at the real data by mistake. Each Learner has its own cached catalog.
