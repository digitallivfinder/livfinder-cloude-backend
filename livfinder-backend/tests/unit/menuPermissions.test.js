import { describe, expect, it } from "vitest";
import {
  ALL_CATEGORIES,
  allMenuPermissionKeys,
  isMenuPermissionKey,
  menuKeysFromCodes,
  menuPermissionCatalog,
  unlockedByMenuKeys,
} from "../../src/modules/admin/menuPermissions.js";
import { hasMenuPermission, hasPermissionInCategory } from "../../src/modules/auth/rbac.js";

const tabs = menuPermissionCatalog();
const tab = (id) => tabs.find((item) => item.id === id);

describe("admin permissions by sidebar menu", () => {
  it("has one tab per sidebar menu, in sidebar order", () => {
    expect(tabs.map((item) => item.label)).toEqual([
      "Dashboard", "Real Estate", "Real Estate Developments", "Cars", "Yachts", "Jets", "Helicopters", "Watches",
      "Manage", "Billing", "Marketing", "Access Management", "Settings", "Planning", "Control Center",
    ]);
  });

  it("gives every category the sidebar's pages, with approvals inside Listings", () => {
    expect(tab("cars").pages.map((page) => page.label)).toEqual(["Dashboard", "Listings", "Contacts", "Leads"]);
    expect(tab("cars").pages[1].rows.map((row) => row.label)).toEqual(["Listings", "Listing approvals"]);
    expect(tab("real-estate-developments").pages[1].rows.map((row) => row.label)).toEqual(["Developments", "Development approvals"]);
  });

  it("names every action once", () => {
    const keys = allMenuPermissionKeys();
    expect(new Set(keys).size).toBe(keys.length);
    expect(isMenuPermissionKey("cars:listings:listings:edit")).toBe(true);
    expect(isMenuPermissionKey("cars:listings:listings:fly")).toBe(false);
  });
});

describe("what menu keys unlock", () => {
  it("holds a category tab's codes in that category only", () => {
    const { codes, categoriesByCode } = unlockedByMenuKeys(["cars:listings:listings:edit", "yachts:listings:listings:view"]);
    expect([...codes].sort()).toEqual(["listings.edit", "listings.view"]);
    expect([...categoriesByCode.get("listings.edit")]).toEqual(["cars"]);
    expect([...categoriesByCode.get("listings.view")]).toEqual(["yachts"]);
  });

  it("holds every other tab's codes in every category", () => {
    const { categoriesByCode } = unlockedByMenuKeys(["billing:plans:plans:view", "cars:listings:listings:view"]);
    expect(categoriesByCode.get("finance.view")).toBe(ALL_CATEGORIES);
  });

  it("reads a role saved before as the keys its codes and categories amount to", () => {
    const keys = menuKeysFromCodes(["listings.view", "leads.view", "finance.view"], new Set(["cars"]));
    expect(keys).toContain("cars:listings:listings:view");
    expect(keys).toContain("cars:leads:leads:view");
    expect(keys).not.toContain("yachts:listings:listings:view");
    // Not a category tab, so the category limit does not narrow it.
    expect(keys).toContain("billing:plans:plans:view");
    expect(menuKeysFromCodes(["listings.view"], null)).toContain("watches:listings:listings:view");
  });
});

describe("checking a user's access", () => {
  const access = {
    isSuperAdmin: false,
    menuKeys: new Set(["cars:listings:listings:edit"]),
    categoriesByCode: new Map([["listings.edit", new Set(["cars"])], ["finance.view", ALL_CATEGORIES]]),
  };

  it("checks a code in a category", () => {
    expect(hasPermissionInCategory(access, "listings.edit", "cars")).toBe(true);
    expect(hasPermissionInCategory(access, "listings.edit", "yachts")).toBe(false);
    expect(hasPermissionInCategory(access, "finance.view", "yachts")).toBe(true);
    expect(hasPermissionInCategory(access, "listings.delete", "cars")).toBe(false);
  });

  it("checks a menu key, and lets the super admin through everywhere", () => {
    expect(hasMenuPermission(access, "cars:listings:listings:edit")).toBe(true);
    expect(hasMenuPermission(access, "yachts:listings:listings:edit")).toBe(false);
    expect(hasMenuPermission({ isSuperAdmin: true, menuKeys: new Set() }, "yachts:listings:listings:edit")).toBe(true);
  });
});
