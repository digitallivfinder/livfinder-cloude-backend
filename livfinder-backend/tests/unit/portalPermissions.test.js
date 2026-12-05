import { describe, expect, it } from "vitest";
import {
  allPortalKeys, defaultRoleKeys, flagsFromKeys, isPortalKey, memberPortalKeys, portalPermissionCatalog, withViews,
} from "../../src/modules/portal/portalPermissions.js";

/** Client portal permissions by sidebar menu (portal roles, 0091). */
describe("the portal layout", () => {
  it("has a tab per sidebar menu, and only the company's categories", () => {
    const tabs = portalPermissionCatalog(["cars", "real-estate"]).map((tab) => tab.id);
    expect(tabs).toEqual(["main", "real-estate", "cars", "engagement", "finance", "organization"]);
  });

  it("sets each category's pages per category, with All records", () => {
    const keys = allPortalKeys(["cars", "yachts"]);
    expect(keys).toContain("cars:listings:listings:edit");
    expect(keys).toContain("yachts:listings:listings:edit");
    expect(keys).toContain("cars:leads:leads:all");
    expect(keys).not.toContain("real-estate:listings:listings:edit");
  });

  it("gives developments no Delete or Export", () => {
    const keys = allPortalKeys(["real-estate-developments"]);
    expect(keys).toContain("real-estate-developments:listings:status:submit");
    expect(keys).not.toContain("real-estate-developments:listings:status:sold");
    expect(keys).not.toContain("real-estate-developments:listings:listings:delete");
  });

  it("splits listings and leads into what can be done to them", () => {
    const keys = allPortalKeys(["cars"]);
    expect(keys).toEqual(expect.arrayContaining([
      "cars:listings:media:edit",
      "cars:listings:status:submit",
      "cars:listings:status:offline",
      "cars:listings:status:sold",
      "cars:listings:status:restore",
      "cars:listings:assign:edit",
      "cars:leads:notes:create",
      "cars:leads:viewings:create",
      "cars:leads:assign:edit",
      "engagement:inquiries:convert:create",
      "engagement:reviews:reviews:approve",
      "finance:billing:billing:plan",
      "organization:team:invitations:create",
      "organization:integrations:webhooks:delete",
    ]));
  });

  it("adds the page's View to an action on a row without its own", () => {
    expect(withViews(["cars:listings:media:edit"]).sort()).toEqual(["cars:listings:listings:view", "cars:listings:media:edit"]);
  });

  it("knows its own keys", () => {
    expect(isPortalKey("organization:roles:roles:assign")).toBe(true);
    expect(isPortalKey("organization:roles:roles:fly")).toBe(false);
  });
});

describe("the ready-made roles", () => {
  const categories = ["real-estate", "cars"];

  it("gives Admin everything", () => {
    expect(defaultRoleKeys("admin", categories).sort()).toEqual(allPortalKeys(categories).sort());
  });

  it("keeps an Agent to their own records, with no archive, export or team management", () => {
    const keys = defaultRoleKeys("agent", categories);
    expect(keys).toContain("cars:listings:listings:edit");
    expect(keys.some((key) => key.endsWith(":all"))).toBe(false);
    expect(keys.some((key) => key.endsWith(":delete") || key.endsWith(":export"))).toBe(false);
    expect(keys).not.toContain("organization:team:team:invite");
  });

  it("lets a Manager give roles but not build them, and keeps finance closed", () => {
    const keys = defaultRoleKeys("manager", categories);
    expect(keys).toContain("organization:roles:roles:assign");
    expect(keys).not.toContain("organization:roles:roles:create");
    expect(keys.some((key) => key.startsWith("finance:"))).toBe(false);
  });

  it("gives Finance only finance (and the dashboard)", () => {
    const keys = defaultRoleKeys("finance", categories);
    expect(keys.every((key) => key.startsWith("finance:") || key === "main:dashboard:dashboard:view")).toBe(true);
  });

  it("lets a Viewer view, never change", () => {
    const keys = defaultRoleKeys("viewer", categories);
    expect(keys.every((key) => key.endsWith(":view") || key.endsWith(":all"))).toBe(true);
  });
});

describe("keys to member flags", () => {
  it("fills the old can_* flags from the keys", () => {
    const flags = flagsFromKeys(["cars:listings:listings:view", "cars:listings:listings:edit", "finance:billing:billing:view"]);
    expect(flags.can_manage_listings).toBe(1);
    expect(flags.can_manage_billing).toBe(1);
    expect(flags.can_manage_members).toBe(0);
  });

  it("drops a custom role's keys for a category the company does not have", () => {
    const keys = memberPortalKeys({ customKeys: ["cars:listings:listings:view", "yachts:listings:listings:view"], categories: ["cars"] });
    expect(keys).toEqual(["cars:listings:listings:view"]);
  });

  it("adds the View every action needs", () => {
    expect(withViews(["cars:leads:leads:edit"]).sort()).toEqual(["cars:leads:leads:edit", "cars:leads:leads:view"]);
  });
});
