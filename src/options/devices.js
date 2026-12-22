// Options > Your other computers: the folder they share, this one's name in it, and who else is there.

import { getAll, setSettings } from "../lib/storage.js";
import { MAX_DEVICE_NAME, cleanDeviceName, otherAccount, platformName } from "../lib/devices.js";
import { timeAgo } from "../lib/time-format.js";

const $ = (id) => document.getElementById(id);

function peerRow(peer, account) {
  const facts = [
    peer.here ? "this computer, another browser" : platformName(peer.platform),
    `updated ${timeAgo(peer.writtenAt)}`,
    otherAccount(peer, account) ? "on a different claude.ai account, so not counted" : "",
  ].filter(Boolean);
  const row = document.createElement("li");
  row.append(Object.assign(document.createElement("strong"), { textContent: peer.name }), ` · ${facts.join(" · ")}`);
  return row;
}

/** What to say under the fields: what is wrong, what is still missing, or that it works. */
function statusOf({ settings, claudeCodeStatus, devices }) {
  if (settings.demoMode) return ["Demo mode is on, so the other computer is made up and nothing is shared.", false];
  if (!claudeCodeStatus) return ["Asking the companion…", false];
  if (!claudeCodeStatus.ok) return ["The companion has to be running for this: see Claude Code above.", true];
  if (!devices) return ["Waiting for the companion. If this stays, restart the browser so that it starts the new version.", false];
  if (devices.problem) return [devices.problem.text, devices.problem.code !== "no-folder"];
  const sharing = `Sharing as "${devices.name}".`;
  if (devices.peers.length > 0) return [sharing, false];
  return [`${sharing} No other computer is in the folder yet: set this up there too, then give the folder a few minutes to sync.`, false];
}

export async function renderDevices() {
  const state = await getAll({ logs: false });
  const { settings, devices } = state;
  $("deviceSyncToggle").checked = settings.deviceSync;
  $("deviceSyncToggle").disabled = !settings.claudeCode;
  $("deviceSyncRow").classList.toggle("disabled", !settings.claudeCode);
  $("deviceSetup").hidden = !(settings.claudeCode && settings.deviceSync);
  if ($("deviceSetup").hidden) return;

  // Not under the user's fingers: figures arrive every few seconds while Claude Code works.
  for (const [id, value] of [["deviceFolderInput", settings.deviceFolder], ["deviceNameInput", settings.deviceName]]) {
    if (document.activeElement !== $(id)) $(id).value = value;
  }
  $("deviceNameInput").placeholder = devices?.name ?? "";
  $("deviceNamesToggle").checked = settings.deviceNames;
  $("deviceFolders").replaceChildren(...(devices?.suggestions ?? []).map((value) => Object.assign(document.createElement("option"), { value })));

  const [text, problem] = statusOf(state);
  $("deviceStatus").textContent = text;
  $("deviceStatus").classList.toggle("problem", problem);
  $("deviceList").replaceChildren(...(devices?.peers ?? []).map((peer) => peerRow(peer, devices.account)));
}

$("deviceNameInput").maxLength = MAX_DEVICE_NAME;

const save = (id, read) =>
  $(id).addEventListener("change", async () => {
    await setSettings(read($(id)));
    renderDevices();
  });
save("deviceSyncToggle", (input) => ({ deviceSync: input.checked }));
save("deviceFolderInput", (input) => ({ deviceFolder: input.value.trim() }));
save("deviceNameInput", (input) => ({ deviceName: cleanDeviceName(input.value) }));
save("deviceNamesToggle", (input) => ({ deviceNames: input.checked }));
