// What a function sees of the visitor: Static Web Apps signs them in and passes who they are, base64-encoded JSON,
// in the x-ms-client-principal header. Functions trust it because only the site can reach them.
module.exports = async function (context, req) {
  const header = req.headers["x-ms-client-principal"];
  const clientPrincipal = header ? JSON.parse(Buffer.from(header, "base64").toString("utf8")) : null;
  context.res = {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: { clientPrincipal },
  };
};
