// The factory's dashboard: a static page on Azure Static Web Apps, on the Free plan, and its API, a Logic App. The page
// (dashboard/site) signs you in with Microsoft Entra through MSAL, and gets its data from the API with a token that's
// good for the factory's Logic Apps and nothing else. The API reads Log Analytics as its own managed identity. The site
// holds no identity and no secret.
//
// A module of main.bicep. The app registrations, the page's and the factory API's, are in dashboard-signin.bicep, which
// you deploy yourself, once, because creating them takes Microsoft Graph permissions. That template records their IDs in
// tags on the resource group, where this one finds them. Until then, the page says that sign-in isn't set up, and the
// API takes nobody's tokens.
//
// ARM can't upload the page's files, so .github/workflows/dashboard.yml does, as the deployer identity below and without
// a key. docs/06-static-web-apps-poc.md says how that was found, and what else was tried.

@description('Region of the API, the deployer identity and the page\'s telemetry.')
param location string = resourceGroup().location

// Static Web Apps offers only these regions, and serves the files from a global network whichever you pick.
@description('Region of the site\'s resource.')
@allowed(['centralus', 'eastus2', 'westus2', 'westeurope', 'eastasia'])
param siteLocation string = 'westus2'

@description('Start of the resource names.')
param namePrefix string = 'factory'

@description('Name of the Log Analytics workspace with the factory\'s runs, from telemetry.bicep.')
param workspaceName string

@description('Subject of the GitHub OpenID Connect tokens that may sign in as the deployer identity: main.bicep has it, for the repository\'s jobs on main.')
param githubSubject string

@description('Most telemetry the page\'s workspace takes in per day, in GB, as a string. A page load sends a few KB.')
param telemetryCapGb string = '0.05'

@description('Tests only: object ID of a managed identity whose Log Analytics tokens the API also accepts.')
param testCallerObjectId string = ''

// What dashboard-signin.bicep records: the client IDs of the page's app registration and of the factory API's, the scope
// the page asks for, and the object ID of whoever deployed that template: you.
var tags = resourceGroup().?tags ?? {}
var pageClientId = tags[?'factory-signin-page-client-id'] ?? ''
var apiClientId = tags[?'factory-signin-api-client-id'] ?? ''
var apiScope = tags[?'factory-signin-api-scope'] ?? ''
var userObjectId = tags[?'factory-signin-user-object-id'] ?? ''

resource workspace 'Microsoft.OperationalInsights/workspaces@2025-02-01' existing = {
  name: workspaceName
}

// The dashboard's API: a Logic App on the Consumption plan, which costs nothing while idle and has no server of its own
// to start. Today it runs the dashboard's queries as its own managed identity and returns the rows. So the page needs no
// access to Log Analytics, and can't send queries of its own: a stolen token gets what the factory's Logic Apps
// return, and that's what the dashboard shows. What else the page comes to need can go here, or in another Logic App with
// the same policy, once its host is in the page's Content Security Policy.

// The dashboard's queries. The workspace keeps the runs, their calls and their steps for 30 days. A run that was recorded
// while it went on has several rows, of which the last one counts. dashboard/sample.json has rows in the queries' shape.
var queries = {
  totals: '''
FactoryRuns_CL
| summarize arg_max(TimeGenerated, *) by RunId
| summarize Runs24h = countif(TimeGenerated > ago(1d)),
    Passed24h = countif(TimeGenerated > ago(1d) and Outcome == 'passed'),
    Cost24h = sumif(CostUsd, TimeGenerated > ago(1d)),
    Tokens24h = sumif(InputTokens + OutputTokens, TimeGenerated > ago(1d)),
    Runs30d = countif(Outcome != 'running'), Passed30d = countif(Outcome == 'passed'), Cost30d = sum(CostUsd)
'''
  // The latest to begin comes first, by its first record, which stays what it is. By their last ones, runs that go on at
  // the same time would change places each time that the page reads them again.
  runs: '''
FactoryRuns_CL
| summarize arg_max(TimeGenerated, *), Began = min(TimeGenerated) by RunId
| top 25 by Began desc
| project TimeGenerated, RunId, Source, Task, Title, Outcome, Checks, DurationSec, ModelCalls, InputTokens, OutputTokens,
    CostUsd, Url, Steps, Stages
'''
  // The model calls of the run that the request's run parameter names, or none. The run's ID comes from the request. It
  // goes through base64 so that, whatever it holds, it can't end the string and add to the query.
  calls: '''
let run = base64_decode_tostring('@{base64(coalesce(triggerOutputs()?['queries']?['run'], ''))}');
FactoryCalls_CL
| where isnotempty(run) and RunId == run
| order by TimeGenerated asc
| project TimeGenerated, Status, Tries, LatencyMs, InputTokens, OutputTokens, Recovered
'''
  // The log of the run that the request's log parameter names: its steps, or with an after parameter, those that follow
  // that step. A step can be there twice, if the worker didn't hear that the first one had arrived.
  steps: '''
let run = base64_decode_tostring('@{base64(coalesce(triggerOutputs()?['queries']?['log'], ''))}');
let after = toint(base64_decode_tostring('@{base64(coalesce(triggerOutputs()?['queries']?['after'], '0'))}'));
FactorySteps_CL
| where isnotempty(run) and RunId == run and Step > after
| summarize arg_max(TimeGenerated, *) by Step
| order by Step asc
| project Step, TimeGenerated, Kind, Path, Text, Output, ExitCode, Added, Removed, DurationMs
'''
  daily: '''
FactoryRuns_CL
| where TimeGenerated >= startofday(ago(13d))
| summarize arg_max(TimeGenerated, CostUsd) by RunId
| summarize CostUsd = sum(CostUsd) by Day = startofday(TimeGenerated)
'''
}

// Who may call it. Logic Apps checks the token's signature and compares each claim listed here as a whole string. The
// token must come from this tenant's Microsoft Entra, be for the factory's API, be asked for by the page's app
// registration, and name you. Entra already gives tokens for the API only to people assigned to it, but Global
// Administrators skip that check: the oid claim doesn't let them in. Not scp, the permissions: the page asks for the
// API's .default scope, so scp lists every permission granted on the API, and a whole-string match would break the day
// one is added. azp says enough: the page's app registration has no secret, so all its tokens are a signed-in person's.
// Until dashboard-signin.bicep is deployed, the IDs are missing, and no token matches.
var notSetUp = 'not-set-up'
var callerPolicies = union(
  {
    page: {
      type: 'AAD'
      claims: [
        { name: 'iss', value: '${environment().authentication.loginEndpoint}${tenant().tenantId}/v2.0' }
        { name: 'aud', value: empty(apiClientId) ? notSetUp : apiClientId }
        { name: 'azp', value: empty(pageClientId) ? notSetUp : pageClientId }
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

resource api 'Microsoft.Logic/workflows@2019-05-01' = {
  name: '${namePrefix}-dashboard-api'
  location: location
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
                // Log Analytics answers a query that it has just had from a cache, for two minutes. The page asks again
                // much sooner while a run goes on, and wants what's new.
                'Cache-Control': 'no-cache'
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
              calls: '@body(\'calls\')'
              steps: '@body(\'steps\')'
              daily: '@body(\'daily\')'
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
              error: 'The dashboard\'s API couldn\'t read Log Analytics.'
            }
          }
        }
      }
    }
  }
}

// Built-in role "Log Analytics Reader": read a workspace's data.
var logReaderRoleId = '73c42c96-874c-492b-b04d-ab87d138a893'

resource apiReadsLogs 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: workspace
  name: guid(workspace.id, api.id, logReaderRoleId)
  properties: {
    principalId: api.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', logReaderRoleId)
  }
}

// The address the page calls. With the signature off, it has none of the signature's query parameters, so nobody needs
// listCallbackUrl, which returns a signed address. The page's Content Security Policy, in
// dashboard/site/staticwebapp.config.json, allows this host and no other Logic App's: a new Logic App can get another
// host, and then the policy must follow.
var apiUrl = '${api.properties.accessEndpoint}/triggers/manual/paths/invoke?api-version=2016-10-01'

// The identity that uploads the page's files. The deploy job signs in as it with its OpenID Connect token, so no secret
// is involved. Any job on main can, so whoever can change main can change the page. Its only role is on the site: see
// deployerPublishes below.
resource deployer 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: '${namePrefix}-dashboard-deployer'
  location: location
}

resource deployerFromGitHub 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials@2024-11-30' = {
  parent: deployer
  name: 'github-main'
  properties: {
    issuer: 'https://token.actions.githubusercontent.com'
    subject: githubSubject
    audiences: [
      'api://AzureADTokenExchange'
    ]
  }
}

// The AzureAccessToken policy has the site take its files from one Microsoft Entra identity, the deployer, in place of
// the site's deployment token, which is a key. Azure accepts it but doesn't document it, and a site has to start with
// it: switching an existing one takes a GitHub token with admin rights on the repository. Only preview API versions have
// the policy and its identity properties, and Bicep has no types for them, so the build warns (BCP081).
resource site 'Microsoft.Web/staticSites@2026-03-01-preview' = {
  name: '${namePrefix}-dashboard'
  location: siteLocation
  sku: {
    name: 'Free'
    tier: 'Free'
  }
  properties: {
    // No previews from pull requests or branches: the page has one version.
    stagingEnvironmentPolicy: 'Disabled'
    allowConfigFileUpdates: true
    deploymentAuthPolicy: 'AzureAccessToken'
    federatedIdentityTenantId: tenant().tenantId
    federatedIdentityClientId: deployer.properties.clientId
    federatedIdentitySubscriptionId: subscription().subscriptionId
  }
}

// What the page's /api/config hands it: identifiers, not secrets, kept in the site's app settings so that none of them
// is in the repository. Only the site's function can read the settings, and it shows none of the sign-in ones until all
// four are set. The connection string names the Application Insights resource and where it takes telemetry, with the
// instrumentation key, which the page shows anyone anyway.
resource siteSettings 'Microsoft.Web/staticSites/config@2025-03-01' = {
  parent: site
  name: 'appsettings'
  properties: {
    DASHBOARD_TENANT_ID: tenant().tenantId
    DASHBOARD_CLIENT_ID: pageClientId
    DASHBOARD_API_SCOPE: apiScope
    DASHBOARD_API_URL: apiUrl
    DASHBOARD_INSIGHTS_CONNECTION_STRING: insights.properties.ConnectionString
  }
}

// The policy lets the identity upload only with Microsoft.Web/staticSites/publish/action on the site. Without it, the
// server answers "No matching Static Web App was found". No built-in role narrower than Contributor has it, and
// Contributor would also let the identity read and reset the deployment token, change the site or delete it. So this
// role has only that action, plus reading the site, for its address. It can be assigned in this resource group only,
// which is why its owner can create it without rights on the subscription. Role names are unique across the tenant.
resource publisher 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  name: guid(resourceGroup().id, site.name, 'publisher')
  properties: {
    roleName: 'Factory dashboard publisher (${resourceGroup().name})'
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
  scope: site
  name: guid(site.id, deployer.id, publisher.name)
  properties: {
    principalId: deployer.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', publisher.name)
  }
}

// The page's telemetry, so that what goes wrong on your phone can be looked into, sign-in above all. When sign-in fails,
// the page has no token, so it can't send telemetry with Microsoft Entra: it sends Application Insights' instrumentation
// key, as Microsoft's browser SDK does. That's an exception to the repository's rule of no keys, which AGENTS.md
// names, and to main.bicep's policy. Anyone who loads the page can read the key. It writes telemetry to this resource and
// does nothing else: reading it takes a Microsoft Entra role. What a stranger with the key can do is send made-up
// telemetry, so the resource writes to a workspace of its own with a small daily cap. A flood fills that cap and stops
// the page's telemetry for the rest of the day, for about ten cents, and leaves the factory's workspace alone.
resource pageLogs 'Microsoft.OperationalInsights/workspaces@2025-02-01' = {
  name: '${namePrefix}-dashboard-logs'
  location: location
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
  name: '${namePrefix}-dashboard-insights'
  location: location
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

output siteName string = site.name
output url string = 'https://${site.properties.defaultHostname}'
output deployerName string = deployer.name
output signInReady bool = !empty(pageClientId) && !empty(apiClientId) && !empty(apiScope) && !empty(userObjectId)
output apiUrl string = apiUrl
