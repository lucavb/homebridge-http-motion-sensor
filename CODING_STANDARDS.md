# Coding Standards

Review-time judgement calls for `homebridge-http-motion-sensor`. Anything mechanical belongs in
`eslint.config.mts`, `tsconfig.json`, Prettier or commitlint, not here. When a rule below can be expressed as
a check, move it into tooling and delete it from this file.

## TypeScript

The bar is TypeScript that Anders Hejlsberg would be proud of: the domain is modelled in types so the
compiler proves it correct, and the code still reads as plain JavaScript. A type that needs a comment to
explain how it works is too clever. Simplify it.

For type-system technique (generics, conditional, mapped and template-literal types, utility types, type
tests), use the [`typescript-advanced-types`](.agents/skills/typescript-advanced-types/SKILL.md) skill.
This file and ESLint win where they differ. The skill's examples use `any` and `!`, which are banned here,
and its advice to document complex types with JSDoc yields to the rule above: simplify the type instead.
The rules below are what this project adds on top.

- **Unknown until proven.** Data from outside the process (requests, `PlatformConfig`, `JSON.parse`,
  `catch`) is `unknown` until a Zod schema or a narrowing check proves its shape.
- **Types tell the truth.** ESLint bans `as` and `!` in production code. When the compiler objects, fix
  the type instead of hiding the error. For example, `SensorAccessoryContext.sensor` is optional because
  cached accessories can arrive without it.
- **Illegal states unrepresentable.** Use a discriminated union (like `sensorAuthSchema` on `mode`)
  rather than an object of optionals. Fields that are only valid together belong in one variant.
- **Derive; don't duplicate.** One source of truth per shape: `z.infer`, `typeof`, `(typeof X)[number]`,
  `Pick`. Use `as const satisfies T` for literal tables (see `commitlint.config.ts`), and avoid `: T`
  there, because it widens the literals.
- **Annotate boundaries, infer the rest.** Exported signatures and class fields are annotated, and locals
  are inferred. A generic must relate inputs to outputs. If a type parameter appears only once, use the
  concrete type.
- **Immutability shows.** Fields and parameters default to `readonly` or `readonly T[]`, so any mutation
  is visible in the type.
- **Honest names.** Booleans read as predicates (`isX`, `matchesX`). User-facing config keys stay
  `snake_case` to match `config.schema.json`.

## Comments

Code explains itself. Before writing a comment, rename, extract a well-named function, or simplify.

- A comment is kept only for what code cannot say: an external constraint, a gotcha, or a security
  reason. It never restates what the code does.
- **A comment is shorter than the code it explains.** More comment lines than code lines means the code is
  wrong. Fix the code, then cut the comment.
- Keep change history ("previously…", "fixed by…") in git, not in comments.

## Homebridge platform

Follows the [verified-plugin requirements](https://github.com/homebridge/plugins/wiki/Verified-Plugins).

- **Lifecycle.** `configureAccessory` restores a cached accessory and starts its handler when the sensor
  is still in config. `didFinishLaunching` reconciles config: it creates new sensors and removes stale
  ones. With no valid config, the plugin opens no ports.
- **Stable UUIDs.** `buildSensorUuid` inputs are a compatibility contract. Changing them orphans the
  user's HomeKit rooms and automations, which is a breaking change.
- **Reconcile, don't recreate.** Reuse cached accessories, and unregister only accessories that have left
  config.
- **Never crash the bridge.** Every server, socket and outbound request has an `'error'` handler. One bad
  sensor is logged and skipped while the others keep running.
- **Leave nothing running.** Servers and timers stop on `shutdown` and on reconfiguration.

## HTTP and security

Every listener is reachable on the LAN. Treat requests as hostile.

- Compare secrets with `secureCompare` (`src/auth.ts`), never `===`.
- URL parsing can throw on targets Node's parser accepts. A parse failure is a non-match, not a crash.
- Log requests through `describeRequest`. Tokens, auth headers and query strings stay out of logs and
  error messages.
- Elapsed-time logic uses the monotonic `performance.now()`. `Date` is for display only.

## Configuration

- The Zod schema in `src/config.ts` is the source of truth. Changing an option means changing the schema,
  `config.schema.json`, the README and `config.spec.ts` in one change.
- Retired options stay accepted and marked `@deprecated` until the next major release.

## Logging

- `info` covers lifecycle events the user cares about, `warn` covers recoverable misconfiguration,
  `error` covers a disabled sensor, and `debug` covers per-request detail. Prefix messages with the
  sensor name.

## Testing

- A bug fix ships with a test that goes red without it.
- Pure helpers are extracted and tested directly. I/O is tested against real servers on ephemeral ports,
  and only outbound calls (the repeater `get`) are mocked.
- `afterEach` restores real timers and closes every server, so tests stay order-independent.
