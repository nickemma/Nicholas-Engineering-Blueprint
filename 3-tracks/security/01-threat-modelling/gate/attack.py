"""Attacks the server that run.sh has started, on 127.0.0.1 only. attack.py CONTAINER-PREFIX"""
import base64
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request

ADDRESS, PREFIX = os.environ["TENANT_LAB_ADDR"], sys.argv[1]
assert ADDRESS.startswith("127.0.0.1:")
CLIENTS = json.load(open(os.environ["TENANT_CREDENTIALS_FILE"]))


def ask(method, path, header="", body=None):
    request = urllib.request.Request(f"http://{ADDRESS}{path}", method=method, data=body, headers={"Authorization": header})
    try:
        with urllib.request.urlopen(request, timeout=5) as answer:
            return answer.status, answer.read().decode()
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode()


def basic(name, secret):
    return "Basic " + base64.b64encode(f"{name}:{secret}".encode()).decode()


def check(fine, what, seen=""):
    print(f"{'PASS' if fine else 'FAIL'}  {what}{'' if fine else f': {seen}'}", flush=True)
    if not fine:
        sys.exit(1)


writer = "Bearer " + json.loads(ask("POST", "/token", basic("acme-write", CLIENTS["acme-write"]["secret"]))[1])["access_token"]
status, body = ask("POST", "/jobs", writer, b'{"id": "gate-job", "name": "Made by the gate"}')
check(status == 201, "a writer creates a job", f"{status} {body}")
row = subprocess.run(["docker", "exec", f"{PREFIX}-pg", "psql", "-U", "postgres", "-d", "tenancy", "-Atc", "SELECT * FROM tenant_lab.jobs WHERE id = 'gate-job'"], capture_output=True, text=True).stdout
check("acme-write" in row, "and the database knows who it was", row)
reply = subprocess.run(["docker", "exec", f"{PREFIX}-redis", "redis-cli", "DBSIZE"], capture_output=True, text=True).stdout
check("NOAUTH" in reply, "Redis tells a stranger nothing", reply)
answers = [ask("POST", "/token", basic("acme-write", f"guess-{n}"))[0] for n in range(300)]
check(answers.count(401) <= 60 and answers.count(429) >= 240, "300 guesses are slowed down", {s: answers.count(s) for s in set(answers)})
