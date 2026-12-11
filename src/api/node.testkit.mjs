// A real HTTP node for the route tests: `handle(req, body, res)` answers.
import http from "node:http";
import { once } from "node:events";
import { Peer } from "../wire/peers.js";

export async function withNode(handle, run) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, "http://node");
    requests.push({ method: req.method, url, headers: req.headers, body });
    await handle({ method: req.method, url, headers: req.headers, body }, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const peer = new Peer("AAAAAAAAAAAAAAAA", ["127.0.0.1"], port, "127.0.0.1");
  try {
    return await run(peer, requests, `http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

/** Answer `status` with `headers` and `body`. */
export const reply = (status, headers = {}, body = undefined) => (_req, res) => {
  res.writeHead(status, headers);
  res.end(body);
};
