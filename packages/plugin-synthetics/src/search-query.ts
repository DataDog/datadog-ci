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

/**
 * `key:value` as a `tag:` value: quoted (`"key:value"`), or with its colons escaped when it uses wildcards
 * or escapes, which quoting would turn into literal characters.
 */
const formatTagValue = (value: string): string => {
  if (value.startsWith('"') || value.includes('"') || findUnescaped(value, ':') === -1) {
    return value
  }
  if (findUnescaped(value, '*?') !== -1 || value.includes('\\')) {
    return escapeUnescaped(value, ':[]')
  }

  return `"${value}"`
}

const normalizeTagWord = (word: string): string => {
  const match = /^(-?)tag:(.+)$/.exec(word)

  return match ? `${match[1]}tag:${formatTagValue(match[2])}` : word
}

/**
 * Rewrites `tag:(key:value OR key2:value2)` into `(tag:"key:value" OR tag:"key2:value2")`.
 * Returns undefined when the group has nothing to rewrite or is nested.
 */
const normalizeTagGroup = (negation: string, inner: Token[]): string | undefined => {
  if (inner.some((token) => token.type !== 'space' && token.type !== 'word')) {
    return undefined
  }
  const items = inner.filter((token) => token.type === 'word' && !OPERATORS.has(token.text))
  if (!items.some((item) => findUnescaped(item.text.replace(/^-/, ''), ':') !== -1)) {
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

  return items.length === 1 && inner.filter((token) => token.type === 'word').length === 1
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

    if (inRange) {
      inRange = findUnescaped(token.text, ']}') === -1
      result += token.text
      continue
    }

    const colon = findUnescaped(token.text, ':')
    if (colon === -1) {
      result += escapeUnescaped(token.text, '[]')
      continue
    }

    // A range such as `key:[1 TO 5]` spans several words: leave its brackets alone.
    const value = token.text.slice(colon + 1)
    if ((value.startsWith('[') || value.startsWith('{')) && findUnescaped(value, ']}') === -1) {
      inRange = true
    }
    result += normalizeTagWord(token.text)
  }

  return result
}
