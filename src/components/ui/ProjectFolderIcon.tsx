import { Folder, FolderOpen, Folders, type LucideProps } from 'lucide-react'

/** 对齐 ZCode ProjectFolderIcon：多源目录用 Folders，单源按展开状态切换 FolderOpen/Folder */
export function ProjectFolderIcon({ rootCount, open = false, ...props }: LucideProps & { rootCount: number; open?: boolean }) {
  const Icon = rootCount > 1 ? Folders : open ? FolderOpen : Folder
  return <Icon {...props} />
}
