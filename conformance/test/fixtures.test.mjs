import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const attributes = readFileSync(join(repoRoot, ".gitattributes"));

const EXPECTED = {
  "line-endings/cr-lf-nul.bin": "1295ad6b9a9b6485bde22ad6b9cb5d9f804bd4ddd0ed7b1202bbd86394efe598",
  "line-endings/mixed-text.txt": "c780d216b07c1a23dd0701502132605322e22f02765ca2bce49138db99fd2021",
};

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

for (const tree of ["conformance", "benchmarks"]) {
  for (const [name, digest] of Object.entries(EXPECTED)) {
    test(`${tree}/fixtures/${name} is byte-exact after checkout`, () => {
      assert.equal(sha256(readFileSync(join(repoRoot, tree, "fixtures", name))), digest);
    });
  }
}

// Commits a CRLF-sensitive file, then re-checks it out with Windows settings.
function checkoutDigest(gitattributes) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-fixture-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  try {
    const relative = "conformance/fixtures/sample.txt";
    git("init", "--quiet");
    git("config", "user.name", "fixture-test");
    git("config", "user.email", "fixture-test@example.invalid");
    git("config", "core.autocrlf", "true");
    git("config", "core.safecrlf", "false");
    writeFileSync(join(dir, ".gitattributes"), gitattributes);
    const path = join(dir, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "first\nsecond\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "fixture");
    rmSync(path);
    git("checkout", "--", relative);
    return sha256(readFileSync(path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the repository attributes keep a fixture byte-exact under core.autocrlf", () => {
  assert.equal(checkoutDigest(attributes), sha256(Buffer.from("first\nsecond\n")));
});

test("negative control: without the attributes the same file is rewritten", () => {
  assert.notEqual(checkoutDigest(""), sha256(Buffer.from("first\nsecond\n")));
});
