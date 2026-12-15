/*
 * Atzicord native injector — made by atzi
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Self-contained Discord injection. No external installer downloads:
 * this module locates local Discord installs and applies the same
 * injection scheme the client's own runtime patcher uses
 * (src/main/applyHostPatch.ts):
 *
 *   resources/app.asar           <- vanilla Discord asar (before install)
 *   resources/_app.asar          <- vanilla asar, renamed (patcher loads this)
 *   resources/app.asar/          <- stub folder Electron loads in its place
 *       package.json               {"name":"discord","main":"index.js"}
 *       index.js                   -> require("../app/patcher.js")
 *   resources/app/               <- Atzicord payload
 *       patcher.js / preload.js / renderer.js / *.css
 *
 * Why the rename matters: Electron resolves `resources/app.asar` BEFORE
 * `resources/app`. Leaving the vanilla asar in place (the old behaviour
 * of this injector) makes Discord boot 100% vanilla and silently ignore
 * the payload — Atzicord simply never loads. The asar must be renamed
 * to `_app.asar` and replaced by the stub folder.
 *
 * Uninstall = remove the stub folder + payload and rename `_app.asar`
 * back to `app.asar`. Stock Discord is restored byte-for-byte.
 *
 * Installs made by the old (broken) injector — vanilla `app.asar` left
 * in place with a copied `_app.asar` next to it — are detected and
 * migrated automatically.
 *
 * CLI:
 *   node installer/inject.mjs list
 *   node installer/inject.mjs status
 *   node installer/inject.mjs install [--dry] [--channel=stable]
 *   node installer/inject.mjs uninstall [--dry] [--channel=stable]
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { homedir } from "os";

/** @typedef {{ channel: string, appDir: string, resourcesDir: string, asar: string, exeHint: string }} DiscordInstall */

export function findDiscordInstalls() {
    const found = [];
    const seen = new Set();

    const push = (channel, resourcesDir, exeHint) => {
        if (seen.has(resourcesDir)) return;
        // an install counts if either the vanilla asar or our backup of it exists
        if (!existsSync(join(resourcesDir, "app.asar")) && !existsSync(join(resourcesDir, "_app.asar"))) return;
        seen.add(resourcesDir);
        found.push({ channel, appDir: join(resourcesDir, ".."), resourcesDir, asar: join(resourcesDir, "app.asar"), exeHint });
    };

    const newestAppDir = base => {
        if (!existsSync(base)) return null;
        // Discord leaves emptied old app-x.y.z folders behind after updating, so pick the
        // highest version that still has an asar instead of the most recently modified folder
        const version = name => name.slice(4).split(".").map(Number);
        const dirs = readdirSync(base, { withFileTypes: true })
            .filter(d => d.isDirectory() && /^app-\d+(\.\d+)*$/.test(d.name))
            .map(d => d.name)
            .filter(name => ["app.asar", "_app.asar"].some(f => existsSync(join(base, name, "resources", f))))
            .sort((a, b) => {
                const [va, vb] = [version(a), version(b)];
                for (let i = 0; i < Math.max(va.length, vb.length); i++) {
                    if ((vb[i] ?? 0) !== (va[i] ?? 0)) return (vb[i] ?? 0) - (va[i] ?? 0);
                }
                return 0;
            });
        return dirs[0] ?? null;
    };

    if (process.platform === "win32") {
        const local = join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"));
        const channels = [
            { dir: "Discord", channel: "stable" },
            { dir: "DiscordPTB", channel: "ptb" },
            { dir: "DiscordCanary", channel: "canary" },
            { dir: "DiscordDevelopment", channel: "development" }
        ];
        for (const { dir, channel } of channels) {
            const base = join(local, dir);
            const appDir = newestAppDir(base);
            if (!appDir) continue;
            push(channel, join(base, appDir, "resources"), `${dir}\\Update.exe`);
        }
    } else if (process.platform === "darwin") {
        for (const [dir, channel] of [
            ["/Applications/Discord.app", "stable"],
            ["/Applications/Discord PTB.app", "ptb"],
            ["/Applications/Discord Canary.app", "canary"]
        ]) {
            push(channel, join(dir, "Contents", "Resources"), dir);
        }
    } else {
        const linuxPaths = [
            ["/usr/share/discord", "stable"],
            ["/usr/lib/discord", "stable"],
            [join(homedir(), ".local/share/discord"), "stable"],
            ["/opt/Discord/resources", "stable"]
        ];
        for (const [dir, channel] of linuxPaths) {
            push(channel, dir.endsWith("resources") ? dir : join(dir, "resources"), dir);
        }
    }

    if (process.env.ATZI_DISCORD_RESOURCES && existsSync(process.env.ATZI_DISCORD_RESOURCES)) {
        push("env", process.env.ATZI_DISCORD_RESOURCES, "ATZI_DISCORD_RESOURCES");
    }

    return found;
}

/*
 * Discord's new packaged layout: "phoenix-VERSION" folders with a single ~500 MB Discord.exe and NO
 * app.asar to patch. Nothing can be injected there (yet), so installers surface it honestly instead of
 * pretending Discord is missing.
 */
export function detectPhoenixLayout() {
    const found = [];
    if (process.platform !== "win32") return found;
    const local = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
    const channels = [
        { dir: "Discord", channel: "stable" },
        { dir: "DiscordPTB", channel: "ptb" },
        { dir: "DiscordCanary", channel: "canary" },
        { dir: "DiscordDevelopment", channel: "development" }
    ];
    for (const { dir, channel } of channels) {
        const base = join(local, dir);
        if (!existsSync(base)) continue;
        try {
            for (const name of readdirSync(base, { withFileTypes: true })) {
                if (name.isDirectory() && /^phoenix-/.test(name.name) && existsSync(join(base, name.name, "Discord.exe"))) {
                    found.push({ channel, dir: join(base, name.name), version: name.name.replace(/^phoenix-/, "") });
                }
            }
        } catch { /* unreadable */ }
    }
    return found;
}

/*
 * EVERY app-VERSION folder per channel (newest first), not just the one Discord currently runs.
 * Uninstall uses this so Atzicord remnants hiding in old version folders Discord left behind
 * (a huge source of "I uninstalled it but it's still there" / "it came back") get cleaned too.
 * Install stays on findDiscordInstalls() (newest only).
 */
export function findDiscordAllInstalls() {
    if (process.platform !== "win32") return findDiscordInstalls();

    const local = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
    const channels = [
        { dir: "Discord", channel: "stable" },
        { dir: "DiscordPTB", channel: "ptb" },
        { dir: "DiscordCanary", channel: "canary" },
        { dir: "DiscordDevelopment", channel: "development" }
    ];
    const found = [];
    const seen = new Set();

    const push = (channel, resourcesDir) => {
        if (seen.has(resourcesDir)) return;
        if (!existsSync(join(resourcesDir, "app.asar")) && !existsSync(join(resourcesDir, "_app.asar"))) return;
        seen.add(resourcesDir);
        found.push({ channel, appDir: join(resourcesDir, ".."), resourcesDir, asar: join(resourcesDir, "app.asar"), exeHint: `${channel}` });
    };

    for (const { dir, channel } of channels) {
        const base = join(local, dir);
        if (!existsSync(base)) continue;
        try {
            const dirs = readdirSync(base, { withFileTypes: true })
                .filter(d => d.isDirectory() && /^app-\d+(\.\d+)*$/.test(d.name))
                .map(d => d.name)
                .filter(name => ["app.asar", "_app.asar"].some(f => existsSync(join(base, name, "resources", f))))
                .sort((a, b) => {
                    const version = name => name.slice(4).split(".").map(Number);
                    const [va, vb] = [version(a), version(b)];
                    for (let i = 0; i < Math.max(va.length, vb.length); i++) {
                        if ((vb[i] ?? 0) !== (va[i] ?? 0)) return (vb[i] ?? 0) - (va[i] ?? 0);
                    }
                    return 0;
                });
            for (const name of dirs) push(channel, join(base, name, "resources"));
        } catch { /* unreadable */ }
    }

    if (process.env.ATZI_DISCORD_RESOURCES && existsSync(process.env.ATZI_DISCORD_RESOURCES)) {
        push("env", process.env.ATZI_DISCORD_RESOURCES);
    }

    return found;
}

const PAYLOAD_DIR = "app";       // resources/app/        — Atzicord payload
const BACKUP_ASAR = "_app.asar"; // resources/_app.asar   — vanilla asar, renamed
const STUB_PKG = JSON.stringify({ name: "discord", main: "index.js" });
/*
 * The stub must never be able to crash Discord: if Atzicord's payload is missing or broken (an old
 * update, a partial uninstall, antivirus quarantine), it falls back to booting vanilla Discord from
 * _app.asar — the client always starts, and the installer can repair things later. This is the
 * single biggest source of "it crashes and I have to reinstall" reports.
 */
const STUB_INDEX = `// Atzicord stub — made by atzi
try { require("../app/patcher.js"); }
catch (e) {
    // Atzicord's files are missing or broken — boot plain Discord instead of crashing.
    try {
        const fs = require("fs"), path = require("path");
        const vanilla = path.join(__dirname, "..", "${BACKUP_ASAR}");
        const pkg = JSON.parse(fs.readFileSync(path.join(vanilla, "package.json"), "utf8"));
        require.main.filename = path.join(vanilla, pkg.main);
        require("electron").app.setAppPath(vanilla);
        require(require.main.filename);
    } catch (e2) { console.error("[Atzicord] could not start Atzicord or Discord", e, e2); }
}
`;
const PAYLOAD_INDEX = "// Atzicord launcher — made by atzi\nrequire(\"./patcher.js\");\n";
// source maps are only useful for debugging and are ~40 MB of the payload
const SKIP_SUFFIXES = [".map"];

const kindOf = path => {
    try {
        const st = statSync(path);
        return st.isDirectory() ? "dir" : "file";
    } catch {
        return null;
    }
};

/*
 * resources/app can belong to ANOTHER mod (Vencord injects the same way) — only remove a payload
 * folder when its launcher actually says Atzicord.
 */
function isAtziPayloadDir(payloadDir) {
    try {
        const launcher = readFileSync(join(payloadDir, "index.js"), "utf8");
        return /atzicord/i.test(launcher);
    } catch {
        // no index.js — check patcher.js for the Atzicord banner instead
        try {
            const patcher = readFileSync(join(payloadDir, "patcher.js"), "utf8");
            return patcher.includes("[Atzicord]") || /atzicord/i.test(patcher.slice(0, 2000));
        } catch {
            return false;
        }
    }
}

/*
 * Other client mods (Vencord, Equicord, BetterDiscord, …) use the same trick: they rename Discord's
 * real app.asar to _app.asar and drop a tiny loader asar in its place. Treating that loader as
 * "Discord" made the old migration delete the REAL _app.asar and keep the loader, so Atzicord then
 * booted the other mod inside itself (two mods registering the same IPC handlers → crash).
 * A real Discord app.asar is several MB; a mod loader is a few KB that just require()s the mod.
 */
const LOADER_MAX_BYTES = 1024 * 1024;
const KNOWN_MODS = [
    ["vencord", "Vencord"], ["equicord", "Equicord"], ["betterdiscord", "BetterDiscord"],
    ["replugged", "Replugged"], ["moonlight", "Moonlight"], ["shelter", "Shelter"], ["kernel", "Kernel"]
];

/** If `path` is another mod's loader asar, returns the mod's name (or "another client mod"); else null. */
export function modLoaderName(path) {
    if (kindOf(path) !== "file") return null;
    let size;
    try { size = statSync(path).size; } catch { return null; }
    if (size > LOADER_MAX_BYTES) return null;
    let text = "";
    try { text = readFileSync(path, "latin1").toLowerCase(); } catch { return null; }
    if (text.includes("atzicord")) return null;
    for (const [needle, name] of KNOWN_MODS) if (text.includes(needle)) return name;
    return text.includes("require(") ? "another client mod" : null;
}

/** Name of another mod currently hooked into this install, if any. */
export function detectOtherMod(install) {
    return modLoaderName(install.asar) ?? modLoaderName(join(install.resourcesDir, BACKUP_ASAR));
}

/**
 * patched  — stub folder + backup asar + payload all present (Atzicord loads)
 * othermod — another mod's loader sits in app.asar; the real asar is _app.asar (install replaces it)
 * broken   — _app.asar is another mod's loader: Discord's real app files are gone (reinstall Discord)
 * legacy   — old injector state: vanilla asar still in place, payload ignored
 * vanilla  — untouched Discord
 * partial  — something is missing; install will repair it
 */
export function getStatus(install) {
    const asarKind = kindOf(install.asar);
    const backupPath = join(install.resourcesDir, BACKUP_ASAR);
    const backup = existsSync(backupPath);
    const payload = existsSync(join(install.resourcesDir, PAYLOAD_DIR, "patcher.js"));

    if (backup && modLoaderName(backupPath)) return "broken";
    if (asarKind === "file" && modLoaderName(install.asar)) return "othermod";
    if (asarKind === "dir" && backup && payload) return "patched";
    if (asarKind === "file" && backup) return "legacy";
    if (asarKind === "file") return "vanilla";
    return "partial";
}

export function isInjected(install) {
    return getStatus(install) === "patched";
}

/** Copy the build artifacts from dist/desktop into resources/app (payload). */
function writePayload(install, distDir, steps, dry) {
    const payloadDir = join(install.resourcesDir, PAYLOAD_DIR);
    const files = readdirSync(distDir)
        .filter(f => kindOf(join(distDir, f)) === "file" && !SKIP_SUFFIXES.some(s => f.endsWith(s)));

    if (!files.includes("patcher.js") || !files.includes("preload.js") || !files.includes("renderer.js")) {
        throw new Error(`dist folder at ${distDir} is missing required files — run the build first`);
    }

    if (!dry) {
        rmSync(payloadDir, { recursive: true, force: true });
        mkdirSync(payloadDir, { recursive: true });
        for (const file of files) copyFileSync(join(distDir, file), join(payloadDir, file));
        writeFileSync(join(payloadDir, "index.js"), PAYLOAD_INDEX);
    }
    steps.push(`wrote ${files.length + 1} payload files into resources/${PAYLOAD_DIR} (source maps skipped)`);
    return files.length + 1;
}

/** Create the resources/app.asar stub folder Electron loads instead of the vanilla asar. */
function writeStub(install, steps, dry) {
    if (!dry) {
        mkdirSync(install.asar, { recursive: true });
        writeFileSync(join(install.asar, "package.json"), STUB_PKG);
        writeFileSync(join(install.asar, "index.js"), STUB_INDEX);
    }
    steps.push("wrote app.asar stub (package.json + index.js -> ../app/patcher.js)");
}

export function installInto(install, distDir, { dry = false } = {}) {
    if (!existsSync(distDir)) throw new Error(`dist folder not found at ${distDir} — run the build first`);

    const steps = [];
    const backupPath = join(install.resourcesDir, BACKUP_ASAR);
    const status = getStatus(install);

    if (status === "broken") {
        // never "repair" this: _app.asar is a mod loader, so Discord's own files are already gone
        throw new Error(`Discord's original files are missing — ${modLoaderName(backupPath)} replaced them. Uninstall Discord, reinstall it from discord.com, then run this installer again.`);
    }

    if (status === "othermod") {
        // another mod's loader is in app.asar and the real Discord asar is _app.asar: drop only the loader
        const mod = modLoaderName(install.asar);
        if (!existsSync(backupPath)) {
            throw new Error(`${mod} is installed but Discord's original files (_app.asar) are missing. Reinstall Discord from discord.com, then run this installer again.`);
        }
        steps.push(`${mod} was installed here — removing its loader so it doesn't run alongside Atzicord (Discord's own files are kept)`);
        if (!dry) rmSync(install.asar, { force: true });
        writeStub(install, steps, dry);
    } else if (status === "patched") {
        steps.push("existing Atzicord injection detected — refreshing payload");
    } else if (status === "legacy") {
        // old injector copied app.asar -> _app.asar but left the vanilla
        // asar in place, so Electron never loaded the payload.
        steps.push("migrating old-style injection (vanilla app.asar was shadowing the payload)");
        if (!dry) {
            // keep whichever asar is current: if Discord updated since the
            // copy was made the live app.asar is newer — prefer it. (Both are real Discord asars here:
            // a mod loader on either side is caught above as "othermod"/"broken", never deleted over.)
            if (statSync(install.asar).size !== statSync(backupPath).size) {
                rmSync(backupPath, { force: true });
                renameSync(install.asar, backupPath);
                steps.push("Discord had updated since the old install — kept the newer app.asar as _app.asar");
            } else {
                rmSync(install.asar, { force: true });
            }
        }
        writeStub(install, steps, dry);
    } else if (status === "vanilla") {
        steps.push("renaming app.asar → _app.asar");
        if (!dry) renameSync(install.asar, backupPath);
        writeStub(install, steps, dry);
    } else { // partial — repair whatever is missing
        steps.push("repairing partial injection");
        if (!existsSync(backupPath)) {
            if (kindOf(install.asar) !== "file") throw new Error("no vanilla app.asar or _app.asar found — reinstall Discord first");
            if (!dry) renameSync(install.asar, backupPath);
            steps.push("renaming app.asar → _app.asar");
        }
        if (kindOf(install.asar) === "file" && !dry) rmSync(install.asar, { force: true });
        writeStub(install, steps, dry);
    }

    const files = writePayload(install, distDir, steps, dry);
    if (!dry && !isInjected(install)) throw new Error("install finished but verification failed — injection is not in a patched state");

    return { steps, files, status: dry ? status : getStatus(install) };
}

/**
 * Remove stub + payload and restore the vanilla app.asar. Idempotent.
 *
 * State-guarded: if ANOTHER mod is installed (its loader sits in app.asar and _app.asar is Discord's
 * REAL files), the old code treated _app.asar as "just a copy" and deleted it — destroying the
 * user's Discord install. Same for the "broken" state. Those are now left untouched; only the
 * Atzicord payload folder (always ours) is cleaned out of them.
 */
export function uninstallFrom(install, { dry = false } = {}) {
    const steps = [];
    const payloadDir = join(install.resourcesDir, PAYLOAD_DIR);
    const backupPath = join(install.resourcesDir, BACKUP_ASAR);
    const asarKind = kindOf(install.asar);
    const status = getStatus(install);

    if (status === "othermod" || status === "broken") {
        const which = status === "broken"
            ? `Discord's original files are missing (${modLoaderName(backupPath) || "another mod"} replaced them)`
            : `another client mod (${modLoaderName(install.asar) || "unknown"}) is installed`;
        steps.push(`${which} — Discord's files were left untouched`);
        if (existsSync(payloadDir) && isAtziPayloadDir(payloadDir)) {
            steps.push(`removing leftover Atzicord ${PAYLOAD_DIR} payload only`);
            if (!dry) rmSync(payloadDir, { recursive: true, force: true });
        }
        return steps;
    }

    if (status === "vanilla") {
        // a leftover payload still wins over Discord's app.asar when Electron boots, so remove it too
        if (existsSync(payloadDir) && isAtziPayloadDir(payloadDir)) {
            steps.push("Discord is vanilla but an Atzicord payload folder was still loading — removing it");
            if (!dry) rmSync(payloadDir, { recursive: true, force: true });
        } else if (existsSync(payloadDir)) {
            steps.push(`another mod's payload folder was left in place (not Atzicord's)`);
        } else {
            steps.push("Atzicord isn't installed here — nothing to do");
        }
        return steps;
    }

    if (asarKind === "dir") {
        steps.push("removing app.asar stub folder");
        if (!dry) rmSync(install.asar, { recursive: true, force: true });
    }

    if (existsSync(backupPath)) {
        if (asarKind === "file") {
            // legacy state: vanilla asar never moved, backup is just a copy
            steps.push("removing copied _app.asar (vanilla app.asar was never moved)");
            if (!dry) rmSync(backupPath, { force: true });
        } else {
            steps.push("restoring _app.asar → app.asar");
            if (!dry) renameSync(backupPath, install.asar);
        }
    } else {
        steps.push("no _app.asar backup found");
    }

    if (existsSync(payloadDir)) {
        steps.push(`removing resources/${PAYLOAD_DIR} payload`);
        if (!dry) rmSync(payloadDir, { recursive: true, force: true });
    } else {
        steps.push("no injected payload folder found");
    }

    return steps;
}

// ---------- CLI ----------
if (process.argv[1] && (process.argv[1].endsWith("inject.mjs") || process.argv[1].endsWith("inject.mjs\\"))) {
    const command = process.argv[2] ?? "list";
    const flags = process.argv.slice(3);
    const dry = flags.includes("--dry");
    const channelFlag = flags.find(f => f.startsWith("--channel="))?.split("=")[1];
    const repoRoot = process.cwd();
    const distDir = join(repoRoot, "dist", "desktop");

    // uninstall sweeps EVERY version folder; install targets the newest only
    const installs = (command === "uninstall" ? findDiscordAllInstalls() : findDiscordInstalls())
        .filter(i => !channelFlag || i.channel === channelFlag);

    if (installs.length === 0) {
        const phoenix = detectPhoenixLayout();
        console.log(JSON.stringify({
            ok: false,
            error: phoenix.length
                ? `No classic Discord installations found. Discord's new "${phoenix[0].version}" layout (phoenix) was detected — it can't be modded yet.`
                : "No Discord installations found."
        }));
        process.exit(1);
    }

    if (command === "list" || command === "status") {
        console.log(JSON.stringify({
            ok: true,
            installs: installs.map(i => ({ ...i, status: getStatus(i), injected: isInjected(i) }))
        }, null, 2));
        process.exit(0);
    }

    const results = [];
    for (const install of installs) {
        try {
            if (command === "install") {
                const { steps, files, status } = installInto(install, distDir, { dry });
                results.push({ channel: install.channel, ok: true, dry, steps, files, status });
                for (const s of steps) console.log(`[atzicord] ${install.channel}: ${s}`);
            } else if (command === "uninstall") {
                const steps = uninstallFrom(install, { dry });
                results.push({ channel: install.channel, ok: true, dry, steps, status: dry ? getStatus(install) : getStatus(install) });
                for (const s of steps) console.log(`[atzicord] ${install.channel}: ${s}`);
            } else {
                console.log("usage: inject.mjs list|status|install|uninstall [--dry] [--channel=stable]");
                process.exit(command === "help" ? 0 : 1);
            }
        } catch (err) {
            results.push({ channel: install.channel, ok: false, error: String(err) });
            console.error(`[atzicord] ${install.channel}: FAILED — ${err}`);
        }
    }

    console.log(JSON.stringify({ ok: results.every(r => r.ok), dry, results }));
    process.exit(results.every(r => r.ok) ? 0 : 1);
}
