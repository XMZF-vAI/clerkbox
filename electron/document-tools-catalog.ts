/**
 * 文档工具目录（**纯数据**，维护者只改这里）。
 *
 * 每个工具 = 一条目录项：系统探测方式 + 若干固定版本的官方构建。
 * 官方构建必须同时给出：版本、os/arch、https 来源、许可、sha256、签名声明、大小上限、
 * 归档内入口路径 —— 缺任何一项 document-tools-manifest.ts 的校验都会拒绝整份目录。
 *
 * `builds: []` 不是偷懒：表示「本仓库没有可验证的官方构建」，界面会如实显示
 * 「此平台无受支持构建」，下载/更新按钮不出现。宁可空着，也不要填一个看起来合理
 * 却没人核对过的地址或校验和 —— 那等于把校验做成摆设。
 */
import type { DocumentToolCatalog } from '../src/types/document-tools'

export const DOCUMENT_TOOLS_CATALOG: DocumentToolCatalog = {
  schemaVersion: 1,
  catalogVersion: '2026-12-05',
  // 官方签名公钥表：builds[].signature.publicKeyId 指向这里。
  // 目前没有任何上游提供可离线校验的签名，所以是空的；scheme='none' 的构建只靠 sha256。
  signatureKeys: {},
  tools: [
    {
      id: 'pandoc',
      name: 'Pandoc',
      summary: 'Markdown to DOCX conversion engine used by the docx skill.',
      homepage: 'https://pandoc.org',
      license: 'GPL-2.0-or-later',
      system: {
        commands: ['pandoc'],
        versionArgs: ['--version'],
        knownPaths: [
          'C:\\Program Files\\Pandoc\\pandoc.exe',
          'C:\\Users\\Public\\pandoc\\pandoc.exe',
          '/usr/local/bin/pandoc',
          '/opt/homebrew/bin/pandoc',
        ],
      },
      builds: [],
    },
    {
      id: 'libreoffice',
      name: 'LibreOffice',
      summary: 'Headless soffice used for XLSX formula recalculation and DOCX previews.',
      homepage: 'https://www.libreoffice.org',
      license: 'MPL-2.0',
      system: {
        commands: ['soffice', 'libreoffice'],
        versionArgs: ['--version'],
        knownPaths: [
          'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
          'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe',
          '/Applications/LibreOffice.app/Contents/MacOS/soffice',
          '/usr/bin/soffice',
          '/usr/lib/libreoffice/program/soffice',
        ],
      },
      builds: [],
    },
    {
      id: 'poppler',
      name: 'Poppler',
      summary: 'pdftoppm / pdftotext used for PDF rendering and text extraction.',
      homepage: 'https://poppler.freedesktop.org',
      license: 'GPL-2.0-or-later',
      system: {
        commands: ['pdftoppm', 'pdftotext'],
        versionArgs: ['-v'],
        knownPaths: [
          'C:\\Program Files\\poppler\\Library\\bin\\pdftoppm.exe',
          '/usr/bin/pdftoppm',
          '/opt/homebrew/bin/pdftoppm',
        ],
      },
      builds: [],
    },
  ],
}
