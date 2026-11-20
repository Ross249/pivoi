import { dirname } from "node:path";
import ts from "typescript";

const strictOptions = ["strict", "noUncheckedIndexedAccess", "exactOptionalPropertyTypes", "noImplicitReturns", "noFallthroughCasesInSwitch"];
const configResults = new Map();

const timerNames = new Set(["setTimeout", "setInterval", "waitForTimeout"]);
const networkPackages = /^(?:node:)?(?:http|https|http2|undici)(?:\/|$)/u;
const nondeterministicProperties = new Map([
  ["Date", "now"], ["performance", "now"], ["Math", "random"], ["process", "env"],
]);

function propertyName(node) {
  if (node?.type !== "MemberExpression") return null;
  return node.computed ? node.property.value : node.property.name;
}

function ownerName(node) {
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "MemberExpression") return propertyName(node);
  return null;
}

function reference(node) {
  const parent = node.parent;
  return !(parent.type === "MemberExpression" && parent.property === node && !parent.computed)
    && !(parent.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand)
    && !["ImportSpecifier", "ExportSpecifier", "LabeledStatement"].includes(parent.type);
}

function modules(visitor) {
  return {
    ImportDeclaration(node) { visitor(node.source); },
    ExportNamedDeclaration(node) { if (node.source) visitor(node.source); },
    ExportAllDeclaration(node) { visitor(node.source); },
    ImportExpression(node) { visitor(node.source); },
    CallExpression(node) {
      if (node.callee.type === "Identifier" && node.callee.name === "require") visitor(node.arguments[0]);
    },
  };
}

function rule(message, create) {
  return {
    meta: { type: "problem", schema: [], messages: { violation: message } },
    create(context) {
      return create(context, node => context.report({ node, messageId: "violation" }));
    },
  };
}

function exportedSignature(node) {
  for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
    if (["ExportNamedDeclaration", "ExportDefaultDeclaration"].includes(ancestor.type)) return true;
    if (["BlockStatement", "Program"].includes(ancestor.type)) return false;
  }
  return false;
}

function emptyLiteral(node) {
  return node?.type === "Literal" && (node.value === null || node.value === false || node.value === "");
}

function noEvidence(statement) {
  if (statement.type === "EmptyStatement") return true;
  if (statement.type === "ReturnStatement") {
    return !statement.argument || statement.argument.type === "ArrayExpression" && statement.argument.elements.length === 0
      || statement.argument.type === "Identifier" && statement.argument.name === "undefined"
      || emptyLiteral(statement.argument);
  }
  return statement.type === "ExpressionStatement" && statement.expression.type === "CallExpression"
    && ownerName(statement.expression.callee.object) === "console"
    && ["warn", "log", "error"].includes(propertyName(statement.expression.callee));
}

function destructuredGlobal(node, names) {
  if (node.id.type !== "ObjectPattern") return false;
  const owner = ownerName(node.init);
  if (owner !== "globalThis" && owner !== "window") return false;
  return node.id.properties.some(property => names.has(property.key?.name ?? property.key?.value));
}

export default {
  rules: {
    "strict-tsconfig-invariants": rule(
      "Enable strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes, noImplicitReturns and noFallthroughCasesInSwitch in the effective TypeScript config.",
      (context, report) => ({
        Program(node) {
          const file = ts.findConfigFile(dirname(context.filename), ts.sys.fileExists);
          if (!file) { report(node); return; }
          if (!configResults.has(file)) {
            const config = ts.getParsedCommandLineOfConfigFile(file, {}, {
              ...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic => { throw Error(String(diagnostic.messageText)); },
            });
            configResults.set(file, strictOptions.every(key => config?.options[key] === true));
          }
          if (!configResults.get(file)) report(node);
        },
      }),
    ),
    "no-imperative-timers-in-capture": rule(
      "Use waitForCdpQuietWindow, waitForFrameAck, or an injected Clock. Put the platform timeout in clock-primitive.ts.",
      (_context, report) => ({
        ...modules(node => { if (/^(?:node:)?timers(?:\/|$)/u.test(node?.value ?? "")) report(node); }),
        Identifier(node) {
          if (timerNames.has(node.name) && reference(node)) report(node);
        },
        MemberExpression(node) {
          const name = propertyName(node);
          if (timerNames.has(name) || ownerName(node.object) === "Atomics" && ["wait", "waitAsync"].includes(name)) report(node);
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
          if (nondeterministicProperties.get(ownerName(node.object)) === propertyName(node)
              && nondeterministicProperties.has(ownerName(node.object))) report(node);
        },
        VariableDeclarator(node) {
          if (node.id.type !== "ObjectPattern") return;
          const name = nondeterministicProperties.get(ownerName(node.init));
          if (name && node.id.properties.some(property => property.key?.name === name || property.key?.value === name)) report(node);
        },
        NewExpression(node) {
          if (ownerName(node.callee) === "Date" && node.arguments.length === 0) report(node);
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
            if (node.range[0] >= comment.range[0] && comment.type === "Shebang") continue;
            report(comment);
          }
        },
      }),
    ),
    "branded-domain-primitives": rule(
      "Use a domain numeric brand from @peek/contracts and validate it at the boundary.",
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
          if (node.right.type === "Literal" && typeof node.right.value === "number" && !node.left.typeAnnotation
            && ["FunctionDeclaration", "ArrowFunctionExpression", "FunctionExpression"].includes(node.parent.type)
            && exportedSignature(node.parent)) report(node);
        },
      }),
    ),
    "no-raw-network-outside-arbiter": rule(
      "Use the Jev ArbiterPort for external model requests so replay and offline fallback stay available.",
      (_context, report) => ({
        ...modules(node => { if (networkPackages.test(node?.value ?? "")) report(node); }),
        Identifier(node) { if (node.name === "fetch" && reference(node)) report(node); },
        MemberExpression(node) { if (propertyName(node) === "fetch") report(node); },
        VariableDeclarator(node) { if (destructuredGlobal(node, new Set(["fetch"]))) report(node); },
      }),
    ),
    "no-silent-catch": rule(
      "Propagate a registered AuditError or record the degradation. Reporting only to the console loses evidence.",
      (_context, report) => ({
        CatchClause(node) { if (node.body.body.every(noEvidence)) report(node); },
        CallExpression(node) {
          if (propertyName(node.callee) !== "catch") return;
          const handler = node.arguments[0];
          if (handler?.body?.type === "BlockStatement" && handler.body.body.every(noEvidence)) report(handler);
          if (handler?.body?.type === "ArrayExpression" && handler.body.elements.length === 0) report(handler);
          if (handler?.body?.type === "Identifier" && handler.body.name === "undefined") report(handler);
          if (emptyLiteral(handler?.body)) report(handler);
          if (handler?.body?.type === "CallExpression" && ownerName(handler.body.callee.object) === "console") report(handler);
        },
      }),
    ),
  },
};
