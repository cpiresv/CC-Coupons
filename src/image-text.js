import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { root } from "./config.js";

const execute = promisify(execFile);
// On a busy Mac, macOS can rebuild its text recognition model first. That took almost three minutes on 25 December 2026.
// A stopped reader starts that work again, so the limit must be longer than the rebuild.
const timeout = 240000;

/** Runs one of the Swift readers on a picture and returns its answer. */
export async function readImage(script, args) {
  const startedAt = Date.now();
  try {
    const { stdout } = await execute("/usr/bin/swift", [path.join(root, "src", script), ...args.map(String)], { timeout, maxBuffer: 4096 });
    return JSON.parse(stdout);
  } catch (error) {
    error.reason = `${error.killed ? "stopped" : "unclear"} after ${Math.round((Date.now() - startedAt) / 1000)} s`;
    throw error;
  }
}
