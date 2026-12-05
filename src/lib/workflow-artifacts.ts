export type WorkflowArtifactFormat = 'text' | 'markdown'

export interface WorkflowArtifactInput {
  key: string
  title?: string
  format?: WorkflowArtifactFormat
  content: string
}

export interface WorkflowArtifactVersion {
  version: number
  title: string
  format: WorkflowArtifactFormat
  content: string
  createdAt: number
}

export interface WorkflowArtifact {
  key: string
  versions: WorkflowArtifactVersion[]
}

export const WORKFLOW_ARTIFACT_LIMITS = {
  artifacts: 32,
  versions: 16,
  title: 160,
  versionBytes: 64 * 1024,
  runBytes: 512 * 1024,
} as const

const artifactKey = /^[A-Za-z0-9_.-]{1,64}$/
const encoder = new TextEncoder()

/** Copy on publish so an existing progress snapshot keeps its previous versions. */
export function publishWorkflowArtifact(
  artifacts: readonly WorkflowArtifact[],
  input: unknown,
  now = Date.now(),
): WorkflowArtifact[] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Provide an artifact object with a key and text content')
  }
  const { key, title, format, content } = input as Partial<WorkflowArtifactInput>
  if (typeof key !== 'string' || !artifactKey.test(key)) {
    throw new Error('Artifact keys must have 1 to 64 ASCII letters, digits, dots, underscores, or hyphens')
  }
  if (title !== undefined && (typeof title !== 'string' || title.length > WORKFLOW_ARTIFACT_LIMITS.title)) {
    throw new Error('Artifact titles must be at most 160 characters')
  }
  if (format !== undefined && format !== 'text' && format !== 'markdown') {
    throw new Error('Artifact format must be text or markdown')
  }
  if (typeof content !== 'string') throw new Error('Artifact content must be a string')
  if (content.length > WORKFLOW_ARTIFACT_LIMITS.versionBytes) throw new Error('Artifact version exceeds 64 KiB')
  const size = encoder.encode(content).byteLength
  if (size > WORKFLOW_ARTIFACT_LIMITS.versionBytes) throw new Error('Artifact version exceeds 64 KiB')

  const index = artifacts.findIndex((artifact) => artifact.key === key)
  const current = artifacts[index]
  if (!current && artifacts.length >= WORKFLOW_ARTIFACT_LIMITS.artifacts) {
    throw new Error('This workflow already has 32 artifacts')
  }
  if (current && current.versions.length >= WORKFLOW_ARTIFACT_LIMITS.versions) {
    throw new Error('This artifact already has 16 versions')
  }

  let runSize = size
  for (const artifact of artifacts) {
    for (const version of artifact.versions) runSize += encoder.encode(version.content).byteLength
  }
  if (runSize > WORKFLOW_ARTIFACT_LIMITS.runBytes) throw new Error('Workflow artifacts exceed 512 KiB')

  const previous = current?.versions.at(-1)
  const version: WorkflowArtifactVersion = {
    version: (previous?.version ?? 0) + 1,
    title: title?.trim() || previous?.title || key,
    format: format ?? previous?.format ?? 'text',
    content,
    createdAt: now,
  }
  const result = [...artifacts]
  const next = { key, versions: [...(current?.versions ?? []), version] }
  if (current) result[index] = next
  else result.push(next)
  return result
}
