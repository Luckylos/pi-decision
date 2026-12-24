# pi-decision

**Custom decision providers** — [Configuration, commands and rollback](docs/providers.md) · [Example JSON](examples/providers.example.json). Add an OpenRouter, Vercel, Magpie or compatible self-hosted endpoint with `/decision provider add <alias>`. The original Jev defaults still apply without configuration.

[![CI](https://github.com/Luckylos/pi-decision/actions/workflows/ci.yml/badge.svg)](https://github.com/Luckylos/pi-decision/actions/workflows/ci.yml)

Use a decision model in [Pi](https://pi.dev) for classification, selection and scoring. Choose a built-in provider, a compatible gateway or a local model.

- **A tool for the agent.** `decision_evaluate` submits independent judgments in one request. In automatic mode, Pi prompts the agent to delegate suitable decisions and verify the results.
- **A playground.** `/decision test` and `/decision playground` run requests from the terminal without touching the model's context.
- **A typed API for other extensions.** Share provider settings, credentials and budget limits across clients.

[Quick start](#in-one-minute) · [Command reference](#commands) · [Provider walkthrough](docs/providers.md#select-and-verify) · [Troubleshooting](docs/providers.md#troubleshooting) · [SDK reference](docs/api.md)

Fork of [pi-typesafe](https://github.com/DevMortimer/pi-typesafe). Independent project. Not affiliated with TypeSafe AI or the Pi authors.

**Upgrading?** See [unreleased changes](CHANGELOG.md#unreleased). Existing Decision users: [replace old commands and check authorization](docs/providers.md#upgrading-collaboration-modes). Coming from pi-typesafe? [Migrate your settings](docs/providers.md#upgrading-from-pi-typesafe) before updating.

## In one minute

```bash
pi install git:github.com/Luckylos/pi-decision
```

Pi installs the runtime dependencies and loads `src/extension.ts` directly from Git or npm. No build step is required. For a local checkout, run `npm ci` before `pi install "$PWD"` because Pi leaves local dependencies untouched.

Restart Pi or run `/reload`. In Pi, start with `/decision` to inspect the saved mode and destination. A new installation starts in `off` with TypeSafe selected. To use another service, [configure a provider](docs/providers.md#select-and-verify) **before entering a key**.

```text
/decision provider
/decision status
```

1. Check the provider, endpoint and exact model. For TypeSafe, get a key from [console.typesafe.ai](https://console.typesafe.ai). Run `/decision manual` to allow confirmed requests, then `/decision login` only if needed. Pi masks input and stores the verified key in `~/.pi/agent/pi-decision/auth.json`. An environment key takes precedence.
2. Run `/decision test` and confirm one sample request. Login verification may also send a request. Both can incur charges. Neither enables automatic collaboration.
3. Ask the agent: **“Use decision_evaluate to classify ‘I was billed twice’ as billing or technical support.”** In `manual`, review the input and approve just this request. For persistent access, read [Automatic collaboration](docs/providers.md#automatic-collaboration) before running `/decision on`.

Requires Pi 0.85 or newer and Node.js 22.19 or newer. It runs under Bun as well, where Pi ships: there the judge transport replays each response body, because Bun 1.4.4 marks a body used once a reader on it is released. Charges depend on the selected provider and model. For CI or scripts set the provider’s key variable (for example, `TYPESAFE_API_KEY`) in the environment instead; it takes precedence over the stored key. Do not paste the key into chat, command arguments, or project files.

OMP 19.4.1 uses the separate `omp.extensions` entry and its native masked input dialog. Install with `omp plugin install "$PWD"`. Other OMP versions are not yet covered. Credentials keep the same store as Pi (`~/.pi/agent/pi-decision`, or `PI_CODING_AGENT_DIR/pi-decision` when set); switching hosts does not migrate or duplicate keys.

## The three question types

Each request can combine three kinds of independent questions about the same state.

| Type | Asks | Returns |
| --- | --- | --- |
| **Choice** | Which of these options fits? | the chosen key, a probability per option, confidence |
| **Score** | Where on this ordered rubric does it sit? | a position (may be fractional), probabilities, confidence |
| **Noul** | Is this statement true? | a probability from 0 to 1 |

```json
{
  "state": { "message": "I was charged twice. Please help today." },
  "questions": {
    "team": { "type": "choice", "instructions": "Which team should handle this?",
              "criteria": { "billing": "Charges and payments", "technical": "Software failures", "other": "None of these" } },
    "urgent": { "type": "noul", "instructions": "Does the sender request help today?" },
    "frustration": { "type": "score", "instructions": "How frustrated does the sender sound?",
                     "criteria": ["Neutral request", "Frustrated but civil", "Explicit anger or threats"] }
  }
}
```

Read probabilities and confidence alongside the answer. Confidence describes how concentrated the distribution is; it is not proof of correctness or permission to act.

## The agent tool

Without a saved mode, Decision starts **off**. The `/decision` command stays available. Pi hides the tool declaration, JSON Schema and associated instructions from the model. Turning it off later preserves conversation history.

Run `/decision manual` to expose the tool without proactive guidance. Each call needs interactive approval. Headless calls are refused. With `/decision on`, confirm one provider and model for all projects and future sessions, including headless runs. Pi suggests the tool for triage, risk assessment and scoring. The main model decides when to use it. Startup sends no evaluation. `/decision off` revokes access without forgetting the selected model. **Upgrading?** Saved `off`, `manual` and `on` modes persist. Legacy `auto` grants require fresh approval. See [mode migration](docs/providers.md#upgrading-collaboration-modes).

The tool accepts JSON `state` plus 1 to 32 questions (providers may set lower limits) and returns answers, model, token usage, and elapsed time. Use it for one or more bounded subjective judgments when the relevant evidence is already available. Good uses: triaging issues, deciding which of several files a change belongs to, checking whether a reply answers the question that was asked, and scoring candidates against a rubric you wrote. One question is enough; combine independent questions in one call when practical. Do not use it to retrieve facts, inspect files, execute work, answer deterministic questions, reason across dependent steps, or mix several judgments into one question.

## Writing questions that work

Write explicit criteria. Ambiguous questions make the returned probabilities harder to interpret.

- **Ask about what the state says, not what you would conclude.** A report that says "happens every time" scored `P(yes) = 0.36` for `Is the bug reproducible from the text?` because that can also mean "could a reader reproduce it using only this text?". `Does the reporter state that the problem occurs consistently?` is the intended question.
- **Describe situations in Score levels, not degrees.** `"Workaround exists"` is checkable; `"medium"` is not.
- **Include a no-match option** in a Choice (`other`, `unclear`) when nothing may fit; the model cannot pick an option you omitted.
- **One judgment per question.** Split independent dimensions into separate questions and batch them in one request; they run in parallel and cannot see each other.
- **Name the state fields you mean** with backticks (`` `report.body` ``) when the state has several parts.

The [TypeSafe docs](https://docs.typesafe.ai/primitives) cover each primitive in detail.

## Availability and spend

`/decision status` is a local check, not a live provider test.

- **Is it authorized?** `on` permits automatic calls to the approved target. It does not prove the provider is reachable, the key works or a budget remains. Check the key source and any warnings. A 401 rejects the key temporarily; a 403 may instead indicate model access, policy or quota restrictions.
- **What has it cost?** `Last reported cost` refers to the last evaluation on the selected route. `Unknown` means the provider did not report a cost or no result is available. A reported zero applies only to that request. Totals marked `~` use reported amounts where available and estimates otherwise; they are not invoices.
- **When does it stop?** `maxRequests` bounds a client instance. Three caps bound a local day, survive restarts, and stop a request before it is submitted:

| Option | Environment | Bounds |
| --- | --- | --- |
| `maxRequestsPerDay` | `PI_DECISION_MAX_REQUESTS_PER_DAY` | requests |
| `maxInputTokensPerDay` | `PI_DECISION_MAX_INPUT_TOKENS_PER_DAY` | input tokens |
| `maxUsdPerDay` | `PI_DECISION_MAX_USD_PER_DAY` | reported or estimated spend |

The environment may lower an explicit cap but never raise it. A reached cap raises a `budget` error naming the cap, the amount used, and the day.

Need more than one request? `evaluateAll(request)` asks any number of questions about one state (over the backend's limit, 32 or 16 on SubQ, are chunked and fanned out), and `evaluateMany(requests)` runs several requests at once. Both preserve order, bound concurrency, never throw, and stop submitting once the budget is gone. [`pi-decision/calibrate`](docs/api.md#calibration-pi-decisioncalibrate) turns labelled cases into thresholds with AUC, a sweep, and a replay runner.

## Commands

Type `/decision ` and press Tab to explore the 11 top-level commands. Continue after `provider use `, `model use ` or `model local ` for context-specific suggestions. Completion never queries a provider. Run `/decision help` for the accepted forms. Arguments in brackets are optional; replace placeholders rather than typing the brackets.

| Command | Effect |
| --- | --- |
| `/decision login [provider]` | Enter and verify a provider's API key (hidden input), then store it under that provider; no argument means the session's provider. Refuses while that provider's environment variable is set, because the variable wins |
| `/decision logout [provider]` | Delete that provider's stored key, and revoke automatic access for that provider; no argument means the session's provider |
| `/decision provider` or `/decision provider list` | List built-in and configured providers |
| `/decision provider add [alias]` | Save a user-level provider definition |
| `/decision provider use <alias> [model]` | Select a provider and optionally an exact model |
| `/decision model` or `/decision model list` | List models; remote discovery requires confirmation and is disabled in off mode |
| `/decision model use <id>` | Select a model, including unlisted IDs; changing the selection revokes automatic access |
| `/decision` or `/decision status` | Mode, destination, authorization, credentials, usage, last reported cost and limits |
| `/decision on` | Confirm automatic collaboration for the selected route across sessions |
| `/decision manual` | Revoke automatic access and confirm each tool request interactively |
| `/decision off` | Block new network operations by this extension; keep local configuration and credentials |
| `/decision test` | Send one built-in sample request |
| `/decision playground` | Edit request JSON in Pi's editor, confirm, view results |
| `/decision model local status` | Show local Warden-S1 runtime, cache directory, verification state, and shared daemon status (not queried in off mode) |
| `/decision model local download` | Download and SHA-256-verify local Warden-S1 weights (`MLX` on Apple Silicon, `ONNX` elsewhere) into `~/.cache/pi-warden/` |
| `/decision help` | Show command usage |

Session attempts include earlier routes. Success, failure and input counts under `Current client` restart when the client is replaced. Daily totals persist across sessions.

Playground and test results are shown in the terminal only; they do not enter the model's context.

## Questions people ask

**Do I need a key to install?**
Installation requires no key. Login, model discovery and manual tests can contact the provider in manual mode. Keys for TypeSafe cloud come from [console.typesafe.ai](https://console.typesafe.ai). To run offline with no API key and `$0` spend, run `/decision manual`, download the weights with `/decision model local download`, then select `/decision provider use warden-s1`.

**What does a request cost?**
Rates depend on the provider and model. A missing cost is unknown. The default session cap is 20 attempts. Daily spending limits use estimates when reported costs are unavailable.

**Why not just ask the main model?**
A separate model can apply the same rubric to many items in one request. Latency, quality and cost depend on the model and workload. The main agent remains responsible for verification.

**What is sent?**
Evaluation requests contain the submitted state, questions and model selection. The provider may receive a transformed representation, such as a message history. The extension does not automatically attach your files or conversation history. Anything included in the submitted state can leave your machine. Check `/decision status` for the active endpoint and use **Review input** in manual mode. Login verification and remote model discovery can also contact the provider.

**Limits?**
Per request: up to 32 questions (16 on SubQ; configured limits can be lower) and 64 KiB of JSON on cloud providers, or 2 MiB (`LOCAL_MAX_INPUT_BYTES`) for 128K-context evaluations on `warden-s1`. The byte limit is not a token limit: OpenRouter lists Jev's context window as 262,144 tokens, and runs a request with more than about 32,000 bytes of text in TypeSafe's long-context mode, which TypeSafe says is slower and less accurate. Per session: 20 attempts, 15-second timeout (30 seconds on `warden-s1`), no automatic retries. Per day: no cap unless you set one. Session limits reset when a session starts or reloads; daily counters live in `~/.pi/agent/pi-decision/usage.json` and roll over at local midnight. The SDK's `TYPESAFE_BASE_URL` and `TYPESAFE_LOG_LEVEL` overrides are ignored.

## For extension authors

Import the library from your own extension. It has no dependency on Pi and is safe in tests.

TypeBox is a required wildcard peer: Pi supplies it for managed extension installs; ordinary npm installs resolve it automatically. If your package manager does not install peers, install `typebox` alongside `pi-decision` for standalone use.

```ts
import { ask, createTypeSafe, choice, noul, score } from "pi-decision";

const typesafe = createTypeSafe({ maxRequests: 5, maxUsdPerDay: 1 });  // key: TYPESAFE_API_KEY, else the login store
const answer = await ask(typesafe, {
  state: { title: "Login fails after update", body: "..." },
  questions: {
    area: choice("Which area does this report concern?", { auth: "Sign-in", ui: "Layout", other: null }),
    duplicate: noul("Does the report describe the same defect as `known_issue`?"),
    severity: score("How severe is the defect?", ["Cosmetic", "Workaround exists", "Blocking"]),
  },
}, { timeoutMs: 5_000 });
if (!answer.ok) return { skipped: answer.errorCode === "budget" };  // never throws
```

Your extension owns its own user consent and budget; Decision modes govern this extension, not independent SDK calls. Check `authState()` rather than your own consent flag before you report that judgments are on.

Judgments can also go through OpenRouter: `createTypeSafe({ backend: "openrouter" })` sends them to `openrouter.ai` with the key from `OPENROUTER_API_KEY`, naming pi-decision in OpenRouter's app-attribution headers; an extension built on this library names itself instead with `attribution: { url, title }`, and no other backend receives those headers. Each evaluation there carries OpenRouter's response `id` and `provider`, and `evaluate(request, { sessionId, trace })` groups requests in OpenRouter's logs and Broadcast traces; neither option is sent to any other backend. Command Code serves the same protocol: `createTypeSafe({ backend: "commandcode" })` sends them to `api.commandcode.ai` with the key from `COMMANDCODE_API_KEY` and the model `typesafe/jev`. So does Liquid AI: `createTypeSafe({ backend: "liquid" })` sends them to `api.liquid.ai` with the key from `LIQUID_API_KEY` and the model `d1:free`, which is free; pass `model: "d1"` for the paid model, priced at $0.040 per million input tokens. Liquid counts the state once per question, where TypeSafe counts it once per request, so a request with N questions costs about N times the state on Liquid. Speed, measured on 2026-10-03 with one request at a time: `d1:free` took a median of about 14 seconds and sometimes failed with HTTP 504 after about 46 seconds, while `d1` took about 0.5 seconds. With `d1:free`, raise `timeoutMs` above its 15-second default, or pass `model: "d1"`. SubQ too: `createTypeSafe({ backend: "subq" })` sends them to `api.subq.ai` with the key from `SUBQ_API_KEY` and the model `subq-snap-preview`, priced at $0.05 per million input tokens. SubQ takes at most 16 questions in one request, a Choice of at least 2 options, and a Score of at most 10 levels: `evaluate` refuses a larger request before it sends it, `evaluateAll` splits to 16, and `client.limits` tells you the limit without a request. Nace.AI serves Drex the same way: `createTypeSafe({ backend: "nace" })` sends judgments to `console.nace.ai` with the key from `NACE_API_KEY` and the model `drex-v2.0`, priced at $0.060 per million input tokens; `drex-v1.5` is $0.050, and `drex-max` and `drex-max-v1.1` are $0.030. Nace accepted every request shape the schema allows, so it declares no narrower limits. Drex holds a request for up to 55 seconds upstream, so raise `timeoutMs` above its 15-second default for a heavy request. For local offline judgments, `createTypeSafe({ backend: "warden-s1" })` routes to the shared `127.0.0.1` Warden-S1 singleton daemon (`~/.cache/pi-warden/`) with no API key, `$0` spend, a 2 MiB input ceiling (`LOCAL_MAX_INPUT_BYTES`), and a 30-second cold-start timeout, sharing weights (`DevMortimer/Warden-S1-752M-MLX-4bit` on Apple Silicon MLX, `DevMortimer/Warden-S1-752M-ONNX-Int4` elsewhere) and the running daemon with [pi-warden](https://github.com/DevMortimer/pi-warden). Or pass a `BackendEndpoint` object as `backend` to name any host that serves the protocol: it brings its own key variable, never reads `TYPESAFE_API_KEY`, and `backendHost()` reports its destination host for your consent text. Each backend's key can also be stored with `/decision login <provider>`: it prompts once, proves the key with the backend's model list where that list checks the key and otherwise with one isolated judge request (without writing `usage.json`, hitting daily caps, or overwriting `auth-state.json` on a rejected candidate key), and saves it under that backend's name, so a key stored for one backend is never sent to another. A backend's own environment variable still wins over its stored key. Pass the same `backend` to `authState`, `keySituation`, and `ensureApiKey`, or the status you report describes the TypeSafe key while the requests use another one. The extension restores the saved provider and model at startup unless overridden by the environment. Use `/decision status` to inspect the active route. A name the registry does not know is a `configuration` error at session start, not a silent fallback: `/decision login`, `logout`, `on`, `test`, and `playground` all decline until `PI_DECISION_BACKEND` is fixed or unset. `PI_DECISION_MODEL` overrides the backend's default model, written as that backend's own id is written (`jev-1.14`; it is mapped to the backend's id form, so OpenRouter sends `typesafe/jev-1.14`). `/decision login [provider]` and `/decision logout [provider]` act on the backend they name, or on the session's own backend when they name none, and on a backend whose environment variable is set they say that the variable wins. Every export — the client, `ask`, batching, the usage ledger, auth state, the `PI_DECISION_BACKEND` and `PI_DECISION_MODEL` readers, and the `pi-decision/calibrate` and `pi-decision/ui` entry points — is in [docs/api.md](docs/api.md).

## Development

```bash
npm ci
npm run check        # build, typecheck, offline tests
cp .env.example .env # add your key locally; .env is git-ignored
npm run dev:pi       # start Pi with only this working tree as extension (.env optional)
```

**Optional live check:** `npm run test:live` sends a billable synthetic request using the standalone TypeSafe client. It does not test the provider selected in Pi or use Pi’s mode approval. To check your selected provider, run `/decision status` and then `/decision test` in Pi.

Pull requests run key-free checks on Linux and macOS, supported Node versions, and the installed npm package. Version tags prepare a draft release; npm publishing stays manual. See [Contributing](CONTRIBUTING.md) and [CI and continuous delivery](docs/ci-cd.md).

## License

MIT
