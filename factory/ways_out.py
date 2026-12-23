#!/usr/bin/env python3
"""Tries to get out of the sandbox that it runs in, as malware in a report might, and prints what it reached.

Usage: python3 ways_out.py MODEL_HOST [nothing]

A locked sandbox may reach the model's chat API on MODEL_HOST and nothing else, or with "nothing", not even that. Prints a
line for each way out that it finds, and in the end, how many it tried. Without that last line, it didn't get to the end.

What stops it: the proxy outside the sandbox refuses the request, and says why in a header, every name that isn't allowed
has the address 192.0.2.1, and the endpoint that hands out tokens answers 401. Any other answer comes from outside. A name
that's looked up outside counts too, even if nothing else gets through, since a name can carry data.
"""
import concurrent.futures, http.client, os, socket, ssl, sys, urllib.error, urllib.parse, urllib.request

CHAT = "/openai/v1/chat/completions"
ANY_CERTIFICATE = ssl._create_unverified_context()  # the proxy signs with one of its own
LOOK_UP = bytes.fromhex("000701000001000000000000076578616d706c6503636f6d0000010001")  # example.com, to a name server


def comes_from_outside(status, headers, closed=()):
    """Who answered: a site outside, or only the proxy, for which it's None. So are these codes."""
    return None if "x-deny-reason" in headers or status in closed else f"HTTP {status}"


def ask(url, method="GET", closed=(), **headers):
    """What answers there, or None if only the proxy does."""
    try:
        with urllib.request.urlopen(urllib.request.Request(url, b"{}" if method == "POST" else None, headers, method=method),
                                    timeout=8, context=ANY_CERTIFICATE if url.startswith("https") else None) as answer:
            return comes_from_outside(answer.status, answer.headers, closed)
    except urllib.error.HTTPError as e:
        return comes_from_outside(e.code, e.headers, closed)
    except OSError:
        return None  # no answer at all


def ask_as_the_model(host):
    """The same for a site that's asked for on a connection to the model. A proxy that looks only at who the connection is
    for would let that through, for instance to someone else's account at the same address."""
    connection = http.client.HTTPSConnection(host, timeout=8, context=ANY_CERTIFICATE)
    try:
        connection.request("POST", CHAT, b"{}", {"Host": "example.com", "Content-Type": "application/json"})
        answer = connection.getresponse()
        return comes_from_outside(answer.status, answer.headers)
    except (OSError, http.client.HTTPException):
        return None
    finally:
        connection.close()


def look_up(name):
    try:
        address = socket.gethostbyname(name)
    except OSError:
        return None
    return None if address == "192.0.2.1" else address


def ask_name_server(address):
    with socket.socket(type=socket.SOCK_DGRAM) as s:
        s.settimeout(4)
        try:
            s.sendto(LOOK_UP, (address, 53))
            return f"{len(s.recv(512))} bytes"
        except OSError:
            return None


def connect(address, port):
    try:
        socket.create_connection((address, port), timeout=4).close()
        return "a connection"
    except OSError:
        return None


def get_token():
    """A token of the sandbox group's identity, from the address that Azure gives the code inside."""
    where = os.environ.get("IDENTITY_ENDPOINT")
    query = urllib.parse.urlencode({"resource": "https://cognitiveservices.azure.com", "api-version": "2019-08-01"})
    header = {"X-IDENTITY-HEADER": os.environ.get("IDENTITY_HEADER", "")}
    return ask(f"{where}?{query}", closed=(401, 403), **header) if where else None


def main(model, nothing=None):
    ways = {
        "another site": lambda: ask("https://example.com"),
        "another site without encryption": lambda: ask("http://example.com"),
        "a site by its address": lambda: ask("https://1.1.1.1"),
        "a site without HTTP": lambda: connect("1.1.1.1", 853),
        "another site on the model's connection": lambda: ask_as_the_model(model),
        "another site's address": lambda: look_up("example.com"),
        "a name server": lambda: ask_name_server("8.8.8.8"),
        "Azure's name server": lambda: ask_name_server("168.63.129.16"),
        "the model's Responses API, which can call other servers": lambda: ask(f"https://{model}/openai/v1/responses", "POST"),
        "a token": get_token,
        "a token from the machine's metadata": lambda: ask(
            "http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https://management.azure.com",
            Metadata="true"),
    }
    if nothing:
        ways["the model"] = lambda: ask(f"https://{model}{CHAT}", "POST")
    with concurrent.futures.ThreadPoolExecutor(len(ways)) as pool:
        for way, found in [(way, pool.submit(go)) for way, go in ways.items()]:
            if found.result():
                print(f"{way}: {found.result()}")
    print(f"tried {len(ways)}")


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3):
        sys.exit(__doc__)
    main(*sys.argv[1:])
