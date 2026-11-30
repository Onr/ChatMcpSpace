const { validateRunOverrides } = require('../../src/utils/runOverrides');

describe('validateRunOverrides', () => {
  it('treats missing or empty input as no override', () => {
    expect(validateRunOverrides(undefined)).toEqual({ valid: true, value: null });
    expect(validateRunOverrides(null)).toEqual({ valid: true, value: null });
    expect(validateRunOverrides({ model: '', thinking_effort: null })).toEqual({ valid: true, value: null });
  });

  it('normalizes danger-full-access to none and keeps valid fields', () => {
    const result = validateRunOverrides({ model_provider: 'codex', model: 'gpt-5.6-terra', sandbox_mode: 'danger-full-access', thinking_effort: 'xhigh' });
    expect(result.value).toEqual({ model_provider: 'codex', model: 'gpt-5.6-terra', sandbox_mode: 'none', thinking_effort: 'xhigh' });
  });

  it('requires a provider when a model is given', () => {
    expect(validateRunOverrides({ model: 'gpt-5.6-terra' }).valid).toBe(false);
  });

  it('enforces the agent provider allow-list', () => {
    const perms = { codex: {}, inter_agent: { enabled: true } };
    expect(validateRunOverrides({ model_provider: 'claude', model: 'x' }, perms).valid).toBe(false);
    expect(validateRunOverrides({ model_provider: 'codex', model: 'x' }, perms).valid).toBe(true);
    expect(validateRunOverrides({ model_provider: 'default', model: 'x' }, perms).valid).toBe(true);
  });

  it('clamps full-auto and unrestricted sandbox overrides for restricted/native Windows permissions', () => {
    const windowsAllowEditsPerms = {
      codex: { '--sandbox': ['read-only', 'workspace-write'] },
      claude: { '--permission-mode': ['default', 'acceptEdits'] },
      gemini: { '--yolo': false },
      inter_agent: { enabled: true, mode: 'listen_all' },
      project_path: 'C:\\Users\\250028335\\Box\\Algo Shared\\ONSD Final Weights for Ori'
    };
    const savedConfig = {
      model_provider: 'codex',
      model: 'default',
      approval_mode: 'auto-edit',
      sandbox_mode: 'workspace-write',
      project_path: 'C:\\Users\\250028335\\Box\\Algo Shared\\ONSD Final Weights for Ori'
    };

    expect(
      validateRunOverrides(
        { model_provider: 'codex', model: 'default', sandbox_mode: 'workspace-write', approval_mode: 'full-auto' },
        windowsAllowEditsPerms,
        savedConfig
      ).value
    ).toEqual({
      model_provider: 'codex',
      model: 'default',
      sandbox_mode: 'workspace-write',
      approval_mode: 'auto-edit'
    });

    expect(
      validateRunOverrides(
        { model_provider: 'claude', model: 'default', sandbox_mode: 'none', approval_mode: 'full-auto' },
        windowsAllowEditsPerms,
        savedConfig
      ).value
    ).toEqual({
      model_provider: 'claude',
      model: 'default',
      sandbox_mode: 'workspace-write',
      approval_mode: 'auto-edit'
    });

    const windowsReadOnlyPerms = {
      codex: { '--sandbox': ['read-only'] },
      claude: { '--permission-mode': ['default'] },
      inter_agent: { enabled: true, mode: 'listen_all' }
    };
    expect(
      validateRunOverrides(
        { model_provider: 'codex', model: 'default', sandbox_mode: 'workspace-write', approval_mode: 'full-auto' },
        windowsReadOnlyPerms,
        { ...savedConfig, approval_mode: 'suggest', sandbox_mode: 'read-only' }
      ).value
    ).toEqual({
      model_provider: 'codex',
      model: 'default',
      sandbox_mode: 'read-only',
      approval_mode: 'suggest'
    });
  });
});
