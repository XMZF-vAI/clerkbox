---
name: find-skills
version: 2.0.1
description: Discover and install Agent Skills from the ClerkBox skill store or skills.sh. Use when the user asks to find or install a skill, browse the marketplace, or check whether an installable skill exists for a task.
description_zh: 从 ClerkBox 技能商店或 skills.sh 查找并安装 Agent 技能。适用于用户想找技能、安装指定技能、浏览技能市场，或询问某个任务有没有可安装的技能。
category: automation
author: ClerkBox
trigger_keywords: [找技能, 搜技能, 安装技能, 技能商店, 技能市场, find a skill, install a skill, skill marketplace]
---

# Find and install ClerkBox skills

Check the current skill catalog for an already installed match. Use it when it fits the user's request. For an ordinary task with no request to extend ClerkBox, follow the normal skill routing and carry out the task.

## Find candidates

1. Identify the capability the user needs. Search by the specific framework, file type, or workflow. For example, use `PowerPoint` or `PPT` in the ClerkBox store and `accessible React forms` in the community catalog. Keep private project details out of public searches.
2. Start with the [ClerkBox skill store](https://hub.cocoloop.cn/). The store matches literal substrings, so try one keyword at a time, with an alternate language or synonym if needed. Use the app's skill store for browsing and one-click installation. When searching from the agent, use `web_search` with `site:hub.cocoloop.cn` or fetch the store results and open the matching skill page.
3. Extend the search to [skills.sh](https://skills.sh/) when the first source lacks a suitable match or the user asks for broader coverage. Search with a focused English query using `npx skills find <query>` if the CLI is available, or use the website. To see the exact skills in a repository without installing them, use `npx skills add <owner/repo> --list`.
4. Deduplicate by source repository and skill name. Open the best candidates' detail pages or source folders to check task fit, ownership, dependencies, and evidence of maintenance. Include a source link and the reason for each recommendation. Popularity can help rank otherwise comparable options.

When candidates are unavailable, explain which source could be checked and continue with an installed skill or direct help if the original request allows it. For a recurring workflow with no suitable existing skill, offer to create a targeted skill.

## Install the selected skill

A search request authorizes lookup. Install when the user has selected a candidate or has already requested installation of a specific skill. Ask for a choice only when the package or desired scope is unclear. If a matching target directory already exists, check whether it already contains the requested version before replacing anything.

### ClerkBox skill store

Open the candidate's store detail to verify its author, name, and version. For agent-side installation, use the corresponding HTTPS ZIP link on `dl.cocoloop.cn`. Run the bundled installer with the exact name and URL. Both installers use the global ClerkBox skill directory by default. For a project-local install, pass the current project's `.clerkbox/skills` as the target directory.

Windows PowerShell:

```powershell
powershell.exe -NoProfile -NonInteractive -File "<this-skill-dir>\scripts\install-skill.ps1" -Name "<skill-name>" -Url "<download-url>"
```

macOS or Linux:

```bash
bash "<this-skill-dir>/scripts/install-skill.sh" --name "<skill-name>" --url "<download-url>"
```

Resolve the script paths relative to this `SKILL.md`. Use `-TargetDir` in PowerShell or `--target-dir` in Bash to select a project target. The installers check for a skill file in the archive and back up an existing target directory before replacement. If the script or its prerequisites are unavailable, use the store UI.

### skills.sh community skill

Open the linked source and locate the exact directory containing the selected `SKILL.md`. Stage that directory from the verified source in a temporary folder. Inspect its instructions and required bundled files before putting it in scope for the agent. Copy only that skill directory to the chosen ClerkBox target, preserving its slug and resources. ClerkBox looks in the project and global `.clerkbox/skills` directories, so use the planned destination explicitly.

## Verify and continue

Check the installer's exit code and verify that the intended destination contains a readable `<slug>/SKILL.md` with the expected name and resources. On a case-sensitive file system, the entry filename must be exactly `SKILL.md`. If installation failed, inspect the target and any backup before retrying. Report the actual failure if it cannot be repaired.

When the user also requested the underlying task, load the newly installed `SKILL.md` directly and continue. The skill becomes selectable in the menu and via its slash command after ClerkBox scans the workspace again, such as when the user reopens the chat or changes the working directory.

Discovery reference. [Vercel find-skills](https://github.com/vercel-labs/skills/blob/main/skills/find-skills/SKILL.md)
