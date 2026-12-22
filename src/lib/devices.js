// Several computers on one account. Each computer's companion keeps one small
// file in a folder that a cloud service (iCloud Drive, OneDrive, Dropbox,
// Syncthing…) already copies between them, and reads the files the others put
// there. That is how "where your limit went" can name the other computer
// instead of counting it under "everything else".
//
// This module is the pure part, shared by the extension and the companion:
// what goes in a file, and making sense of one that came from elsewhere. The
// reading and writing is in companion/shared-folder.mjs.
//
// A file says when, on which model and for what a week's use was, and what it
// would cost at API prices. Never a prompt or a reply. Project names, chat
// titles and tool names go in only if the user leaves "Include names" on.

import { messageApiCost } from "./value.js";
import { MAX_ACTIVITY_ROWS, SUMMARY_DAYS } from "./claude-code.js";
import { MAX_MESSAGE_LOG } from "./message-cost.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Raised only for a change an older companion would misread. */
export const DEVICE_SCHEMA = 1;
/** A file not updated for this long has nothing left in it that any limit still counts. */
export const DEVICE_STALE_MS = (SUMMARY_DAYS + 1) * DAY_MS;
export const MAX_DEVICE_NAME = 40;
const MAX_TEXT = 120;
/** What a message is taken to have cost when its tokens weren't estimated, in US$. */
export const UNKNOWN_MESSAGE_COST = 0.05;

/** A device's name as it is shown: one line, not a long one, without the ".local" a Mac adds to its own. */
export function cleanDeviceName(name) {
  return String(name ?? "").replace(/\s+/g, " ").trim().replace(/\.(local|lan|home)$/i, "").slice(0, MAX_DEVICE_NAME);
}

/**
 * Which claude.ai account a file is about, without saying so: enough to tell
 * "the same" from "another", and nothing that leads back to the organisation.
 */
export async function accountKey(orgId) {
  if (!orgId) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`claudemeter:${orgId}`));
  return [...new Uint8Array(digest).slice(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The week's chats in this browser, as the companion passes them on. Names are
 * listed once and rows point at them; a chat's id stays here.
 * @returns {{ models: string[], titles: Array<string | null>, rows: Array<[number, number, number, number, number]> }}
 *   a row is [when it was logged, how long the reply took in ms, model, chat, cost in US$]
 */
export function chatTable(messageLog, { names = true, now = Date.now() } = {}) {
  const models = new Map();
  const chats = new Map(); // id -> { index, title }
  const rows = [];
  for (const message of messageLog ?? []) {
    if (!(message.at > now - SUMMARY_DAYS * DAY_MS)) continue;
    const model = message.model ?? "";
    if (!models.has(model)) models.set(model, models.size);
    const id = message.conversationId ?? "";
    const chat = chats.get(id) ?? { index: chats.size, title: null };
    chat.title = message.title ?? chat.title; // the log is oldest first: the newest title stays
    chats.set(id, chat);
    const cost = messageApiCost(message) ?? UNKNOWN_MESSAGE_COST;
    rows.push([message.at, message.durationMs ?? 10_000, models.get(model), chat.index, Math.round(cost * 100_000) / 100_000]);
  }
  return { models: [...models.keys()], titles: [...chats.values()].map(({ title }) => (names ? title : null)), rows };
}

/** An activity table (lib/claude-code.js) with everything the user named taken out: when, model, app and cost remain. */
export function withoutNames(table) {
  return { ...table, projects: table.projects.map(() => ""), sessions: table.sessions.map(() => null), vias: table.vias.map(() => "") };
}

// ---------------------------------------------------------------- reading --
// A file in a shared folder is input from outside: every field is checked, and
// whatever doesn't fit is left out rather than trusted.

const text = (value) => (typeof value === "string" ? value.slice(0, MAX_TEXT) : "");
const list = (value) => (Array.isArray(value) ? value.slice(0, MAX_ACTIVITY_ROWS) : []);
const isIndex = (value, of) => Number.isInteger(value) && value >= 0 && value < of.length;
const isAmount = (value) => Number.isFinite(value) && value >= 0;

function readActivity(raw) {
  if (!raw || !Number.isInteger(raw.slotMinutes) || raw.slotMinutes < 1 || raw.slotMinutes > 1440) return null;
  const table = {
    slotMinutes: raw.slotMinutes,
    projects: list(raw.projects).map(text),
    sessions: list(raw.sessions).map((title) => text(title) || null),
    models: list(raw.models).map(text),
    apps: list(raw.apps).map(text),
    vias: list(raw.vias).map(text),
  };
  const lists = [table.projects, table.sessions, table.models, table.apps, table.vias];
  const fits = (row) =>
    Array.isArray(row) && row.length === 7 && isAmount(row[0]) && isAmount(row[6]) && lists.every((names, index) => isIndex(row[index + 1], names));
  return { ...table, rows: list(raw.rows).filter(fits) };
}

function readChats(raw) {
  const models = list(raw?.models).map(text);
  const titles = list(raw?.titles).map((title) => text(title) || null);
  const fits = (row) =>
    Array.isArray(row) && row.length === 5 && isAmount(row[0]) && isAmount(row[1]) && isAmount(row[4]) && isIndex(row[2], models) && isIndex(row[3], titles);
  return { models, titles, rows: list(raw?.rows).filter(fits).slice(-MAX_MESSAGE_LOG) };
}

/**
 * @param {unknown} raw - a device file's contents, parsed
 * @returns {{ name: string, platform: string, account: string | null, named: boolean, writtenAt: number,
 *   activity: object | null, chats: object } | null} null if it isn't one, or is from a newer, different format
 */
export function readDevice(raw) {
  if (raw?.app !== "claudemeter" || raw.schema !== DEVICE_SCHEMA || !isAmount(raw.writtenAt)) return null;
  return {
    name: cleanDeviceName(text(raw.name)) || "Unnamed computer",
    platform: text(raw.platform),
    account: text(raw.account) || null,
    named: raw.named !== false,
    writtenAt: raw.writtenAt,
    activity: readActivity(raw.activity),
    chats: readChats(raw.chats),
  };
}

/** Is this file about another claude.ai account? Only said when both are known. */
export function otherAccount(device, account) {
  return Boolean(device.account && account && device.account !== account);
}

const PLATFORMS = { darwin: "macOS", win32: "Windows", linux: "Linux" };
export const platformName = (platform) => PLATFORMS[platform] ?? "";
