import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminEmail, cleanupUsers, client, createDisposablePortalOwner, createDisposableStaffUser, ensureTestPassword, execute, query, queryOne } from "../helpers/testApp.js";
import { closePool } from "../../src/db/pool.js";

/**
 * Company reviews end to end: a member writes one on the public profile, it waits for an
 * administrator (Review Publishing Mode = manual), publishing puts it on the profile and into the
 * company's rating, and archiving takes it out again. A seller cannot review their own company.
 */
const PASSWORD = "LivFinder!2026";
const admin = client();
const member = client();
let memberUser = null;
let company = null;

async function profile() {
  return (await client().get(`/v1/public/companies/${company.slug}/profile`)).body.data;
}

beforeAll(async () => {
  await ensureTestPassword(PASSWORD);
  await admin.login(await adminEmail("super_admin"), PASSWORD);
  memberUser = await createDisposableStaffUser({ prefix: "review-member" });
  await member.login(memberUser.email, PASSWORD);
  // A public company whose owner can sign in.
  company = await queryOne(
    `SELECT o.id, o.slug, o.account_id FROM organizations o JOIN v_public_organizations v ON v.id = o.id
      WHERE EXISTS (SELECT 1 FROM account_members am JOIN users u ON u.id = am.user_id
                     WHERE am.account_id = o.account_id AND am.role = 'owner' AND am.status = 'active' AND u.status = 'active')
      ORDER BY o.id LIMIT 1`
  );
});

afterAll(async () => {
  if (memberUser) {
    const rows = await query("SELECT id FROM reviews WHERE author_user_id = ?", [memberUser.id]);
    for (const row of rows) await execute("DELETE FROM review_responses WHERE review_id = ?", [row.id]);
    await execute("DELETE FROM reviews WHERE author_user_id = ?", [memberUser.id]);
    await execute("DELETE FROM user_sessions WHERE user_id = ?", [memberUser.id]).catch(() => {});
    await execute("DELETE FROM users WHERE id = ?", [memberUser.id]).catch(() => {});
  }
  if (company) {
    const { refreshReviewCounters } = await import("../../src/modules/reviews/reviews.service.js");
    await refreshReviewCounters({ organizationId: company.id });
  }
  await closePool();
});

describe("company reviews", () => {
  it("refuses visitors who are not signed in, and short reviews", async () => {
    expect((await client().send("post", "/v1/reviews", { type: "company", slug: company.slug, rating: 5, body: "Great service from start to finish." })).status).toBe(401);
    const short = await member.send("post", "/v1/reviews", { type: "company", slug: company.slug, rating: 5, body: "Good" });
    expect(short.status).toBe(422);
  });

  it("holds a member's review for the company to approve; Livfinder admin cannot approve it", async () => {
    const eligibility = await member.get("/v1/reviews/eligibility", { type: "company", slug: company.slug });
    expect(eligibility.body.data).toMatchObject({ canReview: true, review: null });

    const before = await profile();
    const sent = await member.send("post", "/v1/reviews", {
      type: "company", slug: company.slug, rating: 4, title: "Smooth purchase", body: "Clear answers, viewings on time and the paperwork was handled well.",
    });
    expect(sent.status).toBe(201);
    expect(sent.body.data.status).toBe("pending");
    expect((await profile()).reviews.total).toBe(before.reviews.total);
    const row = await queryOne("SELECT public_id, organization_id FROM reviews WHERE author_user_id = ?", [memberUser.id]);
    expect(Number(row.organization_id)).toBe(Number(company.id));

    // Admin sees it (one review read directly) but approving is the company's decision.
    const opened = await admin.get(`/v1/admin/reviews/${row.public_id}`);
    expect(opened.body.data.status).toBe("pending");
    expect((await admin.send("patch", `/v1/admin/reviews/${row.public_id}/moderation`, { decision: "publish" })).status).toBe(422);
  });

  it("lets the member edit their one review, which goes back to the company for approval", async () => {
    const again = await member.send("post", "/v1/reviews", { type: "company", slug: company.slug, rating: 5, body: "Updated: they also helped with the mortgage contacts." });
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ status: "pending", updated: true });
    expect(await query("SELECT status FROM reviews WHERE author_user_id = ?", [memberUser.id])).toHaveLength(1);
  });

  it("lets Livfinder admin hide, show again and delete a published review", async () => {
    const row = await queryOne("SELECT id, public_id FROM reviews WHERE author_user_id = ?", [memberUser.id]);
    // As the company approves it in its portal (that route is tested below).
    await execute("UPDATE reviews SET status = 'published', published_at = NOW(3) WHERE id = ?", [row.id]);
    const { refreshCountersForReview } = await import("../../src/modules/reviews/reviews.service.js");
    await refreshCountersForReview(row.id);
    const published = (await profile()).reviews.total;

    expect((await admin.send("patch", `/v1/admin/reviews/${row.public_id}/moderation`, { decision: "hide" })).status).toBe(200);
    expect((await admin.get(`/v1/admin/reviews/${row.public_id}`)).body.data.status).toBe("archived");
    expect((await profile()).reviews.total).toBe(published - 1);
    expect(Number((await queryOne("SELECT review_count FROM organizations WHERE id = ?", [company.id])).review_count)).toBe(published - 1);
    // A hidden review cannot be rewritten back into the queue.
    expect((await member.send("post", "/v1/reviews", { type: "company", slug: company.slug, rating: 5, body: "Trying to put it back again here." })).status).toBe(409);

    expect((await admin.send("patch", `/v1/admin/reviews/${row.public_id}/moderation`, { decision: "unhide" })).status).toBe(200);
    expect((await profile()).reviews.total).toBe(published);

    expect((await admin.send("delete", `/v1/admin/reviews/${row.public_id}`)).status).toBe(200);
    expect((await profile()).reviews.total).toBe(published - 1);
    expect((await admin.get(`/v1/admin/reviews/${row.public_id}`)).status).toBe(404);
  });

  it("shows a published review in the seller's portal, and their reply on the public page", async () => {
    const seller = await createDisposablePortalOwner({ prefix: "review-reply" });
    try {
      const org = await queryOne(
        "SELECT o.id, o.slug FROM organizations o JOIN accounts a ON a.id = o.account_id WHERE a.owner_user_id = ? LIMIT 1",
        [seller.id]
      );
      // An individual seller has no company: their reviews are of their own agent profile.
      const agent = org ? null : await queryOne("SELECT id FROM agents WHERE user_id = ? AND deleted_at IS NULL LIMIT 1", [seller.id]);
      expect(org || agent).toBeTruthy();
      const subject = org ? { type: "organization", id: org.id, organizationId: org.id } : { type: "agent", id: agent.id, organizationId: null };
      // A member's review, as POST /v1/reviews writes it (the new profile may not have a public
      // page yet, which the public route requires).
      const { ulid } = await import("../../src/utils/ids.js");
      const publicId = ulid();
      await execute(
        `INSERT INTO reviews (public_id, subject_type, subject_id, organization_id, author_user_id, author_name, rating, title, body, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'Disposable Staff', 5, 'Portal reply check', 'They answered every question within the hour.', 'pending', NOW(3))`,
        [publicId, subject.type, subject.id, subject.organizationId, memberUser.id]
      );
      const session = client();
      expect((await session.login(seller.email, PASSWORD)).status).toBe(200);

      // The owner sees it under "Awaiting approval", not among the published ones.
      const published = await session.get("/v1/portal/reviews");
      expect(published.body.canApprove).toBe(true);
      expect(published.body.counts.pending).toBe(1);
      expect(published.body.data.map((item) => item.id)).not.toContain(publicId);
      expect((await session.get("/v1/portal/reviews", { status: "pending" })).body.data.map((item) => item.id)).toContain(publicId);
      // No public reply to a review that is not published yet.
      expect((await session.send("post", `/v1/portal/reviews/${publicId}/response`, { body: "Too early." })).status).toBe(404);

      // An agent on the same account reads reviews but cannot approve them.
      const account = await queryOne("SELECT id FROM accounts WHERE owner_user_id = ?", [seller.id]);
      const agentUser = await createDisposableStaffUser({ prefix: "review-agent" });
      try {
        await execute(
          "INSERT INTO account_members (account_id, user_id, role, status, created_at) VALUES (?, ?, 'agent', 'active', NOW(3))",
          [account.id, agentUser.id]
        );
        const agentSession = client();
        expect((await agentSession.login(agentUser.email, PASSWORD)).status).toBe(200);
        const agentView = await agentSession.get("/v1/portal/reviews");
        expect(agentView.body.canApprove).toBe(false);
        expect((await agentSession.send("post", `/v1/portal/reviews/${publicId}/decision`, { decision: "approve" })).status).toBe(403);
      } finally {
        await execute("DELETE FROM account_members WHERE user_id = ?", [agentUser.id]);
        await cleanupUsers([agentUser.email]);
      }

      expect((await session.send("post", `/v1/portal/reviews/${publicId}/decision`, { decision: "approve" })).status).toBe(200);
      expect((await session.send("post", `/v1/portal/reviews/${publicId}/decision`, { decision: "reject" })).status).toBe(409);
      const listed = await session.get("/v1/portal/reviews", { status: "needs-response" });
      expect(listed.body.data.map((item) => item.id)).toContain(publicId);

      const reply = await session.send("post", `/v1/portal/reviews/${publicId}/response`, { body: "Thank you — glad we could help." });
      expect(reply.status).toBeLessThan(300);
      expect((await session.get("/v1/portal/reviews", { status: "responded" })).body.data.map((item) => item.id)).toContain(publicId);

      const { listPublicReviews } = await import("../../src/modules/organizations/organizations.repository.js");
      const shown = await listPublicReviews(org ? { organizationId: org.id } : { agentId: agent.id });
      const item = shown.items.find((row) => row.id === publicId);
      expect(item.response.body).toBe("Thank you — glad we could help.");
      expect(shown.breakdown.find((row) => row.stars === 5).count).toBeGreaterThan(0);
      const counters = org
        ? await queryOne("SELECT review_count FROM organizations WHERE id = ?", [org.id])
        : await queryOne("SELECT review_count FROM agents WHERE id = ?", [agent.id]);
      expect(Number(counters.review_count)).toBe(shown.total);
    } finally {
      const rows = await query("SELECT id FROM reviews WHERE title = 'Portal reply check'");
      for (const row of rows) await execute("DELETE FROM review_responses WHERE review_id = ?", [row.id]);
      await execute("DELETE FROM reviews WHERE title = 'Portal reply check'");
      await cleanupUsers([seller.email]);
    }
  });

  it("does not let a seller review their own company", async () => {
    // A fresh seller with their own company, signed in with a known password.
    const seller = await createDisposablePortalOwner({ prefix: "review-own" });
    try {
      const own = await queryOne(
        `SELECT o.slug FROM organizations o JOIN accounts a ON a.id = o.account_id WHERE a.owner_user_id = ? LIMIT 1`,
        [seller.id]
      );
      const session = client();
      expect((await session.login(seller.email, PASSWORD)).status).toBe(200);
      const target = own?.slug ? { type: "company", slug: own.slug } : null;
      // An individual seller has no company page; they cannot review their own agent profile either.
      const agent = target ? null : await queryOne("SELECT slug FROM agents WHERE user_id = ? LIMIT 1", [seller.id]);
      const subject = target || (agent?.slug ? { type: "agent", slug: agent.slug } : null);
      if (!subject) return;
      // The profile may not be public yet (no listings); the API then answers 404 — never a review.
      const attempt = await session.send("post", "/v1/reviews", { ...subject, rating: 5, body: "We are the best company you could choose." });
      expect([403, 404]).toContain(attempt.status);
      expect(await queryOne("SELECT id FROM reviews WHERE author_user_id = ?", [seller.id])).toBeNull();
    } finally {
      await cleanupUsers([seller.email]);
    }
  });
});
