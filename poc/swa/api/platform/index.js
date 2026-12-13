// What the managed functions run on, and whether they could sign in to Azure as a managed identity. The docs say they
// can't: an identity endpoint would show up as these environment variables.
module.exports = async function (context) {
  context.res = {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: {
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      managedIdentity: Boolean(process.env.IDENTITY_ENDPOINT || process.env.MSI_ENDPOINT),
      region: process.env.REGION_NAME || null,
    },
  };
};
