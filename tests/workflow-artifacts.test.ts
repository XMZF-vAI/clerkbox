import { describe, expect, it } from 'vitest'
import { publishWorkflowArtifact, WORKFLOW_ARTIFACT_LIMITS, type WorkflowArtifact } from '../src/lib/workflow-artifacts'
import { executeWorkflowScript, type WorkflowProgressSnapshot, type WorkflowRun } from '../src/lib/workflow-runtime'

describe('workflow artifacts', () => {
  it('keeps an immutable version history and preserves each version in storage', () => {
    const first = publishWorkflowArtifact([], {
      key: 'report',
      title: 'Draft',
      format: 'markdown',
      content: '# Draft',
    }, 10)
    const second = publishWorkflowArtifact(first, {
      key: 'notes',
      content: 'Notes',
    }, 20)
    const third = publishWorkflowArtifact(second, {
      key: 'report',
      title: 'Final',
      content: '# Final',
    }, 30)

    expect(first[0].versions).toEqual([
      { version: 1, title: 'Draft', format: 'markdown', content: '# Draft', createdAt: 10 },
    ])
    expect(second[0]).toBe(first[0])
    expect(third[1]).toBe(second[1])
    expect(JSON.parse(JSON.stringify(third))).toEqual([
      {
        key: 'report',
        versions: [
          { version: 1, title: 'Draft', format: 'markdown', content: '# Draft', createdAt: 10 },
          { version: 2, title: 'Final', format: 'markdown', content: '# Final', createdAt: 30 },
        ],
      },
      {
        key: 'notes',
        versions: [{ version: 1, title: 'notes', format: 'text', content: 'Notes', createdAt: 20 }],
      },
    ])
  })

  it('requires a stable key and supported text format', () => {
    expect(() => publishWorkflowArtifact([], null)).toThrow('artifact object')
    expect(() => publishWorkflowArtifact([], { key: '../report', content: '' })).toThrow('Artifact keys')
    expect(() => publishWorkflowArtifact([], { key: 'report', content: {} })).toThrow('content must be a string')
    expect(() => publishWorkflowArtifact([], { key: 'report', format: 'html', content: '' })).toThrow('text or markdown')
    expect(() => publishWorkflowArtifact([], {
      key: 'report',
      title: 'a'.repeat(WORKFLOW_ARTIFACT_LIMITS.title + 1),
      content: '',
    })).toThrow('Artifact titles')
  })

  it('caps the number of keys and versions per key without discarding old versions', () => {
    let artifacts: WorkflowArtifact[] = []
    for (let index = 0; index < WORKFLOW_ARTIFACT_LIMITS.artifacts; index += 1) {
      artifacts = publishWorkflowArtifact(artifacts, { key: 'report-' + index, content: 'report' })
    }
    expect(() => publishWorkflowArtifact(artifacts, { key: 'extra', content: 'extra' })).toThrow('32 artifacts')
    for (let version = 1; version < WORKFLOW_ARTIFACT_LIMITS.versions; version += 1) {
      artifacts = publishWorkflowArtifact(artifacts, { key: 'report-0', content: 'revision ' + (version + 1) })
    }
    expect(() => publishWorkflowArtifact(artifacts, { key: 'report-0', content: 'extra' })).toThrow('16 versions')
    expect(artifacts[0].versions.at(0)?.content).toBe('report')
    expect(artifacts[0].versions.at(-1)?.version).toBe(WORKFLOW_ARTIFACT_LIMITS.versions)
  })

  it('enforces single-version and per-run limits in UTF-8 bytes', () => {
    const { versionBytes, runBytes } = WORKFLOW_ARTIFACT_LIMITS
    const exact = '\u00e9'.repeat(versionBytes / 2)
    const exactLimit = publishWorkflowArtifact([], { key: 'report', content: exact })
    expect(exactLimit[0].versions[0].content).toBe(exact)
    expect(() => publishWorkflowArtifact([], { key: 'report', content: exact + 'a' })).toThrow('64 KiB')
    expect(() => publishWorkflowArtifact([], { key: 'report', content: 'a'.repeat(versionBytes + 1) })).toThrow('64 KiB')

    let artifacts = exactLimit
    for (let index = 1; index < runBytes / versionBytes; index += 1) {
      artifacts = publishWorkflowArtifact(artifacts, { key: 'report', content: exact })
    }
    expect(() => publishWorkflowArtifact(artifacts, { key: 'extra', content: 'a' })).toThrow('512 KiB')
  })

  it('publishes both versions from a running script and preserves checkpoint history', async () => {
    const progress: WorkflowProgressSnapshot[] = []
    const checkpoints: WorkflowRun[] = []
    const run = await executeWorkflowScript({
      sessionId: 'artifact-session',
      name: 'Versioned report',
      script: [
        'publishArtifact({ key: "report", title: "Draft", format: "markdown", content: "# Draft" })',
        'const result = await agent("Review", "Review the draft")',
        'publishArtifact({ key: "report", title: "Final", content: result })',
        'return "Report ready"',
      ].join('\n'),
      host: {
        runAgent: async () => ({ result: '# Final', agentId: 'reviewer' }),
        onProgress: (snapshot) => progress.push(snapshot),
        onCheckpoint: (snapshot) => checkpoints.push(snapshot),
      },
    })

    expect(run.status, run.error).toBe('completed')
    expect(run.artifacts?.[0]?.versions.map(({ content }) => content)).toEqual(['# Draft', '# Final'])
    expect(progress.find(({ artifacts }) => artifacts?.length)?.artifacts?.[0]?.versions).toHaveLength(1)
    expect(checkpoints.find(({ artifacts }) => artifacts?.length)?.artifacts?.[0]?.versions).toHaveLength(1)
    expect(checkpoints.at(-1)?.artifacts).toEqual(run.artifacts)
  })
})
