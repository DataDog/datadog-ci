/**
 * Adapted from throng by Matthew Busel (https://github.com/Mattbusel/throng),
 * `coordinates.mjs` at commit fd6da3d9f99a845a6fd16a3b29255f2c13b6d314.
 *
 * Copyright (c) 2026 Tensorust LLC
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

export type PatchRow =
  | {type: 'added'; newLine: number}
  | {type: 'removed'; oldLine: number}
  | {type: 'context'; oldLine: number; newLine: number}

const hunkHeaderRegex = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

interface Hunk {
  oldLine: number
  newLine: number
  // Rows still expected on each side, as announced by the hunk header.
  oldRemaining: number
  newRemaining: number
}

const parseHunkHeader = (row: string): Hunk | undefined => {
  const match = hunkHeaderRegex.exec(row)
  if (!match) {
    return undefined
  }

  const hunk: Hunk = {
    oldLine: Number(match[1]),
    newLine: Number(match[3]),
    oldRemaining: Number(match[2] ?? 1),
    newRemaining: Number(match[4] ?? 1),
  }

  // Line numbers are 1-based, except for an empty side (e.g. `-0,0` for a new file).
  const hasInvalidStart = (hunk.oldRemaining > 0 && hunk.oldLine === 0) || (hunk.newRemaining > 0 && hunk.newLine === 0)
  const overflows =
    !Number.isSafeInteger(hunk.oldLine + hunk.oldRemaining) || !Number.isSafeInteger(hunk.newLine + hunk.newRemaining)

  return hasInvalidStart || overflows ? undefined : hunk
}

/**
 * Iterates the rows of a single-file unified patch, yielding each added, removed and context row
 * with its line number in the old and/or new file.
 *
 * Only rows announced by a hunk header are yielded, so text outside hunks (file headers, a following
 * `diff --git` section) is ignored, and a malformed row ends the current hunk.
 * The patch is not validated against any commit.
 */
export function* patchCoordinates(patch: string): Generator<PatchRow> {
  let hunk: Hunk | undefined

  const rows = patch.split('\n')
  if (patch.endsWith('\n')) {
    // The final line break terminates the last row rather than starting an empty one.
    rows.pop()
  }

  for (const rawRow of rows) {
    const row = rawRow.endsWith('\r') ? rawRow.slice(0, -1) : rawRow

    if (row.startsWith('@@')) {
      hunk = parseHunkHeader(row)
      continue
    }

    if (!hunk || (hunk.oldRemaining === 0 && hunk.newRemaining === 0) || row.startsWith('\\')) {
      // Outside a hunk, or a `\ No newline at end of file` marker.
      continue
    }

    if (row.startsWith('+') && hunk.newRemaining > 0) {
      hunk.newRemaining--
      yield {type: 'added', newLine: hunk.newLine++}
    } else if (row.startsWith('-') && hunk.oldRemaining > 0) {
      hunk.oldRemaining--
      yield {type: 'removed', oldLine: hunk.oldLine++}
    } else if ((row.startsWith(' ') || row === '') && hunk.oldRemaining > 0 && hunk.newRemaining > 0) {
      // `diff.suppressBlankEmpty` drops the leading space on empty context rows.
      hunk.oldRemaining--
      hunk.newRemaining--
      yield {type: 'context', oldLine: hunk.oldLine++, newLine: hunk.newLine++}
    } else {
      hunk = undefined
    }
  }
}
