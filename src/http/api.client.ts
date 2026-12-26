import axios, { AxiosError, AxiosInstance, InternalAxiosRequestConfig } from 'axios'
import {
    loadCredentials,
    saveCredentials,
    StoredCredentials,
    withRefreshLock,
} from '../auth/token.store'

interface RetryableRequestConfig extends InternalAxiosRequestConfig {
    _retriedAfterRefresh?: boolean
}

interface RefreshApiResponse {
    access_token: string
    refresh_token: string
    user: StoredCredentials['user']
    session: {
        id: string
    }
}

const inFlightRefreshes = new Map<string, Promise<string | null>>()

function normalizeBaseUrl(url: string): string {
    return url.trim().replace(/\/+$/, '')
}

function getActiveBearerToken(apiUrl: string): string | null {
    const ciPat = process.env.TESTGENAI_API_KEY?.trim()
    if (ciPat) return ciPat

    const envToken = process.env.TESTGENAI_AUTH_TOKEN?.trim()
    if (envToken) return envToken

    const stored = loadCredentials(apiUrl)
    return stored?.accessToken ?? null
}

async function performSingleFlightRefresh(apiUrl: string): Promise<string | null> {
    const key = normalizeBaseUrl(apiUrl)
    const existing = inFlightRefreshes.get(key)
    if (existing) {
        return existing
    }

    const promise = withRefreshLock(async () => {
        const current = loadCredentials(key)
        if (!current?.refreshToken) {
            return null
        }

        const res = await axios.post<RefreshApiResponse>(
            `${key}/auth/refresh`,
            { refresh_token: current.refreshToken },
            { timeout: 30000 }
        )

        const nextCreds: StoredCredentials = {
            backendUrl: key,
            accessToken: res.data.access_token,
            refreshToken: res.data.refresh_token,
            sessionId: res.data.session?.id || current.sessionId,
            user: res.data.user || current.user,
            updatedAt: new Date().toISOString(),
        }
        saveCredentials(nextCreds)
        return nextCreds.accessToken
    }).finally(() => {
        inFlightRefreshes.delete(key)
    })

    inFlightRefreshes.set(key, promise)
    return promise
}

export function createApiClient(apiUrl: string): AxiosInstance {
    const baseURL = normalizeBaseUrl(apiUrl)
    const client = axios.create({ baseURL })

    client.interceptors.request.use((config: InternalAxiosRequestConfig) => {
        const token = getActiveBearerToken(baseURL)
        if (token) {
            config.headers.Authorization = `Bearer ${token}`
        }
        return config
    })

    client.interceptors.response.use(
        (response) => response,
        async (error: AxiosError) => {
            const original = error.config as RetryableRequestConfig | undefined
            if (
                error.response?.status !== 401 ||
                !original ||
                original._retriedAfterRefresh ||
                process.env.TESTGENAI_API_KEY
            ) {
                throw error
            }

            const beforeToken = getActiveBearerToken(baseURL)
            original._retriedAfterRefresh = true

            try {
                const newToken = await performSingleFlightRefresh(baseURL)
                if (!newToken && !beforeToken) {
                    throw new Error(
                        'Authentication required. Run "testgenai login" first.'
                    )
                }
                const effectiveToken = newToken || getActiveBearerToken(baseURL)
                if (!effectiveToken) {
                    throw new Error(
                        'Session expired. Please run "testgenai login" again.'
                    )
                }
                original.headers.Authorization = `Bearer ${effectiveToken}`
                return await client.request(original)
            } catch (refreshErr: unknown) {
                if (refreshErr instanceof AxiosError && refreshErr.response?.status === 401) {
                    throw new Error(
                        'Session expired or revoked. Please run "testgenai login" again.'
                    )
                }
                throw refreshErr
            }
        }
    )

    return client
}
