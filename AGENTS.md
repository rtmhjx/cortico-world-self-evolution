# AGENTS.md

Release checklist for this Cortico World extension (`cortico-world-self-evolution`, World ID `workspace`).
Reference specifications: [docs/worlds.md](https://github.com/Pal-AI-Lab/Cortico/blob/main/docs/worlds.md), [docs/extensions.md](https://github.com/Pal-AI-Lab/Cortico/blob/main/docs/extensions.md), and [Pal-AI-Lab/Cortina](https://github.com/Pal-AI-Lab/Cortina).

- [ ] **Zero third-party dependencies**: keep `dependencies`, `devDependencies`, and `optionalDependencies` empty; `src/**` may only import `node:*` built-in modules and relative `./` / `../` paths.
- [ ] **Contract version**: `cortico.api` equals the current `world` contract version (`6`).
- [ ] **Self-description**: after changing tools, event types, `summary` strings, or `ENV_PROMPT.md`, run `node scripts/describe.mjs` (or `pnpm describe:extension <dir>` from a Cortico checkout). Verify `cortico.describe` points to `describe.json` and `files` includes `describe.json`, `ENV_PROMPT.md`, `CHANGELOG.md`, `skills`, and `assets`.
- [ ] **Tool parity**. Declare all tools in `describe.tools`. Default runtime tools must match the five local entries. With `books: true`, the runtime must also expose `workspace_books`. Run `checkDescribe` for both configurations with zero warnings. With books disabled, verify that the model receives neither the books tool nor a books prompt and that no books credentials are read or requests sent.
- [ ] **Declarative WebUI**: `webUi(language)` provides `lamps`, `badges`, `config` (`owner: "world:workspace"`, every schema property under `worlds.workspace.` with a matching key in `defaults()`), and `promptDocs` (`role: "envPrompt"` with `vars` matching `ENV_PROMPT.md`).
- [ ] **Tags**: `cortico.tags` lists every applicable tag from [TAGS.md](https://github.com/Pal-AI-Lab/cortico-extensions/blob/main/TAGS.md), including warning tags (`unsafe`).
- [ ] **`CHANGELOG.md`**: includes a `## [<version>]` section for the version in `package.json`, and `CHANGELOG.md` is listed in `package.json` `files`.
- [ ] **Verification**: `TINA_WORKSPACE_ISOLATE_SCOPE=0 node --test`, Cortico `dryMountWorld` / `checkDescribe`, and `npm pack --dry-run` all pass with 0 failures and 0 warnings.
