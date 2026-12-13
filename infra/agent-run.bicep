// Runs a script once in a container that signs in to Azure AI services as the agents' managed identity.
// No API keys: the script asks the identity endpoint for Microsoft Entra tokens.
// Read the output with the container's logs, then delete the container group.

@description('Region for the container. Use the Foundry resource\'s region.')
param location string = resourceGroup().location

@description('Name of the container group.')
param name string = 'agent-run'

@description('Name of the agents\' user-assigned managed identity, from main.bicep.')
param identityName string = 'factory-agents'

@description('OpenAI-compatible base URL of the Foundry resource, from main.bicep\'s outputs.')
param openAiBaseUrl string

@description('Logs Ingestion endpoint where the script may send its runs, from main.bicep\'s outputs. Empty to send nothing.')
param ingestionEndpoint string = ''

@description('Immutable ID of the data collection rule for that endpoint, from main.bicep\'s outputs.')
param ruleId string = ''

@description('The script and its files: a gzipped tar archive, base64-encoded, with run.sh at its root.')
@secure()
param bundle string

@description('Container image. Node 22 and Python 3 on Debian, from Microsoft\'s registry so pulls aren\'t rate limited.')
param image string = 'mcr.microsoft.com/devcontainers/javascript-node:22-bookworm'

resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' existing = {
  name: identityName
}

resource run 'Microsoft.ContainerInstance/containerGroups@2025-09-01' = {
  name: name
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identity.id}': {}
    }
  }
  properties: {
    osType: 'Linux'
    sku: 'Standard'
    restartPolicy: 'Never'
    containers: [
      {
        name: 'agent'
        properties: {
          image: image
          command: [
            '/bin/bash'
            '-c'
            'mkdir -p /work && cd /work && base64 -d <<<"$BUNDLE" | tar xz && unset BUNDLE && exec bash run.sh'
          ]
          environmentVariables: [
            {
              name: 'BUNDLE'
              secureValue: bundle
            }
            {
              // Picks the identity when the script asks for a token.
              name: 'AGENT_CLIENT_ID'
              value: identity.properties.clientId
            }
            {
              name: 'OPENAI_BASE_URL'
              value: openAiBaseUrl
            }
            {
              name: 'FACTORY_INGEST_ENDPOINT'
              value: ingestionEndpoint
            }
            {
              name: 'FACTORY_RULE_ID'
              value: ruleId
            }
          ]
          resources: {
            requests: {
              cpu: 2
              memoryInGB: 4
            }
          }
        }
      }
    ]
  }
}
