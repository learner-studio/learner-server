# Draft: `pikku dev` and `pikku serve` always bind 127.0.0.1

Not filed. Patch: [`patches/@pikku%2Fcli@0.12.221.patch`](../../../patches/@pikku%2Fcli@0.12.221.patch)
(`dist/src/functions/commands/dev.js` and `serve.js`), on @pikku/cli 0.12.221.

## What happens

Both commands hard-code `const bindHostname = '127.0.0.1'` and pass it to the server, over any `hostname` the app's
`createConfig` returns. Neither has a `--host` option nor reads a variable. So a server run in a container (a dev
compose such as learner's ALL-41 stage 4) cannot be reached from another container or from
the host's published port: it answers only inside its own network namespace.

The standalone build's generated entry already does the right thing:
`const hostname = process.env.HOST || config.hostname || '0.0.0.0'`, and its `config/.env.example` names `HOST`.

## The fix in the patch

`const bindHostname = process.env.HOST || '127.0.0.1'` in both commands: the same variable the standalone build
reads; unset, the default stays loopback-only (a developer's machine is unchanged). The user-facing `hostname`
(`localhost`, used for printed URLs and the content server) is left alone.

Caveat for upstream: zsh sets a shell parameter `HOST` (not exported by default). A `PIKKU_HOST` alias, or a
`--host` option on both commands, would avoid the clash; learner only needed the standalone's variable.

## How learner checks it

`docker/compose.yml` sets `HOST=0.0.0.0` for learner's containers (the standalone build reads it unpatched; a dev
compose running `pikku dev` needs the patch). Without `HOST` (the dev box's systemd units, the tests) the bind is
127.0.0.1 as before.
