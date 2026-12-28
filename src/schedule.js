import path from "node:path";
import os from "node:os";
import { mkdir, writeFile, unlink } from "node:fs/promises";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { root, dataDir, prepareData } from "./config.js";
import { lisbonParts, localDay } from "./dates.js";
import { openStore } from "./storage.js";
import { log, runChecks } from "./monitor.js";

export const server = "cc-coupons.service";
export const daily = "cc-coupons-daily";
function dailyTime(time = process.env.DAILY_CHECK_TIME || "09:00") {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
    throw new Error("DAILY_CHECK_TIME must be HH:MM");
  return time;
}
export function due(now = new Date(), time) {
  const p = lisbonParts(now);
  return `${p.hour}:${p.minute}` >= dailyTime(time);
}
// systemd reads % as a specifier, and an argument with spaces needs quotes.
const value = (text) => String(text).replaceAll("%", "%%");
const argument = (text) => value(/[\s"'\\]/.test(text) ? JSON.stringify(text) : text);
const command = (...args) => [process.execPath, ...args].map(argument).join(" ");

/** The systemd user units: the dashboard server, and the daily check with its timer. */
export function units(time) {
  const checkTime = dailyTime(time);
  return {
    [server]: `[Unit]
Description=CC Coupons dashboard

[Service]
WorkingDirectory=${value(root)}
ExecStart=${command(path.join(root, "src/server.js"))}
Restart=on-failure
RestartSec=10
# A manual check finishes before the server stops.
TimeoutStopSec=10min
StandardOutput=append:${value(path.join(dataDir, "server.log"))}
StandardError=append:${value(path.join(dataDir, "server-error.log"))}

[Install]
WantedBy=default.target
`,
    [`${daily}.service`]: `[Unit]
Description=CC Coupons daily check

[Service]
Type=oneshot
WorkingDirectory=${value(root)}
ExecStart=${command(path.join(root, "src/schedule.js"), "tick")}
TimeoutStartSec=infinity
StandardOutput=append:${value(path.join(dataDir, "daily.log"))}
StandardError=append:${value(path.join(dataDir, "daily-error.log"))}
`,
    [`${daily}.timer`]: `[Unit]
Description=CC Coupons daily check at ${checkTime} Lisbon time

[Timer]
OnCalendar=*-*-* ${checkTime}:00 Europe/Lisbon
# Also after boot or login. The check skips a day it already attempted.
OnStartupSec=2min
Persistent=true

[Install]
WantedBy=timers.target
`,
  };
}
const quietComputer = () => Math.max(...os.loadavg().slice(0, 2)) <= os.cpus().length;

// On an overloaded computer the emulator and the text recognition fail. Waiting is better, but at most two hours after the daily time.
async function waitForQuietComputer(quiet) {
  const [hour, minute] = dailyTime().split(":").map(Number);
  let logged = false;
  while (!quiet()) {
    const now = lisbonParts();
    const late = Number(now.hour) * 60 + Number(now.minute) - (hour * 60 + minute);
    if (late < 0 || late >= 120) return;
    if (!logged) await log("check_waiting", undefined, "COMPUTER_BUSY");
    logged = true;
    await new Promise(resolve => setTimeout(resolve, 120_000));
  }
}
export async function runScheduledChecks(db, { quiet = quietComputer } = {}) {
  const scheduledDay = localDay();
  if (db.prepare("SELECT value FROM metadata WHERE key='scheduled_day'").get()?.value >= scheduledDay) return [];
  await waitForQuietComputer(quiet);
  for (let retries = 0; ; retries++) {
    try {
      return await runChecks(db, "all", { scheduledDay });
    } catch (error) {
      if (error.code !== "BUSY" || retries >= 15) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 60_000));
    if (localDay() !== scheduledDay) return [];
  }
}
const systemctl = (...args) => execFileSync("systemctl", ["--user", ...args], { stdio: "inherit" });
async function main(action) {
  prepareData();
  const directory = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "systemd", "user");
  if (action === "tick") {
    if (!due()) return;
    const db = openStore();
    try {
      const result = await runScheduledChecks(db);
      if (result.some((r) => !r.ok)) process.exitCode = 1;
    } finally {
      db.close();
    }
  } else if (action === "install") {
    if (process.platform !== "linux") throw new Error("systemd requires Linux");
    await mkdir(directory, { recursive: true });
    for (const [name, definition] of Object.entries(units()))
      await writeFile(path.join(directory, name), definition, { mode: 0o644 });
    systemctl("daemon-reload");
    systemctl("enable", server, `${daily}.timer`);
    systemctl("restart", server);
    systemctl("start", `${daily}.timer`);
    // Without lingering, user services stop at logout and start only at login.
    try { execFileSync("loginctl", ["enable-linger"], { stdio: "inherit" }); }
    catch { console.log(`Lingering could not be enabled. Run: sudo loginctl enable-linger ${os.userInfo().username}`); }
    console.log(`Installed ${server} and ${daily}.timer. Daily at ${dailyTime()} Lisbon time; catches up after boot or login.`);
  } else if (action === "uninstall") {
    spawnSync("systemctl", ["--user", "disable", "--now", server, `${daily}.timer`], { stdio: "ignore" });
    for (const name of Object.keys(units()))
      await unlink(path.join(directory, name)).catch((e) => {
        if (e.code !== "ENOENT") throw e;
      });
    systemctl("daemon-reload");
    console.log("Server and schedule removed. Local data retained.");
  } else if (action === "status") {
    spawnSync("systemctl", ["--user", "--no-pager", "status", server, `${daily}.timer`, `${daily}.service`], { stdio: "inherit" });
    spawnSync("systemctl", ["--user", "--no-pager", "list-timers", `${daily}.timer`], { stdio: "inherit" });
  } else if (action === "print")
    for (const [name, definition] of Object.entries(units())) console.log(`# ${path.join(directory, name)}\n${definition}`);
  else throw new Error("Use install, uninstall, status or print");
}
if (process.argv[1] === fileURLToPath(import.meta.url))
  main(process.argv[2]).catch((error) => {
    console.error(
      error.code === "BUSY" ? "Daily check could not start after 15 minutes because another operation held the lock."
        : "Scheduler failed. Check DAILY_CHECK_TIME and the systemd user setup.",
    );
    process.exitCode = 1;
  });
