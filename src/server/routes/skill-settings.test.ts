import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Hono } from "hono";

// Every path the server uses hangs off the home folder, which is read when
// the modules load: point it at a throwaway one before importing them.
const home = await realpath(await mkdtemp(join(tmpdir(), "dashboard-home-")));
process.env.HOME = home;
const project = join(home, "work");

const GLOBAL = join(home, ".claude/settings.json");
const PROJECT = join(project, ".claude/settings.json");
const LOCAL = join(project, ".claude/settings.local.json");
const HOOKS = { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] };

let skills: Hono;
let profiles: Hono;
let health: Hono;

const write = async (path: string, data: unknown) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof data === "string" ? data : JSON.stringify(data));
};
const read = async (path: string) => JSON.parse(await readFile(path, "utf-8"));
const scope = `?project=${Buffer.from(project).toString("base64")}`;
const send = async (app: Hono, method: string, path: string, body: unknown) => {
  const res = await app.request(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};
const get = async (app: Hono, path: string) => (await app.request(path)).json();
const skill = async (id: string, query = "") => {
  const list = (await get(skills, `/${query}`)).skills as { id: string; enabled: boolean; state: string }[];
  const found = list.find((s) => s.id === id);
  return found && { enabled: found.enabled, state: found.state };
};

before(async () => {
  const { PATHS } = await import("../lib/paths");
  assert.ok(PATHS.globalSettings.startsWith(home), "tests must never touch the real home folder");
  ({ skills } = await import("./skills"));
  ({ profiles } = await import("./profiles"));
  ({ health } = await import("./health"));
});

beforeEach(async () => {
  for (const dir of [join(home, ".claude"), project]) await rm(dir, { recursive: true, force: true });
  await write(join(home, ".claude.json"), { projects: { [project]: {} } });
  await write(GLOBAL, {
    model: "opus",
    enabledPlugins: { "a@m": true, "b@m": true },
    skillOverrides: { tinypng: "user-invocable-only" },
    hooks: HOOKS,
  });
  for (const name of ["humanizer", "tinypng"]) {
    await write(join(home, ".claude/skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\n`);
  }
  await write(join(project, ".claude/skills/deploy/SKILL.md"), "---\nname: deploy\ndescription: d\n---\n");
  const pluginDir = join(home, ".claude/plugins/cache/a");
  await write(join(pluginDir, "skills/helper/SKILL.md"), "---\nname: helper\ndescription: d\n---\n");
  await write(join(home, ".claude/plugins/installed_plugins.json"), {
    version: 2,
    plugins: { "a@m": [{ scope: "user", installPath: pluginDir, version: "1" }] },
  });
});

test("a skill switch writes skillOverrides, the key Claude Code reads", async () => {
  assert.equal((await send(skills, "PUT", "/toggle", { skillId: "humanizer", enabled: false })).status, 200);
  const saved = await read(GLOBAL);
  assert.deepEqual(saved.skillOverrides, { tinypng: "user-invocable-only", humanizer: "off" });
  assert.equal(saved.enabledSkills, undefined);
  assert.deepEqual(saved.hooks, HOOKS);
  assert.deepEqual(await skill("humanizer"), { enabled: false, state: "off" });

  // Back on: the override goes away instead of piling up.
  await send(skills, "PUT", "/toggle", { skillId: "humanizer", enabled: true });
  assert.deepEqual((await read(GLOBAL)).skillOverrides, { tinypng: "user-invocable-only" });
});

test("a skill Claude can't see shows as off, and why", async () => {
  assert.deepEqual(await skill("tinypng"), { enabled: false, state: "user-invocable-only" });
  await write(GLOBAL, { skillOverrides: { tinypng: "name-only" }, enabledSkills: { humanizer: false } });
  assert.deepEqual(await skill("tinypng"), { enabled: true, state: "name-only" });
  // The old key never did anything, so it no longer pretends to.
  assert.deepEqual(await skill("humanizer"), { enabled: true, state: "on" });
});

test("in a project, switches go to settings.local.json, which wins", async () => {
  await write(PROJECT, { skillOverrides: { humanizer: "off" } });
  assert.deepEqual(await skill("humanizer", scope), { enabled: false, state: "off" });
  await send(skills, "PUT", `/toggle${scope}`, { skillId: "humanizer", enabled: true });
  await send(skills, "PUT", `/toggle${scope}`, { skillId: "project:deploy", enabled: false });
  assert.deepEqual(await read(LOCAL), { skillOverrides: { humanizer: "on", deploy: "off" } });
  assert.deepEqual(await read(PROJECT), { skillOverrides: { humanizer: "off" } });
  assert.deepEqual(await skill("humanizer", scope), { enabled: true, state: "on" });
  assert.deepEqual(await skill("project:deploy", scope), { enabled: false, state: "off" });
});

test("a plugin's skill follows its plugin and can't be switched alone", async () => {
  assert.equal((await skill("a:helper"))?.enabled, true);
  const original = await readFile(GLOBAL, "utf-8");
  const res = await send(skills, "PUT", "/toggle", { skillId: "a:helper", enabled: false });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /plugin/i);
  assert.equal(await readFile(GLOBAL, "utf-8"), original);
});

test("switching to a profile without hooks or skills leaves both alone, and it shows as active", async () => {
  await write(join(home, ".claude/profiles/core.json"), { enabledPlugins: { "a@m": true } });
  assert.equal((await send(profiles, "POST", "/switch", { profileName: "core" })).status, 200);
  assert.deepEqual(await read(GLOBAL), {
    model: "opus",
    enabledPlugins: { "a@m": true, "b@m": false },
    skillOverrides: { tinypng: "user-invocable-only" },
    hooks: HOOKS,
  });
  assert.equal((await get(profiles, "/")).activeProfile, "core");
  assert.equal((await get(health, "/")).summary.activeProfile, "core");
});

test("a profile saved with hooks: {} leaves hooks alone too", async () => {
  await write(join(home, ".claude/profiles/empty.json"), { enabledPlugins: {}, enabledSkills: {}, hooks: {} });
  await send(profiles, "POST", "/switch", { profileName: "empty" });
  assert.deepEqual((await read(GLOBAL)).hooks, HOOKS);
  await send(profiles, "POST", `/switch${scope}`, { profileName: "empty" });
  assert.equal("hooks" in (await read(PROJECT)), false);
});

test("a profile with hooks still sets them", async () => {
  const hooks = { PreCompact: HOOKS.Stop };
  await write(join(home, ".claude/profiles/hooked.json"), { enabledPlugins: {}, hooks });
  await send(profiles, "POST", "/switch", { profileName: "hooked" });
  assert.deepEqual((await read(GLOBAL)).hooks, hooks);
});

test("a profile switches the skills it names and only those", async () => {
  await write(join(home, ".claude/profiles/writing.json"), {
    enabledPlugins: { "a@m": true, "b@m": true },
    // tinypng is already hidden from Claude: its "/name only" state stays.
    enabledSkills: { humanizer: false, tinypng: false, "a:helper": true },
  });
  await send(profiles, "POST", "/switch", { profileName: "writing" });
  assert.deepEqual((await read(GLOBAL)).skillOverrides, { tinypng: "user-invocable-only", humanizer: "off" });
  assert.equal((await get(profiles, "/")).activeProfile, "writing");
  assert.equal((await get(health, "/")).summary.activeProfile, "writing");
});

test("saving the current setup and switching back to it restores the skills", async () => {
  await send(skills, "PUT", "/toggle", { skillId: "humanizer", enabled: false });
  await send(profiles, "POST", "/save-current", { name: "saved", description: "" });
  assert.deepEqual((await read(join(home, ".claude/profiles/saved.json"))).enabledSkills, { humanizer: false, tinypng: false });
  await send(skills, "PUT", "/toggle", { skillId: "humanizer", enabled: true });
  await send(profiles, "POST", "/switch", { profileName: "saved" });
  assert.deepEqual((await read(GLOBAL)).skillOverrides, { tinypng: "user-invocable-only", humanizer: "off" });
});
