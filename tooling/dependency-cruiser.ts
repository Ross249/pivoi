import { cruise, type ICruiseOptions, type IForbiddenRuleType, type IReporterOutput } from "dependency-cruiser";

interface LayerSpec {
  readonly directory: string;
  readonly imports: readonly number[];
  readonly external: readonly string[];
  readonly builtins: readonly string[];
}

const layers: readonly LayerSpec[] = [
  { directory: "00-contracts", imports: [], external: ["zod"], builtins: [] },
  { directory: "01-core-math", imports: [0], external: [], builtins: [] },
  { directory: "02-driver-cdp", imports: [0], external: ["playwright-core"], builtins: [] },
  { directory: "03-engine-saliency", imports: [0, 1], external: ["sharp", "onnxruntime-node"], builtins: ["fs", "fs/promises", "os", "path", "worker_threads"] },
  { directory: "04-arbiter-jev", imports: [0], external: [], builtins: ["crypto", "fs", "fs/promises", "path"] },
  { directory: "05-orchestrator", imports: [0], external: [], builtins: [] },
  { directory: "06-reporter", imports: [0, 1], external: ["sharp"], builtins: ["fs", "fs/promises", "path"] },
  { directory: "07-cli", imports: [0, 5, 6], external: [], builtins: [] },
];

const pathFor = (index: number): string => {
  const layer = layers[index];
  if (!layer) throw Error(`Unknown layer index ${index}`);
  return layer.directory;
};

export const forbidden: IForbiddenRuleType[] = [
  { name: "no-circular", severity: "error", from: { path: "^packages/" }, to: { circular: true } },
  { name: "no-unresolved", severity: "error", from: { path: "^packages/" }, to: { couldNotResolve: true } },
  ...layers.flatMap(({ directory, imports, external, builtins }, index): IForbiddenRuleType[] => {
    const from = { path: `^packages/${directory}/src/` };
    const internal = [index, ...imports].map(pathFor).join("|");
    const externalPattern = external.length ? `(?:^|/)node_modules/(?:${external.join("|")})(?:/|$)` : "(?!)";
    const builtinPattern = builtins.length ? `^(?:node:)?(?:${builtins.join("|")})$` : "(?!)";
    return [
      {
        name: `${directory}-internal-dependencies`,
        severity: "error",
        from,
        to: { path: "^packages/", pathNot: `^packages/(?:${internal})/src/` },
      },
      {
        name: `${directory}-local-dependencies`,
        severity: "error",
        from,
        to: { dependencyTypes: ["local"], pathNot: "^packages/" },
      },
      {
        name: `${directory}-external-dependencies`,
        severity: "error",
        from,
        to: {
          dependencyTypes: ["npm", "npm-dev", "npm-optional", "npm-no-pkg", "npm-unknown"],
          pathNot: `(?:^packages/(?:${internal})/src/|${externalPattern})`,
        },
      },
      {
        name: `${directory}-builtins`,
        severity: "error",
        from,
        to: { dependencyTypes: ["core"], pathNot: builtinPattern },
      },
    ];
  }),
];

export const dependencyCruiserOptions: ICruiseOptions = {
  validate: true,
  ruleSet: { forbidden },
  doNotFollow: { path: "(^|/)node_modules/" },
  parser: "swc",
  enhancedResolveOptions: {
    exportsFields: ["exports"],
    conditionNames: ["import", "node", "default"],
    extensions: [".ts", ".mjs", ".js", ".json"],
  },
};

export function runDependencyCruise(
  targets: string[],
  overrides: Partial<ICruiseOptions> = {},
): Promise<IReporterOutput> {
  return cruise(targets, {
    ...dependencyCruiserOptions,
    ...overrides,
  });
}
