import { spawn } from "node:child_process";
import { coreTestFiles } from "./test-suites.ts";

const child = spawn(process.execPath, ["test", ...process.argv.slice(2), ...coreTestFiles], {
  stdio: "inherit",
});
child.once("error", (error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
child.once("exit", (code, signal) => {
  if (signal) process.exitCode = 1;
  else process.exitCode = code ?? 1;
});
