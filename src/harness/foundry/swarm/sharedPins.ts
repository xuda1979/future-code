/** File patterns in the structural floor also cover additions on the fork. */
const rootPins = new Set(["package.json", "bun.lock", "bunfig.toml", ".rgignore", ".gitignore",
  "build.sh", "future-code.sh"]);

export function structuralPin(path: string): boolean {
  if (path.split("/").at(-1) === "conftest.py") return true;
  return !path.includes("/") && (rootPins.has(path) || /^tsconfig[^/]*\.json$/.test(path));
}
