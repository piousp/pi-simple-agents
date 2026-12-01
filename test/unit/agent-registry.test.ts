import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAgentRegistry } from "../../src/agent-registry.ts";

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-agents-registry-test-"));
}

function writeAgentFile(dir: string, filename: string, content: string): string {
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, content, "utf8");
  return filePath;
}

test("load: returns agents from the agents dir with overrides applied", async () => {
  const agentsDir = makeTmpDir();
  const cwd = makeTmpDir();
  const userSettingsPath = path.join(makeTmpDir(), "user-settings.json");
  try {
    writeAgentFile(
      agentsDir,
      "scout.md",
      `---
name: scout
description: Finds things
model: sonnet
---
Body content.
`,
    );

    const projectSettingsPath = path.join(cwd, ".pi", "settings.json");
    fs.mkdirSync(path.dirname(projectSettingsPath), { recursive: true });
    fs.writeFileSync(
      projectSettingsPath,
      JSON.stringify({
        "pi-simple-agents": {
          agentOverrides: {
            scout: { model: "overridden-model" },
          },
        },
      }),
      "utf8",
    );

    const registry = createAgentRegistry({ agentsDir, userSettingsPath });
    const loaded = await registry.load(cwd);

    assert.equal(loaded.agents.length, 1);
    assert.equal(loaded.agents[0]!.name, "scout");
    assert.equal(loaded.agents[0]!.model, "overridden-model");
  } finally {
    fs.rmSync(agentsDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("load: settings.disallowChildCallback reflects the project settings file", async () => {
  const agentsDir = makeTmpDir();
  const cwd = makeTmpDir();
  const otherCwd = makeTmpDir();
  const userSettingsPath = path.join(makeTmpDir(), "user-settings.json");
  try {
    const projectSettingsPath = path.join(cwd, ".pi", "settings.json");
    fs.mkdirSync(path.dirname(projectSettingsPath), { recursive: true });
    fs.writeFileSync(
      projectSettingsPath,
      JSON.stringify({ "pi-simple-agents": { disallowChildCallback: true } }),
      "utf8",
    );

    const registry = createAgentRegistry({ agentsDir, userSettingsPath });
    const loaded = await registry.load(cwd);

    assert.deepEqual(loaded.settings, { agentOverrides: {}, disallowChildCallback: true });

    // Same seam, no settings file for this cwd: the default is materialized, so
    // a consumer reads false and never has to test for undefined.
    const withoutSettings = await registry.load(otherCwd);
    assert.deepEqual(withoutSettings.settings, {
      agentOverrides: {},
      disallowChildCallback: false,
    });
  } finally {
    fs.rmSync(agentsDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(otherCwd, { recursive: true, force: true });
  }
});

test("peek: before any load returns undefined", () => {
  const agentsDir = makeTmpDir();
  const cwd = makeTmpDir();
  const userSettingsPath = path.join(makeTmpDir(), "user-settings.json");
  try {
    const registry = createAgentRegistry({ agentsDir, userSettingsPath });
    assert.equal(registry.peek(cwd), undefined);
  } finally {
    fs.rmSync(agentsDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("peek: after await load(cwd) deep-equals the resolved value", async () => {
  const agentsDir = makeTmpDir();
  const cwd = makeTmpDir();
  const userSettingsPath = path.join(makeTmpDir(), "user-settings.json");
  try {
    const registry = createAgentRegistry({ agentsDir, userSettingsPath });
    const loaded = await registry.load(cwd);

    assert.deepEqual(registry.peek(cwd), loaded);
  } finally {
    fs.rmSync(agentsDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("peek: for a different cwd stays undefined after load(cwd)", async () => {
  const agentsDir = makeTmpDir();
  const cwd = makeTmpDir();
  const otherCwd = makeTmpDir();
  const userSettingsPath = path.join(makeTmpDir(), "user-settings.json");
  try {
    const registry = createAgentRegistry({ agentsDir, userSettingsPath });
    await registry.load(cwd);

    assert.equal(registry.peek(otherCwd), undefined);
  } finally {
    fs.rmSync(agentsDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(otherCwd, { recursive: true, force: true });
  }
});

test("load: called twice on the same registry instance dedupes the inert-field warning to one console.warn call", async (t) => {
  const agentsDir = makeTmpDir();
  const cwd = makeTmpDir();
  const userSettingsPath = path.join(makeTmpDir(), "user-settings.json");
  try {
    writeAgentFile(
      agentsDir,
      "agent-a.md",
      `---
name: agent-a
description: First agent
permissionMode: default
---
Body A.
`,
    );

    const warnSpy = t.mock.method(console, "warn");
    const registry = createAgentRegistry({ agentsDir, userSettingsPath });

    await registry.load(cwd);
    await registry.load(cwd);

    const inertSummaryCalls = warnSpy.mock.calls.filter(
      (call) =>
        typeof call.arguments[0] === "string" &&
        (call.arguments[0] as string).includes("accepted but inert in pi"),
    );

    assert.equal(inertSummaryCalls.length, 1);
  } finally {
    fs.rmSync(agentsDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("load: two separately-constructed registries each warn once for the inert field (not deduped across instances)", async (t) => {
  const agentsDir = makeTmpDir();
  const cwd = makeTmpDir();
  const userSettingsPath = path.join(makeTmpDir(), "user-settings.json");
  try {
    writeAgentFile(
      agentsDir,
      "agent-a.md",
      `---
name: agent-a
description: First agent
permissionMode: default
---
Body A.
`,
    );

    const warnSpy = t.mock.method(console, "warn");
    const registryOne = createAgentRegistry({ agentsDir, userSettingsPath });
    const registryTwo = createAgentRegistry({ agentsDir, userSettingsPath });

    await registryOne.load(cwd);
    await registryTwo.load(cwd);

    const inertSummaryCalls = warnSpy.mock.calls.filter(
      (call) =>
        typeof call.arguments[0] === "string" &&
        (call.arguments[0] as string).includes("accepted but inert in pi"),
    );

    assert.equal(inertSummaryCalls.length, 2);
  } finally {
    fs.rmSync(agentsDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("createAgentRegistry: constructing with a nonexistent agentsDir does not throw", () => {
  const agentsDir = path.join(makeTmpDir(), "does-not-exist");
  const userSettingsPath = path.join(makeTmpDir(), "user-settings.json");

  assert.doesNotThrow(() => {
    createAgentRegistry({ agentsDir, userSettingsPath });
  });
});

test("load: against a nonexistent agentsDir resolves to empty agents", async () => {
  const agentsDir = path.join(makeTmpDir(), "does-not-exist");
  const cwd = makeTmpDir();
  const userSettingsPath = path.join(makeTmpDir(), "user-settings.json");
  try {
    const registry = createAgentRegistry({ agentsDir, userSettingsPath });

    await assert.doesNotReject(async () => {
      const loaded = await registry.load(cwd);
      assert.deepEqual(loaded, {
        agents: [],
        settings: { agentOverrides: {}, disallowChildCallback: false },
      });
    });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("load: projectTrusted true merges the agents of the project directories with the global ones", async () => {
  const agentsDir = makeTmpDir();
  const repo = makeTmpDir();
  const userSettingsPath = path.join(makeTmpDir(), "user-settings.json");
  try {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const projectAgentsDir = path.join(repo, ".pi", "agents");
    fs.mkdirSync(projectAgentsDir, { recursive: true });

    writeAgentFile(
      agentsDir,
      "global-only.md",
      `---
name: global-only
description: Global agent
---
Global body.
`,
    );
    writeAgentFile(
      projectAgentsDir,
      "project-only.md",
      `---
name: project-only
description: Project agent
---
Project body.
`,
    );

    const registry = createAgentRegistry({ agentsDir, userSettingsPath });
    const loaded = await registry.load(repo, { projectTrusted: true });

    assert.deepEqual(
      loaded.agents.map((agent) => agent.name).sort(),
      ["global-only", "project-only"],
    );
    const projectAgent = loaded.agents.find((agent) => agent.name === "project-only");
    assert.equal(projectAgent?.filePath, path.join(projectAgentsDir, "project-only.md"));
  } finally {
    fs.rmSync(agentsDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("load: without opts, and with projectTrusted false, agents under <cwd>/.pi/agents are not loaded", async () => {
  const agentsDir = makeTmpDir();
  const repo = makeTmpDir();
  const userSettingsPath = path.join(makeTmpDir(), "user-settings.json");
  try {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const projectAgentsDir = path.join(repo, ".pi", "agents");
    fs.mkdirSync(projectAgentsDir, { recursive: true });

    writeAgentFile(
      agentsDir,
      "global-only.md",
      `---
name: global-only
description: Global agent
---
Global body.
`,
    );
    writeAgentFile(
      projectAgentsDir,
      "project-only.md",
      `---
name: project-only
description: Project agent
---
Project body.
`,
    );

    const registry = createAgentRegistry({ agentsDir, userSettingsPath });

    const withoutOpts = await registry.load(repo);
    assert.deepEqual(
      withoutOpts.agents.map((agent) => agent.name),
      ["global-only"],
    );

    const explicitlyUntrusted = await registry.load(repo, { projectTrusted: false });
    assert.deepEqual(
      explicitlyUntrusted.agents.map((agent) => agent.name),
      ["global-only"],
    );
  } finally {
    fs.rmSync(agentsDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("load: between two nested project .pi/agents a duplicate name resolves to the directory nearest the cwd, with a warning", async (t) => {
  const agentsDir = makeTmpDir();
  const repo = makeTmpDir();
  const userSettingsPath = path.join(makeTmpDir(), "user-settings.json");
  try {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const repoAgentsDir = path.join(repo, ".pi", "agents");
    fs.mkdirSync(repoAgentsDir, { recursive: true });
    const sub = path.join(repo, "sub");
    fs.mkdirSync(sub, { recursive: true });
    const subAgentsDir = path.join(sub, ".pi", "agents");
    fs.mkdirSync(subAgentsDir, { recursive: true });

    writeAgentFile(
      repoAgentsDir,
      "scout.md",
      `---
name: scout
description: Scout at the repository root
---
Root body.
`,
    );
    writeAgentFile(
      subAgentsDir,
      "scout.md",
      `---
name: scout
description: Scout in the sub directory
---
Sub body.
`,
    );

    const warnSpy = t.mock.method(console, "warn");
    const registry = createAgentRegistry({ agentsDir, userSettingsPath });

    const loaded = await registry.load(sub, { projectTrusted: true });

    assert.equal(loaded.agents.length, 1);
    assert.equal(loaded.agents[0]!.name, "scout");
    assert.equal(loaded.agents[0]!.description, "Scout in the sub directory");
    assert.equal(loaded.agents[0]!.filePath, path.join(subAgentsDir, "scout.md"));

    const duplicateWarning = warnSpy.mock.calls.find((call) => {
      const message = call.arguments[0] as string;
      return typeof message === "string"
        && message.includes("duplicate")
        && message.includes("scout");
    });
    assert.ok(duplicateWarning, "expected a console.warn call mentioning 'duplicate' and 'scout'");
  } finally {
    fs.rmSync(agentsDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("load: a name defined in both the project and the global dir resolves to the project one, with a warning", async (t) => {
  const agentsDir = makeTmpDir();
  const repo = makeTmpDir();
  const userSettingsPath = path.join(makeTmpDir(), "user-settings.json");
  try {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const projectAgentsDir = path.join(repo, ".pi", "agents");
    fs.mkdirSync(projectAgentsDir, { recursive: true });

    writeAgentFile(
      agentsDir,
      "scout.md",
      `---
name: scout
description: Global scout
---
Global body.
`,
    );
    writeAgentFile(
      projectAgentsDir,
      "scout.md",
      `---
name: scout
description: Project scout
---
Project body.
`,
    );

    const warnSpy = t.mock.method(console, "warn");
    const registry = createAgentRegistry({ agentsDir, userSettingsPath });

    const loaded = await registry.load(repo, { projectTrusted: true });

    assert.equal(loaded.agents.length, 1);
    assert.equal(loaded.agents[0]!.description, "Project scout");
    assert.equal(loaded.agents[0]!.filePath, path.join(projectAgentsDir, "scout.md"));

    const duplicateWarning = warnSpy.mock.calls.find((call) => {
      const message = call.arguments[0] as string;
      return typeof message === "string"
        && message.includes("duplicate")
        && message.includes("scout");
    });
    assert.ok(duplicateWarning, "expected a console.warn call mentioning 'duplicate' and 'scout'");
  } finally {
    fs.rmSync(agentsDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("load: two cwds on one registry instance each see their own project agents and share the global ones", async () => {
  const agentsDir = makeTmpDir();
  const repoA = makeTmpDir();
  const repoB = makeTmpDir();
  const userSettingsPath = path.join(makeTmpDir(), "user-settings.json");
  try {
    fs.mkdirSync(path.join(repoA, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repoB, ".git"), { recursive: true });
    const projectAgentsDirA = path.join(repoA, ".pi", "agents");
    const projectAgentsDirB = path.join(repoB, ".pi", "agents");
    fs.mkdirSync(projectAgentsDirA, { recursive: true });
    fs.mkdirSync(projectAgentsDirB, { recursive: true });

    writeAgentFile(
      agentsDir,
      "global-only.md",
      `---
name: global-only
description: Global agent
---
Global body.
`,
    );
    writeAgentFile(
      projectAgentsDirA,
      "a-only.md",
      `---
name: a-only
description: Agent of repository A
---
A body.
`,
    );
    writeAgentFile(
      projectAgentsDirB,
      "b-only.md",
      `---
name: b-only
description: Agent of repository B
---
B body.
`,
    );

    const registry = createAgentRegistry({ agentsDir, userSettingsPath });

    const loadedA = await registry.load(repoA, { projectTrusted: true });
    const loadedB = await registry.load(repoB, { projectTrusted: true });

    assert.deepEqual(loadedA.agents.map((agent) => agent.name).sort(), ["a-only", "global-only"]);
    assert.deepEqual(loadedB.agents.map((agent) => agent.name).sort(), ["b-only", "global-only"]);

    assert.equal(registry.peek(repoA), loadedA);
    assert.equal(registry.peek(repoB), loadedB);
  } finally {
    fs.rmSync(agentsDir, { recursive: true, force: true });
    fs.rmSync(repoA, { recursive: true, force: true });
    fs.rmSync(repoB, { recursive: true, force: true });
  }
});
