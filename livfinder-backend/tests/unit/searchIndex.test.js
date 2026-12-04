import { describe, expect, it } from "vitest";
import { closeEnough } from "../../src/modules/search/searchIndex/index.js";

describe("search index: when a found place counts as named", () => {
  it("allows the reader's typos per word", () => {
    expect(closeEnough("dubay marena", "Dubai Marina")).toBe(true);
    expect(closeEnough("jumeira", "Jumeirah")).toBe(true);
    expect(closeEnough("london", "London")).toBe(true);
  });

  it("allows a typo of the first two or more words of a longer name", () => {
    expect(closeEnough("dubai hils", "Dubai Hills Estate", { prefix: true })).toBe(true);
    expect(closeEnough("dubai", "Dubai Hills Estate", { prefix: true })).toBe(false);
    expect(closeEnough("dubai hils", "Dubai Hills", { prefix: true })).toBe(false);
  });

  it("refuses other words, other lengths and short-word typos", () => {
    expect(closeEnough("dubai", "Dubai Marina")).toBe(false);
    expect(closeEnough("bay", "Bar")).toBe(false);
    expect(closeEnough("marina", "Sabina")).toBe(false);
  });
});
