import { describe, expect, it, vi } from 'vitest'

// remote-host-dispatcher 顶部 import { app } from 'electron'（仅启动时用），测试里打桩
vi.mock('electron', () => ({ app: { getPath: () => '' } }))

import { assertNoWorkspaceTargetSelection } from '../electron/remote-host-dispatcher'
import { WorkspaceTargetRegistry } from '../electron/workspace-targets'
import {
  LOCAL_TARGET_ID,
  WorkspaceTargetError,
  applyLineEnding,
  assertAuthorized,
  assertCapability,
  assertExecutable,
  assertNoCredentialFields,
  authorizeTarget,
  createLocalTarget,
  createSshTarget,
  createWslTarget,
  decodeTargetText,
  detectLineEnding,
  encodeTargetText,
  isCapabilitySupported,
  isPathInsideTargetRoot,
  isWorkspaceTargetError,
  lineEndingForTarget,
  makeTargetId,
  nextLinkState,
  parseWorkspaceTarget,
  pinHostKey,
  prepareTextForTarget,
  remoteFailure,
  resolveTargetPath,
  revokeTarget,
  serializeWorkspaceTarget,
  targetCapabilities,
  targetStateKey,
  translateWindowsPathToWsl,
  translateWslPathToWindows,
  unsupportedCapabilities,
  verifyHostKey,
} from '../src/agent-core/workspace-target'
import { guardBackendCapability, unsupportedCapabilityError } from '../src/agent-core/workspace-backend'
import type { WorkspaceLinkState } from '../src/types/workspace-target'

const SSH = createSshTarget({
  host: 'build-box.internal',
  user: 'dev',
  port: 2222,
  rootPath: '/srv/app',
  hostKeyFingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  authorized: true,
})

describe('目标模型与序列化', () => {
  it('本机目标恒为 local 且默认已授权', () => {
    const target = createLocalTarget('D:\\work\\proj')
    expect(target.id).toBe(LOCAL_TARGET_ID)
    expect(target.kind).toBe('local')
    expect(target.authorized).toBe(true)
  })

  it('SSH / WSL 目标默认未授权，必须显式授权', () => {
    expect(createSshTarget({ host: 'h', rootPath: '/srv' }).authorized).toBe(false)
    expect(createWslTarget({ distro: 'Ubuntu', rootPath: '/home/dev' }).authorized).toBe(false)
  })

  it('id 由连接身份 + 根路径决定，同路径不同目标 id 必然不同', () => {
    const wsl = createWslTarget({ distro: 'Ubuntu', rootPath: '/srv/app' })
    const ssh = createSshTarget({ host: 'box', rootPath: '/srv/app' })
    expect(wsl.id).not.toBe(ssh.id)
    expect(wsl.id).not.toBe(LOCAL_TARGET_ID)
    expect(wsl.id).toBe(createWslTarget({ distro: 'ubuntu', rootPath: '/srv/app' }).id)
    expect(makeTargetId('wsl', 'Ubuntu', '/srv/app')).toBe(wsl.id)
  })

  it('序列化 → 解析 往返一致，且 id 按连接身份重算', () => {
    const round = parseWorkspaceTarget(serializeWorkspaceTarget(SSH))
    expect(round).toEqual(SSH)
    // 篡改过的 id 不被采信
    const tampered = JSON.parse(serializeWorkspaceTarget(SSH))
    tampered.id = 'local'
    expect(parseWorkspaceTarget(tampered).id).toBe(SSH.id)
  })

  it('凭据字段一律被拒绝（密钥/口令永不进目标定义）', () => {
    for (const field of ['password', 'privateKey', 'passphrase', 'identityFile', 'token', 'apiKey', 'secret']) {
      expect(() => assertNoCredentialFields({ kind: 'ssh', [field]: 'x' })).toThrowError(WorkspaceTargetError)
      expect(() => parseWorkspaceTarget({ kind: 'ssh', host: 'h', rootPath: '/srv', [field]: 'x' }))
        .toThrowError(/credential field/)
    }
    try {
      parseWorkspaceTarget({ kind: 'ssh', host: 'h', rootPath: '/srv', password: 'x' })
      expect.unreachable('credential must be rejected')
    } catch (error) {
      expect(isWorkspaceTargetError(error, 'workspace-target-credentials-rejected')).toBe(true)
    }
  })

  it('非法目标被拒绝而不是被兜底成本机', () => {
    expect(() => parseWorkspaceTarget({ kind: 'ftp', rootPath: '/srv' })).toThrowError(/unknown workspace target kind/)
    expect(() => parseWorkspaceTarget('not json')).toThrowError(/not valid JSON/)
    expect(() => createSshTarget({ host: 'has space', rootPath: '/srv' })).toThrowError(WorkspaceTargetError)
    expect(() => createSshTarget({ host: 'h', rootPath: 'C:\\srv' })).toThrowError(/POSIX absolute path/)
    expect(() => createSshTarget({ host: 'h', rootPath: '/srv', port: 0 })).toThrowError(/port/)
    expect(() => createSshTarget({ host: 'h', rootPath: '/srv', hostKeyFingerprint: 'nope' })).toThrowError(/SHA256/)
  })

  it('授权与撤销是显式的两个状态', () => {
    const target = createWslTarget({ distro: 'Ubuntu', rootPath: '/home/dev' })
    expect(() => assertAuthorized(target)).toThrowError(/not authorized/)
    const authorized = authorizeTarget(target, 1234)
    expect(authorized.authorized).toBe(true)
    expect(authorized.authorizedAt).toBe(1234)
    expect(() => assertAuthorized(authorized)).not.toThrow()
    const revoked = revokeTarget(authorized)
    expect(revoked.authorized).toBe(false)
    expect(revoked.authorizedAt).toBeUndefined()
    expect(() => assertAuthorized(revoked)).toThrowError(/not authorized/)
  })
})

describe('Windows ↔ Linux 路径翻译', () => {
  it('盘符、斜杠混用、空格与中文都翻译成 /mnt/<盘>', () => {
    expect(translateWindowsPathToWsl('C:\\Users\\dev\\my proj')).toBe('/mnt/c/Users/dev/my proj')
    expect(translateWindowsPathToWsl('d:/工作/项目 一/源码.ts')).toBe('/mnt/d/工作/项目 一/源码.ts')
    expect(translateWindowsPathToWsl('C:\\a\\..\\b')).toBe('/mnt/c/b')
    expect(translateWindowsPathToWsl('C:\\')).toBe('/mnt/c')
  })

  it('UNC 路径显式拒绝，不假装能寻址', () => {
    expect(() => translateWindowsPathToWsl('\\\\server\\share\\x')).toThrowError(/UNC/)
    expect(() => resolveTargetPath(SSH, '\\\\server\\share\\x')).toThrowError(/UNC/)
  })

  it('回显翻译：/mnt/c → C:\\', () => {
    expect(translateWslPathToWindows('/mnt/c/Users/dev')).toBe('C:\\Users\\dev')
    expect(translateWslPathToWindows('/mnt/d')).toBe('D:\\')
    expect(() => translateWslPathToWindows('/home/dev')).toThrowError(/not a WSL drive mount path/)
  })

  it('WSL 目标接受 Windows 盘符路径；SSH 目标显式报错', () => {
    const wsl = createWslTarget({ distro: 'Ubuntu', rootPath: '/home/dev' })
    expect(resolveTargetPath(wsl, 'C:\\tmp\\a.txt')).toBe('/mnt/c/tmp/a.txt')
    expect(() => resolveTargetPath(SSH, 'C:\\tmp\\a.txt')).toThrowError(/no meaning on an SSH target/)
  })

  it('相对路径一律落到目标自己的根目录下', () => {
    expect(resolveTargetPath(SSH, 'src/a.ts')).toBe('/srv/app/src/a.ts')
    expect(resolveTargetPath(SSH, './src/../src/a.ts')).toBe('/srv/app/src/a.ts')
    expect(resolveTargetPath(SSH, '/etc/hosts')).toBe('/etc/hosts')
    const local = createLocalTarget('/home/dev/proj')
    expect(resolveTargetPath(local, 'src/a.ts')).toBe('/home/dev/proj/src/a.ts')
    expect(resolveTargetPath(local, 'D:\\x')).toBe('D:\\x')
  })

  it('越界判定按目标命名空间做（Linux 目标大小写敏感）', () => {
    expect(isPathInsideTargetRoot(SSH, '/srv/app/src/a.ts')).toBe(true)
    expect(isPathInsideTargetRoot(SSH, '/srv/app')).toBe(true)
    expect(isPathInsideTargetRoot(SSH, '/srv/application')).toBe(false)
    expect(isPathInsideTargetRoot(SSH, '/etc/passwd')).toBe(false)
    const local = createLocalTarget('D:\\Work')
    expect(isPathInsideTargetRoot(local, 'd:\\work\\a.ts')).toBe(true)
    expect(isPathInsideTargetRoot(local, 'D:\\Other')).toBe(false)
  })

  it('NUL 与空路径被拒绝', () => {
    expect(() => resolveTargetPath(SSH, '')).toThrowError(/required/)
    expect(() => resolveTargetPath(SSH, 'a\u0000b')).toThrowError(/NUL/)
  })
})

describe('编码与换行', () => {
  it('Linux 目标恒用 LF，本机 Windows 用 CRLF', () => {
    expect(lineEndingForTarget(SSH, 'win32')).toBe('lf')
    expect(lineEndingForTarget(createWslTarget({ distro: 'U', rootPath: '/h' }), 'win32')).toBe('lf')
    expect(lineEndingForTarget(createLocalTarget('D:\\w'), 'win32')).toBe('crlf')
    expect(lineEndingForTarget(createLocalTarget('/w'), 'linux')).toBe('lf')
  })

  it('新建文件按目标默认换行；已有文件保留它自己的换行', () => {
    expect(prepareTextForTarget('a\r\nb', SSH, 'win32')).toBe('a\nb')
    expect(prepareTextForTarget('a\nb', createLocalTarget('D:\\w'), 'win32')).toBe('a\r\nb')
    // 远端已存在的 CRLF 文件不被静默改写成 LF
    expect(prepareTextForTarget('a\nb', SSH, 'win32', 'x\r\ny')).toBe('a\r\nb')
    expect(prepareTextForTarget('a\r\nb', SSH, 'win32', 'x\ny')).toBe('a\nb')
  })

  it('换行探测与改写是幂等的', () => {
    expect(detectLineEnding('a\r\nb')).toBe('crlf')
    expect(detectLineEnding('a\nb')).toBe('lf')
    expect(detectLineEnding('a\r\nb\nc')).toBe('mixed')
    expect(detectLineEnding('ab')).toBe('none')
    expect(applyLineEnding(applyLineEnding('a\r\nb', 'lf'), 'lf')).toBe('a\nb')
  })

  it('远端读回严格 UTF-8；中文往返无损', () => {
    const text = '中文 · émoji 🚀\n第二行'
    expect(decodeTargetText(encodeTargetText(text), SSH)).toBe(text)
    // 非法 UTF-8（GBK 字节）在远端目标上必须显式失败，而不是被兜底解码成乱码
    expect(() => decodeTargetText(new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]), SSH))
      .toThrowError(/not valid UTF-8/)
    try {
      decodeTargetText(new Uint8Array([0xd6, 0xd0]), SSH)
      expect.unreachable('invalid utf-8 must throw')
    } catch (error) {
      expect(isWorkspaceTargetError(error, 'workspace-target-encoding-unsupported')).toBe(true)
    }
  })

  it('本机目标保留既有的宽松解码行为（local 行为不变）', () => {
    expect(decodeTargetText(new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]), createLocalTarget('D:\\w'))).toContain('\uFFFD')
  })
})

describe('同路径不同目标的状态隔离', () => {
  it('状态键含目标 id：同路径的两个目标互不串台', () => {
    const wsl = createWslTarget({ distro: 'Ubuntu', rootPath: '/srv/app' })
    const ssh = createSshTarget({ host: 'box', rootPath: '/srv/app' })
    const local = createLocalTarget('/srv/app')
    const keys = [wsl, ssh, local].map((target) => targetStateKey(target, '/srv/app/src/a.ts'))
    expect(new Set(keys).size).toBe(3)
    expect(targetStateKey(wsl, '/srv/app/src/a.ts')).not.toBe(targetStateKey(ssh, '/srv/app/src/a.ts'))
  })

  it('同一目标内不同路径也互不串台', () => {
    expect(targetStateKey(SSH, '/srv/app/a.ts')).not.toBe(targetStateKey(SSH, '/srv/app/b.ts'))
  })

  it('同一连接不同根目录是两个目标', () => {
    const a = createSshTarget({ host: 'box', rootPath: '/srv/app' })
    const b = createSshTarget({ host: 'box', rootPath: '/srv/other' })
    expect(a.id).not.toBe(b.id)
  })
})

describe('能力矩阵', () => {
  it('第一阶段能力（文件 / shell / 终端 / Git）三种目标都具备', () => {
    for (const target of [createLocalTarget('D:\\w'), createWslTarget({ distro: 'U', rootPath: '/h' }), SSH]) {
      const matrix = targetCapabilities(target)
      expect(matrix['files.read']).toBe(true)
      expect(matrix['files.write']).toBe(true)
      expect(matrix['shell.exec']).toBe(true)
      expect(matrix.terminal).toBe(true)
      expect(matrix['git.read']).toBe(true)
      expect(matrix['git.write']).toBe(true)
    }
  })

  it('第二阶段能力在远端目标上如实回报为不支持，不伪造也不降级', () => {
    const wsl = createWslTarget({ distro: 'U', rootPath: '/h' })
    expect(isCapabilitySupported(wsl, 'files.preview')).toBe(false)
    expect(isCapabilitySupported(wsl, 'rewind.snapshot')).toBe(false)
    expect(isCapabilitySupported(wsl, 'worktree.managed')).toBe(false)
    expect(unsupportedCapabilities(wsl).sort()).toEqual(['files.preview', 'rewind.snapshot', 'worktree.managed'].sort())
    expect(isCapabilitySupported(createLocalTarget('D:\\w'), 'files.preview')).toBe(true)
  })

  it('不支持的能力抛稳定错误码（UI/API 据此如实回报）', () => {
    const wsl = createWslTarget({ distro: 'U', rootPath: '/h' })
    try {
      assertCapability(wsl, 'rewind.snapshot')
      expect.unreachable('unsupported capability must throw')
    } catch (error) {
      expect(isWorkspaceTargetError(error, 'workspace-target-capability-unsupported')).toBe(true)
    }
    expect(unsupportedCapabilityError(wsl, 'files.preview').code).toBe('workspace-target-capability-unsupported')
  })
})

describe('主机身份', () => {
  it('指纹一致时通过', () => {
    expect(verifyHostKey(SSH, SSH.hostKeyFingerprint!)).toEqual({ ok: true, fingerprint: SSH.hostKeyFingerprint })
  })

  it('指纹变化被拒绝并标记为主机身份变更（不静默重试）', () => {
    const verdict = verifyHostKey(SSH, 'SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB')
    expect(verdict.ok).toBe(false)
    if (!verdict.ok && verdict.reason === 'changed') {
      expect(verdict.expected).toBe(SSH.hostKeyFingerprint)
    } else {
      expect.unreachable('a changed fingerprint must be reported as such')
    }
    try {
      verifyHostKey(SSH, 'SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB')
      expect.unreachable()
    } catch { /* verdict 形态已断言 */ }
  })

  it('未钉住指纹一律拒绝（不做静默 TOFU）', () => {
    const unpinned = createSshTarget({ host: 'box', rootPath: '/srv', authorized: true })
    const verdict = verifyHostKey(unpinned, 'SHA256:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC')
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toBe('unpinned')
  })

  it('钉住指纹要求目标已授权', () => {
    const unauthorized = createSshTarget({ host: 'box', rootPath: '/srv' })
    expect(() => pinHostKey(unauthorized, 'SHA256:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC'))
      .toThrowError(/not authorized/)
    const pinned = pinHostKey(authorizeTarget(unauthorized), 'SHA256:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC')
    if (pinned.kind !== 'ssh') expect.unreachable('pinning an SSH target must keep it SSH')
    expect(pinned.hostKeyFingerprint).toBe('SHA256:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC')
    expect(() => pinHostKey(pinned, 'nope')).toThrowError(/SHA256/)
  })

  it('非 SSH 目标没有主机密钥概念', () => {
    expect(verifyHostKey(createLocalTarget('D:\\w'), '').ok).toBe(true)
  })

  it('OpenSSH 的身份变更/断连输出被归一成显式状态', () => {
    expect(remoteFailure(new Error('@@@@@@@@@@@\r\n@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @')).code)
      .toBe('workspace-target-host-identity-changed')
    expect(remoteFailure(new Error('Host key verification failed.')).code)
      .toBe('workspace-target-host-identity-changed')
    expect(remoteFailure(new Error('dev@box: Permission denied (publickey).')).code)
      .toBe('workspace-target-unauthorized')
    expect(remoteFailure(new Error('client_loop: send disconnect: Broken pipe')).code)
      .toBe('workspace-target-disconnected')
    expect(remoteFailure(new Error('Connection refused')).code).toBe('workspace-target-disconnected')
    expect(remoteFailure(new WorkspaceTargetError('workspace-target-aborted')).code).toBe('workspace-target-aborted')
  })
})

describe('链接状态机（中止 / 断连 / 重连）', () => {
  it('正常建连与断开', () => {
    let state: WorkspaceLinkState = 'idle'
    state = nextLinkState(state, 'connect')
    expect(state).toBe('connecting')
    state = nextLinkState(state, 'connected')
    expect(state).toBe('connected')
    state = nextLinkState(state, 'disconnect')
    expect(state).toBe('disconnected')
    state = nextLinkState(state, 'reconnect')
    expect(state).toBe('connecting')
  })

  it('中止与失败都落到显式的 disconnected', () => {
    expect(nextLinkState('connecting', 'failed')).toBe('disconnected')
    expect(nextLinkState('connecting', 'abort')).toBe('disconnected')
    expect(nextLinkState('connected', 'abort')).toBe('disconnected')
    expect(nextLinkState('idle', 'abort')).toBe('disconnected')
  })

  it('主机身份变更进入终态：重连被拒绝，必须显式重新授权', () => {
    const state = nextLinkState('connected', 'host-key-changed')
    expect(state).toBe('host-identity-changed')
    expect(() => nextLinkState(state, 'reconnect')).toThrowError(/explicit re-authorization/)
    expect(() => nextLinkState(state, 'connect')).toThrowError(/explicit re-authorization/)
    expect(() => nextLinkState(state, 'connected')).toThrowError(WorkspaceTargetError)
  })

  it('非法迁移抛错而不是静默保持原状', () => {
    expect(() => nextLinkState('idle', 'connected')).toThrowError(WorkspaceTargetError)
    expect(() => nextLinkState('disconnected', 'connected')).toThrowError(WorkspaceTargetError)
  })

  it('未连接 / 身份变更 / 未授权时执行一律显式失败，绝不在本机重试', () => {
    for (const state of ['idle', 'connecting', 'disconnected'] as WorkspaceLinkState[]) {
      try {
        assertExecutable(SSH, state, 'shell.exec')
        expect.unreachable(`state ${state} must not execute`)
      } catch (error) {
        expect(isWorkspaceTargetError(error, 'workspace-target-disconnected')).toBe(true)
      }
    }
    try {
      assertExecutable(SSH, 'host-identity-changed', 'shell.exec')
      expect.unreachable()
    } catch (error) {
      expect(isWorkspaceTargetError(error, 'workspace-target-host-identity-changed')).toBe(true)
    }
    try {
      assertExecutable(createSshTarget({ host: 'box', rootPath: '/srv' }), 'connected', 'shell.exec')
      expect.unreachable()
    } catch (error) {
      expect(isWorkspaceTargetError(error, 'workspace-target-unauthorized')).toBe(true)
    }
    expect(() => assertExecutable(SSH, 'connected', 'shell.exec')).not.toThrow()
  })

  it('后端能力闸同时校验状态、授权与能力', () => {
    const wsl = authorizeTarget(createWslTarget({ distro: 'U', rootPath: '/h' }))
    expect(() => guardBackendCapability(wsl, 'connected', 'files.read')).not.toThrow()
    expect(() => guardBackendCapability(wsl, 'disconnected', 'files.read')).toThrowError(/disconnected/)
    expect(() => guardBackendCapability(wsl, 'connected', 'worktree.managed')).toThrowError(/not supported/)
  })
})

describe('远控面与工作区目标是两条独立的轴', () => {
  it('远程请求不能选择工作区目标（目标授权只在桌面主窗口上做）', () => {
    for (const method of ['workspaceListTargets', 'workspaceAuthorizeTarget', 'workspaceRevokeTarget', 'workspaceSetSessionTarget', 'workspaceProbeHostKey', 'workspaceIsLocalSession']) {
      expect(() => assertNoWorkspaceTargetSelection(method, [])).toThrowError(/remote-workspace-target-forbidden/)
    }
  })

  it('任何带目标选择字段的远程入参都被拒绝（目标不能带来额外权限）', () => {
    expect(() => assertNoWorkspaceTargetSelection('startCommandTask', [{ command: 'ls', targetId: 'ssh:box' }]))
      .toThrowError(/remote-workspace-target-forbidden/)
    expect(() => assertNoWorkspaceTargetSelection('gitGetStatus', ['/srv/app', 'ssh:box']))
      .not.toThrow()
    expect(() => assertNoWorkspaceTargetSelection('ptyCreate', [{ id: 't1', workspaceTarget: { kind: 'ssh' } }]))
      .toThrowError(/remote-workspace-target-forbidden/)
  })

  it('普通远程调用不受影响', () => {
    expect(() => assertNoWorkspaceTargetSelection('kvGet', ['clerkbox-settings'])).not.toThrow()
    expect(() => assertNoWorkspaceTargetSelection('remote:bootstrap', [])).not.toThrow()
  })
})

describe('目标注册表', () => {
  it('未登记的目标 id 抛错，绝不退回本机', () => {
    const registry = new WorkspaceTargetRegistry()
    expect(() => registry.require('ssh:missing')).toThrowError(/unknown workspace target/)
    expect(registry.require(undefined).id).toBe(LOCAL_TARGET_ID)
    expect(registry.linkState(undefined)).toBe('connected')
  })

  it('登记 / 撤销 / 状态迁移都在同一处收口', () => {
    const registry = new WorkspaceTargetRegistry()
    const target = registry.upsert(authorizeTarget(createSshTarget({ host: 'box', rootPath: '/srv' })))
    expect(registry.linkState(target.id)).toBe('idle')
    expect(registry.applyLinkEvent(target.id, 'connect')).toBe('connecting')
    expect(registry.applyLinkEvent(target.id, 'connected')).toBe('connected')
    expect(registry.markHostIdentityChanged(target.id)).toBe('host-identity-changed')
    expect(() => registry.applyLinkEvent(target.id, 'reconnect')).toThrowError(/explicit re-authorization/)
    const revoked = registry.revoke(target.id)!
    expect(revoked.authorized).toBe(false)
    expect(registry.linkState(target.id)).toBe('disconnected')
  })

  it('快照只导出无凭据的目标定义，坏条目不拖垮整份配置', () => {
    const registry = new WorkspaceTargetRegistry()
    registry.upsert(authorizeTarget(createWslTarget({ distro: 'Ubuntu', rootPath: '/home/dev' })))
    const snapshot = registry.snapshot()
    expect(snapshot).toHaveLength(1)
    expect(snapshot[0]).not.toMatch(/password|privateKey|token/i)
    const restored = new WorkspaceTargetRegistry()
    restored.hydrate([snapshot[0], { kind: 'ssh', host: 'bad', rootPath: 'C:\nope', password: 'x' }])
    expect(restored.list()).toHaveLength(1)
  })

  it('会话 → 目标的映射缺省为本机', () => {
    const registry = new WorkspaceTargetRegistry()
    expect(registry.sessionTarget('s1')).toBeUndefined()
    const target = registry.upsert(authorizeTarget(createWslTarget({ distro: 'U', rootPath: '/h' })))
    registry.setSessionTarget('s1', target.id)
    expect(registry.sessionTarget('s1')).toBe(target.id)
    registry.setSessionTarget('s1', undefined)
    expect(registry.sessionTarget('s1')).toBeUndefined()
  })
})
