// The Static Web Apps proof of concept's sign-in: an app registration in Microsoft Entra ID that the page signs you in
// with, and that only you may use, plus the site settings that tell the page which app, tenant and workspace to use.
// Deploy it yourself, once, after swa-poc.bicep. Creating an app registration takes Microsoft Graph permissions, which
// the service principal Claude Code deploys with doesn't have:
//
//   az deployment group create --resource-group "$AZURE_RESOURCE_GROUP" --template-file infra/swa-poc-signin.bicep
//
// No secret: the page is a public client that gets tokens with PKCE. The first time you sign in, Entra asks you to let
// the app read Log Analytics data as you. See docs/06-static-web-apps-poc.md.
extension 'br:mcr.microsoft.com/bicep/extensions/microsoftgraph/v1.0:1.0.0'

@description('Name of the site, from swa-poc.bicep.')
param siteName string = 'factory-swa-poc'

@description('Name of the factory\'s Log Analytics workspace, from main.bicep\'s outputs.')
param workspaceName string = 'factory-logs'

// The default app role. When an app requires assignments, only people assigned a role on it can sign in.
var defaultAccessRoleId = '00000000-0000-0000-0000-000000000000'

resource site 'Microsoft.Web/staticSites@2025-03-01' existing = {
  name: siteName
}

resource workspace 'Microsoft.OperationalInsights/workspaces@2025-02-01' existing = {
  name: workspaceName
}

resource app 'Microsoft.Graph/applications@v1.0' = {
  uniqueName: 'factory-swa-poc-${uniqueString(resourceGroup().id)}'
  displayName: 'Factory dashboard (Static Web Apps proof of concept)'
  signInAudience: 'AzureADMyOrg'
  // A single-page app: Entra sends the sign-in back to this page, which hands it to MSAL in the window that asked.
  spa: {
    redirectUris: [
      'https://${site.properties.defaultHostname}/redirect.html'
    ]
  }
}

resource principal 'Microsoft.Graph/servicePrincipals@v1.0' = {
  appId: app.appId
  appRoleAssignmentRequired: true
}

// You, whoever deploys this, are the one person the app lets in.
resource deployerMaySignIn 'Microsoft.Graph/appRoleAssignedTo@v1.0' = {
  appRoleId: defaultAccessRoleId
  principalId: deployer().objectId
  resourceId: principal.id
}

// What /api/config hands the page: identifiers, not secrets, kept here so that none of them is in the repository.
resource settings 'Microsoft.Web/staticSites/config@2025-03-01' = {
  parent: site
  name: 'appsettings'
  properties: {
    POC_TENANT_ID: tenant().tenantId
    POC_CLIENT_ID: app.appId
    POC_WORKSPACE_ID: workspace.properties.customerId
  }
}
