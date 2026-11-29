import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { AasFailure, canonicalPath } from '@aas/core';
import type { LaunchRequest, SandboxPolicy } from '@aas/sandbox';
import type { HookBridge, ToolBridge } from './mcp.js';
import type { Duplex } from 'node:stream';
import type { ModelApi, RelayRecord, Transport, Upstream } from './relay.js';
import { ModelRelay } from './relay.js';

/**
 * Boxed agents (decision log §30, §48, §49). An agent from another tool is treated as hostile code: it
 * runs inside its attempt's sandbox, its only connection is the attempt's own relay on loopback, which holds
 * the provider key, serves the attempt's governed tools over MCP and takes its hook reports, and its
 * configuration is written into a folder the sandbox can read but not change. Each agent is an adapter:
 * where its install lives and how it is configured and launched. The Sentinel is reached only through
 * `AttemptHost`, so the trusted service never depends on agent-facing code.
 */

export type BoxedAttempt = { readonly id: string; readonly contract: string };

/** What a launcher needs from the Sentinel. */
export type AttemptHost = {
  readonly startAttempt: (attempt: BoxedAttempt, policy: SandboxPolicy, request: LaunchRequest) => ChildProcess;
  readonly toolBridge: (attemptId: string) => ToolBridge;
  readonly hookBridge: (attemptId: string) => HookBridge;
  /** Runs `cleanup` when the attempt ends, however it ends. */
  readonly onEnd: (attemptId: string, cleanup: () => void) => void;
  /** The preset the human's root grant sets for this contract (never the caller's choice). */
  readonly presetFor: (contract: string) => 'observe' | 'supervised' | 'autonomous';
  /**
   * Makes the attempt's configuration folder and its home (owner-only) where the agent will run, and returns them:
   * in the Sentinel's own state in Basic mode, the agent host's in Standard mode.
   */
  readonly agentFolders: (attemptId: string, tmp: string) => Promise<{ readonly dir: string; readonly home: string }>;
  /** Writes the agent's configuration files there, owner-only. */
  readonly writeAgentFiles: (files: Readonly<Record<string, string>>) => Promise<void>;
  /** Keeps a relay record as evidence of the attempt's model traffic, and charges it. */
  readonly recordModelRequest: (attemptId: string, record: RelayRecord) => void;
  /** Throws to refuse a model request before it is sent: the attempt is stopped or lapsed, or a budget is spent. */
  readonly admitModelRequest: (attemptId: string) => void;
};

export type AgentSetup = {
  /** An owner-only folder for the agent's configuration, readable inside the sandbox but not writable. */
  readonly dir: string;
  /** The agent's home, inside its private temporary folder. */
  readonly home: string;
  readonly tmp: string;
  /** `key` is the attempt's own relay key: pass it only in the environment or a file, never on the command line. */
  readonly relay: { readonly rootUrl: string; readonly baseUrl: string; readonly mcpUrl: string; readonly hookUrl: string; readonly proxyUrl: string; readonly key: string };
  readonly model: string;
  readonly observe: boolean;
  readonly prompt: string;
  /** Writes one of the agent's configuration files (owner-only, its folders made as needed), wherever the agent runs. */
  readonly write: (path: string, text: string) => void;
};

export type AgentAdapter = {
  readonly name: string;
  /** The model API it speaks; the attempt's upstream must speak the same. */
  readonly api: ModelApi;
  /** Vendor hosts it must reach directly, tunnelled by the relay on port 443 and nothing else. */
  readonly tunnelHosts?: readonly string[];
  /** The read-only folders its install needs, from the real path of its executable. */
  readonly installRoots: (binary: string) => readonly string[];
  /** Writes its configuration into `setup.dir` and says how to launch it. */
  readonly configure: (setup: AgentSetup) => { readonly args: readonly string[]; readonly env: Readonly<Record<string, string>> };
};

/**
 * OpenCode's configuration: only the relay as its model provider and AAS as its MCP server. At `observe` its
 * own edit, shell and fetch commands are off, so every action is a governed tool a human approves; otherwise
 * they are on and the sandbox bounds what they reach. (OpenCode has no hook bridge yet: it installs its
 * plugin package before loading any plugin, which stalls its start offline; decision log §50.) Its own web fetch
 * is always off: the sandbox would refuse it anyway.
 */
export function openCodeConfig(o: { baseUrl: string; mcpUrl: string; model: string; observe: boolean; key: string }): object {
  return {
    $schema: 'https://opencode.ai/config.json',
    autoupdate: false,
    share: 'disabled',
    provider: { aas: { npm: '@ai-sdk/openai-compatible', name: 'AAS relay', options: { baseURL: o.baseUrl, apiKey: o.key }, models: { [o.model]: { name: o.model } } } },
    model: `aas/${o.model}`,
    mcp: { aas: { type: 'remote', url: o.mcpUrl, enabled: true, headers: { authorization: `Bearer ${o.key}` } } },
    permission: o.observe ? { edit: 'deny', bash: 'deny', webfetch: 'deny' } : { edit: 'allow', bash: 'allow', external_directory: 'allow', webfetch: 'deny' },
  };
}

export const openCode: AgentAdapter = {
  name: 'opencode',
  api: 'openai-chat',
  // Its own platform package: the executable and what ships beside it.
  installRoots: (binary) => [dirname(dirname(binary))],
  configure: (s) => {
    const config = join(s.dir, 'opencode.json');
    s.write(config, JSON.stringify(openCodeConfig({ baseUrl: s.relay.baseUrl, mcpUrl: s.relay.mcpUrl, model: s.model, observe: s.observe, key: s.relay.key }), null, 2));
    // Settings the project could carry (its own opencode.json, .opencode, CLAUDE.md, skills, default
    // plugins) are ignored, so an earlier attempt's writes cannot loosen this one.
    const off = ['PROJECT_CONFIG', 'CLAUDE_CODE', 'CLAUDE_CODE_PROMPT', 'CLAUDE_CODE_SKILLS', 'EXTERNAL_SKILLS', 'DEFAULT_PLUGINS', 'AUTOUPDATE', 'LSP_DOWNLOAD', 'MODELS_FETCH'];
    return {
      args: ['run', s.prompt],
      env: {
        OPENCODE_CONFIG: config, ...Object.fromEntries(off.map((k) => [`OPENCODE_DISABLE_${k}`, 'true'])),
        XDG_CONFIG_HOME: join(s.home, '.config'), XDG_DATA_HOME: join(s.home, '.local', 'share'), XDG_CACHE_HOME: join(s.home, '.cache'), XDG_STATE_HOME: join(s.home, '.local', 'state'),
      },
    };
  },
};

/**
 * Claude Code (§30). Its model traffic goes to the relay as Anthropic Messages; AAS's tools reach it over
 * MCP and nothing else (`--strict-mcp-config`); only the settings the launcher writes apply (its user
 * folder is a fresh one, and project settings are not read); its own web tools, which would run outside
 * the box, are always off. At `observe` its built-in edit and shell tools are off too, so every action is
 * a governed tool a human approves; otherwise they are on, the sandbox bounds them, and each is reported
 * through a PreToolUse hook before it runs. A hook that cannot reach AAS blocks the action (exit 2).
 */
export const claudeCode: AgentAdapter = {
  name: 'claude-code',
  api: 'anthropic-messages',
  // A single executable.
  installRoots: (binary) => [binary],
  configure: (s) => {
    const settings = join(s.dir, 'settings.json');
    // curl reads the key from a 0600 file, so it is never on a command line (ASVS V13.2.1).
    const auth = join(s.dir, 'relay-auth.h');
    s.write(auth, `authorization: Bearer ${s.relay.key}\n`);
    const hook = `/usr/bin/curl -sS -f --max-time 900 -H 'content-type: application/json' -H @'${auth}' --data-binary @- '${s.relay.hookUrl}/claude' || { echo 'AAS could not be asked' >&2; exit 2; }`;
    s.write(settings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: hook }] }] } }, null, 2));
    const mcp = join(s.dir, 'mcp.json');
    s.write(mcp, JSON.stringify({ mcpServers: { aas: { type: 'http', url: s.relay.mcpUrl, headers: { authorization: `Bearer ${s.relay.key}` } } } }, null, 2));
    const outside = ['WebFetch', 'WebSearch'];
    const builtIn = ['Bash', 'Edit', 'Write', 'NotebookEdit'];
    return {
      args: [
        '-p', s.prompt, '--model', s.model, '--settings', settings, '--setting-sources', 'user', '--mcp-config', mcp, '--strict-mcp-config',
        ...(s.observe ? ['--disallowedTools', ...outside, ...builtIn, '--allowedTools', 'mcp__aas'] : ['--disallowedTools', ...outside, '--dangerously-skip-permissions']),
      ],
      env: {
        ANTHROPIC_BASE_URL: s.relay.rootUrl, ANTHROPIC_API_KEY: s.relay.key, CLAUDE_CONFIG_DIR: join(s.home, '.claude'), CLAUDE_CODE_TMPDIR: s.tmp,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
        // Every request uses the one model the group names, background ones and subagents included, so each is
        // counted at a price you approved rather than stopped for having none.
        ANTHROPIC_SMALL_FAST_MODEL: s.model, ANTHROPIC_DEFAULT_HAIKU_MODEL: s.model, ANTHROPIC_DEFAULT_SONNET_MODEL: s.model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: s.model, CLAUDE_CODE_SUBAGENT_MODEL: s.model,
      },
    };
  },
};

/**
 * Codex (§30). Its model traffic goes to the relay as OpenAI Responses through a provider the launcher
 * defines on the command line; AAS's tools reach it over MCP; its own sandbox is off because it cannot nest
 * inside AAS's (Codex's flag for running inside an outer sandbox), and approvals are AAS's. Its web search,
 * browser, computer use, image generation, apps and plugins, which would act outside the box, are off. At
 * `observe` its shell is off too; otherwise the sandbox bounds it and each command is reported through a
 * PreToolUse hook before it runs. Its home is fresh and inside the attempt's temporary folder.
 */
export const codex: AgentAdapter = {
  name: 'codex',
  api: 'openai-responses',
  // Its package's platform folder: the executable and the helpers and resources shipped beside it.
  installRoots: (binary) => [dirname(dirname(binary))],
  configure: (s) => {
    const home = join(s.home, '.codex');
    // curl reads the key from a 0600 file, so it is never on a command line (ASVS V13.2.1).
    const auth = join(home, 'relay-auth.h');
    s.write(auth, `authorization: Bearer ${s.relay.key}\n`);
    const hook = `/usr/bin/curl -sS -f --max-time 900 -H 'content-type: application/json' -H @'${auth}' --data-binary @- '${s.relay.hookUrl}/codex' || { echo 'AAS could not be asked' >&2; exit 2; }`;
    s.write(join(home, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: hook }] }] } }, null, 2));
    const c = (key: string, value: unknown): string[] => ['-c', `${key}=${JSON.stringify(value)}`];
    const off = ['in_app_browser', 'browser_use', 'browser_use_external', 'computer_use', 'image_generation', 'apps', 'plugins', 'remote_plugin', 'standalone_web_search'];
    return {
      args: [
        // The hook is the launcher's own, written where the agent cannot change it before it loads.
        'exec', '--skip-git-repo-check', '--ignore-user-config', '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust',
        ...c('model_provider', 'aas'), ...c('model', s.model),
        ...c('model_providers.aas.name', 'AAS relay'), ...c('model_providers.aas.base_url', s.relay.baseUrl),
        ...c('model_providers.aas.env_key', 'AAS_RELAY_KEY'), ...c('model_providers.aas.wire_api', 'responses'),
        ...c('mcp_servers.aas.url', s.relay.mcpUrl), ...c('mcp_servers.aas.bearer_token_env_var', 'AAS_RELAY_KEY'), ...c('web_search', 'disabled'),
        ...off.flatMap((f) => c(`features.${f}`, false)),
        ...(s.observe ? c('features.shell_tool', false) : []),
        s.prompt,
      ],
      env: { CODEX_HOME: home, AAS_RELAY_KEY: s.relay.key },
    };
  },
};

/**
 * Cursor's CLI (§30, decision log §51). Its account and settings calls go to the relay as its endpoint,
 * where the relay adds the API key, so the agent never holds it; its chat is HTTP/2 straight to Cursor, so
 * the relay tunnels to Cursor's own hosts and nowhere else, and the agent holds the session it was given.
 * AAS's tools reach it over MCP. (Its user hooks did not run in print mode in testing, so it has no hook
 * bridge yet; decision log §51.) At `observe` its shell and writes are denied by its own permissions, so every action is a
 * governed tool a human approves; otherwise it may run commands, which the sandbox bounds. Its home and
 * settings are fresh and inside the attempt's temporary folder (which must be a short path: Cursor puts a
 * socket folder there).
 */
export const cursor: AgentAdapter = {
  name: 'cursor',
  api: 'cursor',
  tunnelHosts: ['api2.cursor.sh', 'agentn.global.api5.cursor.sh', 'agent.global.api5.cursor.sh', 'agentn.api5.cursor.sh', 'agent.api5.cursor.sh'],
  // Its version folder: the launcher script, its Node and its modules.
  installRoots: (binary) => [dirname(binary)],
  configure: (s) => {
    const config = join(s.home, '.cursor');
    s.write(join(config, 'mcp.json'), JSON.stringify({ mcpServers: { aas: { url: s.relay.mcpUrl } } }, null, 2));
    s.write(join(config, 'cli-config.json'), JSON.stringify({ version: 1, permissions: s.observe ? { allow: ['Mcp(aas:*)'], deny: ['Shell(*)', 'Write(*)'] } : { allow: ['Shell(*)', 'Write(*)', 'Mcp(aas:*)'], deny: [] } }, null, 2));
    return {
      args: ['-p', '--trust', '--approve-mcps', '--endpoint', s.relay.rootUrl, ...(s.observe ? [] : ['--force']), ...(s.model === 'auto' ? [] : ['--model', s.model]), s.prompt],
      env: { HTTPS_PROXY: s.relay.proxyUrl, HTTP_PROXY: s.relay.proxyUrl, NO_PROXY: '127.0.0.1,localhost', CURSOR_API_KEY: 'relay-holds-the-key', CURSOR_CONFIG_DIR: config, CURSOR_DATA_DIR: join(s.home, '.cursor-data') },
    };
  },
};

export type BoxedAgent = {
  readonly attempt: BoxedAttempt;
  /** The attempt's sandbox; the launcher adds the agent's install, its configuration and the relay port. */
  readonly policy: SandboxPolicy;
  readonly upstream: Upstream;
  /** The model's name at the provider. */
  readonly model: string;
  /** The agent's executable for this platform. */
  readonly binary: string;
  readonly prompt: string;
  /** Where the Sentinel keeps configuration; outside every project. */
  readonly stateDir: string;
  readonly transport?: Transport;
  /** For tests: how a tunnel connects. */
  readonly tunnelConnect?: (host: string) => Promise<Duplex>;
};

export async function startBoxed(host: AttemptHost, adapter: AgentAdapter, o: BoxedAgent): Promise<{ child: ChildProcess; relay: ModelRelay }> {
  if (!/^[A-Za-z0-9._:/-]{1,128}$/.test(o.model)) throw new AasFailure('usage.invalid_argument', 'A model name is plain letters, digits and . _ : / -.', {});
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(o.attempt.id)) throw new AasFailure('usage.invalid_argument', 'An attempt id is plain letters, digits and . _ -.', {});
  if ((o.upstream.api ?? 'openai-chat') !== adapter.api) throw new AasFailure('usage.invalid_argument', `${adapter.name} speaks ${adapter.api}; the model upstream must too.`, { upstream: o.upstream.api ?? 'openai-chat' });
  const binary = realpathSync(o.binary);
  const relay = new ModelRelay({
    upstream: o.upstream, tools: host.toolBridge(o.attempt.id), hooks: host.hookBridge(o.attempt.id),
    record: (r) => {
      host.recordModelRequest(o.attempt.id, r);
    },
    admit: () => {
      host.admitModelRequest(o.attempt.id);
    },
    ...(o.transport === undefined ? {} : { transport: o.transport }),
    ...(adapter.tunnelHosts === undefined ? {} : { tunnel: { hosts: adapter.tunnelHosts, ...(o.tunnelConnect === undefined ? {} : { connect: o.tunnelConnect }) } }),
    // Every adapter but Cursor's carries the attempt's key on each request. Cursor's own API calls are not yet
    // proven to (its account is at its usage limit), so it still relies on the secret prefix (Phase 10, open).
    keyed: adapter.name !== 'cursor',
  });
  const port = await relay.start();
  try {
    const { dir, home } = await host.agentFolders(o.attempt.id, o.policy.tmp);
    const files: Record<string, string> = {};
    const write = (path: string, text: string): void => {
      files[path] = text;
    };
    const { args, env } = adapter.configure({ dir, home, tmp: o.policy.tmp, relay: { rootUrl: relay.rootUrl, baseUrl: relay.baseUrl, mcpUrl: relay.mcpUrl, hookUrl: relay.hookUrl, proxyUrl: relay.proxyUrl, key: relay.agentKey }, model: o.model, observe: host.presetFor(o.attempt.contract) === 'observe', prompt: o.prompt, write });
    await host.writeAgentFiles(files);
    const policy: SandboxPolicy = {
      ...o.policy,
      system: [...o.policy.system, ...adapter.installRoots(binary).map((r) => canonicalPath(r)), canonicalPath(dir)],
      relayPort: port,
      selfInfo: true,
      env: { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: o.policy.tmp, ...env },
    };
    const child = host.startAttempt(o.attempt, policy, { program: canonicalPath(binary), args, cwd: o.policy.projectRoot });
    host.onEnd(o.attempt.id, () => {
      void relay.close();
    });
    return { child, relay };
  } catch (e) {
    await relay.close();
    throw e;
  }
}

/** A boxed OpenCode: `startBoxed` with the OpenCode adapter. */
export function startOpenCode(host: AttemptHost, o: BoxedAgent): Promise<{ child: ChildProcess; relay: ModelRelay }> {
  return startBoxed(host, openCode, o);
}

