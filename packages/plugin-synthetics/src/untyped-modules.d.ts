// Internal `ssh2` modules (SW-1310) and `fast-levenshtein` ship without type definitions.
declare module 'ssh2/lib/protocol/constants.js' {
  const constants: Record<string, any>
  export default constants
}

declare module 'ssh2/lib/protocol/kex.js' {
  const kex: {KexInit: new (algorithms: unknown) => unknown}
  export default kex
}

declare module 'fast-levenshtein' {
  const levenshtein: {get: (str1: string, str2: string) => number}
  export default levenshtein
}
