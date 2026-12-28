import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import {
  DEFAULT_SYNC_CONFIG,
  defaultPort,
  isLocalOnlyProtocol,
  isNetworkProtocol,
  isTransferProtocol,
  sameLogin,
  type AppSettings,
  type ProjectConfig,
  type ProjectInput,
  type SftpConnectionConfig
} from '../../shared/types'
import { normalizeRemotePath, normalizeSmbPath } from './pathUtils'

export interface SecretCipher {
  encrypt(plain: string): string
  decrypt(cipher: string): string
}

interface StoredProjectRecord extends Omit<ProjectConfig, 'sftp'> {
  svnIgnoredPaths?: string[]
  sftp: Omit<SftpConnectionConfig, 'secret' | 'hasSecret'> & {
    encryptedSecret?: string
  }
}

interface StoreFileSchema {
  version: number
  settings: AppSettings
  projects: StoredProjectRecord[]
}

const DEFAULT_SETTINGS: AppSettings = {
  minimizeToTray: true,
  autoLaunch: false,
  notifyOnError: true,
  linkPaneNavigation: true,
  theme: 'light',
  markdownImageDirMode: 'relative-assets',
  markdownCustomImageDir: 'assets/images',
  markdownImageNamePattern: '{YYYY}{MM}{DD}{HH}{mm}{ss}-{rand6}'
}

export class ProjectStore {
  private filePath: string
  private cipher: SecretCipher
  private data: StoreFileSchema

  constructor(storageDir: string, cipher: SecretCipher) {
    this.filePath = path.join(storageDir, 'sftp-autosync-config.json')
    this.cipher = cipher
    this.data = this.load()
  }

  private load(): StoreFileSchema {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8')
        const parsed = JSON.parse(raw) as Partial<StoreFileSchema>
        return {
          version: parsed.version ?? 1,
          settings: { ...DEFAULT_SETTINGS, ...(parsed.settings ?? {}) },
          projects: Array.isArray(parsed.projects) ? parsed.projects : []
        }
      }
    } catch {
      // Fallback to empty config if corrupted
    }
    return {
      version: 1,
      settings: { ...DEFAULT_SETTINGS },
      projects: []
    }
  }

  private persist(): void {
    const dir = path.dirname(this.filePath)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
    const tmpPath = `${this.filePath}.tmp`
    fs.writeFileSync(tmpPath, JSON.stringify(this.data, null, 2), 'utf8')
    fs.renameSync(tmpPath, this.filePath)
  }

  private toPublicProject(record: StoredProjectRecord): ProjectConfig {
    const { svnIgnoredPaths: _localRules, ...project } = record
    return {
      ...project,
      sftp: {
        protocol: record.sftp.protocol ?? 'sftp',
        host: record.sftp.host,
        port: record.sftp.port,
        username: record.sftp.username,
        authType: record.sftp.authType,
        privateKeyPath: record.sftp.privateKeyPath,
        hasSecret: Boolean(record.sftp.encryptedSecret)
      },
      sync: {
        ...DEFAULT_SYNC_CONFIG,
        ...record.sync,
        ignorePatterns: Array.isArray(record.sync?.ignorePatterns)
          ? record.sync.ignorePatterns
          : [...DEFAULT_SYNC_CONFIG.ignorePatterns]
      }
    }
  }

  public listProjects(): ProjectConfig[] {
    return this.data.projects.map((p) => this.toPublicProject(p))
  }

  public getProjectPublic(id: string): ProjectConfig | undefined {
    const rec = this.data.projects.find((p) => p.id === id)
    return rec ? this.toPublicProject(rec) : undefined
  }

  public getProjectWithSecret(id: string): ProjectConfig | undefined {
    const rec = this.data.projects.find((p) => p.id === id)
    if (!rec) return undefined
    let decryptedSecret: string | undefined
    if (rec.sftp.encryptedSecret) {
      try {
        decryptedSecret = this.cipher.decrypt(rec.sftp.encryptedSecret)
      } catch {
        decryptedSecret = undefined
      }
    }
    const project = this.toPublicProject(rec)
    project.sftp.secret = decryptedSecret
    return project
  }

  public saveProject(input: ProjectInput): ProjectConfig {
    const now = new Date().toISOString()
    const existingIdx = input.id
      ? this.data.projects.findIndex((p) => p.id === input.id)
      : -1
    const existing = existingIdx >= 0 ? this.data.projects[existingIdx] : undefined

    const protocol = input.sftp.protocol ?? 'sftp'
    if (!isTransferProtocol(protocol)) {
      throw new Error('不支持的传输协议')
    }
    if (protocol === 'ftp' && input.sftp.authType !== 'password') {
      throw new Error('FTP 仅支持用户名和密码登录')
    }
    const isNet = isNetworkProtocol(protocol)
    let encryptedSecret = isNet && existing && sameLogin(existing.sftp, input.sftp)
      ? existing.sftp.encryptedSecret
      : undefined
    if (isNet && typeof input.sftp.secret === 'string' && input.sftp.secret.length > 0) {
      encryptedSecret = this.cipher.encrypt(input.sftp.secret)
    } else if (!isNet || input.sftp.hasSecret === false) {
      encryptedSecret = undefined
    }

    const isLocal = isLocalOnlyProtocol(protocol)
    const normalizedRemotePath = isLocal
      ? ''
      : protocol === 'smb'
        ? normalizeSmbPath(input.remotePath)
        : normalizeRemotePath(input.remotePath)

    const requestedPath = path.resolve(input.localPath.trim())
    // Keep the working copy identity stable for case-only edits on Windows.
    const sameDirectory = existing && path.relative(existing.localPath, requestedPath) === ''
    const localPath = sameDirectory ? existing.localPath : requestedPath
    const record: StoredProjectRecord = {
      id: existing?.id ?? input.id ?? crypto.randomUUID(),
      name: input.name.trim(),
      localPath,
      svnIgnoredPaths: sameDirectory ? existing.svnIgnoredPaths : undefined,
      remotePath: normalizedRemotePath,
      sftp: {
        protocol,
        host: isNet ? input.sftp.host.trim() : '',
        port: isNet ? Number(input.sftp.port) || defaultPort(protocol) : 0,
        username: isNet ? input.sftp.username.trim() : '',
        authType: isNet ? input.sftp.authType : 'password',
        privateKeyPath: isNet && input.sftp.authType === 'privateKey'
          ? input.sftp.privateKeyPath?.trim() || undefined
          : undefined,
        encryptedSecret
      },
      sync: {
        ...DEFAULT_SYNC_CONFIG,
        ...input.sync,
        autoWatch: !isLocal && Boolean(input.sync.autoWatch),
        autoConnectOnStartup: !isLocal && Boolean(input.sync.autoConnectOnStartup),
        deleteRemote: !isLocal && Boolean(input.sync.deleteRemote),
        debounceMs: Math.max(100, Number(input.sync.debounceMs) || 350),
        concurrency: protocol === 'ftp' ? 1 : Math.min(10, Math.max(1, Number(input.sync.concurrency) || 3)),
        burstThreshold: Math.max(10, Number(input.sync.burstThreshold) || 50)
      },
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    }

    if (existingIdx >= 0) {
      this.data.projects[existingIdx] = record
    } else {
      this.data.projects.push(record)
    }

    this.persist()
    return this.toPublicProject(record)
  }

  public getSvnIgnoredPaths(id: string): string[] {
    const paths = this.data.projects.find((p) => p.id === id)?.svnIgnoredPaths
    return Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p.length > 0) : []
  }

  public setSvnIgnoredPaths(id: string, paths: string[]): void {
    const record = this.data.projects.find((p) => p.id === id)
    if (!record) throw new Error('项目不存在')
    const previous = record.svnIgnoredPaths
    record.svnIgnoredPaths = paths.length ? [...paths] : undefined
    try {
      this.persist()
    } catch (err) {
      record.svnIgnoredPaths = previous
      throw err
    }
  }

  public deleteProject(id: string): boolean {
    const before = this.data.projects.length
    this.data.projects = this.data.projects.filter((p) => p.id !== id)
    if (this.data.projects.length !== before) {
      this.persist()
      return true
    }
    return false
  }

  public getSettings(): AppSettings {
    return { ...this.data.settings }
  }

  public saveSettings(patch: Partial<AppSettings>): AppSettings {
    this.data.settings = { ...this.data.settings, ...patch }
    this.persist()
    return { ...this.data.settings }
  }
}
