# AGENTS.md

Homebridge dynamic-platform plugin exposing HTTP-triggered motion sensors to HomeKit.

- Before reviewing or finishing a change, check it against [`CODING_STANDARDS.md`](CODING_STANDARDS.md).
- Done means `npm run cq` and `npm test` pass. Run `npm run test:integration` when changing server,
  platform or config behaviour.
- Change dependencies only with `npm install` or `npm uninstall`.
- Ask before changing `buildSensorUuid` inputs, `engines` or `peerDependencies`, or release config.
- Commits follow Conventional Commits. The type drives the semantic-release version bump.
