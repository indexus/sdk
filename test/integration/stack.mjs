// A local Indexus network for the integration tests: one issuer and a few
// nodes built from a core checkout, on free ports, in a temporary folder.
//
// INDEXUS_CORE  the core checkout (default: ../core beside this repository)

import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const CORE = resolve(process.env.INDEXUS_CORE ?? join(here, "../../../core"));

export function coreAvailable() {
  return existsSync(join(CORE, "cmd/node")) && existsSync(join(CORE, "cmd/issuer"));
}

function freePort() {
  return new Promise((ok, fail) => {
    const server = createServer();
    server.unref();
    server.on("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => ok(port));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(url, accept, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        const body = await response.json();
        if (accept(body)) return body;
        last = body;
      }
    } catch (error) {
      last = error.message;
    }
    await sleep(100);
  }
  throw new Error(`${url} not ready: ${JSON.stringify(last)}`);
}

/** Build the binaries once into dir/bin. */
function build(dir) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  for (const [name, pkg] of [
    ["issuer", "./cmd/issuer"],
    ["node", "./cmd/node"],
    ["localdata", "./tools/localdata"],
    ["prep", "./tools/prep"],
  ]) {
    execFileSync("go", ["build", "-o", join(bin, name), pkg], { cwd: CORE, stdio: "inherit" });
  }
  return bin;
}

/**
 * Start an issuer and `nodes` nodes. The first creates the network, the
 * others join it.
 * @returns {Promise<Stack>}
 */
export async function startStack({ nodes = 2, network = "itest" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "indexus-itest-"));
  const bin = build(dir);
  const children = [];
  const run = (command, args, cwd, log) => {
    const child = spawn(join(bin, command), args, { cwd, stdio: ["ignore", "ignore", "pipe"] });
    let tail = "";
    child.stderr.on("data", (chunk) => {
      tail = (tail + chunk).slice(-4000);
    });
    child.tail = () => tail;
    child.label = log;
    children.push(child);
    return child;
  };

  const issuerPort = await freePort();
  const issuer = `http://127.0.0.1:${issuerPort}`;
  const ports = [];
  for (let i = 0; i < nodes; i++)
    ports.push({ p2p: await freePort(), monitoring: await freePort() });

  run(
    "issuer",
    [
      "-addr",
      `127.0.0.1:${issuerPort}`,
      "-network",
      network,
      "-key",
      join(dir, "issuer.ed25519"),
      "-bootstrap",
      "127.0.0.1",
      "-p2pPort",
      String(ports[0].p2p),
    ],
    dir,
    "issuer",
  );
  await waitFor(`${issuer}/health`, (b) => b.status === "ok");

  for (let i = 0; i < nodes; i++) {
    const home = join(dir, `n${i}`);
    mkdirSync(home);
    const config = {
      storage: { path: "node", identity_directory: "." },
      identity: { network, cluster: network, issuer },
      network: {
        listen: `127.0.0.1:${ports[i].p2p}`,
        monitoring: `127.0.0.1:${ports[i].monitoring}`,
        advertise: ["127.0.0.1"],
        ...(i > 0 ? { bootstrap: [`http://127.0.0.1:${ports[0].p2p}`] } : {}),
      },
    };
    writeFileSync(join(home, "node.json"), JSON.stringify(config, null, 2));
    if (i === 0)
      execFileSync(join(bin, "node"), ["init", "-config", "node.json"], {
        cwd: home,
        stdio: "ignore",
      });
    run("node", ["serve", "-config", "node.json"], home, `node ${i}`);
    await waitFor(`http://127.0.0.1:${ports[i].monitoring}/status`, (s) => s.client_ready === true);
  }
  await waitFor(`http://127.0.0.1:${ports[0].monitoring}/status`, (s) => s.peers >= nodes);

  return {
    dir,
    bin,
    issuer,
    hosts: ports.map((p) => `127.0.0.1|${p.p2p}`),
    p2p: ports.map((p) => `http://127.0.0.1:${p.p2p}`),
    monitoring: ports.map((p) => `http://127.0.0.1:${p.monitoring}`),
    async token(scopes = ["read", "write"]) {
      const response = await fetch(`${issuer}/v1/issue/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: "sdk-itest", scopes }),
      });
      const { token } = await response.json();
      if (!token) throw new Error("issuer gave no token");
      return token;
    },
    /** Prepare an NDJSON file as IXP1 batches and install them across every node. */
    bulk(ndjsonPath) {
      const out = join(dir, "batches");
      rmSync(out, { recursive: true, force: true });
      execFileSync(join(bin, "prep"), ["ndjson", "-out", out, ndjsonPath], { stdio: "ignore" });
      return execFileSync(
        join(bin, "localdata"),
        ["-bulk", out, "-write", this.p2p.join(","), "-issuer", issuer],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    },
    logs() {
      return children.map((c) => `--- ${c.label}\n${c.tail()}`).join("\n");
    },
    async stop({ keep = false } = {}) {
      for (const child of children.reverse()) child.kill("SIGTERM");
      await Promise.all(
        children.map((c) => (c.exitCode === null ? new Promise((r) => c.once("exit", r)) : null)),
      );
      if (!keep) rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** @typedef {Awaited<ReturnType<typeof startStack>>} Stack */
