import assert from "node:assert/strict";
import test from "node:test";

import { parseSeenArchiveItems } from "./archive-seen.ts";

test("seen-thumbnail payloads are bounded, validate every ID and deduplicate requests", () => {
  assert.deepEqual(parseSeenArchiveItems({ itemIds: ["a", "b", "a"] }), ["a", "b"]);
  for (const body of [
    null, {}, { itemIds: [] }, { itemIds: [""] }, { itemIds: [null] },
    { itemIds: [{ $ne: null }] }, { itemIds: ["a".repeat(129)] },
    { itemIds: Array.from({ length: 101 }, (_, index) => `item-${index}`) },
  ]) {
    assert.equal(parseSeenArchiveItems(body), null);
  }
});
