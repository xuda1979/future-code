import { canonical, invariant } from "../kernel.ts";
import { parser } from "./sourceGraph.ts";

export interface TypeScriptSlot {
  name: string;
  startByte: number;
  endByte: number;
  nodeType: string;
  replacement: string;
}

/** Check exact outside bytes, AST node kinds, field order and mapped parentage. */
export async function assertTypeScriptSlots(path: string, before: Buffer, after: Buffer, slots: TypeScriptSlot[]): Promise<void> {
  invariant(/\.(ts|tsx|mts|cts)$/.test(path) && slots.length > 0 && slots.length <= 16,
    "unsupported TypeScript slot declaration");
  const ts = await parser();
  const ordered = [...slots].sort((a, b) => a.startByte - b.startByte);
  const normalized: { start: number; end: number; slot: TypeScriptSlot }[] = [];
  const segments: Buffer[] = [];
  let cursor = 0, shift = 0;
  for (const slot of ordered) {
    invariant(Number.isSafeInteger(slot.startByte) && Number.isSafeInteger(slot.endByte) &&
      slot.startByte >= cursor && slot.endByte > slot.startByte && slot.endByte <= before.length &&
      typeof slot.replacement === "string" && Buffer.from(slot.replacement).toString("utf8") === slot.replacement,
    "overlapping or invalid TypeScript slot bytes");
    const replacement = Buffer.from(slot.replacement);
    invariant(replacement.length > 0 && replacement.length <= 32768, "invalid slot replacement extent");
    segments.push(before.subarray(cursor, slot.startByte), replacement);
    const start = slot.startByte + shift;
    const end = start + replacement.length;
    normalized.push({ start, end, slot });
    shift = end - slot.endByte;
    cursor = slot.endByte;
  }
  segments.push(before.subarray(cursor));
  invariant(Buffer.concat(segments).equals(after), "TypeScript variant changed bytes outside its declared slots");

  const beforeSpans = normalized.map(({ slot }) => ({ start: slot.startByte, end: slot.endByte, slot }));
  const mapping = (position: number): number => {
    let shift = 0;
    for (const span of normalized) {
      if (position <= span.start) return position - shift;
      invariant(position >= span.end, "outside TypeScript node overlaps the interior of a slot");
      shift = span.end - span.slot.endByte;
    }
    return position - shift;
  };
  const shape = (bytes: Buffer, spans: typeof normalized, map: (value: number) => number): unknown => {
    const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    invariant(!(tree as typeof tree & { parseDiagnostics?: unknown[] }).parseDiagnostics?.length, "TypeScript variant cannot be parsed");
    const offsets = new Map<number, number>([[0, 0]]);
    let at = 0, byte = 0;
    for (const rune of source) {
      at += rune.length;
      byte += Buffer.byteLength(rune);
      offsets.set(at, byte);
    }
    const visited = new Set<string>();
    const nodePosition = (at: number) => {
      const byte = offsets.get(at);
      invariant(byte !== undefined, "ambiguous TypeScript source byte position");
      return byte;
    };
    const walk = (node: import("typescript").Node): unknown => {
      const begin = nodePosition(node.getStart(tree));
      const end = nodePosition(node.getEnd());
      const kind = ts.isNumericLiteral(node) ? "NumericLiteral" : ts.SyntaxKind[node.kind];
      const slot = spans.find(span => span.start === begin && span.end === end && span.slot.nodeType === kind);
      if (slot) {
        invariant(!visited.has(slot.slot.name), "ambiguous TypeScript slot subtree");
        visited.add(slot.slot.name);
        return ["slot", slot.slot.name, kind, map(begin), map(end)];
      }
      const children: unknown[] = [];
      ts.forEachChild(node, child => { children.push(walk(child)); }, list => {
        children.push(["list", list.map(child => walk(child))]);
      });
      return [kind, map(begin), map(end), children];
    };
    const result = walk(tree);
    invariant(visited.size === spans.length, "each TypeScript slot must anchor one typed subtree");
    return result;
  };
  invariant(canonical(shape(before, beforeSpans, value => value)) === canonical(shape(after, normalized, mapping)),
    "TypeScript variant changed outside AST spans or parentage");
}
