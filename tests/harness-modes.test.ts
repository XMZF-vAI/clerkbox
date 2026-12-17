/**
 * harness 兼容模式注册表的三条不变量。
 *
 * 模式是一份「菜单表 + 内容表」的双人舞：注册漏一项就是静默缺陷
 * ——会话能选到但静态 prompt 取不到（宿主直接崩），或内容齐了但菜单看不见
 * （死代码）。i18n 键是动态字符串，常驻的 i18n-keys 校验只看字面量 t('x.y')，
 * 覆盖不到这里，故单独钉住。
 */
import { describe, expect, it } from 'vitest'
import { HARNESS_MODE_CONTENT, HARNESS_MODE_METAS, normalizeHarnessMode } from '../src/lib/harness-modes'
import { APP_TOOL_NAMES } from '../src/lib/app-tools'
import { toolRegistry } from '../src/lib/tool-registry'
import { CODEX_SYSTEM_PROMPT, codexTransformTools } from '../src/lib/harness-prompts/codex'
import { DSH_SYSTEM_PROMPT, dshTransformTools, getDshCompatibleToolDefinitions, getDshToolTarget, renderDshSystemPrompt, resolveDshToolCall } from '../src/lib/harness-prompts/dsh'
import en from '../src/i18n/locales/en'
import zh from '../src/i18n/locales/zh-CN'

const MODE_IDS = HARNESS_MODE_METAS.map((m) => m.id)

function flatten(value: unknown, prefix = ''): string[] {
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
      flatten(child, prefix ? `${prefix}.${key}` : key)
    )
  }
  return prefix ? [prefix] : []
}

const keySet = (locale: unknown) => new Set(flatten(locale))

describe('模式注册表', () => {
  it('仅保留默认、Codex 与 dsh 模式', () => {
    expect([...MODE_IDS].sort()).toEqual(['codex', 'default', 'dsh'])
  })

  it('菜单 id 唯一，且除 default 外每项都有内容', () => {
    expect(new Set(MODE_IDS).size).toBe(MODE_IDS.length)
    for (const meta of HARNESS_MODE_METAS) {
      if (meta.id === 'default') continue
      expect(HARNESS_MODE_CONTENT[meta.id as Exclude<typeof meta.id, 'default'>]).toBeTruthy()
    }
  })

  it('内容表里的模式都能在菜单里选到（不留选不到的死模式）', () => {
    expect(Object.keys(HARNESS_MODE_CONTENT).sort()).toEqual(
      MODE_IDS.filter((id) => id !== 'default').sort()
    )
  })

  it('compat 分组的每项都带三个 i18n key，且两份语言都有落位', () => {
    const zhKeys = keySet(zh)
    const enKeys = keySet(en)
    const missing: string[] = []
    for (const meta of HARNESS_MODE_METAS) {
      for (const key of [meta.nameKey, meta.descKey, meta.hintKey]) {
        if (!zhKeys.has(key)) missing.push(`${key} (zh)`)
        if (!enKeys.has(key)) missing.push(`${key} (en)`)
      }
    }
    expect(missing).toEqual([])
  })

  it('移除的旧模式和未知存储值回退 default', () => {
    for (const removedMode of ['grok-build', 'dsh-minimal', 'zcode']) {
      expect(normalizeHarnessMode(removedMode)).toBe('default')
    }
    expect(normalizeHarnessMode('code')).toBe('default')
    expect(normalizeHarnessMode('toString')).toBe('default')
    expect(normalizeHarnessMode(undefined)).toBe('default')
    expect(normalizeHarnessMode({})).toBe('default')
  })

  it('Codex 与 dsh 存储值保持可用', () => {
    expect(normalizeHarnessMode('codex')).toBe('codex')
    expect(normalizeHarnessMode('dsh')).toBe('dsh')
  })
})

describe('兼容模式的最新提示词映射', () => {
  it('Codex 使用 GPT-6 model instruction template', () => {
    expect(CODEX_SYSTEM_PROMPT.startsWith('You are Codex, an agent based on GPT-6.')).toBe(true)
    expect(CODEX_SYSTEM_PROMPT).not.toContain('ClerkBox compatibility mode')
  })

  it('dsh prompt comes from the pinned SDK desktop snapshot', () => {
    expect(DSH_SYSTEM_PROMPT).toContain('You are an AI agent powered by DeepSeek Harness.')
    expect(DSH_SYSTEM_PROMPT).toContain('Tokens prefixed with @ are paths the user explicitly referenced.')
    expect(DSH_SYSTEM_PROMPT).toContain('apply_patch')
    expect(DSH_SYSTEM_PROMPT).not.toContain('DeepSeek Harness Web GUI')
    expect(renderDshSystemPrompt('deepseek-v4-flash', 'linux')).toContain('You are a coding agent powered by the deepseek-v4-flash model.')
    expect(renderDshSystemPrompt('custom-model', 'win32')).toContain('You are a coding agent powered by the custom-model model.')
  })

  it('dsh tools use official names for locally supported equivalents', () => {
    const defs = toolRegistry.definitions.filter((d) => !d.name.startsWith('mcp__'))
    const dshNames = dshTransformTools(defs, 'linux').map((definition) => definition.name)
    const names = codexTransformTools(defs).map((d) => d.name)
    for (const name of ['bash', 'read', 'write', 'edit', 'glob', 'grep', 'web_search', 'web_fetch', 'ask_user_question', 'todo_write']) {
      expect(dshNames).toContain(name)
    }
    expect(dshTransformTools(defs, 'win32').map((definition) => definition.name)).toContain('pwsh')
    expect(dshTransformTools(defs, 'win32').map((definition) => definition.name)).not.toContain('bash')
    const readOnly = defs.filter((definition) => definition.name === 'read_file')
    const mcpDefinition = { name: 'mcp__demo__search', description: 'Search demo data.', parameters: {} }
    expect(getDshCompatibleToolDefinitions([...readOnly, mcpDefinition], 'linux').map((definition) => definition.name)).toEqual([
      'read',
      'mcp__demo__search',
    ])
    for (const name of ['apply_patch', 'subagent', 'subagent_send_message', 'subagent_wait', 'workflow', 'advisor', 'search_knowledge', 'read_image', 'save_memory', 'search_memory', ...APP_TOOL_NAMES]) {
      expect(dshNames).not.toContain(name)
    }
    expect(names).toContain('execute_command')
    expect(names).toContain('read_file')
  })

  it('dsh call adapters map equivalent names and reject unsupported parameters', () => {
    expect(getDshToolTarget('edit')).toBe('search_replace')
    expect(getDshToolTarget('apply_patch')).toBeUndefined()
    expect(resolveDshToolCall('subagent', { description: 'Run tests', prompt: 'Run all tests' }, 'linux')).toBeUndefined()
    expect(resolveDshToolCall('read', { file_path: 'src/main.ts', offset: 4 }, 'linux')).toEqual({
      name: 'read_file',
      args: { path: 'src/main.ts', offset: 4 },
    })
    expect(resolveDshToolCall('grep', { pattern: 'TODO', include: '*.ts' }, 'linux')).toEqual({
      name: 'search_content',
      args: { pattern: 'TODO', filePattern: '*.ts' },
    })
    expect(resolveDshToolCall('bash', { command: 'pwd', description: 'Show current directory' }, 'win32')).toEqual({
      error: 'The bash tool is not available on this platform.',
    })
    expect(resolveDshToolCall('web_search', { queries: ['one', 'two'] }, 'linux')).toEqual({
      error: 'The web_search tool currently supports exactly one string in queries.',
    })
    expect(resolveDshToolCall('bash', { command: 'pwd', description: 'Show current directory', timeoutMs: 600001 }, 'linux')).toEqual({
      error: 'The bash tool timeoutMs must be a safe integer from 1 to 600000.',
    })
    expect(resolveDshToolCall('todo_write', { todos: [{ content: 'Check the build', status: 'running' }] }, 'linux')).toEqual({
      error: 'Todo item 1 requires string content and a supported status.',
    })
    expect(resolveDshToolCall('todo_write', { todos: [
      { content: 'Check the build', status: 'pending' },
      { content: 'Check the build ', status: 'in_progress' },
    ] }, 'linux')).toEqual({ error: 'Todo item 2 duplicates "Check the build".' })
    expect(resolveDshToolCall('read', { file_path: 'a.txt', unrelated: true }, 'linux')).toEqual({
      error: 'The read tool argument "unrelated" is not supported by ClerkBox compatibility mode.',
    })
  })

  it('宿主侧仍按所选模式提供对应工具定义', () => {
    expect(toolRegistry.getDefinitionsForMode('codex').map((d) => d.name)).not.toContain('app_status')
    expect(toolRegistry.getDefinitionsForMode('dsh').map((d) => d.name)).not.toContain('app_status')
    expect(toolRegistry.getDefinitionsForMode('default').map((d) => d.name)).toContain('app_status')
  })
})
