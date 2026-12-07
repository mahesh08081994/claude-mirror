#!/usr/bin/env bash
# Deploys or updates App Connector on Azure Container Apps, set up to stay free:
# Consumption plan, scales to zero when idle, no Log Analytics workspace, and
# no Azure Container Registry (the image comes from GitHub's registry).
#
# Run it in Azure Cloud Shell (Bash), or anywhere the Azure CLI is signed in:
#   IMAGE=ghcr.io/<your-github-name>/<repo>:latest ./deploy/deploy.sh
#
# Run it again any time to change settings or pick up a new image. See README.md
# for every setting. In GitHub Actions it never prints the token: it writes a job
# summary that says where to read it in Azure instead.
set -euo pipefail

# ----- settings (override any of these with environment variables) -----
IMAGE="${IMAGE:-}"
RESOURCE_GROUP="${RESOURCE_GROUP:-rg-app-connector}"
LOCATION="${LOCATION:-westeurope}"
ENVIRONMENT_NAME="${ENVIRONMENT_NAME:-cae-app-connector}"
CONTAINER_APP="${CONTAINER_APP:-app-connector}"
ENVIRONMENT_ID="${ENVIRONMENT_ID:-}"        # use an existing Container Apps environment (its full resource ID)
REGISTRY_SERVER="${REGISTRY_SERVER:-}"      # a private Azure Container Registry, like myacr.azurecr.io
REGISTRY_IDENTITY="${REGISTRY_IDENTITY:-}"  # resource ID of a managed identity with AcrPull on that registry

APP_NAME="${APP_NAME:-}"
APP_BASE_URL="${APP_BASE_URL:-}"
APP_AUTH_HEADER="${APP_AUTH_HEADER:-Authorization}"
APP_AUTH_VALUE="${APP_AUTH_VALUE:-}"
APP_HEADERS_JSON="${APP_HEADERS_JSON:-}"
OPENAPI_URL="${OPENAPI_URL:-}"
OPENAPI_INCLUDE="${OPENAPI_INCLUDE:-}"
OPENAPI_EXCLUDE="${OPENAPI_EXCLUDE:-}"
READ_ACTIONS="${READ_ACTIONS:-}"
ACTIONS_FILE="${ACTIONS_FILE:-}"
ALLOW_WRITES="${ALLOW_WRITES:-false}"
RESTRICT_TO_ANTHROPIC="${RESTRICT_TO_ANTHROPIC:-false}"
ROTATE_TOKEN="${ROTATE_TOKEN:-false}"
UPSTREAM_TIMEOUT_MS="${UPSTREAM_TIMEOUT_MS:-}"
MAX_RESPONSE_BYTES="${MAX_RESPONSE_BYTES:-}"
RATE_LIMIT_PER_MINUTE="${RATE_LIMIT_PER_MINUTE:-}"
LOG_LEVEL="${LOG_LEVEL:-}"
GHCR_USERNAME="${GHCR_USERNAME:-}"
GHCR_TOKEN="${GHCR_TOKEN:-}"
YES="${YES:-false}"

# Anthropic's published outbound IP ranges, used only with RESTRICT_TO_ANTHROPIC=true.
# Source: https://platform.claude.com/docs/en/api/ip-addresses
ANTHROPIC_RANGES=("160.79.104.0/21" "153.61.208.0/20")

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
say()  { printf '\n\033[1m%s\033[0m\n' "$*"; }
info() { printf '  %s\n' "$*"; }
warn() { printf '  \033[33mNote:\033[0m %s\n' "$*"; }
die()  { printf '\n\033[31mError:\033[0m %s\n' "$*" >&2; exit 1; }
is_true() { [[ "${1,,}" =~ ^(1|true|yes|on)$ ]]; }
in_ci=false
[[ "${GITHUB_ACTIONS:-}" == "true" ]] && in_ci=true
tf() { if is_true "$1"; then echo true; else echo false; fi; }
az_quiet() { az "$@" -o none --only-show-errors; }

# ----- checks before touching Azure -----
command -v az >/dev/null || die "The Azure CLI (az) isn't installed. Use Azure Cloud Shell, or install it: https://aka.ms/azure-cli"
command -v curl >/dev/null || die "curl is needed."
[[ -n "$IMAGE" ]] || die "Set IMAGE to your container image, for example:
  IMAGE=ghcr.io/<your-github-name>/<repo>:latest ./deploy/deploy.sh"
[[ "$IMAGE" != *"<"* && "$IMAGE" != *">"* ]] || die "Replace the <...> parts of IMAGE with your own names."
[[ "$IMAGE" == "${IMAGE,,}" ]] || die "IMAGE must be all lowercase (GitHub's registry needs that): ${IMAGE,,}"
if [[ -n "$GHCR_TOKEN" && -z "$GHCR_USERNAME" ]]; then die "Set GHCR_USERNAME (your GitHub user name) together with GHCR_TOKEN."; fi
if [[ -n "$REGISTRY_SERVER" || -n "$REGISTRY_IDENTITY" ]]; then
  [[ -n "$REGISTRY_SERVER" && -n "$REGISTRY_IDENTITY" ]] || die "Set REGISTRY_SERVER and REGISTRY_IDENTITY together."
  [[ -z "$GHCR_TOKEN" ]] || die "Use either REGISTRY_SERVER/REGISTRY_IDENTITY or GHCR_USERNAME/GHCR_TOKEN, not both."
fi
env_label="$ENVIRONMENT_NAME"
[[ -n "$ENVIRONMENT_ID" ]] && env_label="${ENVIRONMENT_ID##*/} (existing)"

if [[ -n "$ACTIONS_FILE" && -n "$OPENAPI_URL" ]]; then die "Set ACTIONS_FILE or OPENAPI_URL, not both."; fi
mode=demo
if [[ -n "$ACTIONS_FILE" || -n "$OPENAPI_URL" ]]; then
  mode=app
  [[ -n "$APP_BASE_URL" ]] || die "Set APP_BASE_URL to your app's API address, like https://api.example.com"
  [[ "$APP_BASE_URL" == https://* ]] || die "APP_BASE_URL must start with https://"
elif [[ -n "$APP_BASE_URL" ]]; then
  die "APP_BASE_URL is set, but OPENAPI_URL and ACTIONS_FILE aren't. Set one of them so the connector knows what it may do."
fi

actions_json=""
if [[ -n "$ACTIONS_FILE" ]]; then
  [[ -f "$ACTIONS_FILE" ]] || die "Can't find ACTIONS_FILE: $ACTIONS_FILE"
  if command -v jq >/dev/null; then actions_json="$(jq -c . "$ACTIONS_FILE")" || die "ACTIONS_FILE isn't valid JSON."
  else actions_json="$(python3 -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1])), separators=(",",":")))' "$ACTIONS_FILE")" || die "ACTIONS_FILE isn't valid JSON."
  fi
  (( ${#actions_json} <= 100000 )) || die "ACTIONS_FILE is larger than 100 KB once compacted. Use OPENAPI_URL, or split out actions you don't need."
fi

sub="$(az account show --query "[name, id]" -o tsv 2>/dev/null | paste -sd ' ')" || die "Sign in first with: az login"
[[ -n "$sub" ]] || die "Sign in first with: az login"
exists=false
if az containerapp show -n "$CONTAINER_APP" -g "$RESOURCE_GROUP" -o none 2>/dev/null; then exists=true; fi

if [[ "$mode" == app ]]; then
  saved_auth=""
  if $exists && [[ -z "$APP_AUTH_VALUE" ]]; then
    saved_auth="$(az containerapp secret show -n "$CONTAINER_APP" -g "$RESOURCE_GROUP" --secret-name app-auth-value --query value -o tsv 2>/dev/null || true)"
  fi
  if [[ -z "$APP_AUTH_VALUE" && -t 0 ]]; then
    printf '  Your app reads its API key from the "%s" header.\n' "$APP_AUTH_HEADER"
    if [[ -n "$saved_auth" ]]; then
      read -r -s -p "  Paste a new value, or press Enter to keep the one already saved (input is hidden): " APP_AUTH_VALUE
    else
      read -r -s -p "  Paste the value to send (for example: Bearer abc123). Input is hidden; press Enter for none: " APP_AUTH_VALUE
    fi
    echo
  fi
  if [[ -z "$APP_AUTH_VALUE" && -n "$saved_auth" ]]; then APP_AUTH_VALUE="$saved_auth"; fi
  if [[ "${APP_AUTH_VALUE,,}" == none ]]; then APP_AUTH_VALUE=""; fi
fi

# Check the action settings locally when Node.js 20+ is available (Cloud Shell has it).
if [[ "$mode" == app ]] && command -v node >/dev/null && command -v npm >/dev/null \
   && node -e 'process.exit(+process.versions.node.split(".")[0] >= 20 ? 0 : 1)'; then
  say "Checking your settings"
  if [[ ! -d "$ROOT/node_modules" ]]; then
    (cd "$ROOT" && npm ci --omit=dev --no-audit --no-fund --loglevel=error >/dev/null) || die "Couldn't install packages for the settings check (npm ci)."
  fi
  check_args=()
  if [[ -n "$ACTIONS_FILE" ]]; then check_args=(--actions "$ACTIONS_FILE"); else check_args=(--openapi "$OPENAPI_URL"); fi
  (cd "$ROOT" && APP_NAME="$APP_NAME" APP_BASE_URL="$APP_BASE_URL" APP_AUTH_HEADER="$APP_AUTH_HEADER" APP_AUTH_VALUE="$APP_AUTH_VALUE" \
    APP_HEADERS_JSON="$APP_HEADERS_JSON" OPENAPI_INCLUDE="$OPENAPI_INCLUDE" OPENAPI_EXCLUDE="$OPENAPI_EXCLUDE" \
    READ_ACTIONS="$READ_ACTIONS" ALLOW_WRITES="$(tf "$ALLOW_WRITES")" node src/check.js "${check_args[@]}") \
    || die "Fix the problems above, then run this again. Nothing was changed in Azure."
fi

say "About to deploy App Connector"
info "Subscription:   $sub"
info "Resource group: $RESOURCE_GROUP ($LOCATION)"
info "Container app:  $CONTAINER_APP (environment $env_label)"
info "Image:          $IMAGE"
if [[ "$mode" == app ]]; then info "Your app:       $APP_BASE_URL (actions from ${ACTIONS_FILE:-$OPENAPI_URL})"; else info "Your app:       none yet, so the built-in demo is used"; fi
if is_true "$ALLOW_WRITES"; then info "Changes:        allowed when you ask Claude for them"; else info "Changes:        turned off (read-only)"; fi
if ! is_true "$YES"; then
  [[ -t 0 ]] || die "Run this in a terminal, or set YES=true to skip the question."
  read -r -p "  Continue? [y/N] " answer
  [[ "${answer,,}" == y* ]] || die "Stopped. Nothing was changed."
fi

# ----- Azure resources -----
say "Preparing Azure"
if [[ "$(az provider show -n Microsoft.App --query registrationState -o tsv 2>/dev/null || true)" != "Registered" ]]; then
  info "Registering the Microsoft.App resource provider (one time, about a minute)..."
  az_quiet provider register -n Microsoft.App --wait
fi
if ! az group show -n "$RESOURCE_GROUP" -o none 2>/dev/null; then
  info "Creating resource group $RESOURCE_GROUP..."
  az_quiet group create -n "$RESOURCE_GROUP" -l "$LOCATION"
fi
if [[ -n "$ENVIRONMENT_ID" ]]; then
  az containerapp env show --ids "$ENVIRONMENT_ID" -o none 2>/dev/null || die "Can't find the Container Apps environment $ENVIRONMENT_ID"
  environment="$ENVIRONMENT_ID"
else
  if ! az containerapp env show -n "$ENVIRONMENT_NAME" -g "$RESOURCE_GROUP" -o none 2>/dev/null; then
    info "Creating the Container Apps environment, without a Log Analytics workspace (a few minutes)..."
    az_quiet containerapp env create -n "$ENVIRONMENT_NAME" -g "$RESOURCE_GROUP" -l "$LOCATION" --logs-destination none
  fi
  environment="$ENVIRONMENT_NAME"
fi

token=""
new_token=false
if $exists && ! is_true "$ROTATE_TOKEN"; then
  token="$(az containerapp secret show -n "$CONTAINER_APP" -g "$RESOURCE_GROUP" --secret-name connector-token --query value -o tsv 2>/dev/null || true)"
fi
if [[ -z "$token" ]]; then
  token="$(openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  new_token=true
fi
if $in_ci; then echo "::add-mask::$token"; fi

secrets=("connector-token=$token")
envs=("CONNECTOR_TOKEN=secretref:connector-token" "ALLOW_WRITES=$(tf "$ALLOW_WRITES")" "CONFIG_STAMP=$(date +%s)")
[[ -n "$APP_NAME" ]] && envs+=("APP_NAME=$APP_NAME")
for v in UPSTREAM_TIMEOUT_MS MAX_RESPONSE_BYTES RATE_LIMIT_PER_MINUTE LOG_LEVEL; do
  if [[ -n "${!v}" ]]; then envs+=("$v=${!v}"); fi
done
if [[ "$mode" == app ]]; then
  envs+=("APP_BASE_URL=$APP_BASE_URL" "APP_AUTH_HEADER=$APP_AUTH_HEADER")
  if [[ -n "$APP_AUTH_VALUE" ]]; then secrets+=("app-auth-value=$APP_AUTH_VALUE"); envs+=("APP_AUTH_VALUE=secretref:app-auth-value"); fi
  if [[ -n "$APP_HEADERS_JSON" ]]; then secrets+=("app-headers-json=$APP_HEADERS_JSON"); envs+=("APP_HEADERS_JSON=secretref:app-headers-json"); fi
  if [[ -n "$actions_json" ]]; then secrets+=("actions-json=$actions_json"); envs+=("ACTIONS_JSON=secretref:actions-json"); fi
  [[ -n "$OPENAPI_URL" ]] && envs+=("OPENAPI_URL=$OPENAPI_URL")
  [[ -n "$OPENAPI_INCLUDE" ]] && envs+=("OPENAPI_INCLUDE=$OPENAPI_INCLUDE")
  [[ -n "$OPENAPI_EXCLUDE" ]] && envs+=("OPENAPI_EXCLUDE=$OPENAPI_EXCLUDE")
  [[ -n "$READ_ACTIONS" ]] && envs+=("READ_ACTIONS=$READ_ACTIONS")
fi

size=(--min-replicas 0 --max-replicas 1 --cpu 0.25 --memory 0.5Gi)
if ! $exists; then
  say "Creating the container app"
  registry=()
  [[ -n "$GHCR_TOKEN" ]] && registry=(--registry-server ghcr.io --registry-username "$GHCR_USERNAME" --registry-password "$GHCR_TOKEN")
  [[ -n "$REGISTRY_SERVER" ]] && registry=(--registry-server "$REGISTRY_SERVER" --registry-identity "$REGISTRY_IDENTITY")
  az_quiet containerapp create -n "$CONTAINER_APP" -g "$RESOURCE_GROUP" --environment "$environment" \
    --image "$IMAGE" "${registry[@]}" --ingress external --target-port 8080 "${size[@]}" \
    --secrets "${secrets[@]}" --env-vars "${envs[@]}"
else
  say "Updating the container app"
  if [[ -n "$GHCR_TOKEN" ]]; then az_quiet containerapp registry set -n "$CONTAINER_APP" -g "$RESOURCE_GROUP" --server ghcr.io --username "$GHCR_USERNAME" --password "$GHCR_TOKEN"; fi
  if [[ -n "$REGISTRY_SERVER" ]]; then
    az_quiet containerapp identity assign -n "$CONTAINER_APP" -g "$RESOURCE_GROUP" --user-assigned "$REGISTRY_IDENTITY"
    az_quiet containerapp registry set -n "$CONTAINER_APP" -g "$RESOURCE_GROUP" --server "$REGISTRY_SERVER" --identity "$REGISTRY_IDENTITY"
  fi
  az_quiet containerapp secret set -n "$CONTAINER_APP" -g "$RESOURCE_GROUP" --secrets "${secrets[@]}"
  az_quiet containerapp update -n "$CONTAINER_APP" -g "$RESOURCE_GROUP" --image "$IMAGE" "${size[@]}" --replace-env-vars "${envs[@]}"
  in_use=" ${secrets[*]%%=*} "
  for s in app-auth-value app-headers-json actions-json; do
    if [[ "$in_use" != *" $s "* ]] && az containerapp secret show -n "$CONTAINER_APP" -g "$RESOURCE_GROUP" --secret-name "$s" -o none 2>/dev/null; then
      az_quiet containerapp secret remove -n "$CONTAINER_APP" -g "$RESOURCE_GROUP" --secret-names "$s" || warn "Couldn't remove the unused secret $s. It's harmless; remove it later in the portal if you like."
    fi
  done
fi

fqdn="$(az containerapp show -n "$CONTAINER_APP" -g "$RESOURCE_GROUP" --query properties.configuration.ingress.fqdn -o tsv)"
[[ -n "$fqdn" ]] || die "Couldn't read the connector's address."
url="https://$fqdn/mcp"

# ----- check it answers (before any IP restriction, so this shell can still reach it) -----
say "Waiting for the new version to start (up to about 3 minutes)"
for _ in $(seq 1 30); do
  read -r latest ready < <(az containerapp show -n "$CONTAINER_APP" -g "$RESOURCE_GROUP" --query "[properties.latestRevisionName, properties.latestReadyRevisionName]" -o tsv | paste -sd ' ')
  [[ -n "$latest" && "$latest" == "$ready" ]] && break
  sleep 6
done
healthy=false
for _ in $(seq 1 20); do
  if curl -fsS --max-time 30 "https://$fqdn/healthz" >/dev/null 2>&1; then healthy=true; break; fi
  sleep 6
done
$healthy || die "The connector didn't answer at https://$fqdn/healthz. See what it logged:
  az containerapp logs show -n $CONTAINER_APP -g $RESOURCE_GROUP --tail 50"

rpc() { # sends one MCP request with the token (kept off the command line)
  curl -sS --max-time 60 -X POST "$url" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
    -H "MCP-Protocol-Version: 2025-06-18" --data "$1" --config - <<<"header = \"Authorization: Bearer $token\"" || true
}
init="$(rpc '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"deploy-check","version":"1"}}}')"
[[ "$init" == *'"serverInfo"'* ]] || die "The connector is running but didn't answer an MCP request. See its logs:
  az containerapp logs show -n $CONTAINER_APP -g $RESOURCE_GROUP --tail 50"
listing="$(rpc '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_actions","arguments":{}}}')"
if [[ "$listing" == *'"isError":true'* ]]; then
  warn "The connector is up, but couldn't load your app's actions. It will retry on its own; see its logs for the reason:"
  info "az containerapp logs show -n $CONTAINER_APP -g $RESOURCE_GROUP --tail 50"
else
  if command -v jq >/dev/null; then count="$(jq -r '.result.structuredContent.actions | length' <<<"$listing" 2>/dev/null || echo "?")"
  else count="$(grep -o '\\"kind\\":' <<<"$listing" | wc -l | tr -d ' ')"; fi
  info "It answers, with $count action(s) available to Claude."
fi

# ----- optional: only Anthropic's addresses may reach the connector -----
rules="$(az containerapp ingress access-restriction list -n "$CONTAINER_APP" -g "$RESOURCE_GROUP" --query "[].name" -o tsv 2>/dev/null || true)"
if is_true "$RESTRICT_TO_ANTHROPIC"; then
  i=0
  for cidr in "${ANTHROPIC_RANGES[@]}"; do
    i=$((i + 1))
    az_quiet containerapp ingress access-restriction set -n "$CONTAINER_APP" -g "$RESOURCE_GROUP" --rule-name "anthropic-$i" --ip-address "$cidr" --action Allow --description "Anthropic outbound range"
  done
  info "Only Anthropic's published IP ranges can reach the connector now (other addresses are refused)."
else
  for r in $rules; do
    if [[ "$r" == anthropic-* ]]; then az_quiet containerapp ingress access-restriction remove -n "$CONTAINER_APP" -g "$RESOURCE_GROUP" --rule-name "$r"; fi
  done
fi

say "Done. App Connector is ready."
info "Connector URL:  $url"
read_token="az containerapp secret show -n $CONTAINER_APP -g $RESOURCE_GROUP --secret-name connector-token --query value -o tsv"
if $in_ci; then
  if $new_token; then state="new"; else state="unchanged"; fi
  info "Token:          $state. It stays in Azure and is never printed here. Read it with:"
  info "  $read_token"
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    if $new_token; then token_row="**new**: add it to Claude (see below)"; else token_row="unchanged"; fi
    if is_true "$ALLOW_WRITES"; then changes_row="allowed, and you approve each one"; else changes_row="turned off (read-only)"; fi
    if [[ "$mode" == app ]]; then target_row="$APP_BASE_URL"; else target_row="the built-in demo"; fi
    {
      echo "## App Connector deployed"
      echo ""
      echo "| | |"
      echo "|---|---|"
      echo "| Connector URL | $url |"
      echo "| Token | $token_row |"
      echo "| Changes | $changes_row |"
      echo "| Works with | $target_row |"
      echo ""
      echo "Read the token in Azure Cloud Shell. It's never shown in these logs:"
      echo ""
      echo "    $read_token"
      echo ""
      echo "Add it to Claude: **Customize > Connectors > + Add > Add custom connector**. Use the URL above and the name **App Connector**. Set the sign-in method to **API key**, paste the token, and set **Send as** to **Authorization: Bearer**."
    } >> "$GITHUB_STEP_SUMMARY"
  fi
  exit 0
fi
if $new_token; then
  info "Token:          $token"
  warn "Copy the token into Claude now and keep it private, like a password."
else
  info "Token:          unchanged. To see it again:"
  info "  $read_token"
fi
if $new_token; then
cat <<EOF

Add it to Claude (one time):
  1. In Claude, open Customize > Connectors, click "+ Add", then "Add custom connector".
  2. URL: $url
  3. Name: App Connector   (keep this exact name, so Chatdesk can find it)
  4. Sign-in method: API key. Paste the token, and set "Send as" to "Authorization: Bearer".
  5. Click Add, then in a chat ask: "Using App Connector, what can you do in my app?"
EOF
fi
