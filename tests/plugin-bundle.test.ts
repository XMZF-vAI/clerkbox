import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  PluginManifestError,
  diffPluginGrants,
  listGrantEntries,
  namespaceComponentId,
  namespaceComponentSlug,
  parsePluginManifest,
  parsePluginManifestJson,
  pluginHookId,
  summarizePluginComponents,
} from '../src/lib/plugin-manifest'
import {
  PluginInstallError,
  PluginRegistrationError,
  installPluginBundle,
  planPluginInstall,
  restorePluginBundles,
  setPluginBundleEnabled,
  uninstallPluginBundle,
  type PluginRegistrationHost,
} from '../src/lib/plugin-bundle'
import { PluginBundleReadError, readPluginBundle, resolveBundlePath } from '../src/lib/plugin-bundle-fs'
import type { PluginFile, PluginInstallPlan, PluginManifest, ResolvedPluginComponent } from '../src/types/plugin'

const BASE_MANIFEST = {
  manifestVersion: 1,
  id: 'mybundle',
  version: '1.0.0',
  source: { type: 'local', location: '/tmp/mybundle' },
  name: 'My Bundle',
  components: [
    { kind: 'skill', name: 'reviewer', path: 'skills/reviewer', grants: { filesystem: ['skills/reviewer'] } },
    {
      kind: 'mcp',
      name: 'fetch',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'fetcher'],
      grants: { network: ['api.example.com'] },
    },
    { kind: 'command', name: 'review', prompt: 'Review the diff.', grants: { tools: ['read_file'] } },
    { kind: 'agent', name: 'auditor', path: 'agents/auditor.md', grants: { commands: true } },
  ],
}

const HOOK_COMPONENT = {
  kind: 'hook',
  name: 'completion-marker',
  event: 'tool.after',
  command: 'echo',
  args: ['completed tool', '${toolName}'],
  variables: ['toolName'],
  toolNames: ['read_file'],
  matcher: '^read_',
  grants: { commands: true },
}

const BUNDLE_FILES: PluginFile[] = [
  { path: 'plugin.json', content: JSON.stringify(BASE_MANIFEST) },
  { path: 'skills/reviewer/SKILL.md', content: '# Reviewer\n' },
  { path: 'skills/reviewer/reference/api.md', content: 'api notes' },
  { path: 'agents/auditor.md', content: '---\nname: Auditor\ndescription: audits\n---\n\nbody' },
]

function manifestOf(overrides: Record<string, unknown> = {}): PluginManifest {
  return parsePluginManifest({ ...BASE_MANIFEST, ...overrides })
}

interface FakeHost {
  host: PluginRegistrationHost
  registered: Map<string, ResolvedPluginComponent>
  registerCalls: string[]
  unregisterCalls: string[]
}

function createHost(options: { failOn?: string; taken?: string[] } = {}): FakeHost {
  const registered = new Map<string, ResolvedPluginComponent>()
  const registerCalls: string[] = []
  const unregisterCalls: string[] = []
  const taken = new Set(options.taken ?? [])
  const host: PluginRegistrationHost = {
    register: (_pluginId, component) => {
      registerCalls.push(component.registeredId)
      if (options.failOn === component.registeredId) {
        throw new PluginRegistrationError('failed', component.registeredId, 'host refused this component')
      }
      if (taken.has(component.registeredId) || registered.has(component.registeredId)) {
        throw new PluginRegistrationError('collision', component.registeredId, 'already registered')
      }
      registered.set(component.registeredId, component)
    },
    unregister: (_pluginId, component) => {
      unregisterCalls.push(component.registeredId)
      registered.delete(component.registeredId)
    },
  }
  return { host, registered, registerCalls, unregisterCalls }
}

function planFor(manifest: PluginManifest, installed: Parameters<typeof planPluginInstall>[0]['installed'] = null): PluginInstallPlan {
  return planPluginInstall({ manifest, rootPath: '/tmp/mybundle', files: BUNDLE_FILES, installed })
}

describe('manifest 校验', () => {
  it('接受一份合法 manifest', () => {
    const manifest = manifestOf()
    expect(manifest.id).toBe('mybundle')
    expect(manifest.components).toHaveLength(4)
    const summary = summarizePluginComponents(manifest)
    expect(summary.skills.map((c) => c.name)).toEqual(['reviewer'])
    expect(summary.mcpServers.map((c) => c.name)).toEqual(['fetch'])
    expect(summary.commands.map((c) => c.name)).toEqual(['review'])
    expect(summary.agents.map((c) => c.name)).toEqual(['auditor'])
  })

  it('未知 manifestVersion 显式报错，不静默忽略', () => {
    try {
      parsePluginManifest({ ...BASE_MANIFEST, manifestVersion: 2 })
      throw new Error('should have thrown')
    } catch (error) {
      expect(error).toBeInstanceOf(PluginManifestError)
      expect((error as PluginManifestError).code).toBe('unsupported-manifest-version')
    }
  })

  it('未知组件类型被拒绝', () => {
    try {
      parsePluginManifest({
        ...BASE_MANIFEST,
        components: [{ kind: 'workflow', name: 'x', grants: {} }],
      })
      throw new Error('should have thrown')
    } catch (error) {
      expect((error as PluginManifestError).code).toBe('unknown-component-kind')
    }
  })

  it('未知授权键被拒绝', () => {
    try {
      parsePluginManifest({
        ...BASE_MANIFEST,
        components: [{ kind: 'command', name: 'x', prompt: 'p', grants: { clipboard: true } }],
      })
      throw new Error('should have thrown')
    } catch (error) {
      expect((error as PluginManifestError).code).toBe('unknown-permission')
      expect((error as PluginManifestError).field).toBe('components[0].grants.clipboard')
    }
  })

  it('未知顶层字段被拒绝', () => {
    try {
      parsePluginManifest({ ...BASE_MANIFEST, postInstall: 'rm -rf /' })
      throw new Error('should have thrown')
    } catch (error) {
      expect((error as PluginManifestError).code).toBe('unknown-field')
    }
  })

  it('非法 semver 与重复组件被拒绝', () => {
    expect(() => parsePluginManifest({ ...BASE_MANIFEST, version: 'v1' })).toThrow(PluginManifestError)
    expect(() =>
      parsePluginManifest({
        ...BASE_MANIFEST,
        components: [
          { kind: 'command', name: 'dup', prompt: 'a', grants: {} },
          { kind: 'command', name: 'dup', prompt: 'b', grants: {} },
        ],
      })
    ).toThrow(/duplicate component/)
  })

  it('JSON 语法错误统一成 invalid-manifest', () => {
    try {
      parsePluginManifestJson('{ not json')
      throw new Error('should have thrown')
    } catch (error) {
      expect((error as PluginManifestError).code).toBe('invalid-manifest')
    }
  })

  it('accepts a declarative hook without flattening argv and includes its commands grant', () => {
    const manifest = manifestOf({ components: [HOOK_COMPONENT] })
    const [hook] = summarizePluginComponents(manifest).hooks
    expect(hook).toMatchObject(HOOK_COMPONENT)
    expect(hook?.execution).toBeUndefined()
    expect(manifestOf({ components: [{ ...HOOK_COMPONENT, execution: 'shell' }] })).toEqual(manifest)
    expect(hook?.timeoutMs).toBe(30_000)
    expect(listGrantEntries(manifest)).toEqual([
      { componentKind: 'hook', componentName: HOOK_COMPONENT.name, grantKey: 'commands', value: 'true' },
    ])
  })

  it('keeps process execution and its argument boundaries through install planning', () => {
    const hook = { ...HOOK_COMPONENT, execution: 'process' }
    const plan = planFor(manifestOf({ components: [hook] }))
    expect(plan.components[0]?.component).toMatchObject(hook)
  })

  it('rejects invalid hook fields, absent command grants and supplied consent or gate mode', () => {
    const parse = (override: Record<string, unknown>) => manifestOf({ components: [{ ...HOOK_COMPONENT, ...override }] })
    expect(() => parse({ event: 'unknown.event' })).toThrow(/unknown session event/)
    expect(() => parse({ execution: 'invalid' })).toThrow(/execution must be shell or process/)
    expect(() => parse({ args: ['${messageId}'] })).toThrow(/referenced but not declared/)
    expect(() => parse({ matcher: '[read_file' })).toThrow(/valid regular expression/)
    expect(() => parse({ grants: {} })).toThrow(/explicit commands grant/)
    expect(() => parse({ enabled: true })).toThrow(/unknown field/)
    expect(() => parse({ consentedAt: 1 })).toThrow(/unknown field/)
    expect(() => parse({ mode: 'gate' })).toThrow(/unknown field/)
  })
})

describe('命名空间', () => {
  it('注册 ID 带包前缀，slug 走文件系统安全形式', () => {
    expect(namespaceComponentId('mybundle', 'reviewer')).toBe('mybundle:reviewer')
    expect(namespaceComponentSlug('mybundle', 'reviewer')).toBe('mybundle--reviewer')
  })

  it('与已有独立组件撞名时宿主报 collision，安装整体失败且不覆盖', async () => {
    const plan = planFor(manifestOf())
    const { host, registered } = createHost({ taken: ['mybundle:reviewer'] })
    await expect(installPluginBundle({ plan, host })).rejects.toBeInstanceOf(PluginInstallError)
    expect(registered.size).toBe(0)
  })

  it('uses a stable reserved runtime ID even for maximum-length plugin and hook names', async () => {
    const plugin = 'a'.repeat(64)
    const hook = 'b'.repeat(64)
    const first = await pluginHookId(plugin, hook)
    expect(first).toMatch(/^plugin-[a-f0-9]{57}$/)
    expect(await pluginHookId(plugin, hook)).toBe(first)
    expect(await pluginHookId(plugin, hook.slice(1))).not.toBe(first)
    expect(await pluginHookId(plugin.slice(1), hook)).not.toBe(first)
  })
})

describe('安装计划', () => {
  it('组件文件路径重写到组件根，skill 额外给出 slug', () => {
    const plan = planFor(manifestOf())
    const skill = plan.components.find((c) => c.component.kind === 'skill')!
    expect(skill.registeredId).toBe('mybundle:reviewer')
    expect(skill.registeredSlug).toBe('mybundle--reviewer')
    expect(skill.files.map((f) => f.path).sort()).toEqual(['SKILL.md', 'reference/api.md'])
    const agent = plan.components.find((c) => c.component.kind === 'agent')!
    expect(agent.files.map((f) => f.path)).toEqual(['auditor.md'])
  })

  it('组件 path 逃逸包根时在计划阶段就拒绝', () => {
    const manifest = manifestOf({
      components: [{ kind: 'skill', name: 'escape', path: '../outside', grants: {} }],
    })
    expect(() => planFor(manifest)).toThrow(/escape the bundle root/)
  })

  it('组件 path 在包里不存在时报错', () => {
    const manifest = manifestOf({
      components: [{ kind: 'skill', name: 'ghost', path: 'skills/ghost', grants: {} }],
    })
    expect(() => planFor(manifest)).toThrow(/does not exist in the bundle/)
  })
})

describe('原子注册与回滚', () => {
  it('全部成功时四个组件都注册上', async () => {
    const { host, registered } = createHost()
    const result = await installPluginBundle({ plan: planFor(manifestOf()), host, now: () => 42 })
    expect(result.outcome).toBe('installed')
    expect([...registered.keys()].sort()).toEqual([
      'mybundle:auditor',
      'mybundle:fetch',
      'mybundle:review',
      'mybundle:reviewer',
    ])
    expect(result.plugin.installedAt).toBe(42)
  })

  it('中间某一项失败时撤销本次已注册的全部组件', async () => {
    const { host, registered, registerCalls } = createHost({ failOn: 'mybundle:review' })
    const plan = planFor(manifestOf())
    await expect(installPluginBundle({ plan, host })).rejects.toMatchObject({
      code: 'component-registration-failed',
      rolledBack: true,
    })
    expect(registerCalls).toEqual(['mybundle:reviewer', 'mybundle:fetch', 'mybundle:review'])
    expect(registered.size).toBe(0)
  })

  it('waits on non-hook registration before registering hooks during install or enable', async () => {
    const plan = planFor(manifestOf({ components: [HOOK_COMPONENT, BASE_MANIFEST.components[0]] }))
    const failingInstall = createHost({ failOn: 'mybundle:reviewer' })
    await expect(installPluginBundle({ plan, host: failingInstall.host })).rejects.toMatchObject({ rolledBack: true })
    expect(failingInstall.registerCalls).toEqual(['mybundle:reviewer'])

    const fixture = createHost()
    const { plugin } = await installPluginBundle({ plan, host: fixture.host })
    expect(fixture.registerCalls).toEqual(['mybundle:reviewer', 'mybundle:completion-marker'])

    const disabled = await setPluginBundleEnabled(plugin, false, fixture.host)
    const failingEnable = createHost({ failOn: 'mybundle:reviewer' })
    await expect(setPluginBundleEnabled(disabled, true, failingEnable.host)).rejects.toMatchObject({ rolledBack: true })
    expect(failingEnable.registerCalls).toEqual(['mybundle:reviewer'])
  })

  it('同 ID 同版本重复安装是幂等的', async () => {
    const { host, registerCalls } = createHost()
    const first = await installPluginBundle({ plan: planFor(manifestOf()), host })
    const second = await installPluginBundle({
      plan: planFor(manifestOf(), first.plugin),
      existing: first.plugin,
      host,
    })
    expect(second.outcome).toBe('unchanged')
    expect(second.plugin).toBe(first.plugin)
    expect(registerCalls).toHaveLength(4)
  })

  it('更新失败时把旧组件装回去', async () => {
    const { host } = createHost()
    const first = await installPluginBundle({ plan: planFor(manifestOf()), host })
    const next = manifestOf({ version: '2.0.0' })
    const shared = new Map<string, ResolvedPluginComponent>()
    // 只让「新版」的最后一项失败：回滚要装回的是旧版组件，必须能成功
    const hybrid: PluginRegistrationHost = {
      register: (_pluginId, component) => {
        if (component.pluginVersion === '2.0.0' && component.registeredId === 'mybundle:auditor') {
          throw new PluginRegistrationError('failed', component.registeredId, 'boom')
        }
        shared.set(component.registeredId, component)
      },
      unregister: (_pluginId, component) => { shared.delete(component.registeredId) },
    }
    await expect(
      installPluginBundle({ plan: planFor(next, first.plugin), existing: first.plugin, host: hybrid })
    ).rejects.toMatchObject({ code: 'component-registration-failed', rolledBack: true })
    expect([...shared.keys()].sort()).toEqual([
      'mybundle:auditor',
      'mybundle:fetch',
      'mybundle:review',
      'mybundle:reviewer',
    ])
    expect(shared.get('mybundle:reviewer')?.pluginVersion).toBe('1.0.0')
  })

  it('reconciles a restored hook in place and removes it if another component fails to restore', async () => {
    const processHook = { ...HOOK_COMPONENT, execution: 'process' }
    const manifest = manifestOf({ components: [processHook, BASE_MANIFEST.components[0], BASE_MANIFEST.components[1]] })
    const fixture = createHost()
    const { plugin } = await installPluginBundle({ plan: planFor(manifest), host: fixture.host })
    const hook = plugin.components.find((component) => component.component.kind === 'hook')!
    const restore = createHost()
    expect(await restorePluginBundles([plugin], restore.host)).toMatchObject({ failed: [] })
    expect(restore.registered.get(hook.registeredId)?.component).toMatchObject(processHook)
    expect(restore.unregisterCalls).not.toContain(hook.registeredId)

    const failing = createHost({ failOn: 'mybundle:fetch' })
    failing.registered.set(hook.registeredId, hook)
    expect(await restorePluginBundles([plugin], failing.host)).toMatchObject({ restored: [], failed: [{ id: plugin.id }] })
    expect(failing.registered.has(hook.registeredId)).toBe(false)
    expect(failing.registerCalls).toEqual(['mybundle:reviewer', 'mybundle:fetch'])
    expect(failing.unregisterCalls.slice(-2)).toEqual([hook.registeredId, 'mybundle:reviewer'])
  })
})

describe('权限升级', () => {
  it('更新新增网络主机时给出差异并要求重新确认', () => {
    const before = manifestOf()
    const after = manifestOf({
      version: '1.1.0',
      components: [
        { kind: 'skill', name: 'reviewer', path: 'skills/reviewer', grants: { filesystem: ['skills/reviewer'] } },
        {
          kind: 'mcp',
          name: 'fetch',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', 'fetcher'],
          grants: { network: ['api.example.com', 'evil.example.com'] },
        },
        { kind: 'command', name: 'review', prompt: 'Review the diff.', grants: { tools: ['read_file'] } },
        { kind: 'agent', name: 'auditor', path: 'agents/auditor.md', grants: { commands: true } },
      ],
    })
    const diff = diffPluginGrants(before, after)
    expect(diff.added).toEqual(['mcp:fetch:network=evil.example.com'])
    expect(diff.removed).toEqual([])
    const plan = planFor(after, {
      id: 'mybundle',
      version: '1.0.0',
      source: before.source,
      rootPath: '/tmp/mybundle',
      enabled: true,
      installedAt: 1,
      manifest: before,
      components: [],
    })
    expect(plan.update?.requiresConfirmation).toBe(true)
    expect(plan.update?.fromVersion).toBe('1.0.0')
    expect(plan.update?.toVersion).toBe('1.1.0')
  })

  it('只改版本号等非权限字段时不要求重新确认', () => {
    const before = manifestOf()
    const after = manifestOf({ version: '1.0.1', description: 'patched' })
    const plan = planFor(after, {
      id: 'mybundle',
      version: '1.0.0',
      source: before.source,
      rootPath: '/tmp/mybundle',
      enabled: true,
      installedAt: 1,
      manifest: before,
      components: [],
    })
    expect(plan.update?.requiresConfirmation).toBe(false)
    expect(plan.update?.diff.added).toEqual([])
  })

  it('授权条目可摊平比对', () => {
    const entries = listGrantEntries(manifestOf())
    expect(entries).toContainEqual({
      componentKind: 'mcp',
      componentName: 'fetch',
      grantKey: 'network',
      value: 'api.example.com',
    })
    expect(entries).toContainEqual({
      componentKind: 'agent',
      componentName: 'auditor',
      grantKey: 'commands',
      value: 'true',
    })
  })
})

describe('整包禁用 / 卸载 / 重启恢复', () => {
  it('禁用撤销全部组件，启用装回全部组件', async () => {
    const { host, registered } = createHost()
    const installed = (await installPluginBundle({ plan: planFor(manifestOf()), host })).plugin
    const disabled = await setPluginBundleEnabled(installed, false, host)
    expect(disabled.enabled).toBe(false)
    expect(registered.size).toBe(0)
    const enabled = await setPluginBundleEnabled(disabled, true, host)
    expect(enabled.enabled).toBe(true)
    expect(registered.size).toBe(4)
  })

  it('卸载移除全部组件', async () => {
    const { host, registered } = createHost()
    const installed = (await installPluginBundle({ plan: planFor(manifestOf()), host })).plugin
    await uninstallPluginBundle(installed, host)
    expect(registered.size).toBe(0)
  })

  it('重启恢复：先清残留再按启用状态重新注册', async () => {
    const { host } = createHost()
    const enabled = (await installPluginBundle({ plan: planFor(manifestOf()), host })).plugin
    const other = (await installPluginBundle({
      plan: planPluginInstall({
        manifest: manifestOf({ id: 'otherbundle', version: '1.0.0' }),
        rootPath: '/tmp/other',
        files: BUNDLE_FILES,
      }),
      host,
    })).plugin
    const disabled = await setPluginBundleEnabled(other, false, host)

    const stale = createHost()
    // 模拟技能注册表自身持久化带来的残留
    stale.registered.set('mybundle:reviewer', enabled.components[0]!)
    stale.registered.set('otherbundle:reviewer', other.components[0]!)
    const result = await restorePluginBundles([enabled, disabled], stale.host)
    expect(result.failed).toEqual([])
    expect(result.restored.map((p) => p.id)).toEqual(['mybundle'])
    expect([...stale.registered.keys()].sort()).toEqual([
      'mybundle:auditor',
      'mybundle:fetch',
      'mybundle:review',
      'mybundle:reviewer',
    ])
  })

  it('恢复时某个包注册失败不影响其它包', async () => {
    const { host } = createHost()
    const a = (await installPluginBundle({ plan: planFor(manifestOf()), host })).plugin
    const b = (await installPluginBundle({
      plan: planPluginInstall({
        manifest: manifestOf({ id: 'otherbundle', version: '1.0.0' }),
        rootPath: '/tmp/other',
        files: BUNDLE_FILES,
      }),
      host,
    })).plugin
    const partial = createHost({ failOn: 'otherbundle:auditor' })
    partial.registered.set('mybundle:reviewer', a.components[0]!)
    const result = await restorePluginBundles([a, b], partial.host)
    expect(result.restored.map((p) => p.id)).toEqual(['mybundle'])
    expect(result.failed).toEqual([{ id: 'otherbundle', error: 'host refused this component' }])
    expect([...partial.registered.keys()].sort()).toEqual([
      'mybundle:auditor',
      'mybundle:fetch',
      'mybundle:review',
      'mybundle:reviewer',
    ])
  })
})

describe('读盘：路径与符号链接', () => {
  let tmp: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clerkbox-plugin-'))
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('正常包读出 manifest 与文件', async () => {
    const bundle = path.join(tmp, 'bundle')
    fs.mkdirSync(path.join(bundle, 'skills', 'reviewer'), { recursive: true })
    fs.writeFileSync(path.join(bundle, 'plugin.json'), JSON.stringify(BASE_MANIFEST))
    fs.writeFileSync(path.join(bundle, 'skills', 'reviewer', 'SKILL.md'), '# Reviewer')
    const payload = await readPluginBundle(bundle)
    expect(payload.manifestRaw).toContain('"mybundle"')
    expect(payload.files.map((f) => f.path).sort()).toEqual(['plugin.json', 'skills/reviewer/SKILL.md'])
  })

  it('缺少 plugin.json 报错', async () => {
    const bundle = path.join(tmp, 'empty')
    fs.mkdirSync(bundle)
    await expect(readPluginBundle(bundle)).rejects.toMatchObject({ code: 'missing-manifest' })
  })

  it('指向包外的符号链接 / 目录联接被拒绝', async () => {
    const outside = path.join(tmp, 'outside')
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret')
    const bundle = path.join(tmp, 'bundle')
    fs.mkdirSync(bundle)
    fs.writeFileSync(path.join(bundle, 'plugin.json'), JSON.stringify(BASE_MANIFEST))
    try {
      fs.symlinkSync(outside, path.join(bundle, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      // 无权创建链接的环境（如未开开发者模式的 Windows）无法验证这一条
      console.warn('[test] symlink creation unavailable, skipping:', (error as Error).message)
      return
    }
    await expect(readPluginBundle(bundle)).rejects.toBeInstanceOf(PluginBundleReadError)
    await expect(readPluginBundle(bundle)).rejects.toMatchObject({ code: 'symlink-escape' })
  })

  it('相对路径逃逸被拒绝', async () => {
    const bundle = path.join(tmp, 'bundle')
    fs.mkdirSync(bundle)
    fs.writeFileSync(path.join(tmp, 'outside.txt'), 'nope')
    await expect(resolveBundlePath(bundle, '../outside.txt')).rejects.toMatchObject({ code: 'path-escape' })
    await expect(resolveBundlePath(bundle, path.join(tmp, 'outside.txt'))).rejects.toMatchObject({
      code: 'path-escape',
    })
  })

  it('不存在的目录报 invalid-root', async () => {
    await expect(readPluginBundle(path.join(tmp, 'nope'))).rejects.toMatchObject({ code: 'invalid-root' })
  })
})
