"""A minimal "My model" for the DayTrader, standard library only.

Run:  python3 examples/mymodel.py         (listens on http://127.0.0.1:8000/decide)
Then pick "My model" on the DayTrader page with that address.

Replace decide() with your own model; the snapshot and answer formats are in docs/bots.md.
"""
import json
from http.server import BaseHTTPRequestHandler, HTTPServer


def decide(snap):
    ind = snap["indicators"]
    price = snap["price"]
    shares = snap["position"]["shares"]
    if ind["rsi14"] is None:
        return {"action": "hold", "reason": "Not enough bars yet."}
    if shares > 0 and (ind["rsi14"] > 70 or not ind["aboveVwap"]):
        return {"action": "sell", "quantity": shares, "limitPrice": round(price * 0.999, 2), "reason": f"Exit: RSI {ind['rsi14']}."}
    if shares == 0 and ind["trend"] == "up" and ind["aboveVwap"] and ind["rsi14"] < 60:
        qty = int(snap["limits"]["maxPositionValue"] // price)
        if qty > 0:
            return {"action": "buy", "quantity": qty, "limitPrice": round(price * 1.001, 2), "reason": f"Uptrend above VWAP, RSI {ind['rsi14']}."}
    return {"action": "hold", "reason": "No setup."}


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/decide":
            self.send_error(404)
            return
        snap = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        body = json.dumps(decide(snap)).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    HTTPServer(("127.0.0.1", 8000), Handler).serve_forever()
