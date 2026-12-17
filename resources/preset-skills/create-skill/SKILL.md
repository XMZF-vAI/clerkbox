---
name: create-skill
version: 2.0.1
description: Create, revise, or test a reusable Agent Skill for ClerkBox. Use when the user wants to capture a workflow as a skill, edit an existing SKILL.md, or improve when a skill is selected.
description_zh: 为 ClerkBox 创建、修改或验证可复用的 Agent 技能。适用于将已有工作流程做成技能、编辑 SKILL.md，或改善技能的触发条件。
category: development
author: ClerkBox
trigger_keywords: [创建技能, 新建技能, 制作技能, 修改技能, 技能触发, create a skill, turn this into a skill, edit skill, skill authoring]
---

# Create or revise a ClerkBox skill

Capture the instructions, examples, or reusable files that would help an agent repeat a specific workflow. When the user asks to turn the current work into a skill, use the conversation and any existing artifacts to recover the steps, decisions, and expected result. Ask only for missing information that changes the skill, such as where it should be available or how to verify its output.

## Choose the skill location

For a revision, find the existing `SKILL.md` and review its relevant resources. Keep its slug and location unless the requested change calls for moving it. For a new skill, use the project scope when the instructions belong to that project or the user wants to version them alongside it. Use global scope when the user wants the skill across workspaces.

| Scope | Skill directory |
| --- | --- |
| Project | `<working-dir>/.clerkbox/skills/<slug>/` |
| Global | `~/.clerkbox/skills/<slug>/` |
| Existing Claude-compatible skill | `<working-dir>/.claude/skills/<slug>/` or `~/.claude/skills/<slug>/` |

ClerkBox discovers these paths when it scans the current workspace. Every skill has a `SKILL.md` at the root of its own directory.

## Write the instructions

1. Write a `name` that matches the directory name. Use at most 64 lowercase letters, digits, and single hyphens between segments.
2. Put the capability and its trigger scenarios in a non-empty `description` of at most 1,024 characters. Use phrases people actually say and add a boundary if a similar request could route here by mistake. ClerkBox also uses optional `trigger_keywords` for substring matching. Prefer distinctive terms or short phrases in the languages users actually use.
3. Describe the outcome, the decisions an agent needs to make, and how to check the result. Save detailed procedures for operations that benefit from them. Preserve working behavior and examples when revising an existing skill.
4. Keep `SKILL.md` focused on the main workflow. Link to a reference only where it becomes relevant, using a path relative to the skill root. Put reusable deterministic operations in `scripts/` when they warrant code. Describe the script's inputs, dependencies, and expected output.

ClerkBox exposes the skill metadata for discovery, reads the full `SKILL.md` when the skill applies, and can load linked files as needed. Aim to keep the main file under 500 lines. Include required supporting files and keep the package within ClerkBox's limits of 128 entries, 512 KB per text file, and 2 MB total.

```markdown
---
name: migration-review
description: Review database migration diffs for locking, backfills, rollback safety, and deployment ordering. Use when a user asks to review or approve a schema migration before release.
trigger_keywords: [迁移审查, schema migration review]
category: development
---

# Review a database migration

Read the migration and deployment order. Check which application versions may
run against each schema. Report blockers with the affected migration and the
deployment or rollback scenario that would fail.

For engine-specific locking rules, read [the locking guide](references/locking.md).
```

Include the linked file if you use this structure. `name` and `description` are required. ClerkBox also accepts `description_zh`, `category`, `version`, `author`, and `chains_to`. Treat `chains_to` as a hint for a possible successor, with each value naming a skill slug. ClerkBox categories are `document`, `automation`, `development`, `online`, and `custom`.

## Validate and share

- Parse the frontmatter and verify that the name matches its directory. Check that the referenced files exist and the required tools or interpreters are available.
- Try a realistic request the skill should handle and a nearby request that should route elsewhere. Verify the actual artifact or outcome against the skill's success criteria. For a revision, use the original failing example when available.
- Once the skill appears in the workspace's list, send `/<slug> <task>` to test explicit selection. For an immediate test before the next discovery scan, read the new `SKILL.md` directly. Report any runtime test you could not perform.
- Share project skills through the repository if requested. For ClerkBox's local import, use a plain Markdown `.skill` file for a single-file skill, or a `.zip` containing the `SKILL.md` and the supporting files beside it.

Format reference. [Agent Skills specification](https://agentskills.io/specification)
