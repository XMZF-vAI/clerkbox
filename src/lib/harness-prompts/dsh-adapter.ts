import type { ToolDefinition } from '../../types/agent'

type DshPlatform = string
type ToolArguments = Record<string, unknown>

export interface DshToolCallResolution {
  name: string
  args: ToolArguments
}

export interface DshToolCallError {
  error: string
}

type DshToolCallResult = DshToolCallResolution | DshToolCallError | undefined

const text = (description: string) => ({ type: 'string', description })
const number = (description: string) => ({ type: 'number', description })
const MAX_COMMAND_TIMEOUT_MS = 600_000
const MAX_READ_LINES = 2_000
const MAX_TODO_ITEMS = 50
const MAX_QUESTIONS = 3
const MAX_QUESTION_OPTIONS = 3

const toolDefinitions: Record<string, ToolDefinition> = {
  bash: {
    name: 'bash',
    description: 'Execute a bash command (`bash -c`) and return its stdout/stderr. Each call runs in a fresh shell: pass `workdir` instead of using `cd`. Non-zero exits are reported as `[exit code: N]` markers; investigate failures before moving on. Provide `description` before `command` in the arguments.',
    parameters: {
      type: 'object',
      properties: {
        description: text('Clear, concise description of what this command does in active voice, 5-10 words.'),
        command: text('The bash command to execute.'),
        timeoutMs: number('Timeout in milliseconds.'),
        workdir: text('Working directory for this command. Defaults to the session workspace; a relative path is resolved against it.'),
      },
      required: ['description', 'command'],
    },
  },
  pwsh: {
    name: 'pwsh',
    description: 'Execute a PowerShell command and return its output. Each call runs in a fresh shell. Non-zero exits are reported as `[exit code: N]` markers; investigate failures before moving on. Provide `description` before `command` in the arguments.',
    parameters: {
      type: 'object',
      properties: {
        description: text('Clear, concise description of what this command does in active voice, 5-10 words.'),
        command: text('The PowerShell command to execute.'),
        timeoutMs: number('Timeout in milliseconds.'),
        workdir: text('Working directory for this command. Defaults to the session workspace; a relative path is resolved against it.'),
      },
      required: ['description', 'command'],
    },
  },
  read: {
    name: 'read',
    description: 'Read a UTF-8 text file and return line-numbered content.',
    parameters: {
      type: 'object',
      properties: {
        file_path: text('Path to read, resolved by the filesystem backend.'),
        offset: number('1-based first line to return. Defaults to 1.'),
        limit: number('Maximum number of lines to return. Defaults to 2000.'),
      },
      required: ['file_path'],
    },
  },
  write: {
    name: 'write',
    description: 'Create or fully replace a UTF-8 text file.',
    parameters: {
      type: 'object',
      properties: {
        file_path: text('Path to write, resolved by the filesystem backend.'),
        content: text('Full UTF-8 text content to write.'),
      },
      required: ['file_path', 'content'],
    },
  },
  edit: {
    name: 'edit',
    description: 'Edit an existing UTF-8 text file by replacing literal text.',
    parameters: {
      type: 'object',
      properties: {
        file_path: text('Path to edit, resolved by the filesystem backend.'),
        old_string: text('Literal text to replace.'),
        new_string: text('Literal replacement text. Use an empty string to delete the match.'),
        replace_all: { type: 'boolean', description: 'Replace all matches. Defaults to false; when false, old_string must appear exactly once.' },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
  },
  glob: {
    name: 'glob',
    description: 'Find files whose paths match a glob pattern. Results are files only, not directories.',
    parameters: {
      type: 'object',
      properties: {
        pattern: text('Glob pattern to match file paths against.'),
        path: text('Directory to search. Defaults to the session workspace; a relative path is resolved against it.'),
      },
      required: ['pattern'],
    },
  },
  grep: {
    name: 'grep',
    description: 'Search file contents with a ripgrep regular expression. Returns matching lines with line numbers, grouped by file.',
    parameters: {
      type: 'object',
      properties: {
        pattern: text('Regular expression to search for (ripgrep syntax).'),
        path: text('File or directory to search. Defaults to the session workspace; a relative path is resolved against it.'),
        include: text('One glob filter for which files to search.'),
      },
      required: ['pattern'],
    },
  },
  web_search: {
    name: 'web_search',
    description: 'Search the web for current information. Provide one query in the required queries array.',
    parameters: {
      type: 'object',
      properties: {
        queries: { type: 'array', description: 'A single search query.', items: { type: 'string' }, minItems: 1, maxItems: 1 },
      },
      required: ['queries'],
    },
  },
  web_fetch: {
    name: 'web_fetch',
    description: 'Fetch the content of a specific HTTP(S) URL and return it decoded to text.',
    parameters: {
      type: 'object',
      properties: { url: text('The HTTP(S) URL to fetch.') },
      required: ['url'],
    },
  },
  ask_user_question: {
    name: 'ask_user_question',
    description: 'Ask the user a concise question when you need confirmation, a choice, or missing information before proceeding.',
    parameters: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          description: 'One to three single-choice questions to ask the user before continuing.',
          minItems: 1,
          maxItems: MAX_QUESTIONS,
          items: {
            type: 'object',
            properties: {
              id: text('Stable id for this question; echoed in the answer.'),
              question: text('The specific question to ask the user.'),
              header: text('Optional short heading for the question.'),
              options: {
                type: 'array',
                minItems: 1,
                maxItems: MAX_QUESTION_OPTIONS,
                items: {
                  type: 'object',
                  properties: {
                    label: text('Short user-facing option label.'),
                    description: text('One sentence explaining the tradeoff or impact.'),
                  },
                  required: ['label'],
                },
              },
            },
            required: ['id', 'question', 'options'],
          },
        },
      },
      required: ['questions'],
    },
  },
  todo_write: {
    name: 'todo_write',
    description: 'Record and update a structured task list. Send the complete current list on each call. Each task needs distinct, non-empty content.',
    parameters: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          maxItems: MAX_TODO_ITEMS,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              content: text('What the task is, written as a short imperative line.'),
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
            },
            required: ['content', 'status'],
          },
        },
      },
      required: ['todos'],
    },
  },
}

const toolTargets: Record<string, string> = {
  bash: 'execute_command',
  pwsh: 'execute_command',
  read: 'read_file',
  write: 'write_file',
  edit: 'search_replace',
  glob: 'search_files',
  grep: 'search_content',
  web_search: 'web_search',
  web_fetch: 'web_fetch',
  ask_user_question: 'question',
  todo_write: 'todowrite',
}

function officialShellName(platform: DshPlatform): 'bash' | 'pwsh' {
  return platform === 'win32' ? 'pwsh' : 'bash'
}

export function getDshToolTarget(name: string): string | undefined {
  return toolTargets[name]
}

export function getDshCompatibleToolDefinitions(
  defs: ToolDefinition[],
  platform: DshPlatform,
): ToolDefinition[] {
  const availableTargets = new Set(defs.map((definition) => definition.name))
  const shellName = officialShellName(platform)
  const officialNames = Object.keys(toolDefinitions).filter((name) =>
    (name !== 'bash' && name !== 'pwsh') || name === shellName
  )
  const compatible = officialNames.flatMap((name) => {
    const target = getDshToolTarget(name)
    if (!target || !availableTargets.has(target)) return []
    const definition = toolDefinitions[name]
    if (name === shellName && supportsBackgroundCommands(defs, target)) {
      return [{
        ...definition,
        parameters: {
          ...definition.parameters,
          properties: {
            ...((definition.parameters as { properties: Record<string, unknown> }).properties),
            run_in_background: { type: 'boolean', description: 'Run the command in the background and return a task id.' },
          },
        },
      }]
    }
    return [definition]
  })
  const mcpDefinitions = defs.filter((definition) => definition.name.startsWith('mcp__'))
  return [...compatible, ...mcpDefinitions]
}

function supportsBackgroundCommands(defs: ToolDefinition[], target: string): boolean {
  const definition = defs.find((item) => item.name === target)
  const properties = (definition?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties
  return Boolean(properties && 'run_in_background' in properties)
}

function unsupportedArguments(args: ToolArguments, supported: string[], toolName: string): string | undefined {
  const unsupported = Object.keys(args).find((key) => !supported.includes(key))
  return unsupported
    ? `The ${toolName} tool argument "${unsupported}" is not supported by ClerkBox compatibility mode.`
    : undefined
}

function isObject(value: unknown): value is ToolArguments {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function failed(error: string): DshToolCallError {
  return { error }
}

export function resolveDshToolCall(
  name: string,
  rawArgs: unknown,
  platform: DshPlatform,
): DshToolCallResult {
  if (!getDshToolTarget(name)) return undefined
  if ((name === 'bash' && platform === 'win32') || (name === 'pwsh' && platform !== 'win32')) {
    return failed(`The ${name} tool is not available on this platform.`)
  }
  if (!isObject(rawArgs)) return failed(`The ${name} tool requires an object of arguments.`)

  switch (name) {
    case 'bash':
    case 'pwsh': {
      const allowed = ['description', 'command', 'timeoutMs', 'workdir', 'run_in_background']
      const extra = unsupportedArguments(rawArgs, allowed, name)
      if (extra) return failed(extra)
      if (typeof rawArgs.command !== 'string' || typeof rawArgs.description !== 'string') {
        return failed(`The ${name} tool requires string command and description arguments.`)
      }
      if (rawArgs.timeoutMs !== undefined &&
          (!Number.isSafeInteger(rawArgs.timeoutMs) || Number(rawArgs.timeoutMs) < 1 || Number(rawArgs.timeoutMs) > MAX_COMMAND_TIMEOUT_MS)) {
        return failed(`The ${name} tool timeoutMs must be a safe integer from 1 to ${MAX_COMMAND_TIMEOUT_MS}.`)
      }
      if (rawArgs.workdir !== undefined && typeof rawArgs.workdir !== 'string') {
        return failed(`The ${name} tool workdir argument must be a string.`)
      }
      if (rawArgs.run_in_background !== undefined && typeof rawArgs.run_in_background !== 'boolean') {
        return failed(`The ${name} tool run_in_background argument must be a boolean.`)
      }
      return {
        name: 'execute_command',
        args: {
          command: rawArgs.command,
          ...(rawArgs.timeoutMs === undefined ? {} : { timeout: rawArgs.timeoutMs }),
          ...(rawArgs.workdir === undefined ? {} : { cwd: rawArgs.workdir }),
          ...(rawArgs.run_in_background === undefined ? {} : { run_in_background: rawArgs.run_in_background }),
          shell: platform === 'win32' ? 'powershell' : 'bash',
        },
      }
    }
    case 'read': {
      const extra = unsupportedArguments(rawArgs, ['file_path', 'offset', 'limit'], name)
      if (extra) return failed(extra)
      if (typeof rawArgs.file_path !== 'string') return failed('The read tool requires a string file_path.')
      if (rawArgs.offset !== undefined && (!Number.isSafeInteger(rawArgs.offset) || Number(rawArgs.offset) < 1)) {
        return failed('The read tool offset must be a positive safe integer.')
      }
      if (rawArgs.limit !== undefined && (!Number.isSafeInteger(rawArgs.limit) || Number(rawArgs.limit) < 1 || Number(rawArgs.limit) > MAX_READ_LINES)) {
        return failed(`The read tool limit must be a safe integer from 1 to ${MAX_READ_LINES}.`)
      }
      return {
        name: 'read_file',
        args: {
          path: rawArgs.file_path,
          ...(rawArgs.offset === undefined ? {} : { offset: rawArgs.offset }),
          ...(rawArgs.limit === undefined ? {} : { limit: rawArgs.limit }),
        },
      }
    }
    case 'write': {
      const extra = unsupportedArguments(rawArgs, ['file_path', 'content'], name)
      if (extra) return failed(extra)
      if (typeof rawArgs.file_path !== 'string' || typeof rawArgs.content !== 'string') {
        return failed('The write tool requires string file_path and content arguments.')
      }
      return { name: 'write_file', args: { path: rawArgs.file_path, content: rawArgs.content } }
    }
    case 'edit': {
      const extra = unsupportedArguments(rawArgs, ['file_path', 'old_string', 'new_string', 'replace_all'], name)
      if (extra) return failed(extra)
      if (typeof rawArgs.file_path !== 'string' || typeof rawArgs.old_string !== 'string' || typeof rawArgs.new_string !== 'string') {
        return failed('The edit tool requires string file_path, old_string, and new_string arguments.')
      }
      if (rawArgs.replace_all !== undefined && typeof rawArgs.replace_all !== 'boolean') {
        return failed('The edit tool replace_all argument must be a boolean.')
      }
      return {
        name: 'search_replace',
        args: {
          path: rawArgs.file_path,
          old_str: rawArgs.old_string,
          new_str: rawArgs.new_string,
          ...(rawArgs.replace_all === undefined ? {} : { replace_all: rawArgs.replace_all }),
        },
      }
    }
    case 'glob': {
      const extra = unsupportedArguments(rawArgs, ['pattern', 'path'], name)
      if (extra) return failed(extra)
      if (typeof rawArgs.pattern !== 'string') return failed('The glob tool requires a string pattern.')
      if (rawArgs.path !== undefined && typeof rawArgs.path !== 'string') return failed('The glob tool path argument must be a string.')
      return { name: 'search_files', args: { pattern: rawArgs.pattern, ...(rawArgs.path === undefined ? {} : { path: rawArgs.path }) } }
    }
    case 'grep': {
      const extra = unsupportedArguments(rawArgs, ['pattern', 'path', 'include'], name)
      if (extra) return failed(extra)
      if (typeof rawArgs.pattern !== 'string') return failed('The grep tool requires a string pattern.')
      if (rawArgs.path !== undefined && typeof rawArgs.path !== 'string') return failed('The grep tool path argument must be a string.')
      if (rawArgs.include !== undefined && typeof rawArgs.include !== 'string') return failed('The grep tool include argument must be a string.')
      return {
        name: 'search_content',
        args: {
          pattern: rawArgs.pattern,
          ...(rawArgs.path === undefined ? {} : { path: rawArgs.path }),
          ...(rawArgs.include === undefined ? {} : { filePattern: rawArgs.include }),
        },
      }
    }
    case 'web_search': {
      const extra = unsupportedArguments(rawArgs, ['queries'], name)
      if (extra) return failed(extra)
      const queries = rawArgs.queries
      if (!Array.isArray(queries) || queries.length !== 1 || typeof queries[0] !== 'string') {
        return failed('The web_search tool currently supports exactly one string in queries.')
      }
      return { name: 'web_search', args: { query: queries[0] } }
    }
    case 'web_fetch': {
      const extra = unsupportedArguments(rawArgs, ['url'], name)
      if (extra) return failed(extra)
      if (typeof rawArgs.url !== 'string') return failed('The web_fetch tool requires a string url.')
      return { name: 'web_fetch', args: { url: rawArgs.url } }
    }
    case 'ask_user_question': {
      const extra = unsupportedArguments(rawArgs, ['questions'], name)
      if (extra) return failed(extra)
      const questions = Array.isArray(rawArgs.questions) ? rawArgs.questions : []
      if (questions.length === 0) return failed('The ask_user_question tool requires at least one question.')
      if (questions.length > MAX_QUESTIONS) return failed(`The ask_user_question tool supports at most ${MAX_QUESTIONS} questions in ClerkBox compatibility mode.`)
      const clerkboxQuestions: ToolArguments[] = []
      for (const [index, question] of questions.entries()) {
        if (!isObject(question)) return failed(`Question ${index + 1} must be an object.`)
        const unsupported = unsupportedArguments(question, ['id', 'question', 'header', 'options'], name)
        if (unsupported) return failed(unsupported)
        if (typeof question.id !== 'string' || typeof question.question !== 'string') {
          return failed(`Question ${index + 1} requires string id and question values.`)
        }
        if (question.header !== undefined && typeof question.header !== 'string') {
          return failed(`Question ${index + 1} header must be a string.`)
        }
        if (!Array.isArray(question.options) || question.options.length === 0) {
          return failed(`Question ${index + 1} requires options. Questions without options are not supported in ClerkBox compatibility mode.`)
        }
        if (question.options.length > MAX_QUESTION_OPTIONS) return failed(`Question ${index + 1} supports at most ${MAX_QUESTION_OPTIONS} options in ClerkBox compatibility mode.`)
        for (const option of question.options) {
          if (!isObject(option)) return failed(`Question ${index + 1} options must be objects.`)
          const optionExtra = unsupportedArguments(option, ['label', 'description'], name)
          if (optionExtra) return failed(optionExtra)
          if (typeof option.label !== 'string' || option.description !== undefined && typeof option.description !== 'string') {
            return failed(`Question ${index + 1} options require a string label and an optional string description.`)
          }
        }
        clerkboxQuestions.push({ ...question, header: question.header ?? 'Question' })
      }
      return { name: 'question', args: { questions: clerkboxQuestions } }
    }
    case 'todo_write': {
      const extra = unsupportedArguments(rawArgs, ['todos'], name)
      if (extra) return failed(extra)
      if (!Array.isArray(rawArgs.todos)) return failed('The todo_write tool requires a todos array.')
      const todos = rawArgs.todos
      if (todos.length > MAX_TODO_ITEMS) return failed(`The todo_write tool supports at most ${MAX_TODO_ITEMS} items in ClerkBox.`)
      const unsupportedTodo = todos.find((todo) => isObject(todo) && Object.keys(todo).some((key) => !['content', 'status'].includes(key)))
      if (unsupportedTodo && isObject(unsupportedTodo)) {
        return failed(`The todo_write tool argument "${Object.keys(unsupportedTodo).find((key) => !['content', 'status'].includes(key))}" is not supported by ClerkBox compatibility mode.`)
      }
      const seen = new Set<string>()
      const items: ToolArguments[] = []
      for (const [index, todo] of todos.entries()) {
        if (!isObject(todo) || typeof todo.content !== 'string' || !todo.content.trim() ||
            (todo.status !== 'pending' && todo.status !== 'in_progress' && todo.status !== 'completed')) {
          return failed(`Todo item ${index + 1} requires string content and a supported status.`)
        }
        const content = todo.content.trim()
        if (seen.has(content)) return failed(`Todo item ${index + 1} duplicates ${JSON.stringify(content)}.`)
        seen.add(content)
        items.push({ text: content, status: todo.status })
      }
      return { name: 'todowrite', args: { items } }
    }
    default:
      return undefined
  }
}
