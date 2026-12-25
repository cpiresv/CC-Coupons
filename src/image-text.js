import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { root } from "./config.js";

const execute = promisify(execFile);

/**
 * Runs one of the Swift readers on a picture and returns its answer.
 * `cpu` avoids the Neural Engine, which can stall for minutes while the processor still reads the same picture in a second.
 */
export async function readImage(script, args, { cpu = false } = {}) {
  const startedAt = Date.now();
  try {
    const { stdout } = await execute("/usr/bin/swift", [path.join(root, "src", script), ...args.map(String), ...(cpu ? ["cpu"] : [])], { timeout: 45000, maxBuffer: 4096 });
    return JSON.parse(stdout);
  } catch (error) {
    error.reason = `${error.killed ? "stopped" : "unclear"} after ${Math.round((Date.now() - startedAt) / 1000)} s`;
    throw error;
  }
}
