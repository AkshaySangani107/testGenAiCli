# TestGenAI CLI

Autonomous AI-powered Jest unit test generator for **NestJS & TypeScript**.

Parses TypeScript AST dependencies locally, generates Jest `*.spec.ts` files via the TestGenAI backend, evaluates quality + coverage gaps, and expands untested methods and error branches automatically.

## Installation

```bash
npm install -g @akshay_sangani/testgenai
```

Or run without installing globally:

```bash
npx @akshay_sangani/testgenai --help
```

## Quick Start

### 1. Authenticate (GitHub or Google)

```bash
testgenai login
```

Opens your browser via RFC 8628 Device Authorization Flow. Tokens are stored in your OS keychain (with `0600` `~/.testgenai/credentials.json` fallback) and refreshed automatically.

### 2. Generate Unit Tests

```bash
# Single service file
testgenai src/users/users.service.ts

# Expand an existing .spec.ts to close coverage gaps
testgenai src/users/users.service.ts --expand --min-coverage 85

# Preview without writing files
testgenai src/users/users.service.ts --dry-run

# Batch mode (directory or glob)
testgenai src/ --batch --only-missing --concurrency 2
```

## CLI Commands

| Command | Description |
|---|---|
| `testgenai login [--no-browser]` | Sign in with GitHub or Google via browser |
| `testgenai logout` | Revoke active session and clear stored credentials |
| `testgenai whoami` | Display signed-in account, provider, role, and daily quota |
| `testgenai sessions` | List active device sessions |
| `testgenai sessions revoke <sessionId>` | Revoke a specific session |
| `testgenai token create <name>` | Create a Personal Access Token (`tgai_pat_...`) for CI/CD |
| `testgenai token list` | List active Personal Access Tokens |
| `testgenai token revoke <tokenId>` | Revoke a Personal Access Token |
| `testgenai dataset stats` | View collected dataset statistics |
| `testgenai dataset export` | Export training pairs (`chatml` or `alpaca` JSONL) |

## Key Options

- `-b, --batch`: Run across a directory or glob pattern
- `-m, --only-missing`: Skip files that already have a `.spec.ts` file
- `-c, --concurrency <number>`: Concurrent files in batch mode (default: `1`)
- `-C, --min-coverage <number>`: Target minimum coverage % (default: `75`)
- `-e, --expand`: Run coverage-gap expansion
- `-o, --output <dir>`: Write specs to a custom directory
- `-d, --dry-run`: Print generated test code without writing to disk
- `-y, --yes`: Overwrite existing `.spec.ts` files without prompting
- `-u, --url <url>`: Override backend URL (defaults to production API)

## CI / Headless Usage

Create a Personal Access Token locally:

```bash
testgenai token create github-actions
```

Then set it in your CI environment:

```bash
export TESTGENAI_API_KEY=tgai_pat_...
testgenai "src/**/*.service.ts" --batch --yes
```
