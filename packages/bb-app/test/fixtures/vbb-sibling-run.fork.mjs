import { runNodeScript } from "../../src/bin/vbb-sibling-run.fork.ts";

const [entry, ...args] = process.argv.slice(2);
process.exitCode = await runNodeScript(entry, args);
