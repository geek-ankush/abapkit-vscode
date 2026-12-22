import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface MemorySnapshot {
  preferredPackage: string;
  preferredTransport: string;
  notes: string[];
}

export class MemoryStore {
  constructor(private readonly filePath = path.join(os.homedir(), ".abapkit", "memory.json")) {}

  load(): MemorySnapshot {
    try {
      if (!fs.existsSync(this.filePath)) return { preferredPackage: "", preferredTransport: "", notes: [] };
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<MemorySnapshot>;
      return {
        preferredPackage: String(raw.preferredPackage ?? ""),
        preferredTransport: String(raw.preferredTransport ?? ""),
        notes: Array.isArray(raw.notes) ? raw.notes.map(String) : [],
      };
    } catch {
      return { preferredPackage: "", preferredTransport: "", notes: [] };
    }
  }

  save(snap: MemorySnapshot): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(snap, null, 2), "utf8");
  }

  setPackage(pkg: string): MemorySnapshot {
    const cur = this.load();
    const next = { ...cur, preferredPackage: pkg.trim().toUpperCase() };
    this.save(next);
    return next;
  }

  setTransport(tr: string): MemorySnapshot {
    const cur = this.load();
    const next = { ...cur, preferredTransport: tr.trim().toUpperCase() };
    this.save(next);
    return next;
  }

  addNote(note: string): MemorySnapshot {
    const cur = this.load();
    const clean = note.trim();
    const notes = clean && !cur.notes.includes(clean) ? [...cur.notes, clean] : cur.notes;
    const next = { ...cur, notes };
    this.save(next);
    return next;
  }

  clear(): void {
    if (fs.existsSync(this.filePath)) fs.unlinkSync(this.filePath);
  }
}

export function loadProjectRules(workspaceRoot?: string): string {
  const parts: string[] = [];
  const candidates = [
    ["Global Rules", path.join(os.homedir(), ".abapkit", "ABAPKIT.md")],
    ...(workspaceRoot
      ? [
          ["Project Rules (ABAPKIT.md)", path.join(workspaceRoot, "ABAPKIT.md")],
          ["Project Rules (.abapkit/rules.md)", path.join(workspaceRoot, ".abapkit", "rules.md")],
          ["Claude Code Rules (CLAUDE.md)", path.join(workspaceRoot, "CLAUDE.md")],
        ]
      : []),
  ];
  for (const [label, file] of candidates) {
    try {
      if (fs.existsSync(file)) {
        const text = fs.readFileSync(file, "utf8").trim();
        if (text) parts.push(`### ${label}\n${text}`);
      }
    } catch {
      // Ignore unreadable rule file
    }
  }
  return parts.join("\n\n").slice(0, 8000);
}
