# ImpactScope

Local-first dependency, impact, and slicing analysis for VS Code - C, C++, Python, Java,
JavaScript, and TypeScript.

ImpactScope builds a real dependency graph from your project, stores it in a native C++ graph
engine, and shows it in an interactive Cytoscape view. Highlight a function and ask what depends on
it, follow dependency paths, or compute forward/backward slices over data and control dependencies.
A separate dashboard reports dependency metrics, architecture health, static optimization findings,
measured coding conventions, and an optional, consent-gated AI assistant. Nothing is uploaded and
your code is never executed.

## Why

- See **direct vs indirect** change impact, each with an explanatory dependency path.
- **Explain** why an element is in the result instead of returning an opaque list.
- Separate **slices** (data/control flow closure) from ordinary **traversal**.
- Surface **unresolved** calls and analysis limits instead of hiding them.
- Quantify coupling and **architecture health** with a published, reproducible formula.
- Keep everything **local and offline**.

> ImpactScope reports static _potential_ impact. It is not a runtime guarantee.

## Features

- **24 commands**, editor/explorer context menus, and a status bar entry.
- Graph filters by edge type, language, node kind, and text search.
- Details panel with incoming/outgoing relationships, confidence, and source locations.
- Impact summary with direct/indirect groups, per-node explanations, confidence split, affected
  tests, and a static risk level with reasons and methodology.
- Forward/backward slice, dependency/dependent traversal, and bounded path panels.
- Click a node or relation to open its source location.
- Light, dark, and high-contrast themes; loading, empty, error, and notice states.
- Workspace-trust aware; strict webview CSP; analysis is fully local. Network access exists only in
  the optional AI provider, after configuration and per-request consent.
- **Dashboard** with seven tabs: Overview, Architecture Health, Optimization Center, Coding
  Intelligence, AI Assistant, Analysis History, and Settings. The interactive graph remains a
  separate webview ("Dependency Explorer") opened by **Open Dependency Graph**.
- **Architecture health**: fan-in/out, Ca/Ce, instability, cycles/SCC, and a published weighted
  score (cycles 0.35, coupling 0.25, depth 0.20, concentration 0.20) with evidence-backed risks.
- **Optimization findings** from nine static rules, with evidence, assumptions and trade-offs;
  two rules (TypeScript array membership in a loop, C++ large pass-by-value) support safe apply
  with a stale-edit check.
- **Coding patterns** measured from the AST (naming conventions per symbol class), confidence
  tiers (strong/moderate), and Git-log contributor metadata only — never identity inference.
- **Optional AI assistant**: off by default; requires a configured OpenAI-compatible provider and
  explicit per-request consent; output is validated against analysis evidence.
- **Incremental reuse**: an unchanged project (mtime/size signature plus settings) reuses the
  previous graph instead of re-parsing.

## Quick start (VSIX)

```sh
code --install-extension impactscope-0.2.0.vsix
```

Open a folder, then run **ImpactScope: Analyze Project** from the command palette. The bundled
engine currently targets `win32-x64`; on other platforms build the engine first (below).

## Build from source

Requirements:

- Node.js 20+ and npm
- CMake 3.20+ and a C++17 compiler (MinGW/MSVC/Clang) with Ninja recommended
- Python 3.8+ on PATH for Python projects (or set `IMPACTSCOPE_PYTHON`)

```sh
npm install
npm run setup          # dependencies, native engine, doctor checks
npm run build          # compile TS, copy assets, build native engine
npm test               # CTest + unit + integration
npm run package        # -> impactscope-0.2.0.vsix
```

Launch the extension with `F5` → **Run ImpactScope (java-basic fixture)** (requires the
`.vscode/launch.json` in this repo).

## Commands

| Command                                                   | Description                                          |
| --------------------------------------------------------- | ---------------------------------------------------- |
| ImpactScope: Analyze Project                              | Analyze a folder/file root and open the graph        |
| ImpactScope: Analyze Selected Element                     | Resolve the symbol under the cursor and focus it     |
| ImpactScope: Find Dependencies of Selected Element        | Outgoing dependency closure                          |
| ImpactScope: Find Dependents of Selected Element          | Reverse dependency closure                           |
| ImpactScope: Analyze Change Impact of Selected Element    | Direct + indirect potential impact with explanations |
| ImpactScope: Generate Forward Slice from Selected Element | Data/control dependents closure                      |
| ImpactScope: Generate Backward Slice to Selected Element  | Data/control dependency closure                      |
| ImpactScope: Refresh Analysis                             | Re-run analysis for the current root                 |
| ImpactScope: Open Dependency Graph                        | Show the current graph (Dependency Explorer)         |
| ImpactScope: Open Dashboard                               | Open the tabbed dashboard (Overview)                 |
| ImpactScope: Open Architecture Health                     | Dashboard tab: metrics, health score, risks          |
| ImpactScope: Open Optimization Center                     | Dashboard tab: static optimization findings          |
| ImpactScope: Open Coding Intelligence                     | Dashboard tab: measured coding patterns              |
| ImpactScope: Open AI Assistant                            | Dashboard tab: consent-gated AI Q&A                  |
| ImpactScope: Open Analysis History                        | Dashboard tab: recent analyses                       |
| ImpactScope: Open ImpactScope Settings                    | Dashboard tab: effective settings and AI status      |
| ImpactScope: Scan for Optimizations                       | Run the optimization rules and open the report       |
| ImpactScope: Analyze Repository Coding Patterns           | Build the naming profile (cached)                    |
| ImpactScope: Refresh Coding Profile                       | Force a profile recomputation                        |
| ImpactScope: View Coding Profile                          | Inspect a measured pattern and its evidence          |
| ImpactScope: Generate Context-Aware Suggestion            | Suggest an identifier name from measured conventions |
| ImpactScope: Find Similar Implementations                 | Name-similarity search over analyzed elements        |
| ImpactScope: Configure AI Provider                        | Store endpoint/model and an API key in SecretStorage |
| ImpactScope: Show Analysis Log                            | Open the output channel                              |

## Settings

| Setting                     | Default               | Meaning                                                   |
| --------------------------- | --------------------- | --------------------------------------------------------- |
| `impactscope.enginePath`    | `""`                  | Explicit engine executable; empty uses the bundled engine |
| `impactscope.maxFiles`      | `400`                 | Discovery limit                                           |
| `impactscope.maxGraphNodes` | `4000`                | Merged graph node budget                                  |
| `impactscope.impactDepth`   | `6`                   | Default impact/traversal depth                            |
| `impactscope.excludeGlobs`  | common build/VCS dirs | Discovery exclusions                                      |
| `impactscope.ai.provider`   | `disabled`            | `disabled` or `openai-compatible`                         |
| `impactscope.ai.baseUrl`    | `""`                  | OpenAI-compatible base URL (no credentials)               |
| `impactscope.ai.model`      | `""`                  | Model identifier for the configured endpoint              |

Environment: `IMPACTSCOPE_ENGINE_PATH` overrides engine discovery; `IMPACTSCOPE_PYTHON` selects the
Python interpreter; `IMPACTSCOPE_AI_KEY` is only a fallback when SecretStorage holds no key. The AI
API key is stored in VS Code SecretStorage, never in settings.

## Architecture

```
VS Code commands → AnalysisController → AnalysisOrchestrator (adapters) → EngineClient
        │                                                                   ↓ JSON over stdin/stdout
        ├─ metrics / optimization / profile / AI services          native engine → ImpactGraph.hpp
        │                                                                   ↓ host messages
        ├─ GraphPanel → media/main.js + Cytoscape.js
        └─ DashboardPanel → media/dashboard.js (seven tabs)
```

- The extension never executes analyzed programs; Python is parsed with `ast`, not imported.
- All graph algorithms live in `native/include/ImpactGraph.hpp`; the engine is a protocol adapter.
- See `ARCHITECTURE.md`, `UPDATED_ARCHITECTURE.md`, and `docs/TECHNICAL.md`.

## Testing and performance

- `npm test`: CTest 2/2, unit 57/57 (13 suites), integration 65/65 (9 suites) — last verified
  2026-12-07. Fixtures live in `fixtures/` (six languages).
- `npm run doctor` checks the toolchain and bundled engine; `npm run validate` checks repository
  invariants.
- `npm run bench`: measured fixture and 5,000-node/15,000-edge engine timings. See
  `TESTING_STRATEGY.md` for the machine and results.
- Real VS Code extension-host UI behavior is verified manually; automated tests use a stubbed host.

## Documentation

- User guide: `docs/USER_GUIDE.md`
- Technical documentation: `docs/TECHNICAL.md`
- Library API (`ImpactGraph.hpp`): `docs/LIBRARY.md`
- Engine JSON protocol: `docs/PROTOCOL.md`
- Demo projects: `docs/DEMOS.md`
- Known issues: `KNOWN_ISSUES.md`
- Completion report: `docs/COMPLETION_REPORT.md`
- Testing strategy: `TESTING_STRATEGY.md`
- Decisions (D-01…D-19): `DECISIONS.md`
- Teaching deep dives: `IMPACTGRAPH_DEEP_DIVE.md` (library + engine) and
  `IMPACTSCOPE_PROJECT_DEEP_DIVE.md` (whole product)

These files ship with the source repository; the packaged extension contains only the runtime
assets.

## Limitations

Static analysis only; coarse data/control dependencies (no SSA, no points-to analysis); syntax-level
C/C++/Java analysis; Python requires an interpreter; cross-language/external calls remain unresolved
externals; path search is bounded and reports truncation; the coding profile describes measured
conventions, not a verdict or a person. See `KNOWN_ISSUES.md`.

## Security

Analysis is local. No source code is transmitted. The extension does not execute analyzed code and
refuses to run in untrusted workspaces. Webview content uses a per-load nonce and local resources
only. AI is opt-in: the provider must be configured, the API key lives in SecretStorage, and every
request requires explicit consent flags (source snippets, symbols, and question text each have
their own toggle, all off by default).
