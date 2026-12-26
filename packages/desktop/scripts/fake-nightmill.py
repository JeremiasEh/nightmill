"""A stand-in for nightmill's API, for the app's smoke test in CI: one ticket
waits for a decision, one runs. Logs each request and whether it carried the
expected token."""

import json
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


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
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
