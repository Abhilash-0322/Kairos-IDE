// M21 section 9 (KAI-193 L2): normalizeOriginUrl, the shared repository key across Macs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeOriginUrl } from "../dist/index.js";

test("origin URLs normalize to one key across https, ssh, and scp forms", () => {
  for (const url of ["https://github.com/haelyra/Kairos-IDE.git", "https://user@GitHub.com/haelyra/Kairos-IDE/", "git@github.com:haelyra/Kairos-IDE.git", "ssh://git@github.com/haelyra/Kairos-IDE.git", "ssh://git@github.com:22/haelyra/Kairos-IDE", "https://github.com/Haelyra/kairos-ide"]) {
    assert.equal(normalizeOriginUrl(url), "github.com/haelyra/kairos-ide", url);
  }
});

test("other hosts keep the path's case; a non-URL is null", () => {
  assert.equal(normalizeOriginUrl("https://GitLab.example.com/Group/Repo.git"), "gitlab.example.com/Group/Repo");
  assert.equal(normalizeOriginUrl("git@gitlab.example.com:Group/Sub/Repo.git"), "gitlab.example.com/Group/Sub/Repo");
  for (const url of ["/Users/me/repo", "repo", "https://github.com/../x", "https://github.com/", "file:///tmp/x"]) assert.equal(normalizeOriginUrl(url), null, url);
});
