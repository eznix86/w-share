import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { cleanUp, onCleanup, scratch } from "../localtls/e2e/sandbox.ts";
import { freePort, rawServer } from "../localtls/e2e/servers.ts";
import { certFile, makeCertificates, type CertName } from "./e2e/certificates.ts";
import { connectProxy, fakeGitHub, redirect, reply, send, whole, type Answer } from "./e2e/github.ts";
import { ask, buildProbe, fakeGitHubAt, reach, trustTestAuthority, type Question, type Wiring } from "./e2e/probe.ts";

setDefaultTimeout(60_000);

const SCRIPT = "#!/usr/bin/env sh\nset -eu\necho installed\n";
const INSTALLER_LIMIT = 262_144;
const LATEST_PATH = "/eznix86/w-share/releases/latest";
const INSTALLER_PATH = "/eznix86/w-share/main/install.sh";
const BOTH: Question[] = ["latest", "installer"];

const tagPage = (tag: string) => `https://github.com/eznix86/w-share/releases/tag/${tag}`;
const taken = `installer bytes=${SCRIPT.length}\n${SCRIPT}`;
const failed = (reason: string) => `failed Failure.${reason}\n`;

const asGitHub: Answer = (request, socket) => {
  socket.end(request.path === LATEST_PATH ? redirect(tagPage("v1.5.8")) : whole(SCRIPT));
};

const towards = (port: number, wiring: Wiring = {}): Wiring => ({
  ...wiring,
  curl: [...trustTestAuthority(), ...fakeGitHubAt(port), ...(wiring.curl ?? [])],
});

async function directory(name: string, file: string, content: string): Promise<string> {
  const path = join(scratch, name);
  mkdirSync(path, { recursive: true });
  await Bun.write(join(path, file), content);
  return path;
}

const homeWithCurlrc = async (name: string, lines: string[]) => {
  const home = await directory(name, ".curlrc", `${lines.join("\n")}\n`);
  return [`HOME=${home}`, `CURL_HOME=${home}`, `XDG_CONFIG_HOME=${home}`];
};

function plainServer(): { port: number; hits: () => number } {
  let hits = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      hits += 1;
      return new Response(SCRIPT);
    },
  });
  onCleanup(() => server.stop(true));
  return { port: server.port!, hits: () => hits };
}

beforeAll(async () => {
  await buildProbe();
  await makeCertificates();
}, 600_000);

afterAll(cleanUp);

describe("a good answer", () => {
  test("the latest tag is read from the redirect, without fetching the tag page", async () => {
    const github = await fakeGitHub(asGitHub);

    const out = await ask("latest", towards(github.port));

    expect(out).toBe("latest v1.5.8\n");
    expect(github.requests).toEqual([{ host: "github.com", path: LATEST_PATH, userAgent: "w-share" }]);
  });

  test("the installer arrives unchanged", async () => {
    const github = await fakeGitHub(asGitHub);

    const out = await ask("installer", towards(github.port));

    expect(out).toBe(taken);
    expect(github.requests).toEqual([{ host: "raw.githubusercontent.com", path: INSTALLER_PATH, userAgent: "w-share" }]);
  });

  test("a proxy named in the environment is used", async () => {
    const github = await fakeGitHub(asGitHub);
    const proxy = await connectProxy();
    const curl = [...trustTestAuthority(), ...reach("raw.githubusercontent.com:443", github.port)];

    const out = await ask("installer", {
      curl,
      environment: [`https_proxy=http://127.0.0.1:${proxy.port}`, "no_proxy=", "NO_PROXY="],
    });

    expect(out).toBe(taken);
    expect(proxy.asked).toEqual([`127.0.0.1:${github.port}`]);
  });
});

describe("the user's curl settings", () => {
  test.each(BOTH)("a .curlrc with insecure does not make the %s accept a bad certificate", async (what) => {
    const github = await fakeGitHub(asGitHub, "self");

    const out = await ask(what, towards(github.port, { environment: await homeWithCurlrc("insecure-home", ["insecure"]) }));

    expect(out).toBe(failed("CertificateRefused"));
    expect(github.requests).toEqual([]);
  });

  test("a .curlrc cannot add redirects, a header or a proxy", async () => {
    const github = await fakeGitHub(asGitHub);
    const environment = await homeWithCurlrc("busy-home", ["location", 'header = "User-Agent: someone"', "proxy = http://127.0.0.1:1"]);

    const out = await ask("latest", towards(github.port, { environment }));

    expect(out).toBe("latest v1.5.8\n");
    expect(github.requests).toEqual([{ host: "github.com", path: LATEST_PATH, userAgent: "w-share" }]);
  });

  test("a certificate authority named in CURL_CA_BUNDLE is trusted", async () => {
    const github = await fakeGitHub(asGitHub);

    const out = await ask("installer", { curl: fakeGitHubAt(github.port), environment: [`CURL_CA_BUNDLE=${certFile("ca")}`] });

    expect(out).toBe(taken);
  });

  test("without that variable the same certificate is refused", async () => {
    const github = await fakeGitHub(asGitHub);

    const out = await ask("installer", { curl: fakeGitHubAt(github.port), environment: ["-u", "CURL_CA_BUNDLE"] });

    expect(out).toBe(failed("CertificateRefused"));
    expect(github.requests).toEqual([]);
  });
});

describe("redirects", () => {
  test.each(BOTH)("asking for the %s refuses a redirect to http and never connects there", async (what) => {
    const plain = plainServer();
    const github = await fakeGitHub(send(redirect("http://github.com/eznix86/w-share/releases/tag/v9.9.9")));

    const out = await ask(what, towards(github.port, { curl: reach("github.com:80", plain.port) }));

    expect(out).toBe(failed("UnexpectedAnswer"));
    expect(plain.hits()).toBe(0);
  });

  test.each(BOTH)("asking for the %s refuses a redirect to another host", async (what) => {
    const other = await fakeGitHub(send(whole(SCRIPT)));
    const github = await fakeGitHub(send(redirect("https://evil.example/eznix86/w-share/releases/tag/v9.9.9")));

    const out = await ask(what, towards(github.port, { curl: reach("evil.example:443", other.port) }));

    expect(out).toBe(failed("UnexpectedAnswer"));
    expect(other.requests).toEqual([]);
  });

  test.each(BOTH)("asking for the %s gives up on an endless redirect", async (what) => {
    const github = await fakeGitHub((request, socket) => socket.end(redirect(request.path)));

    const out = await ask(what, towards(github.port));

    expect(out).toBe(failed("UnexpectedAnswer"));
    expect(github.requests).toHaveLength(4);
  });

  test("a relative redirect on the same host is followed", async () => {
    const github = await fakeGitHub((request, socket) => socket.end(request.path === INSTALLER_PATH ? redirect("/moved/install.sh") : whole(SCRIPT)));

    const out = await ask("installer", towards(github.port));

    expect(out).toBe(taken);
    expect(github.requests.map((request) => request.path)).toEqual([INSTALLER_PATH, "/moved/install.sh"]);
  });

  test("the certificate is checked again after a redirect", async () => {
    const github = await fakeGitHub((_request, socket) => {
      github.show("wrong");
      socket.end(redirect("/moved/install.sh"));
    });

    const out = await ask("installer", towards(github.port));

    expect(out).toBe(failed("CertificateRefused"));
    expect(github.requests).toHaveLength(1);
  });
});

describe("certificates", () => {
  const bad: CertName[] = ["expired", "self", "wrong"];

  test.each(bad.flatMap((name) => BOTH.map((what) => [name, what] as const)))("the %s certificate is refused for the %s", async (name, what) => {
    const github = await fakeGitHub(asGitHub, name);

    const out = await ask(what, towards(github.port));

    expect(out).toBe(failed("CertificateRefused"));
    expect(github.requests).toEqual([]);
  });
});

describe("the body", () => {
  const long = `Content-Length: ${SCRIPT.length + 100}`;
  const chunk = `${SCRIPT.length.toString(16)}\r\n${SCRIPT}\r\n`;

  test.each([
    ["shorter than the stated length, closed properly", send(reply(200, [long], SCRIPT))],
    ["shorter than the stated length, connection dropped", ((_request, socket) => socket.write(reply(200, [long], SCRIPT), () => socket.destroy())) as Answer],
    ["chunked without the last chunk", send(reply(200, ["Transfer-Encoding: chunked"], chunk))],
  ] as Array<[string, Answer]>)("%s: the installer is not accepted", async (_title, answer) => {
    const github = await fakeGitHub(answer);

    const out = await ask("installer", towards(github.port));

    expect(out).toBe(failed("NoNetwork"));
  });

  test("a body that ends only with the connection is refused", async () => {
    const github = await fakeGitHub(send(reply(200, [], SCRIPT)));

    const out = await ask("installer", towards(github.port));

    expect(out).toBe(failed("UnexpectedAnswer"));
  });

  test("an error page is not an installer", async () => {
    const github = await fakeGitHub(send(reply(404, [`Content-Length: ${SCRIPT.length}`], SCRIPT)));

    const out = await ask("installer", towards(github.port));

    expect(out).toBe(failed("UnexpectedAnswer"));
  });

  const huge = "#".repeat(INSTALLER_LIMIT + 1);

  test.each([
    ["a stated length", whole(huge)],
    ["chunks", reply(200, ["Transfer-Encoding: chunked"], `${huge.length.toString(16)}\r\n${huge}\r\n0\r\n\r\n`)],
  ])("over the size limit with %s is refused", async (_title, answer) => {
    const github = await fakeGitHub(send(answer));

    const out = await ask("installer", towards(github.port));

    expect(out).toBe(failed("UnexpectedAnswer"));
  });

  test("exactly at the size limit is taken", async () => {
    const github = await fakeGitHub(send(whole("#".repeat(INSTALLER_LIMIT))));

    const out = await ask("installer", towards(github.port));

    expect(out).toStartWith(`installer bytes=${INSTALLER_LIMIT}\n`);
  });
});

describe("strange tags", () => {
  test.each([
    ["a semicolon", "v1.0.0;rm"],
    ["a short command", "v1;rm"],
    ["a terminal escape", "v1.0.0\u001b[31m"],
    ["a bell", "v1.0.0\u0007"],
    ["a null byte", "v1.0.0\u0000"],
    ["a space", "v1.0.0 -x"],
    ["a command substitution", "v1.0.0$(id)"],
    ["a curl glob", "v1.0.{0,1}"],
  ])("a tag with %s is refused", async (_title, tag) => {
    const github = await fakeGitHub(send(redirect(tagPage(tag))));

    const out = await ask("latest", towards(github.port));

    expect(out).toBe(failed("UnexpectedAnswer"));
  });
});

describe("no useful answer", () => {
  test.each(BOTH)("a server that never starts TLS times out the %s", async (what) => {
    const port = rawServer("silent");

    const out = await ask(what, towards(port, { limitMs: 500 }));

    expect(out).toBe(failed("TimedOut"));
  });

  test.each(BOTH)("a server that never answers the request times out the %s", async (what) => {
    const github = await fakeGitHub(() => {});

    const out = await ask(what, towards(github.port, { limitMs: 500 }));

    expect(out).toBe(failed("TimedOut"));
  });

  test("the latest check gives up after 3 seconds", async () => {
    const github = await fakeGitHub(() => {});
    const started = performance.now();

    const out = await ask("latest", towards(github.port, { limitMs: 0 }));

    const seconds = (performance.now() - started) / 1000;
    expect(out).toBe(failed("TimedOut"));
    expect(seconds).toBeGreaterThan(2.9);
    expect(seconds).toBeLessThan(5);
  });

  test("the time limit covers all redirects together", async () => {
    const github = await fakeGitHub((request, socket) => {
      setTimeout(() => socket.end(redirect(request.path)), 400);
    });

    const out = await ask("installer", towards(github.port, { limitMs: 1000 }));

    expect(out).toBe(failed("TimedOut"));
  });

  test("a name that cannot be resolved is reported as such", async () => {
    const out = await ask("latest", { curl: ["--connect-to", "github.com:443:nowhere.invalid:443", "--noproxy", "*"] });

    expect(out).toBe(failed("NameNotFound"));
  });

  test("a port with no listener is reported as no network", async () => {
    const out = await ask("latest", towards(freePort()));

    expect(out).toBe(failed("NoNetwork"));
  });
});

describe("the curl program", () => {
  test.each(BOTH)("asking for the %s without curl says that curl is missing", async (what) => {
    const out = await ask(what, { environment: ["PATH=/nonexistent"] });

    expect(out).toBe(failed("CurlMissing"));
  });

  test("curl is not given the w-share token", async () => {
    const path = await directory("recording", "curl", `#!/bin/sh\n/usr/bin/env > "$(dirname "$0")/environment"\nexit 7\n`);
    chmodSync(join(path, "curl"), 0o755);

    const out = await ask("latest", { environment: [`PATH=${path}:/usr/bin:/bin`, "W_SHARE_TOKEN=not-a-real-token", "KEPT=yes"] });

    const received = (await Bun.file(join(path, "environment")).text()).split("\n");
    expect(out).toBe(failed("NoNetwork"));
    expect(received).toContain("KEPT=yes");
    expect(received.filter((line) => line.startsWith("W_SHARE_TOKEN="))).toEqual([]);
  });

  test("a curl that ignores its time limit is stopped and waited for", async () => {
    const marker = `37.${process.pid}`;
    const path = await directory("hanging", "curl", `#!/bin/sh\nexec /bin/sleep ${marker}\n`);
    chmodSync(join(path, "curl"), 0o755);

    const out = await ask("latest", { limitMs: 500, environment: [`PATH=${path}`] });

    const left = Bun.spawnSync(["pgrep", "-f", `sleep ${marker}`]).stdout.toString();
    expect(out).toBe(failed("TimedOut"));
    expect(left).toBe("");
  });
});
