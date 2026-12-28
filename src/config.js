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
  throw new Error("TAILSCALE_HOST must be a full .ts.net hostname");
// Another Tailscale device can forward plain HTTP to this server. Only its exact address and port are accepted.
export const tailscaleHttpHost = process.env.TAILSCALE_HTTP_HOST || "";
if (tailscaleHttpHost && !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){2}:[1-9]\d{0,4}$/.test(tailscaleHttpHost))
  throw new Error("TAILSCALE_HTTP_HOST must be a Tailscale IPv4 address with its port");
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
