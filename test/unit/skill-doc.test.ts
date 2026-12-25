import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "../../src/frontmatter.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const skillDir = path.join(repoRoot, "skills", "invoking-subagents");
const skillPath = path.join(skillDir, "SKILL.md");

test("skills/invoking-subagents/SKILL.md exists and its frontmatter parses without warnings", () => {
  assert.equal(fs.existsSync(skillPath), true);

  const content = fs.readFileSync(skillPath, "utf8");
  const { frontmatter, warnings } = parseFrontmatter(content);

  assert.deepEqual(warnings, []);
  assert.ok(frontmatter.name, "expected frontmatter.name to be set");
});

test("frontmatter.name matches the naming convention and the parent directory basename", () => {
  const content = fs.readFileSync(skillPath, "utf8");
  const { frontmatter } = parseFrontmatter(content);

  assert.equal(frontmatter.name, "invoking-subagents");
  assert.match(frontmatter.name as string, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok((frontmatter.name as string).length <= 64);
  assert.equal(frontmatter.name, path.basename(skillDir));
});

test("frontmatter.description is a non-empty string within the length limit", () => {
  const content = fs.readFileSync(skillPath, "utf8");
  const { frontmatter } = parseFrontmatter(content);

  assert.equal(typeof frontmatter.description, "string");
  const description = (frontmatter.description as string).trim();
  assert.ok(description.length > 0);
  assert.ok(description.length <= 1024);
});

test("SKILL.md body has fewer than 500 lines", () => {
  const content = fs.readFileSync(skillPath, "utf8");
  const { body } = parseFrontmatter(content);

  const lineCount = body.split(/\r?\n/).length;
  assert.ok(lineCount < 500, `expected body to have < 500 lines, got ${lineCount}`);
});

// A run can stop and ask its launcher. This skill is where the model reads how the
// question arrives, how to answer it, and how the capability is switched off.
test("SKILL.md documents answering a subagent's question with subagent_job and how to turn the callback off", () => {
  const content = fs.readFileSync(skillPath, "utf8");

  assert.match(content, /## Answering a subagent's question/);
  assert.match(content, /subagent_callback/);
  assert.match(content, /subagent_job/);
  assert.match(content, /disallowChildCallback/);
});

// A question travels both ways through one tool and never blocks. This skill is
// where the model reads which action it calls, how the answer arrives, when the
// question closes, and which two switches withhold the capability.
test("SKILL.md documents the two-way subagent_callback contract, the non-blocking answer message, the closing rules and the two switches that withhold it", () => {
  const content = fs.readFileSync(skillPath, "utf8");

  assert.match(content, /## Answering a subagent's question/);
  assert.match(content, /"action": "ask"/);
  assert.match(content, /"action": "answer"/);
  assert.match(content, /subagent-answer/);
  assert.match(content, /subagent-question-closed/);
  assert.match(content, /no timeout/i);
  assert.match(content, /disallowedTools: subagent_callback/);
  assert.match(content, /disallowChildCallback/);
});

test("SKILL.md documents the injected budget tool and that continue needs a settled run", () => {
  const content = fs.readFileSync(skillPath, "utf8");

  assert.match(content, /## Checking a run's budget/);
  assert.match(content, /subagent_budget/);
  assert.match(content, /cancelled/);
  assert.match(content, /already finished/);
});

test("package.json declares pi.skills including ./skills", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));

  assert.ok(Array.isArray(pkg.pi?.skills));
  assert.ok(pkg.pi.skills.includes("./skills"));
});
