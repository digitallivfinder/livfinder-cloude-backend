import { z } from "zod";
import { execute, query, queryOne } from "../../db/query.js";
import { withTransaction } from "../../db/transaction.js";
import { AppError } from "../../utils/errors.js";

/**
 * Manage → Locations → Country groups (0092): which countries count as "nearby" for the
 * homepage hero. A country's nearby countries are the other members of every group it is in.
 */
export const countryGroupSchema = z.object({
  name: z.string().trim().min(1).max(120),
  countryIds: z.array(z.coerce.number().int().positive()).max(60),
});

export async function listCountryGroups() {
  const [groups, members, countries] = await Promise.all([
    query("SELECT id, name, sort_order FROM country_groups ORDER BY sort_order, name"),
    query(
      `SELECT m.group_id, l.id, l.name FROM country_group_members m
         JOIN locations l ON l.id = m.country_location_id ORDER BY l.name`
    ),
    // Every country, for the picker: the option list comes from here, not from the groups.
    query("SELECT id, name FROM locations WHERE level = 'country' AND deleted_at IS NULL ORDER BY name"),
  ]);
  return {
    items: groups.map((group) => ({
      id: Number(group.id),
      name: group.name,
      countries: members.filter((row) => Number(row.group_id) === Number(group.id)).map((row) => ({ id: Number(row.id), name: row.name })),
    })),
    countryOptions: countries.map((row) => ({ value: Number(row.id), label: row.name })),
  };
}

export async function saveCountryGroup(id, { name, countryIds }) {
  const ids = [...new Set(countryIds)];
  if (ids.length) {
    const found = await query(
      `SELECT id FROM locations WHERE level = 'country' AND deleted_at IS NULL AND id IN (${ids.map(() => "?").join(", ")})`,
      ids
    );
    if (found.length !== ids.length) throw AppError.badRequest("Choose countries from the list.");
  }
  const clash = await queryOne("SELECT id FROM country_groups WHERE name = ? AND id <> ?", [name, id ?? 0]);
  if (clash) throw AppError.conflict("A group with that name already exists.");

  return withTransaction(async (connection) => {
    let groupId = id;
    if (groupId) {
      if (!(await queryOne("SELECT id FROM country_groups WHERE id = ?", [groupId], connection))) throw AppError.notFound("That group was not found.");
      await execute("UPDATE country_groups SET name = ? WHERE id = ?", [name, groupId], connection);
      await execute("DELETE FROM country_group_members WHERE group_id = ?", [groupId], connection);
    } else {
      const result = await execute(
        "INSERT INTO country_groups (name, sort_order) SELECT ?, COALESCE(MAX(sort_order), 0) + 10 FROM country_groups",
        [name],
        connection
      );
      groupId = Number(result.insertId);
    }
    for (const countryId of ids) {
      await execute("INSERT INTO country_group_members (group_id, country_location_id) VALUES (?, ?)", [groupId, countryId], connection);
    }
    return { id: groupId };
  });
}

export async function deleteCountryGroup(id) {
  const result = await execute("DELETE FROM country_groups WHERE id = ?", [id]);
  if (!result.affectedRows) throw AppError.notFound("That group was not found.");
  return { id };
}
