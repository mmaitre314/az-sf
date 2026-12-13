"use strict";

function show(id, principal) {
  const rows = principal
    ? [["Provider", principal.identityProvider], ["User", principal.userDetails], ["User ID", principal.userId],
       ["Roles", (principal.userRoles || []).join(", ")]]
    : [["Signed in", "no"]];
  document.getElementById(id).replaceChildren(...rows.flatMap(([label, value]) => {
    const dt = document.createElement("dt");
    const dd = document.createElement("dd");
    dt.textContent = label;
    dd.textContent = value ?? "";
    return [dt, dd];
  }));
}

async function main() {
  const [site, api] = await Promise.all(["/.auth/me", "/api/me"].map(async (url) => (await fetch(url)).json()));
  show("site", site.clientPrincipal);
  show("api", api.clientPrincipal);
}

main().catch((e) => { document.getElementById("site").textContent = `Couldn't read it: ${e}`; });
