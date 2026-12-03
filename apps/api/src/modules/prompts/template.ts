export type Vars = Record<string, string | number | boolean>;

const PLACEHOLDER = /\{\{\s*([A-Za-z_]\w*)\s*\}\}/g;

/** Variable names a template uses, e.g. `{{audience}}`, in first-use order. */
export function placeholders(template: string): string[] {
  return [...new Set([...template.matchAll(PLACEHOLDER)].map((m) => m[1]!))];
}

/** Fills a template from a case's vars. Callers check placeholders() first, so a missing var is a bug, not user error. */
export function render(template: string, vars: Vars): string {
  return template.replace(PLACEHOLDER, (_m, name: string) => {
    const v = vars[name];
    if (v === undefined) throw new Error(`missing variable ${name}`);
    return String(v);
  });
}
