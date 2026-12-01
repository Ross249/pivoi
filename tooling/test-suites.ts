export const testSuites = {
  contracts: ["packages/00-contracts/roundtrip.test.ts"],
  pbt: ["packages/01-core-math/metrics.test.ts"],
  "replay-protocol": [
    "packages/04-arbiter-jev/arbiter.test.ts",
    "packages/05-orchestrator/protocol.test.ts",
    "verification/fixtures-server/capture-race.test.ts",
    "verification/fixtures-server/loading-window.test.ts",
    "verification/fixtures-server/grounding.test.ts",
    "verification/fixtures-server/visual-evidence.test.ts",
    "verification/fixtures-server/replay.test.ts",
  ],
  "engine-cli": [
    "packages/03-engine-saliency/saliency.test.ts",
    "packages/06-reporter/reporter.test.ts",
    "packages/07-cli/cli.test.ts",
    "verification/fixtures-server/pivoi-cli.test.ts",
    "verification/fixtures-server/mcp.test.ts",
    "verification/fixtures-server/model-setup.test.ts",
    "verification/fixtures-server/output-race.test.ts",
    "verification/fixtures-server/report-output.test.ts",
    "verification/fixtures-server/cassette-recording.test.ts",
    "verification/fixtures-server/capture-cassette.test.ts",
    "verification/fixtures-server/clean-artifacts.test.ts",
  ],
  "eval-unit": [
    "verification/golden-eval/score.test.ts",
    "verification/fixtures-server/corpus-report.test.ts",
    "verification/fixtures-server/paint-annotation.test.ts",
    "verification/fixtures-server/annotation-audit.test.ts",
    "verification/fixtures-server/annotation-eval.test.ts",
    "verification/fixtures-server/optimization.test.ts",
  ],
  "review-ui": [
    "verification/golden-eval/review.test.ts",
    "verification/fixtures-server/review-progress.test.ts",
    "verification/fixtures-server/annotation-ui.test.ts",
  ],
  "report-fuzz": ["verification/report-ui-fuzz/report.test.ts"],
} as const satisfies Record<string, readonly string[]>;

export const coreTestFiles: readonly string[] = [
  ...testSuites.contracts,
  ...testSuites.pbt,
  ...testSuites["replay-protocol"],
  ...testSuites["engine-cli"],
  ...testSuites["eval-unit"],
];

export const allRegisteredTestFiles: readonly string[] = Object.values(testSuites).flat();
