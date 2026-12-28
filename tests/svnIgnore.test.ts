import { execFileSync, spawnSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { pathToFileURL } from 'url'
import { afterEach, describe, expect, it } from 'vitest'
import { ProjectStore } from '../src/main/services/projectStore'
import { SvnIgnore } from '../src/main/services/svnIgnore'
import { parseSvnStatusXml } from '../src/main/services/svnService'
import { SyncOrchestrator } from '../src/main/services/syncOrchestrator'
import { DEFAULT_SYNC_CONFIG, type SvnStatusResult } from '../src/shared/types'

const cipher = { encrypt: (s: string) => s, decrypt: (s: string) => s }
const tempDirs: string[] = []
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svn-ignore-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const hasSvn = ['svn', 'svnadmin'].every(
  (cmd) => spawnSync(cmd, ['--version', '--quiet'], { windowsHide: true }).status === 0
)

describe('local SVN ignores', () => {
  it('matches whole path segments, keeps conflicts visible and protects recursive targets', () => {
    const status: SvnStatusResult = {
      ...parseSvnStatusXml(`
        <entry path="."><wc-status item="normal" props="modified"/></entry>
        <entry path="tmp/x"><wc-status item="modified"/></entry>
        <entry path="tmp/y"><wc-status item="normal" props="conflicted"/></entry>
        <entry path="tmp2/x"><wc-status item="modified"/></entry>
        <entry path="new"><wc-status item="unversioned"/></entry>
        <entry path="gone"><wc-status item="deleted"/></entry>
      `),
      isWorkingCopy: true, svnAvailable: true, branchLabel: 'trunk', totalChanges: 6
    }
    const rules = new SvnIgnore(['tmp', 'new/hidden', 'gone/hidden'])
    const filtered = rules.filter(status)
    expect(filtered.changes.map((item) => item.path)).toEqual(['.', 'tmp/y', 'tmp2/x', 'gone'])
    expect(filtered.totalChanges).toBe(5)
    expect(filtered.hasConflicts).toBe(true)
    expect(rules.checkTargets(status, ['.'], 'commit')).toBe(true)
    expect(() => rules.checkTargets(status, ['tmp/y'], 'commit')).toThrow()
    expect(() => rules.checkTargets(status, ['new'], 'add')).toThrow()
    expect(() => rules.checkTargets(status, ['gone'], 'commit')).toThrow()
  })

  it('keeps rules local to a project and its directory across restarts and edits', () => {
    const dir = tempDir()
    const store = new ProjectStore(dir, cipher)
    const input = {
      name: 'local', localPath: tempDir(), remotePath: '',
      sftp: { protocol: 'svn', host: '', port: 0, username: '', authType: 'password' },
      sync: { ...DEFAULT_SYNC_CONFIG }
    } as const
    const project = store.saveProject(input)
    store.setSvnIgnoredPaths(project.id, ['local.ini'])
    store.saveProject({ ...project, name: 'renamed' })
    const reopened = new ProjectStore(dir, cipher)
    expect(reopened.getSvnIgnoredPaths(project.id)).toEqual(['local.ini'])
    expect(reopened.getProjectPublic(project.id)).not.toHaveProperty('svnIgnoredPaths')
    expect(reopened.getSvnIgnoredPaths(reopened.saveProject(input).id)).toEqual([])
    reopened.saveProject({ ...project, localPath: tempDir() })
    expect(reopened.getSvnIgnoredPaths(project.id)).toEqual([])
  })

  it.runIf(hasSvn)('excludes ignored files from SVN add, parent commits and change uploads until restored', async () => {
    const repo = tempDir()
    execFileSync('svnadmin', ['create', repo], { windowsHide: true })
    const store = new ProjectStore(tempDir(), cipher)
    const sync = new SyncOrchestrator(store)
    const wc = tempDir()
    const svn = (...args: string[]) => execFileSync('svn', ['--non-interactive', ...args], {
      cwd: wc, encoding: 'utf8', windowsHide: true
    })
    try {
      const { id } = sync.saveProject({
        name: 'test', localPath: wc, remotePath: tempDir(),
        sftp: { protocol: 'smb', host: '', port: 0, username: '', authType: 'password' },
        sync: { ...DEFAULT_SYNC_CONFIG, autoWatch: false }
      })
      await sync.svnCheckout(id, pathToFileURL(repo).href)
      fs.mkdirSync(path.join(wc, 'src'))
      const tracked = 'src/config@dev.txt'
      const scratch = 'temp file.txt'
      fs.writeFileSync(path.join(wc, tracked), 'original')
      await sync.svnCommit(id, 'initial', ['src'])
      fs.writeFileSync(path.join(wc, tracked), 'private')
      fs.writeFileSync(path.join(wc, scratch), 'scratch')
      const paths = [tracked, scratch]
      await expect(sync.svnSetIgnored(id, [tracked, '../escape'], true)).rejects.toThrow()
      expect(store.getSvnIgnoredPaths(id)).toEqual([])
      const result = await sync.svnSetIgnored(id, paths, true)
      expect(result.totalChanges).toBe(0)
      expect(result.ignoredPaths).toEqual(paths)
      expect((await sync.svnStatus(id)).totalChanges).toBe(0)
      expect(await sync.svnUploadChangesToSftp(id)).toEqual({ queuedCount: 0 })
      await expect(sync.svnAdd(id, [scratch])).rejects.toThrow(/忽略/)
      await expect(sync.svnCommit(id, 'stale', paths)).rejects.toThrow(/忽略/)
      await expect(sync.svnCommit(id, 'empty', [])).rejects.toThrow()
      svn('propset', 'test:flag', 'yes', 'src')
      fs.mkdirSync(path.join(wc, 'new'))
      fs.writeFileSync(path.join(wc, 'new', 'file.txt'), 'ok')
      await sync.svnCommit(id, 'properties and new files', ['src', 'new'])
      expect(svn('cat', '-r', 'BASE', tracked + '@')).toBe('original')
      expect(svn('cat', '-r', 'BASE', 'new/file.txt')).toBe('ok')
      expect(fs.readFileSync(path.join(wc, tracked), 'utf8')).toBe('private')
      expect((await sync.svnStatus(id)).totalChanges).toBe(0)
      fs.unlinkSync(path.join(wc, scratch))
      expect((await sync.svnStatus(id)).ignoredPaths).toEqual(paths)
      const restored = await sync.svnSetIgnored(id, paths, false)
      expect(restored.changes.map((item) => item.path)).toEqual([tracked])
      expect(restored.ignoredPaths).toEqual([])
      await sync.svnCommit(id, 'restored', [tracked])
      expect(svn('cat', '-r', 'BASE', tracked + '@')).toBe('private')
    } finally {
      await sync.shutdown()
    }
  })
})
