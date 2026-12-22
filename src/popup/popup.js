import { getAll, setSettings, setSnoozeUntil, addNote, removeNote, onStorageChanged } from "../lib/storage.js";
import { timeAgo, formatDuration, formatClock, formatMoment } from "../lib/time-format.js";
import { placeAnnotations, parseWhen } from "../lib/annotations.js";
import { describeSpike } from "../lib/spikes.js";
import { elsewhereSpans } from "../lib/attribution.js";
import { spentToday, describeExtraUsage } from "../lib/extra-usage.js";
import { formatDollars, formatTokens } from "../lib/value.js";
import { compareOrgs } from "../lib/orgs.js";
import { localizePage } from "../lib/i18n.js";
import { isSnoozed } from "../lib/snooze.js";
import { isQuiet, quietUntil } from "../lib/quiet-hours.js";
import { buildResetCalendar, CALENDAR_FILENAME } from "../lib/ics.js";
import { formatCost } from "../lib/message-cost.js";
import { rankConversations } from "../lib/conversation-costs.js";
import { summarizeLimitHits, claimLabel } from "../lib/limit-hits.js";
import {
  chartSeries,
  weekSeries,
  logSeries,
  linePath,
  describeChart,
  WEEK_WINDOW_MS,
  LOG_GAP_MS,
  claudeCodeBars,
  CLAUDE_CODE_HEIGHT,
} from "../lib/history-chart.js";
import { BUCKET_MS } from "../lib/claude-code.js";
import { describePlan } from "../lib/refresh-plan.js";
import { ARCHIVE_RANGES, archiveSeries, readArchive, toRecord } from "../lib/archive.js";
import { severityOf, isHexColor } from "../lib/severity.js";
import { arrangeBuckets, moveBucket, togglePinned, toggleHidden } from "../lib/bucket-prefs.js";
import { applyTheme, onSystemThemeChange } from "../lib/theme.js";
import { shareRows, buildShareText, shareCardSize, drawShareCard } from "../lib/share.js";
import { weeklyBudget, describeBudget } from "../lib/budget.js";
import { forecastSession, forecastWeekly, describeForecast, explainForecast } from "../lib/forecast.js";
import { renderInsights } from "./insights.js";

// This page serves more than one surface: the toolbar popup; as
// popup.html?view=panel the side panel (or a full tab), which gets the room
// for the dashboard extras; and as ?view=mini a small detached window that
// shows just the pinned limits.
const PARAMS = new URLSearchParams(location.search);
const VIEW = PARAMS.get("view") ?? "popup";
document.documentElement.dataset.view = VIEW;

const SVG_NS = "http://www.w3.org/2000/svg";
const CHART_WIDTH = 320;
const CHART_HEIGHT = 120;

const emptyState = document.getElementById("emptyState");
const loadingState = document.getElementById("loadingState");
const dataState = document.getElementById("dataState");
const errorBanner = document.getElementById("errorBanner");
const srStatus = document.getElementById("srStatus");
const privacyBtn = document.getElementById("privacyBtn");
const shareBtn = document.getElementById("shareBtn");
const shareMenu = document.getElementById("shareMenu");
const shareStatus = document.getElementById("shareStatus");
const snoozeBanner = document.getElementById("snoozeBanner");
const snoozeText = document.getElementById("snoozeText");
const quietBanner = document.getElementById("quietBanner");
const mainEl = document.getElementById("main");
const planBadge = document.getElementById("planBadge");
const demoBadge = document.getElementById("demoBadge");
const lastUpdatedEl = document.getElementById("lastUpdated");
const refreshBtn = document.getElementById("refreshBtn");
const pinnedList = document.getElementById("pinnedList");
const restList = document.getElementById("restList");
const hiddenList = document.getElementById("hiddenList");
const restGroup = document.getElementById("restGroup");
const restDivider = document.getElementById("restDivider");
const restTitle = document.getElementById("restTitle");
const hiddenGroup = document.getElementById("hiddenGroup");
const hiddenNote = document.getElementById("hiddenNote");
const hiddenCount = document.getElementById("hiddenCount");
const sessionMissing = document.getElementById("sessionMissing");
const noWeekly = document.getElementById("noWeekly");
const arrangeBtn = document.getElementById("arrangeBtn");
const bucketRowTemplate = document.getElementById("bucketRowTemplate");
const topChats = document.getElementById("topChats");
const topChatsList = document.getElementById("topChatsList");
const limitHitsEl = document.getElementById("limitHits");
const sidePanelBtn = document.getElementById("sidePanelBtn");
const historySection = document.getElementById("history");
const historyBody = document.getElementById("historyBody");
const historyChart = document.getElementById("historyChart");
const historyLegend = document.getElementById("historyLegend");
const historyRange = document.getElementById("historyRange");
const historyFrom = document.getElementById("historyFrom");
const historyEmpty = document.getElementById("historyEmpty");
const historyRangeButtons = [...document.querySelectorAll("#historyControls [data-range]")];
const historyCompare = document.getElementById("historyCompare");
const historyCompareNote = document.getElementById("historyCompareNote");
const historyMarks = document.getElementById("historyMarks");
const noteForm = document.getElementById("noteForm");
const noteText = document.getElementById("noteText");
const noteWhen = document.getElementById("noteWhen");
const noteList = document.getElementById("noteList");
const insights = document.getElementById("insights");

let latestState = null;
let arranging = false; // the popup's "reorder / pin / hide" mode
let refocus = null; // { id, action } — the tool button to put focus back on after a re-render
let rowSerial = 0; // makes each rendered row's label/description ids unique

/** Says something through the polite live region — for changes a sighted user would simply see. */
function announce(message) {
  // Clearing first makes a repeated message ("Opus moved up" twice) get read again.
  srStatus.textContent = "";
  requestAnimationFrame(() => (srStatus.textContent = message));
}

function severityClass(pct) {
  const severity = severityOf(pct, latestState?.settings);
  return severity === "ok" ? "" : severity;
}

/** A colour the user picked replaces the theme's; anything unset falls back to the stylesheet. */
function applySeverityColors(settings) {
  const style = document.documentElement.style;
  for (const [level, property] of [["ok", "--ok-fill"], ["warn", "--warn"], ["danger", "--danger"]]) {
    const custom = settings.severityColors?.[level];
    if (isHexColor(custom)) style.setProperty(property, custom);
    else style.removeProperty(property);
  }
}

/** "Last message: 3% of session · 2 min ago", or null when there's nothing to say. */
function lastMessageText(messageLog) {
  const last = messageLog.findLast((m) => m.session != null);
  if (!last) return null;
  const approx = last.shared ? "about " : "";
  return `Last message: ${approx}${formatCost(last.session)} of session · ${timeAgo(last.at)}`;
}

/** Where this bucket is heading by its reset, per the forecast setting; null when off or unknowable. */
function bucketForecast(kind, bucket) {
  const { settings, usageLog, latestSnapshot } = latestState;
  if (settings.forecast === "off") return null;
  const options = { mode: settings.forecast };
  return kind === "session"
    ? forecastSession(latestSnapshot, usageLog, options)
    : forecastWeekly(bucket, usageLog, options);
}

/**
 * One bucket row. `group` is where it is being shown ("pinned" | "rest" | "hidden"),
 * `position` its index and group size — both only matter for the arrange tools.
 */
function buildBucketRow(entry, group, position, messageLog) {
  const { id, kind, bucket } = entry;
  const row = bucketRowTemplate.content.firstElementChild.cloneNode(true);
  row.dataset.bucketId = id;
  row.classList.toggle("is-hidden", group === "hidden");

  // "Opus" on its own is ambiguous once it sits above the "Weekly limits" heading.
  const name = kind === "weekly" && group !== "rest" ? `${bucket.label} · weekly` : bucket.label;
  const label = row.querySelector(".usage-label");
  label.textContent = name;
  row.querySelector(".usage-pct").textContent = `${bucket.percentUsed}% used`;

  const fill = row.querySelector(".progress-fill");
  fill.style.width = `${bucket.percentUsed}%`;
  fill.className = `progress-fill ${severityClass(bucket.percentUsed)}`.trim();

  const liveLabel = bucket.resetsAt != null ? formatDuration(Date.now(), bucket.resetsAt) : null;
  const sub = row.querySelector(".usage-sub");
  sub.textContent = `Resets in ${liveLabel ?? bucket.resetsInLabel}`;

  // "Resets in 3 days 6 hr · on course for 84%"
  const forecast = bucketForecast(kind, bucket);
  if (forecast) {
    const phrase = document.createElement("span");
    phrase.className = "forecast";
    phrase.classList.toggle("full", forecast.fullAt != null);
    phrase.textContent = describeForecast(forecast);
    phrase.title = explainForecast(forecast);
    sub.append(" · ", phrase);
  }

  // The bar is the meter: name it after its label, give it a spoken value, and
  // hang the reset time off it as its description.
  const serial = ++rowSerial;
  label.id = `bucket-label-${serial}`;
  sub.id = `bucket-sub-${serial}`;
  const track = row.querySelector(".progress-track");
  track.setAttribute("aria-labelledby", label.id);
  track.setAttribute("aria-describedby", sub.id);
  track.setAttribute("aria-valuenow", String(bucket.percentUsed));
  track.setAttribute("aria-valuetext", `${bucket.percentUsed}% used`);

  const lastMessage = kind === "session" ? lastMessageText(messageLog) : null;
  if (lastMessage) {
    const line = document.createElement("p");
    line.className = "usage-sub";
    line.id = "lastMessage";
    line.textContent = lastMessage;
    row.querySelector(".bucket-tools").before(line);
  }

  const { settings, usageLog } = latestState;
  const budget = kind === "weekly" && settings.weeklyBudget ? weeklyBudget(bucket, usageLog) : null;
  if (budget) {
    const line = document.createElement("p");
    line.className = "usage-sub budget-line";
    line.classList.toggle("over", budget.over >= 0.5);
    line.textContent = describeBudget(budget);
    row.querySelector(".bucket-tools").before(line);
  }

  if (arranging) {
    const tools = row.querySelector(".bucket-tools");
    tools.hidden = false;
    tools.setAttribute("aria-label", `Arrange ${name}`);
    const pinned = group === "pinned";
    const hidden = group === "hidden";
    const set = (action, { text, label, disabled = false, pressed }) => {
      const button = tools.querySelector(`[data-action="${action}"]`);
      if (text) button.textContent = text;
      button.setAttribute("aria-label", label);
      button.title = label;
      button.disabled = disabled;
      if (pressed != null) button.setAttribute("aria-pressed", String(pressed));
    };
    set("up", { label: `Move ${name} up`, disabled: position.index === 0 });
    set("down", { label: `Move ${name} down`, disabled: position.index === position.count - 1 });
    set("pin", {
      text: pinned ? "Unpin" : "Pin",
      label: pinned ? `Unpin ${name}` : `Pin ${name} to the top`,
      disabled: hidden,
      pressed: pinned,
    });
    set("hide", { text: hidden ? "Show" : "Hide", label: hidden ? `Show ${name}` : `Hide ${name}`, pressed: hidden });
  }

  return row;
}

function renderBuckets(snapshot, settings, messageLog) {
  const groups = arrangeBuckets(snapshot, settings.bucketPrefs);
  const fill = (container, group) =>
    container.replaceChildren(
      ...groups[group].map((entry, index) =>
        buildBucketRow(entry, group, { index, count: groups[group].length }, messageLog)
      )
    );

  fill(pinnedList, "pinned");
  fill(restList, "rest");
  fill(hiddenList, "hidden");

  // Say so when the session reading is missing, rather than silently dropping its row.
  sessionMissing.hidden = Boolean(snapshot.session);
  noWeekly.hidden = snapshot.weekly.length > 0;

  // The mini window is the pinned block and nothing else — unless nothing is pinned.
  const pinnedOnly = VIEW === "mini" && groups.pinned.length > 0;
  restGroup.hidden = pinnedOnly || (groups.rest.length === 0 && noWeekly.hidden);
  restDivider.hidden = groups.pinned.length === 0 && sessionMissing.hidden;
  restTitle.textContent = groups.rest.some((entry) => entry.kind === "session") ? "Limits" : "Weekly limits";

  hiddenGroup.hidden = !arranging || groups.hidden.length === 0;
  hiddenNote.hidden = arranging || groups.hidden.length === 0;
  hiddenCount.textContent = `${groups.hidden.length} limit${groups.hidden.length === 1 ? "" : "s"} hidden ·`;

  arrangeBtn.setAttribute("aria-pressed", String(arranging));
  arrangeBtn.classList.toggle("active", arranging);

  if (refocus) {
    document.querySelector(`[data-bucket-id="${CSS.escape(refocus.id)}"] [data-action="${refocus.action}"]`)?.focus();
    refocus = null;
  }
}

/** Arrange-mode buttons: every one of them is "change bucketPrefs, save, let the storage listener redraw". */
async function onBucketTool(event) {
  const button = event.target.closest(".tool-btn");
  const id = button?.closest("[data-bucket-id]")?.dataset.bucketId;
  if (!id || !latestState?.latestSnapshot) return;

  const prefs = latestState.settings.bucketPrefs;
  const action = button.dataset.action;
  const next =
    action === "up"
      ? moveBucket(latestState.latestSnapshot, prefs, id, -1)
      : action === "down"
        ? moveBucket(latestState.latestSnapshot, prefs, id, 1)
        : action === "pin"
          ? togglePinned(prefs, id)
          : toggleHidden(prefs, id);

  const name = button.closest("[data-bucket-id]").querySelector(".usage-label").textContent;
  const wasOn = button.getAttribute("aria-pressed") === "true";
  announce(
    action === "up"
      ? `${name} moved up`
      : action === "down"
        ? `${name} moved down`
        : action === "pin"
          ? `${name} ${wasOn ? "unpinned" : "pinned to the top"}`
          : `${name} ${wasOn ? "shown" : "hidden"}`
  );

  refocus = { id, action };
  await setSettings({ bucketPrefs: next });
}

/** The extra-usage row: spend against the monthly cap, shown only where the account has the feature switched on. */
function renderExtraUsage({ extraUsage, extraUsageLog }) {
  const section = document.getElementById("extraUsage");
  section.hidden = !extraUsage?.enabled;
  if (section.hidden) return;

  const { amount, detail } = describeExtraUsage(extraUsage, spentToday(extraUsageLog, extraUsage));
  document.getElementById("extraUsageAmount").textContent = amount;
  document.getElementById("extraUsageDetail").textContent = detail;

  // With no cap there is nothing to be a share of, so the bar stays away.
  const capped = extraUsage.percentUsed != null;
  const track = document.getElementById("extraUsageTrack");
  track.hidden = !capped;
  if (!capped) return;
  track.setAttribute("aria-valuenow", String(extraUsage.percentUsed));
  track.setAttribute("aria-valuetext", `${amount} spent`);
  const fill = document.getElementById("extraUsageFill");
  fill.style.width = `${extraUsage.percentUsed}%`;
  fill.className = `progress-fill ${severityClass(extraUsage.percentUsed)}`.trim();
}

/**
 * The organisations followed alongside the main one, as a table: a row per
 * limit, a column per organisation. Shown only when there is more than one.
 */
function renderOrgs({ latestSnapshot, orgCache, orgSnapshots }) {
  const section = document.getElementById("orgCompare");
  section.hidden = orgSnapshots.length === 0;
  if (section.hidden) return;

  const table = compareOrgs({ name: orgCache?.orgName || "Main organisation", snapshot: latestSnapshot }, orgSnapshots);
  const cellOf = (tag, text, props = {}) => Object.assign(document.createElement(tag), { textContent: text, ...props });

  const head = document.createElement("tr");
  head.append(
    cellOf("td", ""),
    ...table.columns.map((column) => {
      const th = cellOf("th", column.name, { scope: "col", title: column.main ? `${column.name} — the main organisation` : column.name });
      th.classList.toggle("main", column.main);
      return th;
    })
  );

  const rows = table.rows.map((row) => {
    const tr = document.createElement("tr");
    tr.append(
      cellOf("th", row.label, { scope: "row" }),
      ...row.cells.map((cell) => {
        // No figure: this organisation has no such limit, or couldn't be read at all.
        if (!cell) return cellOf("td", "–", { className: "none" });
        const td = cellOf("td", `${cell.percent}%`, { className: `org-pct ${severityClass(cell.percent)}`.trim() });
        const resetsIn = formatDuration(Date.now(), cell.resetsAt);
        if (resetsIn) td.title = `Resets in ${resetsIn}`;
        const bar = document.createElement("span");
        bar.className = "org-bar";
        bar.style.width = `${cell.percent}%`;
        td.append(bar);
        return td;
      })
    );
    return tr;
  });

  document.getElementById("orgTable").replaceChildren(head, ...rows);

  const failed = table.columns.filter((column) => column.error);
  const note = document.getElementById("orgCompareNote");
  note.hidden = failed.length === 0;
  note.textContent = `Couldn't read ${failed.map((column) => column.name).join(", ")} just now.`;
}

/**
 * The Claude Code section: what its local logs add up to for this session,
 * today and the week, priced at API rates. Shown only when switched on.
 */
function renderClaudeCode({ settings, claudeCode, claudeCodeStatus }) {
  const section = document.getElementById("claudeCode");
  section.hidden = !settings.claudeCode;
  if (section.hidden) return;

  const totals = document.getElementById("claudeCodeTotals");
  const note = document.getElementById("claudeCodeNote");
  const rows = claudeCode
    ? [
        ["This session", claudeCode.session.from != null ? claudeCode.session : null],
        ["Today", claudeCode.today],
        ["Last 7 days", claudeCode.week],
      ]
    : [];

  totals.replaceChildren(
    ...rows.flatMap(([label, total]) => {
      const term = document.createElement("dt");
      term.textContent = label;
      const value = document.createElement("dd");
      value.textContent = total ? `${formatDollars(total.cost)} · ${formatTokens(total.tokens)} tokens` : "no session open";
      return [term, value];
    })
  );

  const failed = claudeCodeStatus && !claudeCodeStatus.ok;
  note.classList.toggle("problem", Boolean(failed));
  note.textContent = failed
    ? `${claudeCode ? "Showing the last figures. " : ""}Can't reach the companion — see Claude Code in Options.`
    : claudeCode
      ? `From Claude Code's logs on this computer · ${claudeCodeStatus?.live ? "live" : timeAgo(claudeCode.generatedAt)}`
      : "Waiting for the companion…";
}

function renderTopChats(messageLog) {
  const ranked = rankConversations(messageLog, { limit: 5 });
  topChats.hidden = ranked.length === 0;

  topChatsList.replaceChildren(
    ...ranked.map((chat) => {
      const link = document.createElement("a");
      link.href = `https://claude.ai/chat/${chat.conversationId}`;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = chat.title ?? "Untitled chat";
      link.title = `Last message ${timeAgo(chat.lastAt)}`;

      const cost = document.createElement("span");
      cost.className = "chat-cost";
      cost.textContent = `${chat.approx ? "~" : ""}${chat.session}% · ${chat.messages} msg${chat.messages === 1 ? "" : "s"}`;

      const item = document.createElement("li");
      item.append(link, cost);
      return item;
    })
  );
}

function renderLimitHits(limitHits) {
  const { last7Days, last } = summarizeLimitHits(limitHits);
  limitHitsEl.hidden = last7Days === 0;
  if (last7Days === 0) return;

  const which = claimLabel(last.claim);
  limitHitsEl.textContent =
    `Limit reached ${last7Days}× in the last 7 days · last ${timeAgo(last.lastAt)}` + (which ? ` (${which})` : "");
  limitHitsEl.title =
    last.attempts > 1
      ? `${last.attempts} messages were sent into that lockout.`
      : last.attempts === 0
        ? "Seen at 100% when usage was refreshed; no message was refused in this browser."
        : "Detected from claude.ai's response.";
}

function svgEl(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  return node;
}

// The chart's longer ranges are drawn from the archive (lib/archive.js), which
// has to be asked for. Until it answers — and wherever there is no IndexedDB —
// the hourly log stands in; the answer is kept until a newer reading or another
// range needs a fresh one.
let archived = { key: "", chart: null };
let archiveAsked = "";
let shownState = null;

function archiveChart({ settings, orgCache, latestSnapshot }) {
  if (settings.demoMode) return null; // made-up numbers were never archived
  const orgId = orgCache?.orgId ?? "";
  const key = `${settings.chartRange}|${orgId}`;
  const asked = `${key}|${latestSnapshot?.fetchedAt ?? 0}`;
  if (archiveAsked !== asked) {
    archiveAsked = asked;
    const to = Date.now();
    const from = ARCHIVE_RANGES[settings.chartRange] ? to - ARCHIVE_RANGES[settings.chartRange] : 0;
    readArchive(orgId, from, to)
      .then((records) => {
        if (archiveAsked !== asked) return;
        // The reading that prompted this may not have been filed yet.
        if (latestSnapshot && !(records.at(-1)?.t >= latestSnapshot.fetchedAt)) records.push(toRecord(latestSnapshot, orgId));
        archived = { key, chart: archiveSeries(records, { from, to }) };
        if (shownState) renderHistory(shownState);
      })
      .catch((error) => console.warn("[ClaudeMeter] could not read the archive", error));
  }
  return archived.key === key ? archived.chart : null;
}

function renderHistory(state) {
  const { history, usageLog, settings, annotations, spikes, claudeCode } = state;
  historySection.hidden = VIEW !== "panel";
  if (historySection.hidden) return;
  shownState = state;

  const range = historyRangeButtons.some((button) => button.dataset.range === settings.chartRange) ? settings.chartRange : "day";
  const week = range === "week";
  const long = range in ARCHIVE_RANGES;
  let chart = week ? weekSeries(usageLog) : chartSeries(history);
  if (long) {
    const fromArchive = archiveChart(state);
    chart = fromArchive?.series.some((s) => s.points.length >= 2)
      ? fromArchive
      : weekSeries(usageLog, { windowMs: ARCHIVE_RANGES[range] ?? Date.now() - (usageLog[0]?.t ?? Date.now()) });
  }
  const drawable = chart.series.filter((s) => s.points.length >= 2);
  const box = { from: chart.from, to: chart.to, width: CHART_WIDTH, height: CHART_HEIGHT };
  // Raw readings are joined up; hourly and thinned points only where nothing is missing between them.
  const gapMs = range === "day" ? Infinity : Math.max(LOG_GAP_MS, 3 * (chart.stepMs ?? 0));
  // The same stretch one week earlier, moved forward onto this axis. Not for the longer ranges: the log is eight weeks deep.
  const earlier = settings.chartCompare && !long ? logSeries(usageLog, { ...box, shiftMs: WEEK_WINDOW_MS }) : null;
  const earlierOf = (series) => earlier?.series.find((s) => s.id === series.id && s.points.length >= 2);

  for (const button of historyRangeButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.range === range));
  }
  historyCompare.checked = settings.chartCompare;
  historyCompare.closest("label").hidden = long;

  historyEmpty.hidden = drawable.length > 0;
  historyBody.hidden = drawable.length === 0;
  historyRange.textContent = drawable.length > 0 ? `last ${formatDuration(chart.from, chart.to)}` : "";
  historyFrom.textContent = timeAgo(chart.from);
  historyChart.setAttribute("aria-label", describeChart({ series: drawable }, earlier));
  if (settings.claudeCode && claudeCode?.buckets) {
    // Said in the chart's description too: the bars carry no text of their own for a screen reader.
    const inView = claudeCodeBars(claudeCode.buckets, chart, BUCKET_MS).total;
    historyChart.setAttribute(
      "aria-label",
      `${historyChart.getAttribute("aria-label")} Claude Code used about ${formatDollars(inView)} at API prices over the same span.`
    );
  }

  const marks = drawable.length > 0 ? placeAnnotations(annotations, chart) : [];
  // Spikes sit on the same axis as notes, so the same placing works for them.
  const jumps = drawable.length > 0 ? placeAnnotations(spikes, chart) : [];

  // Stretches in which usage rose with nothing sent from this browser.
  // Over a year an hour is thinner than a hairline, so the longest ranges go without.
  const away = drawable.length > 0 && !["year", "all"].includes(range) ? elsewhereSpans(chart, range === "day" ? { history } : { usageLog }) : [];
  const xOf = (t) => ((t - chart.from) / Math.max(1, chart.to - chart.from)) * CHART_WIDTH;

  // Claude Code's activity as bars along the foot of the chart: quarter-hours over a day, hours over a week, days beyond.
  const code =
    drawable.length > 0 && settings.claudeCode && claudeCode?.buckets
      ? claudeCodeBars(claudeCode.buckets, chart, long ? 24 * 60 * 60 * 1000 : week ? 60 * 60 * 1000 : BUCKET_MS)
      : null;
  const codeBars = (code?.bars ?? []).map((bar) => {
    const left = Math.max(0, xOf(bar.t));
    const height = bar.share * CLAUDE_CODE_HEIGHT * CHART_HEIGHT;
    const rect = svgEl("rect", {
      class: "cc-bar",
      x: left,
      width: Math.max(0.4, Math.min(CHART_WIDTH, xOf(bar.t + code.stepMs)) - left),
      y: CHART_HEIGHT - height,
      height,
    });
    const tip = svgEl("title", {});
    tip.textContent = `Claude Code · ${formatMoment(bar.t)} · ${formatDollars(bar.cost)}`;
    rect.append(tip);
    return rect;
  });

  historyChart.replaceChildren(
    ...away.map(([from, to]) =>
      svgEl("rect", { class: "away-band", x: xOf(from), width: Math.max(0.5, xOf(to) - xOf(from)), y: 0, height: CHART_HEIGHT })
    ),
    ...codeBars,
    // Gridlines at 0 / 50 / 100%.
    ...[0, 0.5, 1].map((f) =>
      svgEl("line", { class: "grid", x1: 0, x2: CHART_WIDTH, y1: f * CHART_HEIGHT, y2: f * CHART_HEIGHT })
    ),
    // A rule down the chart at each note, and at each sudden jump.
    ...marks.map((mark) =>
      svgEl("line", { class: "note-rule", x1: mark.x * CHART_WIDTH, x2: mark.x * CHART_WIDTH, y1: 0, y2: CHART_HEIGHT })
    ),
    ...jumps.map((jump) =>
      svgEl("line", { class: "note-rule spike", x1: jump.x * CHART_WIDTH, x2: jump.x * CHART_WIDTH, y1: 0, y2: CHART_HEIGHT })
    ),
    // Last week's lines go underneath this week's.
    ...drawable.flatMap((series, index) => {
      const before = earlierOf(series);
      const d = before && linePath(before.points, { ...box, gapMs: LOG_GAP_MS });
      return before ? [svgEl("path", { class: `series compare series-${index % 5}`, d })] : [];
    }),
    ...drawable.map((series, index) =>
      svgEl("path", {
        class: `series series-${index % 5}`,
        d: linePath(series.points, { ...box, gapMs }),
      })
    )
  );

  historyLegend.replaceChildren(
    ...drawable.map((series, index) => {
      const swatch = document.createElement("span");
      swatch.className = `swatch series-${index % 5}`;
      const before = earlierOf(series)?.points.at(-1);
      const item = document.createElement("li");
      item.append(swatch, `${series.label} · ${series.latest ?? series.points.at(-1).pct}%` + (before ? ` (was ${before.pct}%)` : ""));
      return item;
    })
  );
  if (codeBars.length > 0) {
    const swatch = document.createElement("span");
    swatch.className = "swatch code";
    const item = document.createElement("li");
    item.title = "Claude Code activity from its logs, in API-equivalent dollars. Drawn to its own scale: the bars are not percentages.";
    item.append(swatch, `Claude Code · ${formatDollars(code.total)}`);
    historyLegend.append(item);
  }
  if (away.length > 0) {
    const swatch = document.createElement("span");
    swatch.className = "swatch away";
    const item = document.createElement("li");
    item.title = "Usage rose here while nothing was being sent from this browser.";
    item.append(swatch, "used elsewhere");
    historyLegend.append(item);
  }

  renderNotes(annotations, marks, jumps);

  const compared = drawable.some(earlierOf);
  historyCompareNote.hidden = !settings.chartCompare || long;
  historyCompareNote.textContent = compared
    ? "Dashed: the same stretch a week earlier. \"Was\" is where each limit stood at this point last week."
    : "Nothing on record from a week earlier yet.";
}

/**
 * The flags over the chart and the list under it. Every note is listed, newest
 * first, so any of them can be removed; only those on the chart get a number.
 */
function renderNotes(annotations, marks, jumps) {
  // The flags are HTML laid over the chart: text inside the stretched SVG would be stretched with it.
  const flag = (x, text, title, className) => {
    const node = document.createElement("span");
    node.className = className;
    node.textContent = text;
    node.title = title;
    // Kept wholly inside the chart: something that happened just now sits at the very right edge.
    node.style.left = `clamp(8px, ${(x * 100).toFixed(2)}%, calc(100% - 8px))`;
    return node;
  };
  historyMarks.replaceChildren(
    ...marks.map((mark) => flag(mark.x, mark.number, `${formatMoment(mark.at)} — ${mark.text}`, "note-flag")),
    // Spikes hang from the bottom edge, so a note at the same moment stays readable.
    ...jumps.map((jump) =>
      flag(jump.x, "\u2191", `${formatMoment(jump.at)} — ${jump.label} ${describeSpike(jump)}`, "note-flag spike")
    )
  );

  const numberOf = new Map(marks.map((mark) => [mark.id, mark.number]));
  noteList.replaceChildren(
    ...[...annotations].reverse().map((note) => {
      const number = document.createElement("span");
      number.className = "note-number";
      number.textContent = numberOf.get(note.id) ?? "";
      number.setAttribute("aria-hidden", "true");

      const when = document.createElement("time");
      when.dateTime = new Date(note.at).toISOString();
      when.textContent = formatMoment(note.at);

      const text = document.createElement("span");
      text.className = "note-text";
      text.dataset.noI18n = ""; // the user's own words: never run through the translator
      text.textContent = note.text;

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "link-btn";
      remove.dataset.removeNote = note.id;
      remove.textContent = "Remove";
      remove.setAttribute("aria-label", `Remove note: ${note.text}`);

      const item = document.createElement("li");
      item.classList.toggle("off-chart", !numberOf.has(note.id));
      item.append(number, when, text, remove);
      return item;
    })
  );
}

function render(state) {
  latestState = state;
  const { latestSnapshot, settings, lastError, messageLog, limitHits, history, snoozeUntil } = state;

  applyTheme(settings);
  applySeverityColors(settings);

  demoBadge.hidden = !(settings.demoMode && settings.demoLabel);
  document.documentElement.dataset.privacy = settings.privacyMode ? "on" : "off";
  privacyBtn.setAttribute("aria-pressed", String(settings.privacyMode));
  privacyBtn.classList.toggle("active", settings.privacyMode);

  const hasData = Boolean(latestSnapshot);
  emptyState.hidden = hasData;
  loadingState.hidden = true;
  dataState.hidden = !hasData;

  if (!hasData) {
    lastUpdatedEl.textContent = "";
    return;
  }

  if (latestSnapshot.planTier) {
    planBadge.hidden = false;
    planBadge.textContent = latestSnapshot.planTier;
  } else {
    planBadge.hidden = true;
  }

  snoozeBanner.hidden = !isSnoozed(snoozeUntil);
  snoozeText.textContent = `Alerts snoozed until ${formatClock(snoozeUntil)}`;

  // Quiet hours only matter to someone who has alerts on, and a snooze already says "silent".
  const quiet = settings.notificationsEnabled && snoozeBanner.hidden && isQuiet(settings.quietHours);
  const quietEnd = quiet ? quietUntil(settings.quietHours) : null;
  quietBanner.hidden = !quiet;
  quietBanner.textContent = quietEnd ? `Quiet hours: alerts are silent until ${formatClock(quietEnd)}` : "Quiet hours: alerts are silent";

  renderBuckets(latestSnapshot, settings, settings.messageCost ? messageLog : []);
  renderExtraUsage(state);
  renderOrgs(state);
  renderClaudeCode(state);
  renderTopChats(settings.messageCost ? messageLog : []);
  renderLimitHits(limitHits);
  renderHistory(state);
  insights.hidden = VIEW !== "panel";
  if (!insights.hidden) renderInsights(state);

  lastUpdatedEl.textContent = `Last updated: ${timeAgo(latestSnapshot.fetchedAt)}`;
  // Hovering says how often readings are being taken just now, and why.
  lastUpdatedEl.title = settings.adaptiveRefresh && !settings.demoMode ? describePlan(state.refreshPace) : "";

  if (VIEW === "mini") {
    // The window title is what shows in the task switcher, so put the number there.
    const pct = settings.privacyMode ? null : latestSnapshot.session?.percentUsed;
    document.title = pct != null ? `${pct}% · ClaudeMeter` : "ClaudeMeter";
    fitMiniWindow();
  }

  const errorIsNewer = lastError && lastError.timestamp > latestSnapshot.fetchedAt;
  if (errorIsNewer) {
    errorBanner.hidden = false;
    const why = document.createElement("a");
    why.href = chrome.runtime.getURL("src/health/health.html");
    why.target = "_blank";
    why.textContent = "Why?";
    errorBanner.replaceChildren(`Couldn't refresh — showing data from ${timeAgo(latestSnapshot.fetchedAt)}. `, why);
  } else {
    errorBanner.hidden = true;
  }
}

let miniFitted = PARAMS.get("fit") !== "1"; // only a first-ever mini window sizes itself

/** Shrink or grow the mini window to its content, once, so it opens without dead space or a scrollbar. */
async function fitMiniWindow() {
  if (miniFitted) return;
  miniFitted = true;
  const frame = window.outerHeight - window.innerHeight;
  const height = Math.ceil(document.body.getBoundingClientRect().height) + frame;
  try {
    const win = await chrome.windows.getCurrent();
    if (Math.abs(win.height - height) > 4) await chrome.windows.update(win.id, { height });
  } catch (err) {
    // Chrome refuses sizes that would push the window off-screen; the default size is fine then.
    console.warn("[ClaudeMeter] could not fit the mini window", err);
  }
}

async function loadAndRender() {
  const state = await getAll();
  render(state);
  return state;
}

async function refresh({ silent } = {}) {
  if (!silent) {
    refreshBtn.classList.add("spinning");
    refreshBtn.setAttribute("aria-busy", "true");
  } else if (!latestState?.latestSnapshot) {
    loadingState.hidden = false;
    emptyState.hidden = true;
    dataState.hidden = true;
    mainEl.setAttribute("aria-busy", "true");
  }

  let result = null;
  try {
    result = await chrome.runtime.sendMessage({ type: "CLAUDEMETER_REFRESH" });
  } catch (err) {
    console.warn("[ClaudeMeter] refresh message failed", err);
  }

  const state = await loadAndRender();
  refreshBtn.classList.remove("spinning");
  refreshBtn.removeAttribute("aria-busy");
  mainEl.removeAttribute("aria-busy");

  // Only a refresh the user asked for gets announced; the quiet one on open would just be noise.
  if (!silent) {
    const pct = state.latestSnapshot?.session?.percentUsed;
    announce(
      result?.ok
        ? `Usage updated.${pct != null ? ` Session ${pct}% used.` : ""}`
        : "Couldn't refresh usage. Showing the last reading."
    );
  }
}

refreshBtn.addEventListener("click", () => refresh({ silent: false }));

document.getElementById("openClaudeBtn").addEventListener("click", () => {
  chrome.tabs.create({ url: "https://claude.ai" });
});

function setArranging(on) {
  arranging = on;
  if (latestState) render(latestState);
  announce(on ? "Arranging limits. Each limit now has move, pin and hide buttons." : "Done arranging.");
}

arrangeBtn.addEventListener("click", () => setArranging(!arranging));
document.getElementById("showHiddenBtn").addEventListener("click", () => {
  setArranging(true);
  arrangeBtn.focus();
});
dataState.addEventListener("click", onBucketTool);

// ------------------------------------------------------------------ share --

function setShareMenuOpen(open) {
  shareMenu.hidden = !open;
  shareBtn.setAttribute("aria-expanded", String(open));
  shareBtn.classList.toggle("active", open);
  if (open) {
    shareStatus.textContent = "";
    shareMenu.querySelector("button").focus();
  }
}

/** Draws the card in the popup's current colours and returns it as a PNG blob. */
function renderShareImage() {
  const { latestSnapshot, settings } = latestState;
  const rows = shareRows(latestSnapshot, settings.bucketPrefs);
  const styles = getComputedStyle(document.documentElement);
  const token = (name) => styles.getPropertyValue(name).trim();
  const fills = { ok: token("--ok-fill") || token("--accent"), warn: token("--warn"), danger: token("--danger") };

  const scale = 2;
  const { width, height } = shareCardSize(rows.length);
  // OffscreenCanvas, not a <canvas>: HTMLCanvasElement.toBlob() waits for an idle
  // period and can take over a second when the window isn't being painted.
  const canvas = new OffscreenCanvas(width * scale, height * scale);
  drawShareCard(canvas.getContext("2d"), {
    rows,
    scale,
    palette: {
      bg: token("--bg"),
      border: token("--border"),
      text: token("--text"),
      muted: token("--muted"),
      track: token("--track"),
    },
    fillFor: (pct) => fills[severityOf(pct, settings)],
  });
  return canvas.convertToBlob({ type: "image/png" });
}

/** Hands the browser a file to save. */
function download(blob, filename) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}

async function share(kind) {
  const { latestSnapshot, settings } = latestState;
  if (kind === "calendar") {
    const calendar = buildResetCalendar(latestSnapshot, { reminderMinutes: settings.calendarReminder });
    if (!calendar) return "No weekly reset time is known yet.";
    download(new Blob([calendar], { type: "text/calendar;charset=utf-8" }), CALENDAR_FILENAME);
    return "Calendar file saved. Open it to add the weekly reset.";
  }
  if (kind === "text") {
    await navigator.clipboard.writeText(buildShareText(latestSnapshot, { bucketPrefs: settings.bucketPrefs }));
    return "Summary copied as text.";
  }

  const image = await renderShareImage();
  if (kind === "image") {
    await navigator.clipboard.write([new ClipboardItem({ [image.type]: image })]);
    return "Summary copied as an image.";
  }

  download(image, `claudemeter-usage-${new Date().toISOString().slice(0, 10)}.png`);
  return "Image saved to your downloads.";
}

shareBtn.addEventListener("click", () => setShareMenuOpen(shareMenu.hidden));

shareMenu.addEventListener("click", async (event) => {
  const kind = event.target.closest("[data-share]")?.dataset.share;
  if (!kind || !latestState?.latestSnapshot) return;

  let message;
  try {
    message = await share(kind);
  } catch (err) {
    console.warn("[ClaudeMeter] share failed", err);
    // The clipboard can refuse (no focus, blocked by policy); saving the file always works.
    message = "Couldn't copy. Try Save image instead.";
  }
  shareStatus.textContent = message;
  announce(message);
});

// Click elsewhere, or Escape, puts the menu away and hands focus back to its button.
document.addEventListener("pointerdown", (event) => {
  if (!shareMenu.hidden && !event.target.closest(".share")) setShareMenuOpen(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !shareMenu.hidden) {
    event.preventDefault();
    setShareMenuOpen(false);
    shareBtn.focus();
  }
});

privacyBtn.addEventListener("click", async () => {
  const { privacyMode } = await setSettings({ privacyMode: !latestState?.settings.privacyMode });
  announce(privacyMode ? "Privacy mode on. Numbers are hidden on screen." : "Privacy mode off.");
});

document.getElementById("resumeBtn").addEventListener("click", async () => {
  await setSnoozeUntil(0);
  announce("Alerts resumed.");
});

document.getElementById("miniBtn").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "CLAUDEMETER_OPEN_MINI" });
  // The toolbar popup would only sit on top of the window it just opened.
  if (VIEW === "popup") window.close();
});

document.getElementById("settingsLink").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

// sidePanel.open() has to run inside the click itself — any await before it
// drops the user gesture — so look the window id up ahead of time.
let hostWindowId = null;
if (VIEW === "popup" && (chrome.sidePanel?.open || chrome.sidebarAction?.open)) {
  sidePanelBtn.hidden = false;
  chrome.windows.getCurrent().then((win) => (hostWindowId = win.id));
}

sidePanelBtn.addEventListener("click", () => {
  if (hostWindowId == null) return;
  // Chromium has a side panel; Firefox has a sidebar that shows the same page.
  const opening = chrome.sidePanel?.open ? chrome.sidePanel.open({ windowId: hostWindowId }) : chrome.sidebarAction.open();
  opening.then(() => window.close()).catch((err) => console.warn("[ClaudeMeter] could not open the side panel", err));
});

// Teach the shortcut where the button is: "Refresh now (Alt+Shift+R)".
chrome.commands?.getAll().then((commands) => {
  const shortcut = commands.find((command) => command.name === "refresh-usage")?.shortcut;
  if (shortcut) refreshBtn.title = `Refresh now (${shortcut})`;
});

for (const button of historyRangeButtons) {
  button.addEventListener("click", () => setSettings({ chartRange: button.dataset.range }));
}
historyCompare.addEventListener("change", () => setSettings({ chartCompare: historyCompare.checked }));

noteForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const added = await addNote(noteText.value, parseWhen(noteWhen.value));
  if (!added) return noteText.focus();
  announce(`Note added: ${noteText.value.trim()}`);
  noteForm.reset();
});

noteList.addEventListener("click", async (event) => {
  const id = event.target.closest("[data-remove-note]")?.dataset.removeNote;
  if (!id) return;
  await removeNote(id);
  announce("Note removed.");
  noteText.focus(); // the button that had focus is gone
});

// "…/popup.html?view=panel#history" (e.g. opened in a tab) lands on the chart.
if (location.hash === "#history") {
  requestAnimationFrame(() => historySection.scrollIntoView());
}

onStorageChanged((changes) => {
  const watched = [
    "latestSnapshot",
    "settings",
    "lastError",
    "messageLog",
    "limitHits",
    "snoozeUntil",
    "demoState",
    "annotations",
    "spikes",
    "extraUsage",
    "claudeCode",
    "claudeCodeStatus",
    "devices",
    "apiSpend",
    "apiSpendStatus",
    "orgSnapshots",
    "orgCache",
  ];
  if (watched.some((key) => key in changes)) {
    loadAndRender();
  }
});

onSystemThemeChange(() => {
  if (latestState) applyTheme(latestState.settings);
});

// Keep "Last updated: X ago" fresh without a full re-fetch.
setInterval(() => {
  if (latestState?.latestSnapshot) render(latestState);
}, 30_000);

// Translate the page before it first draws, so it doesn't flash English; and again from scratch if the language changes.
let pageLanguage = null;
const translated = getAll({ logs: false }).then(async ({ settings }) => {
  pageLanguage = settings.language;
  await localizePage(settings);
});
onStorageChanged((changes) => {
  if (changes.settings && pageLanguage != null && changes.settings.newValue?.language !== pageLanguage) location.reload();
});

translated.then(loadAndRender).then(() => {
  // Quietly refresh in the background every time the popup opens, so
  // numbers stay current without the user clicking anything.
  refresh({ silent: true });
});
