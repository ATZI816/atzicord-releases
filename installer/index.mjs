/*
 * Atzicord installer GUI backend — made by atzi
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Serves the installer UI on a local port and drives the pipeline:
 * deps check -> build (owner/user mode aware) -> native inject -> done.
 * Binds 127.0.0.1 only; a per-session token guards POST endpoints.
 *
 * Start:  node installer/index.mjs        (or double-click START-INSTALLER.bat)
 */

import { execFile, spawn } from "child_process";
import { randomUUID } from "crypto";
import { existsSync, readFileSync, readdirSync } from "fs";
import { createServer } from "http";
import { join, dirname } from "path";
import { promisify } from "util";
import { fileURLToPath } from "url";

import { detectOtherMod, detectPhoenixLayout, findDiscordAllInstalls, findDiscordInstalls, getStatus, installInto, isInjected, uninstallFrom } from "./inject.mjs";

const execFileAsync = promisify(execFile);

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const UI_PATH = join(HERE, "ui.html");
const DIST_DIR = join(ROOT, "dist", "desktop");

const TOKEN = randomUUID();
const PORT_START = 4570;
/** Owner mode = any owner-only (.atzidev) plugin folder is present */
const MODE_OWNER = (() => {
    try {
        return readdirSync(join(ROOT, "src", "atzicordplugins"), { withFileTypes: true })
            .some(d => d.isDirectory() && d.name.endsWith(".atzidev"));
    } catch {
        return false;
    }
})();
const VERSION = (() => {
    try { return JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version ?? "1.0.0"; }
    catch { return "1.0.0"; }
})();

// ---------- pipeline state ----------
const state = {
    running: false,
    step: "welcome",            // welcome | working | done | error
    phase: "",                  // human label of current phase
    substeps: [],               // { label, status: pending|active|done|fail }
    logs: [],
    installed: [],
    uninstalled: [],
    error: null,
    startedAt: null,
    finishedAt: null
};

function log(level, message) {
    state.logs.push({ t: Date.now(), level, message: String(message).replace(/\x1b\[[0-9;]*m/g, "") });
    if (state.logs.length > 800) state.logs.splice(0, state.logs.length - 800);
}

function setSubstep(index, status) {
    if (state.substeps[index]) state.substeps[index].status = status;
}

function fail(message) {
    state.step = "error";
    state.error = String(message?.message ?? message);
    state.running = false;
    state.finishedAt = Date.now();
    log("error", state.error);
    for (let i = 0; i < state.substeps.length; i++) {
        if (state.substeps[i].status === "pending" || state.substeps[i].status === "active") setSubstep(i, "fail");
    }
}

const DISCORD_IMAGES = ["Discord.exe", "DiscordPTB.exe", "DiscordCanary.exe", "DiscordDevelopment.exe"];

async function runningDiscordImages() {
    if (process.platform !== "win32") return [];
    try {
        const { stdout } = await execFileAsync("tasklist", ["/FO", "CSV", "/NH"]);
        return DISCORD_IMAGES.filter(img => stdout.toLowerCase().includes(`"${img.toLowerCase()}"`));
    } catch {
        return [];
    }
}

/** Injecting while Discord runs fails or gets overwritten — close it first (gracefully, then force). */
async function ensureDiscordClosed(dryRun) {
    const running = await runningDiscordImages();
    if (!running.length) return;

    if (dryRun) {
        log("warn", `dry run: Discord is running (${running.join(", ")}) — a real run would close it first`);
        return;
    }

    log("warn", `Discord is running (${running.join(", ")}) — closing it before injecting`);
    for (const img of running) {
        await execFileAsync("taskkill", ["/IM", img]).catch(() => { });
    }

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
        if (!(await runningDiscordImages()).length) {
            log("ok", "Discord closed");
            return;
        }
        await new Promise(r => setTimeout(r, 500));
    }

    log("warn", "Discord did not close gracefully — force closing");
    for (const img of running) {
        await execFileAsync("taskkill", ["/IM", img, "/F"]).catch(() => { });
    }
    if ((await runningDiscordImages()).length) {
        throw new Error("Discord is still running. Fully close Discord (including the system tray) and try again.");
    }
}

/** Run a command, stream lines to the log; resolves non-zero exits to a rejected promise */
function run(title, command, args, extraEnv = {}) {
    return new Promise((resolve, reject) => {
        log("info", `$ ${command} ${args.join(" ")}`);
        const child = spawn(command, args, {
            cwd: ROOT,
            shell: process.platform === "win32",
            env: { ...process.env, ...extraEnv },
            stdio: ["ignore", "pipe", "pipe"]
        });
        let done = false;
        const finish = (ok, payload) => {
            if (done) return;
            done = true;
            ok ? resolve(payload) : reject(new Error(`${title} failed`));
        };
        const feed = buf => {
            for (const line of buf.toString().split(/\r?\n/)) {
                if (line.trim()) log(process.platform, line);
            }
        };
        child.stdout.on("data", feed);
        child.stderr.on("data", feed);
        child.on("error", err => finish(false, err));
        child.on("exit", code => finish(code === 0));
    });
}

async function pipeline({ uninstall = false, rebuild = false, dryRun = false } = {}) {
    if (state.running) return;
    state.running = true;
    state.dryRun = dryRun;
    state.step = "working";
    state.error = null;
    state.installed = [];
    state.uninstalled = [];
    state.logs = [];
    state.startedAt = Date.now();
    state.finishedAt = null;
    state.substeps = uninstall
        ? [
            { label: "Locating Discord", status: "pending" },
            { label: "Removing Atzicord", status: "pending" }
        ]
        : [
            { label: "Locating Discord", status: "pending" },
            { label: "Preparing files", status: "pending" },
            { label: "Injecting", status: "pending" },
            { label: "Verifying", status: "pending" },
            { label: "Finishing up", status: "pending" }
        ];

    try {
        if (dryRun) log("warn", "DRY RUN — no changes will be written");

        // phase 1: locate
        state.phase = "Locating Discord installations…";
        setSubstep(0, "active");
        // uninstall sweeps EVERY version folder Discord left behind, so Atzicord can't linger in an
        // old app-x.y.z after "uninstall" (Discord sometimes keeps old versions around for days)
        const installs = uninstall ? findDiscordAllInstalls() : findDiscordInstalls();
        if (installs.length === 0) {
            const phoenix = detectPhoenixLayout();
            throw new Error(phoenix.length
                ? `Discord's new "${phoenix[0].version}" layout (phoenix) was detected — it has no patchable app.asar, so Atzicord can't be ${uninstall ? "removed from" : "installed into"} it yet.`
                : "No Discord installations found. Install the Discord desktop app first (or set ATZI_DISCORD_RESOURCES).");
        }
        for (const i of installs) log("ok", `found Discord ${i.channel} — ${i.resourcesDir}`);
        setSubstep(0, "done");

        if (uninstall) {
            state.phase = "Removing Atzicord…";
            setSubstep(1, "active");
            await ensureDiscordClosed(dryRun);
            const touchedChannels = new Set();
            for (const install of installs) {
                const steps = uninstallFrom(install, { dry: dryRun });
                for (const s of steps) log("ok", `${install.channel}: ${s}`);
                touchedChannels.add(install.channel);
            }
            for (const channel of touchedChannels) state.uninstalled.push({ channel });
            setSubstep(1, "done");
        } else {
            // phase 2: artifacts
            state.phase = "Preparing Atzicord files…";
            setSubstep(1, "active");
            if (!existsSync(join(DIST_DIR, "patcher.js")) || rebuild) {
                if (!existsSync(join(ROOT, "node_modules")) && !dryRun) {
                    log("info", "installing dependencies first (one-time)");
                    await run("install", "corepack", ["pnpm", "install", "--frozen-lockfile"]);
                }
                if (dryRun) {
                    log("warn", `dry run: skipped ${rebuild ? "rebuild" : "build"} (dist ${existsSync(join(DIST_DIR, "patcher.js")) ? "already present" : "missing — a real run would build now"})`);
                } else {
                    await run("build", "corepack", ["pnpm", MODE_OWNER ? "build:owner" : "build"], MODE_OWNER ? { ATZI_MODE: "owner" } : {});
                }
            } else {
                log("ok", `using existing ${MODE_OWNER ? "owner" : "user"} build in dist/desktop`);
            }
            if (!dryRun && !existsSync(join(DIST_DIR, "patcher.js"))) {
                throw new Error("Build finished but dist/desktop/patcher.js is still missing.");
            }
            setSubstep(1, "done");

            // phase 3: inject
            state.phase = "Injecting into Discord…";
            setSubstep(2, "active");
            await ensureDiscordClosed(dryRun);
            for (const install of installs) {
                const { steps, files } = installInto(install, DIST_DIR, { dry: dryRun });
                for (const s of steps) log("ok", `${install.channel}: ${s}`);
                state.installed.push({ channel: install.channel, files });
            }
            setSubstep(2, "done");

            // phase 4: verify the injection is actually loadable
            state.phase = "Verifying injection…";
            setSubstep(3, "active");
            for (const install of installs) {
                const status = getStatus(install);
                if (!dryRun && !isInjected(install)) {
                    throw new Error(`Verification failed for Discord ${install.channel}: injection state is "${status}", expected "patched". Try uninstall, then install again.`);
                }
                log("ok", `${install.channel}: injection state "${status}"${dryRun ? " (dry run)" : " — Discord will boot Atzicord on next launch"}`);
            }
            setSubstep(3, "done");

            state.phase = "Finishing up…";
            setSubstep(4, "active");
            log("info", "fully applied — restart Discord to see Atzicord");
            setSubstep(4, "done");
        }

        state.step = "done";
        state.finishedAt = Date.now();
        log("ok", `finished in ${((state.finishedAt - state.startedAt) / 1000).toFixed(1)}s`);
    } catch (err) {
        fail(err);
    } finally {
        state.running = false;
        state.phase = "";
    }
}

// ---------- http ----------
const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    res.setHeader("Cache-Control", "no-store");

    if (url.pathname === "/" && req.method === "GET") {
        const html = readFileSync(UI_PATH, "utf8")
            .replaceAll("{{TOKEN}}", TOKEN)
            .replaceAll("{{VERSION}}", VERSION)
            .replaceAll("{{MODE}}", MODE_OWNER ? "OWNER MODE" : "USERMODE")
            .replaceAll("{{MODE_TAG}}", MODE_OWNER ? "owner" : "user")
            .replaceAll("{{MODE_BLURB}}", MODE_OWNER
                ? "Owner build — includes the Atzi Dev Panel for managing and publishing custom badges."
                : "Public build — receives badges made by atzi automatically. No dev tools.")
            .replace("{{ICON}}", `data:image/png;base64,${readFileSync(join(ROOT, "browser", "Atzicord.png")).toString("base64")}`);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
    }

    if (url.pathname === "/api/status" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ...state, mode: MODE_OWNER ? "owner" : "user", version: VERSION }));
        return;
    }

    // environment info for the welcome page: which Discord installs exist,
    // whether they are already patched, and whether Discord is running
    if (url.pathname === "/api/installs" && req.method === "GET") {
        let installs = [];
        try {
            installs = findDiscordInstalls().map(i => ({
                channel: i.channel,
                appDir: i.appDir,
                status: getStatus(i),
                injected: isInjected(i),
                otherMod: detectOtherMod(i)
            }));
        } catch { }
        // Atzicord traces in OTHER version folders (old app-x.y.z dirs Discord keeps around) —
        // the Uninstall button must show even when the version Discord currently runs looks vanilla
        let leftoverFolders = [];
        try {
            leftoverFolders = findDiscordAllInstalls()
                .filter(i => {
                    const s = getStatus(i);
                    return (s !== "vanilla" && s !== "othermod" && s !== "broken") || isInjected(i);
                })
                .map(i => i.appDir);
        } catch { }
        const running = await runningDiscordImages();
        const phoenix = detectPhoenixLayout();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
            ok: true,
            installs,
            discordRunning: running,
            distReady: existsSync(join(DIST_DIR, "patcher.js")),
            anyAtzi: leftoverFolders.length > 0 || installs.some(i => i.injected || i.status === "legacy" || i.status === "partial"),
            leftoverFolders,
            phoenix
        }));
        return;
    }

    if (url.pathname === "/api/launch" && req.method === "POST") {
        if (req.headers["x-atzi-token"] !== TOKEN) {
            res.writeHead(403).end("forbidden");
            return;
        }
        const install = findDiscordInstalls()[0];
        if (!install) {
            res.writeHead(404).end("no Discord install");
            return;
        }
        // Discord.exe lives next to the resources folder (appDir); launching it
        // directly boots the current install
        const exe = join(install.appDir, "Discord.exe");
        if (!existsSync(exe)) {
            res.writeHead(404).end("Discord.exe not found");
            return;
        }
        try {
            spawn(exe, [], { detached: true, shell: false, stdio: "ignore" }).unref();
            res.writeHead(200).end("launched");
        } catch (err) {
            res.writeHead(500).end(String(err));
        }
        return;
    }

    if (url.pathname === "/api/start" && req.method === "POST") {
        if (req.headers["x-atzi-token"] !== TOKEN) {
            res.writeHead(403).end("forbidden");
            return;
        }
        let body = "";
        req.on("data", c => { body += c; });
        req.on("end", () => {
            let payload = {};
            try { payload = JSON.parse(body || "{}"); } catch { }
            res.writeHead(202).end("started");
            pipeline({
                uninstall: !!payload.uninstall,
                rebuild: !!payload.rebuild,
                dryRun: !!payload.dryRun
            });
        });
        return;
    }

    if (url.pathname === "/api/close" && req.method === "POST") {
        if (req.headers["x-atzi-token"] !== TOKEN) {
            res.writeHead(403).end("forbidden");
            return;
        }
        res.writeHead(200).end("bye");
        setTimeout(() => {
            server.close();
            process.exit(0);
        }, 250);
        return;
    }

    if (url.pathname === "/api/open-folder" && req.method === "POST") {
        if (req.headers["x-atzi-token"] !== TOKEN) {
            res.writeHead(403).end("forbidden");
            return;
        }
        const installs = findDiscordInstalls();
        if (installs.length) spawn("explorer", [installs[0].resourcesDir], { shell: true, detached: true });
        res.writeHead(200).end("ok");
        return;
    }

    res.writeHead(404).end("not found");
});

let port = PORT_START;
const tryListen = () => new Promise(resolve => {
    const srv = server.listen(port, "127.0.0.1");
    srv.once("listening", () => resolve(true));
    srv.once("error", () => { port++; port < PORT_START + 12 ? resolve(tryListen()) : resolve(false); });
});

const opened = await tryListen();
if (!opened) {
    console.error("[Atzicord installer] could not find a free local port");
    process.exit(1);
}

const urlStr = `http://127.0.0.1:${port}`;
console.log(`[Atzicord installer] ${MODE_OWNER ? "OWNER MODE" : "USERMODE"} v${VERSION} — made by atzi`);
console.log(`[Atzicord installer] open ${urlStr} in your browser`);
if (process.env.ATZI_NO_BROWSER !== "1") {
    const opener = process.platform === "win32" ? spawn("cmd", ["/c", "start", "", urlStr], { detached: true, shell: true })
        : spawn("xdg-open", [urlStr], { detached: true, shell: true }).on?.("error", () => { });
}