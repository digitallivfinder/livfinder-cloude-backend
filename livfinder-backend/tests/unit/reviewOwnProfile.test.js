import { describe, expect, it, vi } from "vitest";

/** The own-company rule, without a database: membership, agent seat or account owner all block. */
const answers = new Map();
vi.mock("../../src/db/query.js", () => ({
  query: vi.fn(async () => []),
  queryOne: vi.fn(async (sql) => {
    if (/FROM organizations o JOIN v_public_organizations/.test(sql)) return { id: 9, account_id: 4, name: "Acme Homes" };
    if (/FROM reviews/.test(sql)) return null;
    return null;
  }),
  queryValue: vi.fn(async (sql) => {
    for (const [pattern, value] of answers) if (pattern.test(sql)) return value;
    return null;
  }),
  execute: vi.fn(async () => ({ insertId: 1, affectedRows: 1 })),
}));
vi.mock("../../src/modules/admin/admin.settings.js", () => ({ getSettingsDocument: vi.fn(async () => ({ document: { leadsReviews: { reviewApprovalMode: "manual" } } })) }));
vi.mock("../../src/modules/email/send.js", () => ({ emailAccount: vi.fn(async () => 1), emailStaff: vi.fn(async () => 1) }));

const { reviewEligibility, submitReview } = await import("../../src/modules/reviews/reviews.service.js");
const user = { id: 77, email: "member@example.test", firstName: "Sam", lastName: "Member" };

describe("own-company rule", () => {
  it("lets an outsider review", async () => {
    answers.clear();
    expect((await reviewEligibility({ user, type: "company", slug: "acme" })).canReview).toBe(true);
  });

  it("blocks a member of the company's account", async () => {
    answers.clear();
    answers.set(/FROM account_members/, 1);
    expect((await reviewEligibility({ user, type: "company", slug: "acme" })).canReview).toBe(false);
    await expect(submitReview({ user, type: "company", slug: "acme", rating: 5, body: "We are simply the best in town." })).rejects.toMatchObject({ status: 403 });
  });

  it("blocks one of the company's agents", async () => {
    answers.clear();
    answers.set(/FROM agents WHERE organization_id/, 1);
    expect((await reviewEligibility({ user, type: "company", slug: "acme" })).canReview).toBe(false);
  });
});
