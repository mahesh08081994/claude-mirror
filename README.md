# App Connector

App Connector is a small server that lets Claude work with your own application. You run it on Azure Container Apps and add it to Claude as a custom connector. Claude, and Chatdesk, can then read data from your app and, if you switch it on, make changes there when you ask.

It works with your existing Claude Pro plan. The connector doesn't use any Claude credentials. Claude calls it the same way it calls any other connector.

```
Claude or Chatdesk ──HTTPS + token──▶ App Connector (Azure Container Apps) ──HTTPS + your API key──▶ your app's API
```

Out of the box it runs a **built-in demo** (a small to-do list), so you can test the whole setup before you connect your real app.

## What it costs

The setup is designed to cost nothing:

- **Azure Container Apps, Consumption plan.** The app scales to zero when nobody uses it. Each subscription gets 180,000 vCPU-seconds, 360,000 GiB-seconds and 2 million requests free every month. The connector uses the smallest size (0.25 vCPU, 0.5 GiB), so it can run for about 200 hours a month before any charge. It stops a few minutes after the last request.
- **No Log Analytics workspace.** The environment is created with `--logs-destination none`, so there are no log ingestion charges.
- **No Azure Container Registry.** The image is built by GitHub Actions and stored in GitHub's container registry (ghcr.io). Both are free for public images and public repositories. A private repository also works: the build fits easily in the monthly free Actions allowance.
- **Azure Cloud Shell** with "No storage account required" for running the deploy script.

For peace of mind, add a budget alert. In the Azure portal open **Cost Management > Budgets** and create a small monthly budget, such as 1 in your currency, with an email alert. Budgets are free.

## What you need

- An Azure subscription where you can create a resource group.
- A GitHub account.
- Claude (Pro is enough). Chatdesk is optional.

## Step 1: Build the image on GitHub

The easiest way is from Azure Cloud Shell, which already has `git` and the GitHub CLI.

1. Open the [Azure portal](https://portal.azure.com) and start **Cloud Shell** from the top bar. Choose **Bash**, then **No storage account required**, pick your subscription and select **Apply**.
2. Upload `app-connector.zip` with **Manage files > Upload**, then run:
   ```bash
   unzip app-connector.zip && cd app-connector
   gh auth login --scopes workflow     # GitHub.com > HTTPS > log in with a web browser
   git config --global user.name "Your Name" && git config --global user.email "you@example.com"
   git init -b main && git add . && git commit -m "App Connector"
   gh repo create app-connector --private --source . --push
   ```
   The `workflow` scope is needed because the repository contains the build workflow.
3. On GitHub, open the repository's **Actions** tab and wait for **Build image** to finish (about 2 minutes).
4. Make the image public, so Azure can pull it without a password. Open your GitHub profile, then **Packages > app-connector > Package settings > Change visibility > Public**. The image contains only this generic code; your settings and keys are never in it.

   To keep the image private instead, create a GitHub token (classic) with only the `read:packages` scope. Then set `GHCR_USERNAME` and `GHCR_TOKEN` when you deploy.

Prefer the GitHub website? Create a repository, then upload every file from the zip with **Add file > Upload files**. Check that `.github/workflows/build.yml` was uploaded, because some computers hide folders whose names start with a dot.

## Step 2: Deploy to Azure

In Cloud Shell, inside the `app-connector` folder, run this. Replace `<you>` with your GitHub user name in lowercase.

```bash
IMAGE=ghcr.io/<you>/app-connector:latest ./deploy/deploy.sh
```

The script:

- creates the resource group `rg-app-connector` in `westeurope`
- creates a Container Apps environment without Log Analytics
- creates the container app (scale to zero, at most 1 replica)
- checks that the connector answers
- prints the **connector URL** and a new random **token**

To use another region, add `LOCATION=<region>` before the command, for example `LOCATION=centralindia`.

## Step 3: Add the connector to Claude

1. In Claude, open **Customize > Connectors**, click **+ Add**, then **Add custom connector**.
2. **URL:** the connector URL that the script printed (it ends in `/mcp`).
3. **Name:** `App Connector`. Keep this exact name, because Chatdesk looks for it.
4. **Sign-in method:** **API key**. Paste the token, and set **Send as** to **Authorization: Bearer**.
5. Click **Add**.

Try it in a new chat: *"Using App Connector, which tasks are still to do?"*

The first request after a quiet period can take 10 to 30 seconds while Azure starts the container. If Claude reports a timeout, simply ask again.

## Step 4: Use it in Chatdesk

Open Chatdesk and ask something about your app, such as *"What tasks are open in my app?"*. The first time, Claude asks you to allow Chatdesk to use the connector.

When changes are switched on and Claude wants to change something, Chatdesk shows an **Allow / Don't allow** card first. Nothing changes unless you click Allow. You can switch App Connector off in Chatdesk's **Settings**.

## Step 5: Connect your real app

Your app needs an HTTP API that Azure can reach over HTTPS. There are two ways to tell the connector what it may do.

**A. From your app's OpenAPI (Swagger) document.** GET operations become read actions. POST, PUT, PATCH and DELETE operations become write actions.

```bash
IMAGE=ghcr.io/<you>/app-connector:latest \
APP_BASE_URL=https://api.yourapp.com \
OPENAPI_URL=https://api.yourapp.com/openapi.json \
OPENAPI_INCLUDE="tag:tickets,getUser" \
./deploy/deploy.sh
```

**B. From a short `actions.json` file** that lists exactly what's allowed. Copy `config/actions.example.json` to `config/actions.json` and edit it:

```bash
IMAGE=ghcr.io/<you>/app-connector:latest \
APP_BASE_URL=https://api.yourapp.com \
ACTIONS_FILE=config/actions.json \
./deploy/deploy.sh
```

The script asks for the value of your app's API key header (what you type isn't shown). It then checks your settings and lists the actions Claude will get, before it changes anything in Azure. You can run that check by itself with:

```bash
npm ci && npm run check -- --actions config/actions.json
```

**Turning on changes.** Add `ALLOW_WRITES=true` to the command. Until then, write actions are hidden from Claude completely.

**Re-running.** Run the script again whenever you change something. Give all your settings each time, because the script replaces the configuration. The one exception is your app's API key: if you don't give a new one, the saved key is kept. The token stays the same unless you add `ROTATE_TOKEN=true`.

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
- `path`: added to `APP_BASE_URL`. A `{placeholder}` becomes a required field.
- `input`: the fields Claude may fill in, written as JSON Schema. Claude can't send any field that isn't listed here.
- For GET and DELETE, the other fields go in the query string. For POST, PUT and PATCH, they go in a JSON body. Use `"query": ["field"]` to send a field in the query string instead, or `"bodyParam": "field"` to send one field as the whole body.
- `kind`: GET actions are `read` and everything else is `write`. A POST that only searches can be marked `"kind": "read"`.

## Settings

All settings are environment variables for `deploy/deploy.sh`.

| Setting | Default | What it does |
|---|---|---|
| `IMAGE` | (required) | Your image, such as `ghcr.io/<you>/app-connector:latest` |
| `RESOURCE_GROUP` | `rg-app-connector` | Resource group to create or use |
| `LOCATION` | `westeurope` | Azure region |
| `ENVIRONMENT_NAME` | `cae-app-connector` | Container Apps environment name |
| `CONTAINER_APP` | `app-connector` | Container app name |
| `APP_NAME` | from your file or spec | The name Claude uses for your app |
| `APP_BASE_URL` | (none: demo) | Your app's API address, `https://` only |
| `APP_AUTH_HEADER` | `Authorization` | Header that carries your app's API key |
| `APP_AUTH_VALUE` | asked for | The header's value, such as `Bearer abc123` (stored as a secret). Use `none` to remove it |
| `APP_HEADERS_JSON` | (none) | Extra fixed headers, such as `{"X-Tenant":"abc"}` (stored as a secret) |
| `OPENAPI_URL` | (none) | Address of your OpenAPI document (JSON or YAML) |
| `OPENAPI_INCLUDE` / `OPENAPI_EXCLUDE` | (all) | Comma-separated operationIds, `tag:Name`, `/path*` or `GET /path*` |
| `ACTIONS_FILE` | (none) | Path to your actions.json (stored as a secret) |
| `READ_ACTIONS` | (none) | Action names to treat as read-only (never a DELETE) |
| `ALLOW_WRITES` | `false` | Let Claude run write actions |
| `RESTRICT_TO_ANTHROPIC` | `false` | Accept connections only from Anthropic's published IP ranges |
| `ROTATE_TOKEN` | `false` | Make a new connector token |
| `UPSTREAM_TIMEOUT_MS` | `20000` | How long to wait for your app |
| `MAX_RESPONSE_BYTES` | `100000` | Largest answer passed on to Claude |
| `RATE_LIMIT_PER_MINUTE` | `120` | Requests the connector accepts per minute |
| `GHCR_USERNAME` / `GHCR_TOKEN` | (none) | Only for a private image |
| `YES` | `false` | Skip the confirmation question |

## Security

- **Token.** Every request must carry the 64-character random token. Tokens are compared in constant time, and requests without a valid token are refused and logged with their IP address. The token is stored as a Container Apps secret. To change it, run the script with `ROTATE_TOKEN=true` and update the connector in Claude.
- **Read-only by default.** Write actions are hidden until `ALLOW_WRITES=true`. Even then, the write tool is marked as destructive. Claude asks for your approval when it wants to use a connector's tools, so don't choose **Allow always** for `run_write_action`. Chatdesk asks you before every change.
- **Only your app is ever contacted.** Requests go only to `APP_BASE_URL`, with the method and path from your configuration. Claude only fills in field values. Path values are encoded, and a value that contains `/` or `\`, or is `.` or `..`, is refused. Redirects to other addresses are never followed. Input is checked against each action's fields before any call, and unknown fields are refused.
- **Credentials stay separate.** Claude never sees your app's API key, and your app never sees the connector token.
- **Least privilege.** Give the connector its own API key with the fewest permissions that work, ideally read-only.
- **Limits.** Answers are capped (100 KB by default) and calls time out after 20 seconds. Requests are rate limited.
- **Logs.** Nothing is stored, because there is no Log Analytics. The live log stream shows action names, status codes and timings, never your data:
  `az containerapp logs show -n app-connector -g rg-app-connector --follow`
- **Optional IP restriction.** `RESTRICT_TO_ANTHROPIC=true` accepts connections only from [Anthropic's published outbound IP ranges](https://platform.claude.com/docs/en/api/ip-addresses). After that, you can't reach the connector from your own computer for testing.
- **Prompt injection.** Text stored in your app could try to steer Claude. Keep changes switched off unless you need them, and read every approval request.
- **Supply chain.** The image runs as a non-root user and contains no secrets. Packages are locked in `package-lock.json`, and the workflow's actions are pinned to exact commits. Dependabot (`.github/dependabot.yml`) opens weekly update pull requests.

## Updating and removing

- **New code.** Push to `main` and GitHub builds a new image. Deploy it with the exact version tag from the Actions run summary, so Azure fetches the new image:
  `IMAGE=ghcr.io/<you>/app-connector:sha-1a2b3c4 ./deploy/deploy.sh` (plus your settings).
- **Remove everything.** Run `./deploy/teardown.sh`, then remove App Connector from Claude's connectors.

## Troubleshooting

| Problem | What to do |
|---|---|
| First request times out | Azure was starting the container. Ask again. |
| Claude says unauthorized (401) | Check the token, and that **Send as** is **Authorization: Bearer**. |
| No write actions | Changes are off. Deploy again with `ALLOW_WRITES=true`. |
| "Couldn't load your app's actions" | Check `OPENAPI_URL`, and see the reason in the logs (command above). |
| "Couldn't reach the app" | `APP_BASE_URL` must be reachable from the internet. An app on a private network needs a Container Apps environment in your own virtual network, which can add charges. |
| Image pull fails or the app won't start | Make the package public (step 1), or set `GHCR_USERNAME` and `GHCR_TOKEN`. Start-up errors show with `az containerapp logs show -n app-connector -g rg-app-connector --type system`. |
| Chatdesk says App Connector isn't connected | The connector's name in Claude must be exactly `App Connector`. |

## Run it on your own computer

Requires Node.js 22 or newer.

```bash
npm ci
npm test
ALLOW_NO_AUTH=true npm start     # demo on http://localhost:8080/mcp, without a token (local testing only)
```

To explore the tools in a browser, run `npx @modelcontextprotocol/inspector` and connect to `http://localhost:8080/mcp` with **Streamable HTTP**.

## Files

```
src/server.js        HTTP server: /mcp, /healthz, token check, rate limit
src/tools.js         The three tools: list_actions, run_read_action, run_write_action
src/actions.js       actions.json parsing and checks
src/openapi.js       OpenAPI 3 / Swagger 2.0 to actions
src/upstream.js      Calls to your app (address and path safety, limits)
src/demo.js          Built-in demo to-do list
src/check.js         Settings check (npm run check)
deploy/deploy.sh     Create or update everything on Azure Container Apps
deploy/teardown.sh   Delete everything again
config/actions.example.json   Example actions file
.github/workflows/build.yml   Tests, then builds and publishes the image
```
