// A Foundry resource with one project and a pay-as-you-go gpt-oss-120b deployment.
// No API keys: callers sign in with Microsoft Entra ID, and policies deny AI Services, AI Search
// or storage accounts in this resource group that turn keys back on.
// Deploy at resource-group scope: see AGENTS.md for the commands.

@description('Region for the Foundry resource and the agents\' identity. gpt-oss-120b Global Standard isn\'t offered everywhere: as of December 2026, westus2, westcentralus, ukwest and japanwest.')
param location string = resourceGroup().location

@description('Start of the resource names. A hash of the resource group ID is added to the Foundry resource\'s name to make it, and its subdomain, unique.')
param namePrefix string = 'factory'

@description('Name of the Foundry project.')
param projectName string = 'factory'

@description('gpt-oss-120b version to deploy.')
param gptOssVersion string = '1'

@description('Quota to give the deployment, in units of 1,000 tokens and 1 request per minute. The subscription\'s gpt-oss-120b pool is 5,000 units.')
param gptOssCapacity int = 1000

var accountName = '${namePrefix}-${uniqueString(resourceGroup().id)}'

// Built-in role "Cognitive Services OpenAI User": call deployed models, with no access to keys.
var modelUserRoleId = '5e0bd9bd-7b93-4f28-af87-19fc36ad61bd'

// A person deploying the template gets the role, to use the models from their own computer.
// A service principal deploying it, such as the one Claude Code uses in the cloud, doesn't:
// deployer() has no userPrincipalName for service principals and managed identities.
var deployerIsPerson = !empty(deployer().?userPrincipalName ?? '')

// Built-in policy "Azure AI Services resources should have key access disabled (disable local authentication)".
// It covers AI Services and AI Search. With the Deny effect, a deployment that turns keys back on fails.
resource denyKeys 'Microsoft.Authorization/policyAssignments@2025-03-01' = {
  name: 'deny-ai-keys'
  properties: {
    displayName: 'Deny API keys on AI Services and AI Search'
    policyDefinitionId: tenantResourceId('Microsoft.Authorization/policyDefinitions', '71ef260a-8f18-47b7-abcb-62d0673d94dc')
    parameters: {
      effect: {
        value: 'Deny'
      }
    }
    nonComplianceMessages: [
      {
        message: 'API keys aren\'t allowed here. Set disableLocalAuth to true and sign in with Microsoft Entra ID.'
      }
    ]
  }
}

// Built-in policy "Storage accounts should prevent shared key access", the same guard for storage accounts and SAS tokens
// signed with their keys. Nothing here uses storage yet; this keeps any account added later keyless.
resource denyStorageKeys 'Microsoft.Authorization/policyAssignments@2025-03-01' = {
  name: 'deny-storage-keys'
  properties: {
    displayName: 'Deny shared key access on storage accounts'
    policyDefinitionId: tenantResourceId('Microsoft.Authorization/policyDefinitions', '8c6a50c6-9ffd-4ae7-986f-5fa6111f9a54')
    parameters: {
      effect: {
        value: 'Deny'
      }
    }
    nonComplianceMessages: [
      {
        message: 'Shared keys aren\'t allowed here. Set allowSharedKeyAccess to false and sign in with Microsoft Entra ID.'
      }
    ]
  }
}

resource foundry 'Microsoft.CognitiveServices/accounts@2025-06-01' = {
  name: accountName
  location: location
  kind: 'AIServices'
  sku: {
    name: 'S0'
  }
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    allowProjectManagement: true
    customSubDomainName: accountName
    publicNetworkAccess: 'Enabled'
    disableLocalAuth: true
  }
}

resource project 'Microsoft.CognitiveServices/accounts/projects@2025-06-01' = {
  parent: foundry
  name: projectName
  location: location
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    displayName: 'Software factory'
  }
}

resource gptOss 'Microsoft.CognitiveServices/accounts/deployments@2025-06-01' = {
  parent: foundry
  name: 'gpt-oss-120b'
  sku: {
    name: 'GlobalStandard'
    capacity: gptOssCapacity
  }
  properties: {
    model: {
      format: 'OpenAI-OSS'
      name: 'gpt-oss-120b'
      version: gptOssVersion
    }
  }
  // gpt-oss-120b can only be deployed to a resource that has a project.
  dependsOn: [
    project
  ]
}

// Identity for coding agents that run in Azure, such as container jobs. It can call the models and nothing else.
resource agents 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: '${namePrefix}-agents'
  location: location
}

resource agentsUseModels 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: foundry
  name: guid(foundry.id, agents.id, modelUserRoleId)
  properties: {
    principalId: agents.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', modelUserRoleId)
  }
}

resource deployerUsesModels 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (deployerIsPerson) {
  scope: foundry
  name: guid(foundry.id, deployer().objectId, modelUserRoleId)
  properties: {
    principalId: deployer().objectId
    principalType: 'User'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', modelUserRoleId)
  }
}

output accountName string = foundry.name
output deploymentName string = gptOss.name
output openAiBaseUrl string = 'https://${accountName}.openai.azure.com/openai/v1'
output projectEndpoint string = 'https://${accountName}.services.ai.azure.com/api/projects/${project.name}'
output agentIdentityName string = agents.name
output deployerCanUseModels bool = deployerIsPerson
