#!/usr/bin/env python3
"""Deploys the dashboard: uploads site/ and api/ to its static web app, as the identity that the site takes files from.

It makes the calls that Microsoft's deployment client makes, and repeats each one that Azure refuses. Azure's server has
spells when it refuses good tokens, for minutes on end, one call and not the next. Microsoft's client gives up when that
hits the call that starts an upload. Microsoft doesn't document these calls: docs/06-static-web-apps-poc.md says how they
were found.

.github/workflows/dashboard.yml runs it. That log is public, so this prints no token, address or ID.
"""
import hashlib, http.client, io, json, os, re, subprocess, sys, time, urllib.error, urllib.request, uuid, zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SIGN_IN = HERE.parent / "factory/bin/github-token"
SITE_NAME = "factory-dashboard"
PATIENCE = 300  # seconds to keep trying one call, and to wait for the site to serve the new version, which takes about 20
PAUSE = 2  # seconds between tries, and between looks at the site


def call(step, method, url, body=None, headers={}, wrapped=False):
    """Sends a request until it works. Returns the answer's headers and content. Stops the deploy at a refusal that another
    try wouldn't change, or after PATIENCE."""
    start = time.monotonic()
    while True:
        try:
            with urllib.request.urlopen(urllib.request.Request(url, body, headers, method=method), timeout=60) as answer:
                content = answer.read()
            if not wrapped:
                return answer.headers, content
            content = json.loads(content)
            if content["statusCode"] == 200:
                return answer.headers, content["response"]
            status, why = content["statusCode"], content["errorMessage"]
        except urllib.error.HTTPError as e:
            status, why = e.code, e.reason
        except (OSError, http.client.HTTPException) as e:  # no connection, no answer in time, or half an answer
            status, why = 0, getattr(e, "reason", None) or type(e).__name__
        if status not in (0, 401, 408, 429) and status < 500:
            sys.exit(f"{step}: {status} {why}")
        if time.monotonic() - start > PATIENCE:
            sys.exit(f"{step}: {status} {why} (gave up after {PATIENCE} s)")
        print(f"{step}: {status} {why} (trying again)")
        time.sleep(PAUSE)


def files(folder):
    return sorted(p for p in folder.rglob("*") if p.is_file())


def pack(folder):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for p in files(folder):
            z.write(p, p.relative_to(folder))
    return out.getvalue()


def deploy(token, tenant, hostname, server, site=HERE / "site", api=HERE / "api"):
    # The server finds the site by the first part of its address. Other forms of the address get misleading errors.
    label, slice_number = re.fullmatch(r"([^.]+)\.(\d+)\.azurestaticapps\.net", hostname).groups()
    where = {"TenantId": tenant, "DefaultHostname": label, "Slice": int(slice_number)}
    query = f"?apiVersion=v1&deploymentCorrelationId={uuid.uuid4()}"

    def ask(step, path, body):  # The server answers HTTP 200 to everything, and wraps the real status in the content.
        return call(step, "POST", f"{server}/api/upload/{path}{query}", json.dumps(body).encode(),
                    {"Authorization": f"bearer azureaccesstoken-{token}", "Content-Type": "application/json"}, wrapped=True)[1]

    def upload(step, url, data):
        call(step, "PUT", url, data, {"x-ms-blob-type": "BlockBlob", "Content-Type": "application/zip"})

    config_file = (site / "staticwebapp.config.json").read_bytes()
    config = json.loads(config_file)
    wanted_headers = config["globalHeaders"]
    language, version = config["platform"]["apiRuntime"].split(":")
    page, function, sizes = pack(site), pack(api), [p.stat().st_size for p in files(site)]
    # Azure keeps the function that it runs if this hash is the same as last time.
    function_hash = hashlib.md5(config_file, usedforsecurity=False)
    for p in files(api):
        function_hash.update(str(p.relative_to(api)).encode() + p.read_bytes())
    event = {"RepoUrl": None, "IsPullRequest": False, "IsNamedEnvironment": False, "PullRequestId": None,
             "PullRequestTitle": None, "HeadBranch": None, "BaseBranch": None, "EnvironmentName": None, **where}
    info = {"TotalAppSizeInBytes": sum(sizes), "MaxSingleFileSizeInBytes": max(sizes), "AppFileCount": len(sizes),
            "DefaultFileType": "index.html", "HasRoutes": False, "ConfiguredRoles": [], "HasFunctions": True,
            "ApiSizeInBytes": len(function), "ApiContentHash": function_hash.hexdigest(), "FunctionLanguage": language,
            "FunctionLanguageVersion": version, "HasDataApiFiles": False, "HasDataApiConfigFile": False, "DatabaseType": "",
            "ServerRenderFramework": "StaticWebApp", "BackendStartupCommandType": 0, "ShouldDeployToWebApp": False,
            "DeploymentProvider": "SwaCli", "Status": "RequestingUpload", **where}

    place = ask("Asking to upload", "request", {"EventInfo": event, "UploadInfo": info, "PollingInfo": None})
    for warning in place["warningMessages"] or []:
        print(warning)
    # Whoever has one of these addresses can write that one file for the next two minutes. So they're never printed.
    upload("Uploading the page", place["packageUris"]["app"], page)
    if not place["containsIdenticalFunctions"]:
        upload("Uploading the function", place["packageUris"]["api"], function)
    ticket = place["pollingInfo"] | {"slice": int(slice_number)}
    ask("Starting the deployment", "updatestatus",
        {"EventInfo": event, "UploadInfo": info | {"Status": "Succeeded"}, "PollingInfo": ticket})
    print(f"Uploaded {len(sizes)} files{'' if place['containsIdenticalFunctions'] else ' and the function'}.")

    # The site's answers carry the version that they come from. It can still be the old one when Azure says it's done.
    start = time.monotonic()
    while (headers := call("Looking at the site", "GET", f"https://{hostname}/")[0])["ETag"] != f'"{ticket["version"]}"':
        state = ask("Checking on the deployment", "checkstatus", ticket)
        if state["deploymentStatus"] == "Failed":
            sys.exit(f"Azure couldn't deploy it: {state['errorDetails']}")
        if time.monotonic() - start > PATIENCE:
            sys.exit(f"After {PATIENCE} s, Azure says {state['deploymentStatus']}, and the site serves another version.")
        time.sleep(PAUSE)
    print(f"The site serves them after {time.monotonic() - start:.0f} s.")
    # Azure says nothing when it can't read the config file. The site then runs without one, so without a content security
    # policy, and with Azure's own sign-in open.
    missing = [name for name, value in wanted_headers.items() if headers[name] != value]
    if missing:
        sys.exit(f"But it ignores staticwebapp.config.json, so Azure can't read that file. Missing: {', '.join(missing)}")


def main():
    sys.stdout.reconfigure(line_buffering=True)  # GitHub has to get the masks before any error, which goes to stderr
    signed_in = subprocess.run([SIGN_IN, "https://management.core.windows.net/"], stdout=subprocess.PIPE, text=True)
    token = signed_in.stdout.strip() or sys.exit("Couldn't sign in as the deployer identity.")
    print(f"::add-mask::{token}")
    query = f"resources | where type =~ 'microsoft.web/staticsites' and name =~ '{SITE_NAME}' | project properties"
    found = json.loads(call("Finding the site", "POST",
                            "https://management.azure.com/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01",
                            json.dumps({"query": query}).encode(),
                            {"Authorization": f"Bearer {token}", "Content-Type": "application/json"})[1])["data"]
    if len(found) != 1:
        sys.exit(f"Found {len(found)} sites named {SITE_NAME}, not one.")
    site = found[0]["properties"]
    print(f"::add-mask::{site['defaultHostname'].split('.')[0]}")
    deploy(token, os.environ["AZURE_TENANT_ID"], site["defaultHostname"], site["contentDistributionEndpoint"].rstrip("/"))


if __name__ == "__main__":
    main()
