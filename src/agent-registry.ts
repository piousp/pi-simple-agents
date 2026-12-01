import path from "node:path";
import {
  discoverAgents,
  dedupeByResolvedName,
  findProjectAgentsDirs,
  loadSettings,
  applyOverrides,
  type AgentConfig,
  type CacheEntry,
  type SubagentSettings,
} from "./agents.ts";

export interface LoadedAgents {
  /** Overrides already applied. Treat as immutable. */
  agents: readonly AgentConfig[];
  /** The settings this load resolved for `cwd`, project file included. Treat
      as immutable. */
  readonly settings: SubagentSettings;
}

export interface AgentRegistryLoadOptions {
  /** Opt-in switch for project agent discovery. Only `true` reads the
      `.pi/agents` directories of `cwd` and of its ancestors up to the
      repository root; absent, `false` or any other value reads the global
      agents dir alone. */
  projectTrusted?: boolean;
}

export interface AgentRegistry {
  /** Async, TTL-cached (5s, inherited from the underlying loaders),
      in-flight-deduped, never rejects. Updates the peek snapshot for `cwd`
      on completion. */
  load(cwd: string, opts?: AgentRegistryLoadOptions): Promise<LoadedAgents>;
  /** Sync, zero I/O. Last COMPLETED load for exactly this cwd, or undefined.
      May be arbitrarily stale; freshness is driven by load() callers. */
  peek(cwd: string): LoadedAgents | undefined;
}

export interface AgentRegistryPaths {
  agentsDir: string;
  userSettingsPath: string;
}

/** No I/O at construction. Project settings path is derived internally as
    path.join(cwd, ".pi", "settings.json") — package convention, one
    implementation, no injection point (YAGNI). */
export function createAgentRegistry(paths: AgentRegistryPaths): AgentRegistry {
  const agentsCache = new Map<string, CacheEntry<Promise<AgentConfig[]>>>();
  const settingsCache = new Map<string, CacheEntry<Promise<SubagentSettings>>>();
  const warnRegistry = new Map<string, number>();
  const snapshots = new Map<string, LoadedAgents>();

  /** One discovery pass per directory, fed by the dir-keyed `agentsCache`;
      the results are concatenated in input order, which is what gives the
      composed list its precedence, and then deduped across directories with
      the same first-wins rule each directory already applies internally. */
  async function discoverAcross(dirs: readonly string[]): Promise<AgentConfig[]> {
    const perDir = await Promise.all(
      dirs.map((dir) => discoverAgents(dir, agentsCache, warnRegistry)),
    );
    return dedupeByResolvedName(perDir.flat(), warnRegistry);
  }

  async function load(cwd: string, opts?: AgentRegistryLoadOptions): Promise<LoadedAgents> {
    const projectSettingsPath = path.join(cwd, ".pi", "settings.json");
    const projectDirs = opts?.projectTrusted === true
      ? findProjectAgentsDirs(cwd)
      : Promise.resolve<string[]>([]);

    const [projectAgentsDirs, settings] = await Promise.all([
      projectDirs,
      loadSettings(paths.userSettingsPath, projectSettingsPath, settingsCache),
    ]);

    const discovered = await discoverAcross([...projectAgentsDirs, paths.agentsDir]);

    const agents = applyOverrides(discovered, settings.agentOverrides);

    const result: LoadedAgents = { agents, settings };
    snapshots.set(cwd, result);
    return result;
  }

  function peek(cwd: string): LoadedAgents | undefined {
    return snapshots.get(cwd);
  }

  return { load, peek };
}
