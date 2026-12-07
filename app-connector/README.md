# App Connector

App Connector is a small server that lets Claude work with an application through a Claude custom connector. Claude, and Chatdesk, can read data from the app and, if you switch it on, make changes there when you ask.

It works with an ordinary Claude Pro plan. The connector doesn't use any Claude credentials. Claude calls it the same way it calls any other connector.

```
Claude or Chatdesk ──HTTPS + token──▶ App Connector (Azure Container Apps) ──HTTPS + API key──▶ the app's API
```

Until you point it at an app, it runs a **built-in demo** (a small to-do list), so you can test the whole setup first.

## Deploy from GitHub Actions

The workflow `.github/workflows/deploy-app-connector.yml` deploys the connector next to the enrichment platform. It uses the same sign-in secrets, variables and `azure-poc` approval as `deploy-azure.yml`, so there's nothing new to set up in Entra ID or GitHub.

1. Run **deploy-azure** at least once. It creates the registry and the Container Apps environment that the connector reuses.
2. In GitHub, open **Actions > deploy-app-connector > Run workflow**. Leave the options off the first time.
3. Approve the run when GitHub asks (environment `azure-poc`). The tests run first; nothing changes in Azure if they fail.
4. When the run finishes, open its **Summary**. It shows the connector URL and the command that reads the token. The token is never printed in the logs.
5. Run that command in Azure Cloud Shell to get the token:
   ```bash
   az containerapp secret show -n ca-app-connector -g RG-Ticket-Enrichment --secret-name connector-token --query value -o tsv
   ```

What the workflow adds in Azure:

| Resource | What it is |
|---|---|
| `RG-Ticket-Enrichment/ca-app-connector` | The connector, in the platform's environment `cae-<prefix>`. It uses 0.25 vCPU and 0.5 GiB, scales to zero, and runs at most 1 replica. |
| `RG-Security/id-app-connector` | Its own identity, which can only pull images from the registry. It doesn't use the platform's identity, because that one can also read the platform's Key Vault secrets. |
| `app-connector:<commit>` in `acr<prefix>...` | The image. It's built on GitHub's runner and pushed to the platform's registry. |

Run options:

| Option | What it does |
|---|---|
| allow_writes | Let Claude change data through the connector. You still approve every change. |
| rotate_token | Make a new token. Then update it in Claude. |
| restrict_to_anthropic | Accept connections only from [Anthropic's published IP ranges](https://platform.claude.com/docs/en/api/ip-addresses). |

Every run deploys the code of the commit it runs on. Run it again after you change anything under `app-connector/`.

## Add the connector to Claude

1. In Claude, open **Customize > Connectors**, click **+ Add**, then **Add custom connector**.
2. **URL:** the connector URL from the run summary. It ends in `/mcp`.
3. **Name:** `App Connector`. Keep this exact name, because Chatdesk looks for it.
4. **Sign-in method:** **API key**. Paste the token, and set **Send as** to **Authorization: Bearer**.
5. Click **Add**.

Try it in a new chat: *"Using App Connector, which tasks are still to do?"*

The first request after a quiet period can take 10 to 30 seconds while Azure starts the container. If Claude reports a timeout, simply ask again.

## Use it in Chatdesk

Ask Chatdesk something about the app, such as *"What tasks are open in my app?"*. The first time, Claude asks you to allow Chatdesk to use the connector.

When changes are switched on and Claude wants to change something, Chatdesk shows an **Allow / Don't allow** card first. Nothing changes unless you click Allow. You can switch App Connector off in Chatdesk's **Settings**.

## Point it at an app

The app needs an HTTP API that Azure can reach over HTTPS. Set these in GitHub under **Settings > Secrets and variables > Actions**, then run the workflow again.

| Name | Kind | What it is |
|---|---|---|
| `APP_CONNECTOR_BASE_URL` | Variable | The API's address, like `https://api.example.com` |
| `APP_CONNECTOR_OPENAPI_URL` | Variable | The API's OpenAPI (Swagger) document. Use this or the next one. |
| `APP_CONNECTOR_ACTIONS_FILE` | Variable | A file inside `app-connector/` that lists the allowed actions, like `config/actions.json` |
| `APP_CONNECTOR_APP_NAME` | Variable | The name Claude uses for the app |
| `APP_CONNECTOR_AUTH_HEADER` | Variable | The header that carries the API key. The default is `Authorization`. |
| `APP_CONNECTOR_AUTH_VALUE` | Secret | That header's value, like `Bearer abc123`. Once saved in Azure, it's kept until you change it. |

With an OpenAPI document, GET operations become read actions, and POST, PUT, PATCH and DELETE operations become write actions. An actions file lists exactly what's allowed. Start from `config/actions.example.json`; the format is below.

To check a file before you run the workflow:

```bash
cd app-connector && npm ci && npm run check -- --actions config/actions.json
```

### actions.json format

```json
{
  "app": { "name": "Ticket Desk", "description": "Our internal ticketing tool" },
  "actions": [
    {
      "name": "get_ticket",
      "description": "Get one ticket with its details.",
      "method": "GET",
      "path": "/api/tickets/{id}",
      "input": { "id": { "type": "string" } }
    },
    {
      "name": "add_comment",
      "description": "Add a comment to a ticket.",
      "method": "POST",
      "path": "/api/tickets/{id}/comments",
      "input": { "id": { "type": "string" }, "text": { "type": "string", "maxLength": 4000 } },
      "required": ["text"]
    }
  ]
}
```

- `name`: lowercase letters, digits and underscores.
- `path`: added to the base URL. A `{placeholder}` becomes a required field.
- `input`: the fields Claude may fill in, written as JSON Schema. Claude can't send any field that isn't listed.
- For GET and DELETE, the other fields go in the query string. For POST, PUT and PATCH, they go in a JSON body. Use `"query": ["field"]` to send a field in the query string instead, or `"bodyParam": "field"` to send one field as the whole body.
- `kind`: GET actions are `read` and everything else is `write`. A POST that only searches can be marked `"kind": "read"`.

## What it costs

Container Apps gives each subscription 180,000 vCPU-seconds, 360,000 GiB-seconds and 2 million requests free every month. In this subscription, the platform's two containers run all the time, so they use that allowance up early in the month. The connector is therefore billed at the normal per-second rate, but only while it runs. It scales to zero a few minutes after the last request, and it costs nothing while it's stopped.

Nothing else costs extra:

- There is no new environment or registry, because the connector uses the platform's.
- The image is built on GitHub's runner, not with ACR Tasks.
- The image adds a few tens of MB to the registry's included storage.

To see the actual amount, filter **Cost Management** by the resource `ca-app-connector`.

## Security

- **Token.** Every request must carry the 64-character random token, and tokens are compared in constant time. Requests without a valid token are refused and logged with their IP address. The token is stored as a secret of the container app and never appears in GitHub logs. Use the `rotate_token` option to change it.
- **Read-only by default.** Write actions are hidden from Claude until you run the workflow with `allow_writes`. Even then, the write tool is marked as destructive. Claude asks for your approval when it wants to use a connector's tools, so don't choose **Allow always** for `run_write_action`. Chatdesk asks you before every change.
- **Only the configured app is contacted.** Requests go only to the base URL, with the method and path from the configuration. Claude only fills in field values. Path values are encoded, and a value that contains `/` or `\`, or is `.` or `..`, is refused. Redirects to other addresses are never followed. Input is checked against each action's fields before any call, and unknown fields are refused.
- **Credentials stay separate.** Claude never sees the app's API key, and the app never sees the connector token.
- **Least privilege.** The connector has its own identity, which can only pull images. Give it its own API key for the app too, with the fewest permissions that work.
- **Limits.** Answers are capped at 100 KB, and calls time out after 20 seconds. Requests are rate limited.
- **Logs.** The connector's logs go to the platform's Log Analytics workspace. They hold action names, status codes and timings, never data. The platform's error alert only counts `ca-enrich-api`, so the connector can't set it off.
- **Prompt injection.** Text stored in the app could try to steer Claude. Keep changes switched off unless you need them, and read every approval request.
- **Supply chain.** The image runs as a non-root user and contains no secrets. Packages are locked in `package-lock.json`, and the workflow's actions are pinned to exact commits.

## Removing it

In Azure Cloud Shell:

```bash
az containerapp delete -n ca-app-connector -g RG-Ticket-Enrichment --yes
az identity delete -n id-app-connector -g RG-Security
```

Then remove App Connector from Claude's connectors. Don't delete the resource group: the platform lives in it too. (`deploy/teardown.sh` checks for this and deletes only the connector.)

## Troubleshooting

| Problem | What to do |
|---|---|
| The first request times out | Azure was starting the container. Ask again. |
| Claude says unauthorized (401) | Check the token, and that **Send as** is **Authorization: Bearer**. |
| No write actions | Changes are off. Run the workflow with `allow_writes`. |
| "Couldn't load your app's actions" | Check `APP_CONNECTOR_OPENAPI_URL`. The reason is in the logs: `az containerapp logs show -n ca-app-connector -g RG-Ticket-Enrichment --tail 50` |
| "Couldn't reach the app" | The base URL must be reachable from the Container Apps environment, and the app must accept calls from it. |
| The image pull fails right after the first run | A new AcrPull permission can take a few minutes to apply. Run the workflow again. |
| Chatdesk says App Connector isn't connected | The connector's name in Claude must be exactly `App Connector`. |

## Deploying by hand

`deploy/deploy.sh` does the actual deployment, and the workflow calls it. You can also run it yourself in Azure Cloud Shell, for example in another subscription. In that case it creates its own resource group and an environment without Log Analytics, and it takes its image from ghcr.io. Its settings:

| Setting | Default | What it does |
|---|---|---|
| `IMAGE` | (required) | The container image |
| `RESOURCE_GROUP` | `rg-app-connector` | Resource group to create or use |
| `LOCATION` | `westeurope` | Azure region |
| `ENVIRONMENT_NAME` | `cae-app-connector` | Environment to create when `ENVIRONMENT_ID` isn't set |
| `ENVIRONMENT_ID` | (none) | Use an existing Container Apps environment (its full resource ID) |
| `CONTAINER_APP` | `app-connector` | Container app name |
| `REGISTRY_SERVER` / `REGISTRY_IDENTITY` | (none) | A private Azure Container Registry, and a managed identity with AcrPull on it |
| `GHCR_USERNAME` / `GHCR_TOKEN` | (none) | A private image on ghcr.io |
| `APP_NAME`, `APP_BASE_URL`, `APP_AUTH_HEADER`, `APP_AUTH_VALUE`, `APP_HEADERS_JSON` | | The app, as in the table above |
| `OPENAPI_URL`, `OPENAPI_INCLUDE`, `OPENAPI_EXCLUDE`, `ACTIONS_FILE`, `READ_ACTIONS` | | Which actions Claude gets |
| `ALLOW_WRITES`, `ROTATE_TOKEN`, `RESTRICT_TO_ANTHROPIC` | `false` | As the workflow options |
| `UPSTREAM_TIMEOUT_MS`, `MAX_RESPONSE_BYTES`, `RATE_LIMIT_PER_MINUTE` | `20000`, `100000`, `120` | Limits |
| `YES` | `false` | Skip the confirmation question |

## Run it on your own computer

Requires Node.js 22 or newer.

```bash
npm ci
npm test
ALLOW_NO_AUTH=true npm start     # demo on http://localhost:8080/mcp, without a token (local testing only)
```

## Files

```
src/server.js        HTTP server: /mcp, /healthz, token check, rate limit
src/tools.js         The three tools: list_actions, run_read_action, run_write_action
src/actions.js       actions.json parsing and checks
src/openapi.js       OpenAPI 3 / Swagger 2.0 to actions
src/upstream.js      Calls to the app (address and path safety, limits)
src/demo.js          Built-in demo to-do list
src/check.js         Settings check (npm run check)
deploy/deploy.sh     Creates or updates the connector (the workflow runs this)
deploy/teardown.sh   Removes it again
config/actions.example.json   Example actions file
```
