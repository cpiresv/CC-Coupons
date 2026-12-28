import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { root } from "./config.js";

const execute = promisify(execFile);
const python = path.join(root, ".venv", "bin", "python");

/** Runs one of the picture readers in `src/read-image.py` and returns its answer. */
export async function readImage(command, args, timeout = 60000) {
  const startedAt = Date.now();
  try {
    const { stdout } = await execute(python, ["-I", path.join(root, "src", "read-image.py"), command, ...args.map(String)], { timeout, maxBuffer: 4096 });
    return JSON.parse(stdout);
  } catch (error) {
    error.reason = `${error.killed ? "stopped" : "unclear"} after ${Math.round((Date.now() - startedAt) / 1000)} s`;
    throw error;
  }
}
