#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--version") {
  console.log("0.0.1");
} else if (args.length === 1 && args[0] === "check") {
  const [major, minor] = process.versions.node.split(".").map(Number);
  const supported = major > 20 || (major === 20 && minor >= 12);
  console.log(`Node ${process.versions.node}: ${supported ? "ready" : "requires Node 20.12.0 or newer"}`);
  process.exitCode = supported ? 0 : 1;
} else {
  console.log("pivoi 0.0.1 · Node compatibility check\nUsage: pivoi check | pivoi --version");
  if (args.length && args[0] !== "--help") process.exitCode = 1;
}
