"""Measure a local JXNode executable or an already-running HTTP benchmark server."""
import argparse
import http.client
from pathlib import Path
import re
import statistics
import subprocess
from urllib.parse import urlsplit

server_script = Path(__file__).with_suffix(".mjs")


def measure_host(host, port):
    conn = http.client.HTTPConnection(host, port, timeout=10)
    conn.request("GET", "/", headers={"Connection": "close"})
    response = conn.getresponse()
    if response.status != 200 or response.read() != b"Hello World\n":
        raise ValueError("Unexpected Hello World response")
    conn.close()
    for requests in (500, 5000):
        result = subprocess.check_output(
            ["ab", "-q", "-n", str(requests), "-c", "16", f"http://{host}:{port}/"], text=True)
        if not re.search(r"Failed requests:\s+0\b", result) or "Non-2xx responses:" in result:
            raise ValueError(result)
    return float(re.search(r"Requests per second:\s+([\d.]+)", result)[1])


def measure(executable):
    with subprocess.Popen([executable, server_script], stdout=subprocess.PIPE, text=True) as server:
        try:
            port = int(server.stdout.readline())
            return measure_host("127.0.0.1", port)
        finally:
            server.terminate()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", help="HTTP root URL printed by the S31 serial monitor")
    parser.add_argument("executables", nargs="*")
    args = parser.parse_args()
    executables = args.executables
    if args.url:
        url = urlsplit(args.url)
        if executables or url.scheme != "http" or not url.hostname or url.path not in ("", "/") or url.query or url.fragment:
            parser.error("supply one http://host:port/ URL without executable paths")
        rates = [measure_host(url.hostname, url.port or 80) for _ in range(7)]
        print(args.url, rates, "median", statistics.median(rates))
        raise SystemExit(0)
    if not executables:
        parser.error("supply local executable paths or --url")
    rates = {exe: [] for exe in executables}
    for i in range(7):
        for exe in (executables if i % 2 == 0 else reversed(executables)):
            rates[exe].append(measure(exe))
    for exe, values in rates.items():
        print(exe, values, "median", statistics.median(values))
