using './main.bicep'

// The resource group's own region may not offer gpt-oss-120b, so pick one that does.
param location = readEnvironmentVariable('FOUNDRY_LOCATION', 'westus2')
