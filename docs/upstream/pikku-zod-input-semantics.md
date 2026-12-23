# Draft: a Zod input schema's refinements, transforms and nested defaults never run

Not filed. No patch: learner works around it (CLEANUP #17). On @pikku/core 0.12.166.

## What happens

The skill `pikku-concepts/references/functions.md` says Pikku uses Standard Schema, so Zod, Valibot and ArkType all
work. At run time, though, `function-runner.js` never reads `funcConfig.input`. It validates the data against the
JSON Schema generated from the Zod schema (`validateSchema`, through the pluggable `SchemaService`), and before that
`applyDefaultsFromSchema` fills top-level `default`s only. So:

- `.refine` / `.superRefine` checks are skipped (the JSON Schema cannot hold them);
- `.trim()`, `.transform`, `.preprocess` and coercions are not applied, so the body sees the raw value;
- a `.default` below the top level is not filled, although the function's TypeScript type says the field is present.

Nothing reports this: the CLI converts the schema without a diagnostic, and the body's types claim the parsed shape.
The `SchemaService` contract (`compileSchema(key, jsonSchema)`, `validateSchema(key, data)`) cannot fix it from the
outside, because it gets a schema name and a copy of the data, not the Standard Schema object, and cannot return the
parsed value.

## What learner does

31 parse calls in function and workflow bodies, where input schemas rely on these features, parse their own input first:
`const input = Schema.parse(raw)`.

## Suggested fix

When a function's `input` is a Standard Schema (`'~standard' in input`), the runner runs
`input['~standard'].validate(data)` after the JSON Schema check and passes the parsed `value` on to the body. Until then,
the inspector could warn when an input schema holds a refinement, transform or nested default that the JSON Schema drops.
