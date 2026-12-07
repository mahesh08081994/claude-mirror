#!/usr/bin/env bash
# Removes App Connector from Azure.
# - If its resource group holds only the connector and its environment (what deploy.sh
#   creates on its own), the whole group is deleted.
# - If the group holds anything else (for example when the connector runs next to another
#   platform), only the connector's container app is deleted and everything else stays.
set -euo pipefail
RESOURCE_GROUP="${RESOURCE_GROUP:-rg-app-connector}"
CONTAINER_APP="${CONTAINER_APP:-app-connector}"
ENVIRONMENT_NAME="${ENVIRONMENT_NAME:-cae-app-connector}"

command -v az >/dev/null || { echo "The Azure CLI (az) isn't installed. Use Azure Cloud Shell." >&2; exit 1; }
if ! az group show -n "$RESOURCE_GROUP" -o none 2>/dev/null; then
  echo "There's no resource group named $RESOURCE_GROUP in this subscription. Nothing to delete."
  exit 0
fi

others="$(az resource list -g "$RESOURCE_GROUP" \
  --query "[?!(type=='Microsoft.App/containerApps' && name=='$CONTAINER_APP') && !(type=='Microsoft.App/managedEnvironments' && name=='$ENVIRONMENT_NAME')].name" -o tsv)"

if [[ -n "$others" ]]; then
  if ! az containerapp show -n "$CONTAINER_APP" -g "$RESOURCE_GROUP" -o none 2>/dev/null; then
    echo "There's no container app named $CONTAINER_APP in $RESOURCE_GROUP. Nothing to delete."
    exit 0
  fi
  echo "$RESOURCE_GROUP also holds other resources, so only the container app $CONTAINER_APP will be deleted."
  read -r -p "Type the container app's name to confirm: " answer
  if [[ "$answer" != "$CONTAINER_APP" ]]; then echo "Stopped. Nothing was deleted."; exit 1; fi
  az containerapp delete -n "$CONTAINER_APP" -g "$RESOURCE_GROUP" --yes -o none
  echo "Deleted $CONTAINER_APP. If a workflow also created an identity for it, delete that too, for example:"
  echo "  az identity delete -n id-app-connector -g RG-Security"
else
  echo "This deletes the resource group \"$RESOURCE_GROUP\" and everything in it:"
  az resource list -g "$RESOURCE_GROUP" --query "[].{name:name, type:type}" -o table
  read -r -p "Type the resource group name to confirm: " answer
  if [[ "$answer" != "$RESOURCE_GROUP" ]]; then echo "Stopped. Nothing was deleted."; exit 1; fi
  az group delete -n "$RESOURCE_GROUP" --yes --no-wait
  echo "Deleting in the background (a few minutes)."
fi
echo "Also remove App Connector from Claude's connectors."
