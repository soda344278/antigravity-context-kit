import {
  acquireLock, chainDepth, dataDirectory, handoffPath, loadConfig, readJson, statePath, writeJson,
} from './config.mjs';
import { readTranscript, resolveLimit } from './telemetry.mjs';

const EVENTS = new Set(['PreInvocation', 'PostInvocation', 'Stop']);

function injection(systemMessage) {
  return { injectSteps: [{ systemMessage: { systemMessage } }] };
}

function resetRequestedModes(state) {
  state.requestedMode = null;
  state.invocationRequestedMode = null;
  state.stopRequestedMode = null;
}

function handoffInstructions(mode, id, usage) {
  const action = mode === 'confirm'
    ? 'Ask the user for explicit confirmation in a normal reply and wait. If they approve, follow the context-handoff skill and pass confirmed: true. If they decline, continue in the current conversation.'
    : 'Follow the context-handoff skill now and create a continuation.';
  return `Context Handoff: active context usage is ${usage}. ${action} Use handoff_create_continuation with conversationId "${id}" and a structured summary in Markdown covering the goal, constraints, completed work and verification, current state, and next steps. For needsCliFallback, run the supplied command once in the agent shell. If the tool is unavailable, follow the context-handoff skill to run scripts/relay-cli.mjs with --summary-file or --stdin. If local ports are blocked, request one rerun outside the sandbox. Report the new conversation ID only after creation succeeds.`;
}

export function runHook(input, { env = process.env, dataDir = dataDirectory(env), usageData } = {}) {
  const event = input?.hookEventName;
  if (!input?.conversationId || !EVENTS.has(event)) return {};
  if (event === 'Stop' && (input.terminationReason !== 'NO_TOOL_CALL' || input.continuationActive === true)) return {};
  const id = input.conversationId;
  const path = statePath(dataDir, id);
  const release = acquireLock(`${path}.lock`);
  if (!release) return {};
  try {
    const previous = readJson(path, {});
    const config = loadConfig(dataDir);
    const state = { ...previous };
    // The project ID in the agent environment belongs to that agent's conversation.
    if (env.ANTIGRAVITY_PROJECT_ID && (!env.ANTIGRAVITY_CONVERSATION_ID || env.ANTIGRAVITY_CONVERSATION_ID === id)) {
      state.projectId = env.ANTIGRAVITY_PROJECT_ID;
    }
    if (typeof input.transcriptPath === 'string' && input.transcriptPath) {
      if (previous.transcriptPath && previous.transcriptPath !== input.transcriptPath) {
        state.stepIndex = null;
        state.warned = false;
        resetRequestedModes(state);
      }
      state.transcriptPath = input.transcriptPath;
    }
    if (typeof input.modelName === 'string' && input.modelName) state.modelName = input.modelName;
    if (typeof input.cwd === 'string' && input.cwd) state.cwd = input.cwd;
    let result = {};
    if (config.mode === 'off') {
      state.warned = false;
      resetRequestedModes(state);
    } else {
      const sample = readTranscript(state.transcriptPath, state.stepIndex);
      if (sample) result = observeSample(sample, state, { id, event, config, dataDir, usageData });
    }
    if (JSON.stringify(state) !== JSON.stringify(previous)) writeJson(path, state);
    return result;
  } finally {
    release();
  }
}

function observeSample(sample, state, { id, event, config, dataDir, usageData }) {
  if (Object.hasOwn(sample, 'checkpointIndex') ||
      (Number.isInteger(state.stepIndex) && sample.stepIndex < state.stepIndex)) {
    state.warned = false;
    resetRequestedModes(state);
  }
  state.stepIndex = sample.stepIndex ?? sample.checkpointIndex;
  state.usedTokens = sample.usedTokens ?? null;
  const model = sample.model || state.modelName;
  const limit = resolveLimit(config, model, id, usageData);
  Object.assign(state, limit);
  state.usagePct = state.usedTokens === null ? null : (100 * state.usedTokens) / state.limitTokens;
  if (state.usagePct === null) return {};
  const { usagePct } = state;
  if (usagePct < config.warnPct) state.warned = false;
  if (usagePct < config.thresholdPct) resetRequestedModes(state);
  const usage = `${usagePct.toFixed(1)}% (${state.usedTokens}/${state.limitTokens} tokens)`;
  if (usagePct >= config.thresholdPct) {
    const requestKey = event === 'Stop' ? 'stopRequestedMode' : 'invocationRequestedMode';
    if (state[requestKey] === config.mode || chainDepth(dataDir, id) >= config.maxChainDepth ||
        readJson(handoffPath(dataDir, id), null)) return {};
    state[requestKey] = config.mode;
    state.requestedMode = config.mode;
    state.warned = true;
    const reason = handoffInstructions(config.mode, id, usage);
    if (event === 'Stop') return { decision: 'continue', reason };
    return injection(reason);
  }
  if (event !== 'Stop' && usagePct >= config.warnPct && !state.warned) {
    state.warned = true;
    return injection(`Context Handoff: active context usage is ${usage}. Continue the current task and keep track of decisions and pending work.`);
  }
  return {};
}
