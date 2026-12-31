import { expect, test } from "bun:test";
import { upstreamUrl } from "./utils.ts";

const TARGET = new URL("http://127.0.0.1:8000/ignored?ignored=1#ignored");

test.each([
  { name: "an ordinary path is kept", path: "/docs/page?n=1", expected: "/docs/page?n=1" },
  { name: "an empty query is kept", path: "/page?", expected: "/page?" },
  { name: "a double slash stays part of the path", path: "//127.0.0.1:9/x", expected: "//127.0.0.1:9/x" },
  { name: "a slash and a backslash stay part of the path", path: "/\\127.0.0.1:9/x", expected: "//127.0.0.1:9/x" },
  { name: "two leading backslashes become part of the path", path: "\\\\host/x", expected: "///host/x" },
  { name: "a triple slash stays part of the path", path: "///host/x", expected: "///host/x" },
  { name: "an absolute URL becomes a plain path", path: "http://evil.test/x", expected: "/http://evil.test/x" },
  { name: "a leading at sign does not set the host", path: "@evil.test/", expected: "/@evil.test/" },
  { name: "an empty text is the root", path: "", expected: "/" },
  { name: "later double slashes are kept", path: "/a//b?q=//c", expected: "/a//b?q=//c" },
  { name: "encoded slashes stay encoded", path: "/%2f%2fhost", expected: "/%2f%2fhost" },
  { name: "a tab inside the leading slashes does not set the host", path: "/\t/host/x", expected: "//host/x" },
  { name: "a newline inside the leading slashes does not set the host", path: "/\n/host/x", expected: "//host/x" },
])("$name", ({ path, expected }) => {
  const url = upstreamUrl(TARGET, path);

  expect(url.href).toBe(`http://127.0.0.1:8000${expected}`);
});

test("keeps the scheme and the credentials of the target", () => {
  const target = new URL("https://user:secret@my-app.test");

  const url = upstreamUrl(target, "//evil.test/x");

  expect(url.href).toBe("https://user:secret@my-app.test//evil.test/x");
});
