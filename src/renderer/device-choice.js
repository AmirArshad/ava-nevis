/**
 * The microphone and the desktop audio source that the person chose. Windows and macOS know a device only by its
 * place in a list that moves when another one comes or goes, so the name is kept beside the ID.
 */

const DEVICE_CHOICES = {
  mic: { idKey: 'micId', deviceKey: 'micDevice', missing: 'Your selected microphone wasn’t found. Choose another one.' },
  desktop: { idKey: 'desktopId', deviceKey: 'desktopDevice', missing: 'Your selected desktop audio source wasn’t found. Choose another one.' },
};

/** The chosen devices that the newest list does not have, by their name in DEVICE_CHOICES. */
const missingDevices = new Set();
/** The newest request for a device list. An answer to an older one is dropped. */
let deviceListRequest = 0;
/** The newest one that a start made. */
let startDeviceListRequest = 0;
/** How long a second attempt waits for its list. */
const RETRY_DEVICE_LIST_MS = 5000;

function getDeviceSelect(kind) {
  return kind === 'mic' ? micSelect : desktopSelect;
}

/** The device that a list shows as chosen: `{ id, name, hostApi }`, with an empty `id` when none is. */
function readShownDevice(kind) {
  const select = getDeviceSelect(kind);
  const id = toOpaqueDeviceId(select.value);
  const option = Array.from(select.options || []).find((item) => id !== '' && toOpaqueDeviceId(item.value) === id);
  return { id, name: option?.dataset?.deviceName || '', hostApi: option?.dataset?.hostApi || '' };
}

function renderMissingDevices() {
  setRecordCardLine('devices', Object.keys(DEVICE_CHOICES)
    .filter((kind) => missingDevices.has(kind)).map((kind) => DEVICE_CHOICES[kind].missing).join(' '));
}

/** Keeps what the person has just chosen in a list. */
function saveDeviceChoice(kind) {
  const { idKey, deviceKey } = DEVICE_CHOICES[kind];
  const device = readShownDevice(kind);
  dropDeviceListOfStart();
  saveSettings({ [idKey]: device.id, [deviceKey]: device.id ? device : null });
  missingDevices.delete(kind);
  renderMissingDevices();
}

/**
 * Chooses again in a list that was filled anew. `shown` is what the list showed before a start: only that device
 * may be recorded, so nothing takes its place. Otherwise the saved choice counts, and the default without one.
 */
function restoreDeviceChoice(kind, resolve, shown = null) {
  const { idKey, deviceKey } = DEVICE_CHOICES[kind];
  const settings = loadSettings();
  const select = getDeviceSelect(kind);
  // Nothing was shown because the saved device was missing. It may be back.
  if (shown?.id === '' && toOpaqueDeviceId(settings[idKey]) !== '') shown = null;
  const wanted = shown || { id: settings[idKey], ...settings[deviceKey] };
  // An ID that another version saved meanwhile does not belong to the name beside it.
  const savedId = shown ? shown.id : settings[idKey];
  const savedDevice = toOpaqueDeviceId(wanted.id) === toOpaqueDeviceId(savedId) ? wanted : null;
  select.value = resolve({ savedId, savedDevice });
  syncDeviceSelectTitle(select);

  const device = readShownDevice(kind);
  const wasChosen = toOpaqueDeviceId(savedId) !== '';
  if (wasChosen && !device.id) missingDevices.add(kind);
  else missingDevices.delete(kind);
  // A default is not saved, so it goes on following the system.
  if (device.id && toOpaqueDeviceId(settings[idKey]) !== '' && JSON.stringify([settings[idKey], settings[deviceKey]]) !== JSON.stringify([device.id, device])) {
    saveSettings({ [idKey]: device.id, [deviceKey]: device });
  }
}

/** Fills both lists and chooses in them. Before a start (`shown`) a list that came back empty is left as it is. */
function showDeviceLists({ inputs, loopbacks, defaults }, hostFamily, shown = null) {
  const desktops = decorateDesktopDevices(loopbacks, hostFamily);
  // Cache the current default input ID (string-normalized, preserving "0" and opaque Linux IDs).
  lastDefaultInputId = normalizeDefaultInputId(defaults?.default_input);
  if (!shown || inputs.length) {
    populateSelect(micSelect, 'Select microphone…', inputs, { defaultId: lastDefaultInputId });
    restoreDeviceChoice('mic', (saved) => resolveInitialDeviceSelection({
      ...saved, defaultId: defaults?.default_input, devices: inputs,
    }), shown?.mic);
  }
  if (!shown || loopbacks.length) {
    populateSelect(desktopSelect, 'Select desktop audio…', desktops);
    restoreDeviceChoice('desktop', (saved) => resolveInitialDesktopSelection({
      ...saved, defaultId: defaults?.default_output, devices: desktops, hostFamily,
    }), shown?.desktop);
  }
  renderMissingDevices();
  updateMicPreflightControlsVisibility();
  syncOnboardingAudioDevices();
  renderOnboardingWizardIfOpen();
}

/** A list that a start still waits for must not change a choice that is newer, or that the start already uses. */
function dropDeviceListOfStart() {
  if (startDeviceListRequest === deviceListRequest) deviceListRequest += 1;
}

/**
 * Reads the devices again right before a start, so that the lists show the ID that a chosen device has now, or that
 * it is gone. It never fails: without a usable answer the lists and the choice stay, and the checks of main decide.
 * A start that was discarded meanwhile changes nothing.
 */
async function refreshDevicesBeforeStart() {
  const epoch = startRecordingEpoch;
  const request = ++deviceListRequest;
  startDeviceListRequest = request;
  const shown = { mic: readShownDevice('mic'), desktop: readShownDevice('desktop') };
  try {
    const devices = await window.electronAPI.getAudioDevices({ refresh: true });
    if (request !== deviceListRequest || epoch !== startRecordingEpoch) return;
    if (!Array.isArray(devices?.inputs) || !Array.isArray(devices.loopbacks)) return;
    showDeviceLists(devices, inferRendererHostFamily(navigator.platform), shown);
  } catch (error) {
    console.warn('Could not read the devices before the start:', error);
  }
}
