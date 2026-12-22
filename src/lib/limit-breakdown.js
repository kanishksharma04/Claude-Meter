// Where the limit went: the percentage claude.ai reports, divided among the
// things that used it — Claude Code by project and session, claude.ai by chat,
// and whatever is left over, which was some other device or app.
//
// claude.ai only says how full a limit is. But the readings say when it rose,
// and two logs say what this computer was doing at the time: the companion's
// (Claude Code, exact token counts) and the message log (chats in this browser,
// estimated ones). The user's other computers can add theirs through a shared
// folder (lib/devices.js). So each rise is shared out among what was active since the
// rise before it, in proportion to what that activity would cost at API prices.
//
// A rise with nothing to explain it goes to "other". So does the part of one
// that is far bigger than the activity beside it accounts for, judged by what a
// dollar of activity usually moves the limit — otherwise one short message
// would be blamed for an afternoon on the phone.
//
// The parts always add up to the limit itself. How they divide is an estimate:
// the readings are whole percentages, and prices only approximate how claude.ai
// weighs one model's tokens against another's.

import { messageApiCost } from "./value.js";
import { UNKNOWN_MESSAGE_COST, otherAccount } from "./devices.js";
import { modelLabel } from "./claude-code.js";
import { SHARED_WEEKLY_LABEL } from "./burn-rate.js";
import { SESSION_LENGTH_MS, WEEK_LENGTH_MS } from "./forecast.js";
import { MAX_READING_GAP_MS } from "./usage-log.js";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

/** The usage endpoint can lag the end of a reply by about this much. */
const LAG_MS = 2 * MINUTE_MS;
/** A message is logged this long after its reply ended (the wait before the "after" reading). */
const LOGGED_AFTER_MS = 1500;
/** A fall of more than this is the limit being reset early; less is the endpoint wobbling. */
const WOBBLE_POINTS = 2;

/** Rises needed before "what a dollar usually moves it" means anything. */
export const MIN_RISES = 5;
/** Activity explains up to this many times its usual effect, and half a point for rounding; the rest is "other". */
const EXPLAINS_UP_TO = 2;
const ROUNDING_POINTS = 0.5;

/** Weekly limits that belong to one family of models; any other named limit is about something the logs can't tell. */
const FAMILIES = ["opus", "sonnet", "haiku", "fable", "mythos"];

// ---------------------------------------------------------------- activity --

/** An activity table's rows as spans of time; none runs on past the moment the table was made. */
function tableItems(table, madeAt) {
  return table.rows.map(([minute, project, session, model, app, via, cost]) => {
    const from = minute * MINUTE_MS;
    return {
      source: "code",
      from,
      to: Math.min(from + table.slotMinutes * MINUTE_MS, Math.max(madeAt ?? Infinity, from + 1)),
      cost,
      model: table.models[model] ?? "",
      project: table.projects[project] ?? "",
      session,
      title: table.sessions[session] ?? null,
      app: table.apps[app] ?? "",
      via: table.vias[via] ?? "",
    };
  });
}

/** What the files in the shared folder say: each item as it would be on its own computer, but marked with which that is. */
function deviceItems({ peers = [], account = null }) {
  return peers.flatMap((peer) => {
    if (otherAccount(peer, account)) return [];
    // This computer's other browser: its chats are news, and Claude Code here is counted already.
    const device = peer.here ? { id: `${peer.id}:${peer.client}`, name: `${peer.name} (another browser)` } : { id: peer.id, name: peer.name };
    const code = peer.activity ? tableItems(peer.activity, peer.writtenAt) : [];
    const chats = peer.chats.rows.map(([at, duration, model, chat, cost]) => ({
      from: at - LOGGED_AFTER_MS - Math.max(1, duration),
      to: at - LOGGED_AFTER_MS,
      cost,
      model: peer.chats.models[model],
      // Two browsers number their chats separately.
      chat: `${peer.client}:${chat}`,
      title: peer.chats.titles[chat],
    }));
    const mark = (kind) => (item) => ({ ...item, source: "device", kind, device, named: peer.named });
    return [...code.map(mark("code")), ...chats.map(mark("chat"))];
  });
}

/**
 * Everything this computer, and any other that shares a folder with it, is
 * known to have done, as spans of time with a cost.
 * @param {{ claudeCode?: object | null, messageLog?: object[], devices?: object | null }} logs
 * @returns {Array<object>} by start time
 */
export function activityItems({ claudeCode = null, messageLog = [], devices = null }) {
  const items = devices ? deviceItems(devices) : [];
  const table = claudeCode?.activity;
  if (table) {
    items.push(...tableItems(table, claudeCode.generatedAt));
  } else {
    // A companion from before the table: when and how much, but not what for.
    for (const [from, , cost] of claudeCode?.buckets ?? []) items.push({ source: "code", from, to: from + 15 * MINUTE_MS, cost, model: "" });
  }

  for (const message of messageLog ?? []) {
    const to = message.at - LOGGED_AFTER_MS;
    items.push({
      source: "chat",
      from: to - Math.max(1, message.durationMs ?? 10_000),
      to,
      cost: messageApiCost(message) ?? UNKNOWN_MESSAGE_COST,
      model: message.model ?? "",
      chat: message.conversationId ?? "",
      title: message.title ?? null,
    });
  }
  return items.filter((item) => item.cost > 0).sort((a, b) => a.from - b.from);
}

/** The limits that can be broken down: the session, the shared weekly one, and those of a model family. */
export function breakableLimits(snapshot) {
  const limits = [];
  if (snapshot?.session?.resetsAt != null) limits.push({ id: "session", label: "Session", bucket: snapshot.session, windowMs: SESSION_LENGTH_MS });
  for (const bucket of snapshot?.weekly ?? []) {
    const family = FAMILIES.find((name) => bucket.label.toLowerCase().includes(name)) ?? null;
    if (bucket.resetsAt == null || (bucket.label !== SHARED_WEEKLY_LABEL && !family)) continue;
    limits.push({ id: `weekly:${bucket.label}`, label: family ? `${bucket.label} week` : "Week", bucket, windowMs: WEEK_LENGTH_MS, family });
  }
  return limits;
}

/** Readings with the hourly log standing in for the time before the first of them. */
export function withHourly(readings, usageLog) {
  const first = readings[0]?.fetchedAt ?? Infinity;
  const hours = (usageLog ?? [])
    .filter((record) => record.t + HOUR_MS < first)
    .map((record) => ({
      fetchedAt: record.t + HOUR_MS,
      session: null, // an hour's peak isn't where the session stood at its end
      weekly: Object.entries(record.weekly ?? {}).map(([label, { pct }]) => ({ label, percentUsed: pct, resetsAt: null })),
    }));
  return [...hours, ...readings];
}

// ---------------------------------------------------------------- dividing --

/** The rises of one limit through its current window, each with the activity since the one before. */
function risesOf(limit, readings, items) {
  const { bucket, windowMs } = limit;
  const start = bucket.resetsAt - windowMs;
  // Reset times wobble a little from one reading to the next.
  const tolerance = windowMs === SESSION_LENGTH_MS ? 5 * MINUTE_MS : HOUR_MS;
  const levels = readings.flatMap((reading) => {
    const found = limit.id === "session" ? reading.session : reading.weekly?.find((b) => b.label === bucket.label);
    if (!found || reading.fetchedAt <= start) return [];
    if (found.resetsAt != null && Math.abs(found.resetsAt - bucket.resetsAt) > tolerance) return [];
    return [{ t: reading.fetchedAt, pct: found.percentUsed }];
  });

  const relevant = limit.family ? items.filter((item) => item.model.toLowerCase().includes(limit.family)) : items;
  let rises = [];
  let high = 0;
  let from = start;
  let next = 0;
  let running = [];
  let pending = [];

  for (const { t, pct } of levels) {
    while (next < relevant.length && relevant[next].from < t) running.push(relevant[next++]);
    // Activity that spans a reading is split between the two sides of it.
    const parts = running.flatMap((item) => {
      const overlap = Math.min(item.to, t) - Math.max(item.from, from);
      return overlap > 0 ? [{ item, cost: (item.cost * overlap) / (item.to - item.from), to: Math.min(item.to, t) }] : [];
    });
    running = running.filter((item) => item.to > t);

    if (pct < high - WOBBLE_POINTS) {
      rises = [];
      pending = [];
      high = 0;
    }
    pending.push(...parts);
    if (pct > high) {
      const last = rises.at(-1);
      // Nothing since the last rise, but something just before it: its cost landed in two instalments.
      const late = pending.length === 0 && last?.parts.some((part) => part.to >= from - LAG_MS) && t - from <= MAX_READING_GAP_MS;
      rises.push({ points: pct - high, parts: late ? last.parts : pending, late: Boolean(late), gap: t - from > MAX_READING_GAP_MS });
      pending = [];
      high = pct;
    }
    from = t;
  }
  return { start, rises, high };
}

const costOfParts = (parts) => parts.reduce((sum, part) => sum + part.cost, 0);

/** Points one dollar of activity usually adds: the median over the rises, the dearer ones counting for more. null while there are too few. */
function pointsPerDollar(rises) {
  const seen = rises
    .filter((rise) => !rise.gap && !rise.late && rise.parts.length > 0)
    .map((rise) => ({ cost: costOfParts(rise.parts), points: rise.points }))
    .map(({ cost, points }) => ({ cost, rate: points / cost }))
    .sort((a, b) => a.rate - b.rate);
  if (seen.length < MIN_RISES) return null;
  const half = seen.reduce((sum, { cost }) => sum + cost, 0) / 2;
  let passed = 0;
  return seen.find(({ cost }) => (passed += cost) >= half).rate;
}

/**
 * Whole numbers in proportion to `amounts` that add up to `total` exactly,
 * so a list of rounded shares never disagrees with the figure over it.
 */
export function apportion(total, amounts) {
  const sum = amounts.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) return amounts.map(() => 0);
  const exact = amounts.map((amount) => (amount / sum) * total);
  const whole = exact.map(Math.floor);
  const spare = Math.round(total - whole.reduce((a, b) => a + b, 0));
  const order = exact.map((value, index) => [value - whole[index], index]).sort((a, b) => b[0] - a[0]);
  for (const [, index] of order.slice(0, spare)) whole[index] += 1;
  return whole;
}

/** A list longer than this ends in one row for all the rest. */
export const MAX_ROWS = 8;

/**
 * Groups shares into rows, and each row's shares into rows of its own.
 * @param {Array<{ item: object, points: number }>} shares
 * @param {number} total - the whole number the rows' percentages add up to
 * @param {Array<(item: object) => { id: string, label: string }>} levels - how to group, outermost first
 */
function group(shares, total, [level, ...deeper]) {
  if (!level) return [];
  const rows = new Map();
  for (const share of shares) {
    const { id, label } = level(share.item);
    const row = rows.get(id) ?? { id, label, points: 0, shares: [] };
    row.label = label; // shares come oldest first: a chat renamed since goes by its newest name
    row.points += share.points;
    row.shares.push(share);
    rows.set(id, row);
  }
  let sorted = [...rows.values()].sort((a, b) => b.points - a.points);
  if (sorted.length > MAX_ROWS) {
    const rest = sorted.slice(MAX_ROWS - 1);
    const points = rest.reduce((sum, row) => sum + row.points, 0);
    sorted = [...sorted.slice(0, MAX_ROWS - 1), { id: "rest", label: `${rest.length} more`, points, shares: [] }];
  }
  const percents = apportion(total, sorted.map((row) => row.points));
  return sorted.map(({ id, label, shares: own }, index) => ({
    id,
    label,
    percent: percents[index],
    children: own.length > 0 ? group(own, percents[index], deeper) : [],
  }));
}

const APPS = { cli: "Terminal", "claude-vscode": "VS Code", "claude-desktop": "Claude desktop app", "claude-jetbrains": "JetBrains" };
const VIAS = { mcp: "MCP", skill: "Skill", agent: "Subagent" };

const byModel = (item) => ({ id: item.model, label: item.model ? modelLabel(item.model) : "Model not recorded" });
const byProject = (item) => ({ id: item.project ?? "", label: item.project || "Project not recorded" });
const bySession = (item) => ({ id: String(item.session ?? ""), label: item.title ?? "Untitled session" });
const byChat = (item) => ({ id: item.chat, label: item.title ?? "Untitled chat" });
const byDevice = (item) => ({ id: item.device.id, label: item.device.name });
const byKind = (item) => ({ id: item.kind, label: item.kind === "code" ? "Claude Code" : "claude.ai" });
const byProjectOrChat = (item) => {
  if (!item.named) return { id: "", label: "Names not shared" };
  return item.kind === "code" ? byProject(item) : byChat(item);
};
const byApp = (item) => ({ id: item.app ?? "", label: APPS[item.app] ?? (item.app || "Not recorded") });
const byVia = (item) => {
  const [, kind, name] = /^(\w+):(.*)$/.exec(item.via ?? "") ?? [];
  return kind ? { id: item.via, label: `${VIAS[kind] ?? kind}: ${name.replace("/", " · ")}` } : { id: "", label: "Prompts and built-in tools" };
};

/**
 * One limit, divided.
 * @param {object} limit - from breakableLimits()
 * @param {Array<object>} readings - snapshots, oldest first, reaching back to the start of the window if they can
 * @param {Array<object>} items - from activityItems()
 * @returns {{ percent: number, from: number, resetsAt: number, calibrated: boolean,
 *   sources: Array<{ id: "code" | "chat" | "device" | "other", percent: number, children: object[] }>,
 *   devices: object[], models: object[], apps: object[], vias: object[] }}
 *   "device" (the user's other computers) is there only when one of them has a part in it.
 *   Every `percent` is in points of the limit. A row is { id, label, percent, children }. The sources add up to
 *   the limit's own figure, and each row's children to the row. `devices` is the whole limit by computer, empty unless another one has a part
 *   in it; `models` covers everything that is accounted for;
 *   `apps` and `vias` (MCP tools, skills, subagents) are Claude Code's on this computer alone.
 */
export function breakdown(limit, readings, items) {
  const percent = limit.bucket.percentUsed;
  const { start, rises, high } = risesOf(limit, readings, items);
  const rate = pointsPerDollar(rises);

  const points = new Map(); // item -> points
  let other = Math.max(0, percent - high); // risen past the last reading on file
  for (const rise of rises) {
    const cost = costOfParts(rise.parts);
    const explained = cost === 0 ? 0 : rate == null ? rise.points : Math.min(rise.points, EXPLAINS_UP_TO * rate * cost + ROUNDING_POINTS);
    other += rise.points - explained;
    for (const part of rise.parts) points.set(part.item, (points.get(part.item) ?? 0) + (explained * part.cost) / cost);
  }

  const shares = [...points].map(([item, value]) => ({ item, points: value })).sort((a, b) => a.item.from - b.item.from);
  const of = (source) => shares.filter((share) => share.item.source === source);
  const sum = (list) => list.reduce((total, share) => total + share.points, 0);
  const code = of("code");
  const chat = of("chat");
  const device = of("device");
  const [codePercent, chatPercent, devicePercent, otherPercent] = apportion(percent, [sum(code), sum(chat), sum(device), other]);
  const computers = group(device, devicePercent, [byDevice, byKind, byProjectOrChat, byModel]);

  return {
    percent,
    from: start,
    resetsAt: limit.bucket.resetsAt,
    calibrated: rate != null,
    sources: [
      { id: "code", percent: codePercent, children: group(code, codePercent, [byProject, bySession, byModel]) },
      { id: "chat", percent: chatPercent, children: group(chat, chatPercent, [byChat, byModel]) },
      ...(computers.length > 0 ? [{ id: "device", percent: devicePercent, children: computers }] : []),
      { id: "other", percent: otherPercent, children: [] },
    ],
    // The same figures as above, side by side: nothing here is worked out twice, so nothing can disagree.
    devices:
      computers.length === 0
        ? []
        : [
            ...[{ id: "here", label: "This computer", percent: codePercent + chatPercent }, ...computers]
              .map((row) => ({ ...row, children: [] }))
              .sort((a, b) => b.percent - a.percent),
            { id: "other", label: "Everything else", percent: otherPercent, children: [] },
          ],
    models: group(shares, codePercent + chatPercent + devicePercent, [byModel]),
    apps: group(code, codePercent, [byApp]),
    vias: group(code, codePercent, [byVia]),
  };
}
