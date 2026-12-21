// A proof of concept: the factory's dashboard as a static page on Azure Static Web Apps, on the Free plan.
// The page signs you in with Microsoft Entra (MSAL) and gets the runs from the runs API, a Logic App, with a token
// for the factory's API, which is good for the factory's Logic Apps and nothing else. The Logic App reads Log Analytics
// as its own managed identity. The site holds no identity and no secret. The page sends its telemetry to Application
// Insights with that resource's instrumentation key: the one key here, kept to writing telemetry.
//
// Claude deploys this template, as often as the infrastructure needs. The app registrations, the page's and the
// factory API's, are in swa-poc-signin.bicep, which you deploy yourself, once, because creating them takes Microsoft
// Graph permissions. That template records their IDs in tags on the resource group, where this one finds them.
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

@description('Name of the factory\'s Log Analytics workspace, from main.bicep, which the runs API reads.')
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

// The runs API: a Logic App on the Consumption plan, which costs nothing while idle and has no server of its own to
// start. It runs the dashboard's two queries as its own managed identity and returns the rows. So the page needs no
// access to Log Analytics, and can't send queries of its own: a stolen token gets what the factory's Logic Apps return,
// and today that's what the dashboard shows. It's the first of them. Another takes the page's tokens with the same
// policy, once its host is in the page's Content Security Policy.

// The client ID of the factory API's app registration, the scope the page asks for, and the object ID of the person
// who deployed swa-poc-signin.bicep, also from that template's tags.
var apiClientId = resourceGroup().?tags[?'factory-swa-poc-api-client-id'] ?? ''
var apiScope = resourceGroup().?tags[?'factory-swa-poc-api-scope'] ?? ''
var userObjectId = resourceGroup().?tags[?'factory-swa-poc-user-object-id'] ?? ''

@description('Tests only: object ID of a managed identity whose Log Analytics tokens the runs API also accepts.')
param testCallerObjectId string = ''

// The same queries as dashboard/app.py, each over the last 30 days.
var queries = {
  totals: '''
FactoryRuns_CL
| summarize Runs24h = countif(TimeGenerated > ago(1d)),
    Passed24h = countif(TimeGenerated > ago(1d) and Outcome == 'passed'),
    Cost24h = sumif(CostUsd, TimeGenerated > ago(1d)),
    Tokens24h = sumif(InputTokens + OutputTokens, TimeGenerated > ago(1d)),
    Runs30d = count(), Cost30d = sum(CostUsd)
'''
  runs: '''
FactoryRuns_CL
| top 25 by TimeGenerated desc
| project TimeGenerated, Source, Task, Title, Outcome, Checks, DurationSec, ModelCalls, InputTokens, OutputTokens,
    CostUsd, Url
'''
}

// Who may call it. Logic Apps checks the token's signature and compares each claim listed here as a whole string. The
// token must come from this tenant's Microsoft Entra, be for the factory's API, be asked for by the page's app
// registration, and name you. Entra already gives tokens for the API only to people assigned to it, but Global
// Administrators skip that check: the oid claim doesn't let them in. Not scp, the permissions: the page asks for the
// API's .default scope, so scp lists every permission granted on the API, and a whole-string match would break the day
// one is added. azp says enough: the page's app registration has no secret, so all its tokens are a signed-in person's.
// Until swa-poc-signin.bicep is deployed, the IDs are missing, and no token matches.
var notSetUp = 'not-set-up'
var callerPolicies = union(
  {
    page: {
      type: 'AAD'
      claims: [
        { name: 'iss', value: '${environment().authentication.loginEndpoint}${tenant().tenantId}/v2.0' }
        { name: 'aud', value: empty(apiClientId) ? notSetUp : apiClientId }
        { name: 'azp', value: empty(signInClientId) ? notSetUp : signInClientId }
        { name: 'oid', value: empty(userObjectId) ? notSetUp : userObjectId }
      ]
    }
  },
  // A managed identity's token for Log Analytics, which a test running in Azure can get without anyone signing in.
  empty(testCallerObjectId)
    ? {}
    : {
        test: {
          type: 'AAD'
          claims: [
            { name: 'iss', value: 'https://sts.windows.net/${tenant().tenantId}/' }
            { name: 'aud', value: 'https://api.loganalytics.io' }
            { name: 'oid', value: testCallerObjectId }
          ]
        }
      }
)

resource runsApi 'Microsoft.Logic/workflows@2019-05-01' = {
  name: '${name}-api'
  location: resourceGroup().location
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    state: 'Enabled'
    accessControl: {
      triggers: {
        // A Request trigger's address carries a signature by default, which lets anyone who has the address call it
        // without Entra: a key. This turns it off. Microsoft documents it for Consumption workflows, but the published
        // type doesn't have the property yet.
        #disable-next-line BCP037
        sasAuthenticationPolicy: {
          state: 'Disabled'
        }
        openAuthenticationPolicies: {
          policies: callerPolicies
        }
      }
    }
    definition: {
      '$schema': 'https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#'
      contentVersion: '1.0.0.0'
      triggers: {
        // Without the IncludeAuthorizationHeadersInOutputs option, the run history doesn't keep the caller's token.
        manual: {
          type: 'Request'
          kind: 'Http'
          inputs: {
            method: 'GET'
          }
        }
      }
      actions: {
        read: {
          type: 'Scope'
          actions: toObject(items(queries), query => query.key, query => {
            type: 'Http'
            inputs: {
              method: 'POST'
              uri: 'https://api.loganalytics.io/v1/workspaces/${workspace.properties.customerId}/query'
              headers: {
                'Content-Type': 'application/json'
              }
              body: {
                query: query.value
                timespan: 'P30D'
              }
              authentication: {
                type: 'ManagedServiceIdentity'
                audience: 'https://api.loganalytics.io'
              }
            }
          })
        }
        ok: {
          type: 'Response'
          kind: 'Http'
          runAfter: {
            read: ['Succeeded']
          }
          inputs: {
            statusCode: 200
            headers: {
              'Content-Type': 'application/json'
              'Cache-Control': 'no-store'
            }
            body: {
              totals: '@body(\'totals\')'
              runs: '@body(\'runs\')'
            }
          }
        }
        failed: {
          type: 'Response'
          kind: 'Http'
          runAfter: {
            read: ['Failed', 'TimedOut']
          }
          inputs: {
            statusCode: 502
            headers: {
              'Content-Type': 'application/json'
              'Cache-Control': 'no-store'
            }
            body: {
              error: 'The runs API couldn\'t read Log Analytics.'
            }
          }
        }
      }
    }
  }
}

// Built-in role "Log Analytics Reader": read a workspace's data. The Container Apps dashboard's identity has the same.
var logReaderRoleId = '73c42c96-874c-492b-b04d-ab87d138a893'

resource runsApiReadsLogs 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: workspace
  name: guid(workspace.id, runsApi.id, logReaderRoleId)
  properties: {
    principalId: runsApi.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', logReaderRoleId)
  }
}

// The address the page calls. With the signature off, it has none of the signature's query parameters, so nobody needs
// listCallbackUrl, which returns a signed address. The page's Content Security Policy, in
// poc/swa/site/staticwebapp.config.json, allows this host and no other Logic App's: a new Logic App can get another
// host, and then the policy must follow.
var runsApiUrl = '${runsApi.properties.accessEndpoint}/triggers/manual/paths/invoke?api-version=2016-10-01'

// The page's telemetry, so that what goes wrong on your phone can be looked into, sign-in above all. When sign-in
// fails, the page has no token, so it can't send telemetry with Microsoft Entra: it sends Application Insights'
// instrumentation key, as Microsoft's browser SDK does. That makes this resource the one exception to the repository's
// rule of no keys, which main.bicep's policy names. Anyone who loads the page can read the key. It writes telemetry to
// this resource and does nothing else: reading it takes a Microsoft Entra role. What a stranger with the key can do is
// send made-up telemetry, so the resource writes to a workspace of its own with a small daily cap. A flood fills that
// cap and stops the page's telemetry for the rest of the day, for about ten cents, and leaves the factory's workspace
// alone.
@description('Most telemetry the page\'s workspace takes in per day, in GB, as a string. A page load sends a few KB.')
param telemetryCapGb string = '0.05'

resource pageLogs 'Microsoft.OperationalInsights/workspaces@2025-02-01' = {
  name: '${name}-logs'
  location: resourceGroup().location
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: 30
    features: {
      // The workspace's own shared keys stay off; the policy on workspaces has no exception.
      disableLocalAuth: true
      enableLogAccessUsingOnlyResourcePermissions: true
    }
    workspaceCapping: {
      dailyQuotaGb: json(telemetryCapGb)
    }
    publicNetworkAccessForIngestion: 'Enabled'
    publicNetworkAccessForQuery: 'Enabled'
  }
}

resource insights 'Microsoft.Insights/components@2020-02-02' = {
  name: '${name}-insights'
  location: resourceGroup().location
  kind: 'web'
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: pageLogs.id
    IngestionMode: 'LogAnalytics'
    // Takes telemetry with the instrumentation key alone. main.bicep's policy denies this to any other component.
    DisableLocalAuth: false
    publicNetworkAccessForIngestion: 'Enabled'
    publicNetworkAccessForQuery: 'Enabled'
  }
}

// What the page's /api/config hands it: identifiers, not secrets, kept in the site's app settings so that none of them
// is in the repository. Only the site's functions can read the settings, and /api/config shows none of the sign-in ones
// until all four are set. The connection string names the Application Insights resource and where it takes telemetry,
// with the instrumentation key, which the page shows anyone anyway.
resource identitySiteSettings 'Microsoft.Web/staticSites/config@2025-03-01' = {
  parent: identitySite
  name: 'appsettings'
  properties: {
    POC_TENANT_ID: tenant().tenantId
    POC_CLIENT_ID: signInClientId
    POC_API_SCOPE: apiScope
    POC_RUNS_URL: runsApiUrl
    POC_INSIGHTS_CONNECTION_STRING: insights.properties.ConnectionString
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
output signInReady bool = !empty(signInClientId) && !empty(apiClientId) && !empty(apiScope) && !empty(userObjectId)
output runsApiUrl string = runsApiUrl
