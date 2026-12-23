# User-defined decision providers

Use `/decision provider add my-server` in interactive Pi. Paste **one provider object**, for example the value of `my-server` in [providers.example.json](../examples/providers.example.json). For manual configuration, merge the example's `providers` entries into `~/.pi/agent/pi-decision/providers.json` (or `$PI_CODING_AGENT_DIR/pi-decision/providers.json` with an absolute agent directory). Back up an existing file before editing. Never paste a secret into the editor. Project configuration is ignored.

## Select and verify

The following example uses the `or-free` entry in [providers.example.json](../examples/providers.example.json). The name is an example, not a price guarantee. If you already have a provider, skip registration and substitute its alias and exact model ID. If Decision is off, stay offline to inspect or select a route; run `/decision manual` only when ready to allow confirmed requests.

1. Run `/decision provider add or-free`. Paste the object **inside** `providers.or-free`, including its `host`, `path`, `protocol`, `keyEnv` and model settings. Do not paste the outer file or a key. Skip this step if the alias already exists.
2. List providers, select one and verify the destination before logging in:

   ```text
   /decision provider list
   /decision provider use or-free langchain/raven-1:free
   /decision status
   ```

3. Run `/decision manual` to allow confirmed requests. If the key is missing, run `/decision login`. Verification can send the key to the selected endpoint and may run a billable evaluation. If the configured environment variable is present, it wins over the stored key; do not paste it into chat.
4. Use `/decision model` to list models. A provider may offer remote discovery; confirm the destination before sending credentials. Discovery is not required. To change models, run `/decision model use <id>`, then check `/decision status` again. Re-selecting a route revokes automatic permission even when the ID is unchanged.
5. Run `/decision test` for one sample or `/decision playground` to edit a request. Check the confirmation before sending. These commands test the provider, not whether the main model will choose the tool.

### Tool visibility

With no saved mode, Decision starts in `off`. The `/decision` command stays available. Pi keeps the tool registered internally and excludes its declaration, JSON Schema, example and instructions from model requests. Disabling Decision leaves existing messages and tool results intact.

Both `manual` and `on` expose the tool and its usage instructions if the host allows it. Only `on` adds proactive guidance, and only when the authorized route is ready and within budget. Pi builds these instructions with the tool rules. Custom system prompts can omit them. Hosts without Pi's `prepareLoadout` and `hiddenDeclarations` support may still display the tool when off. The extension checks permission separately before sending requests.

### Selection and completion

| Type in Pi | What to expect |
| --- | --- |
| `/decision provider` | Same local list as `/decision provider list` |
| `/decision provider use ` + Tab | Built-in names and saved aliases |
| `/decision provider use or-free ` + Tab | Locally configured models for that provider |
| `/decision model use ` + Tab | Selected and configured models; type an unlisted ID in full |
| `/decision model local ` + Tab | Warden-S1 status and download, independent of the active provider |

Preserve case, leading `~`, slashes and suffixes such as `:free`. For a gateway, select the exact route ID it exposes. A gateway group may route to a paid upstream even if one member is free. Decision authorizes the gateway and selected ID, not each upstream member.

### Configuration rules

- Use a dedicated environment variable per provider, or use interactive login to store an owner-only key. The environment takes precedence. For Magpie, configure the systemone protocol with the exact base URL, path, model ID, and gateway credential supplied by your Magpie operator. Never send an upstream provider key to a proxy.
- A provider with no default requires an explicit model in `provider use <alias> <id>`. Use `model use <id>` even for IDs like `list` or `status`. Tab completion uses local configuration only. Manage Warden-S1 with `model local status` and `model local download`.
- Provider and model selections persist in all modes. `PI_DECISION_BACKEND` and `PI_DECISION_MODEL` override the initial route but cannot grant permission. Re-select after editing configuration. A changed target cannot reuse a stored key. Log out before removing or changing an entry.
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

## Troubleshooting

| Symptom | Next step |
| --- | --- |
| An old menu still shows `models`, `providers` or `setup` | Check the installed package version, reload Pi and run `/decision help`. Editing a separate source checkout does not update the installed copy. |
| A command prints `Usage` | Check argument count. For example, `/decision model use` needs an ID. Invalid forms do not switch models, revoke permission or remove keys. |
| A model is missing from Tab completion | Completion reads local settings only. Use `/decision model list` for discovery when supported, or enter the exact ID manually. |
| The selected provider changes on restart | Check `PI_DECISION_BACKEND` and `PI_DECISION_MODEL` in the process that launches Pi. Remove unwanted overrides and restart. |
| Status reports a stored key but requests fail | Check the endpoint, key source, model access and budget. A stored key is not proof of current access. `/decision logout [provider]` deletes a stored key; it does not unset an environment key. |
| Automatic collaboration stopped after a switch | Inspect `/decision status`. Confirm `/decision on` again only if the new destination, scope and potential charges are acceptable. |

For local inference, check `/decision model local status`. While off, this inspects files without querying the daemon. When network use is allowed, `/decision model local download` installs weights; select `/decision provider use warden-s1` separately. Downloading weights does not switch providers.

## Roll back

Run `/decision off`, log out of custom routes as needed, and select `/decision provider use typesafe`. Clear the two route environment overrides before reloading for the original default, or restore your previous values. Restore your saved providers file if desired. Built-in credentials remain separate. No changes to Pi, Magpie or system trust settings are needed.

## Automatic collaboration

Select a route and configure its credentials first. For example, with the sample provider and its key already configured, run these commands in Pi.

```text
/decision provider use or-free langchain/raven-1:free
/decision on
/decision status
```

Check the destination and model before confirming. This grants permission across projects and future sessions, including headless runs using the same agent directory. The owner-only file `~/.pi/agent/pi-decision/mode.json` records the mode and target without the key. No project file grants access.

Pi prompts the main model to use `decision_evaluate` selectively for classification, risk assessment, comparisons and scoring. It can skip simple tasks and continue independently after failures. No evaluation runs just because a session starts. The tool sends the supplied state and questions. Keep sensitive data out of them. Results never grant permission to act. Existing budgets, cancellation and timeouts apply. The extension never retries on another model. A gateway may route a group or alias to paid models, so choose a fixed ID if this matters.

- `/decision` and `/decision status` show mode, route, authentication, authorization, usage and last reported cost. Unknown does not mean free.
- Re-selecting a provider or model revokes automatic access and returns to manual unless already off. Logging out of the authorized cloud provider also revokes the grant. The saved model stays pinned even when the provider default changes. A changed target or conflicting override prevents automatic use.
- `/decision manual` keeps the selection but clears the grant. Explicitly ask the agent to use the tool. Each tool call requires interactive approval. Choose **Review input** to inspect the request (edits are discarded), **Allow once** to submit, or **Cancel**. Hosts without a selector show the input at confirmation. No headless manual calls. Tests and playground submissions also require confirmation.
- `/decision off` clears authorization and blocks new network operations by the extension, including verification, discovery, downloads and evaluations. `/decision model list` only lists local entries. You can still select a route, manage local providers, log out or inspect status. The extension hides its tool where supported; execution checks apply regardless. In-flight operations may finish. Independent SDK users manage their own permissions.

## Upgrading collaboration modes

Command migration: replace `providers` and `models` with `provider list` and `model list`. Replace `model <id>` with `model use <id>`, and `model status/download` with `model local status/download`. Instead of `setup`, inspect `status` and run `login` if a key is missing. These old forms are not aliases.

Existing `off`, `manual` and `on` records keep their mode. If you used the previous default without saving a mode, run `/decision manual` after upgrading to resume confirmed calls.

The old mode subcommand, session enable/disable commands and `PI_DECISION_ENABLED` switch have been removed. Remove the switch from launch scripts. An old `auto` grant or invalid mode file **blocks calls**; it is not automatically converted. Run `/decision manual` to reset, then `/decision provider use <alias> <exact-model-id>` and `/decision status`. Confirm `/decision on` only if you want automatic access to that destination. Use `/decision off` to stay offline. Back up your mode file privately before upgrading if you need to restore a prior version.

## Upgrading from pi-typesafe

Stop Pi sessions that use the old installation. Under the agent directory (default `~/.pi/agent`, overridden by `PI_CODING_AGENT_DIR`), rename `pi-typesafe/` to `pi-decision/` **only if the destination does not exist**. If both exist, review them separately before moving any data. Preserve owner-only permissions, credentials, usage counters and provider settings. An existing off setting remains off. Reset old automatic grants as described above.

Replace `/typesafe` with `/decision`, `typesafe_evaluate` with `decision_evaluate` in tool filters and prompts, and `PI_TYPESAFE_*` with `PI_DECISION_*` in launch scripts, including daily caps and routing overrides. Old settings are ignored. Keep provider API key names, protocol paths and model IDs unchanged. SDK callers using the exported directory helper should use `piDecisionDir()`.

Restart Pi and check `/decision status` before submitting requests. The tool is registered with Pi's `model-only` exposure, like SoL-Pi's plan tool. The model calls it directly. Other tools such as Codemode cannot invoke it through Pi's tool execution API. To roll back, stop Pi, restore the previous installation, directory name, tool filters and environment names together.
