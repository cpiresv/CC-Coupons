import { loadEnvFile } from "node:process";
import { mkdirSync, chmodSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const root = fileURLToPath(new URL("../", import.meta.url));
try {
  loadEnvFile(path.join(root, ".env"));
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}
process.umask(0o077);
export const dataDir = path.resolve(root, process.env.DATA_DIR || "data");
export const accounts = [
  { id: "account-1", name: process.env.ACCOUNT_1_NAME || "Conta 1", source: "android" },
  { id: "account-2", name: process.env.ACCOUNT_2_NAME || "Conta 2", source: "android" },
  { id: "account-3", name: process.env.ACCOUNT_3_NAME || "Conta 3", source: "android" },
];
if (process.env.ACCOUNT_4_ENABLED === "true")
  accounts.push({ id: "account-4", name: process.env.ACCOUNT_4_NAME || "Conta 4", source: "android" });
export const timezone = "Europe/Lisbon";
export const portalUrl = "https://cartaocontinente.pt/IniciarSessao.aspx";
export const port = Number(process.env.PORT || 4310);
if (!Number.isInteger(port) || port < 1024 || port > 65535)
  throw new Error("Invalid PORT");
export const tailscaleHost = process.env.TAILSCALE_HOST || "";
if (tailscaleHost && !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(tailscaleHost))
  throw new Error("TAILSCALE_HOST must be this Mac's full .ts.net hostname");
export function selectAccounts(id = "all") {
  if (id === "all") return accounts;
  const account = accounts.find((a) => a.id === id);
  if (!account) throw new Error(`Use ${accounts.map((a) => a.id).join(", ")} or all`);
  return [account];
}
export function prepareData() {
  for (const dir of [
    dataDir,
    path.join(dataDir, "profiles"),
    path.join(dataDir, "debug"),
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
}
