// The folder several computers share (src/lib/devices.js says what for). It is
// an ordinary directory; some cloud or sync service copies it about, and this
// neither knows nor cares which.
//
// Each computer writes only its own file, one per browser, and only reads the
// others', so two of them can never overwrite each other and there is nothing
// to lock. A computer is known by a random id kept in the companion's own
// folder; its name is only for show.

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { dataDir } from "./paths.mjs";
import { DEVICE_SCHEMA, DEVICE_STALE_MS, cleanDeviceName, readDevice, withoutNames } from "../src/lib/devices.js";

const ID = /^[0-9a-f]{12}$/;
/** Exact, so a sync service's "conflicted copy" or a half-downloaded neighbour is never taken for a device. */
const DEVICE_FILE = /^claudemeter-([0-9a-f]{12})-([0-9a-f]{12})\.json$/;

/** Changes go out at most this often: a cloud service uploads the file whole each time. */
export const WRITE_EVERY_MS = 60_000;
/** With nothing new to say the file is still renewed this often, so the others can see this computer is alive. */
const RENEW_MS = 30 * 60_000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** A browser refuses a native message over 1 MB; this leaves room for the rest of the reply. */
export const MAX_REPLY_BYTES = 600 * 1024;
/** A file the service hasn't fetched yet can keep a read waiting on the network. */
const READ_TIMEOUT_MS = 8_000;

/** The folder as typed, made usable: "~" expanded, and the quotes a copied path may come in taken off. */
export function folderPath(typed, home = homedir()) {
  const path = String(typed ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
  if (path === "~") return home;
  return /^~[\\/]/.test(path) ? join(home, path.slice(2)) : path;
}

/** Folders on this machine that a cloud service keeps in sync, for Options to suggest. */
export async function suggestFolders({ platform = process.platform, home = homedir(), env = process.env, exists = existsSync } = {}) {
  const found = [env.OneDrive, join(home, "OneDrive"), join(home, "Dropbox"), join(home, "Nextcloud"), join(home, "Sync"), join(home, "Google Drive", "My Drive")];
  if (platform === "darwin") {
    found.unshift(join(home, "Library", "Mobile Documents", "com~apple~CloudDocs"));
    const cloud = join(home, "Library", "CloudStorage");
    for (const name of await readdir(cloud).catch(() => [])) {
      if (name.startsWith(".")) continue;
      // Google Drive's own top folder can't be written to; the user's files start one down.
      found.push(name.startsWith("GoogleDrive") ? join(cloud, name, "My Drive") : join(cloud, name));
    }
  }
  if (platform === "win32") found.push(join(home, "iCloudDrive"), "G:\\My Drive");
  return [...new Set(found.filter((path) => path && exists(path)))];
}

function problemOf(err, folder) {
  const code = err?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return { code: "not-found", text: `There is no folder at ${folder}.` };
  if (code === "EACCES" || code === "EPERM") {
    return {
      code: "not-allowed",
      text:
        `This computer doesn't let the companion use ${folder}. On a Mac, allow the browser under ` +
        "System Settings > Privacy & Security > Files and Folders, or pick another folder.",
    };
  }
  return { code: "failed", text: `Couldn't use ${folder}: ${err?.message ?? err}` };
}

async function replace(path, content) {
  const draft = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(draft, content);
    await rename(draft, path);
  } catch (err) {
    await rm(draft, { force: true }).catch(() => {});
    throw err;
  }
}

function withTimeout(work, ms) {
  let timer;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("timed out")), ms)));
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** This computer's id, made up the first time it is asked for. */
export async function deviceId(directory = dataDir()) {
  const path = join(directory, "device-id");
  const read = async () => (await readFile(path, "utf8").catch(() => "")).trim();
  const known = await read();
  if (ID.test(known)) return known;
  await mkdir(directory, { recursive: true });
  if (known) await rm(path, { force: true }); // there, but not an id
  // "wx": if another browser's companion got there first, its id is the one.
  await writeFile(path, randomBytes(6).toString("hex"), { flag: "wx" }).catch(() => {});
  return read();
}

const noteName = (client) => `shared-${client}.path`;

/** Removes what this computer has put in shared folders, for when the companion is uninstalled. */
export async function removeShared(directory = dataDir()) {
  for (const name of await readdir(directory).catch(() => [])) {
    if (!/^shared-[0-9a-f]{12}\.path$/.test(name)) continue;
    const file = (await readFile(join(directory, name), "utf8").catch(() => "")).trim();
    if (file) await rm(file, { force: true }).catch(() => {});
    await rm(join(directory, name), { force: true });
  }
  await rm(join(directory, "device-id"), { force: true });
}

/**
 * This companion's end of the shared folder.
 * @returns {{ configure: Function, exchange: Function, tick: Function, flush: Function }}
 */
export function createSharedFolder({ directory = dataDir(), host = hostname(), platform = process.platform, clock = Date.now, suggest = suggestFolders } = {}) {
  let config = null; // { client, on, folder, name, names, account, chats }
  let activity = null;
  let written = null; // { path, content, at } — the last file known to be there
  let owed = false;
  let writeProblem = null;
  const seen = new Map(); // path -> { stamp, device }
  let listing = ""; // the others' files and their times, as last read

  const ownName = () => cleanDeviceName(config?.name) || cleanDeviceName(host) || "Unnamed computer";
  const active = () => Boolean(config?.on && config.folder);
  const ownPath = async () => join(config.folder, `claudemeter-${await deviceId(directory)}-${config.client}.json`);

  /** Takes away this browser's file wherever it was last put, unless that is `except`. */
  async function withdraw(except = null) {
    const note = join(directory, noteName(config.client));
    const path = (await readFile(note, "utf8").catch(() => "")).trim();
    if (!path || path === except) return;
    await rm(path, { force: true }).catch(() => {});
    await rm(note, { force: true });
    written = null;
  }

  /**
   * Takes the user's choices. Resolves to whether anything the extension shows depends on what changed.
   * @param {object} next - { client, on, folder, name, names, account, chats }; ignored without a proper client id
   */
  async function configure(next) {
    if (!ID.test(next?.client ?? "")) return false;
    const keyOf = (c) => c && JSON.stringify([c.client, c.on, c.folder, c.name, c.names, c.account]);
    const previous = keyOf(config);
    config = { ...next, on: next.on === true, folder: folderPath(next.folder) };
    owed = true;
    const changed = keyOf(config) !== previous;
    if (changed) {
      seen.clear();
      listing = "";
      writeProblem = null;
      if (!active()) await withdraw();
      if (written && previous) written = { ...written, at: 0 }; // a new name or choice goes out now, not in a minute
    }
    return changed;
  }

  function content() {
    const { name: _typed, names, account, chats } = config;
    return {
      app: "claudemeter",
      schema: DEVICE_SCHEMA,
      name: ownName(),
      platform,
      account: account ?? null,
      named: names !== false,
      activity: names === false && activity ? withoutNames(activity) : activity,
      chats: chats ?? null,
    };
  }

  async function write({ now = clock(), force = false } = {}) {
    if (!active() || !activity) return;
    const path = await ownPath();
    if (written?.path !== path) {
      // A companion started for one question picks up where the last one stopped.
      const before = await readFile(path, "utf8").then(JSON.parse).catch(() => null);
      const { writtenAt = 0, ...rest } = before ?? {};
      written = { path, content: before ? JSON.stringify(rest) : "", at: writtenAt };
    }
    const body = content();
    const next = JSON.stringify(body);
    const same = next === written.content;
    if (same && now - written.at < RENEW_MS) return void (owed = false);
    if (!force && Math.abs(now - written.at) < WRITE_EVERY_MS) return; // still owed; tick() or flush() sees to it
    await withdraw(path);
    // Noted first: if the write is cut short there is still a record of where to clean up.
    await mkdir(directory, { recursive: true });
    await replace(join(directory, noteName(config.client)), path);
    await replace(path, JSON.stringify({ ...body, writtenAt: now }));
    written = { path, content: next, at: now };
    owed = false;
  }

  /** The other files in the folder: [{ path, id, client, stamp, size }] */
  async function others() {
    const own = await ownPath();
    const files = [];
    for (const name of await readdir(config.folder)) {
      const [, id, client] = DEVICE_FILE.exec(name) ?? [];
      const path = join(config.folder, name);
      if (!id || path === own) continue;
      const info = await stat(path).catch(() => null);
      if (info?.isFile() && info.size <= MAX_FILE_BYTES) files.push({ path, id, client, stamp: `${info.mtimeMs}:${info.size}` });
    }
    return files;
  }
  const stampOf = (files) => JSON.stringify(files.map(({ path, stamp }) => [path, stamp]).sort());

  async function readOthers(now) {
    const files = await others();
    const me = await deviceId(directory);
    const peers = [];
    for (const { path, id, client, stamp } of files) {
      if (seen.get(path)?.stamp !== stamp) {
        try {
          const device = readDevice(JSON.parse(await withTimeout(readFile(path, "utf8"), READ_TIMEOUT_MS)));
          seen.set(path, { stamp, device });
        } catch {
          // Half-synced, or not fetched yet: go on with what it said before, and look again next time.
        }
      }
      const device = seen.get(path)?.device;
      if (!device) continue;
      if (device.writtenAt < now - DEVICE_STALE_MS) {
        // One of this computer's own, from a browser that no longer runs ClaudeMeter. Others' are theirs to remove.
        if (id === me) await rm(path, { force: true }).catch(() => {});
        continue;
      }
      peers.push({ id, client, here: id === me, ...device });
    }
    listing = stampOf(files);
    peers.sort((a, b) => b.writtenAt - a.writtenAt);

    // Two browsers on one computer read the same Claude Code logs: count them once. (This one has its own already.)
    const counted = new Set([me]);
    let room = MAX_REPLY_BYTES;
    const result = [];
    for (const peer of peers) {
      const one = counted.has(peer.id) ? { ...peer, activity: null } : peer;
      const size = Buffer.byteLength(JSON.stringify(one));
      if (size > room) continue; // a folder with a crowd in it: the most recently seen come first
      room -= size;
      if (one.activity) counted.add(peer.id);
      result.push(one);
    }
    return result;
  }

  /**
   * Puts this computer's latest in the folder and reads the others'.
   * @param {object} latest - the activity table (lib/claude-code.js)
   * @returns {Promise<object | null>} what the extension is told; null while this is switched off
   */
  async function exchange(latest) {
    activity = latest;
    owed = true;
    if (!config?.on) return null;
    const state = { name: ownName(), folder: config.folder, account: config.account ?? null, peers: [], problem: null, suggestions: [] };
    if (!config.folder) {
      state.suggestions = await suggest();
      state.problem = { code: "no-folder", text: "Pick the folder your computers share." };
      return state;
    }
    if (!isAbsolute(config.folder)) {
      state.problem = { code: "not-found", text: "Give the folder's full path, from the top of the disk." };
      return state;
    }
    config.folder = resolve(config.folder);
    try {
      if (!(await stat(config.folder)).isDirectory()) throw Object.assign(new Error("not a folder"), { code: "ENOTDIR" });
      state.peers = await readOthers(clock());
      await write();
      writeProblem = null;
    } catch (err) {
      writeProblem = problemOf(err, config.folder);
    }
    state.problem = writeProblem;
    if (state.problem) state.suggestions = await suggest();
    return state;
  }

  /** For a companion that stays running: sends what is owed, and says whether another computer has written since. */
  async function tick() {
    if (!active()) return false;
    try {
      if (owed) await write();
      return stampOf(await others()) !== listing;
    } catch {
      return writeProblem == null; // the folder has just gone: worth a fresh look, once
    }
  }

  /** Writes what is owed without waiting its turn: the companion is about to exit. */
  async function flush() {
    if (owed) await write({ force: true }).catch(() => {});
  }

  return { configure, exchange, tick, flush };
}
