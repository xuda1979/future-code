/**
 * Cross-platform terminal clearing.
 *
 * Two callers with different needs:
 *  - getClearTerminalSequence(): erase the screen *and* native scrollback.
 *    Use only when the user explicitly asks to nuke history.
 *  - getClearScreenSequence(): erase just the visible screen, leaving the
 *    terminal's own scrollback intact. This is what the renderer's
 *    damage-recovery full-reset needs (see fullResetSequence_CAUSES_FLICKER).
 */

import {
  CURSOR_HOME,
  csi,
  ERASE_SCREEN,
  ERASE_SCROLLBACK,
} from './termio/csi.js'

// HVP (Horizontal Vertical Position) - legacy Windows cursor home
const CURSOR_HOME_WINDOWS = csi(0, 'f')

function isWindowsTerminal(): boolean {
  return process.platform === 'win32' && !!process.env.WT_SESSION
}

function isMintty(): boolean {
  // mintty 3.1.5+ sets TERM_PROGRAM to 'mintty'
  if (process.env.TERM_PROGRAM === 'mintty') {
    return true
  }
  // GitBash/MSYS2/MINGW use mintty and set MSYSTEM
  if (process.platform === 'win32' && process.env.MSYSTEM) {
    return true
  }
  return false
}

function isModernWindowsTerminal(): boolean {
  // Windows Terminal sets WT_SESSION environment variable
  if (isWindowsTerminal()) {
    return true
  }

  // VS Code integrated terminal on Windows with ConPTY support
  if (
    process.platform === 'win32' &&
    process.env.TERM_PROGRAM === 'vscode' &&
    process.env.TERM_PROGRAM_VERSION
  ) {
    return true
  }

  // mintty (GitBash/MSYS2/Cygwin) supports modern escape sequences
  if (isMintty()) {
    return true
  }

  return false
}

/**
 * Returns the ANSI escape sequence to clear the terminal including scrollback.
 * Automatically detects terminal capabilities.
 */
export function getClearTerminalSequence(): string {
  if (process.platform === 'win32') {
    if (isModernWindowsTerminal()) {
      return ERASE_SCREEN + ERASE_SCROLLBACK + CURSOR_HOME
    } else {
      // Legacy Windows console - can't clear scrollback
      return ERASE_SCREEN + CURSOR_HOME_WINDOWS
    }
  }
  return ERASE_SCREEN + ERASE_SCROLLBACK + CURSOR_HOME
}

/**
 * Clears the visible screen without touching native scrollback.
 *
 * The renderer's main-screen full reset is pure damage recovery: rows above
 * the viewport were dropped from the buffer and the cursor position is no
 * longer trustworthy, so it must repaint from (0,0). Output that already
 * scrolled off is still the user's record of their session and must survive.
 * ERASE_SCROLLBACK (CSI 3J) is therefore deliberately omitted here.
 *
 * Linux terminals (VTE, kitty, alacritty, and tmux pane history) honour CSI 3J
 * and drop everything above the viewport, so emitting it on a routine reset
 * made earlier output un-scrollable ("can't scroll up to see history"). macOS
 * Terminal.app ignores CSI 3J, which is why the two platforms diverged. macOS
 * iTerm2 does honour it, so the divergence is terminal-specific, not universal.
 */
export function getClearScreenSequence(): string {
  if (process.platform === 'win32') {
    // The legacy Windows console cannot clear scrollback; modern Windows
    // Terminal only needs the visible screen here too.
    return ERASE_SCREEN + CURSOR_HOME_WINDOWS
  }
  return ERASE_SCREEN + CURSOR_HOME
}

/**
 * Clears the terminal screen. On supported terminals, also clears scrollback.
 */
export const clearTerminal = getClearTerminalSequence()
