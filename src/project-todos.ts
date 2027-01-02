import type { ProjectTodo } from "./project-todo-types.js";
import type { SqliteDatabase } from "./sqlite.js";

// The path is the identity. Closing a Session or changing a project registration
// must never cascade to the notes kept for that directory.
export class ProjectTodoStore {
  constructor(private readonly db: SqliteDatabase, private readonly now: () => number = Date.now) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS project_todos (
        id TEXT PRIMARY KEY NOT NULL,
        project_path TEXT NOT NULL,
        text TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_project_todos_path
        ON project_todos(project_path, completed_at, created_at DESC);
    `);
  }

  pendingCount(root: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM project_todos WHERE project_path = ? AND completed_at IS NULL")
      .get(root) as { count: number };
    return row.count;
  }

  list(root: string): ProjectTodo[] {
    return this.db.prepare(`SELECT id, text, version, created_at AS createdAt, updated_at AS updatedAt, completed_at AS completedAt
      FROM project_todos WHERE project_path = ?
      ORDER BY completed_at IS NOT NULL, completed_at DESC, created_at DESC, rowid DESC`).all(root) as unknown as ProjectTodo[];
  }

  // A retry after a lost response can acknowledge the same insert, never replace an edit.
  create(root: string, id: string, text: string): boolean {
    const now = this.now();
    const result = this.db.prepare(`INSERT INTO project_todos (id, project_path, text, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`).run(id, root, text, now, now);
    return result.changes === 1 || !!this.db.prepare("SELECT 1 FROM project_todos WHERE project_path = ? AND id = ? AND text = ?")
      .get(root, id, text);
  }

  update(root: string, id: string, version: number, change: { text: string } | { completed: boolean }): boolean {
    const now = this.now();
    const field = "text" in change ? "text" : "completed_at";
    const value = "text" in change ? change.text : change.completed ? now : null;
    return this.db.prepare(`UPDATE project_todos SET ${field} = ?, updated_at = ?, version = version + 1
      WHERE project_path = ? AND id = ? AND version = ?`).run(value, now, root, id, version).changes === 1;
  }

  remove(root: string, id: string, version: number): boolean {
    return this.db.prepare("DELETE FROM project_todos WHERE project_path = ? AND id = ? AND version = ?")
      .run(root, id, version).changes === 1;
  }
}
