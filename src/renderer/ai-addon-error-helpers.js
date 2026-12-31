// What a person reads when a set-up, check, repair or removal of Speaker Identification or of a Summaries & Chat
// model fails, or when the NVIDIA GPU cannot be used for them. Main stores and matches its own texts, so they stay
// as they are and get their sentence here.

(function initAiAddonErrorHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./error-message-helpers'), require('./app-repair-helpers'), () => require('./platform-selection-helpers'));
    return;
  }

  // The page loads the platform helpers after this file.
  root.aiAddonErrorHelpers = factory(root.errorMessageHelpers, root.appRepairHelpers, () => root.platformSelectionHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildAiAddonErrorHelpers(
  { DOWNLOAD_FAULT_TEXTS, describeError, rawErrorText }, { getAppRepairAdvice, isStoreVersion }, getPlatformHelpers,
) {
  const FALLBACK = 'Try again. If it still fails, restart AvaNevis.';
  const OFFLINE = 'The internet connection did not work. Check it, then try again.';
  const REPAIR = 'Its files are missing or damaged. {repair}';
  const NO_GPU = 'No NVIDIA GPU was found. {name} needs an NVIDIA GPU and its driver.';
  const NEEDS_GPU = '{name} needs an NVIDIA GPU (GTX 16 or RTX 20 series, or newer) and a current NVIDIA driver.';
  const OLD_GPU = 'This NVIDIA GPU is too old. {name} needs a GTX 16 or RTX 20 series GPU, or a newer one.';
  const OLD_DRIVER = 'The NVIDIA driver is too old. Update it, restart the computer, then select Re-check in Settings > GPU Acceleration.';
  const GPU_NOT_READ = 'The NVIDIA GPU could not be checked. Select Re-check in Settings > GPU Acceleration.';
  const TEST_FAILED = 'It did not pass the test of its files. Restart AvaNevis, then {checkAgain}.';
  const MODEL_IN_MEMORY = 'Another model is still in memory. Select Free memory on its card, then try again.';
  const BUSY = 'Other work with a local model is still running. Wait until it has finished, then try again.';

  /** `[pattern, sentence]` for the texts of main; the first that fits counts. Without a sentence a text is already plain. */
  const ADDON_TEXTS = [
    ...DOWNLOAD_FAULT_TEXTS,
    [/\b(?:ECONN(?:RESET|REFUSED)|ENOTFOUND|EAI_AGAIN|ETIMEDOUT)\b|^Network unavailable/, OFFLINE],
    [/^The list of installed AI models could not be read\./],
    [/^AI add-on setup state could not be read\./, 'The list of installed AI models could not be read. Another program may be using it. Try again.'],
    // Main already names the right place to repair it.
    [/^Speaker Identification components are missing\./],
    [/^(?:The Summaries & Chat files that come with AvaNevis are missing or damaged)\./, 'A part of AvaNevis is missing or damaged. {repairApp}'],
    [/bundled (?:Store |Linux )?(?:llama\.cpp|summary) runtime|Summaries & Chat CUDA 13 runtime|speakrs-cli(?! exited| produced)|native CLI/i, 'A part of AvaNevis is missing or damaged. {repairApp}'],
    [/^Repair was cancelled\. The model keeps using (CUDA \d+)/, 'The repair was cancelled. The model keeps using $1 until you repair it.'],
    [/^Repair failed: .*The model keeps using (CUDA \d+)/s, 'The repair did not succeed, so the model keeps using $1. Try the repair again.'],
    [/^This model needs Repair before it can run\.$/, 'This model must be repaired before it can run. Select Repair.'],
    [/^This model uses (?:the|an) older .*Run Repair /, 'This model uses files of an earlier AvaNevis version. Select Repair to update them.'],
    [/^This Summaries & Chat install uses the older CUDA 12 runtime/, 'It uses files of an earlier AvaNevis version that are no longer installed. Select Repair.'],

    [/\[SUMMARY_MODEL_LOADED_IN_MEMORY/, MODEL_IN_MEMORY],
    [/is quitting/, 'AvaNevis was closing. Open it again, then try again.'],
    [/already (?:running|in progress)|still in use|_BUSY\b|^Wait for .*(?:work|transcription) to finish|is queued for transcription/i, BUSY],
    [/^Unknown (?:summary model|speaker engine)|is not available in the model catalog|^No summary (?:model|setup) artifact is available/, 'This version of AvaNevis does not have this model for this device. Update AvaNevis, then try again.'],
    [/ has been replaced by .+ in Settings instead\.$/],
    [/^Choose a replacement default before removing this model\.$/, 'It is your main model. Choose another main model first, then remove this one.'],
    [/^Replacement summary model is not ready\.$/, 'The model that you chose as the new main model is not ready. Choose another one, or select Check setup for it first.'],
    [/^Select an installed, ready summary model\.$|^Check setup for this model before/, 'This model is not ready. Select Check setup for it first.'],
    [/^(?:Could not remove the local summary model|Removal is incomplete)/, 'Some of its files are still on this device. Close other programs that may use them, then select Retry removal.'],
    [/^(?:The previous speaker engine could not be removed|Speakrs is ready\. Retry setup to finish removing)/, 'Some files of an earlier version could not be deleted. Close other programs that may use them, then set it up again.'],

    [/^Needs more (?:unified|graphics) memory /],
    [/^This device cannot safely run the selected summary model\.$/, 'This device does not have enough memory for this model. Choose a smaller model.'],
    [/out of (?:GPU )?memory|could not allocate memory|not enough (?:GPU |graphics )?memory/i, 'This device ran out of memory. Close other programs or choose a smaller model, then try again.'],
    [/^Not enough free disk space for the summary model/, 'There is not enough free space on this computer. Free some space, then try again.'],

    [/Store builds? (?:cannot download|does not)|disabled in Store builds/, '{name} needs an NVIDIA GPU and the CUDA 13 Toolkit. See Settings > GPU Acceleration for what is missing.'],
    [/Intel Macs are not supported/, '{name} needs a Mac with Apple Silicon. This Mac can still record audio.'],
    [/Failed to (?:inspect|extract) |extraction worker exited|extraction .*did not produce|did not produce the expected executable/i, 'The downloaded files could not be unpacked. Check the free space on this computer, then try again.'],
    [/cannot be read|cannot (?:inspect|resolve|validate)|cache validation failed|library path is not a directory|archive format|Unexpected CUDA loader/, REPAIR],
    [/^(?:The )?NVIDIA GPU has not been checked yet/, 'The NVIDIA GPU has not been checked yet. Select Re-check in Settings > GPU Acceleration.'],
    [/could not check which CUDA libraries|could not read the model process memory map/, TEST_FAILED],

    [/nvidia-smi was not found/, NEEDS_GPU],
    [/could not be checked|not been (?:checked|verified) yet|nvidia-smi|probe|device check|live CUDA runtime resolver|did not end in time|System CUDA check worker/i, GPU_NOT_READ],
    [/No NVIDIA GPU (?:was found|or driver was detected)|^An NVIDIA GPU is required|requires? (?:a compatible|an) NVIDIA GPU and driver\.$/i, NO_GPU],
    [/older than (?:Turing|.* supports)|not supported by CUDA 13/, OLD_GPU],
    [/NVIDIA driver .*(?:too old|does not support CUDA)|^Update your NVIDIA driver|requires a driver that supports CUDA/, OLD_DRIVER],
    [/CUDA (?:\d+ )?Toolkit|cuDNN|No system NVIDIA CUDA/, '{name} needs an NVIDIA GPU and the CUDA 13 Toolkit. See Settings > GPU Acceleration for what is missing.'],
    [/^Speaker Identification on macOS requires Apple Silicon/, 'Speaker Identification needs a Mac with Apple Silicon. This Mac can still record audio.'],
    [/^(?:Speaker Identification|Summaries & Chat) on Linux (?:requires?|needs?) /, NEEDS_GPU],
    [/not supported on this (?:platform|system)|^No verified local runtime|^Linux local summaries require x86_64|^Not available on this platform/, '{name} does not run on this device.'],
    [/did not validate on the required accelerator|requires either CUDA or Metal|unexpected device|did not load the CUDA|CUDA libraries loaded from outside/, '{gpu}'],
    [/timed out|deadline/i, 'It took too long and was stopped. Close other programs, then try again.'],

    [/^(?:Run speaker setup or repair|Summary model artifact is not installed|Set up the required local runtime)/, 'It is not set up on this device.'],
    [/checksum|hash|size mismatch|not installed|is missing|metadata|escape|unsafe|symlink|symbolic link|loader files|do not point at|directory (?:is|cannot|must)|not found|does not match|outside the (?:managed|local)|executable/i, REPAIR],
    [/runtime validation failed|failed to parse|exited with code|produced (?:no|an|invalid)|diarization failed|generation failed/i, TEST_FAILED],
  ];

  /** While something is removed, its files are the ones that are left, and a new set-up is no step. */
  const REMOVAL_TEXTS = [
    [/^The previous speaker engine could not be removed/, 'Some of its files are still on this device. Close other programs that may use them, then try to remove it again.'],
    ...ADDON_TEXTS,
  ];

  const ADDON_CODES = { SUMMARY_MODEL_LOADED_IN_MEMORY: MODEL_IN_MEMORY };

  const LEADS = {
    setup: '{name} was not set up.',
    repair: '{name} was not repaired.',
    validate: 'The check of {name} did not succeed.',
    remove: '{name} was not removed.',
    unload: 'The local model could not be taken out of memory.',
    update: '{name} could not be changed.',
  };
  const FEATURE_NAMES = { diarization: 'Speaker Identification', summary: 'Summaries & Chat' };

  const isCancelText = (text) => /^(?:.* (?:setup|check)(?: check)? (?:was )?cancelled\.|AI add-on setup was cancelled\.|Download was cancelled\.|Cancelled\.|GPU runtime setup was cancelled\.)$/i.test(text);

  const getHostFamily = () => getPlatformHelpers().inferRendererHostFamily(typeof navigator === 'undefined' ? '' : navigator.platform);

  /** After these the button that failed is the next step. After a failed set-up nothing may be installed, and then Check setup cannot be pressed. */
  const isTriedAgain = (action) => ['setup', 'repair', 'remove'].includes(action);

  function getRepairStep(feature, action) {
    if (isTriedAgain(action)) return 'Try again.';
    return feature === 'diarization' ? 'Select Set up Speaker Identification.' : 'Select Repair.';
  }

  /**
   * `error` is what main threw, sent as progress or stored for the add-on. `name` is the model it is about. An
   * empty `action` is a status, whose sentence stands alone. Returns `{ known, message, details, isCancelled }`,
   * empty without an error.
   */
  function describeAddonError(error, {
    feature = 'summary', action = '', name = '', isStoreBuild = isStoreVersion(), platform = '',
  } = {}) {
    const raw = rawErrorText(error);
    if (!raw && !action) return { known: false, message: '', details: '', isCancelled: false };
    const view = describeError(error, { sentences: ADDON_CODES, texts: action === 'remove' ? REMOVAL_TEXTS : ADDON_TEXTS, fallback: FALLBACK });
    const label = name || FEATURE_NAMES[feature] || 'This feature';
    const isMac = (platform || getHostFamily()) === 'darwin';
    // A Mac has no NVIDIA GPU, so what says something about one is about its own.
    const sentence = isMac && /NVIDIA/.test(view.message) ? '{gpu}' : view.message;
    const gpuStep = isStoreBuild && feature === 'summary' ? 'Check the NVIDIA driver and CUDA 13 in Settings > GPU Acceleration' : 'Update the NVIDIA driver, restart the computer';
    const lead = LEADS[action] || (view.known ? '' : '{name} does not work at the moment.');
    const text = sentence
      .replaceAll('{gpu}', isMac ? 'It could not use this Mac’s GPU. Restart AvaNevis, then try again.' : `It could not use the GPU. ${gpuStep}, then try again.`)
      .replaceAll('{checkAgain}', isTriedAgain(action) ? 'try again' : 'select Check setup')
      .replaceAll('{repair}', getRepairStep(feature, action))
      .replaceAll('{repairApp}', () => getAppRepairAdvice())
      .replaceAll('{name}', label);
    const message = lead ? `${lead.replace('{name}', label)} ${text}` : text.replace(/^Its? /, `${label} `);
    return { known: view.known, message, details: view.details, isCancelled: error?.code === 'AI_ADDON_SETUP_CANCELLED' || isCancelText(raw) };
  }

  /** Why a model does not fit. Only what main says about the GPU and its software is technical, the rest is plain. */
  function describeFitReason(name, fit) {
    if (!fit?.reason || !['runtime_needed', 'unavailable'].includes(fit.status)) return fit?.reason || '';
    const view = describeAddonError(fit.reason, { name });
    return view.known ? view.message : `${name} cannot run on this device at the moment.`;
  }

  /** Why the NVIDIA GPU or its driver could not be read. `recheck` is the button that asks again, as it is written there. */
  function describeGpuCheckError(error, { recheck = 'Re-check' } = {}) {
    const view = describeError(error, {
      texts: [
        [/not found|ENOENT/, 'The NVIDIA driver was not found. If this device has an NVIDIA GPU, install its driver, then select {recheck}.'],
        [/timed out|did not (?:end|answer) in time/, 'The NVIDIA driver did not answer in time. Restart the computer, then select {recheck}.'],
      ],
      fallback: 'The NVIDIA driver did not answer as expected. Restart the computer or update the driver, then select {recheck}.',
    });
    return { ...view, message: view.message.replace('{recheck}', recheck) };
  }

  return { describeAddonError, describeFitReason, describeGpuCheckError };
}));
