// The Static Web Apps proof of concept's sign-in: two app registrations in Microsoft Entra ID, which only you may use.
// The page signs you in with the first, and asks for a token for the second, the factory's API, which every Logic App
// that serves the page takes: the runs API first, which swa-poc.bicep deploys. Deploy this yourself, once, after
// swa-poc.bicep has created the site. Creating an app registration takes Microsoft Graph permissions, which the service
// principal Claude Code deploys with doesn't have:
//
//   az deployment group create --resource-group "$AZURE_RESOURCE_GROUP" --template-file infra/swa-poc-signin.bicep
//
// In Azure Cloud Shell, run az login first. Without it, the deployment fails there with Authorization_RequestDenied,
// whatever your role: Cloud Shell starts out signed in through an app of its own, not the Azure CLI's.
//
// It changes nothing on the site. It reads the site's address, for the page's redirect URI, and records the apps' IDs
// and yours in tags on the resource group. swa-poc.bicep, which Claude deploys, finds them there: it gives the site the
// page's settings and the runs API its policy, so nothing is copied by hand. Deploy swa-poc.bicep again afterwards to
// turn sign-in on. Deploy this one again only when this file changes, or the site's address, which takes a new site.
//
// No secret: the page is a public client that gets tokens with PKCE.
//
// The page declares the permissions it asks for: the API's one permission, and sign-in on Microsoft Graph, whose
// openid, profile and offline_access MSAL adds to every request. Declaring them grants nothing: consent does. The
// first time you sign in, Entra asks you to consent. Both apps require assignment, and Entra doesn't let anyone consent
// for just themselves to an app that does, so tick "Consent on behalf of your organization": the grant covers these
// permissions and only lets in the people the apps let in. A later consent screen from this app means the page asked
// for more than this list: stop there. See docs/06-static-web-apps-poc.md.
extension 'br:mcr.microsoft.com/bicep/extensions/microsoftgraph/v1.0:1.0.0'

@description('Name of the site, from swa-poc.bicep.')
param siteName string = 'factory-swa-mi'

// The default app role. When an app requires assignments, only people assigned a role on it can sign in or get tokens
// for it. Global Administrators are the exception, which is why the runs API also checks who you are.
var defaultAccessRoleId = '00000000-0000-0000-0000-000000000000'

var microsoftGraphAppId = '00000003-0000-0000-c000-000000000000'
var signInScopes = ['openid', 'profile', 'offline_access']

// You, whoever deploys this, own both apps: their registrations and their service principals. Entra doesn't make
// administrators the owners of the apps they create, so without this, an administrator's would have none. Any other
// owners you add stay when this is deployed again. The extension's next version, 1.1.0, in preview, takes
// { id: ... } objects here instead of IDs.
var owners = {
  relationships: [deployer().objectId]
}

resource microsoftGraph 'Microsoft.Graph/servicePrincipals@v1.0' existing = {
  appId: microsoftGraphAppId
}

resource site 'Microsoft.Web/staticSites@2025-03-01' existing = {
  name: siteName
}

// The factory's API: one audience for all the Logic Apps that serve the page, so that adding one takes no new app
// registration, permission or consent. Each does only what its workflow does, as its own identity. The page asks for
// the API's .default scope, which gets whatever was granted on it, but Entra gives a token for an API only to an app
// that declares a permission on it. Hence one permission, for all of them.
var apiName = 'factory-swa-poc-api-${uniqueString(resourceGroup().id)}'
var apiUri = 'api://${tenant().tenantId}/${apiName}'
var accessAsUserId = guid(resourceGroup().id, 'access_as_user')

resource api 'Microsoft.Graph/applications@v1.0' = {
  uniqueName: apiName
  displayName: 'Factory API (Static Web Apps proof of concept)'
  owners: owners
  signInAudience: 'AzureADMyOrg'
  identifierUris: [apiUri]
  api: {
    // Version 2 tokens name the app that asked for them in azp, which the Logic Apps check.
    requestedAccessTokenVersion: 2
    oauth2PermissionScopes: [
      {
        id: accessAsUserId
        value: 'access_as_user'
        type: 'Admin'
        isEnabled: true
        adminConsentDisplayName: 'Call the factory\'s APIs as you'
        adminConsentDescription: 'Call the factory\'s APIs as the signed-in user. Each runs a fixed workflow.'
      }
    ]
  }
}

resource apiPrincipal 'Microsoft.Graph/servicePrincipals@v1.0' = {
  appId: api.appId
  owners: owners
  appRoleAssignmentRequired: true
}

// The page.
resource app 'Microsoft.Graph/applications@v1.0' = {
  uniqueName: 'factory-swa-poc-${uniqueString(resourceGroup().id)}'
  displayName: 'Factory dashboard (Static Web Apps proof of concept)'
  owners: owners
  signInAudience: 'AzureADMyOrg'
  // A single-page app: Entra sends the sign-in back to this page, which hands it to MSAL in the window that asked.
  spa: {
    redirectUris: [
      'https://${site.properties.defaultHostname}/redirect.html'
    ]
  }
  // What the page asks for, and nothing else. No consent is granted here: you give it when you first sign in.
  requiredResourceAccess: [
    {
      resourceAppId: api.appId
      resourceAccess: [
        {
          id: accessAsUserId
          type: 'Scope'
        }
      ]
    }
    {
      resourceAppId: microsoftGraphAppId
      resourceAccess: [
        for scope in signInScopes: {
          id: filter(microsoftGraph.oauth2PermissionScopes, s => s.value == scope)[0].id
          type: 'Scope'
        }
      ]
    }
  ]
}

resource principal 'Microsoft.Graph/servicePrincipals@v1.0' = {
  appId: app.appId
  owners: owners
  appRoleAssignmentRequired: true
}

// You're also the one person the apps let in.
resource deployerMaySignIn 'Microsoft.Graph/appRoleAssignedTo@v1.0' = {
  appRoleId: defaultAccessRoleId
  principalId: deployer().objectId
  resourceId: principal.id
}

resource deployerMayCallApi 'Microsoft.Graph/appRoleAssignedTo@v1.0' = {
  appRoleId: defaultAccessRoleId
  principalId: deployer().objectId
  resourceId: apiPrincipal.id
}

// Where swa-poc.bicep finds the IDs. They're identifiers, not secrets, but they stay out of the repository. The
// resource group's other tags stay as they are.
resource idTags 'Microsoft.Resources/tags@2024-03-01' = {
  name: 'default'
  properties: {
    tags: union(resourceGroup().?tags ?? {}, {
      'factory-swa-poc-client-id': app.appId
      'factory-swa-poc-api-client-id': api.appId
      // What the page asks for: whatever you granted it on the API, which is its one permission.
      'factory-swa-poc-api-scope': '${apiUri}/.default'
      // Your object ID: the Logic Apps take only your tokens, even from an admin who skips the assignment check.
      'factory-swa-poc-user-object-id': deployer().objectId
    })
  }
}
