#!/usr/bin/env bash
# Deletes everything deploy.sh created: the resource group with the connector
# and its Container Apps environment. Nothing else in your subscription is touched.
set -euo pipefail
RESOURCE_GROUP="${RESOURCE_GROUP:-rg-app-connector}"

command -v az >/dev/null || { echo "The Azure CLI (az) isn't installed. Use Azure Cloud Shell." >&2; exit 1; }
if ! az group show -n "$RESOURCE_GROUP" -o none 2>/dev/null; then
  echo "There's no resource group named $RESOURCE_GROUP in this subscription. Nothing to delete."
  exit 0
fi
echo "This deletes the resource group \"$RESOURCE_GROUP\" and everything in it:"
az resource list -g "$RESOURCE_GROUP" --query "[].{name:name, type:type}" -o table
read -r -p "Type the resource group name to confirm: " answer
if [[ "$answer" != "$RESOURCE_GROUP" ]]; then echo "Stopped. Nothing was deleted."; exit 1; fi
az group delete -n "$RESOURCE_GROUP" --yes --no-wait
echo "Deleting in the background (a few minutes). Also remove App Connector from Claude's connectors."
