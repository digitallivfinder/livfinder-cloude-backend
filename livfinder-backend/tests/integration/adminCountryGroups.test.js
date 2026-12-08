import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminEmail, client, ensureTestPassword, execute, queryOne } from "../helpers/testApp.js";
import { closePool } from "../../src/db/pool.js";
import { resolveVisitorLocation } from "../../src/modules/public/visitorLocation.js";

/**
 * Manage → Locations → Country groups (0092): the admin edits which countries are "nearby" for
 * the homepage hero. Creates one group and deletes it again.
 */
const PASSWORD = "LivFinder!2026";
const admin = client();
const NAME = `Test group ${Date.now()}`;

const countryId = async (iso2) => Number((await queryOne("SELECT location_id AS id FROM location_country_profiles WHERE iso2 = ?", [iso2])).id);

beforeAll(async () => {
  await ensureTestPassword(PASSWORD);
  await admin.login(await adminEmail("super_admin"), PASSWORD);
});

afterAll(async () => {
  await execute("DELETE FROM country_groups WHERE name LIKE 'Test group %'");
  await closePool();
});

describe("admin country groups", () => {
  it("refuses a visitor who is not signed in", async () => {
    expect((await client().get("/v1/admin/country-groups")).status).toBe(401);
  });

  it("lists the seeded groups with every country as an option", async () => {
    const response = await admin.get("/v1/admin/country-groups");
    expect(response.status).toBe(200);
    const gcc = response.body.data.items.find((group) => group.name === "GCC");
    expect(gcc.countries.map((country) => country.id)).toContain(await countryId("AE"));
    expect(response.body.data.countryOptions.length).toBeGreaterThan(200);
  });

  it("creates, edits and deletes a group, and the hero's nearby countries follow", async () => {
    const [gb, iceland, malta] = await Promise.all([countryId("GB"), countryId("IS"), countryId("MT")]);

    const created = await admin.send("post", "/v1/admin/country-groups", { name: NAME, countryIds: [gb, iceland] });
    expect(created.status).toBe(201);
    const id = created.body.data.id;
    expect((await resolveVisitorLocation({ country: "IS" })).nearbyIds).toContain(gb);

    const edited = await admin.send("patch", `/v1/admin/country-groups/${id}`, { name: NAME, countryIds: [gb, malta] });
    expect(edited.status).toBe(200);
    expect((await resolveVisitorLocation({ country: "MT" })).nearbyIds).toContain(gb);
    expect((await resolveVisitorLocation({ country: "IS" })).nearbyIds).not.toContain(gb);

    expect((await admin.send("post", "/v1/admin/country-groups", { name: NAME, countryIds: [] })).status).toBe(409);
    expect((await admin.send("post", "/v1/admin/country-groups", { name: `${NAME} b`, countryIds: [999999999] })).status).toBe(400);

    expect((await admin.send("delete", `/v1/admin/country-groups/${id}`)).status).toBe(200);
    expect((await resolveVisitorLocation({ country: "MT" })).nearbyIds).not.toContain(gb);
    expect((await admin.send("delete", `/v1/admin/country-groups/${id}`)).status).toBe(404);
  });
});
