// Where the factory works on what strangers write, such as vulnerability reports. A report can order an agent to do anything,
// and bring code that does it. So an agent gets a machine of its own here for each one, a sandbox that reaches this
// template's small model deployment and nothing else, and holds no token. docs/08 says why it's built so.
// A job runs factory/report.py, plain code of main's that makes the sandboxes, hands files from one to the next, and adds
// the run's log to the factory's workspace. GitHub has no part in it, because everyone can read what its jobs print and
// keep. The jobs there can't sign in as either identity here, and theirs has no rights to anything here.
// No keys: both identities sign in with Microsoft Entra ID.
// Deployed as a module of main.bicep. While no report is worked on, it only costs what the snapshot takes that the sandboxes
// start from: 6 to 30 cents a month.

@description('Region of the sandboxes, the job and the model account: one with sandboxes and gpt-oss-120b.')
param location string

@description('Start of the resource names.')
param namePrefix string

@description('Name of the model account, which is also its subdomain, so it has to be unique.')
param accountName string

@description('gpt-oss-120b version to deploy.')
param gptOssVersion string

@description('Quota to give the deployment, in units of 1,000 tokens and 1 request per minute. The code in a sandbox can call the model as often as it likes, so this is what limits the cost: at 100, 20 minutes cost $1.20 at most.')
param gptOssCapacity int = 100

@description('Name of the Log Analytics workspace with the factory\'s runs, from telemetry.bicep.')
param workspaceName string

@description('Name of the data collection rule that takes runs, from telemetry.bicep.')
param ruleName string

@description('GitHub repository with the code of main that the job runs, as owner/name.')
param githubRepository string

@description('Container image for the job: Python 3.12 on Azure Linux, from Microsoft\'s registry. factory/report.py needs the standard library only.')
param image string = 'mcr.microsoft.com/azurelinux/base/python:3.12'

// Built-in roles.
var modelUserRoleId = '5e0bd9bd-7b93-4f28-af87-19fc36ad61bd' // "Cognitive Services OpenAI User": call deployed models
var sandboxDataOwnerRoleId = 'c24cf47c-5077-412d-a19c-45202126392c' // "Container Apps SandboxGroup Data Owner"
var publisherRoleId = '3913510d-42f4-4e42-8a64-420c390055eb' // "Monitoring Metrics Publisher": send data, and read none

// Calls the model. The proxy outside a sandbox signs the sandbox's requests with it, and the code inside never gets a token.
// It has no other right, so if the code did get one, it could only do what the proxy lets it do anyway.
resource modelCaller 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: '${namePrefix}-reports-model'
  location: location
}

// Runs factory/report.py: makes sandboxes, and adds to the factory's logs, which it can't read.
resource runner 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: '${namePrefix}-reports'
  location: location
}

// A model account of its own keeps the reports apart from the rest of the factory: its filter lets attacks through, its
// quota is small, and what a sandbox may call is only this.
resource account 'Microsoft.CognitiveServices/accounts@2025-06-01' = {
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
  parent: account
  name: 'reports'
  location: location
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    displayName: 'Vulnerability reports'
  }
}

// Azure's default filter refuses reports that quote an attack on a model. This one only takes note of those. It still
// blocks the worst of what the default one blocks. Azure changes one thing in an account at a time, hence the dependsOn.
resource takesNote 'Microsoft.CognitiveServices/accounts/raiPolicies@2025-06-01' = {
  parent: account
  name: 'reports'
  properties: {
    basePolicyName: 'Microsoft.DefaultV2'
    mode: 'Default'
    contentFilters: concat(
      [
        { name: 'Jailbreak', source: 'Prompt', enabled: true, blocking: false }
        { name: 'Indirect Attack', source: 'Prompt', enabled: true, blocking: false }
      ],
      flatten(map(
        ['Hate', 'Sexual', 'Violence', 'Selfharm'],
        name => map(
          ['Prompt', 'Completion'],
          source => { name: name, source: source, enabled: true, blocking: true, severityThreshold: 'High' }
        )
      ))
    )
  }
  dependsOn: [
    project
  ]
}

resource gptOss 'Microsoft.CognitiveServices/accounts/deployments@2025-06-01' = {
  parent: account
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
    raiPolicyName: takesNote.name
  }
}

resource callsModel 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: account
  name: guid(account.id, modelCaller.id, modelUserRoleId)
  properties: {
    principalId: modelCaller.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', modelUserRoleId)
  }
}

// The sandboxes themselves come and go with each run: factory/sandbox.py makes them, with their network rules.
resource sandboxes 'Microsoft.App/sandboxGroups@2026-07-01' = {
  name: '${namePrefix}-reports'
  location: location
  #disable-next-line BCP187 // Azure takes an identity here, though its type definition doesn't list it.
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${modelCaller.id}': {}
    }
  }
  properties: {}
}

resource makesSandboxes 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: sandboxes
  name: guid(sandboxes.id, runner.id, sandboxDataOwnerRoleId)
  properties: {
    principalId: runner.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', sandboxDataOwnerRoleId)
  }
}

resource workspace 'Microsoft.OperationalInsights/workspaces@2025-02-01' existing = {
  name: workspaceName
}

resource rule 'Microsoft.Insights/dataCollectionRules@2023-03-11' existing = {
  name: ruleName
}

resource addsToLogs 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: rule
  name: guid(rule.id, runner.id, publisherRoleId)
  properties: {
    principalId: runner.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', publisherRoleId)
  }
}

resource apps 'Microsoft.App/managedEnvironments@2026-07-01' = {
  name: '${namePrefix}-reports'
  location: location
  properties: {
    // Through Azure Monitor, since the other way takes the workspace's key.
    appLogsConfiguration: {
      destination: 'azure-monitor'
    }
    workloadProfiles: [
      {
        name: 'Consumption'
        workloadProfileType: 'Consumption'
      }
    ]
  }
}

// What the job prints goes to the workspace too: how each run ended, and if the workspace didn't take a run's log the usual
// way, the log itself.
resource appsLogs 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  scope: apps
  name: 'to-${workspace.name}'
  properties: {
    workspaceId: workspace.id
    logs: [
      {
        category: 'ContainerAppConsoleLogs'
        enabled: true
      }
      {
        category: 'ContainerAppSystemLogs'
        enabled: true
      }
    ]
  }
}

// Whoever starts it hands it the report in the variable REPORT, and in ABOUT the folder with the code that it's about.
resource job 'Microsoft.App/jobs@2026-07-01' = {
  name: '${namePrefix}-reports'
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${runner.id}': {}
    }
  }
  properties: {
    environmentId: apps.id
    workloadProfileName: 'Consumption'
    configuration: {
      triggerType: 'Manual'
      manualTriggerConfig: {
        parallelism: 1
        replicaCompletionCount: 1
      }
      replicaTimeout: 3600
      replicaRetryLimit: 0
    }
    template: {
      containers: [
        {
          name: 'report'
          image: image
          command: [
            'python3'
            '-c'
            '''
import io, os, ssl, sys, tarfile, urllib.request
from pip._vendor import certifi
# The image itself only trusts the authorities that Azure's hosts use, and not GitHub's. Those are in the list that pip brings.
trust = ssl.create_default_context(cafile=certifi.where())
with urllib.request.urlopen(os.environ.pop("CODE"), timeout=120, context=trust) as code:
    tarfile.open(fileobj=io.BytesIO(code.read())).extractall("/work", filter="data")
os.chdir(os.path.join("/work", os.listdir("/work")[0]))
os.execv(sys.executable, [sys.executable, "factory/report.py"])
'''
          ]
          env: [
            {
              // The archive of the code to run, main's as it is then. For a trial of code that isn't there yet, it can also
              // be a data: URL.
              name: 'CODE'
              value: 'https://codeload.github.com/${githubRepository}/tar.gz/refs/heads/main'
            }
            {
              name: 'AGENT_CLIENT_ID'
              value: runner.properties.clientId
            }
            {
              name: 'SANDBOX_GROUP'
              value: '${sandboxes.properties.managementEndpoint}${replace(sandboxes.id, '/providers/Microsoft.App', '')}'
            }
            {
              name: 'MODEL_HOST'
              value: '${account.name}.openai.azure.com'
            }
            {
              name: 'MODEL_IDENTITY'
              value: modelCaller.id
            }
            {
              name: 'FACTORY_INGEST_ENDPOINT'
              value: rule.properties.endpoints.logsIngestion
            }
            {
              name: 'FACTORY_RULE_ID'
              value: rule.properties.immutableId
            }
          ]
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
        }
      ]
    }
  }
}

output jobName string = job.name
output accountName string = account.name
