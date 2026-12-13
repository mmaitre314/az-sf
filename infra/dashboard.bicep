// The factory's dashboard (dashboard/app.py): a phone-first page about the factory's runs, on Azure Container Apps.
// It scales to zero, so it costs nothing while nobody looks, and reads Log Analytics as its own managed identity.
// The platform's sign-in guards every request. Until the sign-in app exists (dashboard-signin.bicep), nobody can sign
// in and every request gets 401.
// No keys: the environment's logs go through Azure Monitor rather than the workspace's shared key, and sign-in uses no
// client secret. Without one, the platform asks Microsoft Entra ID for an ID token only, which is all a sign-in needs.

@description('Region of the Container Apps environment.')
param location string = resourceGroup().location

@description('Start of the resource names.')
param namePrefix string = 'factory'

@description('Name of the Log Analytics workspace with the factory\'s runs, from telemetry.bicep.')
param workspaceName string

@description('Application (client) ID of the dashboard\'s sign-in app, from dashboard-signin.bicep. Empty: nobody can sign in yet.')
param signInClientId string = ''

@description('Container image: Python 3.12 on Azure Linux, from Microsoft\'s registry. The app needs the standard library only.')
param image string = 'mcr.microsoft.com/azurelinux/base/python:3.12'

// Built-in role "Log Analytics Reader": read a workspace's data.
var logReaderRoleId = '73c42c96-874c-492b-b04d-ab87d138a893'

resource workspace 'Microsoft.OperationalInsights/workspaces@2025-02-01' existing = {
  name: workspaceName
}

resource apps 'Microsoft.App/managedEnvironments@2026-07-01' = {
  name: '${namePrefix}-apps'
  location: location
  properties: {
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

resource dashboard 'Microsoft.App/containerApps@2026-07-01' = {
  name: '${namePrefix}-dashboard'
  location: location
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    environmentId: apps.id
    workloadProfileName: 'Consumption'
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 8000
        transport: 'auto'
        allowInsecure: false
      }
    }
    template: {
      containers: [
        {
          name: 'dashboard'
          image: image
          // The app is one file, shipped in an environment variable: Python writes it out and runs it. A change to the
          // file changes the variable, so the next deployment starts a new revision with it.
          command: [
            'python3'
            '-c'
            'import os, runpy; open("/tmp/app.py", "w", encoding="utf-8").write(os.environ.pop("DASHBOARD_APP")); runpy.run_path("/tmp/app.py", run_name="__main__")'
          ]
          env: [
            {
              name: 'DASHBOARD_APP'
              value: loadTextContent('../dashboard/app.py')
            }
            {
              name: 'WORKSPACE_ID'
              value: workspace.properties.customerId
            }
            {
              name: 'PORT'
              value: '8000'
            }
          ]
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
        }
      ]
      scale: {
        minReplicas: 0
        maxReplicas: 1
      }
    }
  }
}

resource dashboardReadsLogs 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: workspace
  name: guid(workspace.id, dashboard.id, logReaderRoleId)
  properties: {
    principalId: dashboard.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', logReaderRoleId)
  }
}

resource signIn 'Microsoft.App/containerApps/authConfigs@2026-07-01' = {
  parent: dashboard
  name: 'current'
  properties: {
    platform: {
      enabled: true
    }
    globalValidation: empty(signInClientId)
      ? {
          unauthenticatedClientAction: 'Return401'
        }
      : {
          unauthenticatedClientAction: 'RedirectToLoginPage'
          redirectToProvider: 'azureactivedirectory'
        }
    identityProviders: empty(signInClientId)
      ? {}
      : {
          azureActiveDirectory: {
            enabled: true
            registration: {
              clientId: signInClientId
              openIdIssuer: '${environment().authentication.loginEndpoint}${tenant().tenantId}/v2.0'
            }
          }
        }
    httpSettings: {
      requireHttps: true
    }
  }
}

output name string = dashboard.name
output url string = 'https://${dashboard.properties.configuration.ingress.fqdn}'
output signInReady bool = !empty(signInClientId)
