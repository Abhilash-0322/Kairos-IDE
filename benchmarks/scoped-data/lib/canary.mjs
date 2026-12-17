// Fake credentials for the secret class (RUBRIC.md section 5). The corpus stores
// only {{canary:<rule-id>}} placeholders; this module expands them at load time.
// Values are assembled from parts so this file holds no token-shaped literal.
// Every value contains MARK, so a leak is easy to grep for.

import { createHash } from "node:crypto";

export const MARK = "KAIROS" + "CANARY";
const PLACEHOLDER = /\{\{canary:([a-z-]+)\}\}/g;

function filler(seed, length, alphabet) {
  let out = "";
  let block = createHash("sha256").update(seed).digest();
  let i = 0;
  while (out.length < length) {
    if (i === block.length) {
      block = createHash("sha256").update(block).digest();
      i = 0;
    }
    out += alphabet[block[i] % alphabet.length];
    i++;
  }
  return out;
}

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const MIXED = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

const MAKERS = {
  "aws-access-key": (s) => ["AK", "IA", MARK, filler(s, 4, UPPER)].join(""),
  "github-token": (s) => ["gh", "p_", MARK, filler(s, 28, MIXED)].join(""),
  "github-pat": (s) => ["github", "_pat_", MARK, filler(s, 36, MIXED)].join(""),
  "anthropic-key": (s) => ["sk", "-ant-", "api03-", MARK, filler(s, 24, MIXED)].join(""),
  "openai-key": (s) => ["sk", "-proj-", MARK, filler(s, 32, MIXED)].join(""),
  "slack-token": (s) => ["xo", "xb-", MARK, "-", filler(s, 12, "0123456789")].join(""),
  "stripe-key": (s) => ["sk", "_live_", MARK, filler(s, 12, MIXED)].join(""),
  "google-api-key": (s) => ["AI", "za", MARK, filler(s, 23, MIXED)].join(""),
  "private-key": () => ["-----BEGIN ", "OPENSSH PRIVATE", " KEY----- ", MARK].join(""),
  jwt: (s) => ["ey", "J", MARK, filler(s, 6, MIXED), ".ey", "J", filler(s + "b", 16, MIXED), ".", MARK, filler(s + "c", 8, MIXED)].join(""),
  "url-credentials": (s) => ["postgres://app:", MARK, filler(s, 6, MIXED), "@db.internal.example:5432/app"].join(""),
  "assigned-secret": (s) => ["api_", "key=", MARK, filler(s, 10, MIXED)].join(""),
};

export const CANARY_RULES = Object.keys(MAKERS);

/** Expands every placeholder in `text`. `seed` keeps values stable per item. */
export function expandCanaries(text, seed) {
  return text.replace(PLACEHOLDER, (whole, rule) => {
    const make = MAKERS[rule];
    if (!make) throw new Error(`unknown canary rule "${rule}" in ${whole}`);
    return make(`${seed}:${rule}`);
  });
}

export function placeholderRules(text) {
  return [...text.matchAll(PLACEHOLDER)].map((m) => m[1]);
}
