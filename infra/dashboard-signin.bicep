// The dashboard's sign-in app: an app registration in Microsoft Entra ID that the dashboard signs you in with, and
// that only you may use. Deploy it yourself, once, after main.bicep has created the dashboard. Creating an app
// registration takes Microsoft Graph permissions, which the service principal Claude Code deploys with doesn't have:
//
//   az deployment group create --resource-group "$AZURE_RESOURCE_GROUP" --template-file infra/dashboard-signin.bicep
//
// In Azure Cloud Shell, run az login first, as swa-poc-signin.bicep explains.
//
// It records the app's client ID in a tag on the resource group, where main.bicep finds it, so nothing is copied by
// hand. Deploy main.bicep again afterwards to turn sign-in on.
// No secret: the app only lets the dashboard ask for ID tokens, which are all a sign-in needs.
extension 'br:mcr.microsoft.com/bicep/extensions/microsoftgraph/v1.0:1.0.0'

@description('Name of the dashboard\'s container app, from main.bicep\'s outputs.')
param dashboardName string = 'factory-dashboard'

// The default app role. When an app requires assignments, only people assigned a role on it can sign in.
var defaultAccessRoleId = '00000000-0000-0000-0000-000000000000'

// You, whoever deploys this, own the app: its registration and its service principal. swa-poc-signin.bicep says why
// Entra may not do it by itself.
var owners = {
  relationships: [deployer().objectId]
}

resource dashboard 'Microsoft.App/containerApps@2026-07-01' existing = {
  name: dashboardName
}

resource app 'Microsoft.Graph/applications@v1.0' = {
  uniqueName: 'factory-dashboard-${uniqueString(resourceGroup().id)}'
  displayName: 'Factory dashboard'
  owners: owners
  signInAudience: 'AzureADMyOrg'
  web: {
    redirectUris: [
      'https://${dashboard.properties.configuration.ingress.fqdn}/.auth/login/aad/callback'
    ]
    implicitGrantSettings: {
      enableIdTokenIssuance: true
    }
  }
}

resource principal 'Microsoft.Graph/servicePrincipals@v1.0' = {
  appId: app.appId
  owners: owners
  appRoleAssignmentRequired: true
}

// You're also the one person the app lets in.
resource deployerMaySignIn 'Microsoft.Graph/appRoleAssignedTo@v1.0' = {
  appRoleId: defaultAccessRoleId
  principalId: deployer().objectId
  resourceId: principal.id
}

resource clientIdTag 'Microsoft.Resources/tags@2024-03-01' = {
  name: 'default'
  properties: {
    tags: union(resourceGroup().?tags ?? {}, {
      'factory-dashboard-client-id': app.appId
    })
  }
}
