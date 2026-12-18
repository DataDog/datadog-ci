import {normalizeSearchQuery} from '../search-query'

describe('normalizeSearchQuery', () => {
  test.each([
    // Unquoted `key:value` tag values
    ['tag:team:unicorn', 'tag:"team:unicorn"'],
    ['-tag:team:unicorn', '-tag:"team:unicorn"'],
    ['tag:url:https://example.com', 'tag:"url:https://example.com"'],
    ['env:prod tag:team:unicorn tag:e2e', 'env:prod tag:"team:unicorn" tag:e2e'],
    ['NOT tag:team:unicorn', 'NOT tag:"team:unicorn"'],
    // Wildcards stay wildcards: escape the colons instead of quoting
    ['tag:team:uni*', 'tag:team\\:uni*'],
    ['tag:team:un?corn', 'tag:team\\:un?corn'],
    ['-tag:env:prod-*', '-tag:env\\:prod-*'],
    ['tag:endpoint:https://example.com/{id}*', 'tag:endpoint\\:https\\://example.com/\\{id\\}*'],
    ['tag:alert:!critical*', 'tag:alert\\:\\!critical*'],
    ['tag:team:[core]*', 'tag:team\\:\\[core\\]*'],
    // `tag:(...)` groups
    ['tag:(team:unicorn)', 'tag:"team:unicorn"'],
    ['-tag:(team:unicorn)', '-tag:"team:unicorn"'],
    ['tag:(team:unicorn OR team:dragon)', '(tag:"team:unicorn" OR tag:"team:dragon")'],
    ['-tag:(team:unicorn OR team:dragon)', '-(tag:"team:unicorn" OR tag:"team:dragon")'],
    ['tag:(team:unicorn AND NOT env:dev)', '(tag:"team:unicorn" AND NOT tag:"env:dev")'],
    ['tag:(team:uni* OR e2e)', '(tag:team\\:uni* OR tag:e2e)'],
    ['tag:( team:unicorn )', 'tag:"team:unicorn"'],
    ['tag:(-env:dev)', '-tag:"env:dev"'],
    ['-tag:(-env:dev)', '-(-tag:"env:dev")'],
    ['-tag:(NOT env:dev)', '-(NOT tag:"env:dev")'],
    ['env:prod tag:(team:unicorn OR team:dragon) e2e', 'env:prod (tag:"team:unicorn" OR tag:"team:dragon") e2e'],
    // Brackets in free text
    ['[TO_DELETE] checkout', '\\[TO_DELETE\\] checkout'],
    ['my[test]', 'my\\[test\\]'],
    ['tag:team:unicorn [TO_DELETE]', 'tag:"team:unicorn" \\[TO_DELETE\\]'],
    ['tag:[env:a TO env:z] tag:team:unicorn', 'tag:[env:a TO env:z] tag:"team:unicorn"'],
    ['tag:[a TO tag:(b:c)] [TO_DELETE]', 'tag:[a TO tag:(b:c)] \\[TO_DELETE\\]'],
  ])('rewrites %s', (query, expected) => {
    expect(normalizeSearchQuery(query)).toBe(expected)
  })

  test.each([
    'tag:e2e',
    'tag:"team:unicorn"',
    '-tag:"team:unicorn"',
    'tag:team\\:uni*',
    'tag:team\\:unicorn',
    'team:unicorn tag:e2e-tests tag:"managedBy:terraform"',
    'tags:(team:unicorn OR team:dragon)',
    'tag:(e2e OR smoke)',
    'tag:("team:unicorn" OR "team:dragon")',
    '"[TO_DELETE] checkout"',
    '\\[TO_DELETE\\] checkout',
    'name:"[TO_DELETE] checkout"',
    'creator:me@example.com',
    'status:live (type:api OR type:browser)',
    'created:[2024-01-01 TO 2024-12-31]',
    'tag:[env:a TO env:z]',
    '-tag:{env:a TO env:z}',
    'tag:[a TO tag:(b:c)]',
    'tag:[env:a TO env:z] tag:"team:unicorn"',
    'tag:(team:(unicorn))',
    'tag:(*:*)',
    '-tag:(*:*)',
    'tag:( * : * )',
    'tag:*:*',
    'tag:(team: OR :unicorn)',
    'checkout flow',
    '',
  ])('leaves %s unchanged', (query) => {
    expect(normalizeSearchQuery(query)).toBe(query)
  })
})
