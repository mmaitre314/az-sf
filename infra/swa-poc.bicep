// A proof of concept: the factory's dashboard as a static page on Azure Static Web Apps, on the Free plan.
// The page signs you in with Microsoft Entra (MSAL) and reads the runs from your browser with your own token, so the
// site holds no identity and no secret.
//
// Claude deploys this template, as often as the infrastructure needs. The page's app registration is in
// swa-poc-signin.bicep, which you deploy yourself, once, because creating one takes Microsoft Graph permissions. That
// template records the app's client ID in a tag on the resource group, and this one gives the site the page's settings.
//
// Getting the files there without a key is the hard part. ARM has no working upload call for Static Web Apps (its
// zipdeploy action answers 405), so the files go up through the Static Web Apps GitHub Action
// (.github/workflows/swa-poc.yml), with a token in place of the site's deployment token, which is a key. Two
// deployment authorization policies take one, and each gets its own site here: GitHub, which accepts GitHub's own ID
// token, and AzureAccessToken, which names a Microsoft Entra identity. See docs/06-static-web-apps-poc.md.

// Not resourceGroup().location: Static Web Apps offers only these regions, and serves the files from a global network
// whichever you pick.
@description('Region of the site\'s resource.')
@allowed(['centralus', 'eastus2', 'westus2', 'westeurope', 'eastasia'])
param location string = 'westus2'

@description('Name of the site.')
param name string = 'factory-swa-poc'

@description('The GitHub repository whose workflow deploys the site, as owner/name.')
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

@description('Name of the second site, which tries the AzureAccessToken deployment policy.')
param identitySiteName string = 'factory-swa-mi'

@description('Name of the factory\'s Log Analytics workspace, from main.bicep, which the page reads the runs from.')
param workspaceName string = 'factory-logs'

// The client ID of the page's app registration, which swa-poc-signin.bicep records in this tag on the resource group.
// Empty until you deploy that template: the page then says that sign-in isn't set up.
var signInClientId = resourceGroup().?tags[?'factory-swa-poc-client-id'] ?? ''

resource site 'Microsoft.Web/staticSites@2025-03-01' = {
  name: name
  location: location
  sku: {
    name: 'Free'
    tier: 'Free'
  }
  properties: {
    // The link names the repository whose ID tokens the GitHub deployment policy accepts. Azure records it without a
    // GitHub token. It asks for one, with admin rights on the repository, only to switch the policy, which this API
    // version can't set.
    repositoryUrl: 'https://github.com/${githubRepository}'
    branch: 'main'
    provider: 'GitHub'
    buildProperties: {
      appLocation: 'poc/swa/site'
      apiLocation: 'poc/swa/api'
      outputLocation: ''
      // The workflow is in the repository already. Without this, Azure would try to commit one of its own.
      skipGithubActionWorkflowGeneration: true
    }
    stagingEnvironmentPolicy: 'Enabled'
    allowConfigFileUpdates: true
  }
}

// The identity that deploys the second site's files under the AzureAccessToken policy. GitHub Actions runs on main
// sign in as it with their OpenID Connect token, so no secret is involved. Its only role is on that site: see
// deployerPublishes below.
resource deployer 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: '${name}-deployer'
  location: resourceGroup().location
}

resource deployerFromGitHub 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials@2024-11-30' = {
  parent: deployer
  name: 'github-main'
  properties: {
    issuer: 'https://token.actions.githubusercontent.com'
    subject: '${githubSubject}:ref:refs/heads/main'
    audiences: [
      'api://AzureADTokenExchange'
    ]
  }
}

// The second site, for the AzureAccessToken policy, which Azure accepts but doesn't document: the site names one Microsoft
// Entra identity, the deployer above. Azure wouldn't change the first site's policy to it without a GitHub token with
// admin rights on the repository, but a new site can start with it. Only preview API versions have the policy and its
// identity properties, and Bicep has no types for them, so the build warns (BCP081).
resource identitySite 'Microsoft.Web/staticSites@2026-03-01-preview' = {
  name: identitySiteName
  location: location
  sku: {
    name: 'Free'
    tier: 'Free'
  }
  properties: {
    stagingEnvironmentPolicy: 'Enabled'
    allowConfigFileUpdates: true
    deploymentAuthPolicy: 'AzureAccessToken'
    federatedIdentityTenantId: tenant().tenantId
    federatedIdentityClientId: deployer.properties.clientId
    federatedIdentitySubscriptionId: subscription().subscriptionId
  }
}

resource workspace 'Microsoft.OperationalInsights/workspaces@2025-02-01' existing = {
  name: workspaceName
}

// What the page's /api/config hands it: identifiers, not secrets, kept in the site's app settings so that none of them
// is in the repository. Only the site's functions can read the settings, and /api/config shows none of them until all
// three are set.
resource identitySiteSettings 'Microsoft.Web/staticSites/config@2025-03-01' = {
  parent: identitySite
  name: 'appsettings'
  properties: {
    POC_TENANT_ID: tenant().tenantId
    POC_CLIENT_ID: signInClientId
    POC_WORKSPACE_ID: workspace.properties.customerId
  }
}

// The policy lets the identity upload only with Microsoft.Web/staticSites/publish/action on the site. Without it, the
// server answers "No matching Static Web App was found". No built-in role narrower than Contributor has it, and
// Contributor would also let the identity read and reset the deployment token, change the site or delete it. So this
// role has only that action, plus reading the site, for its address. It can be assigned in this resource group only,
// which is why its owner can create it without rights on the subscription. Role names are unique across the tenant.
resource publisher 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  name: guid(resourceGroup().id, 'static-web-apps-publisher')
  properties: {
    roleName: 'Static Web Apps publisher (${resourceGroup().name})'
    description: 'Upload files to a static web app under its AzureAccessToken deployment policy, and read the site.'
    type: 'CustomRole'
    permissions: [
      {
        actions: [
          'Microsoft.Web/staticSites/publish/action'
          'Microsoft.Web/staticSites/read'
        ]
        notActions: []
      }
    ]
    assignableScopes: [
      resourceGroup().id
    ]
  }
}

resource deployerPublishes 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: identitySite
  name: guid(identitySite.id, deployer.id, publisher.name)
  properties: {
    principalId: deployer.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', publisher.name)
  }
  dependsOn: [
    publisher
  ]
}

output name string = site.name
output hostname string = site.properties.defaultHostname
output signInReady bool = !empty(signInClientId)
