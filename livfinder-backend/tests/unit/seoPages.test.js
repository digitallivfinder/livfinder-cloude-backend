import { describe, expect, it } from "vitest";
import { normalizeSeoPath, sanitizeIntro } from "../../src/modules/seo/seoPages.service.js";

describe("normalizeSeoPath", () => {
  it("keeps only the path, lower-cased, without a trailing slash", () => {
    expect(normalizeSeoPath("https://livfinder.com/Real-Estate/UAE/Dubai/?page=2#top")).toBe("/real-estate/uae/dubai");
    expect(normalizeSeoPath("cars/ferrari/")).toBe("/cars/ferrari");
    expect(normalizeSeoPath("/")).toBe("/");
  });

  it("refuses private areas and junk", () => {
    expect(normalizeSeoPath("/admin/seo")).toBeNull();
    expect(normalizeSeoPath("/portal")).toBeNull();
    expect(normalizeSeoPath("/v1/public/sitemap")).toBeNull();
    expect(normalizeSeoPath("/cars/<script>")).toBeNull();
  });
});

describe("sanitizeIntro", () => {
  it("keeps paragraphs, emphasis and links and drops everything else", () => {
    expect(sanitizeIntro('<p onclick="x()">Hello <strong>Dubai</strong> <a href="/real-estate" class="x">homes</a><script>alert(1)</script></p>')).toBe(
      '<p>Hello <strong>Dubai</strong> <a href="/real-estate">homes</a></p>'
    );
    expect(sanitizeIntro('<a href="javascript:alert(1)">x</a>')).toBe("<a>x</a>");
  });

  it("is null when nothing readable is left", () => {
    expect(sanitizeIntro("<p> </p>")).toBeNull();
  });
});
