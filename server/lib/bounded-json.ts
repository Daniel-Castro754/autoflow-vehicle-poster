/**
 * UTF-8-safe, structurally bounded JSON serialization.
 *
 * Never slices a serialized JSON string (which can corrupt JSON syntax or split
 * multibyte UTF-8 / UTF-16 surrogate pairs). Instead, measures actual UTF-8 byte
 * size and progressively compacts values while recording explicit compaction metadata.
 */

export interface BoundedJsonCompactionMeta {
  compacted: boolean
  level: number
  originalBytes: number
  storedBytes: number
  maxBytes: number
  omittedFields: string[]
  omittedCounts: Record<string, number>
}

export interface BoundedJsonResult {
  json: string
  compacted: boolean
  meta: BoundedJsonCompactionMeta
}

export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

/**
 * Truncates a string to fit within `maxBytes` UTF-8 bytes without splitting
 * UTF-16 surrogate pairs (emojis / astral plane code points).
 */
export function truncateUtf8String(value: string, maxBytes: number): string {
  const input = String(value ?? '')
  if (maxBytes <= 0) return ''
  if (utf8ByteLength(input) <= maxBytes) return input
  let bytes = 0
  let out = ''
  for (const ch of input) {
    const chBytes = utf8ByteLength(ch)
    if (bytes + chBytes > maxBytes) break
    out += ch
    bytes += chBytes
  }
  return out
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function compactValue(
  value: unknown,
  opts: { maxDepth: number; maxArrayItems: number; maxStringBytes: number; maxObjectKeys: number },
  depth: number,
  omittedCounts: Record<string, number>,
  pathKey: string,
): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    const trimmed = truncateUtf8String(value, opts.maxStringBytes)
    if (trimmed.length < value.length) {
      omittedCounts[`${pathKey || 'str'}_truncated`] =
        (omittedCounts[`${pathKey || 'str'}_truncated`] || 0) + 1
    }
    return trimmed
  }
  if (depth >= opts.maxDepth) {
    if (Array.isArray(value)) {
      omittedCounts[pathKey || 'array'] = (omittedCounts[pathKey || 'array'] || 0) + value.length
      return { _omittedArrayLength: value.length }
    }
    const obj = asPlainObject(value)
    if (obj) {
      const count = Object.keys(obj).length
      omittedCounts[pathKey || 'object'] = (omittedCounts[pathKey || 'object'] || 0) + count
      return { _omittedObjectKeys: count }
    }
    return truncateUtf8String(String(value), opts.maxStringBytes)
  }
  if (Array.isArray(value)) {
    const kept = value.slice(0, opts.maxArrayItems)
    const dropped = value.length - kept.length
    if (dropped > 0) {
      omittedCounts[pathKey || 'items'] = (omittedCounts[pathKey || 'items'] || 0) + dropped
    }
    return kept.map((item) => compactValue(item, opts, depth + 1, omittedCounts, pathKey))
  }
  const obj = asPlainObject(value)
  if (obj) {
    const entries = Object.entries(obj).filter(([, v]) => v !== undefined)
    const keptEntries = entries.slice(0, opts.maxObjectKeys)
    const droppedKeys = entries.length - keptEntries.length
    if (droppedKeys > 0) {
      omittedCounts[`${pathKey || 'root'}_keys`] =
        (omittedCounts[`${pathKey || 'root'}_keys`] || 0) + droppedKeys
    }
    const out: Record<string, unknown> = {}
    for (const [k, v] of keptEntries) {
      out[k] = compactValue(v, opts, depth + 1, omittedCounts, k)
    }
    return out
  }
  return truncateUtf8String(String(value), opts.maxStringBytes)
}

/**
 * Serializes any object or value into guaranteed valid JSON strictly within `maxBytes` UTF-8 bytes.
 * Optionally preserves `essentialKeys` before dropping other keys during progressive compaction.
 */
export function serializeBoundedJson(
  payload: unknown,
  maxBytes = 16_000,
  options: {
    essentialKeys?: string[]
    metadataKey?: string
  } = {},
): BoundedJsonResult {
  const budget = Math.max(512, Math.floor(maxBytes))
  const metadataKey = options.metadataKey || '_compaction'
  const essentialSet = new Set(options.essentialKeys || [])

  let rawJson: string
  try {
    rawJson = JSON.stringify(payload ?? {}) ?? '{}'
  } catch {
    rawJson = JSON.stringify({ error: 'unserializable_payload' })
  }
  const originalBytes = utf8ByteLength(rawJson)
  if (originalBytes <= budget) {
    return {
      json: rawJson,
      compacted: false,
      meta: {
        compacted: false,
        level: 0,
        originalBytes,
        storedBytes: originalBytes,
        maxBytes: budget,
        omittedFields: [],
        omittedCounts: {},
      },
    }
  }

  const rootObj = asPlainObject(payload)
  const profiles = [
    { level: 1, maxDepth: 5, maxArrayItems: 40, maxStringBytes: 400, maxObjectKeys: 48 },
    { level: 2, maxDepth: 4, maxArrayItems: 20, maxStringBytes: 220, maxObjectKeys: 32 },
    { level: 3, maxDepth: 3, maxArrayItems: 10, maxStringBytes: 120, maxObjectKeys: 24 },
  ]

  for (const profile of profiles) {
    const omittedCounts: Record<string, number> = {}
    const compacted = compactValue(payload, profile, 0, omittedCounts, '')
    const candidateObj = asPlainObject(compacted) ?? { value: compacted }
    const meta: BoundedJsonCompactionMeta = {
      compacted: true,
      level: profile.level,
      originalBytes,
      storedBytes: 0,
      maxBytes: budget,
      omittedFields: [],
      omittedCounts,
    }
    const wrapped = { ...candidateObj, [metadataKey]: meta }
    const str = JSON.stringify(wrapped)
    const size = utf8ByteLength(str)
    if (size <= budget) {
      meta.storedBytes = size
      const finalStr = JSON.stringify(wrapped)
      const finalSize = utf8ByteLength(finalStr)
      if (finalSize <= budget) {
        return { json: finalStr, compacted: true, meta: { ...meta, storedBytes: finalSize } }
      }
    }
  }

  // Level 4: preserve essential keys (and drop heaviest non-essential keys first)
  if (rootObj) {
    const omittedFields: string[] = []
    const omittedCounts: Record<string, number> = {}
    const entries = Object.entries(rootObj).filter(([, v]) => v !== undefined)
    const essentialEntries = entries.filter(([k]) => essentialSet.has(k))
    const otherEntries = entries
      .filter(([k]) => !essentialSet.has(k))
      .sort((a, b) => utf8ByteLength(JSON.stringify(a[1])) - utf8ByteLength(JSON.stringify(b[1])))

    const kept: Record<string, unknown> = {}
    for (const [k, v] of essentialEntries) {
      kept[k] = compactValue(
        v,
        { maxDepth: 3, maxArrayItems: 12, maxStringBytes: 160, maxObjectKeys: 20 },
        0,
        omittedCounts,
        k,
      )
    }
    for (const [k, v] of otherEntries) {
      const compactOther = compactValue(
        v,
        { maxDepth: 2, maxArrayItems: 6, maxStringBytes: 120, maxObjectKeys: 12 },
        0,
        omittedCounts,
        k,
      )
      const probe = {
        ...kept,
        [k]: compactOther,
        [metadataKey]: {
          compacted: true,
          level: 4,
          originalBytes,
          storedBytes: budget,
          maxBytes: budget,
          omittedFields: [...omittedFields, ...otherEntries.map(([ok]) => ok)],
          omittedCounts,
        },
      }
      if (utf8ByteLength(JSON.stringify(probe)) <= budget) {
        kept[k] = compactOther
      } else {
        omittedFields.push(k)
        if (Array.isArray(v)) omittedCounts[k] = v.length
      }
    }
    const meta: BoundedJsonCompactionMeta = {
      compacted: true,
      level: 4,
      originalBytes,
      storedBytes: 0,
      maxBytes: budget,
      omittedFields,
      omittedCounts,
    }
    const candidate = { ...kept, [metadataKey]: meta }
    const str = JSON.stringify(candidate)
    const size = utf8ByteLength(str)
    if (size <= budget) {
      meta.storedBytes = size
      const finalStr = JSON.stringify(candidate)
      return {
        json: finalStr,
        compacted: true,
        meta: { ...meta, storedBytes: utf8ByteLength(finalStr) },
      }
    }
  }

  // Final guaranteed-fit envelope: never invalid JSON, always within budget
  const omittedFields = rootObj ? Object.keys(rootObj).slice(0, 20) : []
  const fallbackMeta: BoundedJsonCompactionMeta = {
    compacted: true,
    level: 5,
    originalBytes,
    storedBytes: 0,
    maxBytes: budget,
    omittedFields,
    omittedCounts: {},
  }
  const minimal: Record<string, unknown> = { [metadataKey]: fallbackMeta }
  if (rootObj) {
    for (const key of essentialSet) {
      const val = rootObj[key]
      if (val === undefined) continue
      const compactScalar =
        typeof val === 'string'
          ? truncateUtf8String(val, 120)
          : typeof val === 'number' || typeof val === 'boolean' || val === null
            ? val
            : truncateUtf8String(JSON.stringify(val), 120)
      const probe = { ...minimal, [key]: compactScalar }
      if (utf8ByteLength(JSON.stringify(probe)) <= budget) {
        minimal[key] = compactScalar
        fallbackMeta.omittedFields = fallbackMeta.omittedFields.filter((f) => f !== key)
      }
    }
  }
  const str = JSON.stringify(minimal)
  fallbackMeta.storedBytes = utf8ByteLength(str)
  const finalStr = JSON.stringify(minimal)
  return {
    json: finalStr,
    compacted: true,
    meta: { ...fallbackMeta, storedBytes: utf8ByteLength(finalStr) },
  }
}

export function serializeBoundedJsonString(
  payload: unknown,
  maxBytes = 16_000,
  options: { essentialKeys?: string[]; metadataKey?: string } = {},
): string {
  return serializeBoundedJson(payload, maxBytes, options).json
}
