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

  return colon > 0 && colon < text.length - 1 && text.slice(0, colon) !== '*'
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

const normalizeTagWord = (word: string): string => {
  const match = /^(-?)tag:(.+)$/.exec(word)

  return match ? `${match[1]}tag:${formatTagValue(match[2])}` : word
}

/**
 * Rewrites `tag:(key:value OR key2:value2)` into `(tag:"key:value" OR tag:"key2:value2")`.
 * Returns undefined when the group has nothing to rewrite, holds anything but plain values and
 * `key:value` items (such as the `*:*` match-all), or is nested.
 */
const normalizeTagGroup = (negation: string, inner: Token[]): string | undefined => {
  if (inner.some((token) => token.type !== 'space' && token.type !== 'word')) {
    return undefined
  }
  const items = inner
    .filter((token) => token.type === 'word' && !OPERATORS.has(token.text))
    .map((token) => token.text.replace(/^-/, ''))
  const isPlainValue = (item: string) => !item.includes('"') && findUnescaped(item, ':') === -1
  if (!items.every((item) => isPlainValue(item) || isUnquotedKeyValue(item)) || items.every(isPlainValue)) {
    return undefined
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

  return isSingleItem && !(negation && rewritten.startsWith('-'))
    ? `${negation}${rewritten}`
    : `${negation}(${rewritten})`
}

/**
 * Rewrites legacy search query syntax into the syntax the Synthetics search accepts:
 * - `tag:key:value` becomes `tag:"key:value"`, or `tag:key\:value*` when the value has wildcards.
 * - `tag:(key:value OR ...)` becomes `(tag:"key:value" OR ...)`.
 * - `[` and `]` in free text are escaped.
 *
 * Queries that are already valid are returned unchanged.
 */
export const normalizeSearchQuery = (query: string): string => {
  const tokens = tokenize(query)
  let result = ''
  let inRange = false

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (inRange) {
      inRange = token.type !== 'word' || findUnescaped(token.text, ']}') === -1
      result += token.text
      continue
    }
    if (token.type !== 'word') {
      result += token.text
      continue
    }

    const groupStart = /^(-?)tag:$/.exec(token.text)
    if (groupStart && tokens[i + 1]?.type === 'open') {
      const end = tokens.findIndex((t, index) => index > i + 1 && t.type === 'close')
      const group = end === -1 ? undefined : normalizeTagGroup(groupStart[1], tokens.slice(i + 2, end))
      if (group !== undefined) {
        result += group
        i = end
        continue
      }
    }

    const colon = findUnescaped(token.text, ':')
    if (colon === -1) {
      result += escapeUnescaped(token.text, '[]')
      continue
    }

    // A range such as `key:[1 TO 5]` spans several words and its bounds may contain colons: leave it alone.
    const value = token.text.slice(colon + 1)
    if (value.startsWith('[') || value.startsWith('{')) {
      inRange = findUnescaped(value, ']}') === -1
      result += token.text
      continue
    }
    result += normalizeTagWord(token.text)
  }

  return result
}
