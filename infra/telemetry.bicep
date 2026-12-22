// Where the factory records its work: a Log Analytics workspace with a table of agent runs and a table of model calls,
// which agents write to through the Logs Ingestion API, plus the Foundry resource's own metrics and request logs.
// No keys: the workspace refuses its shared keys, and writers sign in with Microsoft Entra ID.
// Deployed as a module of main.bicep.

@description('Region of the workspace and its data collection rule. Use the Foundry resource\'s region.')
param location string

@description('Start of the resource names.')
param namePrefix string

@description('Name of the Foundry resource whose metrics and request logs go to the workspace.')
param foundryName string

@description('Principal ID of the agents\' managed identity, which may write runs and model calls.')
param agentsPrincipalId string

@description('Most data the workspace takes in per day, in GB, as a string such as \'0.1\'. Past it, the workspace drops data until the next day, which caps the cost. The first 5 GB a month are free.')
param dailyCapGb string = '0.1'

// Columns of the custom tables. TimeGenerated is required. Log Analytics' types are string, int, long, real, boolean,
// dateTime and dynamic. The data collection rule declares the same columns for the data it takes in.
var runColumns = [
  { name: 'TimeGenerated', type: 'dateTime', description: 'When the run ended.' }
  { name: 'RunId', type: 'string', description: 'Unique ID of the run. Its model calls in FactoryCalls_CL have the same RunId.' }
  { name: 'Source', type: 'string', description: 'What started the run: smoke for the smoke test, worker for an issue.' }
  { name: 'Repo', type: 'string', description: 'GitHub repository the agent worked on, as owner/name. Empty for the smoke test.' }
  { name: 'Task', type: 'string', description: 'Issue number, or the name of the smoke test\'s task.' }
  { name: 'Title', type: 'string', description: 'Title of the issue or task.' }
  { name: 'Agent', type: 'string', description: 'Coding agent and its version, such as codex-cli 0.177.3.' }
  { name: 'Model', type: 'string', description: 'Model deployment the agent used.' }
  { name: 'Outcome', type: 'string', description: 'passed (the checks passed), failed (they failed), no_change (the agent changed nothing), timeout, or error (the run broke before the checks).' }
  { name: 'Checks', type: 'string', description: 'What the checks reported, such as "23 passed".' }
  { name: 'DurationSec', type: 'real', description: 'How long the agent worked, in seconds.' }
  { name: 'Commands', type: 'int', description: 'Shell commands the agent ran.' }
  { name: 'ModelCalls', type: 'int', description: 'Requests the agent made to the model.' }
  { name: 'Tries', type: 'int', description: 'Requests sent to Azure, counting the shim\'s retries of empty replies and busy answers.' }
  { name: 'EmptyReplies', type: 'int', description: 'Model calls that still came back empty after every retry.' }
  { name: 'Rewritten', type: 'int', description: 'Tool calls that the shim handed to the agent, as shell commands.' }
  { name: 'Recovered', type: 'int', description: 'Tool calls that Azure had dropped, and that the shim read from the model\'s tokens.' }
  { name: 'InputTokens', type: 'long', description: 'Input tokens of every try, retries included.' }
  { name: 'CachedTokens', type: 'long', description: 'Input tokens served from the prompt cache.' }
  { name: 'OutputTokens', type: 'long', description: 'Output tokens of every try, reasoning included.' }
  { name: 'ReasoningTokens', type: 'long', description: 'Output tokens spent on reasoning.' }
  { name: 'CostUsd', type: 'real', description: 'Estimated cost of the tokens at list prices, in US dollars.' }
  { name: 'Url', type: 'string', description: 'Link to the pull request, or to the run\'s log.' }
]

var callColumns = [
  { name: 'TimeGenerated', type: 'dateTime', description: 'When the reply ended.' }
  { name: 'RunId', type: 'string', description: 'ID of the run that made the call, as in FactoryRuns_CL.' }
  { name: 'Model', type: 'string', description: 'Model deployment called.' }
  { name: 'Status', type: 'string', description: 'call (the reply calls a tool), text (it has a message), empty (nothing usable, after every retry), or the HTTP status of a failed request.' }
  { name: 'Tries', type: 'int', description: 'Requests sent to Azure for this call, retries included.' }
  { name: 'LatencyMs', type: 'real', description: 'Time from the request to the end of the last reply, retries included, in milliseconds.' }
  { name: 'InputTokens', type: 'long', description: 'Input tokens of every try.' }
  { name: 'CachedTokens', type: 'long', description: 'Input tokens served from the prompt cache.' }
  { name: 'OutputTokens', type: 'long', description: 'Output tokens of every try, reasoning included.' }
  { name: 'ReasoningTokens', type: 'long', description: 'Output tokens spent on reasoning.' }
  { name: 'Rewritten', type: 'int', description: 'Tool calls in the reply that the shim handed to the agent, as shell commands.' }
  { name: 'Recovered', type: 'int', description: 'Tool calls in the reply that Azure had dropped, and that the shim read from the model\'s tokens.' }
]

var tables = [
  { name: 'FactoryRuns', description: 'One row per coding agent run: what it worked on, how it ended, and the tokens it used.', columns: runColumns }
  { name: 'FactoryCalls', description: 'One row per model call an agent made, through the shim.', columns: callColumns }
]

// Built-in role "Monitoring Metrics Publisher": send data through a data collection rule, and nothing else.
var publisherRoleId = '3913510d-42f4-4e42-8a64-420c390055eb'

resource workspace 'Microsoft.OperationalInsights/workspaces@2025-02-01' = {
  name: '${namePrefix}-logs'
  location: location
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: 30
    features: {
      disableLocalAuth: true
      enableLogAccessUsingOnlyResourcePermissions: true
    }
    workspaceCapping: {
      dailyQuotaGb: json(dailyCapGb)
    }
    publicNetworkAccessForIngestion: 'Enabled'
    publicNetworkAccessForQuery: 'Enabled'
  }
}

resource customTables 'Microsoft.OperationalInsights/workspaces/tables@2025-02-01' = [
  for t in tables: {
    parent: workspace
    name: '${t.name}_CL'
    properties: {
      plan: 'Analytics'
      schema: {
        name: '${t.name}_CL'
        description: t.description
        columns: t.columns
      }
    }
  }
]

// A Direct rule has its own ingestion endpoint, so no data collection endpoint is needed.
resource rule 'Microsoft.Insights/dataCollectionRules@2023-03-11' = {
  name: '${namePrefix}-runs'
  location: location
  kind: 'Direct'
  properties: {
    description: 'Takes runs and model calls from the factory\'s agents and writes them to the custom tables unchanged.'
    streamDeclarations: toObject(
      tables,
      t => 'Custom-${t.name}',
      t => { columns: map(t.columns, c => { name: c.name, type: c.type == 'dateTime' ? 'datetime' : c.type }) }
    )
    destinations: {
      logAnalytics: [
        {
          name: 'workspace'
          workspaceResourceId: workspace.id
        }
      ]
    }
    dataFlows: [
      for t in tables: {
        streams: ['Custom-${t.name}']
        destinations: ['workspace']
        transformKql: 'source'
        outputStream: 'Custom-${t.name}_CL'
      }
    ]
  }
  dependsOn: [
    customTables
  ]
}

resource agentsWrite 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: rule
  name: guid(rule.id, agentsPrincipalId, publisherRoleId)
  properties: {
    principalId: agentsPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', publisherRoleId)
  }
}

resource foundry 'Microsoft.CognitiveServices/accounts@2025-06-01' existing = {
  name: foundryName
}

// The Foundry resource's metrics, such as InputTokens and OutputTokens for every caller, go to the AzureMetrics table,
// and its audit logs, which include one line per model request, to AzureDiagnostics.
resource foundryLogs 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  scope: foundry
  name: 'to-${workspace.name}'
  properties: {
    workspaceId: workspace.id
    logs: [
      {
        categoryGroup: 'audit'
        enabled: true
      }
    ]
    metrics: [
      {
        category: 'AllMetrics'
        enabled: true
      }
    ]
  }
}

output workspaceName string = workspace.name
output ingestionEndpoint string = rule.properties.endpoints.logsIngestion
output ruleImmutableId string = rule.properties.immutableId
