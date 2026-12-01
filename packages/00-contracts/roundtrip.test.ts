import { strict as assert } from "node:assert";
import { test } from "bun:test";
import {
  actionSchema,
  anomalyCodeSchema,
  anomalySchema,
  arbiterChoiceSchema,
  arbiterModeSchema,
  arbiterSchemaVersion,
  arbiterStateSchema,
  attributionSchema,
  auditErrorCodeSchema,
  auditErrorSchema,
  auditReportSchema,
  createAuditReport,
  deviceReportSchema,
  candidateFocusSchema,
  cassetteSchema,
  captureBundleSchema,
  captureEventSchema,
  captureOptionsSchema,
  changeMapSchema,
  countSchema,
  cssSelectorSchema,
  deviceReportEntrySchema,
  deviceSummarySchema,
  domNodeSchema,
  domSnapshotSchema,
  faviconSchema,
  focusFrameSchema,
  frameIdSchema,
  frameSchema,
  hijackSchema,
  isLoopbackHost,
  metricsSchema,
  nodeRoleSchema,
  normalizedRatioSchema,
  observationSchema,
  pageScaleSchema,
  phaseSchema,
  pixelCoordSchema,
  pixelSizeSchema,
  pointSchema,
  rectSchema,
  reportFrameSchema,
  saliencyFrameSchema,
  saliencyMapSchema,
  saliencyWeightSchema,
  schemaVersion,
  scoreSchema,
  shiftAttributionSchema,
  shiftSourceSchema,
  throttleSchema,
  timestampMsSchema,
  traceEntrySchema,
  urlSchema,
  viewportSchema,
  visualChangeSchema,
} from "./src/index.ts";

const viewport = { width: 640, height: 480 };
const point = { x: 12.333333, y: 25 };
const rect = { ...point, width: 200, height: 64 };
const node = {
  selector: "#hero",
  role: "heading",
  label: "Hero",
  rect,
  depth: 4,
  interactive: false,
  pendingHydration: false,
  fontSize: 48,
  color: "rgb(0, 0, 0)",
  background: "transparent",
};
const url = "https://example.com/";
const timestampMs = 123.456789;
const png = "iVBORw0KGgo=";
const reference = { frameId: 1, timestampMs };
const error = { code: "DOM_SNAPSHOT_STALE", message: "DOM did not meet the skew bound" };
const dom = { id: 1, timestampMs, skewMs: 0, nodes: [node] };
const frame = { id: 1, timestampMs, png, dom, staleDom: false };
const source = { selector: node.selector, current: rect, previous: rect };
const event = { kind: "LAYOUT_SHIFT", timestampMs, score: 0.1, hadRecentInput: false, sources: [source] };
const visualChange = { mean: 0.4, peak: 0.9, share: 0.65, changedArea: 0.5 };
const observation = { beforeBlank: false, change: 0.12, peak: 0.45 };
const changeMap = { columns: 2, rows: 1, values: [0, 0.75] };
const candidate = {
  frameId: 1,
  selector: node.selector,
  label: node.label,
  fullLabel: "Hero section headline",
  role: node.role,
  rect,
  prevRect: rect,
  isOpaqueOverlay: false,
  point,
  saliency: 0.85,
  motion: 0,
  visualChange,
  interactive: false,
  pendingHydration: false,
};
const focus = {
  ...reference,
  focus: candidate,
  candidates: [candidate],
  confidence: 0.85,
  source: "local",
  attribution: "NORMAL",
};
const map = { columns: 2, rows: 1, values: [0.1, 0.9] };
const anomaly = { ...reference, code: "FONT_SWAP", selector: node.selector, magnitude: 0.5 };
const saliency = {
  frameId: 1,
  map,
  motionPeak: 0,
  staticPeak: 0.9,
  staticReferenceFrame: 1,
  change: 0,
  changeMap,
  motionPoint: null,
  entropy: 0.469,
  anomalies: [anomaly],
};
const hijack = { ...reference, selector: node.selector, category: "CLS_HIJACK", distance: 150 };
const shift = { timestampMs, before: 1, after: 2, weighted: 0.08 };
const metrics = {
  pCLS: 0.08,
  rawCLS: 0.1,
  TTFA: timestampMs,
  AHI: 1,
  churn: 1,
  closedLoopDistance: 0,
  hijackCount: 1,
  focalDeadGazeMs: 0,
  focalDeadGazeSelector: null,
  entropy: [{ ...reference, bits: saliency.entropy }],
};
const reportFrame = {
  ...focus,
  screenshot: png,
  map,
  pixelChange: 0,
  motionPeak: 0,
  staticPeak: 0.9,
  observation,
  staticReferenceFrame: 1,
  entropy: saliency.entropy,
  staleDom: false,
  domSkewMs: 0,
  dom,
  qualityFlags: [],
};
const report = {
  device: "desktop",
  url,
  viewport,
  durationMs: 200,
  ttiMs: 150,
  captureEnd: "QUIET",
  mode: "off",
  saliencyModel: "heuristic",
  modelId: "jev-test",
  frames: [reportFrame],
  captureEvents: [event],
  shifts: [shift],
  hijacks: [hijack],
  anomalies: [anomaly],
  findings: [],
  metrics,
  degradations: [error],
};
const { entropy: _entropy, ...summaryMetrics } = metrics;
const okSummary = {
  status: "ok",
  url,
  viewport,
  durationMs: 200,
  ttiMs: 150,
  captureEnd: "QUIET",
  metrics: summaryMetrics,
};
const errorSummary = {
  status: "error",
  error,
};
const okDeviceEntry = { status: "ok", report };
const errorDeviceEntry = { status: "error", error };
const bundle = {
  schemaVersion,
  summary: { desktop: okSummary, mobile: errorSummary },
  devices: { desktop: okDeviceEntry, mobile: errorDeviceEntry },
};

const samples = [
  [timestampMsSchema, timestampMs],
  [pixelCoordSchema, point.x],
  [pixelSizeSchema, rect.width],
  [normalizedRatioSchema, 0.85],
  [saliencyWeightSchema, 1e100],
  [cssSelectorSchema, "#hero"],
  [scoreSchema, 2.15],
  [countSchema, 0],
  [frameIdSchema, 1],
  [urlSchema, url],
  [faviconSchema, "data:image/png;base64," + png],
  [pointSchema, point],
  [rectSchema, rect],
  [viewportSchema, viewport],
  [saliencyMapSchema, map],
  [changeMapSchema, changeMap],
  [visualChangeSchema, visualChange],
  [observationSchema, observation],
  [pageScaleSchema, 0.42],
  [auditErrorCodeSchema, error.code],
  [auditErrorSchema, error],
  [throttleSchema, "4g"],
  [nodeRoleSchema, "heading"],
  [captureOptionsSchema, { url, viewport, throttle: "none", quietMs: 900, timeoutMs: 2000 }],
  [domNodeSchema, node],
  [domSnapshotSchema, dom],
  [frameSchema, frame],
  [shiftSourceSchema, source],
  [captureEventSchema, event],
  [captureEventSchema, { kind: "FONT_SWAP", timestampMs, families: ["Pivoi"] }],
  [captureEventSchema, { kind: "HYDRATED", timestampMs, selector: "#hero", evidence: "mark" }],
  [captureEventSchema, { kind: "FIRST_PAINT", timestampMs }],
  [captureEventSchema, { kind: "LONG_TASK", timestampMs, durationMs: 900 }],
  [
    captureBundleSchema,
    {
      url,
      viewport,
      frames: [frame],
      events: [event],
      ttiMs: 150,
      durationMs: 200,
      endedBy: "QUIET",
      degradations: [error],
    },
  ],
  [candidateFocusSchema, candidate],
  [anomalyCodeSchema, anomaly.code],
  [anomalySchema, anomaly],
  [saliencyFrameSchema, saliency],
  [arbiterModeSchema, "replay"],
  [attributionSchema, "NORMAL"],
  [
    arbiterChoiceSchema,
    { index: 0, confidence: 0.9, probabilities: [0.9, 0.1], attribution: "NORMAL", tokens: null },
  ],
  [
    arbiterStateSchema,
    {
      candidates: [
        {
          label: "Hero",
          role: "heading",
          position: "center",
          weight: "strong",
          motion: false,
          interactive: false,
          visualChange: { mean: 0.5, peak: 1, share: 0.75, changedArea: 0.5 },
          displacement: 0.5,
          overlay: false,
        },
      ],
      transition: "initial",
      observation: { beforeBlank: false, change: 0.5, peak: 0.75 },
    },
  ],
  [focusFrameSchema, focus],
  [shiftAttributionSchema, shift],
  [hijackSchema, hijack],
  [metricsSchema, metrics],
  [reportFrameSchema, reportFrame],
  [deviceReportSchema, report],
  [deviceSummarySchema, okSummary],
  [deviceSummarySchema, errorSummary],
  [deviceReportEntrySchema, okDeviceEntry],
  [deviceReportEntrySchema, errorDeviceEntry],
  [auditReportSchema, bundle],
  [phaseSchema, "INIT"],
  [actionSchema, "begin"],
  [
    traceEntrySchema,
    {
      phase: "CAPTURING",
      action: "begin",
      timestampMs: 0,
      frameId: null,
      frameTimestampMs: null,
      domTimestampMs: null,
      staleDom: false,
      buffered: 0,
    },
  ],
] as const;

test("All exported JSON schemas round-trip strictly", () => {
  for (const [schema, sample] of samples) {
    const parsed = schema.parse(sample);
    assert.deepEqual(schema.parse(JSON.parse(JSON.stringify(parsed))), sample);
  }
});

test("A Jev recording round-trips through its JSON contract", () => {
  const sample = {
    schemaVersion: arbiterSchemaVersion,
    modelId: "jev-test",
    origin: "live",
    state: { candidates: [], transition: "initial" },
    choice: { index: null, confidence: 1, probabilities: [1], tokens: null, attribution: "NORMAL" },
  };
  assert.deepEqual(cassetteSchema.parse(JSON.parse(JSON.stringify(cassetteSchema.parse(sample)))), sample);
});

test("Brands reject invalid values and schemas reject fabricated evidence", () => {
  for (const input of [NaN, Infinity, -Infinity])
    assert.equal(pixelCoordSchema.safeParse(input).success, false);
  assert.equal(timestampMsSchema.safeParse(-1).success, false);
  assert.equal(faviconSchema.safeParse("https://example.com/favicon.ico").success, false);
  assert.equal(normalizedRatioSchema.safeParse(1.1).success, false);
  assert.equal(frameSchema.safeParse({ ...frame, dom: null }).success, false);
  assert.equal(
    frameSchema.safeParse({ ...frame, dom: { ...dom, timestampMs: 999, skewMs: 0 } }).success,
    false,
  );
  assert.equal(auditReportSchema.safeParse({ ...bundle, schemaVersion: "pivoi-report/2" }).success, false);
  assert.equal(deviceReportSchema.safeParse({ ...report, findings: undefined }).success, false);
  assert.equal(deviceReportSchema.safeParse({ ...report, metrics: { ...metrics, pCLS: 0.2 } }).success, false);
  assert.equal(
    auditReportSchema.safeParse({
      ...bundle,
      summary: {},
      devices: {},
    }).success,
    false,
  );
  assert.equal(
    auditReportSchema.safeParse({
      ...bundle,
      summary: { ...bundle.summary, desktop: { ...okSummary, ttiMs: 100 } },
    }).success,
    false,
  );
  assert.equal(candidateFocusSchema.safeParse({ ...candidate, invented: true }).success, false);
  assert.equal(changeMapSchema.safeParse({ columns: 2, rows: 2, values: [0, 0.5] }).success, false);
  assert.equal(visualChangeSchema.safeParse({ ...visualChange, peak: 1.5 }).success, false);
});

test("isLoopbackHost recognizes local dev hosts and rejects public or malformed hosts", () => {
  for (const host of ["localhost", "LOCALHOST.", "app.localhost", "sub.app.localhost", "127.0.0.1", "127.255.0.1", "::1", "[::1]", "0.0.0.0"]) {
    assert.equal(isLoopbackHost(host), true, host);
  }
  for (const host of ["example.com", "localhost.example.com", ".localhost", "..localhost", "127.0.0.256", "192.168.1.1", ""]) {
    assert.equal(isLoopbackHost(host), false, host);
  }
});


test("Report contracts use one strict envelope for all device selections and failures", () => {
  const desktop = deviceReportSchema.parse(report);
  const mobile = deviceReportSchema.parse({ ...report, device: "mobile" });
  const cases = [
    { desktop: { status: "ok", report: desktop } },
    { mobile: { status: "ok", report: mobile } },
    { desktop: { status: "ok", report: desktop }, mobile: { status: "ok", report: mobile } },
    { desktop: { status: "error", error: auditErrorSchema.parse(error) } },
  ] as const;
  for (const devices of cases) {
    const audit = createAuditReport(devices);
    assert.deepEqual(auditReportSchema.parse(JSON.parse(JSON.stringify(audit))), audit);
    assert.deepEqual(Object.keys(audit.summary), Object.keys(devices));
  }
  assert.equal(auditReportSchema.safeParse({ ...bundle, schemaVersion: "pivoi-report/1" }).success, false);
  assert.equal(auditReportSchema.safeParse({ ...bundle, schemaVersion: "pivoi-report-bundle/1" }).success, false);
  assert.equal(auditReportSchema.safeParse(report).success, false);
  assert.throws(() => createAuditReport({ desktop: { status: "ok", report: mobile } }));
  const { device: _device, ...missingDevice } = report;
  assert.equal(deviceReportSchema.safeParse(missingDevice).success, false);
  for (const field of ["observation", "staticReferenceFrame", "dom", "qualityFlags"] as const) {
    const missing = { ...reportFrame };
    Reflect.deleteProperty(missing, field);
    assert.equal(reportFrameSchema.safeParse(missing).success, false, field);
  }
});
