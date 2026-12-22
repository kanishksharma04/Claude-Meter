// Dividing a limit among what used it (src/lib/limit-breakdown.js), and the
// activity table the companion sends for it (src/lib/claude-code.js).

import { test } from "node:test";
import assert from "node:assert/strict";
import { activityItems, apportion, breakableLimits, breakdown, withHourly, MAX_ROWS } from "../src/lib/limit-breakdown.js";
import { activityTable, parseUsageLine, summarizeClaudeCode, MAX_ACTIVITY_ROWS } from "../src/lib/claude-code.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const START = 1_800_000_000_000 - (1_800_000_000_000 % HOUR);
const RESET = START + 5 * HOUR;

const reading = (minute, pct, resetsAt = RESET) => ({ fetchedAt: START + minute * MIN, session: { percentUsed: pct, resetsAt }, weekly: [] });
const code = (minute, cost, over = {}) => ({ source: "code", from: START + minute * MIN, to: START + (minute + 5) * MIN, cost, model: "claude-opus-5-5", project: "app", session: 0, title: "T", app: "cli", via: "", ...over });
const chat = (minute, cost, over = {}) => ({ source: "chat", from: START + minute * MIN, to: START + (minute + 1) * MIN, cost, model: "claude-sonnet-5-5", chat: "c1", title: "Trip", ...over });
const session = (readings) => breakableLimits(readings.at(-1))[0];
const divide = (readings, items) => breakdown(session(readings), readings, items);
const shares = (result) => Object.fromEntries(result.sources.map(({ id, percent }) => [id, percent]));

function addsUp(rows, total) {
  if (rows.length === 0) return;
  assert.equal(rows.reduce((sum, row) => sum + row.percent, 0), total);
  for (const row of rows) addsUp(row.children, row.percent);
}

test("a rise is shared by cost among what ran during it, and one with nothing beside it is other", () => {
  const readings = [reading(5, 0), reading(15, 8), reading(25, 13)];
  const result = divide(readings, [code(7, 3), chat(8, 1)]);
  assert.deepEqual(shares(result), { code: 6, chat: 2, other: 5 });
  assert.equal(result.sources[0].children[0].label, "app");
  assert.equal(result.sources[1].children[0].label, "Trip");
});

test("the parts add up to the limit at every level", () => {
  const readings = Array.from({ length: 40 }, (_, i) => reading(5 + i * 5, Math.round(i * 1.7)));
  const items = Array.from({ length: 30 }, (_, i) => (i % 3 ? code(i * 7, 0.3 + (i % 5) / 7, { project: `p${i % 11}`, session: i % 13, via: i % 4 ? "" : "mcp:s/t" }) : chat(i * 7, 0.2, { chat: `c${i}` })));
  const result = divide(readings, items);
  addsUp(result.sources, result.percent);
  addsUp(result.vias, result.sources[0].percent);
  addsUp(result.models, result.sources[0].percent + result.sources[1].percent);
  assert.equal(result.sources[1].children.length, MAX_ROWS);
  assert.match(result.sources[1].children.at(-1).label, /more$/);
});

test("work too small to move the limit is counted at the next rise", () => {
  assert.deepEqual(shares(divide([reading(5, 0), reading(15, 0), reading(45, 1)], [code(6, 0.2)])), { code: 1, chat: 0, other: 0 });
});

test("a cost that lands late still belongs to the work before it", () => {
  assert.deepEqual(shares(divide([reading(5, 0), reading(11, 3), reading(12, 5)], [code(6, 1)])), { code: 5, chat: 0, other: 0 });
});

test("once the usual effect is known, a small message isn't blamed for a big rise", () => {
  const readings = [reading(0.1, 0), ...Array.from({ length: 6 }, (_, i) => reading(10 + i * 10, (i + 1) * 2)), reading(70, 42)];
  const items = [...Array.from({ length: 6 }, (_, i) => code(2 + i * 10, 1)), chat(65, 0.05)];
  const result = divide(readings, items);
  assert.equal(result.calibrated, true);
  assert.deepEqual(shares(result), { code: 12, chat: 1, other: 29 });
});

test("use before the first reading is matched to the logs; readings of another window are not counted", () => {
  const readings = [reading(-60, 90, START), reading(60, 10), reading(65, 10)];
  assert.deepEqual(shares(divide(readings, [code(20, 1)])), { code: 10, chat: 0, other: 0 });
  assert.deepEqual(shares(divide(readings, [])), { code: 0, chat: 0, other: 10 });
});

test("a limit reset early starts again; a wobble doesn't", () => {
  assert.deepEqual(shares(divide([reading(5, 0), reading(15, 50), reading(25, 4)], [code(6, 1), chat(20, 1)])), { code: 0, chat: 4, other: 0 });
  assert.deepEqual(shares(divide([reading(5, 0), reading(15, 10), reading(25, 9), reading(35, 10)], [code(6, 1)])), { code: 10, chat: 0, other: 0 });
});

test("a model's own limit counts only that model, and limits of unknown meaning aren't offered", () => {
  const week = (minute, pct) => ({ fetchedAt: START + minute * MIN, session: null, weekly: [["All models", 1], ["Opus", pct], ["Oauth Apps", 3]].map(([label, percentUsed]) => ({ label, percentUsed, resetsAt: START + 100 * HOUR })) });
  const readings = [week(5, 0), week(15, 6)];
  const limits = breakableLimits(readings.at(-1));
  assert.deepEqual(limits.map((limit) => limit.id), ["weekly:All models", "weekly:Opus"]);
  assert.deepEqual(shares(breakdown(limits[1], readings, [code(6, 1), chat(7, 5)])), { code: 6, chat: 0, other: 0 });
});

test("no window open, nothing to divide; an untouched one is all zeros", () => {
  assert.deepEqual(breakableLimits({ session: { percentUsed: 0, resetsAt: null }, weekly: [] }), []);
  assert.deepEqual(breakableLimits(null), []);
  assert.deepEqual(shares(divide([reading(5, 0)], [])), { code: 0, chat: 0, other: 0 });
});

test("apportioned numbers are whole and add up", () => {
  assert.deepEqual(apportion(10, [1, 1, 1]), [4, 3, 3]);
  assert.deepEqual(apportion(5, [0, 0]), [0, 0]);
});

test("the hourly log fills in only before the first reading", () => {
  const hour = (h) => ({ t: START + h * HOUR, weekly: { "All models": { pct: h, burn: 1 } } });
  assert.deepEqual(withHourly([reading(150, 5)], [hour(0), hour(1), hour(2)]).map((r) => r.fetchedAt), [START + HOUR, START + 2 * HOUR, START + 150 * MIN]);
});

const line = (over = {}) => ({
  timestamp: new Date(Date.now() - MIN).toISOString(), sessionId: "s1", cwd: "/x/app", entrypoint: "claude-vscode",
  message: { model: "claude-opus-5-5", usage: { input_tokens: 1000, output_tokens: 500 } }, ...over,
});

test("a log line says what it was run from and for", () => {
  assert.equal(parseUsageLine(line()).app, "claude-vscode");
  assert.equal(parseUsageLine(line()).via, "");
  assert.equal(parseUsageLine(line({ attributionMcpServer: "github", attributionMcpTool: "search" })).via, "mcp:github/search");
  assert.equal(parseUsageLine(line({ attributionSkill: "review" })).via, "skill:review");
  assert.equal(parseUsageLine(line({ attributionAgent: "Explore", entrypoint: 7 })).app, "");
});

test("the companion's table comes back as activity with its names, and costs the same", () => {
  const summary = summarizeClaudeCode([parseUsageLine(line()), parseUsageLine(line({ sessionId: "s2", attributionSkill: "review" }))], { titles: { s1: "Fix it" } });
  const items = activityItems({ claudeCode: summary });
  assert.deepEqual(items.map((item) => [item.project, item.title, item.via]), [["app", "Fix it", ""], ["app", null, "skill:review"]]);
  assert.ok(Math.abs(items.reduce((sum, item) => sum + item.cost, 0) - summary.week.cost) < 1e-4);
});

test("a busy week is told in coarser slots rather than sent whole", () => {
  const records = Array.from({ length: 6000 }, (_, i) => ({ ...parseUsageLine(line()), ts: START + i * 1.5 * MIN, sessionId: `s${i % 3}` }));
  const table = activityTable(records, new Map());
  assert.ok(table.rows.length <= MAX_ACTIVITY_ROWS && table.slotMinutes > 5);
});

test("a companion without the table still gives Claude Code its share", () => {
  const items = activityItems({ claudeCode: { generatedAt: START + HOUR, buckets: [[START, 100, 1]] } });
  assert.deepEqual(shares(divide([reading(1, 0), reading(16, 5)], items)), { code: 5, chat: 0, other: 0 });
});
