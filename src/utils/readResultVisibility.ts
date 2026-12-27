/**
 * A file cache hit doesn't prove the model can see the original Read.
 * Check the post-compaction history only for covered ranges. Walk backwards
 * so recent hits are cheap and keep no references to old conversations.
 */
export function hasVisibleReadResult(
  messages: readonly unknown[],
  sourceToolUseId: string | undefined,
  clearedMarker: string,
  unchangedMarker: string,
): boolean {
  if (!sourceToolUseId) return false
  for (let i = messages.length - 1; i >= 0; i--) {
    const entry = messages[i] as { type?: string; message?: { content?: unknown } }
    if (entry?.type !== 'user') continue
    const blocks = entry.message?.content
    if (!Array.isArray(blocks)) continue
    for (const block of blocks) {
      if (block?.type !== 'tool_result' || block.tool_use_id !== sourceToolUseId) continue
      if (block.is_error) return false
      const content = block.content
      // Notebook Reads produce an array of text and image blocks. Both
      // microcompaction paths replace the entire result with a string.
      if (Array.isArray(content)) return content.length > 0
      return typeof content === 'string' && content.length > 0 &&
        content !== clearedMarker && !content.startsWith(unchangedMarker)
    }
  }
  return false
}
