import type pg from "pg";
import type { PageQuery } from "../../lib/params.js";
import { Criterion, type NewRubric } from "./schemas.js";

interface RubricRow {
  id: string;
  name: string;
  criteria: unknown;
  pass_threshold: number;
  created_at: Date;
}

// Stored criteria were validated on the way in; parsing again keeps the row type honest without a cast.
const toRubric = (r: RubricRow) => ({
  id: Number(r.id),
  name: r.name,
  passThreshold: r.pass_threshold,
  criteria: Criterion.array().parse(r.criteria),
  createdAt: r.created_at.toISOString(),
});
export type Rubric = ReturnType<typeof toRubric>;

export class RubricRepository {
  constructor(private readonly pool: pg.Pool) {}

  async create(owner: number, r: NewRubric): Promise<Rubric> {
    const { rows } = await this.pool.query<RubricRow>(
      "INSERT INTO rubrics (api_key_id, name, criteria, pass_threshold) VALUES ($1, $2, $3, $4) RETURNING *",
      [owner, r.name, JSON.stringify(r.criteria), r.passThreshold],
    );
    return toRubric(rows[0]!);
  }

  async list(owner: number, page: PageQuery) {
    const { rows } = await this.pool.query<RubricRow>("SELECT * FROM rubrics WHERE api_key_id = $1 ORDER BY id DESC LIMIT $2 OFFSET $3", [
      owner,
      page.limit,
      page.offset,
    ]);
    return rows.map(toRubric);
  }

  async get(owner: number, id: number): Promise<Rubric | undefined> {
    const { rows } = await this.pool.query<RubricRow>("SELECT * FROM rubrics WHERE id = $1 AND api_key_id = $2", [id, owner]);
    return rows[0] && toRubric(rows[0]);
  }
}
