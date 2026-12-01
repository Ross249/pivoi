import { statSync } from "node:fs";
import { dirname } from "node:path";
import { findTsconfigFile, hasStrictTsconfigInvariants, strictTsconfigOptions } from "./tsconfig.ts";

interface AstNode {
  type: string;
  typeAnnotation?: AstNode | null;
  parent?: AstNode | null;
  name?: string;
  value?: unknown;
  computed?: boolean;
  shorthand?: boolean;
  object?: AstNode;
  property?: AstNode;
  key?: AstNode;
  callee?: AstNode;
  arguments?: AstNode[];
  source?: AstNode | null;
  id?: AstNode;
  init?: AstNode | null;
  properties?: AstNode[];
  body?: AstNode | AstNode[];
  argument?: AstNode | null;
  elements?: (AstNode | null)[];
  expression?: AstNode;
  left?: AstNode & { typeAnnotation?: AstNode | null };
  right?: AstNode;
  range?: [number, number];
}

interface CommentNode {
  type: string;
  value: string;
  range: [number, number];
  loc: { start: { line: number }; end: { line: number } };
}

interface TokenNode {
  value: string;
  loc: { start: { line: number }; end: { line: number } };
}

interface RuleContext {
  filename: string;
  sourceCode: {
    getAllComments(): CommentNode[];
    getTokenAfter(nodeOrComment: CommentNode): TokenNode | null;
  };
  report(descriptor: { node: AstNode | CommentNode; messageId: string }): void;
}

type RuleVisitor = Record<string, (node: AstNode) => void>;

const configResults = new Map<string, boolean>();
const timerNames = new Set(["setTimeout", "setInterval", "waitForTimeout"]);
const retiredContractLabels = new Set([
  "pivoi-report/1", "pivoi-report/2", "pivoi-report-bundle/1", "pivoi-capture/1", "pivoi-review/4", "pivoi-ground-truth/2",
  "--offline-jev", "offline-jev", "--max-wait-for-load", "max-wait-for-load", "PIVOI_UMSI_ONNX", "umsi",
]);
const retiredContractNames = new Set([
  "auditReportBundleSchema", "auditReportFileSchema", "AuditReportBundle", "AuditReportFile", "bundleSchemaVersion",
  "parseJevMode", "ruleChoice", "simplifyStroke", "maxWaitForLoadMs", "PIVOI_UMSI_ONNX",
]);
const networkPackages = /^(?:node:)?(?:http|https|http2|undici)(?:\/|$)/u;
const nondeterministicProperties = new Map([
  ["Date", "now"],
  ["performance", "now"],
  ["Math", "random"],
  ["process", "env"],
]);

function propertyName(node: AstNode | null | undefined): string | null {
  if (node?.type !== "MemberExpression") return null;
  const prop = node.property;
  if (!prop) return null;
  const raw = node.computed ? prop.value : prop.name;
  return typeof raw === "string" ? raw : null;
}

function ownerName(node: AstNode | null | undefined): string | null {
  if (node?.type === "Identifier") return node.name ?? null;
  if (node?.type === "MemberExpression") return propertyName(node);
  return null;
}

function reference(node: AstNode): boolean {
  const parent = node.parent;
  if (!parent) return false;
  return !(parent.type === "MemberExpression" && parent.property === node && !parent.computed)
    && !(parent.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand)
    && !["ImportSpecifier", "ExportSpecifier", "LabeledStatement"].includes(parent.type);
}

function modules(visitor: (source: AstNode | null | undefined) => void): RuleVisitor {
  return {
    ImportDeclaration(node) { visitor(node.source); },
    ExportNamedDeclaration(node) { if (node.source) visitor(node.source); },
    ExportAllDeclaration(node) { visitor(node.source); },
    ImportExpression(node) { visitor(node.source); },
    CallExpression(node) {
      if (node.callee?.type === "Identifier" && node.callee.name === "require") visitor(node.arguments?.[0]);
    },
  };
}

function rule(message: string, create: (context: RuleContext, report: (node: AstNode | CommentNode) => void) => RuleVisitor) {
  return {
    meta: { type: "problem" as const, schema: [] as unknown[], messages: { violation: message } },
    create(context: RuleContext) {
      return create(context, node => context.report({ node, messageId: "violation" }));
    },
  };
}

function exportedSignature(node: AstNode): boolean {
  for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
    if (["ExportNamedDeclaration", "ExportDefaultDeclaration"].includes(ancestor.type)) return true;
    if (["BlockStatement", "Program"].includes(ancestor.type)) return false;
  }
  return false;
}

function emptyLiteral(node: AstNode | null | undefined): boolean {
  return node?.type === "Literal" && (node.value === null || node.value === false || node.value === "");
}

function noEvidence(statement: AstNode): boolean {
  if (statement.type === "EmptyStatement") return true;
  if (statement.type === "ReturnStatement") {
    return !statement.argument
      || (statement.argument.type === "ArrayExpression" && (statement.argument.elements?.length ?? 0) === 0)
      || (statement.argument.type === "Identifier" && statement.argument.name === "undefined")
      || emptyLiteral(statement.argument);
  }
  const expr = statement.expression;
  const method = propertyName(expr?.callee);
  return statement.type === "ExpressionStatement"
    && expr?.type === "CallExpression"
    && ownerName(expr.callee?.object) === "console"
    && method !== null
    && ["warn", "log", "error"].includes(method);
}

function destructuredGlobal(node: AstNode, names: Set<string>): boolean {
  if (node.id?.type !== "ObjectPattern") return false;
  const owner = ownerName(node.init);
  if (owner !== "globalThis" && owner !== "window") return false;
  return (node.id.properties ?? []).some(property => {
    const key = property.key?.name ?? property.key?.value;
    return typeof key === "string" && names.has(key);
  });
}

function bodyStatements(body: AstNode | AstNode[] | undefined): AstNode[] {
  if (!body) return [];
  if (Array.isArray(body)) return body;
  return Array.isArray(body.body) ? body.body : [];
}

export default {
  meta: { name: "gaze" },
  rules: {
    "single-contract-format": rule(
      "Use one current contract with a named string schemaVersion. Update all producers, consumers and fixtures; do not restore retired formats or aliases.",
      (_context, report) => {
        const versionProperty = (node: AstNode | null | undefined) =>
          node?.type === "Property" && (node.key?.name ?? node.key?.value) === "schemaVersion";
        return {
          Identifier(node) {
            if (node.name && retiredContractNames.has(node.name)) report(node);
          },
          Literal(node) {
            if (typeof node.value === "string" && retiredContractLabels.has(node.value)) report(node);
            const parent = node.parent;
            if (typeof node.value === "number" && (versionProperty(parent) ||
              (parent?.type === "CallExpression" && propertyName(parent.callee) === "literal" && versionProperty(parent.parent))))
              report(node);
          },
          TSPropertySignature(node) {
            if ((node.key?.name ?? node.key?.value) === "schemaVersion" && ["TSNumberKeyword", "TSUnionType"].includes(node.typeAnnotation?.typeAnnotation?.type ?? ""))
              report(node);
          },
          CallExpression(node) {
            const method = propertyName(node.callee) ?? "";
            const auditDeclaration = node.parent?.type === "VariableDeclarator" && node.parent.id?.name === "auditReportSchema";
            const discriminatedVersion = method === "discriminatedUnion" && node.arguments?.[0]?.type === "Literal" && node.arguments[0].value === "schemaVersion";
            if (discriminatedVersion || ((versionProperty(node.parent) || auditDeclaration) && ["union", "or", "discriminatedUnion"].includes(method))) {
              report(node);
            }
          },
        };
      },
    ),
    "strict-tsconfig-invariants": rule(
      `Enable ${strictTsconfigOptions.join(", ")} in the effective TypeScript config.`,
      (context, report) => ({
        Program(node) {
          const file = findTsconfigFile(dirname(context.filename));
          if (!file) { report(node); return; }
          const cacheKey = `${file}:${statSync(file).mtimeMs}`;
          if (!configResults.has(cacheKey)) {
            configResults.set(cacheKey, hasStrictTsconfigInvariants(file));
          }
          if (!configResults.get(cacheKey)) report(node);
        },
      }),
    ),
    "no-imperative-timers-in-capture": rule(
      "Use waitForFrameAck or an injected Clock. Put the platform timeout in clock-primitive.ts.",
      (_context, report) => ({
        ...modules(node => {
          if (typeof node?.value === "string" && /^(?:node:)?timers(?:\/|$)/u.test(node.value)) report(node);
        }),
        Identifier(node) {
          if (typeof node.name === "string" && timerNames.has(node.name) && reference(node)) report(node);
        },
        MemberExpression(node) {
          const name = propertyName(node);
          if (name !== null && (timerNames.has(name) || (ownerName(node.object) === "Atomics" && ["wait", "waitAsync"].includes(name)))) {
            report(node);
          }
        },
        VariableDeclarator(node) {
          if (destructuredGlobal(node, timerNames)) report(node);
        },
      }),
    ),
    "no-nondeterministic-globals-in-math": rule(
      "Inject timestamps, random seeds, and configuration as parameters to keep core math deterministic.",
      (_context, report) => ({
        MemberExpression(node) {
          const owner = ownerName(node.object);
          if (owner !== null && nondeterministicProperties.has(owner) && nondeterministicProperties.get(owner) === propertyName(node)) {
            report(node);
          }
        },
        VariableDeclarator(node) {
          if (node.id?.type !== "ObjectPattern") return;
          const owner = ownerName(node.init);
          const name = owner !== null ? nondeterministicProperties.get(owner) : undefined;
          if (name && (node.id.properties ?? []).some(property => property.key?.name === name || property.key?.value === name)) {
            report(node);
          }
        },
        NewExpression(node) {
          if (ownerName(node.callee) === "Date" && (node.arguments?.length ?? 0) === 0) report(node);
        },
        CallExpression(node) {
          if (ownerName(node.callee) === "Date") report(node);
        },
      }),
    ),
    "no-comment-slop": rule(
      "Encode the constraint as a brand, a verified // @invariant: TEST-ID, or TSDoc on an exported API.",
      (context, report) => ({
        Program(node) {
          for (const comment of context.sourceCode.getAllComments()) {
            if (comment.type === "Line" && /^\s*@invariant:\s*[A-Z][A-Z0-9]+-\d+\b/u.test(comment.value)) continue;
            const next = context.sourceCode.getTokenAfter(comment);
            if (comment.type === "Block" && comment.value.startsWith("*") && next?.value === "export"
              && next.loc.start.line - comment.loc.end.line <= 1) continue;
            if ((node.range?.[0] ?? 0) >= comment.range[0] && (comment.type === "Shebang" || comment.type === "Hashbang")) continue;
            report(comment);
          }
        },
      }),
    ),
    "branded-domain-primitives": rule(
      "Use a domain numeric brand from @pivoi/contracts and validate it at the boundary.",
      (_context, report) => ({
        TSNumberKeyword(node) {
          for (let parent = node.parent; parent; parent = parent.parent) {
            if (["FunctionDeclaration", "ArrowFunctionExpression", "FunctionExpression", "TSMethodSignature", "TSFunctionType"].includes(parent.type)) {
              if (exportedSignature(parent)) report(node);
              return;
            }
            if (["BlockStatement", "Program"].includes(parent.type)) return;
          }
        },
        AssignmentPattern(node) {
          if (node.right?.type === "Literal" && typeof node.right.value === "number" && !node.left?.typeAnnotation
            && node.parent && ["FunctionDeclaration", "ArrowFunctionExpression", "FunctionExpression"].includes(node.parent.type)
            && exportedSignature(node.parent)) {
            report(node);
          }
        },
      }),
    ),
    "no-raw-network-outside-arbiter": rule(
      "Use the Jev ArbiterPort for external model requests so replay and offline fallback stay available.",
      (_context, report) => ({
        ...modules(node => {
          if (typeof node?.value === "string" && networkPackages.test(node.value)) report(node);
        }),
        Identifier(node) { if (node.name === "fetch" && reference(node)) report(node); },
        MemberExpression(node) { if (propertyName(node) === "fetch") report(node); },
        VariableDeclarator(node) { if (destructuredGlobal(node, new Set(["fetch"]))) report(node); },
      }),
    ),
    "no-silent-catch": rule(
      "Propagate a registered AuditError or record the degradation. Reporting only to the console loses evidence.",
      (_context, report) => ({
        CatchClause(node) {
          if (bodyStatements(node.body).every(noEvidence)) report(node);
        },
        CallExpression(node) {
          if (propertyName(node.callee) !== "catch") return;
          const handler = node.arguments?.[0];
          if (!handler) return;
          const handlerBody = Array.isArray(handler.body) ? undefined : handler.body;
          if (handlerBody?.type === "BlockStatement" && bodyStatements(handlerBody).every(noEvidence)) report(handler);
          if (handlerBody?.type === "ArrayExpression" && (handlerBody.elements?.length ?? 0) === 0) report(handler);
          if (handlerBody?.type === "Identifier" && handlerBody.name === "undefined") report(handler);
          if (emptyLiteral(handlerBody)) report(handler);
          if (handlerBody?.type === "CallExpression" && ownerName(handlerBody.callee?.object) === "console") report(handler);
        },
      }),
    ),
  },
};
