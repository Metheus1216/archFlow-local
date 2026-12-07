import { readFile } from "node:fs/promises";
import { aggregateObservabilityReport } from "./observability-report.js";

const readArg = (name: string) => {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
};

const input = readArg("--input");
if (!input)
  throw new Error(
    "用法：--input <pino.jsonl> [--project <uuid>] [--model <name>] [--pricing <json>]",
  );
const lines = (await readFile(input, "utf8"))
  .split(/\r?\n/u)
  .filter(Boolean);
const events = lines.map((line) => JSON.parse(line) as unknown);
const pricingFile = readArg("--pricing");
const pricing = pricingFile
  ? (JSON.parse(await readFile(pricingFile, "utf8")) as unknown)
  : undefined;
process.stdout.write(
  `${JSON.stringify(
    aggregateObservabilityReport(events, {
      projectId: readArg("--project"),
      model: readArg("--model"),
      pricing,
    }),
    null,
    2,
  )}\n`,
);
