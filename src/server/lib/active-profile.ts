import { readdir } from "fs/promises";
import { join } from "path";
import { PATHS, getSettingsPath } from "./paths";
import { readJsonFile } from "./file-io";
import { normalizeProfile, type StoredProfile } from "./profile-file";
import { isVisible, readSkillLayers, resolveSkill, toOverrideKey } from "./skill-overrides";
import type { HooksMap } from "../../shared/types";
import type { ClaudeJson, ProjectEntry } from "./types";

type SettingsFile = {
  enabledPlugins?: Record<string, boolean>;
  hooks?: HooksMap;
};

/** The setup in force at a scope, in the terms profiles are written in. */
export type EffectiveState = {
  plugins: Record<string, boolean>;
  isSkillVisible: (key: string) => boolean;
  hooks: HooksMap;
  enabledMcpServers: Set<string>;
  disabledMcpServers: Set<string>;
};

export const loadEffectiveState = async (projectPath?: string): Promise<EffectiveState> => {
  const globalSettings = await readJsonFile<SettingsFile>(PATHS.globalSettings);
  const projectSettings = projectPath
    ? await readJsonFile<SettingsFile>(getSettingsPath(projectPath))
    : null;
  const skillLayers = await readSkillLayers(projectPath);

  // Global MCP state, then the project's overrides
  const claudeJson = await readJsonFile<ClaudeJson>(PATHS.claudeJson);
  const enabledMcpServers = new Set(Object.keys(claudeJson?.mcpServers ?? {}));
  const disabledMcpServers = new Set(Object.keys(claudeJson?.disabledMcpServers ?? {}));
  const projectEntry = projectPath
    ? (claudeJson?.projects?.[projectPath] as ProjectEntry | undefined)
    : undefined;
  for (const name of projectEntry?.disabledMcpServers ?? []) {
    enabledMcpServers.delete(name);
    disabledMcpServers.add(name);
  }

  return {
    plugins: { ...globalSettings?.enabledPlugins, ...projectSettings?.enabledPlugins },
    isSkillVisible: (key) => isVisible(resolveSkill(key, skillLayers).state),
    hooks: projectSettings?.hooks ?? globalSettings?.hooks ?? {},
    enabledMcpServers,
    disabledMcpServers,
  };
};

export const getEnabledKeys = (map: Record<string, boolean>): string[] =>
  Object.keys(map).filter((key) => map[key]);

const isSameSet = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((key) => b.includes(key));

const stableStringify = (obj: unknown): string =>
  JSON.stringify(obj, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v
  );

/**
 * Whether the setup in force is what switching to the profile would give.
 * What a profile leaves out (skills it doesn't name, hooks when it has none,
 * MCP servers that are gone) isn't compared, because switching leaves it alone.
 */
export const isProfileActive = (profile: StoredProfile, state: EffectiveState): boolean => {
  const { enabledMcpServers: on, disabledMcpServers: off } = state;
  const isKnown = (name: string) => on.has(name) || off.has(name);
  return (
    isSameSet(getEnabledKeys(profile.enabledPlugins), getEnabledKeys(state.plugins)) &&
    Object.entries(profile.enabledSkills).every(([id, visible]) => {
      const key = toOverrideKey(id);
      return key === null || state.isSkillVisible(key) === visible;
    }) &&
    (Object.keys(profile.hooks).length === 0 ||
      stableStringify(profile.hooks) === stableStringify(state.hooks)) &&
    profile.enabledMcpServers.filter(isKnown).every((name) => on.has(name)) &&
    profile.disabledMcpServers.filter(isKnown).every((name) => off.has(name))
  );
};

export const readProfiles = async (): Promise<{ name: string; profile: StoredProfile }[]> => {
  const files = (await readdir(PATHS.profilesDir).catch(() => [])).filter((f) => f.endsWith(".json"));
  const read = await Promise.all(
    files.map(async (file) => ({
      name: file.replace(/\.json$/, ""),
      profile: normalizeProfile(await readJsonFile<unknown>(join(PATHS.profilesDir, file))),
    }))
  );
  return read.filter((p): p is { name: string; profile: StoredProfile } => p.profile !== null);
};

export const findActiveProfile = async (projectPath?: string): Promise<string | null> => {
  const [profiles, state] = await Promise.all([readProfiles(), loadEffectiveState(projectPath)]);
  return profiles.find(({ profile }) => isProfileActive(profile, state))?.name ?? null;
};
