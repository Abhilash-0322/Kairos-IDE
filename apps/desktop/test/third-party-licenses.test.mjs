// KAI-252: the third-party license file. Packaging stops when it is missing, leaves out a package
// that ships, or has no license text for one.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildConfig } from "../scripts/package-mac.mjs";
import { cratesOf, licenseIds, LICENSES_FILE, listedPackages, npmPackages, renderLicenses, repositoryUrl, verifyBundledLicenses, withTexts } from "../scripts/third-party-licenses.mjs";

const repo = fileURLToPath(new URL("../../..", import.meta.url));

function put(path, body) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

function folder(t) {
  const root = mkdtempSync(join(tmpdir(), "kairos-licenses-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const row = (kind, name, version, over = {}) => ({ kind, name, version, license: "MIT", repository: `https://example.com/${name}`, texts: [`MIT ${name}`], ...over });

test("the bundle carries the file the app opens", () => {
  assert.equal(buildConfig({ version: "1.2.3" }).bundle.resources[`../build/${LICENSES_FILE}`], LICENSES_FILE);
  assert.match(readFileSync(join(repo, "apps/desktop/src-tauri/src/external.rs"), "utf8"), new RegExp(`LICENSES_FILE: &str = "${LICENSES_FILE}"`));
});

test("a bundle fails without the file, or when a shipped package is not in it", (t) => {
  const resources = folder(t);
  assert.deepEqual(verifyBundledLicenses(resources).problems, [`${LICENSES_FILE} is missing from the bundle`]);
  put(join(resources, LICENSES_FILE), "");
  assert.match(verifyBundledLicenses(resources).problems.join(), /lists no package/);
  put(join(resources, LICENSES_FILE), renderLicenses([row("npm", "@scope/one", "1.0.0"), row("cargo", "two", "2.0.0")]));
  put(join(resources, "daemon/node_modules/@scope/one/package.json"), '{"version":"1.0.0"}');
  put(join(resources, "daemon/node_modules/@kairos/cli/package.json"), '{"version":"0.0.0"}');
  assert.deepEqual(verifyBundledLicenses(resources, ["cargo: two 2.0.0"]), { packages: 2, problems: [] });
  // Found in the payload itself, whatever the generator thought.
  put(join(resources, "daemon/node_modules/three/package.json"), '{"version":"3.0.0"}');
  assert.deepEqual(verifyBundledLicenses(resources, ["cargo: two 2.0.1"]).problems, [`cargo: two 2.0.1 is not in ${LICENSES_FILE}`, `npm: three 3.0.0 is not in ${LICENSES_FILE}`]);
});

test("each package has a line with its license, and a shared text is printed once", () => {
  const text = renderLicenses([row("npm", "a", "1.0.0", { texts: ["same  text"] }), row("cargo", "b", "2.0.0", { license: "Zlib", texts: ["same text", "other"] })]);
  assert.match(text, /^npm: a 1\.0\.0 \| MIT \| https:\/\/example\.com\/a \| \[1\]$/m);
  assert.match(text, /^cargo: b 2\.0\.0 \| Zlib \| https:\/\/example\.com\/b \| \[1\] \[2\]$/m);
  assert.equal(text.match(/same\s+text/g).length, 1);
  assert.deepEqual([...listedPackages(text)], ["npm: a 1.0.0", "cargo: b 2.0.0"]);
});

test("a package without a text takes its repository's or a committed one, and otherwise stops the build", () => {
  const bare = (over) => row("cargo", "bare", "1.0.0", { texts: [], ...over });
  const sibling = row("cargo", "sibling", "1.0.0", { license: "Apache-2.0 OR MIT", repository: "https://example.com/r", texts: ["sibling text"] });
  assert.deepEqual(withTexts([sibling, bare({ license: "MIT OR Apache-2.0", repository: "https://example.com/r" })])[0].texts, ["sibling text"]);
  assert.throws(() => withTexts([sibling, bare({ license: "Zlib", repository: "https://example.com/r" })]), /bare 1\.0\.0 \(Zlib, https:\/\/example\.com\/r\) ships no license text/);
  assert.match(withTexts([bare({ repository: "https://github.com/madsmtm/objc2" })])[0].texts[0], /Mads Marquart/);
  assert.throws(() => withTexts([bare({ license: null })]), /bare 1\.0\.0 names no license/);
});

test("only linked crates count: no build or dev dependencies, and none of this repository's", () => {
  const item = (name) => ({ id: name, name, version: "1.0.0", license: "MIT", repository: null, manifest_path: `/r/${name}/Cargo.toml` });
  const node = (id, deps) => ({ id, deps: deps.map(([pkg, kind]) => ({ pkg, dep_kinds: [{ kind }] })) });
  const crates = cratesOf({
    workspace_members: ["app"],
    packages: ["app", "linked", "deep", "builder", "tester"].map(item),
    resolve: { nodes: [node("app", [["linked", null], ["builder", "build"], ["tester", "dev"]]), node("linked", [["deep", null]]), node("deep", []), node("builder", []), node("tester", [])] },
  });
  assert.deepEqual(crates.map((crate) => crate.name).sort(), ["deep", "linked"]);
  assert.equal(crates[0].repository, `https://crates.io/crates/${crates[0].name}`);
});

test("every npm package Kairos ships today has a license and a text", () => {
  const rows = withTexts(npmPackages(repo));
  const names = rows.map((item) => item.name);
  for (const name of ["react", "react-dom", "@xterm/xterm", "@xterm/headless", "better-sqlite3", "pdfjs-dist", "dockview-react", "@tauri-apps/plugin-notification"]) assert.ok(names.includes(name), name);
  assert.ok(!names.some((name) => name.startsWith("@kairos/") || name === "vite"));
  assert.ok(rows.every((item) => item.license && item.texts.length));
});

test("repository and license values are read in the forms packages use", () => {
  for (const value of ["git+https://github.com/a/b.git", { url: "git://github.com/a/b.git" }, "github:a/b", "a/b", "git@github.com:a/b.git", "https://github.com/a/b/tree/main/crates/c"]) assert.equal(repositoryUrl(value), "https://github.com/a/b");
  assert.equal(repositoryUrl(undefined), null);
  assert.deepEqual(licenseIds("(MIT OR Apache-2.0) AND Unicode-3.0"), ["Apache-2.0", "MIT", "Unicode-3.0"]);
  assert.deepEqual(licenseIds("MIT/Apache-2.0"), ["Apache-2.0", "MIT"]);
});
