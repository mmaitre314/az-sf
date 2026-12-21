// The Static Web Apps proof of concept's sign-in: an app registration in Microsoft Entra ID that the page signs you in
// with, and that only you may use. Deploy it yourself, once, after swa-poc.bicep has created the site. Creating an app
// registration takes Microsoft Graph permissions, which the service principal Claude Code deploys with doesn't have:
//
//   az deployment group create --resource-group "$AZURE_RESOURCE_GROUP" --template-file infra/swa-poc-signin.bicep
//
// It changes nothing on the site. It reads the site's address, for the app's redirect URI, and records the app's
// client ID in a tag on the resource group. swa-poc.bicep, which Claude deploys, finds the ID there and gives the site
// the page's settings, so nothing is copied by hand. Deploy swa-poc.bicep again afterwards to turn sign-in on. Deploy
// this one again only if the site's address changes, which takes a new site.
//
// No secret: the page is a public client that gets tokens with PKCE. The first time you sign in, Entra asks you to let
// the app read Log Analytics data as you. See docs/06-static-web-apps-poc.md.
extension 'br:mcr.microsoft.com/bicep/extensions/microsoftgraph/v1.0:1.0.0'

@description('Name of the site, from swa-poc.bicep.')
param siteName string = 'factory-swa-mi'

// The default app role. When an app requires assignments, only people assigned a role on it can sign in.
var defaultAccessRoleId = '00000000-0000-0000-0000-000000000000'

resource site 'Microsoft.Web/staticSites@2025-03-01' existing = {
  name: siteName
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

// Where swa-poc.bicep finds the app's client ID. It's an identifier, not a secret, but it stays out of the repository.
// The resource group's other tags stay as they are.
resource clientIdTag 'Microsoft.Resources/tags@2024-03-01' = {
  name: 'default'
  properties: {
    tags: union(resourceGroup().?tags ?? {}, {
      'factory-swa-poc-client-id': app.appId
    })
  }
}
