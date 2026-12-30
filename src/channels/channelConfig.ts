interface ChannelConfigContract {
  publicFields: readonly string[]
  secretFields: readonly string[]
}

const SECRET_MASK = '*****'

const COMMON_PUBLIC_FIELDS = [
  'start',
  'interval',
  'time',
  'cron',
  'syncStart',
  'syncInterval',
  'syncTime',
  'syncCron',
  'language',
  'debug',
  'statusOnHead',
  'showRemoveButton',
  'variantsSupport',
  'variantExpr',
]

const CHANNEL_CONFIG_CONTRACTS: Record<number, ChannelConfigContract> = {
  0: { // Channel group
    publicFields: COMMON_PUBLIC_FIELDS,
    secretFields: [],
  },
  1: { // External
    publicFields: [...COMMON_PUBLIC_FIELDS, 'extCmd', 'externalExecMng', 'file', 'mime'],
    secretFields: [],
  },
  2: { // Wildberries
    publicFields: [
      ...COMMON_PUBLIC_FIELDS,
      'wbCodeAttr',
      'wbKeyAttribute',
      'imtIDAttr',
      'nmIDAttr',
      'wbGroupAttr',
      'barcodeBool',
      'wbBarcodeAttr',
      'wbGetContentRating',
      'wbAttrContentRating',
      'wbGetCertificateStatus',
      'wbCertificateRelations',
      'wbCertificateStatusAttr',
      'wbCertificateNumberAttr',
      'saveVideos',
      'imgRelations',
    ],
    secretFields: ['wbToken'],
  },
  3: { // Ozon
    publicFields: [
      ...COMMON_PUBLIC_FIELDS,
      'ozonClientId',
      'ozonKeyAttribute',
      'ozonIdAttr',
      'ozonFBOIdAttr',
      'ozonFBSIdAttr',
      'ozonCategoryAttr',
      'ozonGetContentRating',
      'ozonAttrContentRating',
      'ozonImageAttr',
      'ozonVideoAttr',
      'ozonVideoCoverAttr',
      'saveVideos',
      'sendPriceUpdate',
      'savePriceUpdate',
      'savePriceUpdateAttr',
      'uniqueImages',
      'imgRelations',
      'vidRelations',
      'vidCoverRelations',
    ],
    secretFields: ['ozonApiKey'],
  },
  4: { // Yandex.Market YML
    publicFields: [
      ...COMMON_PUBLIC_FIELDS,
      'extCmd',
      'file',
      'mime',
      'ymShopAttributes',
      'ymCategoryFrom',
      'ymCategoryTypes',
      'ymCategoryAttributes',
    ],
    secretFields: [],
  },
  5: { // External mapping
    publicFields: [...COMMON_PUBLIC_FIELDS, 'extCmd', 'externalExecMng', 'file', 'mime', 'imgRelations'],
    secretFields: [],
  },
  6: { // MDM
    publicFields: [
      ...COMMON_PUBLIC_FIELDS,
      'extCmd',
      'externalExecMng',
      'masterProductTypes',
      'masterRelations',
      'supplierCategory',
      'supplierCategoryTypes',
      'supplierProductTypes',
    ],
    secretFields: [],
  },
  7: { // XLS template
    publicFields: [...COMMON_PUBLIC_FIELDS, 'extCmd', 'externalExecMng', 'file', 'mime', 'template', 'originalFilename'],
    secretFields: [],
  },
  8: { // MDM external
    publicFields: [
      ...COMMON_PUBLIC_FIELDS,
      'extCmd',
      'externalExecMng',
      'masterProductTypes',
      'supplierCategory',
      'supplierCategoryTypes',
      'supplierProductTypes',
      'masterCategoryAttributeIdentifier',
      'masterLogin',
      'masterUrl',
    ],
    secretFields: ['masterPassword'],
  },
  9: { // Yandex Market
    publicFields: [
      ...COMMON_PUBLIC_FIELDS,
      'businessId',
      'offerIdAttr',
      'marketSkuAttr',
      'contentRating',
      'attrContentRating',
      'imgRelations',
      'wbKeyAttribute',
    ],
    secretFields: ['apiToken'],
  },
  10: { // DNS
    publicFields: [...COMMON_PUBLIC_FIELDS, 'dnsIdAttr', 'dnsCodeAttr', 'imgRelations'],
    secretFields: ['dnsApiToken'],
  },
  11: { // M.Video
    publicFields: [...COMMON_PUBLIC_FIELDS, 'mvideoIdAttr', 'mvideoOfferIdAttr', 'imgRelations'],
    secretFields: ['mvideoApiKey'],
  },
  12: { // Национальный каталог
    publicFields: [...COMMON_PUBLIC_FIELDS, 'gtinAttr', 'goodIdAttr'],
    secretFields: ['apiKey'],
  },
}

const ALL_SECRET_FIELDS = new Set(
  Object.values(CHANNEL_CONFIG_CONTRACTS).flatMap(contract => contract.secretFields),
)

function isPlainObject(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cloneJson<T>(value: T): T {
  if (value === undefined) return value
  return JSON.parse(JSON.stringify(value))
}

function isSecretMask(value: unknown): boolean {
  return value === SECRET_MASK
}

// Explicitly allowed public fields may contain nested client settings, but
// arbitrary `options` and secret-named nested fields must not become public.
function stripHiddenConfigFields(value: any): any {
  if (Array.isArray(value)) {
    return value.map(stripHiddenConfigFields)
  }
  if (isPlainObject(value)) {
    const result: Record<string, any> = {}
    for (const [key, nestedValue] of Object.entries(value)) {
      if (key === 'options' || ALL_SECRET_FIELDS.has(key)) continue
      result[key] = stripHiddenConfigFields(nestedValue)
    }
    return result
  }
  return value
}

function sanitizePublicValue(value: unknown): any {
  return stripHiddenConfigFields(cloneJson(value))
}

// Merge visible client settings into the stored value while keeping hidden
// nested settings. Arrays of identified objects are merged by id; other
// arrays are replaced as a whole.
function mergeHiddenSettings(existing: any, incoming: any): any {
  if (Array.isArray(incoming)) {
    if (!Array.isArray(existing)) return incoming
    const hasStableIds = incoming.every(item => isPlainObject(item) && item.id !== undefined)
      && existing.every(item => isPlainObject(item) && item.id !== undefined)
    if (!hasStableIds) return incoming
    const existingById = new Map<any, any>(existing.map((item: any) => [item.id, item] as [any, any]))
    return incoming.map(item => {
      const oldItem = existingById.get(item.id)
      return oldItem === undefined ? item : mergeHiddenSettings(oldItem, item)
    })
  }
  if (isPlainObject(incoming)) {
    const result = isPlainObject(existing) ? cloneJson(existing) : {}
    for (const [key, value] of Object.entries(incoming)) {
      result[key] = mergeHiddenSettings(result[key], value)
    }
    return result
  }
  return incoming
}

function applyPublicFields(
  target: Record<string, any>,
  input: Record<string, any>,
  publicFields: readonly string[],
) {
  for (const field of publicFields) {
    if (!Object.prototype.hasOwnProperty.call(input, field)) continue
    target[field] = mergeHiddenSettings(target[field], sanitizePublicValue(input[field]))
  }
}

function isConfiguredSecret(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && !isSecretMask(value)
}

function getChannelConfigContract(type: number): ChannelConfigContract | null {
  return CHANNEL_CONFIG_CONTRACTS[type] || null
}

function getPublicChannelConfig(type: number, config: unknown): Record<string, any> {
  const contract = getChannelConfigContract(type)
  if (!contract || !isPlainObject(config)) return {}

  const result: Record<string, any> = {}
  for (const field of contract.publicFields) {
    if (!Object.prototype.hasOwnProperty.call(config, field)) continue
    result[field] = sanitizePublicValue(config[field])
  }
  return result
}

function getChannelConfigForResponse(type: number, config: unknown): Record<string, any> {
  const contract = getChannelConfigContract(type)
  if (!contract || !isPlainObject(config)) return {}

  const result = getPublicChannelConfig(type, config)
  for (const field of contract.secretFields) {
    if (isConfiguredSecret(config[field])) {
      result[field] = SECRET_MASK
    }
  }
  return result
}

export function buildChannelResponse(channel: { type: number; config: unknown }, includeConfig: boolean): any {
  const result: any = JSON.parse(JSON.stringify(channel))
  if (includeConfig) {
    result.config = getChannelConfigForResponse(channel.type, channel.config)
  } else {
    result.config = {}
  }
  return result
}

function normalizeNewSecret(field: string, value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (isSecretMask(value)) {
    throw new Error('Secret value for field "' + field + '" cannot be a mask')
  }
  if (typeof value !== 'string') {
    throw new Error('Secret value for field "' + field + '" must be a string')
  }
  return value
}

function assertNoForeignSecretFields(input: Record<string, any>, contract: ChannelConfigContract, type: number) {
  const allowedSecretFields = new Set(contract.secretFields)
  for (const field of Object.keys(input)) {
    if (ALL_SECRET_FIELDS.has(field) && !allowedSecretFields.has(field)) {
      throw new Error('Secret field "' + field + '" is not valid for channel type ' + type)
    }
  }
}

export function buildNewChannelConfig(type: number, input: unknown): Record<string, any> {
  const contract = getChannelConfigContract(type)
  if (!contract) {
    throw new Error('Unsupported channel type: ' + type)
  }
  if (input === undefined || input === null) return {}
  if (!isPlainObject(input)) {
    throw new Error('Channel config must be an object')
  }

  assertNoForeignSecretFields(input, contract, type)
  const result: Record<string, any> = {}
  applyPublicFields(result, input, contract.publicFields)
  for (const field of contract.secretFields) {
    if (!Object.prototype.hasOwnProperty.call(input, field)) continue
    const secretValue = normalizeNewSecret(field, input[field])
    if (secretValue !== undefined) result[field] = secretValue
  }
  return result
}

function normalizeSecretUpdate(field: string, value: unknown): { action: 'keep' | 'replace' | 'delete'; value?: string } {
  // A missing or masked value keeps the stored secret. Clearing the field in
  // the existing form sends an empty string, which explicitly deletes it.
  if (value === undefined) return { action: 'keep' }
  if (isSecretMask(value)) return { action: 'keep' }
  if (value === null || value === '') return { action: 'delete' }
  if (typeof value !== 'string') {
    throw new Error('Secret value for field "' + field + '" must be a string or null')
  }
  return { action: 'replace', value }
}

export function mergeChannelConfigUpdate(
  existingType: number,
  existingConfig: unknown,
  requestedType: number | null | undefined,
  input: unknown,
): { type: number; config: Record<string, any> } {
  const nextType = requestedType !== undefined && requestedType !== null ? requestedType : existingType
  const nextContract = getChannelConfigContract(nextType)
  if (!nextContract) {
    throw new Error('Unsupported channel type: ' + nextType)
  }

  const typeChanged = nextType !== existingType
  const oldContract = getChannelConfigContract(existingType)
  const oldConfig = isPlainObject(existingConfig) ? cloneJson(existingConfig) : {}
  let nextConfig: Record<string, any>

  if (typeChanged) {
    // A type change must not carry secrets or old type-specific settings.
    // Keep only settings explicitly public for both types.
    nextConfig = {}
    if (oldContract) {
      const oldPublicFields = new Set(oldContract.publicFields)
      for (const field of nextContract.publicFields) {
        if (oldPublicFields.has(field) && Object.prototype.hasOwnProperty.call(oldConfig, field)) {
          nextConfig[field] = oldConfig[field]
        }
      }
    }
  } else {
    // Preserve settings hidden from the client, including unknown legacy fields.
    nextConfig = oldConfig
  }

  if (input !== undefined && input !== null) {
    if (!isPlainObject(input)) {
      throw new Error('Channel config must be an object')
    }
    assertNoForeignSecretFields(input, nextContract, nextType)
    applyPublicFields(nextConfig, input, nextContract.publicFields)
    for (const field of nextContract.secretFields) {
      if (!Object.prototype.hasOwnProperty.call(input, field)) continue
      const update = normalizeSecretUpdate(field, input[field])
      if (typeChanged && update.action !== 'replace') {
        throw new Error('Secret field "' + field + '" cannot be kept or deleted when changing channel type')
      }
      if (update.action === 'replace') {
        nextConfig[field] = update.value
      } else if (update.action === 'delete') {
        delete nextConfig[field]
      }
    }
  }

  return { type: nextType, config: nextConfig }
}
