import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Hono } from "hono";

// The home folder is read when the modules load: point it at a throwaway one first.
const home = await realpath(await mkdtemp(join(tmpdir(), "dashboard-home-")));
process.env.HOME = home;
const project = join(home, "work");
const scope = `?project=${Buffer.from(project).toString("base64")}`;

const GLOBAL = join(home, ".claude/settings.json");
const PROJECT = join(project, ".claude/settings.json");
const LOCAL = join(project, ".claude/settings.local.json");
const CLAUDE_JSON = join(home, ".claude.json");
const PROFILE = join(home, ".claude/profiles/core.json");

// A missing comma on line 3. The value stands in for a key that must not leak.
const MISSING_COMMA = '{\n  "env": { "TOKEN": "hush-hush" }\n  "model": "opus"\n}\n';

const apps: Record<string, Hono> = {};

const write = async (path: string, data: unknown) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof data === "string" ? data : JSON.stringify(data));
};
const text = (path: string) => readFile(path, "utf-8");
const send = async (app: Hono, method: string, path: string, body: unknown) => {
  const res = await app.request(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, error: String((await res.json()).error ?? "") };
};

before(async () => {
  const { PATHS } = await import("../lib/paths");
  assert.ok(PATHS.globalSettings.startsWith(home), "tests must never touch the real home folder");
  apps.plugins = (await import("./plugins")).plugins;
  apps.config = (await import("./config")).config;
  apps.mcp = (await import("./mcp")).mcp;
  apps.profiles = (await import("./profiles")).profiles;
});

beforeEach(async () => {
  for (const dir of [join(home, ".claude"), project]) await rm(dir, { recursive: true, force: true });
  await write(CLAUDE_JSON, { projects: { [project]: {} } });
  await write(GLOBAL, { model: "opus", enabledPlugins: { "a@m": true } });
  await write(PROFILE, { enabledPlugins: { "b@m": true } });
});

test("a switch refuses to save over a settings file with a typo, and says where it is", async () => {
  await write(GLOBAL, MISSING_COMMA);
  const res = await send(apps.plugins, "PUT", "/toggle", { pluginId: "a@m", enabled: false });
  assert.equal(res.status, 500);
  assert.match(res.error, /~\/\.claude\/settings\.json/);
  assert.match(res.error, /line 3/);
  assert.equal(await text(GLOBAL), MISSING_COMMA);
});

test("blank lines at the top count towards the line number", async () => {
  await write(GLOBAL, `${"\n".repeat(9)}${MISSING_COMMA}`);
  const res = await send(apps.plugins, "PUT", "/toggle", { pluginId: "a@m", enabled: false });
  assert.match(res.error, /line 12/);
});

test("the message never quotes what is in the file", async () => {
  for (const broken of [MISSING_COMMA, '{ "env": { "TOKEN": hush-hush } }', "hush-hush"]) {
    await write(GLOBAL, broken);
    const res = await send(apps.plugins, "PUT", "/toggle", { pluginId: "a@m", enabled: false });
    assert.match(res.error, /settings\.json/);
    assert.doesNotMatch(res.error, /hush/);
    assert.equal(await text(GLOBAL), broken);
  }
});

test("files that used to be repaired by guessing are refused too", async () => {
  for (const broken of ['{ "model": "opus" } }', '{\n  "model": "opus",\n  "env": {']) {
    await write(GLOBAL, broken);
    const res = await send(apps.plugins, "PUT", "/toggle", { pluginId: "a@m", enabled: false });
    assert.equal(res.status, 500);
    assert.equal(await text(GLOBAL), broken);
  }
});

test("replacing the whole file is refused as well", async () => {
  await write(GLOBAL, MISSING_COMMA);
  const res = await send(apps.config, "PUT", "/global-settings", { model: "sonnet" });
  assert.equal(res.status, 500);
  assert.equal(await text(GLOBAL), MISSING_COMMA);
});

test("a broken ~/.claude.json is not reported as a bad request", async () => {
  await write(CLAUDE_JSON, MISSING_COMMA);
  const res = await send(apps.mcp, "POST", "/servers", { name: "x", command: "echo" });
  assert.equal(res.status, 500);
  assert.match(res.error, /~\/\.claude\.json/);
  assert.equal(await text(CLAUDE_JSON), MISSING_COMMA);
});

test("an empty or missing file can still be saved", async () => {
  await write(GLOBAL, "\n");
  assert.equal((await send(apps.plugins, "PUT", "/toggle", { pluginId: "a@m", enabled: true })).status, 200);
  await rm(GLOBAL);
  assert.equal((await send(apps.plugins, "PUT", "/toggle", { pluginId: "a@m", enabled: true })).status, 200);
  assert.deepEqual(JSON.parse(await text(GLOBAL)), { enabledPlugins: { "a@m": true } });
});

test("a profile switch changes nothing when any file it needs is broken", async () => {
  await write(PROFILE, { enabledPlugins: { "b@m": true }, enabledSkills: { humanizer: false }, disabledMcpServers: ["x"] });
  await write(PROJECT, { enabledPlugins: { "a@m": true } });
  const projectSettings = await text(PROJECT);
  const claudeJson = await text(CLAUDE_JSON);
  await write(LOCAL, MISSING_COMMA);

  const res = await send(apps.profiles, "POST", `/switch${scope}`, { profileName: "core" });
  assert.equal(res.status, 500);
  assert.match(res.error, /settings\.local\.json/);
  assert.equal(await text(PROJECT), projectSettings);
  assert.equal(await text(CLAUDE_JSON), claudeJson);
  assert.equal(await text(LOCAL), MISSING_COMMA);
  assert.deepEqual(await readdir(join(home, ".claude/backups")).catch(() => []), []);
});

test("a broken profile is not applied in part", async () => {
  await write(PROFILE, '{\n  "enabledPlugins": {\n    "b@m": true\n    "c@m": true\n  }\n}\n');
  const settings = await text(GLOBAL);
  const res = await send(apps.profiles, "POST", "/switch", { profileName: "core" });
  assert.equal(res.status, 500);
  assert.match(res.error, /core\.json/);
  assert.equal(await text(GLOBAL), settings);
});
