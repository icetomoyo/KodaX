# Contributing to KodaX / InfCodeX

Thank you for your interest in contributing to KodaX / InfCodeX.

> Historical naming note: the repository and CLI still use the `KodaX` / `kodax` names in many places, while some product-facing materials use `InfCodeX`.

## Development Environment Setup

### Prerequisites

- **Node.js** >= 22.4.0
- **npm** (npm workspaces)
- **TypeScript** >= 5.7.0 (root uses 5.9.x)

### Installation

```bash
# Clone the repository
git clone https://github.com/icetomoyo/KodaX.git
cd KodaX

# Install dependencies
npm install

# Build the project
npm run build:packages
npm run build

# Link for global CLI access
npm link
```

## Available Scripts

<!-- AUTO-GENERATED -->
| Command | Description |
|---------|-------------|
| `npm run build` | Compile TypeScript to JavaScript |
| `npm run build:packages` | Build all workspace packages |
| `npm run dev` | Run development mode with tsx |
| `npm run dev:cli` | Run CLI in development mode with tsx |
| `npm start` | Run the compiled CLI |
| `npm test` | Run the complete local deterministic suite with Vitest |
| `npm run test:changed` | Run tests related to uncommitted changes |
| `npm run test:fast` | Run focused unit tests for the edit loop |
| `npm run test:unit` | Run the remaining deterministic unit tests |
| `npm run test:contract` | Run deterministic Agent contract tests |
| `npm run test:system` | Run subprocess, daemon, storage, and repository tests |
| `npm run test:integration` | Run opt-in real-provider integration tests |
| `npm run test:full` | Run fast, unit, contract, and system tiers in sequence |
| `npm run test:watch` | Run tests in watch mode |
| `npm run clean` | Remove dist/ directory |
| `npm run clean:packages` | Clean all workspace packages |
<!-- /AUTO-GENERATED -->

## Testing

KodaX / InfCodeX uses **Vitest** for testing.

### Running Tests

```bash
# Fast feedback while editing
npm run test:changed
npm run test:fast

# Run every local deterministic tier before release
npm run test:full

# Run tests in watch mode
npm run test:watch

# Run specific test file
npm test tests/kodax_core.test.ts

# Run tests with coverage
npm test -- --coverage
```

### Writing Tests

- Follow the TDD methodology: write tests first (RED), implement (GREEN), refactor
- Place test files next to source files: `packages/*/src/**/*.test.ts`
- Use descriptive test names
- Aim for 80%+ coverage

## Code Style

- **TypeScript** strict mode enabled
- **Functional, immutable patterns** preferred
- **Cohesive files**: At about 800 lines, review the module's responsibilities. Keep a workflow together when splitting it would scatter the state and decisions needed to understand a change. Extract a responsibility when it has a clear interface and can be tested independently. For hot paths, check the cost of additional calls, copying and I/O.
- **Small functions**: < 50 lines preferred
- **No deep nesting**: Maximum 4 levels

## Project Structure

KodaX / InfCodeX uses a **monorepo architecture** with npm workspaces:

```
KodaX/
├── packages/
│   ├── llm/                 # @kodax-ai/llm - Independent LLM abstraction layer
│   │   └── providers/       # 16 built-in provider aliases + custom registry
│   │
│   ├── agent/               # @kodax-ai/agent - Generic Agent framework
│   │   ├── capabilities/    # Inline MCP + Skills systems
│   │   ├── session-lineage/ # Branchable session tree
│   │   ├── tracing/         # Observability primitives
│   │   └── workflow/        # Domain-neutral workflow runtime
│   │
│   ├── coding/              # @kodax-ai/coding - Coding Agent (tools + prompts)
│   │   ├── tools/           # Tool definitions and execution helpers
│   │   └── repo-intelligence/ # Repointel protocol integration
│   │
│   ├── host/                # @kodax-ai/host - Host engine, kodax/2 protocol, transports, sandbox & storage
│   │
│   ├── repl/                # @kodax-ai/repl - Interactive terminal UI
│   │   ├── ui/              # Ink/React components
│   │   └── interactive/     # Commands, REPL logic
│   │
│   └── artifacts/           # @kodax-ai/artifacts - Optional Artifact SDK workspace
│
├── src/
│   └── kodax_cli.ts         # Main CLI entry point
│
├── benchmark/               # Eval harness and datasets
└── package.json             # Root workspace config
```

## Pull Request Workflow

1. Create a feature branch from your target integration branch
2. Write tests first (TDD)
3. Implement the feature
4. Ensure all tests pass
5. Submit PR with clear description

## Commit Message Format

```
<type>: <description>

[optional body]
```

Types: `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `perf`, `ci`
