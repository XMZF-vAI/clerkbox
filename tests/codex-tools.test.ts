import { describe, expect, it } from 'vitest'
import type { ToolDefinition } from '../src/types/agent'
import { adaptCodexToolCall, getCodexCompatibleToolDefinitions } from '../src/lib/harness-prompts/codex-tools'

const definitions: ToolDefinition[] = [
  { name: 'execute_command', description: 'local command', parameters: {} },
  { name: 'todowrite', description: 'local plan', parameters: {} },
  { name: 'read_file', description: 'local file read', parameters: {} },
  { name: 'advisor', description: 'local advisor', parameters: {} },
  { name: 'app_status', description: 'local app status', parameters: {} },
  { name: 'mcp__docs__search', description: 'configured MCP', parameters: {} },
]

describe('Codex tool aliases', () => {
  it('advertises only supported core aliases and configured MCP tools', () => {
    expect(getCodexCompatibleToolDefinitions(definitions).map((definition) => definition.name)).toEqual([
      'exec_command',
      'update_plan',
      'mcp__docs__search',
    ])
  })

  it('omits an alias when its ClerkBox implementation is unavailable', () => {
    expect(getCodexCompatibleToolDefinitions(definitions.filter((definition) => definition.name !== 'todowrite'))
      .map((definition) => definition.name)).toEqual(['exec_command', 'mcp__docs__search'])
  })

  it('advertises only the supported fields from the official command and plan tools', () => {
    const [command, plan] = getCodexCompatibleToolDefinitions(definitions)
    expect(Object.keys((command.parameters as { properties: object }).properties)).toEqual([
      'cmd', 'workdir', 'shell', 'tty', 'sandbox_permissions',
    ])
    expect(Object.keys((plan.parameters as { properties: object }).properties)).toEqual(['explanation', 'plan'])
  })

  it('maps supported exec_command fields to the local command handler', () => {
    expect(adaptCodexToolCall('exec_command', {
      cmd: 'git status',
      workdir: 'D:\\repo',
      shell: 'powershell',
      tty: false,
      sandbox_permissions: 'use_default',
    }, 'win32')).toEqual({
      name: 'execute_command',
      args: { command: 'git status', cwd: 'D:\\repo', shell: 'powershell' },
    })
  })

  it('rejects unsupported exec_command capabilities without mapping them', () => {
    expect(adaptCodexToolCall('exec_command', { cmd: 'echo hi', tty: true })).toEqual({
      error: 'Error: Codex compatibility does not support exec_command option "tty" unless set to false.',
    })
    expect(adaptCodexToolCall('exec_command', { cmd: 'echo hi', shell: 'fish' })).toEqual({
      error: 'Error: Codex compatibility does not support shell "fish".',
    })
    expect(adaptCodexToolCall('exec_command', { cmd: 'echo hi', shell: 'powershell' }, 'linux')).toEqual({
      error: 'Error: Codex compatibility does not support shell "powershell" on linux.',
    })
    expect(adaptCodexToolCall('exec_command', { cmd: 'echo hi', sandbox_permissions: 'require_escalated' })).toEqual({
      error: 'Error: Codex compatibility does not support exec_command permission overrides.',
    })
    expect(adaptCodexToolCall('exec_command', { cmd: 'echo hi', yield_time_ms: 1000 })).toEqual({
      error: 'Error: Codex compatibility does not support exec_command option "yield_time_ms".',
    })
    expect(adaptCodexToolCall('exec_command', { cmd: 'echo hi', timeout_ms: 700_000 })).toEqual({
      error: 'Error: Codex compatibility does not support exec_command option "timeout_ms".',
    })
  })

  it('maps the official plan shape and enforces its status invariant', () => {
    expect(adaptCodexToolCall('update_plan', {
      explanation: 'The project has been inspected.',
      plan: [
        { step: 'Inspect the implementation', status: 'completed' },
        { step: 'Run relevant tests', status: 'in_progress' },
      ],
    })).toEqual({
      name: 'todowrite',
      args: {
        items: [
          { text: 'Inspect the implementation', status: 'completed' },
          { text: 'Run relevant tests', status: 'in_progress' },
        ],
      },
    })
    expect(adaptCodexToolCall('update_plan', {
      plan: [
        { step: 'First', status: 'in_progress' },
        { step: 'Second', status: 'in_progress' },
      ],
    })).toEqual({ error: 'Error: update_plan allows at most one in_progress step.' })
    expect(adaptCodexToolCall('update_plan', { plan: [], explanation: false })).toEqual({
      error: 'Error: update_plan explanation must be a string.',
    })
  })

  it('does not map unsupported Codex tool names to ClerkBox-specific functionality', () => {
    expect(adaptCodexToolCall('apply_patch', { patch: '*** Begin Patch\n*** End Patch' })).toBeUndefined()
    expect(adaptCodexToolCall('write_stdin', { session_id: 1, chars: '' })).toBeUndefined()
    expect(adaptCodexToolCall('view_image', { path: 'image.png' })).toBeUndefined()
    expect(adaptCodexToolCall('advisor', {})).toBeUndefined()
    expect(adaptCodexToolCall('mcp__docs__search', { query: 'file' })).toBeUndefined()
  })
})
