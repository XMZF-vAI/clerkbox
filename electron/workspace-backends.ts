/**
 * 工作区后端执行面（第一阶段）：文件、shell、终端、Git 全部绑定同一个目标。
 *
 * 纪律：
 * - 一律 spawn + argv 数组，绝不在本机拼 shell 字符串；
 *   唯一的例外是 SSH——ssh 客户端会把远端 argv 重新拼成一行交给远端 shell，
 *   所以这里用 POSIX 单引号转义把 argv **序列化**成一行（引号由我们补，不做插值）。
 * - 远端失败一律经 remoteFailure 归一成显式状态，绝不回落到本机执行。
 * - 目标不支持的能力直接抛 workspace-target-capability-unsupported。
 */
import { spawn, type ChildProcess } from 'child_process'
import { createHash } from 'crypto'
import * as fs from 'fs/promises'
import type { WorkspaceCapability, WorkspaceLinkState, WorkspaceTarget } from '../src/types/workspace-target'
import {
  WorkspaceTargetError,
  assertExecutable,
  decodeTargetText,
  prepareTextForTarget,
  remoteFailure,
  targetCapabilities,
  verifyHostKey,
  type HostKeyVerdict,
} from '../src/agent-core/workspace-target'
import type { WorkspaceBackend, WorkspaceRunResult } from '../src/agent-core/workspace-backend'
import { resolveCommandShell } from './workspace-shell'
import { workspaceTargets } from './workspace-targets'

/** 一条已经解析好的进程拉起描述：全是 argv，没有任何 shell 拼接。 */
export interface WorkspaceCommandSpawn {
  file: string
  args: string[]
  cwd?: string
}

/** POSIX 单引号转义：把 ' 变成 '\''，用于把 argv 安全地序列化给 ssh 的远端 shell。 */
export function quoteRemoteArgv(argv: string[]): string {
  return argv.map((arg) => `'${String(arg).replace(/'/g, `'\\''`)}'`).join(' ')
}

// 远端脚本全是常量：数据只走 argv（$1 / $2），绝不插值进脚本正文。
const REMOTE_CD_SCRIPT = 'cd -- "$1" || exit 1; shift; exec /bin/sh -c "$1"'
const REMOTE_READ_SCRIPT = 'cat -- "$1"'
const REMOTE_WRITE_SCRIPT = 'cat > "$1"'
const REMOTE_EXISTS_SCRIPT = 'test -e "$1"'
const REMOTE_LIST_SCRIPT = 'cd -- "$1" || exit 1; ls -1A'
const REMOTE_SHELL_SCRIPT = 'cd -- "$1" || exit 1; exec "${SHELL:-/bin/bash}" -l'

// ── 目标前缀 ──

function sshDestination(target: Extract<WorkspaceTarget, { kind: 'ssh' }>): string {
  return target.user ? `${target.user}@${target.host}` : target.host
}

/** BatchMode=yes：绝不弹口令提示（凭据由系统管理）；StrictHostKeyChecking=yes：主机密钥必须已在 known_hosts。 */
function sshOptions(target: Extract<WorkspaceTarget, { kind: 'ssh' }>): string[] {
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=15',
    '-o', 'ClearAllForwardings=yes',
  ]
  if (target.port) args.push('-p', String(target.port))
  return args
}

/** 把「远端 argv」变成一次真实 spawn 的 file/args。 */
function remoteSpawn(target: WorkspaceTarget, remoteArgv: string[]): WorkspaceCommandSpawn {
  if (target.kind === 'wsl') return { file: 'wsl.exe', args: ['-d', target.distro, '--', ...remoteArgv] }
  if (target.kind === 'ssh') {
    return { file: 'ssh', args: [...sshOptions(target), sshDestination(target), '--', quoteRemoteArgv(remoteArgv)] }
  }
  throw new WorkspaceTargetError('workspace-target-invalid', `no remote transport for '${target.kind}'`)
}

// ── 进程执行 ──

interface RunOptions {
  cwd?: string
  input?: string
  timeoutMs?: number
  maxBuffer?: number
  env?: NodeJS.ProcessEnv
}

interface RawRunResult {
  exitCode: number
  stdout: Buffer
  stderr: string
}

function runProcess(file: string, args: string[], options: RunOptions = {}): Promise<RawRunResult> {
  const timeoutMs = options.timeoutMs ?? 120_000
  const maxBuffer = options.maxBuffer ?? 10 * 1024 * 1024
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(file, args, {
        cwd: options.cwd,
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', ...options.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ exitCode: -1, stdout: Buffer.alloc(0), stderr: String(error) })
      return
    }
    const out: Buffer[] = []
    const err: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let settled = false
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* 已退出 */ }
    }, timeoutMs)
    const finish = (code: number, failure?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        exitCode: code,
        stdout: Buffer.concat(out, outBytes),
        stderr: failure ?? Buffer.concat(err, errBytes).toString('utf8'),
      })
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      if (outBytes + chunk.length <= maxBuffer) { out.push(chunk); outBytes += chunk.length }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes + chunk.length <= maxBuffer) { err.push(chunk); errBytes += chunk.length }
    })
    child.once('error', (error) => finish(-1, String(error)))
    child.once('close', (code) => finish(code ?? -1))
    if (options.input !== undefined) child.stdin?.end(Buffer.from(options.input, 'utf8'))
    else child.stdin?.end()
  })
}

// ── 本机后端 ──

function localBackend(target: WorkspaceTarget): WorkspaceBackend {
  const hostPlatform = process.platform
  return {
    target,
    capabilities: targetCapabilities(target),
    files: {
      readText: (path) => fs.readFile(path, 'utf-8'),
      writeText: async (path, content) => {
        let existing: string | null = null
        try { existing = await fs.readFile(path, 'utf-8') } catch { /* 新文件：按目标默认换行 */ }
        await fs.writeFile(path, prepareTextForTarget(content, target, hostPlatform, existing), 'utf-8')
      },
      exists: async (path) => {
        try { await fs.access(path); return true } catch { return false }
      },
      list: async (dir) => (await fs.readdir(dir)).sort(),
    },
    shell: {
      spawnCommand: (command, cwd, shellType) => {
        const shell = resolveCommandShell(command, shellType ?? (process.platform === 'win32' ? 'cmd' : 'sh'))
        return shell ? { file: shell.shellPath, args: shell.shellArgs, cwd } : null
      },
      run: async (command, opts) => {
        const shell = resolveCommandShell(command, process.platform === 'win32' ? 'cmd' : 'sh')
        if (!shell) return { exitCode: -1, stdout: '', stderr: 'Unsupported shell type' }
        const result = await runProcess(shell.shellPath, shell.shellArgs, { cwd: opts.cwd, timeoutMs: opts.timeoutMs })
        return { exitCode: result.exitCode, stdout: result.stdout.toString('utf8'), stderr: result.stderr }
      },
    },
    terminal: { spawn: () => { throw new WorkspaceTargetError('workspace-target-capability-unsupported', 'use resolveTerminalSpawn') } },
    git: {
      run: async (args, opts) => {
        const result = await runProcess('git', ['-c', 'core.quotepath=false', ...args], {
          cwd: opts.cwd,
          timeoutMs: opts.timeoutMs,
          maxBuffer: opts.maxBuffer,
          env: { GIT_OPTIONAL_LOCKS: '0' },
        })
        return { code: result.exitCode, stdout: result.stdout.toString('utf8'), stderr: result.stderr }
      },
    },
  }
}

// ── 远端后端（WSL / SSH） ──

function remoteBackend(target: WorkspaceTarget): WorkspaceBackend {
  const hostPlatform = process.platform

  const exec = async (remoteArgv: string[], options: RunOptions = {}): Promise<RawRunResult> => {
    const spec = remoteSpawn(target, remoteArgv)
    const result = await runProcess(spec.file, spec.args, options)
    if (result.exitCode !== 0) {
      throw remoteFailure(new Error(result.stderr || `remote command failed (${result.exitCode})`))
    }
    return result
  }

  const probe = async (remoteArgv: string[], options: RunOptions = {}): Promise<RawRunResult> => {
    const spec = remoteSpawn(target, remoteArgv)
    return runProcess(spec.file, spec.args, options)
  }

  const readRemoteText = async (path: string): Promise<string> => {
    const result = await exec(['/bin/sh', '-c', REMOTE_READ_SCRIPT, 'sh', path])
    return decodeTargetText(result.stdout, target)
  }

  return {
    target,
    capabilities: targetCapabilities(target),
    files: {
      readText: readRemoteText,
      writeText: async (path, content) => {
        let existing: string | null = null
        try { existing = await readRemoteText(path) } catch { /* 新文件：按目标默认换行 */ }
        await exec(['/bin/sh', '-c', REMOTE_WRITE_SCRIPT, 'sh', path], {
          input: prepareTextForTarget(content, target, hostPlatform, existing),
        })
      },
      exists: async (path) => {
        const result = await probe(['/bin/sh', '-c', REMOTE_EXISTS_SCRIPT, 'sh', path], { timeoutMs: 30_000 })
        if (result.exitCode === 0) return true
        if (result.exitCode === 1) return false
        throw remoteFailure(new Error(result.stderr || 'existence probe failed'))
      },
      list: async (dir) => {
        const result = await exec(['/bin/sh', '-c', REMOTE_LIST_SCRIPT, 'sh', dir])
        return decodeTargetText(result.stdout, target).split('\n').filter(Boolean).sort()
      },
    },
    shell: {
      spawnCommand: (command, cwd) => {
        const spec = remoteSpawn(target, ['/bin/sh', '-c', REMOTE_CD_SCRIPT, 'sh', cwd, command])
        return { file: spec.file, args: spec.args }
      },
      run: async (command, opts) => {
        const result = await probe(['/bin/sh', '-c', REMOTE_CD_SCRIPT, 'sh', opts.cwd, command], { timeoutMs: opts.timeoutMs })
        if (result.exitCode !== 0 && /REMOTE HOST IDENTIFICATION|Host key verification|Permission denied|Connection (closed|reset|refused)|Broken pipe/i.test(result.stderr)) {
          throw remoteFailure(new Error(result.stderr))
        }
        return {
          exitCode: result.exitCode,
          stdout: decodeTargetText(result.stdout, target),
          stderr: result.stderr,
        }
      },
    },
    terminal: { spawn: () => { throw new WorkspaceTargetError('workspace-target-capability-unsupported', 'use resolveTerminalSpawn') } },
    git: {
      run: async (args, opts) => {
        const result = await probe(['git', '-C', opts.cwd, '-c', 'core.quotepath=false', ...args], {
          timeoutMs: opts.timeoutMs,
          maxBuffer: opts.maxBuffer,
        })
        if (result.exitCode !== 0 && /REMOTE HOST IDENTIFICATION|Host key verification|Permission denied|Connection (closed|reset|refused)|Broken pipe/i.test(result.stderr)) {
          throw remoteFailure(new Error(result.stderr))
        }
        return { code: result.exitCode, stdout: decodeTargetText(result.stdout, target), stderr: result.stderr }
      },
    },
  }
}

export function createWorkspaceBackend(target: WorkspaceTarget): WorkspaceBackend {
  return target.kind === 'local' ? localBackend(target) : remoteBackend(target)
}

/**
 * 取一个可执行的后端。授权、链接状态、能力三道判定都在这里，
 * 任何一道不过就抛显式错误——**没有分支会退回本机**。
 */
export function requireWorkspaceBackend(targetId: string | undefined, capability: WorkspaceCapability): WorkspaceBackend {
  const target = workspaceTargets.require(targetId)
  const state: WorkspaceLinkState = workspaceTargets.linkState(target.id)
  assertExecutable(target, state, capability)
  return createWorkspaceBackend(target)
}

/** 终端拉起描述（node-pty 由调用方 spawn，本模块不引原生依赖）。 */
export function resolveTerminalSpawn(target: WorkspaceTarget, cwd: string): WorkspaceCommandSpawn {
  if (target.kind === 'local') {
    if (process.platform === 'win32') return { file: 'powershell.exe', args: [], cwd }
    if (process.platform === 'darwin') return { file: process.env.SHELL || '/bin/zsh', args: ['-l'], cwd }
    return { file: process.env.SHELL || '/bin/bash', args: [], cwd }
  }
  if (target.kind === 'wsl') {
    return { file: 'wsl.exe', args: ['-d', target.distro, '--', '/bin/sh', '-c', REMOTE_SHELL_SCRIPT, 'sh', cwd] }
  }
  return {
    file: 'ssh',
    args: ['-tt', ...sshOptions(target), sshDestination(target), '--', quoteRemoteArgv(['/bin/sh', '-c', REMOTE_SHELL_SCRIPT, 'sh', cwd])],
  }
}

/**
 * 读取主机当前呈现的公钥指纹（ssh-keyscan）。这只用于**让用户显式授权并钉住**，
 * 不构成信任：钉住之后的每次连接仍由 OpenSSH 的 StrictHostKeyChecking 复核。
 */
export async function readHostKeyFingerprint(target: WorkspaceTarget): Promise<string> {
  if (target.kind !== 'ssh') return ''
  const args = ['-T', '10']
  if (target.port) args.push('-p', String(target.port))
  args.push(target.host)
  const result = await runProcess('ssh-keyscan', args, { timeoutMs: 20_000 })
  if (result.exitCode !== 0 || !result.stdout.length) {
    throw remoteFailure(new Error(result.stderr || 'ssh-keyscan returned no host key'))
  }
  const line = result.stdout.toString('utf8').split('\n').find((row) => row.trim() && !row.startsWith('#'))
  const key = line?.trim().split(/\s+/)[2]
  if (!key) throw new WorkspaceTargetError('workspace-target-host-identity-changed', 'no usable host key in ssh-keyscan output')
  const digest = createHash('sha256').update(Buffer.from(key, 'base64')).digest('base64').replace(/=+$/, '')
  return `SHA256:${digest}`
}

/** 连接前的主机身份判定：与钉住的指纹比对，不一致即拒绝且不重试。 */
export async function verifyTargetHostKey(target: WorkspaceTarget): Promise<HostKeyVerdict> {
  if (target.kind !== 'ssh') return { ok: true, fingerprint: '' }
  return verifyHostKey(target, await readHostKeyFingerprint(target))
}
