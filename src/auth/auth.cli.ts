import axios, { AxiosError } from 'axios'
import chalk from 'chalk'
import { exec } from 'child_process'
import * as os from 'os'
import ora from 'ora'
import { createApiClient } from '../http/api.client'
import {
    clearCredentials,
    loadCredentials,
    saveCredentials,
    StoredCredentials,
} from './token.store'

interface DeviceCodeResponse {
    device_code: string
    user_code: string
    verification_uri: string
    verification_uri_complete: string
    expires_in: number
    interval: number
}

interface DeviceTokenResponse {
    access_token: string
    refresh_token: string
    user: StoredCredentials['user']
    session: {
        id: string
        clientType: string
        deviceLabel: string
    }
}

interface SessionSummary {
    id: string
    clientType: string
    deviceLabel: string
    createdAt: string
    lastUsedAt: string
    expiresAt: string
    isCurrent: boolean
}

interface PatSummary {
    id: string
    name: string
    tokenPrefix: string
    lastUsedAt: string | null
    createdAt: string
}

function openBrowser(url: string): void {
    const platform = process.platform
    const cmd =
        platform === 'darwin'
            ? `open "${url}"`
            : platform === 'win32'
              ? `start "" "${url}"`
              : `xdg-open "${url}"`

    exec(cmd, () => {
        // Non-fatal if running in headless SSH/WSL without GUI
    })
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function loginCommand(
    apiUrl: string,
    options: { noBrowser?: boolean }
): Promise<void> {
    const baseUrl = apiUrl.trim().replace(/\/+$/, '')
    const spinner = ora('Initiating device authorization...').start()

    let deviceData: DeviceCodeResponse
    try {
        const res = await axios.post<DeviceCodeResponse>(
            `${baseUrl}/auth/device/code`,
            {
                client_type: 'cli',
                device_label: os.hostname(),
            },
            { timeout: 60000 }
        )
        deviceData = res.data
        spinner.stop()
    } catch (error: unknown) {
        spinner.fail(chalk.red('Failed to start device login'))
        const msg = error instanceof Error ? error.message : String(error)
        console.error(chalk.red(msg))
        process.exit(1)
    }

    console.log('')
    console.log(chalk.bold.cyan('🔐 TestGenAI Browser Login'))
    console.log(chalk.gray('──────────────────────────────────────────────────'))
    console.log(`  Open URL:  ${chalk.underline.blue(deviceData.verification_uri)}`)
    console.log(`  Your Code: ${chalk.bold.yellow(deviceData.user_code)}`)
    console.log(chalk.gray('──────────────────────────────────────────────────'))

    if (!options.noBrowser) {
        openBrowser(deviceData.verification_uri_complete || deviceData.verification_uri)
        console.log(chalk.gray('Opened browser automatically. Complete sign-in and click Approve.'))
    } else {
        console.log(chalk.gray('Open the URL above on any browser and enter your code.'))
    }

    const pollSpinner = ora('Waiting for browser approval...').start()
    const deadline = Date.now() + deviceData.expires_in * 1000
    let intervalSec = deviceData.interval || 5

    while (Date.now() < deadline) {
        await sleep(intervalSec * 1000)

        try {
            const tokenRes = await axios.post<DeviceTokenResponse>(
                `${baseUrl}/auth/device/token`,
                { device_code: deviceData.device_code },
                { timeout: 30000 }
            )

            const creds: StoredCredentials = {
                backendUrl: baseUrl,
                accessToken: tokenRes.data.access_token,
                refreshToken: tokenRes.data.refresh_token,
                sessionId: tokenRes.data.session.id,
                user: tokenRes.data.user,
                updatedAt: new Date().toISOString(),
            }
            saveCredentials(creds)

            pollSpinner.succeed(
                chalk.green(
                    `Logged in as ${chalk.bold(creds.user.login)} (${creds.user.provider})`
                )
            )
            return
        } catch (err: unknown) {
            if (err instanceof AxiosError && err.response?.data) {
                const body = err.response.data as {
                    error?: string
                    interval?: number
                }
                if (body.error === 'authorization_pending') {
                    continue
                }
                if (body.error === 'slow_down') {
                    intervalSec = body.interval || intervalSec + 5
                    continue
                }
                if (body.error === 'access_denied') {
                    pollSpinner.fail(chalk.red('Authorization was denied in the browser.'))
                    process.exit(1)
                }
                if (body.error === 'expired_token') {
                    pollSpinner.fail(chalk.red('Device code expired. Run "testgenai login" again.'))
                    process.exit(1)
                }
            }
            pollSpinner.fail(chalk.red('Login polling failed.'))
            const msg = err instanceof Error ? err.message : String(err)
            console.error(chalk.red(msg))
            process.exit(1)
        }
    }

    pollSpinner.fail(chalk.red('Device code timed out. Run "testgenai login" again.'))
    process.exit(1)
}

export async function logoutCommand(apiUrl: string): Promise<void> {
    const baseUrl = apiUrl.trim().replace(/\/+$/, '')
    const creds = loadCredentials(baseUrl)

    if (creds) {
        try {
            const client = createApiClient(baseUrl)
            await client.post('/auth/logout')
        } catch {
            // Always clear local credentials even if backend session already expired
        }
        clearCredentials(baseUrl)
    }

    console.log(chalk.green(`✅ Logged out from ${baseUrl}`))
}

export async function whoamiCommand(apiUrl: string): Promise<void> {
    const baseUrl = apiUrl.trim().replace(/\/+$/, '')
    const client = createApiClient(baseUrl)
    try {
        const res = await client.get<{
            id: string
            login: string
            email: string | null
            provider: string
            role: string
            dailyRequestLimit: number
            sessionId: string
        }>('/auth/me')
        const u = res.data
        console.log(chalk.bold.cyan('\n👤 Active TestGenAI Session'))
        console.log(chalk.gray('────────────────────────────────────────'))
        console.log(`  User:     ${chalk.bold.green(u.login)} (${u.provider})`)
        if (u.email) console.log(`  Email:    ${u.email}`)
        console.log(`  Role:     ${u.role}`)
        console.log(`  Quota:    ${u.dailyRequestLimit} req/day`)
        console.log(`  Backend:  ${baseUrl}`)
        console.log(`  Session:  ${u.sessionId}\n`)
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error(chalk.red(`❌ Not authenticated: ${msg}`))
        console.log(chalk.gray('Run "testgenai login" to sign in.'))
        process.exit(1)
    }
}

export async function listSessionsCommand(apiUrl: string): Promise<void> {
    const client = createApiClient(apiUrl)
    const res = await client.get<SessionSummary[]>('/auth/sessions')
    console.log(chalk.bold.cyan('\n💻 Active Sessions'))
    console.log(chalk.gray('────────────────────────────────────────────────────────────'))
    for (const s of res.data) {
        const tag = s.isCurrent ? chalk.green(' [CURRENT]') : ''
        console.log(`  ${chalk.bold(s.id)} — ${s.clientType.toUpperCase()} (${s.deviceLabel})${tag}`)
        console.log(chalk.gray(`    Last used: ${s.lastUsedAt} | Expires: ${s.expiresAt}`))
    }
    console.log('')
}

export async function revokeSessionCommand(apiUrl: string, id: string): Promise<void> {
    const client = createApiClient(apiUrl)
    await client.delete(`/auth/sessions/${encodeURIComponent(id)}`)
    console.log(chalk.green(`✅ Revoked session ${id}`))
}

export async function createPatCommand(apiUrl: string, name: string): Promise<void> {
    const client = createApiClient(apiUrl)
    const res = await client.post<{
        id: string
        name: string
        token: string
        tokenPrefix: string
    }>('/auth/tokens', { name })
    console.log(chalk.green('\n✅ Created Personal Access Token (copy now — shown once):'))
    console.log(chalk.bold.yellow(`  ${res.data.token}\n`))
    console.log(chalk.gray('Use in CI/CD via: export TESTGENAI_API_KEY=<token>\n'))
}

export async function listPatsCommand(apiUrl: string): Promise<void> {
    const client = createApiClient(apiUrl)
    const res = await client.get<PatSummary[]>('/auth/tokens')
    console.log(chalk.bold.cyan('\n🔑 Personal Access Tokens'))
    for (const t of res.data) {
        console.log(`  ${chalk.bold(t.id)} — ${t.name} (${t.tokenPrefix}...)`)
    }
    console.log('')
}

export async function revokePatCommand(apiUrl: string, id: string): Promise<void> {
    const client = createApiClient(apiUrl)
    await client.delete(`/auth/tokens/${encodeURIComponent(id)}`)
    console.log(chalk.green(`✅ Revoked token ${id}`))
}
