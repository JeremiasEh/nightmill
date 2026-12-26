"""A stand-in for nightmill's API, for the app's smoke test in CI: one ticket
waits for a decision, one runs. Logs each request and whether it carried the
expected token. With a folder as second argument, it also offers the update in
it: `/latest.json` and `/updates/<file>`, as a release would."""

import json
import os
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

TOKEN = "Bearer nmt_smoke-test-token"
AT = "2026-12-26T10:00:00.000Z"


def ticket(**fields):
    base = {
        "id": "t1", "project": "shop", "externalId": "SHOP-12", "url": None,
        "title": "Export reports as CSV", "status": "waiting", "stage": "implementation",
        "environment": None, "phase": "gate", "attempt": 1, "reason": None, "change": None,
        "risk": {"level": "low", "reasons": []}, "replay": None, "questions": None,
        "summary": "Adds a CSV export to the reports page, with two tests.",
        "since": AT, "costMicroUsd": 840000, "createdAt": AT, "updatedAt": AT,
        "may": {"decide": True, "answer": True},
    }
    base.update(fields)
    return base


ANSWERS = {
    "/api/v1/tickets?status=waiting&limit=200": {"tickets": [ticket()], "more": False},
    "/api/v1/tickets?status=running&limit=200": {"tickets": [ticket(
        id="t2", externalId="SHOP-13", title="Fix the tax rounding", status="running",
        phase="running", stage="tests", may=None)], "more": False},
    "/api/v1/stops": {"stops": []},
    "/api/v1/session": {"user": {"id": "u", "email": "jo@example.com", "name": "Jo"},
                        "role": "admin", "roles": ["admin"]},
    "/api/v1/costs?period=month": {"costs": [{"project": "shop", "stage": "implementation",
        "model": None, "runs": 3, "inputTokens": 0, "outputTokens": 0,
        "costMicroUsd": 8170000}], "budgets": []},
}


UPDATES = sys.argv[2] if len(sys.argv) > 2 else None


class Handler(BaseHTTPRequestHandler):
    def send_file(self, path, kind):
        print(f"update GET {self.path}", flush=True)
        if UPDATES is None or not os.path.isfile(path):
            self.send_response(404)
            self.end_headers()
            return
        with open(path, "rb") as file:
            body = file.read()
        self.send_response(200)
        self.send_header("content-type", kind)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/latest.json":
            return self.send_file(os.path.join(UPDATES or "", "latest.json"), "application/json")
        if self.path.startswith("/updates/"):
            name = os.path.basename(self.path)
            return self.send_file(os.path.join(UPDATES or "", name), "application/gzip")
        authorized = self.headers.get("authorization") == TOKEN
        print(f"{'token' if authorized else 'NO-TOKEN'} GET {self.path}", flush=True)
        answer = ANSWERS.get(self.path)
        status = 401 if not authorized else 200 if answer is not None else 404
        body = json.dumps(answer if status == 200 else {"error": "no"}).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


HTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
