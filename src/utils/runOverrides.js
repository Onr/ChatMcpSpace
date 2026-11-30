const { SUPPORTED_PROVIDERS } = require('./modelCatalog');

const THINKING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const APPROVAL_MODES = ['full-auto', 'auto-edit', 'suggest', 'default', 'acceptEdits', 'bypassPermissions', 'plan'];
const SANDBOX_MODES = ['read-only', 'workspace-write', 'none', 'danger-full-access'];
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,119}$/;

const ENUMS = {
  thinking_effort: THINKING_EFFORTS,
  approval_mode: APPROVAL_MODES,
  sandbox_mode: SANDBOX_MODES
};

/**
 * Clamps a config or runOverrides object so its approval_mode and sandbox_mode
 * never exceed the agent's allowedPermissions ceiling (e.g. native Windows or
 * safe-defaults installations that do not grant unrestricted execution).
 */
function clampConfigToPermissions(target, allowedPermissions = {}, savedConfig = {}) {
  if (!target || typeof target !== 'object') return target;
  const restricted = Object.keys(allowedPermissions || {})
    .filter((key) => !['inter_agent', 'project_path'].includes(key));
  if (restricted.length === 0) return target;

  const rawProvider = target.model_provider || savedConfig?.model_provider || 'codex';
  const effectiveProvider = rawProvider === 'default'
    ? (restricted.includes('codex')
      ? 'codex'
      : (savedConfig?.model_provider && savedConfig.model_provider !== 'default'
        ? savedConfig.model_provider
        : (restricted[0] || 'codex')))
    : rawProvider;
  const providerPerms = allowedPermissions[effectiveProvider] || allowedPermissions[rawProvider] || {};

  if (effectiveProvider === 'codex' || effectiveProvider === 'ollama' || effectiveProvider === 'openrouter' || effectiveProvider === 'lmstudio') {
    const allowedSandboxes = Array.isArray(providerPerms['--sandbox']) ? providerPerms['--sandbox'] : [];
    const bypassAllowed = providerPerms['--dangerously-bypass-approvals-and-sandbox'] === true
      || allowedSandboxes.includes('danger-full-access');
    if (!bypassAllowed && (allowedSandboxes.length > 0 || providerPerms['--dangerously-bypass-approvals-and-sandbox'] === false)) {
      if (target.sandbox_mode === 'none' || target.sandbox_mode === 'danger-full-access') {
        target.sandbox_mode = allowedSandboxes.includes('workspace-write') ? 'workspace-write' : 'read-only';
      } else if (target.sandbox_mode === 'workspace-write' && allowedSandboxes.length > 0 && !allowedSandboxes.includes('workspace-write')) {
        target.sandbox_mode = 'read-only';
      }
      const effectiveSandbox = target.sandbox_mode
        || savedConfig?.sandbox_mode
        || (allowedSandboxes.includes('workspace-write') ? 'workspace-write' : 'read-only');
      if (effectiveSandbox === 'read-only' || (allowedSandboxes.length > 0 && !allowedSandboxes.includes('workspace-write'))) {
        if (['full-auto', 'bypassPermissions', 'auto-edit', 'acceptEdits'].includes(target.approval_mode)) {
          target.approval_mode = 'suggest';
        }
      } else if (['full-auto', 'bypassPermissions'].includes(target.approval_mode)) {
        target.approval_mode = savedConfig?.approval_mode && ['auto-edit', 'suggest', 'default', 'acceptEdits', 'plan'].includes(savedConfig.approval_mode)
          ? savedConfig.approval_mode
          : 'auto-edit';
      }
    }
  } else if (effectiveProvider === 'claude' || effectiveProvider === 'antigravity') {
    const allowedModes = Array.isArray(providerPerms['--permission-mode']) ? providerPerms['--permission-mode'] : [];
    const skipAllowed = providerPerms['--dangerously-skip-permissions'] === true
      || allowedModes.includes('bypassPermissions');
    if (!skipAllowed && (allowedModes.length > 0 || providerPerms['--dangerously-skip-permissions'] === false)) {
      if (target.sandbox_mode === 'none' || target.sandbox_mode === 'danger-full-access') {
        target.sandbox_mode = (allowedModes.length === 0 || allowedModes.includes('acceptEdits')) ? 'workspace-write' : 'read-only';
      } else if (target.sandbox_mode === 'workspace-write' && allowedModes.length > 0 && !allowedModes.includes('acceptEdits')) {
        target.sandbox_mode = 'read-only';
      }
      if (['full-auto', 'bypassPermissions'].includes(target.approval_mode)) {
        target.approval_mode = (allowedModes.length === 0 || allowedModes.includes('acceptEdits')) ? 'auto-edit' : 'suggest';
      } else if (allowedModes.length > 0 && !allowedModes.includes('acceptEdits') && ['auto-edit', 'acceptEdits'].includes(target.approval_mode)) {
        target.approval_mode = 'suggest';
      }
    }
  } else if (effectiveProvider === 'gemini') {
    if (Object.keys(providerPerms).length > 0) {
      if (providerPerms['--no-sandbox'] !== true && (target.sandbox_mode === 'none' || target.sandbox_mode === 'danger-full-access')) {
        target.sandbox_mode = 'workspace-write';
      }
      if (providerPerms['--yolo'] !== true && ['full-auto', 'bypassPermissions'].includes(target.approval_mode)) {
        target.approval_mode = savedConfig?.approval_mode && ['auto-edit', 'suggest', 'default', 'acceptEdits', 'plan'].includes(savedConfig.approval_mode)
          ? savedConfig.approval_mode
          : 'auto-edit';
      }
    }
  }

  return target;
}

/**
 * Validates optional per-message run settings. Returns { valid, value } where
 * value is a normalized object or null (null = use the agent's own config).
 */
function validateRunOverrides(input, allowedPermissions = {}, savedConfig = {}) {
  if (input === undefined || input === null) return { valid: true, value: null };
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, message: 'runOverrides must be an object' };
  }

  const value = {};
  for (const [key, raw] of Object.entries(input)) {
    if (raw === undefined || raw === null || raw === '') continue;
    if (key === 'model_provider') {
      if (typeof raw !== 'string' || !(SUPPORTED_PROVIDERS.has(raw) || raw === 'default')) {
        return { valid: false, message: `Unsupported model_provider '${String(raw).slice(0, 40)}'` };
      }
      value.model_provider = raw;
    } else if (key === 'model') {
      if (typeof raw !== 'string' || !MODEL_PATTERN.test(raw)) {
        return { valid: false, message: 'Invalid model name' };
      }
      value.model = raw;
    } else if (ENUMS[key]) {
      if (!ENUMS[key].includes(raw)) {
        return { valid: false, message: `${key} must be one of: ${ENUMS[key].join(', ')}` };
      }
      value[key] = raw === 'danger-full-access' ? 'none' : raw;
    } else {
      return { valid: false, message: `Unknown run override '${key.slice(0, 40)}'` };
    }
  }

  if (value.model && !value.model_provider) {
    return { valid: false, message: 'model_provider is required when overriding model' };
  }

  const restricted = Object.keys(allowedPermissions || {})
    .filter((key) => !['inter_agent', 'project_path'].includes(key));
  if (restricted.length > 0 && value.model_provider) {
    const checked = value.model_provider === 'default' ? (restricted.includes('codex') ? 'codex' : restricted[0]) : value.model_provider;
    if (!allowedPermissions[checked]) {
      return { valid: false, message: `Provider '${value.model_provider}' is not allowed by this agent's permissions` };
    }
  }

  clampConfigToPermissions(value, allowedPermissions, savedConfig);

  return { valid: true, value: Object.keys(value).length ? value : null };
}

module.exports = { validateRunOverrides, clampConfigToPermissions, THINKING_EFFORTS, APPROVAL_MODES, SANDBOX_MODES };
