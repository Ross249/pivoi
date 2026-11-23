# Pivoi

1. Read [the feature map](docs/feature-map.json) before changing code. Follow the layer boundaries enforced by dependency-cruiser.
2. For a bug fix, first write a deterministic regression in `verification/fixtures-server/` or `packages/01-core-math/`. Run `bun run verify:full` and include its `verification-manifest.json` and `scanpath-filmstrip.png` with the delivery.
3. Encode recurring mistakes in `tooling/eslint-plugin-gaze`, dependency-cruiser, or an executable test.
4. Review behavior with fast-check, fixtures, and the generated HTML and filmstrip evidence.
