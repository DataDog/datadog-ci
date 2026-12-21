import type {PatchRow} from '../patch-coordinates'

import {patchCoordinates} from '../patch-coordinates'

const rows = (patch: string): PatchRow[] => [...patchCoordinates(patch)]

const header = 'diff --git a/main.txt b/main.txt\n--- a/main.txt\n+++ b/main.txt\n'

describe('patchCoordinates', () => {
  test('yields added, removed and context rows with their line numbers', () => {
    expect(rows(header + '@@ -1,3 +1,3 @@\n-old\n+new\n same\n-old\n+new\n')).toEqual([
      {type: 'removed', oldLine: 1},
      {type: 'added', newLine: 1},
      {type: 'context', oldLine: 2, newLine: 2},
      {type: 'removed', oldLine: 3},
      {type: 'added', newLine: 3},
    ])
  })

  test('defaults omitted hunk lengths to 1 and handles several hunks', () => {
    expect(rows(header + '@@ -1 +1 @@\n-a\n+b\n@@ -10,0 +11,2 @@ context\n+c\n+d\n')).toEqual([
      {type: 'removed', oldLine: 1},
      {type: 'added', newLine: 1},
      {type: 'added', newLine: 11},
      {type: 'added', newLine: 12},
    ])
  })

  test('handles new and deleted files', () => {
    expect(rows('@@ -0,0 +1,2 @@\n+a\n+b\n')).toEqual([
      {type: 'added', newLine: 1},
      {type: 'added', newLine: 2},
    ])
    expect(rows('@@ -1,2 +0,0 @@\n-a\n-b\n')).toEqual([
      {type: 'removed', oldLine: 1},
      {type: 'removed', oldLine: 2},
    ])
  })

  test('treats an empty row as context (diff.suppressBlankEmpty)', () => {
    expect(rows('@@ -1,2 +1,2 @@\n\n-a\n+b\n')).toEqual([
      {type: 'context', oldLine: 1, newLine: 1},
      {type: 'removed', oldLine: 2},
      {type: 'added', newLine: 2},
    ])
  })

  test('skips "no newline" markers and CRLF line endings', () => {
    expect(rows('@@ -1 +1 @@\r\n-a\r\n\\ No newline at end of file\r\n+b\r\n')).toEqual([
      {type: 'removed', oldLine: 1},
      {type: 'added', newLine: 1},
    ])
  })

  test('ignores rows outside or beyond the announced hunk', () => {
    // The trailing `+extra` exceeds the announced new length.
    expect(rows('+outside\n@@ -1 +1 @@\n-a\n+b\n+extra\n')).toEqual([
      {type: 'removed', oldLine: 1},
      {type: 'added', newLine: 1},
    ])
  })

  test('stops the hunk at a malformed row', () => {
    expect(rows('@@ -1,2 +1,2 @@\n-a\ngarbage\n+b\n')).toEqual([{type: 'removed', oldLine: 1}])
  })

  test('ignores invalid hunk headers', () => {
    expect(rows('@@ -0,1 +1 @@\n-a\n+b\n')).toEqual([])
    expect(rows('@@ invalid @@\n-a\n+b\n')).toEqual([])
    expect(rows(`@@ -1 +${Number.MAX_SAFE_INTEGER} @@\n-a\n+b\n`)).toEqual([])
  })

  test('does not yield a trailing empty row as context', () => {
    // Truncated hunk: announces 2 rows on each side but only one is present before the final newline.
    expect(rows('@@ -1,2 +1,2 @@\n a\n')).toEqual([{type: 'context', oldLine: 1, newLine: 1}])
  })
})
