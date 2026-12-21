# User-defined decision providers

Use `/typesafe provider add my-server` in interactive Pi. Paste **one provider object**, for example the value of `my-server` in [providers.example.json](../examples/providers.example.json). For manual configuration, merge the example's `providers` entries into `~/.pi/agent/pi-typesafe/providers.json` (or `$PI_CODING_AGENT_DIR/pi-typesafe/providers.json` with an absolute agent directory). Back up an existing file before editing. Never paste a secret into the editor. Project configuration is ignored.

## Select and verify

```text
/typesafe providers
/typesafe provider use my-server my-model-v1
/typesafe status
/typesafe login
/typesafe models
/typesafe model ~Vendor/Other:free
/typesafe test
/typesafe playground
/typesafe enable
/typesafe disable
/typesafe logout
```

- Use a dedicated environment variable per provider, or use interactive login to store an owner-only key. The environment takes precedence. For Magpie, configure the systemone protocol with the exact base URL, path, model ID, and gateway credential supplied by your Magpie operator. Never send an upstream provider key to a proxy.
- A provider with no default requires an explicit model in `provider use <alias> <id>`. For reserved model names use `model use status` or `model use download`. The original Warden commands remain available.
- Use `PI_TYPESAFE_BACKEND` and `PI_TYPESAFE_MODEL` to select the initial route. Manual selections last until reload. Re-select after editing the file. Each switch disables agent calls until interactive confirmation. Custom routes require explicit enablement even with `PI_TYPESAFE_ENABLED=1`. A changed target cannot reuse a stored key. Use logout before removing or changing an entry.
- The optional `models` object lists exact IDs. `stateFormat` defaults to `native`. Set `trajectory` on models that require a message history. Plain text becomes a single user message. Ordinary JSON becomes its text content. Existing message histories are preserved.
- Optional `modelsPath`, `modelsField` and `modelsIdField` describe a GET returning a list such as `{"data":[{"id":"example"}]}`. Set `modelsVerifyKey: true` only when that endpoint authenticates the key. Otherwise login submits a small, potentially billable evaluation. A missing list or an unlisted ID does not prevent a manual test.
- Model lists, sample IDs and `:free` suffixes do not establish access, capability or price. Check workspace policies and account eligibility. Test and playground may cost money. There is no automatic fallback. The ledger uses estimates where actual cost is missing.
- Only HTTPS origins and loopback HTTP are accepted. Paths start with a single slash and have no query or fragment. Custom requests reject redirects. Use unique aliases and key variables separate from built-ins.

## Choose a protocol

| Protocol | Endpoint example | Mapping |
| --- | --- | --- |
| `systemone` | `/v1/systemone`, `/typesafe/v1/systemone` | Canonical state and keyed questions, including compatible Magpie and self-hosted gateways |
| `openrouter-decisions` | [OpenRouter](https://openrouter.ai/docs/guides/features/decisions) `/api/v1/decisions` | Keyed decisions and reported usage cost |
| `vercel-decisions` | [Vercel](https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-decisions) `/v1/decisions` | Input, named predicate, choice and score questions, array answers |

The built-in `openrouter` alias uses `/api/v1/decisions` and keeps its Jev model mapping. For a new protocol implement request encoding and response decoding in `src/protocols.ts`, register the protocol in `src/backends.ts` and add offline fixtures. Chat completions are not a decisions API. Providers must return usable probabilities and token usage. Pure boolean verdicts cannot substitute for probabilities.

## Roll back

Run `/typesafe disable`, log out of custom routes as needed, and select `/typesafe provider use typesafe`. Clear the two route environment overrides before reloading for the original default, or restore your previous values. Restore your saved providers file if desired. Built-in credentials remain separate. No changes to Pi, Magpie or system trust settings are needed.

## Automatic collaboration

Select a route and configure its credentials first. For example, with the sample provider and its key already configured, run these commands in Pi.

```text
/typesafe provider use or-free langchain/raven-1:free
/typesafe mode auto
/typesafe status
```

Check the destination and model before confirming. This grants permission across projects and future sessions, including headless runs using the same agent directory. The owner-only file `~/.pi/agent/pi-typesafe/mode.json` records the mode and target without the key. No project file grants access. The default mode is `manual`.

Pi prompts the main model to use `typesafe_evaluate` selectively for classification, risk assessment, comparisons and scoring. It can skip simple tasks and continue independently after failures. No evaluation runs just because a session starts. The tool sends the supplied state and questions. Keep sensitive data out of them. Results never grant permission to act. Existing budgets, cancellation and timeouts apply. The extension never retries on another model. A gateway may route a group or alias to paid models, so choose a fixed ID if this matters.

- `/typesafe mode` shows the mode. Check `/typesafe status` for the actual route, authentication and consent.
- Selecting a provider or model again, logging out of the authorized cloud provider or running `/typesafe disable` clears automatic authorization. Requests already in flight can finish.
- The saved ID stays pinned even when the provider default changes. Conflicting environment overrides, a changed target or an unreadable authorization file block automatic use. Check the route, then reselect and confirm. To recover from a malformed file, run `/typesafe mode manual`.
- `/typesafe mode manual` clears saved consent. Use `/typesafe enable` for the current session. On subsequent starts, `PI_TYPESAFE_ENABLED=1` still opts in for built-in backends.
- `/typesafe mode off` persists across restarts and blocks agent calls, tests and playground requests even with the environment flag set. Return to `manual` before logging in again. These settings apply to the Pi extension. Standalone SDK callers manage their own consent.
