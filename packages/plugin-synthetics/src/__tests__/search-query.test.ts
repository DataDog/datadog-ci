import {analyzeSearchQuery, getDeprecatedSearchSyntaxWarning, SEARCH_DOCS_URL} from '../search-query'

describe('analyzeSearchQuery', () => {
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
    ['tag:[env:a TO env:z] tag:team:unicorn', 'tag:[env:a TO env:z] tag:"team:unicorn"'],
    ['tag:(team:unicorn OR "team:dragon")', '(tag:"team:unicorn" OR tag:"team:dragon")'],
    ['tag:(team:unicorn OR -"team:dragon")', '(tag:"team:unicorn" OR -tag:"team:dragon")'],
    ['tag:(team:[core]* OR e2e)', '(tag:team\\:\\[core\\]* OR tag:e2e)'],
    ['tag:("team:[core]" OR env:prod)', '(tag:"team:[core]" OR tag:"env:prod")'],
    ['tag:("team:[core" OR env:prod)', '(tag:"team:[core" OR tag:"env:prod")'],
  ])('suggests %s as %s, which has no deprecated syntax', (query, expected) => {
    expect(analyzeSearchQuery(query).suggestedQuery).toBe(expected)
    expect(analyzeSearchQuery(expected)).toEqual({
      deprecated: [],
      suggestedQuery: undefined,
    })
  })

  test.each([
    ['tag:check_type:api', 'generated_tag'],
    ['-tag:check_type:api', 'generated_tag'],
    ['tag:probe_dc:aws:eu-central-1', 'generated_tag'],
    ['tag:endpoint:https://example.com/{id}*', 'generated_tag'],
    ['tag:syn_test_name:checkout*', 'generated_tag'],
    ['tag:(team:unicorn OR check_type:browser)', 'generated_tag'],
    ['tag:env*:prod', 'wildcard_tag_key'],
    ['tag:te?m:unicorn', 'wildcard_tag_key'],
    ['tag:*:prod', 'wildcard_tag_key'],
    ['tag:(team:unicorn OR [env:a TO env:z])', 'complex_tag_group'],
    ['tag:(team:unicorn OR env:[a TO z])', 'complex_tag_group'],
    ['tag:(team:[core]* OR {env:a TO env:z})', 'complex_tag_group'],
    ['tag:((team:unicorn OR team:dragon) AND env:prod)', 'complex_tag_group'],
    ['-tag:(env:prod AND (team:unicorn OR e2e))', 'complex_tag_group'],
    ['tag:(team:unicorn OR *:*)', 'complex_tag_group'],
    ['tag:((team:unicorn) OR check_type:api)', 'generated_tag'],
    ['[TO_DELETE] checkout', 'brackets'],
    ['my[test]', 'brackets'],
  ])('has no replacement for %s (%s)', (query, reason) => {
    const {deprecated, suggestedQuery} = analyzeSearchQuery(query)
    expect(suggestedQuery).toBeUndefined()
    expect(deprecated).toHaveLength(1)
    expect(deprecated[0]).toEqual({text: expect.any(String), reason})
  })

  test('lists each deprecated part, and no whole query when one has no replacement', () => {
    expect(analyzeSearchQuery('tag:team:unicorn [TO_DELETE] tag:check_type:api')).toEqual({
      deprecated: [
        {text: 'tag:team:unicorn', replacement: 'tag:"team:unicorn"'},
        {text: '[TO_DELETE]', reason: 'brackets'},
        {text: 'tag:check_type:api', reason: 'generated_tag'},
      ],
      suggestedQuery: undefined,
    })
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
    'tag:[a TO tag:(b:c)] \\[TO_DELETE\\]',
  ])('finds no deprecated syntax in %s', (query) => {
    expect(analyzeSearchQuery(query)).toEqual({
      deprecated: [],
      suggestedQuery: undefined,
    })
  })
})

describe('getDeprecatedSearchSyntaxWarning', () => {
  test('returns undefined for a valid query', () => {
    expect(getDeprecatedSearchSyntaxWarning('team:unicorn tag:"managedBy:terraform"')).toBeUndefined()
  })

  test('suggests the updated query when every part has a replacement', () => {
    expect(getDeprecatedSearchSyntaxWarning('env:prod tag:team:unicorn tag:(env:a OR env:b)')).toBe(
      [
        'The search query uses deprecated syntax. The query is sent unchanged and selects the same tests as before, but update it to use valid syntax:',
        '  - `tag:team:unicorn`: use `tag:"team:unicorn"`',
        '  - `tag:(env:a OR env:b)`: use `(tag:"env:a" OR tag:"env:b")`',
        'Updated query: env:prod tag:"team:unicorn" (tag:"env:a" OR tag:"env:b")',
        `See ${SEARCH_DOCS_URL}`,
      ].join('\n')
    )
  })

  test('explains the parts without a replacement and gives no updated query', () => {
    const warning = getDeprecatedSearchSyntaxWarning('tag:team:unicorn tag:check_type:api [TO_DELETE]') ?? ''
    expect(warning).toContain('`tag:team:unicorn`: use `tag:"team:unicorn"`')
    expect(warning).toContain('`tag:check_type:api`: this tag key is also set by Datadog')
    expect(warning).toContain('`[TO_DELETE]`: square brackets in free text are deprecated')
    expect(warning).not.toContain('Updated query')
  })

  test('flags the whole nested tag group as one part', () => {
    const warning = getDeprecatedSearchSyntaxWarning('tag:((team:unicorn OR team:dragon) AND env:prod) e2e') ?? ''
    expect(warning).toContain(
      '`tag:((team:unicorn OR team:dragon) AND env:prod)`: this tag group uses deprecated syntax'
    )
    expect(warning).not.toContain('Updated query')
  })
})
