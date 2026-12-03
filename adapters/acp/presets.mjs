// VibeMission ACP adapter — lightweight launch presets for ACP-compatible agents.
// Zero third-party dependencies; users can reference a preset by id or pass any
// custom { id, command, args, env } config directly to createAcpAdapter().

/** @type {Record<string, { id: string, command: string, args: string[], description: string }>} */
export const ACP_PRESETS = Object.freeze({
  codex: {
    id: 'codex',
    command: 'codex-acp',
    args: [],
    description: 'OpenAI Codex via codex-acp (stdio ACP bridge over Codex App Server)',
  },
  'claude-code': {
    id: 'claude-code',
    command: 'claude-code-acp',
    args: [],
    description: 'Anthropic Claude Code via claude-code-acp stdio ACP server',
  },
  'gemini-cli': {
    id: 'gemini-cli',
    command: 'gemini',
    args: ['--experimental-acp'],
    description: 'Google Gemini CLI native ACP mode',
  },
});

/**
 * Resolve a preset name or custom adapter config into a normalized launch spec.
 * @param {string | { id?: string, preset?: string, command?: string, args?: string[], env?: Record<string, string>, cwd?: string, requestTimeoutMs?: number }} input
 */
export function resolveAcpConfig(input) {
  if (typeof input === 'string') {
    const preset = ACP_PRESETS[input];
    if (!preset) {
      throw new Error(`Unknown ACP preset: ${input}. Available: ${Object.keys(ACP_PRESETS).join(', ')}`);
    }
    return { ...preset, args: [...preset.args], env: {} };
  }
  if (!input || typeof input !== 'object') {
    throw new Error('ACP adapter requires a preset name or config object');
  }
  const base = input.preset ? ACP_PRESETS[input.preset] : null;
  if (input.preset && !base) {
    throw new Error(`Unknown ACP preset: ${input.preset}`);
  }
  const command = input.command ?? base?.command;
  if (!command) {
    throw new Error('ACP adapter config requires `command` (or a valid `preset`)');
  }
  return {
    id: input.id ?? base?.id ?? 'acp',
    command,
    args: [...(input.args ?? base?.args ?? [])],
    env: { ...(input.env ?? {}) },
    cwd: input.cwd,
    requestTimeoutMs: input.requestTimeoutMs ?? 30_000,
  };
}
