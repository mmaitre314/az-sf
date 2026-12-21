// A Foundry resource with one project and a pay-as-you-go gpt-oss-120b deployment, a Log Analytics workspace where the
// factory records its runs and token use (telemetry.bicep), and a phone-first dashboard of them (dashboard.bicep).
// No API keys: callers sign in with Microsoft Entra ID, and policies deny AI Services, AI Search, storage accounts,
// Log Analytics workspaces or Application Insights in this resource group that turn keys back on.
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

@description('GitHub repository whose factory worker may sign in as the agents\' identity, as owner/name.')
param githubRepository string = 'mmaitre314/az-sf'

@description('GitHub\'s numeric ID of the repository\'s owner, which its API shows at /repos/<owner>/<name>.')
param githubOwnerId string = '8584604'

@description('GitHub\'s numeric ID of the repository, at the same address.')
param githubRepositoryId string = '1494268157'

// What GitHub's OpenID Connect tokens for this repository's jobs start their subject with. For repositories created
// since July 15, 2026, GitHub puts the owner's and the repository's IDs after their names. The IDs never change, so a
// repository that takes this name later can't sign in as the identity.
var githubNames = split(githubRepository, '/')
var githubSubject = 'repo:${githubNames[0]}@${githubOwnerId}/${githubNames[1]}@${githubRepositoryId}'

@description('GitHub environment of the worker\'s jobs. Only jobs in that environment can sign in as the agents\' identity.')
param githubEnvironment string = 'factory'

// Off until the repository's owner allows it: AGENTS.md rules out keys, and this takes one. Turning it on excepts the
// one resource from the policy below, which can take a few minutes to apply, so a first deployment may be refused.
@description('Whether the dashboard page reports to an Application Insights resource of its own, with that resource\'s instrumentation key: see dashboard.bicep.')
param dashboardTelemetry bool = false

var accountName = '${namePrefix}-${uniqueString(resourceGroup().id)}'

// Built-in role "Cognitive Services OpenAI User": call deployed models, with no access to keys.
var modelUserRoleId = '5e0bd9bd-7b93-4f28-af87-19fc36ad61bd'

// A person deploying the template gets the role, to use the models from their own computer.
// A service principal deploying it, such as the one Claude Code uses in the cloud, doesn't:
// deployer() has no userPrincipalName for service principals and managed identities.
var deployerIsPerson = !empty(deployer().?userPrincipalName ?? '')

// Built-in policies that deny resources with keys turned on, so a deployment that turns them back on fails.
var keyPolicies = [
  {
    // "Azure AI Services resources should have key access disabled (disable local authentication)": AI Services and AI Search.
    name: 'deny-ai-keys'
    displayName: 'Deny API keys on AI Services and AI Search'
    definitionId: '71ef260a-8f18-47b7-abcb-62d0673d94dc'
    message: 'API keys aren\'t allowed here. Set disableLocalAuth to true and sign in with Microsoft Entra ID.'
  }
  {
    // "Storage accounts should prevent shared key access", which also covers SAS tokens signed with the keys.
    // Nothing here uses storage yet; this keeps any account added later keyless.
    name: 'deny-storage-keys'
    displayName: 'Deny shared key access on storage accounts'
    definitionId: '8c6a50c6-9ffd-4ae7-986f-5fa6111f9a54'
    message: 'Shared keys aren\'t allowed here. Set allowSharedKeyAccess to false and sign in with Microsoft Entra ID.'
  }
  {
    // "Log Analytics Workspaces should block non-Azure Active Directory based ingestion."
    name: 'deny-log-keys'
    displayName: 'Deny shared keys on Log Analytics workspaces'
    definitionId: 'e15effd4-2278-4c65-a0da-4d6f6d1890e2'
    message: 'Workspace keys aren\'t allowed here. Set features.disableLocalAuth to true and send data with Microsoft Entra ID.'
  }
  {
    // "Application Insights components should block non-Azure Active Directory based ingestion." Except the dashboard
    // page's, if dashboardTelemetry is on: its telemetry matters most when sign-in fails, and then the page has no token,
    // so it sends the instrumentation key. That key only writes, to a resource of its own on a workspace of its own with
    // a small daily cap: see dashboard.bicep. Any other component stays keyless.
    name: 'deny-app-insights-keys'
    displayName: 'Deny instrumentation key ingestion on Application Insights'
    definitionId: '199d5677-e4d9-4264-9465-efe1839c06bd'
    message: 'Ingestion with the instrumentation key alone isn\'t allowed here. Set DisableLocalAuth to true and send telemetry with Microsoft Entra ID.'
    notScopes: dashboardTelemetry
      ? [resourceId('Microsoft.Insights/components', '${namePrefix}-dashboard-insights')]
      : []
  }
]

resource denyKeys 'Microsoft.Authorization/policyAssignments@2025-03-01' = [
  for p in keyPolicies: {
    name: p.name
    properties: {
      displayName: p.displayName
      policyDefinitionId: tenantResourceId('Microsoft.Authorization/policyDefinitions', p.definitionId)
      parameters: {
        effect: {
          value: 'Deny'
        }
      }
      nonComplianceMessages: [
        {
          message: p.message
        }
      ]
      notScopes: p.?notScopes ?? []
    }
  }
]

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

// Identity for coding agents, in Azure containers or in the worker's GitHub Actions jobs. It can call the models and
// record runs (telemetry.bicep), and nothing else.
resource agents 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: '${namePrefix}-agents'
  location: location
}

// Lets the worker's GitHub Actions jobs sign in as the agents' identity with the job's OpenID Connect token, so the
// workflow holds no secret. GitHub puts the environment in the token's subject only for jobs that run in it.
resource agentsFromGitHub 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials@2024-11-30' = {
  parent: agents
  name: 'github-${githubEnvironment}'
  properties: {
    issuer: 'https://token.actions.githubusercontent.com'
    subject: '${githubSubject}:environment:${githubEnvironment}'
    audiences: [
      'api://AzureADTokenExchange'
    ]
  }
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

module telemetry 'telemetry.bicep' = {
  name: 'telemetry'
  params: {
    location: location
    namePrefix: namePrefix
    foundryName: foundry.name
    agentsPrincipalId: agents.properties.principalId
  }
}

module dashboard 'dashboard.bicep' = {
  name: 'dashboard'
  params: {
    location: location
    namePrefix: namePrefix
    workspaceName: telemetry.outputs.workspaceName
    githubSubject: githubSubject
    telemetry: dashboardTelemetry
  }
}

output accountName string = foundry.name
output deploymentName string = gptOss.name
output openAiBaseUrl string = 'https://${accountName}.openai.azure.com/openai/v1'
output projectEndpoint string = 'https://${accountName}.services.ai.azure.com/api/projects/${project.name}'
output agentIdentityName string = agents.name
output deployerCanUseModels bool = deployerIsPerson
output workspaceName string = telemetry.outputs.workspaceName
output runsIngestionEndpoint string = telemetry.outputs.ingestionEndpoint
output runsRuleId string = telemetry.outputs.ruleImmutableId
output dashboardName string = dashboard.outputs.siteName
output dashboardUrl string = dashboard.outputs.url
output dashboardDeployerName string = dashboard.outputs.deployerName
output dashboardSignInReady bool = dashboard.outputs.signInReady
output runsApiUrl string = dashboard.outputs.runsApiUrl
