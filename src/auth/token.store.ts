import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

export interface StoredCredentials {
    backendUrl: string
    accessToken: string
    refreshToken: string
    sessionId: string
    user: {
        id: string
        login: string
        email: string | null
        provider: 'github' | 'google'
        role: 'user' | 'admin'
    }
    updatedAt: string
}

interface KeyringEntryLike {
    getPassword(): string | null
    setPassword(password: string): void
    deletePassword(): boolean
}

interface KeyringModuleLike {
    Entry: new (service: string, user: string) => KeyringEntryLike
}

const KEYRING_SERVICE = 'testgenai-cli'
const CONFIG_DIR = path.join(os.homedir(), '.testgenai')
const CREDENTIALS_FILE = path.join(CONFIG_DIR, 'credentials.json')
const REFRESH_LOCK_FILE = path.join(CONFIG_DIR, 'refresh.lock')
const LOCK_STALE_MS = 15000

function normalizeUrl(url: string): string {
    return url.trim().replace(/\/+$/, '')
}

function ensureConfigDir(): void {
    if (!fs.existsSync(CONFIG_DIR)) {
        fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 })
    }
}

function getKeyringEntry(backendUrl: string): KeyringEntryLike | null {
    try {
        // Dynamically loaded so SSH/headless environments without libsecret fall back cleanly
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const mod = require('@napi-rs/keyring') as KeyringModuleLike
        return new mod.Entry(KEYRING_SERVICE, normalizeUrl(backendUrl))
    } catch {
        return null
    }
}

function readCredentialsFile(): Record<string, StoredCredentials> {
    try {
        if (!fs.existsSync(CREDENTIALS_FILE)) {
            return {}
        }
        const raw = fs.readFileSync(CREDENTIALS_FILE, 'utf8')
        return JSON.parse(raw) as Record<string, StoredCredentials>
    } catch {
        return {}
    }
}

function writeCredentialsFile(data: Record<string, StoredCredentials>): void {
    ensureConfigDir()
    fs.writeFileSync(CREDENTIALS_FILE, JSON.stringify(data, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
    })
    try {
        fs.chmodSync(CREDENTIALS_FILE, 0o600)
    } catch {
        // Ignore on platforms without POSIX chmod
    }
}

export function loadCredentials(backendUrl: string): StoredCredentials | null {
    const key = normalizeUrl(backendUrl)
    const entry = getKeyringEntry(key)
    if (entry) {
        try {
            const secret = entry.getPassword()
            if (secret) {
                return JSON.parse(secret) as StoredCredentials
            }
        } catch {
            // Fall through to 0600 file fallback
        }
    }

    const fileMap = readCredentialsFile()
    return fileMap[key] ?? null
}

export function saveCredentials(creds: StoredCredentials): void {
    const key = normalizeUrl(creds.backendUrl)
    const normalized: StoredCredentials = { ...creds, backendUrl: key }
    const serialized = JSON.stringify(normalized)

    const entry = getKeyringEntry(key)
    let savedInKeyring = false
    if (entry) {
        try {
            entry.setPassword(serialized)
            savedInKeyring = true
        } catch {
            savedInKeyring = false
        }
    }

    const fileMap = readCredentialsFile()
    if (!savedInKeyring) {
        fileMap[key] = normalized
        writeCredentialsFile(fileMap)
    } else if (fileMap[key]) {
        delete fileMap[key]
        writeCredentialsFile(fileMap)
    }
}

export function clearCredentials(backendUrl: string): void {
    const key = normalizeUrl(backendUrl)
    const entry = getKeyringEntry(key)
    if (entry) {
        try {
            entry.deletePassword()
        } catch {
            // Ignore keyring errors on cleanup
        }
    }

    const fileMap = readCredentialsFile()
    if (fileMap[key]) {
        delete fileMap[key]
        writeCredentialsFile(fileMap)
    }
}

/**
 * Acquires an exclusive cross-process file lock around refresh token rotation
 * so parallel CLI invocations do not race against the same refresh token.
 */
export async function withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
    ensureConfigDir()
    const deadline = Date.now() + LOCK_STALE_MS

    while (true) {
        try {
            const fd = fs.openSync(REFRESH_LOCK_FILE, 'wx', 0o600)
            fs.writeSync(fd, `${process.pid}:${Date.now()}`)
            fs.closeSync(fd)
            break
        } catch (err: unknown) {
            const code = (err as { code?: string }).code
            if (code !== 'EEXIST') {
                return fn()
            }

            try {
                const stat = fs.statSync(REFRESH_LOCK_FILE)
                if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
                    fs.unlinkSync(REFRESH_LOCK_FILE)
                    continue
                }
            } catch {
                continue
            }

            if (Date.now() >= deadline) {
                break
            }
            await new Promise((resolve) => setTimeout(resolve, 100))
        }
    }

    try {
        return await fn()
    } finally {
        try {
            if (fs.existsSync(REFRESH_LOCK_FILE)) {
                fs.unlinkSync(REFRESH_LOCK_FILE)
            }
        } catch {
            // Ignore lock removal error
        }
    }
}
