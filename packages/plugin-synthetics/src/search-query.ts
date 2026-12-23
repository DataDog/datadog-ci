type Token = {type: 'space' | 'open' | 'close' | 'word'; text: string}

const OPERATORS = new Set(['AND', 'OR', 'NOT'])

const tokenize = (query: string): Token[] => {
  const tokens: Token[] = []
  let word = ''
  let inQuote = false
  const flushWord = () => {
    if (word) {
      tokens.push({type: 'word', text: word})
      word = ''
    }
  }

  for (let i = 0; i < query.length; i++) {
    const char = query[i]
    if (char === '\\' && i + 1 < query.length) {
      word += char + query[++i]
    } else if (char === '"') {
      inQuote = !inQuote
      word += char
    } else if (inQuote) {
      word += char
    } else if (/\s/.test(char)) {
      flushWord()
      const last = tokens[tokens.length - 1]
      if (last?.type === 'space') {
        last.text += char
      } else {
        tokens.push({type: 'space', text: char})
      }
    } else if (char === '(' || char === ')') {
      flushWord()
      tokens.push({type: char === '(' ? 'open' : 'close', text: char})
    } else {
      word += char
    }
  }
  flushWord()

  return tokens
}

/** Index of the first unescaped, unquoted occurrence of one of `chars`, or -1. */
const findUnescaped = (text: string, chars: string): number => {
  let inQuote = false
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      i++
    } else if (text[i] === '"') {
      inQuote = !inQuote
    } else if (!inQuote && chars.includes(text[i])) {
      return i
    }
  }

  return -1
}

/** Backslash-escapes every unescaped, unquoted occurrence of one of `chars`. */
const escapeUnescaped = (text: string, chars: string): string => {
  let result = ''
  let inQuote = false
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && i + 1 < text.length) {
      result += text[i] + text[++i]
      continue
    }
    if (text[i] === '"') {
      inQuote = !inQuote
    } else if (!inQuote && chars.includes(text[i])) {
      result += '\\'
    }
    result += text[i]
  }

  return result
}

// Characters the search syntax reserves, except the `*` and `?` wildcards, quotes and backslashes
// (values with quotes are left alone, existing escapes are kept) and a hyphen inside a term.
const RESERVED_IN_VALUE = ':!{}[]^~+=&|<>\u201c\u201d'

/** Whether `text` is an unquoted `key:value` (not the `*:*` match-all, not an empty key or value). */
const isUnquotedKeyValue = (text: string): boolean => {
  if (text.includes('"')) {
    return false
  }
  const colon = findUnescaped(text, ':')

  return colon > 0 && colon < text.length - 1 && text !== '*:*'
}

/**
 * `key:value` as a `tag:` value: quoted (`"key:value"`), or with its reserved characters escaped when it
 * uses wildcards or escapes, which quoting would turn into literal characters.
 */
const formatTagValue = (value: string): string => {
  if (!isUnquotedKeyValue(value)) {
    return value
  }
  if (findUnescaped(value, '*?') !== -1 || value.includes('\\')) {
    const escaped = escapeUnescaped(value, RESERVED_IN_VALUE)

    return escaped.startsWith('-') ? `\\${escaped}` : escaped
  }

  return `"${value}"`
}

// Keys of the tags Datadog sets on every test (such as `check_type:api`) and its `syn_*` tags. The legacy syntax
// `tag:check_type:api` also matches them, which a quoted `tag:"check_type:api"` doesn't.
const GENERATED_TAG_KEYS = new Set([
  'check_status',
  'check_type',
  'ci_execution_rule',
  'creation_source',
  'domain',
  'endpoint',
  'http_method',
  'http_path',
  'is_fleet',
  'is_suite',
  'mobile_application',
  'mobile_platform',
  'one_click_creation_classification',
  'probe_dc',
  'step_count',
  'test_id',
  'test_name',
])

export const SEARCH_DOCS_URL = 'https://docs.datadoghq.com/synthetics/explore/#create-a-search-query'

export type DeprecatedSyntax = {
  text: string
  // The valid form selecting the same tests, when there is one.
  replacement?: string
  reason?: 'generated_tag' | 'wildcard_tag_key' | 'brackets' | 'complex_tag_group'
}

export type SearchQueryAnalysis = {
  deprecated: DeprecatedSyntax[]
  // The whole query in valid syntax, only when every deprecated part has a replacement.
  suggestedQuery?: string
}

/** Why a `key:value` tag value has no safe replacement, if it doesn't. */
const unsafeTagValueReason = (value: string): DeprecatedSyntax['reason'] => {
  const key = value.slice(0, findUnescaped(value, ':')).replace(/\\(.)/g, '$1')
  if (findUnescaped(key, '*?') !== -1) {
    return 'wildcard_tag_key'
  }
  if (GENERATED_TAG_KEYS.has(key) || key.startsWith('syn_')) {
    return 'generated_tag'
  }

  return undefined
}

const analyzeTagWord = (word: string): DeprecatedSyntax | undefined => {
  const match = /^(-?)tag:(.+)$/.exec(word)
  if (!match || !isUnquotedKeyValue(match[2])) {
    return undefined
  }
  const reason = unsafeTagValueReason(match[2])

  return reason ? {text: word, reason} : {text: word, replacement: `${match[1]}tag:${formatTagValue(match[2])}`}
}

/**
 * `tag:(key:value OR key2:value2)` as `(tag:"key:value" OR tag:"key2:value2")`, keeping quoted items as they are.
 * Returns undefined when the group has no unquoted `key:value` item, and no replacement when it is nested,
 * holds a range or holds anything but plain values, quoted values and `key:value` items (such as `*:*`).
 */
const analyzeTagGroup = (text: string, negation: string, inner: Token[]): DeprecatedSyntax | undefined => {
  const items = inner
    .filter((token) => token.type === 'word' && !OPERATORS.has(token.text))
    .map((token) => token.text.replace(/^-/, ''))
  // Words of a range such as `[env:a TO env:z]`, which spans several words. A bracketed value such as
  // `team:[core]*` closes its bracket in the same word and is not a range.
  const rangeItems = new Set<number>()
  let inRange = false
  items.forEach((item, index) => {
    const rangeStart = findUnescaped(item, '[{')
    const startsRange = rangeStart === 0 || rangeStart === findUnescaped(item, ':') + 1
    if (!inRange && startsRange && findUnescaped(item, ']}') === -1) {
      inRange = true
    }
    if (inRange) {
      rangeItems.add(index)
      inRange = findUnescaped(item, ']}') === -1
    }
  })
  const legacyItems = items.filter((item, index) => !rangeItems.has(index) && isUnquotedKeyValue(item))
  if (legacyItems.length === 0) {
    return undefined
  }
  const reason = legacyItems.map(unsafeTagValueReason).find(Boolean)
  if (reason) {
    return {text, reason}
  }
  const isPlainOrQuotedValue = (item: string) =>
    /^"(?:[^"\\]|\\[\s\S])*"$/.test(item) || (!item.includes('"') && findUnescaped(item, ':') === -1)
  const isNested = inner.some((token) => token.type !== 'space' && token.type !== 'word')
  if (
    isNested ||
    rangeItems.size > 0 ||
    !items.every((item) => isPlainOrQuotedValue(item) || isUnquotedKeyValue(item))
  ) {
    return {text, reason: 'complex_tag_group'}
  }

  const rewritten = inner
    .map((token) => {
      if (token.type === 'space' || OPERATORS.has(token.text)) {
        return token.text
      }
      const [, itemNegation, value] = /^(-?)(.*)$/.exec(token.text) ?? ['', '', token.text]

      return `${itemNegation}tag:${formatTagValue(value)}`
    })
    .join('')
    .trim()

  // Keep the parentheses around a negated item under a negated group: `--tag:...` is not valid.
  const isSingleItem = items.length === 1 && inner.filter((token) => token.type === 'word').length === 1
  const replacement =
    isSingleItem && !(negation && rewritten.startsWith('-')) ? `${negation}${rewritten}` : `${negation}(${rewritten})`

  return {text, replacement}
}

/**
 * Finds the legacy search syntax in a query, and the valid form of each part that selects the same tests:
 * - `tag:key:value` is `tag:"key:value"`, or `tag:key\:value*` when the value has wildcards.
 * - `tag:(key:value OR ...)` is `(tag:"key:value" OR ...)`.
 * - Tags Datadog generates (`tag:check_type:api`), wildcard tag keys and `[`/`]` in free text have no replacement
 *   selecting the same tests.
 * - Nested tag groups and tag groups holding a range are flagged without a replacement.
 */
export const analyzeSearchQuery = (query: string): SearchQueryAnalysis => {
  const tokens = tokenize(query)
  const deprecated: DeprecatedSyntax[] = []
  let suggestion = ''
  let inRange = false

  const add = (item: DeprecatedSyntax) => {
    deprecated.push(item)
    suggestion += item.replacement ?? item.text
  }

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (inRange) {
      inRange = token.type !== 'word' || findUnescaped(token.text, ']}') === -1
      suggestion += token.text
      continue
    }
    if (token.type !== 'word') {
      suggestion += token.text
      continue
    }

    const groupStart = /^(-?)tag:$/.exec(token.text)
    if (groupStart && tokens[i + 1]?.type === 'open') {
      let depth = 0
      const end = tokens.findIndex((t, index) => {
        if (index > i && t.type === 'open') {
          depth++
        } else if (index > i && t.type === 'close') {
          depth--
        }

        return index > i && depth === 0
      })
      const text = tokens
        .slice(i, end + 1)
        .map((t) => t.text)
        .join('')
      const group = end === -1 ? undefined : analyzeTagGroup(text, groupStart[1], tokens.slice(i + 2, end))
      if (group) {
        add(group)
        i = end
        continue
      }
    }

    const colon = findUnescaped(token.text, ':')
    if (colon === -1) {
      if (findUnescaped(token.text, '[]') !== -1) {
        add({text: token.text, reason: 'brackets'})
      } else {
        suggestion += token.text
      }
      continue
    }

    // A range such as `key:[1 TO 5]` spans several words and its bounds may contain colons: leave it alone.
    const value = token.text.slice(colon + 1)
    if (value.startsWith('[') || value.startsWith('{')) {
      inRange = findUnescaped(value, ']}') === -1
      suggestion += token.text
      continue
    }
    const tag = analyzeTagWord(token.text)
    if (tag) {
      add(tag)
    } else {
      suggestion += token.text
    }
  }

  const hasReplacements = deprecated.length > 0 && deprecated.every((item) => item.replacement !== undefined)

  return {deprecated, suggestedQuery: hasReplacements ? suggestion : undefined}
}

const explain = (item: DeprecatedSyntax): string => {
  const text = `\`${item.text}\``
  switch (item.reason) {
    case 'generated_tag':
      return (
        `${text}: this tag key is also set by Datadog, and this syntax matches those generated tags too. ` +
        'A quoted tag matches only the tags that you set on your tests. Search for the matching test attribute instead.'
      )
    case 'wildcard_tag_key':
      return (
        `${text}: a wildcard in the tag key can also match tags set by Datadog on tests. ` +
        'Decide which tests to select, then quote the tag (`tag:"key:value"`) or escape its colons (`tag:key\\:value*`).'
      )
    case 'brackets':
      return (
        `${text}: square brackets in free text are deprecated. They are not matched literally, ` +
        'so escaping or quoting them can select different tests. Search for the test name without brackets instead.'
      )
    case 'complex_tag_group':
      return (
        `${text}: this tag group uses deprecated syntax but is too complex to rewrite automatically. ` +
        'Quote each `key:value` tag in it (`tag:"key:value"`) or escape its colons (`tag:key\\:value*`).'
      )
    default:
      return `${text}: use \`${item.replacement}\``
  }
}

/** The warning for a query using legacy search syntax, or undefined when it has none. */
export const getDeprecatedSearchSyntaxWarning = (query: string): string | undefined => {
  const {deprecated, suggestedQuery} = analyzeSearchQuery(query)
  if (deprecated.length === 0) {
    return undefined
  }

  const lines = [
    'The search query uses deprecated syntax. The query is sent unchanged and selects the same tests as before, but update it to use valid syntax:',
    ...deprecated.map((item) => `  - ${explain(item)}`),
  ]
  if (suggestedQuery !== undefined) {
    lines.push(`Updated query: ${suggestedQuery}`)
  }
  lines.push(`See ${SEARCH_DOCS_URL}`)

  return lines.join('\n')
}
