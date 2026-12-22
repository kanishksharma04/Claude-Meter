// Several computers sharing a folder: what each writes, what it makes of the
// others' files (src/lib/devices.js, companion/shared-folder.mjs), and the
// limit divided between them (src/lib/limit-breakdown.js).

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountKey, chatTable, cleanDeviceName, readDevice, DEVICE_STALE_MS } from "../src/lib/devices.js";
import { createSharedFolder, folderPath, removeShared, suggestFolders, MAX_REPLY_BYTES } from "../companion/shared-folder.mjs";
import { activityItems, breakableLimits, breakdown } from "../src/lib/limit-breakdown.js";
import { ROOT } from "./helpers.mjs";

const MIN = 60_000;
const NOW = Math.floor(Date.now() / (60 * MIN)) * 60 * MIN;
const temp = (name) => mkdtempSync(join(tmpdir(), `claudemeter ${name} `));
const table = (over = {}) => ({ slotMinutes: 5, projects: ["secret-app"], sessions: ["Fix login"], models: ["claude-opus-5-6"], apps: ["cli"], vias: ["mcp:github/search"], rows: [[(NOW - 60 * MIN) / MIN, 0, 0, 0, 0, 0, 2]], ...over });
const chats = [{ at: NOW - 30 * MIN, durationMs: 9000, model: "claude-sonnet-5-6", conversationId: "real-chat-id", title: "Trip plan", inputTokens: 1000, outputTokens: 1000 }];

/** A computer: its own companion folder, a name, and a clock the test moves. */
function computer(host, folder, client, over = {}) {
  const directory = temp(host);
  const time = { now: NOW };
  const shared = createSharedFolder({ directory, host, platform: over.platform ?? "linux", clock: () => time.now, suggest: async () => ["/suggested"] });
  const choose = (choices = {}) => shared.configure({ client, on: true, folder, name: "", names: true, account: "acc", chats: chatTable(chats, { now: NOW }), ...choices });
  return { ...shared, choose, time, directory };
}
const filesIn = (folder) => readdirSync(folder).filter((name) => name.endsWith(".json"));

test("two computers find each other in a folder, and each writes only its own file", async () => {
  const folder = temp("cloud");
  const mac = computer("MacBook.local", folder, "aaaaaaaaaaaa", { platform: "darwin" });
  const pc = computer("OFFICE-PC", folder, "bbbbbbbbbbbb", { platform: "win32" });
  await mac.choose();
  await pc.choose({ name: "Office PC" });
  assert.deepEqual((await mac.exchange(table())).peers, []);
  const seen = await pc.exchange(table());
  assert.deepEqual([seen.name, seen.peers.length, seen.peers[0].name, seen.peers[0].platform, seen.peers[0].here], ["Office PC", 1, "MacBook", "darwin", false]);
  assert.equal(await mac.tick(), true, "the other's file is news");
  assert.equal((await mac.exchange(table())).peers[0].name, "Office PC");
  assert.equal(await mac.tick(), false);
  assert.equal(filesIn(folder).length, 2);
  assert.equal(readdirSync(folder).length, 2, "no drafts left behind");
});

test("changes wait their minute, and are not lost if the companion stops first", async () => {
  const folder = temp("cloud");
  const mac = computer("mac", folder, "aaaaaaaaaaaa");
  await mac.choose();
  await mac.exchange(table());
  const cost = () => JSON.parse(readFileSync(join(folder, filesIn(folder)[0]), "utf8")).activity.rows[0][6];
  const more = (amount) => table({ rows: [[(NOW - 60 * MIN) / MIN, 0, 0, 0, 0, 0, amount]] });
  mac.time.now += 10_000;
  await mac.exchange(more(3));
  assert.equal(cost(), 2);
  mac.time.now += 60_000;
  await mac.tick();
  assert.equal(cost(), 3);
  await mac.exchange(more(4));
  await mac.flush();
  assert.equal(cost(), 4);
});

test("with names left out, none of them is in the file; an id or an organisation never is", async () => {
  const folder = temp("cloud");
  const mac = computer("mac", folder, "aaaaaaaaaaaa");
  const account = await accountKey("org-uuid");
  await mac.choose({ account });
  await mac.exchange(table());
  const text = () => readFileSync(join(folder, filesIn(folder)[0]), "utf8");
  assert.match(text(), /secret-app[\s\S]*Trip plan/);
  assert.doesNotMatch(text(), /real-chat-id|org-uuid/);
  await mac.choose({ account, names: false, chats: chatTable(chats, { names: false, now: NOW }) });
  await mac.exchange(table());
  assert.doesNotMatch(text(), /secret-app|Fix login|github|Trip plan/);
  assert.match(text(), /claude-opus-5-6/);
  assert.notEqual(account, await accountKey("another"));
});

test("switching off, moving the folder and uninstalling take this computer's file away, and only that", async () => {
  const [first, second] = [temp("one"), temp("two")];
  const other = "claudemeter-cccccccccccc-cccccccccccc.json";
  writeFileSync(join(first, other), "{}");
  const mac = computer("mac", first, "aaaaaaaaaaaa");
  await mac.choose();
  await mac.exchange(table());
  assert.equal(filesIn(first).length, 2);
  await mac.choose({ folder: second });
  await mac.exchange(table());
  assert.deepEqual([filesIn(first), filesIn(second).length], [[other], 1]);
  await mac.configure({ client: "aaaaaaaaaaaa", on: false });
  assert.equal(await mac.exchange(table()), null);
  assert.equal(filesIn(second).length, 0);
  await mac.choose();
  await mac.exchange(table());
  await removeShared(mac.directory);
  assert.deepEqual(filesIn(first), [other]);
});

test("a folder that can't be used says so, and is never created", async () => {
  const mac = computer("mac", join(temp("cloud"), "typo"), "aaaaaaaaaaaa");
  await mac.choose();
  const result = await mac.exchange(table());
  assert.deepEqual([result.problem.code, result.suggestions], ["not-found", ["/suggested"]]);
  await mac.choose({ folder: "relative/path" });
  assert.equal((await mac.exchange(table())).problem.code, "not-found");
  assert.equal(existsSync(join(ROOT, "relative")), false);
  await mac.choose({ folder: "" });
  assert.equal((await mac.exchange(table())).problem.code, "no-folder");
});

test("broken, foreign, conflicted and long-forgotten files are passed over", async () => {
  const folder = temp("cloud");
  const put = (name, value) => writeFileSync(join(folder, name), typeof value === "string" ? value : JSON.stringify(value));
  const device = (over = {}) => ({ app: "claudemeter", schema: 1, name: "PC", platform: "linux", writtenAt: NOW, activity: table(), chats: null, ...over });
  put("claudemeter-111111111111-111111111111.json", '{"app":"claudem');
  put("claudemeter-222222222222-222222222222.json", device({ schema: 2 }));
  put("claudemeter-333333333333-333333333333.json", device({ writtenAt: NOW - DEVICE_STALE_MS - 1 }));
  put("claudemeter-444444444444-444444444444 (conflicted copy).json", device());
  put("claudemeter-555555555555-555555555555.json", device({ name: "Good" }));
  const mac = computer("mac", folder, "aaaaaaaaaaaa");
  await mac.choose();
  assert.deepEqual((await mac.exchange(table())).peers.map(({ name }) => name), ["Good"]);

  const read = readDevice(device({ name: 7, activity: table({ rows: [[1, 9, 0, 0, 0, 0, 1], [1, 0, 0, 0, 0, 0, "x"], [1, 0, 0, 0, 0, 0, 1]] }), chats: { models: "no", rows: [[1]] } }));
  assert.deepEqual([read.name, read.activity.rows.length, read.chats.rows.length], ["Unnamed computer", 1, 0]);
  assert.equal(readDevice(null), null);
});

test("two browsers on one computer count Claude Code once", async () => {
  const folder = temp("cloud");
  const device = (name, client) => writeFileSync(join(folder, `claudemeter-111111111111-${client}.json`), JSON.stringify({ app: "claudemeter", schema: 1, name, platform: "linux", writtenAt: NOW, activity: table(), chats: null }));
  device("PC", "111111111111");
  device("PC", "222222222222");
  const mac = computer("mac", folder, "aaaaaaaaaaaa");
  await mac.choose();
  const { peers } = await mac.exchange(table());
  assert.deepEqual(peers.map(({ activity }) => Boolean(activity)).sort(), [false, true]);
});

test("a crowded folder still fits in one native message", async () => {
  const folder = temp("cloud");
  const rows = Array.from({ length: 2000 }, (_, i) => [NOW / MIN - i, i, i, 0, 0, 0, 1.23456]);
  const big = table({ rows, projects: rows.map((_, i) => `project-${i}-${"x".repeat(80)}`), sessions: rows.map((_, i) => `title ${i}`) });
  for (let i = 1; i <= 6; i++) writeFileSync(join(folder, `claudemeter-${String(i).repeat(12)}-${String(i).repeat(12)}.json`), JSON.stringify({ app: "claudemeter", schema: 1, name: `PC ${i}`, writtenAt: NOW - i, activity: big }));
  const mac = computer("mac", folder, "aaaaaaaaaaaa");
  await mac.choose();
  const { peers } = await mac.exchange(table());
  assert.ok(peers.length >= 1 && peers.length < 6);
  assert.ok(Buffer.byteLength(JSON.stringify(peers)) <= MAX_REPLY_BYTES + 10);
  assert.equal(peers[0].name, "PC 1");
});

test("paths and names as people type them, and sync folders by system", async () => {
  assert.equal(folderPath(' "C:\\Users\\x\\OneDrive\\Claude Meter" '), "C:\\Users\\x\\OneDrive\\Claude Meter");
  assert.equal(folderPath("~/Dropbox", "/home/x"), join("/home/x", "Dropbox"));
  assert.equal(cleanDeviceName("  My \n Mac.local "), "My Mac");
  const all = { exists: () => true, home: "/home/x" };
  assert.ok((await suggestFolders({ ...all, platform: "win32", env: { OneDrive: "D:\\OneDrive" } })).includes("D:\\OneDrive"));
  assert.ok((await suggestFolders({ ...all, platform: "darwin", env: {} }))[0].includes("com~apple~CloudDocs"));
  assert.deepEqual(await suggestFolders({ ...all, exists: () => false, platform: "linux", env: {} }), []);
});

test("the limit is divided by computer, adds up, and leaves out another account", () => {
  const start = NOW - 120 * MIN;
  const reading = (minute, pct) => ({ fetchedAt: start + minute * MIN, session: { percentUsed: pct, resetsAt: start + 300 * MIN }, weekly: [] });
  const at = (minute, cost) => table({ rows: [[start / MIN + minute, 0, 0, 0, 0, 0, cost]] });
  const readings = [reading(5, 0), reading(20, 10), reading(40, 16), reading(60, 21)];
  const peer = { id: "pc", client: "b", here: false, name: "Office PC", named: true, account: "acc", writtenAt: NOW, activity: at(25, 1), chats: { models: [], titles: [], rows: [] } };
  const claudeCode = { generatedAt: NOW, activity: at(10, 1) };
  const divide = (devices) => breakdown(breakableLimits(readings.at(-1))[0], readings, activityItems({ claudeCode, devices }));

  const linked = divide({ account: "acc", peers: [peer] });
  assert.deepEqual(linked.sources.map(({ id, percent }) => [id, percent]), [["code", 10], ["chat", 0], ["device", 6], ["other", 5]]);
  assert.deepEqual(linked.devices.map(({ label, percent }) => [label, percent]), [["This computer", 10], ["Office PC", 6], ["Everything else", 5]]);
  assert.equal(linked.sources[2].children[0].children[0].children[0].label, "secret-app");
  assert.equal(linked.apps.reduce((sum, row) => sum + row.percent, 0), 10, "the app list stays this computer's");

  const apart = divide({ account: "acc", peers: [{ ...peer, account: "someone else" }] });
  assert.deepEqual([apart.sources.length, apart.devices.length], [3, 0]);
  assert.equal(divide({ account: null, peers: [{ ...peer, named: false }] }).sources[2].children[0].children[0].children[0].label, "Names not shared");
});

test("the real companion, twice, over its own wire format", async () => {
  const folder = temp("cloud");
  const ask = (home, message) =>
    new Promise((done, fail) => {
      const child = spawn(process.execPath, [join(ROOT, "companion/claudemeter-agent.mjs")], { env: { ...process.env, CLAUDEMETER_HOME: home, CLAUDE_CONFIG_DIR: join(home, "none") } });
      const out = [];
      child.stdout.on("data", (chunk) => out.push(chunk));
      child.on("error", fail);
      child.on("close", () => done(JSON.parse(Buffer.concat(out).subarray(4).toString("utf8"))));
      const body = Buffer.from(JSON.stringify(message));
      const header = Buffer.alloc(4);
      header.writeUInt32LE(body.length);
      child.stdin.end(Buffer.concat([header, body]));
    });
  const get = (client, name) => ({ type: "get", statusFile: false, devices: { client, on: true, folder, name, names: true, account: null, chats: chatTable(chats, { now: NOW }) } });
  const first = await ask(temp("home1"), get("aaaaaaaaaaaa", "One"));
  const second = await ask(temp("home2"), get("bbbbbbbbbbbb", "Two"));
  assert.deepEqual([first.type, first.devices.problem, first.devices.peers.length], ["usage", null, 0]);
  assert.deepEqual([second.devices.peers.length, second.devices.peers[0].name, second.devices.peers[0].chats.titles[0]], [1, "One", "Trip plan"]);
  assert.equal((await ask(temp("home3"), { type: "get", statusFile: false })).devices, null);
});
