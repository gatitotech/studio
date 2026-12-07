import { DEFAULT_SERVER_URL } from '../shared/protocol.js';
import { parseBoolean } from '../shared/util.js';
import { filePaths, readJsonFile, writeJsonFile } from './paths.js';

export const CHAT_TIMEOUT_OPTIONS = Object.freeze([60, 180, 240, 0]);

export function normalizeChatTimeoutSec(value) {
  if (value === 0 || value === '0' || value === null || value === Infinity) return 0;
  if (typeof value === 'string') {
    const clean = value.trim().toLowerCase();
    if (clean === 'unlimited' || clean === 'none' || clean === 'off' || clean === 'inf' || clean === 'infinite') return 0;
    const stripped = clean.endsWith('s') ? clean.slice(0, -1) : clean;
    const parsed = Number(stripped);
    if (CHAT_TIMEOUT_OPTIONS.includes(parsed)) return parsed;
    return 180;
  }
  const num = Number(value);
  if (CHAT_TIMEOUT_OPTIONS.includes(num)) return num;
  return 180;
}

export function formatChatTimeout(value) {
  const sec = normalizeChatTimeoutSec(value);
  return sec === 0 ? 'unlimited' : `${sec}s`;
}

export function chatTimeoutMsFromConfig(config) {
  const sec = normalizeChatTimeoutSec(config?.chatTimeoutSec);
  return sec === 0 ? 0 : sec * 1000;
}

export const CONFIG_DEFAULTS = {
  serverUrl: DEFAULT_SERVER_URL,
  defaultModel: 'gatita-light',
  autoUnlockModels: false,
  reasoning: 'off',
  theme: 'dark',
  animations: true,
  sounds: true,
  soundFile: '',
  showReasoning: false,
  showWork: false,
  mode: 'build',
  autoApprove: {
    read: true,
    search: true,
    todo: true,
    edit: false,
    write: false,
    shell: false,
    web: true,
    computer: false,
  },
  computerUse: false,
  maxSteps: 40,
  // Default Gatita response timeout in seconds (60, 180, 240, or 0 for unlimited).
  chatTimeoutSec: 180,
  // 0 lets shell tools run until they finish or the user stops them.
  shellTimeoutMs: 0,
  mcp: {},
  plugins: true,
  lastFolderId: null,
  lastChatId: null,
};

function mergeDeep(base, extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return base;
  const output = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object' && !Array.isArray(base[key])) {
      output[key] = mergeDeep(base[key], value);
    } else if (value !== undefined) {
      output[key] = value;
    }
  }
  return output;
}

export function loadConfig() {
  const paths = filePaths();
  const file = readJsonFile(paths.config, {});
  const config = mergeDeep(CONFIG_DEFAULTS, file || {});
  if (process.env.GATITA_STUDIO_MODEL) config.defaultModel = String(process.env.GATITA_STUDIO_MODEL).trim();
  if (process.env.GATITA_NO_ANIMATION) config.animations = !parseBoolean(process.env.GATITA_NO_ANIMATION, false);
  config.chatTimeoutSec = normalizeChatTimeoutSec(config.chatTimeoutSec);
  // The endpoint is part of the product, not a preference. Ignore old config
  // files and environment variables that tried to point somewhere else.
  config.serverUrl = DEFAULT_SERVER_URL;
  config.paths = paths;
  return config;
}

export function saveConfig(config) {
  const paths = filePaths();
  const { paths: _paths, serverUrl: _serverUrl, ...persisted } = config;
  writeJsonFile(paths.config, persisted);
  return config;
}

export function updateConfig(patch) {
  const config = mergeDeep(loadConfig(), patch);
  return saveConfig(config);
}

export function loadTheme(themeName) {
  return ['dark', 'paper', 'midnight', 'ember'].includes(themeName) ? themeName : 'dark';
}
