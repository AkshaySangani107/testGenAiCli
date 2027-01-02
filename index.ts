#!/usr/bin/env node
import { Command } from 'commander'
import chalk from 'chalk'
import ora from 'ora'
import * as fs from 'fs'
import * as path from 'path'
import * as inquirer from 'inquirer'
import axios from 'axios'
import * as dotenv from 'dotenv'
import { runGenerationLoop } from './src/generation/generation.runner'
import { discoverTargetFiles } from './src/batch/file.finder'
import { runBatch, findProjectRoot } from './src/batch/batch.runner'
import { showDatasetStats, exportDatasetFiles } from './src/dataset/dataset.cli'
import {
    createPatCommand,
    listPatsCommand,
    listSessionsCommand,
    loginCommand,
    logoutCommand,
    revokePatCommand,
    revokeSessionCommand,
    whoamiCommand,
} from './src/auth/auth.cli'
import { loadCredentials } from './src/auth/token.store'

dotenv.config({ path: path.resolve(__dirname, '../.env') })
dotenv.config()

const DEFAULT_BACKEND_URL = process.env.BACKEND_URL || 'https://testgenai-backend-1439.onrender.com'

interface GlobalOptions {
    output?: string
    dryRun?: boolean
    url: string
    yes?: boolean
    batch?: boolean
    onlyMissing?: boolean
    concurrency?: string
    minCoverage?: string
    expand?: boolean
}

const program = new Command()

function resolveBackendUrl(cmd: Command): string {
    return cmd.optsWithGlobals<GlobalOptions>().url || DEFAULT_BACKEND_URL
}

program
    .name('testgenai')
    .description('AI-powered test generator for TypeScript')
    .version('1.0.1')
    .option('-u, --url <url>', 'Backend URL', DEFAULT_BACKEND_URL)

program
    .command('login')
    .description('Authenticate CLI with GitHub or Google via browser device flow')
    .option('--no-browser', 'Do not open browser automatically')
    .action(async (opts: { browser?: boolean }, cmd: Command) => {
        await loginCommand(resolveBackendUrl(cmd), {
            noBrowser: opts.browser === false,
        })
    })

program
    .command('logout')
    .description('Revoke current CLI session and remove stored tokens')
    .action(async (_opts: Record<string, unknown>, cmd: Command) => {
        await logoutCommand(resolveBackendUrl(cmd))
    })

program
    .command('whoami')
    .description('Show currently authenticated user and quota information')
    .action(async (_opts: Record<string, unknown>, cmd: Command) => {
        await whoamiCommand(resolveBackendUrl(cmd))
    })

const sessionsCmd = program
    .command('sessions')
    .description('List or revoke active device sessions')

sessionsCmd
    .command('list', { isDefault: true })
    .description('List active sessions')
    .action(async (_opts: Record<string, unknown>, cmd: Command) => {
        await listSessionsCommand(resolveBackendUrl(cmd))
    })

sessionsCmd
    .command('revoke <sessionId>')
    .description('Revoke a specific session ID')
    .action(async (sessionId: string, _opts: Record<string, unknown>, cmd: Command) => {
        await revokeSessionCommand(resolveBackendUrl(cmd), sessionId)
    })

const tokenCmd = program
    .command('token')
    .description('Manage Personal Access Tokens for headless CI/CD')

tokenCmd
    .command('create <name>')
    .description('Create a new Personal Access Token')
    .action(async (name: string, _opts: Record<string, unknown>, cmd: Command) => {
        await createPatCommand(resolveBackendUrl(cmd), name)
    })

tokenCmd
    .command('list')
    .description('List active Personal Access Tokens')
    .action(async (_opts: Record<string, unknown>, cmd: Command) => {
        await listPatsCommand(resolveBackendUrl(cmd))
    })

tokenCmd
    .command('revoke <tokenId>')
    .description('Revoke a Personal Access Token')
    .action(async (tokenId: string, _opts: Record<string, unknown>, cmd: Command) => {
        await revokePatCommand(resolveBackendUrl(cmd), tokenId)
    })

const datasetCmd = program
    .command('dataset')
    .description('Manage fine-tuning dataset pairs and export training JSONL')

datasetCmd
    .command('stats')
    .description('Display statistics of collected training pairs')
    .action(async (_opts: Record<string, unknown>, cmd: Command) => {
        await showDatasetStats(resolveBackendUrl(cmd))
    })

datasetCmd
    .command('export')
    .description('Export verified dataset pairs into ChatML or Alpaca JSONL for training')
    .option('-o, --output <dir>', 'Output directory for exported JSONL files', './dataset')
    .option('-f, --format <format>', 'Export format (chatml or alpaca)', 'chatml')
    .option('-s, --min-score <score>', 'Minimum evaluation score threshold (default: 65)', '65')
    .option('--split <split>', 'Split to export (all, train, val, or test)', 'all')
    .option('--first-pass-only', 'Only export pairs that passed on Attempt 1')
    .action(async (opts: { output: string; format: 'chatml' | 'alpaca'; minScore: string; split?: 'all' | 'train' | 'val' | 'test'; firstPassOnly?: boolean }, cmd: Command) => {
        await exportDatasetFiles({
            url: resolveBackendUrl(cmd),
            output: opts.output,
            format: opts.format,
            minScore: parseInt(opts.minScore, 10) || 65,
            split: opts.split,
            firstPassOnly: opts.firstPassOnly,
        })
    })

program
    .argument('[target]', 'File, directory, or glob pattern to generate tests for (e.g. src/user.service.ts, src/, or "**/*.service.ts")')
    .option('-b, --batch', 'Run in batch mode for directories or wildcard patterns')
    .option('-m, --only-missing', 'In batch mode, only generate tests for services that do not have a .spec.ts file')
    .option('-c, --concurrency <number>', 'Number of files to process concurrently in batch mode', '1')
    .option('-C, --min-coverage <number>', 'Target minimum code coverage percentage (default: 75)')
    .option('-e, --expand', 'Perform smart test expansion to cover missing methods and error branches')
    .option('-o, --output <dir>', 'Output directory for generated tests')
    .option('-d, --dry-run', 'Print generated tests without writing files')
    .option('-y, --yes', 'Automatically overwrite existing test files without prompting')
    .action(async (target: string | undefined, options: GlobalOptions) => {
        if (!target) {
            program.help()
            return
        }

        // ── Step 1: Health check (allows up to 45s for cold-start wakeups) ──
        const healthSpinner = ora('Connecting to TestGenAI backend...').start()
        try {
            await axios.get(`${options.url}/health`, { timeout: 45000 })
            healthSpinner.stop()
        } catch {
            healthSpinner.stop()
            console.log(chalk.red(`❌ Backend is offline (${options.url})`))
            console.log(chalk.gray('Start backend with: npm run start:dev'))
            process.exit(1)
        }

        const hasAuth =
            Boolean(process.env.TESTGENAI_API_KEY?.trim()) ||
            Boolean(process.env.TESTGENAI_AUTH_TOKEN?.trim()) ||
            Boolean(loadCredentials(options.url)?.accessToken)
        if (!hasAuth) {
            console.log(chalk.red('❌ Authentication required.'))
            console.log(chalk.gray(`Run: testgenai login -u ${options.url}`))
            process.exit(1)
        }

        const resolvedTarget = path.resolve(process.cwd(), target)
        const isDirectory = fs.existsSync(resolvedTarget) && fs.statSync(resolvedTarget).isDirectory()
        const isGlobPattern = target.includes('*') || target.includes('{')
        const shouldRunBatch = options.batch || isDirectory || isGlobPattern

        // ═════════════════════════════════════════════════════
        // BATCH MODE
        // ═════════════════════════════════════════════════════
        if (shouldRunBatch) {
            const rootDir = isDirectory ? resolvedTarget : process.cwd()
            const searchPattern = isDirectory ? undefined : target

            const files = discoverTargetFiles({
                rootDir,
                pattern: searchPattern,
                onlyMissing: options.onlyMissing,
            })

            if (files.length === 0) {
                console.log(chalk.yellow(`\n⚠️  No eligible TypeScript service files found matching: ${target}`))
                if (options.onlyMissing) {
                    console.log(chalk.gray('All matched files already have corresponding .spec.ts test files.'))
                }
                process.exit(0)
            }

            const projectRoot = findProjectRoot(files[0]) || process.cwd()
            const concurrencyNumber = Math.max(1, parseInt(options.concurrency || '1', 10) || 1)

            console.log(chalk.blue(`\n📂 Discovered ${files.length} file(s) for batch generation:`))
            files.forEach((f) => console.log(chalk.gray(`  • ${path.relative(process.cwd(), f)}`)))

            const minCoverageNumber = options.minCoverage
                ? parseInt(options.minCoverage, 10) || 75
                : 75

            await runBatch({
                files,
                projectRoot,
                apiUrl: options.url,
                outputDir: options.output,
                dryRun: options.dryRun,
                yes: options.yes,
                concurrency: concurrencyNumber,
                minCoverage: minCoverageNumber,
            })
            return
        }

        // ═════════════════════════════════════════════════════
        // SINGLE FILE MODE
        // ═════════════════════════════════════════════════════
        const filePath = resolvedTarget

        if (!fs.existsSync(filePath)) {
            console.log(chalk.red(`❌ File not found: ${filePath}`))
            process.exit(1)
        }

        if (!filePath.endsWith('.ts')) {
            console.log(chalk.red('❌ Only .ts files are supported'))
            process.exit(1)
        }

        const projectRoot = findProjectRoot(filePath)
        if (!projectRoot) {
            console.log(chalk.red('❌ Could not find project root (tsconfig.json)'))
            process.exit(1)
        }

        console.log(chalk.blue(`\n🔍 Analyzing: ${path.basename(filePath)}`))
        console.log(chalk.gray(`📁 Project root: ${projectRoot}\n`))

        const spinner = ora('Generating tests (attempt 1)...').start()
        const minCoverageTarget = options.minCoverage
            ? parseInt(options.minCoverage, 10) || 75
            : 75

        try {
            const result = await runGenerationLoop({
                sourceFilePath: filePath,
                projectRoot,
                apiUrl: options.url,
                minCoverage: minCoverageTarget,
                expandOnly: options.expand,
                onAttempt: (attempt, score, statusMsg) => {
                    if (statusMsg) {
                        spinner.text = chalk.cyan(statusMsg)
                    } else if (attempt > 1) {
                        spinner.text = `Improving tests (attempt ${attempt}, score: ${score}/80)...`
                    }
                },
            })

            spinner.stop()

            if (result.accepted) {
                console.log(chalk.green(`✅ Tests accepted on attempt ${result.attempts}`))
            } else {
                console.log(chalk.yellow(`⚠️  Max attempts reached — using best result`))
            }

            console.log(chalk.gray(`📊 Score: ${result.score}/${result.maxScore}`))
            if (result.coverageReport) {
                const cov = result.coverageReport
                const statusColor = cov.meetsThreshold ? chalk.green : chalk.yellow
                console.log(
                    statusColor(`🎯 Coverage: ${cov.overallCoveragePct}% (Methods: ${cov.methodCoveragePct}%, Branches: ${cov.branchCoveragePct}%)`)
                )
                if (cov.uncoveredMethods.length > 0) {
                    console.log(chalk.yellow(`⚠️  Untested methods: ${cov.uncoveredMethods.join(', ')}`))
                }
            }
            console.log(chalk.gray(`🔄 Attempts: ${result.attempts}`))

            if (options.dryRun) {
                console.log(chalk.yellow('\n--- Dry Run Output ---\n'))
                console.log(result.specContent)
                console.log(chalk.yellow('\n----------------------\n'))
                return
            }

            const parsed = path.parse(filePath)
            let targetDir = parsed.dir

            if (options.output) {
                targetDir = path.resolve(process.cwd(), options.output)
                if (!fs.existsSync(targetDir)) {
                    fs.mkdirSync(targetDir, { recursive: true })
                }
            }

            const specPath = path.join(targetDir, `${parsed.name}.spec${parsed.ext}`)

            if (fs.existsSync(specPath) && !options.yes) {
                const answers = await inquirer.prompt<{ overwrite: boolean }>([
                    {
                        type: 'confirm',
                        name: 'overwrite',
                        message: `${specPath} already exists. Overwrite?`,
                        default: false,
                    },
                ])
                if (!answers.overwrite) {
                    console.log(chalk.yellow('Skipped.'))
                    process.exit(0)
                }
            }

            fs.writeFileSync(specPath, result.specContent, 'utf8')
            console.log(chalk.blue(`\n📄 Written to: ${specPath}`))

            if (!result.accepted) {
                console.log(
                    chalk.yellow('\n⚠️  Score below threshold. Tests may need manual fixes for:')
                )
                console.log(chalk.gray('   - Custom DTO property names'))
                console.log(chalk.gray('   - Internal import paths'))
                console.log(chalk.gray('   - Custom repository method names'))
            }
        } catch (error: unknown) {
            spinner.fail(chalk.red('Generation failed'))
            const errMsg = error instanceof Error ? error.message : String(error)
            console.log(chalk.red(errMsg))
            process.exit(1)
        }
    })

program.parse()