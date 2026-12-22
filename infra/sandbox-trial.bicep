// A sandbox group for the trial in evals/untrusted-report, where the agents' managed identity may create sandboxes. The
// trial deploys it, and deletes it at the end.
// For more than a trial, give this right to an identity of its own: here, the one that creates the sandboxes is also the
// one that the proxy outside them uses to call the model (see docs/08).

@description('Region for the group, one that has sandboxes.')
param location string = resourceGroup().location

@description('Name of the sandbox group.')
param name string = 'factory-sandbox-trial'

@description('Name of the agents\' user-assigned managed identity, from main.bicep.')
param identityName string = 'factory-agents'

resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' existing = {
  name: identityName
}

resource group 'Microsoft.App/sandboxGroups@2026-07-01' = {
  name: name
  location: location
  #disable-next-line BCP187 // Azure takes an identity here, though its type definition doesn't list it.
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identity.id}': {}
    }
  }
  properties: {}
}

// Built-in role: Container Apps SandboxGroup Data Owner.
var sandboxDataOwner = 'c24cf47c-5077-412d-a19c-45202126392c'

resource mayCreateSandboxes 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: group
  name: guid(group.id, identity.id, sandboxDataOwner)
  properties: {
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', sandboxDataOwner)
  }
}

output group string = group.id
output region string = location
output identity string = identity.id
output roleAssignment string = mayCreateSandboxes.id
