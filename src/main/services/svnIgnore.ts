import type { SvnChangeItem, SvnStatusResult } from '../../shared/types'

// SVN reports working copy paths with '/' separators. Match whole path segments only.
function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

export class SvnIgnore {
  private readonly keys: Set<string>
  private readonly parents = new Set<string>()

  constructor(readonly paths: string[]) {
    this.keys = new Set(paths.map(pathKey))
    for (const key of this.keys) {
      this.parents.add('.')
      for (let i = key.indexOf('/'); i >= 0; i = key.indexOf('/', i + 1)) {
        this.parents.add(key.slice(0, i))
      }
    }
  }

  matches(path: string): boolean {
    const key = pathKey(path)
    if (this.keys.has(key)) return true
    for (let i = key.indexOf('/'); i >= 0; i = key.indexOf('/', i + 1)) {
      if (this.keys.has(key.slice(0, i))) return true
    }
    return false
  }

  filter(status: SvnStatusResult): SvnStatusResult {
    const visible = (item: SvnChangeItem) => item.conflicted || !this.matches(item.path)
    const changes = status.changes.filter(visible)
    const unversioned = status.unversioned.filter(visible)
    return {
      ...status, changes, unversioned,
      ignoredPaths: this.paths,
      totalChanges: changes.length + unversioned.length
    }
  }

  // Only accept current SVN entries, so stale selections and path aliases cannot bypass rules.
  checkTargets(status: SvnStatusResult, paths: string[], operation: 'add' | 'commit'): boolean {
    const entries = new Map([...status.changes, ...status.unversioned].map((item) => [item.path, item]))
    let shallow = false
    for (const path of paths) {
      const item = entries.get(path)
      if (!item || item.conflicted || this.matches(path)) {
        throw new Error(`「${path}」已忽略、存在冲突或状态已变化，请刷新 SVN 变更`)
      }
      if (!this.parents.has(pathKey(path))) continue
      // Directory deletes and copies can affect descendants even with --depth empty.
      if (operation === 'add' || item.unversioned || item.deleted || item.copied || item.status === 'R') {
        throw new Error(`「${path}」包含已忽略的路径，请取消勾选该目录或先取消忽略`)
      }
      shallow = true
    }
    return shallow
  }
}
