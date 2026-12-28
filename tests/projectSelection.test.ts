/// <reference path="../src/preload/index.d.ts" />
import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_SYNC_CONFIG, type ProjectConfig } from '../src/shared/types'
import { useAppStore } from '../src/renderer/src/store/useAppStore'

const project: ProjectConfig = {
  id: 'current', name: 'project', localPath: '/wc', remotePath: '',
  sftp: { protocol: 'git', host: '', username: '', port: 0, authType: 'password' },
  sync: { ...DEFAULT_SYNC_CONFIG }, createdAt: '', updatedAt: ''
}
const svnProject: ProjectConfig = {
  ...project, sftp: { ...project.sftp, protocol: 'svn' }
}

afterEach(() => {
  vi.unstubAllGlobals()
  useAppStore.setState(useAppStore.getInitialState(), true)
})

async function saveProject(next: ProjectConfig) {
  vi.stubGlobal('window', {
    sftpApi: {
      saveProject: async () => next,
      listProjects: async () => [next],
      getLogs: async () => [],
      getQueue: async () => [],
      getFileBadges: async () => ({})
    }
  })
  useAppStore.setState({
    selectedProjectId: project.id,
    projects: [project],
    activeView: 'editor',
    activeEditorPathByProject: { current: 'file.txt' },
    refreshGitStatus: async () => null,
    refreshSvnStatus: async () => null,
    showToast: vi.fn()
  })
  await useAppStore.getState().saveProject(next)
  return useAppStore.getState()
}

it('preserves the editor across mode changes in the same directory', async () => {
  const state = await saveProject(svnProject)
  expect(state.activeView).toBe('editor')
  expect(state.activeEditorPathByProject.current).toBe('file.txt')
})

it('drops the previous file and SVN selection when the project root changes', async () => {
  useAppStore.setState({
    svnStatusByProject: {
      current: {
        isWorkingCopy: true, svnAvailable: true, branchLabel: 'old',
        changes: [], unversioned: [], totalChanges: 0, hasConflicts: false
      }
    }
  })
  const state = await saveProject({ ...svnProject, localPath: '/other' })
  expect(state.activeView).toBe('svn')
  expect(state.activeEditorPathByProject.current).toBeUndefined()
  expect(state.svnStatusByProject.current).toBeUndefined()
})
