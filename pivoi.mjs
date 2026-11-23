#!/usr/bin/env node
import { existsSync } from "node:fs";

const application = new URL("./dist/pivoi.mjs", import.meta.url);
if (existsSync(application)) {
  await import(application.href);
} else {
  process.stderr.write("Build the checkout with bun install and bun run build before invoking pivoi.mjs.\n");
  process.exitCode = 1;
}
