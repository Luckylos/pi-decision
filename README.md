# pi-decision

**Custom decision providers** — [Configuration, commands and rollback](docs/providers.md) · [Example JSON](examples/providers.example.json). Add an OpenRouter, Vercel, Magpie or compatible self-hosted endpoint with `/decision provider add <alias>`. The original Jev defaults still apply without configuration.

[![CI](https://github.com/Luckylos/pi-decision/actions/workflows/ci.yml/badge.svg)](https://github.com/Luckylos/pi-decision/actions/workflows/ci.yml)

Use a decision model in [Pi](https://pi.dev) for classification, selection and scoring. Choose a built-in provider, a compatible gateway or a local model.

- **A tool for the agent.** `decision_evaluate` submits independent judgments in one request. In automatic mode, Pi prompts the agent to delegate suitable decisions and verify the results.
- **A playground.** `/decision test` and `/decision playground` run requests from the terminal without touching the model's context.
- **A typed API for other extensions.** Share provider settings, credentials and budget limits across clients.

![Pi triaging three bug reports with one batched TypeSafe call: the prompt, the rendered TypeSafe answers, and the agent's verdict](https://raw.githubusercontent.com/Luckylos/pi-decision/main/docs/preview.png)

Fork of [pi-typesafe](https://github.com/DevMortimer/pi-typesafe). Independent project. Not affiliated with TypeSafe AI or the Pi authors.

**Breaking change for existing users.** [Migrate your settings](docs/providers.md#upgrading-from-pi-typesafe) before updating. Pi now uses only `/decision`, `decision_evaluate`, `PI_DECISION_*` and the `pi-decision/` data directory.

## In one minute

```bash
pi install git:github.com/Luckylos/pi-decision
```

Pi installs the runtime dependencies and loads `src/extension.ts` directly from Git or npm. No build step is required. For a local checkout, run `npm ci` before `pi install "$PWD"` because Pi leaves local dependencies untouched.

Then, inside Pi, choose a [configured provider](docs/providers.md) with `/decision provider use <alias> [model]` or use the TypeSafe default.

1. Run `/decision login` for the selected provider. For TypeSafe, get a key from [console.typesafe.ai](https://console.typesafe.ai). Pi masks input and saves the verified key in the owner-only file `~/.pi/agent/pi-decision/auth.json`.
2. `/decision test` sends one built-in sample request and shows the answers.
3. Ask the agent to use the decision model and approve a single request, or confirm [automatic collaboration](docs/providers.md#automatic-collaboration) with `/decision on`.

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

The default is `manual`: explicitly ask the agent to use the tool. Each call needs interactive approval; headless calls are refused. With `/decision on`, confirm one provider and model for all projects and future sessions, including headless runs. Pi suggests the tool for triage, risk assessment and scoring. The main model decides when to use it. Startup sends no evaluation. `/decision off` revokes access without forgetting the selected model. **Upgrading?** Old automatic grants are not reused. See [mode migration](docs/providers.md#upgrading-collaboration-modes).

The tool accepts JSON `state` plus 1 to 32 questions and returns answers, model, token usage, and elapsed time. Good uses: triaging a list of issues in one call, deciding which of several files a change belongs to, checking whether a reply answers the question that was asked, scoring candidates against a rubric you wrote. Bad uses: anything that needs reasoning across steps, or a single question that mixes several judgments.

## Writing questions that work

Write explicit criteria. Ambiguous questions make the returned probabilities harder to interpret.

- **Ask about what the state says, not what you would conclude.** A report that says "happens every time" scored `P(yes) = 0.36` for `Is the bug reproducible from the text?` because that can also mean "could a reader reproduce it using only this text?". `Does the reporter state that the problem occurs consistently?` is the intended question.
- **Describe situations in Score levels, not degrees.** `"Workaround exists"` is checkable; `"medium"` is not.
- **Include a no-match option** in a Choice (`other`, `unclear`) when nothing may fit; the model cannot pick an option you omitted.
- **One judgment per question.** Split independent dimensions into separate questions and batch them in one request; they run in parallel and cannot see each other.
- **Name the state fields you mean** with backticks (`` `report.body` ``) when the state has several parts.

The [TypeSafe docs](https://docs.typesafe.ai/primitives) cover each primitive in detail.

## Availability and spend

An enabled extension with no usable key looks exactly like a working one — one evaluation ran keyless for hours before anyone noticed. Three answers exist now, and `/decision status` prints all of them:

- **Is the provider ready?** `authState()` reports the key source, whether it has been accepted, and the last failure that degraded it; `describeAuth()` turns that into a level and one safe line. The extension calls both at session start, so a headless run says judgments will fail instead of quietly falling back to its offline path. Only an HTTP 401 rejects the key, and even that stops vetoing it after fifteen minutes; a 403 refuses one request — permissions, a guardrail block, moderation, or a provider cap — and is shown without ever making the key unusable. Every message names the backend that answered.
- **What has this run cost?** `getSpend()` returns session counters, today's persisted counters, and the cap currently reached. The ledger uses provider-reported costs when available and estimates from input tokens otherwise. Estimates can differ from your bill.
- **When does it stop?** `maxRequests` bounds a client instance. Three caps bound a local day, survive restarts, and stop a request before it is submitted:

| Option | Environment | Bounds |
| --- | --- | --- |
| `maxRequestsPerDay` | `PI_DECISION_MAX_REQUESTS_PER_DAY` | requests |
| `maxInputTokensPerDay` | `PI_DECISION_MAX_INPUT_TOKENS_PER_DAY` | input tokens |
| `maxUsdPerDay` | `PI_DECISION_MAX_USD_PER_DAY` | reported or estimated spend |

The environment may lower an explicit cap but never raise it. A reached cap raises a `budget` error naming the cap, the amount used, and the day.

Need more than one request? `evaluateAll(request)` asks any number of questions about one state (over the backend's limit, 32 or 16 on SubQ, are chunked and fanned out), and `evaluateMany(requests)` runs several requests at once. Both preserve order, bound concurrency, never throw, and stop submitting once the budget is gone. [`pi-decision/calibrate`](docs/api.md#calibration-pi-decisioncalibrate) turns labelled cases into thresholds with AUC, a sweep, and a replay runner.

## Commands

| Command | Effect |
| --- | --- |
| `/decision login [backend]` | Enter and verify a backend's API key (hidden input), then store it under that backend; no argument means the session's backend. Refuses while that backend's environment variable is set, because the variable wins |
| `/decision logout [backend]` | Delete that backend's stored key, and revoke automatic access for that provider; no argument means the session's backend |
| `/decision setup` | Check which key is in use; starts login if none |
| `/decision` or `/decision status` | Mode, destination, authorization, credentials, usage, last reported cost and limits |
| `/decision on` | Confirm automatic collaboration for the selected route across sessions |
| `/decision manual` | Revoke automatic access and confirm each tool request interactively |
| `/decision off` | Block new network operations by this extension; keep local configuration and credentials |
| `/decision test` | Send one built-in sample request |
| `/decision playground` | Edit request JSON in Pi's editor, confirm, view results |
| `/decision model status` | Show local Warden-S1 runtime, cache directory, verification state, and shared daemon status |
| `/decision model download` | Download and SHA-256-verify local Warden-S1 weights (`MLX` on Apple Silicon, `ONNX` elsewhere) into `~/.cache/pi-warden/` |
| `/decision help` | Show command usage |

Playground and test results are shown in the terminal only; they do not enter the model's context.

## Questions people ask

**Do I need a key to install?**
Installation requires no key. Login, model discovery and manual tests can contact the provider in manual mode. Keys for TypeSafe cloud come from [console.typesafe.ai](https://console.typesafe.ai). To run offline with no API key and `$0` spend, run `/decision model download` and launch Pi with `PI_DECISION_BACKEND=warden-s1`.

**What does a request cost?**
Rates depend on the provider and model. A missing cost is unknown. The default session cap is 20 attempts. Daily spending limits use estimates when reported costs are unavailable.

**Why not just ask the main model?**
A separate model can apply the same rubric to many items in one request. Latency, quality and cost depend on the model and workload. The main agent remains responsible for verification.

**What is sent?**
Only the state and questions you (or the agent, with permission) submit, to the backend that serves the session: `https://api.typesafe.ai` by default, otherwise the host `PI_DECISION_BACKEND` names, which `/decision status` reports. No files, conversation history, or telemetry. Error messages never include upstream response bodies, headers, keys, or your submitted state.

**Limits?**
Per request: 32 questions (16 on SubQ) and 64 KiB of JSON on cloud backends, or 2 MiB (`LOCAL_MAX_INPUT_BYTES`) for 128K-context evaluations on `warden-s1`. The byte limit is not a token limit: OpenRouter lists Jev's context window as 262,144 tokens, and runs a request with more than about 32,000 bytes of text in TypeSafe's long-context mode, which TypeSafe says is slower and less accurate. Per session: 20 attempts, 15-second timeout (30 seconds on `warden-s1`), no automatic retries. Per day: no cap unless you set one. Session limits reset when a session starts or reloads; daily counters live in `~/.pi/agent/pi-decision/usage.json` and roll over at local midnight. The SDK's `TYPESAFE_BASE_URL` and `TYPESAFE_LOG_LEVEL` overrides are ignored.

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

Judgments can also go through OpenRouter: `createTypeSafe({ backend: "openrouter" })` sends them to `openrouter.ai` with the key from `OPENROUTER_API_KEY`, naming pi-decision in OpenRouter's app-attribution headers; an extension built on this library names itself instead with `attribution: { url, title }`, and no other backend receives those headers. Each evaluation there carries OpenRouter's response `id` and `provider`, and `evaluate(request, { sessionId, trace })` groups requests in OpenRouter's logs and Broadcast traces; neither option is sent to any other backend. Command Code serves the same protocol: `createTypeSafe({ backend: "commandcode" })` sends them to `api.commandcode.ai` with the key from `COMMANDCODE_API_KEY` and the model `typesafe/jev`. So does Liquid AI: `createTypeSafe({ backend: "liquid" })` sends them to `api.liquid.ai` with the key from `LIQUID_API_KEY` and the model `d1:free`, which is free; pass `model: "d1"` for the paid model, priced at $0.040 per million input tokens. Liquid counts the state once per question, where TypeSafe counts it once per request, so a request with N questions costs about N times the state on Liquid. Speed, measured on 2026-10-03 with one request at a time: `d1:free` took a median of about 14 seconds and sometimes failed with HTTP 504 after about 46 seconds, while `d1` took about 0.5 seconds. With `d1:free`, raise `timeoutMs` above its 15-second default, or pass `model: "d1"`. SubQ too: `createTypeSafe({ backend: "subq" })` sends them to `api.subq.ai` with the key from `SUBQ_API_KEY` and the model `subq-snap-preview`, priced at $0.05 per million input tokens. SubQ takes at most 16 questions in one request, a Choice of at least 2 options, and a Score of at most 10 levels: `evaluate` refuses a larger request before it sends it, `evaluateAll` splits to 16, and `client.limits` tells you the limit without a request. Nace.AI serves Drex the same way: `createTypeSafe({ backend: "nace" })` sends judgments to `console.nace.ai` with the key from `NACE_API_KEY` and the model `drex-v2.0`, priced at $0.060 per million input tokens; `drex-v1.5` is $0.050, and `drex-max` and `drex-max-v1.1` are $0.030. Nace accepted every request shape the schema allows, so it declares no narrower limits. Drex holds a request for up to 55 seconds upstream, so raise `timeoutMs` above its 15-second default for a heavy request. For local offline judgments, `createTypeSafe({ backend: "warden-s1" })` routes to the shared `127.0.0.1` Warden-S1 singleton daemon (`~/.cache/pi-warden/`) with no API key, `$0` spend, a 2 MiB input ceiling (`LOCAL_MAX_INPUT_BYTES`), and a 30-second cold-start timeout, sharing weights (`DevMortimer/Warden-S1-752M-MLX-4bit` on Apple Silicon MLX, `DevMortimer/Warden-S1-752M-ONNX-Int4` elsewhere) and the running daemon with [pi-warden](https://github.com/DevMortimer/pi-warden). Or pass a `BackendEndpoint` object as `backend` to name any host that serves the protocol: it brings its own key variable, never reads `TYPESAFE_API_KEY`, and `backendHost()` reports its destination host for your consent text. Each backend's key can also be stored with `/decision login <backend>`: it prompts once, proves the key with the backend's model list where that list checks the key and otherwise with one isolated judge request (without writing `usage.json`, hitting daily caps, or overwriting `auth-state.json` on a rejected candidate key), and saves it under that backend's name, so a key stored for one backend is never sent to another. A backend's own environment variable still wins over its stored key. Pass the same `backend` to `authState`, `keySituation`, and `ensureApiKey`, or the status you report describes the TypeSafe key while the requests use another one. The `/decision` commands and the `decision_evaluate` tool follow `PI_DECISION_BACKEND` (`typesafe` by default) and name that backend's host, key variable, and model in their consent and status text — so the extension sends judgments where it says it sends them. A name the registry does not know is a `configuration` error at session start, not a silent fallback: `/decision login`, `logout`, `setup`, `enable`, `test`, and `playground` all decline until `PI_DECISION_BACKEND` is fixed or unset. `PI_DECISION_MODEL` overrides the backend's default model, written as that backend's own id is written (`jev-1.14`; it is mapped to the backend's id form, so OpenRouter sends `typesafe/jev-1.14`). `/decision login [backend]` and `/decision logout [backend]` act on the backend they name, or on the session's own backend when they name none, and on a backend whose environment variable is set they say that the variable wins. Every export — the client, `ask`, batching, the usage ledger, auth state, the `PI_DECISION_BACKEND` and `PI_DECISION_MODEL` readers, and the `pi-decision/calibrate` and `pi-decision/ui` entry points — is in [docs/api.md](docs/api.md).

## Development

```bash
npm ci
npm run check        # build, typecheck, offline tests
cp .env.example .env # add your key locally; .env is git-ignored
npm run test:live    # one billable sample request
npm run dev:pi       # start Pi with only this working tree as extension (.env optional)
```

Pull requests run key-free checks on Linux and macOS, supported Node versions, and the installed npm package. Version tags prepare a draft release; npm publishing stays manual. See [Contributing](CONTRIBUTING.md) and [CI and continuous delivery](docs/ci-cd.md).

## License

MIT
