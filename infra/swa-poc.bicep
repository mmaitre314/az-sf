// A proof of concept: the factory's dashboard as a static page on Azure Static Web Apps, on the Free plan.
// The page signs you in with Microsoft Entra (MSAL) and reads the runs from your browser with your own token, so the
// site holds no identity and no secret. Sign-in needs swa-poc-signin.bicep, which you deploy yourself.
//
// Getting the files there without a key is the hard part. ARM has no working upload call for Static Web Apps (its
// zipdeploy action answers 405), so the files go up through the Static Web Apps GitHub Action
// (.github/workflows/swa-poc.yml), with GitHub's own ID token instead of the site's deployment token. That only works
// once the site's deployment authorization policy is GitHub, and Azure switches it only when given a GitHub token for
// the repository. See docs/06-static-web-apps-poc.md.

// Not resourceGroup().location: Static Web Apps offers only these regions, and serves the files from a global network
// whichever you pick.
@description('Region of the site\'s resource.')
@allowed(['centralus', 'eastus2', 'westus2', 'westeurope', 'eastasia'])
param location string = 'westus2'

@description('Name of the site.')
param name string = 'factory-swa-poc'

@description('The GitHub repository whose workflow deploys the site, as owner/name.')
param githubRepository string = 'mmaitre314/az-sf'

resource site 'Microsoft.Web/staticSites@2025-03-01' = {
  name: name
  location: location
  sku: {
    name: 'Free'
    tier: 'Free'
  }
  properties: {
    // The link names the repository whose ID tokens the GitHub deployment policy accepts. Azure records it without a
    // GitHub token; it asks for one only to switch the policy.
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

output name string = site.name
output hostname string = site.properties.defaultHostname
