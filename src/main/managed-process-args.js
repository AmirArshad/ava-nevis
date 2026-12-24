'use strict';

/**
 * The speaker-ID program path and the arguments for the Python children that main.js
 * hands to its services.
 */

const { SPEAKRS_DIARIZATION_MODEL_ID } = require('../ai-addon-state');
const {
  resolveSpeakrsCliPathForSpawn,
  resolveSpawnDiarizationEngine,
} = require('../ai-addon/manifest-store');

function createManagedProcessArgs(context) {
  const {
    app,
    getBackendModuleArgs,
    resolvePackagedSpeakrsCliPath,
  } = context;

  function resolveAppSpeakrsCliPath() {
    const env = app.isPackaged
      ? { ...process.env, AVANEVIS_PACKAGED: '1' }
      : process.env;
    return resolveSpeakrsCliPathForSpawn({
      platform: process.platform,
      env,
      resourcesPath: process.resourcesPath,
    }) || resolvePackagedSpeakrsCliPath();
  }

  function buildManagedDiarizationValidationArgs(modelRef, requiredDevice, engine = 'speakrs') {
    const resolvedEngine = resolveSpawnDiarizationEngine(engine) || 'speakrs';
    const args = [
      '--validate-setup',
      '--model-ref', modelRef || SPEAKRS_DIARIZATION_MODEL_ID,
      '--engine', resolvedEngine,
    ];

    if (requiredDevice) {
      args.push('--require-device', requiredDevice);
    }

    return buildManagedPythonModuleArgs(
      'diarization.diarization_pipeline',
      args,
    );
  }

  function buildManagedModuleShim() {
    return 'import runpy, sys; sys.path.insert(0, sys.argv[1]); sys.argv = [sys.argv[2]] + sys.argv[3:]; runpy.run_module(sys.argv[0], run_name="__main__", alter_sys=False)';
  }

  function buildManagedPythonModuleArgs(moduleName, extraArgs = [], managedSitePackagesPath = null) {
    if (!managedSitePackagesPath) {
      return getBackendModuleArgs(moduleName, extraArgs);
    }

    return [
      '-c',
      buildManagedModuleShim(),
      managedSitePackagesPath,
      moduleName,
      ...extraArgs,
    ];
  }

  function buildSummaryArgs({ meetingId, transcriptPath, runtimeDir, modelPath, outputJson, outputMarkdown, speakersJsonPath, profile, modelLabel, modelId, summaryLanguage, summaryLanguageSource, transcriptLanguage, sourceTranscriptHash, tag = null, template, speakerNames, validateRuntime = false, inferenceDescriptor }) {
    const args = [
      '--meeting-id', meetingId,
      '--runtime-dir', runtimeDir,
      '--model-path', modelPath,
      '--profile', profile || 'balanced',
      '--model-label', modelLabel || 'local-summary-model',
      '--platform', process.platform,
      '--arch', process.arch,
    ];

    if (modelId) {
      args.push('--model-id', modelId);
    }
    if (inferenceDescriptor) {
      args.push('--inference-json', JSON.stringify(inferenceDescriptor));
    }
    if (validateRuntime) {
      args.push('--validate-runtime');
    } else {
      args.push('--transcript', transcriptPath, '--language', summaryLanguage,
        '--language-source', summaryLanguageSource, ...(transcriptLanguage ? ['--transcript-language', transcriptLanguage] : []),
        '--source-transcript-hash', sourceTranscriptHash);
      if (speakerNames && Object.keys(speakerNames).length) {
        args.push('--speaker-names-json', JSON.stringify(speakerNames));
      }
      if (tag) {
        args.push('--tag', String(tag));
      }
      if (template) {
        args.push('--template', template);
      }
    }

    if (outputJson) {
      args.push('--output-json', outputJson);
    }
    if (outputMarkdown) {
      args.push('--output-markdown', outputMarkdown);
    }
    if (speakersJsonPath) {
      args.push('--speakers-json', speakersJsonPath);
    }

    return getBackendModuleArgs('summaries.summary_runner', args);
  }

  return { resolveAppSpeakrsCliPath, buildManagedDiarizationValidationArgs, buildSummaryArgs };
}

module.exports = { createManagedProcessArgs };
