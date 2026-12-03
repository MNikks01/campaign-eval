import type pg from "pg";
import { isUniqueViolation, type PageQuery } from "../../lib/params.js";
import { transaction } from "../../lib/tx.js";
import type { NewCase, NewVersion } from "./schemas.js";
import type { Vars } from "./template.js";

interface PromptRow {
  id: string;
  name: string;
  created_at: Date;
  latest_version: number | null;
  cases: number;
}
interface VersionRow {
  id: string;
  prompt_id: string;
  version: number;
  template: string;
  model: string;
  notes: string;
  created_at: Date;
}
interface CaseRow {
  id: string;
  name: string;
  vars: Vars;
  created_at: Date;
}

const PROMPT_COLUMNS = `p.id, p.name, p.created_at,
  (SELECT max(version) FROM prompt_versions v WHERE v.prompt_id = p.id) AS latest_version,
  (SELECT count(*)::int FROM cases c WHERE c.prompt_id = p.id) AS cases`;

const toPrompt = (r: PromptRow) => ({
  id: Number(r.id),
  name: r.name,
  latestVersion: r.latest_version,
  cases: r.cases,
  createdAt: r.created_at.toISOString(),
});
const toVersion = (r: VersionRow) => ({
  id: Number(r.id),
  promptId: Number(r.prompt_id),
  version: r.version,
  template: r.template,
  model: r.model,
  notes: r.notes,
  createdAt: r.created_at.toISOString(),
});
export type PromptVersion = ReturnType<typeof toVersion>;
const toCase = (r: CaseRow) => ({ id: Number(r.id), name: r.name, vars: r.vars, createdAt: r.created_at.toISOString() });
export type Case = ReturnType<typeof toCase>;

/** Prompts, their immutable versions and their golden cases, scoped to one API key. */
export class PromptRepository {
  constructor(
    private readonly pool: pg.Pool,
    private readonly maxCases: number,
  ) {}

  /** Null when the key already has a prompt with this name. */
  async create(owner: number, name: string) {
    try {
      const { rows } = await this.pool.query<{ id: string }>("INSERT INTO prompts (api_key_id, name) VALUES ($1, $2) RETURNING id", [
        owner,
        name,
      ]);
      return (await this.get(owner, Number(rows[0]!.id)))!;
    } catch (err) {
      if (isUniqueViolation(err)) return null;
      throw err;
    }
  }

  async list(owner: number, page: PageQuery) {
    const { rows } = await this.pool.query<PromptRow>(
      `SELECT ${PROMPT_COLUMNS} FROM prompts p WHERE p.api_key_id = $1 ORDER BY p.id DESC LIMIT $2 OFFSET $3`,
      [owner, page.limit, page.offset],
    );
    return rows.map(toPrompt);
  }

  async get(owner: number, id: number) {
    const { rows } = await this.pool.query<PromptRow>(`SELECT ${PROMPT_COLUMNS} FROM prompts p WHERE p.id = $1 AND p.api_key_id = $2`, [
      id,
      owner,
    ]);
    return rows[0] && toPrompt(rows[0]);
  }

  /** Numbers versions 1, 2, 3 per prompt; the prompt row lock keeps two concurrent registrations from taking the same number. */
  async addVersion(promptId: number, v: NewVersion) {
    return transaction(this.pool, async (client) => {
      await client.query("SELECT 1 FROM prompts WHERE id = $1 FOR UPDATE", [promptId]);
      const { rows } = await client.query<VersionRow>(
        `INSERT INTO prompt_versions (prompt_id, version, template, model, notes)
         SELECT $1, coalesce(max(version), 0) + 1, $2, $3, $4 FROM prompt_versions WHERE prompt_id = $1
         RETURNING *`,
        [promptId, v.template, v.model, v.notes],
      );
      return toVersion(rows[0]!);
    });
  }

  async versions(promptId: number, page: PageQuery) {
    const { rows } = await this.pool.query<VersionRow>(
      "SELECT * FROM prompt_versions WHERE prompt_id = $1 ORDER BY version DESC LIMIT $2 OFFSET $3",
      [promptId, page.limit, page.offset],
    );
    return rows.map(toVersion);
  }

  async getVersion(owner: number, versionId: number): Promise<PromptVersion | undefined> {
    const { rows } = await this.pool.query<VersionRow>(
      "SELECT v.* FROM prompt_versions v JOIN prompts p ON p.id = v.prompt_id WHERE v.id = $1 AND p.api_key_id = $2",
      [versionId, owner],
    );
    return rows[0] && toVersion(rows[0]);
  }

  /** Adds cases up to the per-prompt cap; names already in the set (or repeated in the batch) are skipped and use no room. */
  async addCases(promptId: number, cases: NewCase[]) {
    return transaction(this.pool, async (client) => {
      await client.query("SELECT 1 FROM prompts WHERE id = $1 FOR UPDATE", [promptId]);
      const { rows } = await client.query<{ name: string }>("SELECT name FROM cases WHERE prompt_id = $1", [promptId]);
      const taken = new Set(rows.map((r) => r.name));
      const fresh: NewCase[] = [];
      for (const c of cases) {
        if (taken.has(c.name)) continue;
        taken.add(c.name);
        fresh.push(c);
      }
      const room = Math.max(0, this.maxCases - rows.length);
      await client.query(
        `INSERT INTO cases (prompt_id, name, vars) SELECT $1, c.name, c.vars FROM jsonb_to_recordset($2::jsonb) AS c(name text, vars jsonb)`,
        [promptId, JSON.stringify(fresh.slice(0, room))],
      );
      return { added: Math.min(fresh.length, room), full: fresh.length > room };
    });
  }

  async listCases(promptId: number, page: PageQuery) {
    const { rows } = await this.pool.query<CaseRow>("SELECT * FROM cases WHERE prompt_id = $1 ORDER BY id LIMIT $2 OFFSET $3", [
      promptId,
      page.limit,
      page.offset,
    ]);
    return rows.map(toCase);
  }

  /** Every case of a prompt, for starting a run; bounded by the per-prompt cap. */
  async allCases(promptId: number) {
    const { rows } = await this.pool.query<CaseRow>("SELECT * FROM cases WHERE prompt_id = $1 ORDER BY id", [promptId]);
    return rows.map(toCase);
  }
}
